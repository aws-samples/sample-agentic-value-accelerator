/**
 * THE FIRST WRITE PATH IN THIS MODULE THAT TOUCHES CLOUDWATCH, AND THE FOUR STATES IT MUST
 * NOT ROUND OFF.
 *
 * `POST /govern/models/eol-alarms` has taken an `apply` flag since it was written and no
 * frontend surface ever passed it true. Adding that arm means the honesty rules change
 * shape: a failed READ leaves a gap in knowledge, a failed WRITE leaves state. This
 * endpoint applies each alarm independently and reports failures per alarm rather than
 * rolling back, which is deliberate — so the states below are real and each one is one
 * ternary away from being reported as its opposite.
 *
 *   1. PARTIAL. `applied` and `apply_errors` can BOTH be non-empty. Calling that success
 *      hides failures; calling it failure hides alarms the account now contains. Mutation:
 *      check `errors.length` before `applied.length`, or collapse the two arms.
 *   2. DIFF FAILED. `live` on this payload is `read_ok` from `describe_alarms`, NOT a
 *      freshness flag. False means the create-or-update split is unknown and nothing was
 *      written even with `apply=true`. An apply offered there would write blind. Mutation:
 *      drop the `!plan.live` arm from `applyGate`.
 *   3. NOTHING EXPOSED vs NOTHING TO WRITE. An empty plan over zero exposure is the
 *      correct answer; an empty plan over real exposure means every alarm already exists.
 *      Both block the apply, for opposite reasons, and a reader needs to know which.
 *   4. NOTIFIES NOBODY. Without an SNS topic the alarms are created with
 *      `ActionsEnabled=false`. The backend can only say so AFTER the write — its note
 *      reads "N alarm(s) written with ActionsEnabled=false" — so the warning has to be
 *      derived from the input and shown while the decision is still open.
 *
 * FIXTURES ARE THE LIVE SHAPE, measured 2026-11-05 by driving the endpoint with
 * `apply=false` against the running backend (HTTP 200, 9.4s): `exposure_count: 1`,
 * `to_create: ["AVA-Govern-eol-model-us-anthropic-claude-sonnet-4-5-20250929-v1-0"]`,
 * one spec on `us.anthropic.claude-sonnet-4-5-20250929-v1:0` (AWS/Bedrock Invocations, Sum,
 * 3600s, threshold 0, GreaterThanThreshold), `unalarmable: []`, `orphaned: []`,
 * `existing_ai_alarms: 0`, `live: true`. The response note measured "1 of 8 invoked
 * model(s) are marked non-ACTIVE by AWS, against 7 further deprecated model(s) available
 * but not invoked, over a catalog of 124" — which supersedes the "0 of 5" that BOTH the
 * route docstring and the panel docblock asserted, each corrected in this change.
 *
 * EVERY FIXTURE CROSSES ITS BRANCH. The `nothing_to_write` fixture keeps
 * `exposure_count: 1` with an empty create/update list, because a fixture with zero
 * exposure would hit the `nothing_exposed` arm first and the gate would pass with the
 * fourth arm deleted.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { AwsEolAlarmPlanResponse, AwsEolAlarmSpec } from '../api/client';
import {
  CREATION_IS_NOT_COVERAGE,
  alarmSentence,
  alarmStage,
  applyGate,
  applyOutcome,
  confirmLabel,
  coverageGap,
  describeWindow,
  notifyGate,
  orphanedFinding,
  writeCount,
} from '../components/govern/alarms/eolAlarmDerive';
import { codeOnly } from './sourceText';

const GOVERN = resolve(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => readFileSync(resolve(GOVERN, ...p), 'utf8');

const ALARM = 'AVA-Govern-eol-model-us-anthropic-claude-sonnet-4-5-20250929-v1-0';

function spec(over: Partial<AwsEolAlarmSpec> = {}): AwsEolAlarmSpec {
  return {
    name: ALARM,
    namespace: 'AWS/Bedrock',
    metric_name: 'Invocations',
    dimensions: [{ Name: 'ModelId', Value: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' }],
    statistic: 'Sum',
    period_seconds: 3600,
    threshold: 0,
    comparison: 'GreaterThanThreshold',
    description: 'AVA Govern: us.anthropic.claude-sonnet-4-5-20250929-v1:0 is marked non-ACTIVE.',
    limitation: 'Says a deprecated model was CALLED, not that anything broke.',
    subject: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    ...over,
  };
}

function plan(over: Partial<AwsEolAlarmPlanResponse> = {}): AwsEolAlarmPlanResponse {
  return {
    dry_run: true,
    applied: [],
    apply_errors: [],
    to_create: [ALARM],
    to_update: [],
    unchanged: [],
    orphaned: [],
    specs: [spec()],
    unalarmable: [],
    exposure_count: 1,
    existing_ai_alarms: 0,
    live: true,
    source: 'cloudwatch-describe-alarms + bedrock-list-foundation-models',
    note: '1 deprecated model(s) in use, 1 alarm(s) planned.',
    ...over,
  };
}

describe('an apply is offered only when it can actually be made', () => {
  it('with no plan in hand there is no apply', () => {
    const g = applyGate(null);
    expect(g.allowed).toBe(false);
    expect(g.kind).toBe('no_plan');
    expect(g.headline).toContain('Build the plan first');
  });

  it('THE MUTATION THAT MATTERS: a failed existing-alarm read blocks the apply', () => {
    // `live` here is `read_ok` from describe_alarms. Dropping this arm offers a write when
    // the create-or-update split is unknown. The fixture keeps a NON-EMPTY to_create and a
    // real exposure, so without this arm the gate would return `ready`.
    const g = applyGate(plan({ live: false }));
    expect(g.allowed).toBe(false);
    expect(g.kind).toBe('diff_failed');
    expect(g.tone).toBe('unknown');
    expect(g.headline).toContain('existing-alarm read failed');
    expect(g.detail).toContain('writing blind');
    expect(g.kind).not.toBe('ready');
  });

  it('zero exposure blocks it, and says an empty plan is the CORRECT answer', () => {
    const g = applyGate(plan({ exposure_count: 0, to_create: [], specs: [] }));
    expect(g.allowed).toBe(false);
    expect(g.kind).toBe('nothing_exposed');
    expect(g.tone).toBe('ok');
    expect(g.detail).toContain('correct result');
  });

  it('real exposure with every alarm already present is a DIFFERENT block', () => {
    // Exposure stays 1 here on purpose: a zero-exposure fixture would be caught by the arm
    // above and this one could be deleted without any test noticing.
    const g = applyGate(plan({ to_create: [], to_update: [], unchanged: [ALARM] }));
    expect(g.allowed).toBe(false);
    expect(g.kind).toBe('nothing_to_write');
    expect(g.headline).toContain('Already covered');
    expect(g.detail).toContain('1 alarm(s) are already in the account');
    // ...and it must NOT claim nothing is exposed, which is the opposite finding.
    expect(g.kind).not.toBe('nothing_exposed');
    expect(g.headline).not.toContain('no deprecated model is being called');
  });

  it('a real plan over a working read is ready, and names the size of the write', () => {
    const g = applyGate(plan());
    expect(g.allowed).toBe(true);
    expect(g.kind).toBe('ready');
    expect(g.headline).toContain('1 alarm(s) would be written');
    expect(g.detail).toContain('real write');
  });

  it('an update counts as a write, because it is a put_metric_alarm too', () => {
    expect(writeCount(plan({ to_create: [], to_update: [ALARM] }))).toBe(1);
    expect(writeCount(plan({ to_create: ['a'], to_update: ['b'] }))).toBe(2);
    expect(writeCount(plan({ to_create: [], to_update: [], unchanged: [ALARM] }))).toBe(0);
    expect(applyGate(plan({ to_create: [], to_update: [ALARM] })).allowed).toBe(true);
  });

  it('the confirm control names the act and its size, not just "confirm"', () => {
    expect(confirmLabel(plan())).toBe('Create 1 CloudWatch alarm');
    expect(confirmLabel(plan({ to_create: ['a', 'b'] }))).toBe('Create 2 CloudWatch alarms');
  });
});

describe('the outcome has four arms and partial is one of them', () => {
  it('a dry run says nothing was written', () => {
    const o = applyOutcome(plan({ dry_run: true }));
    expect(o.kind).toBe('not_applied');
    expect(o.headline).toContain('Nothing was written');
  });

  it('a clean apply names what was written and that it is reversible', () => {
    const o = applyOutcome(plan({ dry_run: false, applied: [ALARM], to_create: [] }));
    expect(o.kind).toBe('applied');
    expect(o.tone).toBe('ok');
    expect(o.headline).toBe('1 alarm(s) written to CloudWatch');
    expect(o.detail).toContain('reversible');
    expect(o.applied).toEqual([ALARM]);
  });

  it('THE ARM THAT MUST NOT BE ROUNDED OFF: some written, some failed', () => {
    const o = applyOutcome(plan({
      dry_run: false,
      applied: [ALARM],
      apply_errors: ['AVA-Govern-eol-model-other: AccessDeniedException'],
      to_create: [],
    }));
    expect(o.kind).toBe('partial');
    expect(o.tone).toBe('warn');
    expect(o.headline).toBe('1 alarm(s) written, 1 failed');
    expect(o.applied).toHaveLength(1);
    expect(o.errors).toHaveLength(1);
    expect(o.detail).toContain('reported rather than undone');
    // Neither of the two single-sided readings, both of which hide half the truth.
    expect(o.kind).not.toBe('applied');
    expect(o.kind).not.toBe('failed');
  });

  it('every write failing leaves the account unchanged, and says so', () => {
    const o = applyOutcome(plan({
      dry_run: false,
      applied: [],
      apply_errors: [`${ALARM}: AccessDeniedException`],
      to_create: [],
    }));
    expect(o.kind).toBe('failed');
    expect(o.tone).toBe('critical');
    expect(o.headline).toContain('No alarm was written');
    expect(o.detail).toContain('account is unchanged');
  });

  it('an apply with no work to do is not reported as alarms created', () => {
    const o = applyOutcome(plan({ dry_run: false, applied: [], to_create: [], unchanged: [ALARM] }));
    expect(o.kind).toBe('applied');
    expect(o.headline).toBe('Nothing needed writing');
    expect(o.headline).not.toContain('written to CloudWatch');
  });

  it('a created alarm is never presented as proof of coverage', () => {
    expect(CREATION_IS_NOT_COVERAGE.headline).toContain('not proof of coverage');
    expect(CREATION_IS_NOT_COVERAGE.detail).toContain('INSUFFICIENT_DATA');
    expect(CREATION_IS_NOT_COVERAGE.detail).toContain('Creation proves the alarm exists');
  });
});

describe('whether anyone will be told, decided before the write', () => {
  it('no topic means the alarms notify nobody, and the warning says so plainly', () => {
    const n = notifyGate('');
    expect(n.notifies).toBe(false);
    expect(n.tone).toBe('warn');
    expect(n.headline).toBe('These alarms will notify nobody');
    expect(n.detail).toContain('actions disabled');
    expect(n.detail).toContain('not a control');
  });

  it('whitespace is not a topic', () => {
    expect(notifyGate('   ').notifies).toBe(false);
  });

  it('a topic means a breach reaches somebody', () => {
    const n = notifyGate('arn:aws:sns:us-east-1:123456789012:ava-govern');
    expect(n.notifies).toBe(true);
    expect(n.tone).toBe('ok');
    expect(n.detail).toContain('reaches somebody');
  });
});

describe('each alarm is described from its own fields', () => {
  it('the recognised shape reads as "the moment this model is called"', () => {
    const s = alarmSentence(spec());
    expect(s.recognised).toBe(true);
    expect(s.text).toContain('AWS/Bedrock Invocations (Sum)');
    expect(s.text).toContain('ModelId=us.anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(s.text).toContain('1-hour window');
    expect(s.text).toContain('called at all');
  });

  it('a changed threshold changes the sentence rather than being ignored', () => {
    // The dangerous version of this function is a hardcoded sentence: it would keep saying
    // "the moment this model is called" over an alarm that fires at 100.
    const s = alarmSentence(spec({ threshold: 100 }));
    expect(s.recognised).toBe(false);
    expect(s.text).toContain('GreaterThanThreshold 100');
    expect(s.text).toContain('does not recognise that rule shape');
    expect(s.text).not.toContain('called at all');
  });

  it('an unfamiliar comparison is declared unfamiliar, not described confidently', () => {
    const s = alarmSentence(spec({ comparison: 'LessThanLowerThreshold' }));
    expect(s.recognised).toBe(false);
    expect(s.text).toContain('LessThanLowerThreshold');
    expect(s.text).toContain('read the alarm settings themselves');
  });

  it('a spec with no dimension says so instead of rendering an empty clause', () => {
    const s = alarmSentence(spec({ dimensions: [] }));
    expect(s.text).toContain('no dimension');
  });

  it('the window is words, and an odd period is not rounded into a lie', () => {
    expect(describeWindow(3600)).toBe('1-hour window');
    expect(describeWindow(86400)).toBe('1-day window');
    expect(describeWindow(7200)).toBe('2-hour window');
    expect(describeWindow(300)).toBe('5-minute window');
    expect(describeWindow(90)).toBe('90-second window');
  });
});

describe('what the plan does not cover is published, in both directions', () => {
  it('an unalarmable model is real exposure that no alarm covers', () => {
    const gaps = coverageGap(plan({
      unalarmable: ['anthropic.claude-v2'],
      exposure_count: 2,
    }));
    const uncovered = gaps.find(g => g.kind === 'uncovered')!;
    expect(uncovered.tone).toBe('critical');
    expect(uncovered.headline).toContain('1 deprecated model(s) in use that NO alarm can cover');
    expect(uncovered.detail).toContain('anthropic.claude-v2');
    expect(uncovered.detail).toContain('masked ARN');
    expect(uncovered.detail).toContain('does not address it');
  });

  it('more alarms than models is a call-form fan-out, not a duplicate', () => {
    const gaps = coverageGap(plan({ specs: [spec(), spec({ name: 'b' })], exposure_count: 1 }));
    const fanOut = gaps.find(g => g.kind === 'fan_out')!;
    expect(fanOut.tone).toBe('neutral');
    expect(fanOut.headline).toBe('2 alarms for 1 model(s)');
    expect(fanOut.detail).toContain('one alarm per call form');
  });

  it('aligned is only reported when there is genuinely no gap', () => {
    const gaps = coverageGap(plan());
    expect(gaps).toHaveLength(1);
    expect(gaps[0].kind).toBe('aligned');
    expect(gaps[0].tone).toBe('ok');
    // An uncovered model must never leave `aligned` as the only finding.
    const withGap = coverageGap(plan({ unalarmable: ['x'], exposure_count: 2 }));
    expect(withGap.some(g => g.kind === 'aligned')).toBe(false);
  });

  it('orphaned alarms are named and explained, never auto-deleted', () => {
    expect(orphanedFinding(plan())).toBeNull();
    const o = orphanedFinding(plan({ orphaned: ['AVA-Govern-eol-model-old'] }))!;
    expect(o.count).toBe(1);
    expect(o.headline).toContain('no longer have an exposed model');
    expect(o.detail).toContain('named rather than deleted');
  });
});

describe('the stage comes from the response, not from which button was pressed', () => {
  it('in-flight states are the component\'s, the rest are the payload\'s', () => {
    expect(alarmStage(null, 'none')).toBe('idle');
    expect(alarmStage(null, 'planning')).toBe('planning');
    expect(alarmStage(plan(), 'applying')).toBe('applying');
    expect(alarmStage(plan({ dry_run: true }), 'none')).toBe('review');
    expect(alarmStage(plan({ dry_run: false }), 'none')).toBe('outcome');
  });

  it('a response that says it wrote is an outcome even if the UI thought it planned', () => {
    // `dry_run` is the backend's own statement about whether it wrote. Deriving the stage
    // from local state instead would show a review screen over a completed write.
    expect(alarmStage(plan({ dry_run: false, applied: [ALARM] }), 'none')).toBe('outcome');
  });
});

describe('the write path is reachable from exactly one place, behind two steps', () => {
  it('the panel is the only file that passes apply: true', () => {
    /**
     * OVER `codeOnly`, AND THE FIRST VERSION OF THIS TEST WAS UNFAILABLE.
     *
     * It asserted `toContain('apply: true')` over the raw file. The panel's own docblock
     * says "the only call in this module that passes `apply: true`", so changing the real
     * call to `apply: false` left the gate GREEN — satisfied by the comment DESCRIBING the
     * line it was meant to defend. Caught by mutation, which is the only thing that would
     * have caught it, and it is the exact failure mode this repo has recorded twice: a
     * substring match met by a sibling mention rather than by the code.
     */
    const panel = codeOnly(read('alarms', 'EolAlarmPlanPanel.tsx'));
    expect(panel).toContain('apply: true');
    // The whole call, not the fragment, so the flag cannot be true on some other call.
    expect(panel).toContain('.planEolAlarms({ apply: true, snsTopicArn: topic.trim() || undefined })');
    // And it is behind the confirm, which is behind the gate AND an explicit arming step.
    expect(panel).toContain('gate.allowed && stage !== \'outcome\'');
    expect(panel).toContain('disabled={!armed || inFlight !== \'none\'}');
    expect(panel).toContain('onClick={runApply}');
  });

  it('the exposure card no longer owns a plan request of its own', () => {
    // It called the planner with `apply: false` and told the reader that creating alarms
    // was "a separate admin action" - an action that existed nowhere. Two surfaces holding
    // the same request is how one of them ends up with the stale copy.
    const card = read('ModelDeprecationExposure.tsx');
    expect(card).toContain('<EolAlarmPlanPanel />');
    expect(card).not.toContain('planEolAlarms');
    expect(card).not.toContain('Creating alarms is a separate admin action');
  });

  it('the superseded "0 of 5" expectation appears only as a quoted correction', () => {
    /**
     * ASSERTED ON ORDER, AND THE TWO OBVIOUS FORMS OF THIS TEST BOTH FAILED TO WORK.
     *
     * The claim lives in a DOCBLOCK, which is the hard case:
     *   · `not.toContain` over the RAW file is RED for documenting its own fix, because the
     *     correction quotes the old sentence verbatim so the next reader can see what
     *     changed. Deleting the quote would be the "correction that lands only in a chat
     *     reply" this repo has a rule about.
     *   · `not.toContain` over `codeOnly` is UNFAILABLE, because `codeOnly` strips block
     *     comments — the whole docblock, claim and correction alike. Caught by mutation:
     *     restoring the stale claim as the file's own assertion left the gate green.
     *
     * So the property asserted is the one that actually matters: the supersession marker
     * comes FIRST, and the stale number appears only after it. A quote inside a correction
     * is downstream of the correction's own heading; a live claim is not.
     */
    const raw = read('ModelDeprecationExposure.tsx');
    const marker = raw.indexOf('DO NOT EXPECT ZERO HERE ANY MORE');
    const stale = raw.indexOf('0 of 5 invoked models are deprecated');
    expect(marker).toBeGreaterThanOrEqual(0);
    // The correction must be WRITTEN DOWN, not merely deleted, or the next author
    // re-measures from scratch or restates the old number.
    expect(stale).toBeGreaterThan(marker);
    expect(raw).toContain('1 of 8');
    expect(raw).toContain('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
    expect(raw).toContain('2027-04-08');
  });

  it('the apply is not offered when the gate blocks, as an ABSENCE not a disabled button', () => {
    const panel = read('alarms', 'EolAlarmPlanPanel.tsx');
    // The confirm block is inside `gate.allowed && ...`, so a blocked state renders no
    // control at all rather than a greyed one that invites a hunt for the permission.
    expect(panel).toContain('{gate.allowed && stage !== \'outcome\' ? (');
    expect(panel).toContain('{gate.headline}');
    expect(panel).toContain('{gate.detail}');
  });

  it('the gate card does not speak in the future tense over a completed write', () => {
    /**
     * FOUND BY DRIVING THE APPLY, not by reading the code, and it is the kind of defect
     * only a real run produces. `applyGate` reads the diff the backend computed BEFORE the
     * write, so `to_create` is still populated in the apply response. The gate therefore
     * still returned `ready` — "1 alarm(s) would be written to CloudWatch. This is a real
     * write to the governed account." — rendered directly above "1 alarm(s) written to
     * CloudWatch". Two cards, opposite tenses, one act.
     */
    const panel = codeOnly(read('alarms', 'EolAlarmPlanPanel.tsx'));
    // The gate card and the confirm block each carry their own `stage !== 'outcome'`, so
    // neither can survive a completed write. Counted rather than matched once: a single
    // `toContain` would be satisfied by the confirm block's copy alone, which is the exact
    // substring trap that made the `apply: true` assertion above unfailable.
    expect(panel.match(/stage !== 'outcome'/g) ?? []).toHaveLength(2);
    expect(panel).toContain('{gate.headline}');
    // The derive is UNCHANGED and still returns `ready` for that payload, which is correct
    // of the diff it was given. The fix is what the panel RENDERS, never what the derive
    // returns - this module's standing rule.
    const stillReady = applyGate(plan({ dry_run: false, applied: [ALARM] }));
    expect(stillReady.kind).toBe('ready');
    expect(stillReady.headline).toContain('would be written');
  });

  it('every alarm\'s limitation is RENDERED, not hidden in a tooltip', () => {
    const panel = read('alarms', 'EolAlarmPlanPanel.tsx');
    // It sits above a confirm control; a caveat that needs a hover is one nobody reads
    // before approving a write.
    expect(panel).toContain('{spec.limitation}');
    expect(panel).toContain('What it cannot tell you');
  });
});

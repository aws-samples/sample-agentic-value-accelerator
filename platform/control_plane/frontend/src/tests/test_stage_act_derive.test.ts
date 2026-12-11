/**
 * EVERY PIPELINE STAGE HAS A DECIDED ACT, AND A CLAIMED WRITE IS A REAL ENDPOINT.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS GATES
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The user asked for every step to be "fully functional". Answering that needs a claim
 * about capability, and a claim about capability is exactly the kind this repo has had to
 * retract before — a prior audit found "25 write endpoints" overstating reality because a
 * POST that wrote nothing was counted, and found three modules whose `act_verdicts` were
 * wrong because nobody checked them against the route table.
 *
 * So two properties:
 *
 *   1. THE TABLE IS TOTAL over `LOOP_STAGES`. A new stage cannot be added without someone
 *      deciding whether it acts — the alternative is a stage silently defaulting to "no
 *      act" and the board claiming full coverage anyway.
 *   2. EVERY CLAIMED WRITE NAMES A REAL ENDPOINT, in the shape the client actually calls.
 *      A `kind: 'write'` with an endpoint nothing serves is a dead button, which is the
 *      defect the earlier audit found. Checked against `api/client.ts`, which is the
 *      INDEPENDENT population here: it is maintained for the app, not for this test.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  STAGE_ACTS,
  actProofSentence,
  actProofTally,
  actReachTally,
  awsApisReachable,
  reachLabel,
  stageActSentence,
  stageActTally,
  type StageActKind,
} from '../components/govern/loop/stageActDerive';
import { LOOP_STAGES } from '../components/govern/loop/useModelControlLoop';
import { codeOnly } from './sourceText';

/**
 * EVERY API CALL SITE IN THE FRONTEND, concatenated. NOT just `api/client.ts`.
 *
 * MY FIRST VERSION SCANNED ONLY `client.ts` AND REPORTED A FALSE POSITIVE. It flagged
 * `approve: POST /approval-requests/{id}/approve` as a dead button. The write is real and
 * IS called - from `src/components/approvals/api.ts:141`, a second API module I had not
 * thought to look in. So the gate accused the app of a defect that was the gate own.
 *
 * The population is therefore "does ANY frontend source call this path", which is a walk
 * of `src/` minus tests. Tests are excluded deliberately: a path appearing only in a test
 * fixture is not a call site, and counting one would let a dead button pass.
 */
function allFrontendSource(): string {
  const root = join(__dirname, '..');
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'tests' || e.name === 'node_modules') continue;
      // EXCLUDE THE FILE THAT MAKES THE CLAIM. Caught by inspection immediately after
      // widening the population: `stageActDerive.ts` CONTAINS the endpoint strings, and it
      // lives under `src/`, so including it made this assertion satisfy itself - the
      // self-summing shape this repo has found 29 times. With it excluded, a claimed write
      // must be called by some OTHER file, which is the only version of this check that
      // means anything.
      if (e.name === 'stageActDerive.ts') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(e.name)) out.push(readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return codeOnly(out.join(String.fromCharCode(10)));
}

const CLIENT = allFrontendSource();

/** The path half of an endpoint string, with `{param}` placeholders left in. */
function pathOf(endpoint: string): string {
  return endpoint.replace(/^[A-Z]+\s+/, '');
}

describe('every stage has a decided act', () => {
  it('the table is TOTAL over LOOP_STAGES, both directions', () => {
    // Total, so a new stage fails to compile without a decision. Asserted as a value too,
    // because `Record<LoopStage, …>` is satisfied by a widened key type at runtime.
    expect(Object.keys(STAGE_ACTS).sort()).toEqual([...LOOP_STAGES].sort());
    for (const s of LOOP_STAGES) {
      expect(STAGE_ACTS[s], s).toBeTruthy();
      expect(STAGE_ACTS[s].kind, s).toBeTruthy();
    }
  });

  it('every entry carries a reason a reader could act on', () => {
    for (const s of LOOP_STAGES) {
      const act = STAGE_ACTS[s];
      // A capability claim with no explanation is one nobody can check.
      expect(act.why.length, s).toBeGreaterThan(80);
    }
  });

  it('only three kinds exist, and each is used deliberately', () => {
    const valid: StageActKind[] = ['write', 'navigate', 'none'];
    for (const s of LOOP_STAGES) {
      expect(valid, s).toContain(STAGE_ACTS[s].kind);
    }
  });
});

describe('a claimed write names a real endpoint', () => {
  it('every write has an endpoint and every non-write has none', () => {
    // The asymmetry matters: a `none` carrying an endpoint would be a stage that CAN act
    // while telling the board it cannot, which is the inverse of the usual defect and
    // just as wrong.
    for (const s of LOOP_STAGES) {
      const act = STAGE_ACTS[s];
      if (act.kind === 'write') {
        expect(act.endpoint, s).toBeTruthy();
        expect(act.endpoint, s).toMatch(/^(POST|PUT|PATCH|DELETE) \//);
      } else {
        expect(act.endpoint, s).toBeNull();
      }
    }
  });

  it('EVERY claimed write path is one the client actually calls', () => {
    /**
     * THE INDEPENDENT POPULATION. `api/client.ts` is maintained for the app rather than
     * for this test, so agreement between it and the table is a real cross-check rather
     * than a tautology. A write claimed here but absent there is a DEAD BUTTON — which is
     * precisely what an earlier audit of this repo found across three modules.
     *
     * Matched on the path with `{param}` segments relaxed, because the client builds those
     * by interpolation and the literal never appears.
     */
    const missing: string[] = [];
    for (const s of LOOP_STAGES) {
      const act = STAGE_ACTS[s];
      if (act.kind !== 'write' || !act.endpoint) continue;
      // `{change,decommission,eol-alarms}` is a brace SET, not a path param: check each.
      const raw = pathOf(act.endpoint);
      const set = /\{([a-z0-9-]+(?:,[a-z0-9-]+)+)\}/.exec(raw);
      const candidates = set
        ? set[1].split(',').map((leaf) => raw.replace(set[0], leaf))
        : [raw];
      for (const cand of candidates) {
        /**
         * MATCHED ON PATH SEGMENTS, NOT THE WHOLE PATH, and the reason is a real limitation
         * rather than a shortcut. `src/components/approvals/api.ts` builds its URLs by
         * interpolation - `const R = '/api/v1/approval-requests'` then a template literal
         * joining R, the id and "approve" - so the full path NEVER appears contiguously in
         * any source file. A whole-path matcher reported that real, called endpoint as a dead
         * button, which is the second false positive this assertion produced about the same
         * write.
         *
         * So: every non-parameter segment must appear as `/<segment>`. That is
         * interpolation-tolerant and still specific - a genuinely absent endpoint has no
         * mention of its distinctive leaf. It is WEAKER than a whole-path match, and the
         * weakness is stated here rather than hidden: this proves the segments are
         * referenced somewhere, not that they are referenced together.
         */
        const segments = cand.split('/')
          .filter(Boolean)
          .filter((seg) => !/^\{.*\}$/.test(seg))
          .filter((seg) => seg !== 'api' && seg !== 'v1');
        expect(segments.length, cand).toBeGreaterThan(0);
        const absent = segments.filter((seg) => !CLIENT.includes('/' + seg));
        if (absent.length > 0) missing.push(`${s}: ${cand} (no call site mentions /${absent.join(', /')})`);
      }
    }
    expect(missing, 'claimed writes the client does not call').toEqual([]);
  });

  it('the BILLABLE writes say so, because the cost is the reason they confirm', () => {
    // `schedule` and `submit` both spend money. A reader deciding whether to click needs
    // that in the tooltip, not in a commit message.
    expect(STAGE_ACTS.schedule.why).toMatch(/BILLABLE/);
    expect(STAGE_ACTS.submit.why).toMatch(/BILLABLE/);
    // ...and `gate` is explicitly NOT billable, because conflating the two would make
    // every write look equally expensive and the real ones less alarming.
    expect(STAGE_ACTS.gate.why).toMatch(/NOT billable/);
  });
});

describe('the capability sentence is derived, never typed', () => {
  it('the tally sums to the stage count', () => {
    const t = stageActTally();
    expect(t.write + t.navigate + t.none).toBe(t.total);
    expect(t.total).toBe(LOOP_STAGES.length);
  });

  it('six of seven write, and the seventh has nothing to write', () => {
    // MEASURED, and recorded as a value so a regression in either direction is visible:
    // a stage losing its write, or a `none` quietly becoming a claimed write.
    const t = stageActTally();
    expect(t.write).toBe(6);
    expect(t.none).toBe(1);
    expect(t.navigate).toBe(0);
    expect(STAGE_ACTS.score.kind).toBe('none');
  });

  it('the sentence NAMES the non-writing stage rather than leaving a bare fraction', () => {
    // "6 of 7 can act" invites the question about the seventh, and the answer is good:
    // there is nothing to write. A bare fraction would read as a gap.
    const s = stageActSentence();
    expect(s).toContain('6 of 7 stages can act');
    expect(s).toContain('score');
    expect(s).toMatch(/nothing to write/);
  });

  it('the sentence is computed from the table, not a literal', () => {
    // Proven by VALUE: the derive's own output must track the table. A hand-typed
    // sentence would survive a stage losing its write, which is the whole risk.
    const t = stageActTally();
    expect(stageActSentence()).toContain(`${t.write} of ${t.total}`);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// THE ACT LENS: what a write actually MUTATES
// ════════════════════════════════════════════════════════════════════════════════════════

describe('an act that changes AWS is distinguished from one that records a decision', () => {
  /**
   * USER FRAMING: *"ensuring that we can actually interact with our AWS services via AVA
   * Govern"*. `kind: 'write'` cannot answer that question, and conflating the two is the
   * most expensive belief this module could create — a reader who records a decommission
   * and sees a success toast may think the model is retired. Nothing in AWS changed.
   */
  it('every write declares its reach, and no non-write claims one', () => {
    // TOTALITY IN BOTH DIRECTIONS. A write with `reach: null` would be a capability claim
    // with no stated consequence; a `none` stage with a reach would describe the reach of
    // something that does not happen.
    for (const stage of LOOP_STAGES) {
      const act = STAGE_ACTS[stage];
      if (act.kind === 'write') {
        expect(act.reach, `${stage} writes but declares no reach`).not.toBeNull();
        // Paired positive, because `not.toBeNull()` PASSES against `undefined` in vitest
        // 4.1.2 - a deleted field would otherwise satisfy the line above.
        expect(['aws', 'record', 'both']).toContain(act.reach!.to);
      } else {
        expect(act.reach, `${stage} cannot act but declares a reach`).toBeNull();
      }
    }
  });

  it('names a real AWS API wherever it claims to change AWS', () => {
    /**
     * Every `api` was traced from the route to the boto3 call in the service on
     * 2026-11-10, not inferred from the endpoint name. Asserted as exact membership so a
     * fifth API cannot appear without someone having traced it, and so one going missing
     * fails rather than silently shrinking the claim.
     */
    expect(awsApisReachable()).toEqual([
      'bedrock:CreateEvaluationJob',
      'cloudwatch:PutMetricAlarm',
      'iam:PutRolePolicy',
      'scheduler:UpdateSchedule',
    ]);
    // SERVICE-QUALIFIED, every one. A bare `PutRolePolicy` is not checkable against an IAM
    // policy, which is the thing a reader will want to do with this list.
    for (const api of awsApisReachable()) {
      expect(api, `${api} must be service-qualified`).toMatch(/^[a-z0-9-]+:[A-Z][A-Za-z]+$/);
    }
  });

  it('counts AWS-changing and record-only acts, and does NOT make them a partition', () => {
    /**
     * `both` counts toward BOTH tallies deliberately, so the two do not sum to the write
     * count. `operate` really does have one endpoint that calls `cloudwatch:PutMetricAlarm`
     * and two that only record, and forcing it into one bucket would be a lie whichever
     * bucket won.
     *
     * Asserted as the exact shape, including the overlap, so a future author who "fixes"
     * the arithmetic by making it partition has to come here and read why it does not.
     */
    const r = actReachTally();
    expect(r.writes).toBe(stageActTally().write);
    expect(r.changesAws).toBe(4);
    expect(r.recordsOnly).toBe(3);
    expect(r.both).toBe(1);
    // THE OVERLAP IS REAL AND IS THE POINT: 4 + 3 > 6.
    expect(r.changesAws + r.recordsOnly).toBeGreaterThan(r.writes);
    expect(r.changesAws + r.recordsOnly - r.both).toBe(r.writes);
  });

  it('the published sentence states how many acts reach AWS, not just how many exist', () => {
    const s = stageActSentence();
    const r = actReachTally();
    expect(s).toContain(`${r.changesAws} of those change AWS`);
    // Computed, not literal: a stage losing its AWS reach must change this sentence.
    expect(s).toContain('6 of 7 stages can act');
  });

  it('the registry REACHES A SURFACE, which it did not until 2026-11-10', () => {
    /**
     * ══════════════════════════════════════════════════════════════════════════════════════
     * THIS WHOLE FILE WAS DEFENDING A DERIVE THAT RENDERED NOWHERE
     * ══════════════════════════════════════════════════════════════════════════════════════
     *
     * `stageActSentence()` and `STAGE_ACTS` had NO component consumer at all. Every
     * assertion here passed over a capability table that no reader could see — found by
     * grepping the BUILT BUNDLE for the sentence's own words and getting zero, after the
     * derive had been gated for a day.
     *
     * That is the terminal-field defect this repo has recorded before, where `hop_coverage`
     * was computed, rendered in one component and consumed by nothing. A derive whose
     * output reaches no surface proves nothing about the product, however well tested.
     *
     * So this asserts the CONSUMPTION, not just the computation: the board imports the
     * registry and renders both the sentence and a per-stage chip. A future refactor that
     * deletes the render keeps every other test in this file green and fails here.
     */
    const board = codeOnly(readFileSync(
      join(__dirname, '..', 'components', 'govern', 'loop', 'ModelLoopView.tsx'), 'utf8',
    ));
    expect(board).toContain("from './stageActDerive'");
    // THE SENTENCE IS CALLED, not merely imported. An unused import satisfies the line
    // above and is exactly how this went terminal in the first place.
    expect(board).toContain('{stageActSentence()}');
    // And the per-stage reach is rendered with its label as the tooltip.
    expect(board).toContain('reachLabel(stage.view.stage)');

    /**
     * THE CHIP TABLE IS DERIVED FROM `STAGE_ACTS`, not hand-kept. A
     * `Record<LoopStage, ...>` written out by hand here would be the shape this repo has
     * found unsafe twenty-nine times: deleting an entry would silently drop a chip.
     */
    expect(board).toContain('LOOP_STAGES.map((s) => {');
    expect(board).toContain('STAGE_ACTS[s]');
    // Every reach arm must have a chip, or a stage renders nothing where a consequence
    // belongs. Asserted by exhausting the union in the source rather than by counting
    // chips, because the `never` default is what makes it total.
    for (const arm of ["case 'aws':", "case 'record':", "case 'both':"]) {
      expect(board, `the chip table does not handle ${arm}`).toContain(arm);
    }
    expect(board).toContain('const unhandled: never = reach;');
  });

  it('a record-only act SAYS the estate is unchanged, in words a reader will act on', () => {
    /**
     * The label is what reaches a tooltip, so the wording is the deliverable. "Records a
     * decision" alone is not enough - it is the "nothing in AWS changes" clause that stops
     * someone believing a model was retired.
     */
    const approve = reachLabel('approve')!;
    expect(approve).toContain('Nothing in AWS changes');
    expect(approve).toContain('keeps behaving exactly as it did before');

    // And an AWS act names its call rather than being vague about having done something.
    expect(reachLabel('enforce')).toContain('iam:PutRolePolicy');
    expect(reachLabel('schedule')).toContain('scheduler:UpdateSchedule');

    // The BOTH case must say both halves, or it will be read as whichever half the reader
    // already expected.
    const operate = reachLabel('operate')!;
    expect(operate).toContain('cloudwatch:PutMetricAlarm');
    expect(operate).toContain('change nothing in AWS');

    // A stage that cannot act has no label at all, rather than an empty string that would
    // render as a blank tooltip.
    expect(reachLabel('score')).toBeNull();
  });
});

/**
 * THE PROOF FIELD: has each AWS-reaching act ever actually run.
 *
 * The population is DERIVED from `reach`, never listed here — that is the whole point.
 * A hand-kept array of "the AWS stages" would be the repo's most-repeated gate defect:
 * deleting an entry would delete its own test and nothing would notice.
 */
describe('every act that changes AWS declares whether it has ever run', () => {
  const awsStages = LOOP_STAGES.filter((s) => {
    const r = STAGE_ACTS[s].reach;
    return r !== null && (r.to === 'aws' || r.to === 'both');
  });

  it('proof is present EXACTLY when the act reaches AWS, both directions', () => {
    // The fixture must cross the boundary or this proves nothing: there has to be at
    // least one AWS act and one non-AWS act in the table.
    expect(awsStages.length).toBeGreaterThan(0);
    const nonAws = LOOP_STAGES.filter((s) => !awsStages.includes(s));
    expect(nonAws.length).toBeGreaterThan(0);

    for (const s of awsStages) {
      expect(STAGE_ACTS[s].proof, `${s} reaches AWS and must declare proof`).not.toBeNull();
      // Paired positive assertion: `not.toBeNull()` PASSES against `undefined`, so a
      // deleted field would slip through it alone. This repo measured 508 such blind
      // negatives; the pairing is the documented fix.
      expect(['exercised', 'never']).toContain(STAGE_ACTS[s].proof!.state);
    }
    for (const s of nonAws) {
      expect(STAGE_ACTS[s].proof, `${s} does not reach AWS and must not claim proof`)
        .toBeNull();
    }
  });

  it('the tally is an accounting identity over the derived population', () => {
    const t = actProofTally();
    expect(t.awsActs).toBe(awsStages.length);
    expect(t.exercised + t.never).toBe(t.awsActs);
    // And it agrees with the reach tally, which counts the same population a different
    // way. Two independent derivations of one number.
    expect(t.awsActs).toBe(actReachTally().changesAws);
  });

  it('an exercised act carries a DATE and the command that showed it', () => {
    const exercised = awsStages.filter((s) => STAGE_ACTS[s].proof!.state === 'exercised');
    expect(exercised.length).toBeGreaterThan(0);
    for (const s of exercised) {
      const p = STAGE_ACTS[s].proof as { state: 'exercised'; on: string; evidence: string };
      // A date, so a stale claim is visible as stale rather than timeless.
      expect(p.on, `${s} proof needs a date`).toMatch(/20\d\d-\d\d-\d\d/);
      // Evidence must name a real command. "We tested it" is the thing this blocks.
      expect(p.evidence, `${s} evidence must name a verifying command`)
        .toMatch(/aws \w[\w-]*/);
      expect(p.evidence.length).toBeGreaterThan(40);
    }
  });

  it('a never-run act says WHAT STOPS IT, not just that it has not run', () => {
    const never = awsStages.filter((s) => STAGE_ACTS[s].proof!.state === 'never');
    for (const s of never) {
      const p = STAGE_ACTS[s].proof as { state: 'never'; why: string };
      expect(p.why.length, `${s} must explain why`).toBeGreaterThan(60);
    }
    // On this account `enforce` is the one, and its reason must be the REFUSAL rather
    // than an absence - the distinction the whole 2026-11-11 correction turns on. If
    // enforce ever becomes exercised this flips to the branch above and this assertion
    // stops applying, which is correct.
    /**
     * `enforce` CROSSED THIS BOUNDARY on 2026-11-11, so both arms are graded. The old
     * form was `if (state === 'never') { ... }` with no else -- which went VACUOUS the
     * moment the act was proven, silently grading nothing. A conditional with one arm is
     * a gate that disappears when the condition changes.
     */
    const enforceProof = STAGE_ACTS.enforce.proof!;
    if (enforceProof.state === 'never') {
      const why = (enforceProof as { why: string }).why;
      expect(why).toMatch(/refus/i);
      expect(why).toMatch(/floor|incomplete/i);
      // It must NOT claim the control is missing - that was the false claim corrected
      // across 18 sites on 2026-11-11.
      expect(why).not.toMatch(/not built|no apply path|no code path/i);
      expect(why).toMatch(/built/i);
    } else {
      // Proven. The evidence has to name the VERIFICATION and the UNDO, because this is
      // the only act that writes a governed account's identity layer: an apply whose
      // removal is unproven is not a reversible act.
      const ev = (enforceProof as { evidence: string }).evidence;
      expect(ev).toMatch(/get-role-policy/);
      expect(ev).toMatch(/AvaModelGovernanceDeny/);
      expect(ev).toMatch(/revert|DeleteRolePolicy/i);
      // And it must record that the write was PARTIAL by design, naming the exclusion,
      // so "9 roles" is never read as "every role in the plan".
      expect(ev).toMatch(/9 roles written and 1 excluded/);
      // Verified independently of the response, not from its own success claim.
      expect(ev).toMatch(/INDEPENDENTLY/);
    }
  });

  it('the sentence NAMES the unproven acts rather than only counting them', () => {
    const sentence = actProofSentence();
    const t = actProofTally();
    /**
     * BOTH ARMS ASSERTED, because the account crossed this boundary on 2026-11-11 when
     * `enforce` became exercised and `never` went to 0. The old form asserted
     * `"${exercised} of ${awsActs}"` unconditionally and went red on the all-proven
     * wording -- a test that only knew one state.
     */
    if (t.never === 0) {
      expect(sentence).toBe(
        `All ${t.awsActs} acts that change AWS have been run against this account.`,
      );
      expect(sentence).not.toMatch(/not yet run/i);
    } else {
      expect(sentence).toContain(`${t.exercised} of ${t.awsActs}`);
    }
    if (t.never > 0) {
      // Naming matters: a bare "3 of 4" invites the assumption that the missing one is
      // arbitrary, and it is the only act that can stop a model being invoked.
      for (const s of awsStages.filter((x) => STAGE_ACTS[x].proof!.state === 'never')) {
        expect(sentence, `the sentence must name ${s}`).toContain(s);
      }
      expect(sentence).toMatch(/never exercised/i);
    }
  });

  it('the proof reaches a SURFACE - the derive is not terminal', () => {
    /**
     * The defect this file's own module shipped on 2026-11-10: `stageActSentence` was
     * fully tested and had NO component consumer, so a capability table nobody could
     * see. A proof field with no reader would repeat it exactly.
     */
    const view = codeOnly(readFileSync(
      join(__dirname, '../components/govern/loop/ModelLoopView.tsx'), 'utf8',
    ));
    expect(view).toContain('actProofSentence()');
    /**
     * The per-stage evidence must reach a tooltip too, not just the summary line.
     *
     * ASSERTED AS THE WHOLE CALL SITE, AND COUNTED. A bare
     * `toContain('awsMarkerTitle')` SURVIVED the mutation that deleted the call and left
     * `title={undefined}` — because the function's own DEFINITION in this same file
     * satisfies the substring. That is this repo's most-repeated gate defect in its
     * source-assertion form, and it was live in this very test until mutation found it.
     * Two occurrences: the definition and exactly one call.
     */
    expect(view).toContain('title={awsMarkerTitle(s.view.stage)}');
    expect(view.match(/awsMarkerTitle/g)).toHaveLength(2);
    expect(view).toContain('AWS_MARKER_CLASS[s.view.stage]');
    // And the marker's population must be DERIVED, not a literal list of stage names.
    expect(view).toContain('REACH_TOUCHES_AWS');
    expect(view).toMatch(/reach\.to === 'aws' \|\| reach\.to === 'both'/);
  });
});

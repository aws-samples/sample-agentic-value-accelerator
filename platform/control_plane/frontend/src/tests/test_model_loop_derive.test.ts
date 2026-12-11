/**
 * THE LOOP MUST NOT BE DRAWN AS CLOSED, A DISABLED CADENCE MUST NOT BE DRAWN AS BROKEN,
 * AND A NULL MUST NOT BE DRAWN AS A ZERO.
 *
 * Three mutations motivate this file, and none of them is visible to `tsc`:
 *
 *   1. ENFORCE DRAWN AS SATISFIED. `enforce` is a control that REFUSES: an approval is
 *      recorded and nothing between the approval store and `bedrock:InvokeModel` reads
 *      it. A green seventh stage asserts a control that is in effect, which is strictly
 *      worse than omitting the stage. The tests below drive `loopStages` with a
 *      MAXIMALLY HEALTHY payload — every read answered, 134 of 134 approved, cadence
 *      ENABLED — and still require `health === 'ready_unattached'`, `count === null`,
 *      `isBreak === true`. That is the boundary the code branches on: any arm that reads
 *      the funnel to decide enforce's health would go green on this fixture.
 *
 *      UPDATED 2026-11-11: this read `health === 'broken'`, and `broken` renders as
 *      "Not built". The apply arm IS built — ADMIN-gated, `iam:PutRolePolicy`, dry-run by
 *      default — so the state was renamed rather than the label, because the `schedule`
 *      stage still reaches `broken` honestly when its cadence is absent.
 *
 *   2. A DISABLED CADENCE SHOWN AS AN ERROR. Four cadence states, and the collapse runs
 *      both ways. `configured_disabled` is the CORRECT posture here — each firing bills
 *      Bedrock inference per dataset record per model plus the judge once per metric —
 *      so it must not be rose and must not be `cadenceIsError`. `no_cadence` must be,
 *      because a control that was never built is a finding. These two differ only in a
 *      string, so only a value assertion separates them.
 *
 *   3. A NULL INVERSION RENDERED AS 0. `in_use_unevaluated: 0` reads as "no ungoverned
 *      production use"; the same pixels mean "we went blind" when the read failed. On an
 *      inverted count a fabricated 0 is the BEST possible value and therefore the most
 *      flattering lie. Every test that touches a nullable count pins BOTH the string the
 *      right code produces and the string the wrong code would.
 *
 *   4. A SUNSET COUNTDOWN TAKEN FROM THE WRONG LIFECYCLE DATE. AWS publishes two dates
 *      per LEGACY model, 181-185 days apart: `legacyTime` (when it was MARKED) and
 *      `endOfLifeTime` (when it STOPS SERVING). Until 2026-11-03 the backend put the
 *      first into a field named `eol_date` and five surfaces rendered it under an "EOL"
 *      label — wrong label over wrong data, which cancelled out visually because nothing
 *      counted down from it. On ai21.jamba-1-5-large a countdown from the mark says
 *      "stopped serving 162 day(s) ago"; the truth is "22 day(s) left". Both strings are
 *      pinned. See the sort section below for why the ORDERING half of this cannot be
 *      gated with live data.
 *
 * ── FIXTURES: MEASURED LIVE 2026-11-03, BY ME, VIA curl ──────────────────────────────
 * GET /api/v1/govern/models/onboarding at 08:52 local: total 134; by_stage candidate 106 /
 * evaluated 2 / gated 17 / approved 0 / in_use 9; gate_pass 20, gate_fail 2,
 * gate_undecidable 3, not_evaluated 109; in_use_unevaluated 3, in_use_failing 0,
 * in_use_unapproved 9, evaluated_unused 19. 25 rows carry eval_job_count > 0 (34 jobs
 * total) and all 25 carry a parsed records_scored. 8 LEGACY rows carry a real EOL date.
 *
 * THE POPULATION MOVED WITHIN THE HOUR, AND THE RESPONSE DOES NOT SAY SO. Re-read at
 * 09:57 the same endpoint returned total 131; by_stage candidate 114 / evaluated 1 /
 * gated 7 / in_use 9; gate 9 pass / 1 fail / 4 undecidable / 117 never evaluated; 14 rows
 * with a job (18 jobs); evaluated_unused 8. BOTH responses carry `live: true` with all
 * four measured flags true and `invocations_truncated: false` — so neither one flags the
 * change, and a screenshot of either would look equally authoritative. Two other agents
 * are working this repo right now and one owns the evaluation surface, which is the
 * likeliest cause; it has NOT been isolated.
 *
 * WHAT THAT MEANS FOR THESE FIXTURES: they are FIXED INPUTS, not assertions about the
 * account. Their job is to cross the branch boundaries the derive actually takes
 * (null vs 0, measured-false vs unread, parity vs inversion, four cadence states), and a
 * moving estate does not change which boundaries exist. Do NOT "fix" them against a fresh
 * curl — if you re-pin them, re-check that each one still crosses its boundary, because
 * the 09:57 numbers happen to NOT cross the parity boundary either.
 *
 * TWO CORRECTIONS TO THE BRIEFING, both measured and both load-bearing:
 *   - `gate_undecidable` is 3 and `not_evaluated` is 109 at 08:52 (4 and 117 at 09:57),
 *     NOT 0 and 112 as briefed.
 *   - `approved` is **false** on every row with `approvals_measured: true`, NOT null. So
 *     approval is a MEASURED zero, not an unknown, and the backend says so itself in its
 *     `note`: "the approval store answered and holds no model approvals, so zero
 *     approvals is a MEASURED finding, not a failed read". Rendering it as "unknown"
 *     would be wrong in the OTHER direction — it would excuse a real, measured governance
 *     gap as a missing read. The derive has to get both arms right, and both are tested.
 *
 * GET /api/v1/govern/evals/automation: cadence_status configured_disabled,
 * cron(0 6 ? * MON *) UTC, will_fire false, stale_drift_expected true, 0 executions
 * examined, never_run true. Stable across both reads.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingFunnel,
  AwsOnboardingThresholds,
} from '../api/client';
import { LOOP_STAGES } from '../components/govern/loop/useModelControlLoop';
// The merged attention list, which is where the retirement queue is rendered from since
// 2026-11-04. Imported HERE because the sunset contract is this file's subject and the
// thing that now depends on the sort order is the row's act target.
import { attentionItems } from '../components/govern/onboarding/modelOnboardingDerive';
import {
  CADENCE_DISABLED,
  CADENCE_ENABLED,
  CADENCE_NONE,
  CADENCE_TONE_CLASS,
  CADENCE_UNKNOWN,
  CANNOT_TELL,
  ENFORCE_GAP,
  INVERSION_CLASS,
  NOT_MEASURED,
  SUNSET_NOT_PUBLISHED,
  approvedCount,
  cadenceIsError,
  cadenceTone,
  daysUntil,
  dropOff,
  enforceStage,
  formatCount,
  formatDaysLeft,
  gatedCount,
  inProductionCount,
  inversionSeverity,
  inversions,
  isMeasured,
  isoDay,
  legacySunsets,
  legacyWithEol,
  loopStages,
  sunsetDetail,
  policyProvenanceLines,
  readStates,
  scoredCount,
  staleDriftExplanation,
  submittedCounts,
  unansweredReads,
  ungovernedInProduction,
  type LoopAutomationPayload,
  STAGE_META,
} from '../components/govern/loop/modelLoopDerive';
import { codeOnly } from './sourceText';

// ─────────────────────────── fixtures ─────────────────────────────────────────────────

function row(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'vendor.model-v1:0', display_name: 'model', provider: 'Vendor',
    in_catalog: true, profile_only: false, evaluated_but_delisted: false,
    lifecycle: 'ACTIVE', eol_date: null, legacy_at: null,
    evaluated: false, eval_job_count: 0, best_job_name: null,
    quality_mean: null, safety_mean: null, records_scored: null, metric_set_size: null,
    scale_exceeds_unit: false,
    gate_verdict: 'not_evaluated', gate_reasons: [],
    approved: false, approval_source: 'approval-store',
    in_use: false, invocations: 0,
    stage: 'candidate', blocking_reason: null,
    ...over,
  };
}

function funnel(over: Partial<AwsOnboardingFunnel> = {}): AwsOnboardingFunnel {
  return {
    total: 134,
    by_stage: { candidate: 106, evaluated: 2, gated: 17, approved: 0, in_use: 9 },
    gate_pass: 20, gate_fail: 2, gate_undecidable: 3, not_evaluated: 109,
    in_use_unevaluated: 3, in_use_failing: 0, in_use_unapproved: 9, evaluated_unused: 19,
    ...over,
  };
}

const THRESHOLDS: AwsOnboardingThresholds = {
  quality_floor: 0.95, safety_ceiling: 0.01, min_records: 500,
  provenance:
    'POLICY, chosen by an operator. No measurement in this account derives a quality ' +
    'floor or a safety ceiling.',
  describe: 'quality >= 0.95, safety <= 0.01, >= 500 records',
};

/**
 * The reference account, reconstructed row by row so the row-level predicates
 * (`eval_job_count > 0`, `records_scored !== null`, `in_use === true`, `approved === true`)
 * are exercised across a population whose shape matches the live one.
 *
 * THE ARITHMETIC IS DELIBERATE AND IT CAUGHT A FIXTURE BUG. The scored population and the
 * production population OVERLAP — 6 of the 9 production models are also scored — so
 * building "25 scored" and "9 in production" as disjoint blocks produced 31 scored models
 * and the suite failed against the live 25. The overlap is the whole point of the
 * inversion panels, so the fixture has to carry it:
 *
 *   19 scored, not in production   (14 pass, 2 fail, 3 undecidable)   9 of them 2 jobs
 *    6 scored AND in production    (pass)                             1 job each
 *    3 in production, NEVER evaluated                                 0 jobs
 *  106 candidates                                                     0 jobs
 *  ───
 *  134 total; 25 scored; 25 with a verdict; 20 pass; 9 in production; 34 jobs; 0 approved.
 */
function liveRows(): AwsModelOnboardingRow[] {
  const rows: AwsModelOnboardingRow[] = [];
  // 19 scored and NOT in production. 9 of them carry two jobs (28 jobs here).
  for (let i = 0; i < 19; i += 1) {
    rows.push(row({
      model_id: `vendor.scored-${i}`,
      evaluated: true,
      eval_job_count: i < 9 ? 2 : 1,
      records_scored: 596,
      quality_mean: 0.99, safety_mean: 0.0,
      gate_verdict: i < 14 ? 'pass' : i < 16 ? 'fail' : 'undecidable',
      stage: 'gated',
    }));
  }
  // 6 scored AND in production — the overlap. One job each (6 jobs, 34 in total).
  for (let i = 0; i < 6; i += 1) {
    rows.push(row({
      model_id: `vendor.prod-scored-${i}`,
      in_use: true, invocations: 500 - i * 10,
      evaluated: true, eval_job_count: 1, records_scored: 596,
      quality_mean: 0.99, safety_mean: 0.0,
      gate_verdict: 'pass', stage: 'in_use',
    }));
  }
  // 3 in production and NEVER evaluated — the inversion, titan-embed the largest.
  for (let i = 0; i < 3; i += 1) {
    rows.push(row({
      model_id: `vendor.prod-unevaluated-${i}`,
      in_use: true, invocations: 692 - i * 300,
      gate_verdict: 'not_evaluated', stage: 'in_use',
    }));
  }
  while (rows.length < 134) {
    rows.push(row({ model_id: `vendor.candidate-${rows.length}` }));
  }
  return rows;
}

function response(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  return {
    rows: liveRows(),
    funnel: funnel(),
    thresholds: THRESHOLDS,
    catalog_measured: true, evals_measured: true, invocations_measured: true,
    approvals_measured: true, invocations_truncated: false,
    invocation_window_hours: 720,
    invocation_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    live: true,
    source: 'bedrock-catalog + bedrock-eval-s3 + cloudwatch-logs + sagemaker-registry',
    note: null,
    ...over,
  };
}

function automation(over: Partial<LoopAutomationPayload> = {}): LoopAutomationPayload {
  return {
    cadence_status: CADENCE_DISABLED,
    cadence_summary:
      "A cadence IS configured and is deliberately OFF: 'ava-govern-model-eval-probe' " +
      'exists with state DISABLED on cron(0 6 ? * MON *) UTC.',
    will_fire: false,
    stale_drift_expected: true,
    stale_drift_reason:
      'The schedule exists and is DISABLED, so NO new evaluation points are being added ' +
      'and a stale drift series on /govern/model-drift is the EXPECTED consequence of ' +
      'this configuration, not a bug.',
    schedule: {
      name: 'ava-govern-model-eval-probe', read_ok: true, exists: true, state: 'DISABLED',
      schedule_expression: 'cron(0 6 ? * MON *)', schedule_timezone: 'UTC',
      flexible_window_minutes: 60, group_name: 'default',
      target_state_machine_name: 'ava-govern-model-eval-probe', target_is_state_machine: true,
      read_error: null,
    },
    state_machine: {
      name: 'ava-govern-model-eval-probe', read_ok: true, exists: true, status: 'ACTIVE',
      machine_type: 'STANDARD', logging_level: 'ALL', logging_configured: true, read_error: null,
    },
    executions: {
      read_ok: true, cap: 25, examined: 0, truncated: false,
      succeeded: 0, failed: 0, running: 0, other: 0,
      last_execution_at: null, last_execution_status: null, never_run: true, read_error: null,
    },
    region: 'us-east-1',
    policy_provenance:
      'POLICY, NOT MEASUREMENT: the weekly interval, the 60-minute flexible window and ' +
      'the 25-execution read cap are choices.',
    live: true,
    source: 'scheduler-get-schedule + states-describe-state-machine + states-list-executions',
    note: null,
    ...over,
  };
}

// ══════════════════════════════════════════════════════════════════════════════════════
// MUTATION 1 — ENFORCE DRAWN AS SATISFIED
// ══════════════════════════════════════════════════════════════════════════════════════

describe('enforce is a control that refuses, and nothing can satisfy it', () => {
  it('enforceStage() is refusing, counts nothing, and is still the break', () => {
    const s = enforceStage();
    expect(s.stage).toBe('enforce');
    // RE-POINTED 2026-11-11. This asserted `toBe('broken')`, and `broken`'s rendered label
    // is "Not built" — false since the apply arm shipped, and contradicted on the same
    // screen by the ACT lens declaring `iam:PutRolePolicy` for this stage.
    expect(s.health).toBe('ready_unattached');
    // The two directions that matter, both pinned: it must NOT say the control is absent,
    // and it must NOT say the control is working. Paired with the exact `toBe` above,
    // because `not.toBe` alone passes over a deleted field.
    expect(s.health).not.toBe('broken');
    expect(s.health).not.toBe('measured');
    // `isBreak` STAYS TRUE. Nothing is attached and no model is blocked, so the loop does
    // not close — only the REASON changed. A gate that let this go false would let a
    // refusing control be drawn as a closed loop.
    expect(s.isBreak).toBe(true);
    // null, not 0. A 0 here invites the reading "0 violations prevented", which is the
    // exact inversion of the truth: nothing is being prevented at all.
    expect(s.count).toBeNull();
    expect(formatCount(s.count)).toBe(NOT_MEASURED);
    expect(formatCount(s.count)).not.toBe('0');
    // The card renders `countLabel` in place of a number for this stage, so it is the
    // string a reader actually sees. It must claim neither that the control is absent nor
    // that it is working.
    expect(s.countLabel).toBe('not in effect');
    expect(s.countLabel).not.toMatch(/enforc|active|not built/i);
    // It DOES link through — Level 2's preset for it is "Running without governance" —
    // but the wording has to keep that reading as a finding, not as a worklist.
    expect(s.selectable).toBe(true);
    expect(s.ctaLabel).toMatch(/enforcement would have stopped/i);
    expect(s.ctaLabel).not.toMatch(/^see the models$/i);
  });

  /**
   * THE REAL GATE ON "NO INPUT CAN SATISFY ENFORCE", AND WHY THE OBVIOUS ONE WAS USELESS.
   *
   * This started as `expect(enforceStage.length).toBe(0)` — the idea being that a stage
   * which reads no arguments cannot be data-dependent. That assertion CANNOT FAIL in the
   * direction that matters: `function f(ok = true)` has `.length === 0` too, so the
   * mutation `enforceStage(ok = true)` satisfied it while surviving. Mutation testing is
   * what exposed that; inspection did not.
   *
   * So the gate is now a MATRIX instead: every combination of the four measured flags,
   * both funnel shapes, and all four cadence states — 2^4 x 2 x 4 = 128 inputs. Enforce
   * must be broken in every one. Any implementation that derived its health from the data
   * would go green on at least the healthy half.
   */
  it('stays broken across every combination of inputs — 128 of them', () => {
    const healthyFunnel = funnel({
      by_stage: { candidate: 0, evaluated: 0, gated: 0, approved: 134, in_use: 134 },
      gate_pass: 134, gate_fail: 0, gate_undecidable: 0, not_evaluated: 0,
      in_use_unevaluated: 0, in_use_failing: 0, in_use_unapproved: 0, evaluated_unused: 0,
    });
    const cadences: Array<Partial<LoopAutomationPayload>> = [
      { cadence_status: CADENCE_ENABLED, will_fire: true, stale_drift_expected: false,
        schedule: { ...automation().schedule, state: 'ENABLED' } },
      { cadence_status: CADENCE_DISABLED },
      { cadence_status: CADENCE_NONE,
        schedule: { name: 'p', read_ok: true, exists: false, state: null } },
      { cadence_status: CADENCE_UNKNOWN, will_fire: null, stale_drift_expected: null,
        schedule: { name: 'p', read_ok: false, exists: false, state: null } },
    ];

    let checked = 0;
    for (const evals of [true, false]) {
      for (const invocations of [true, false]) {
        for (const approvals of [true, false]) {
          for (const spine of [true, false]) {
            for (const healthy of [true, false]) {
              for (const cadence of cadences) {
                const stages = loopStages({
                  onboarding: response({
                    rows: healthy
                      ? liveRows().map((r) => ({ ...r, approved: true, in_use: true }))
                      : liveRows(),
                    funnel: healthy ? healthyFunnel : funnel(),
                    evals_measured: evals,
                    invocations_measured: invocations,
                    approvals_measured: approvals,
                  }),
                  spineMeasured: spine,
                  automation: automation(cadence),
                  automationMeasured: true,
                });
                const enforce = stages.find((s) => s.stage === 'enforce')!;
                expect(enforce.health).toBe('ready_unattached');
                expect(enforce.health).not.toBe('measured');
                expect(enforce.count).toBeNull();
                expect(enforce.isBreak).toBe(true);
                // And it stays the ONLY break, in every one of these worlds.
                expect(stages.filter((s) => s.isBreak)).toHaveLength(1);
                checked += 1;
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(2 * 2 * 2 * 2 * 2 * 4);
  });

  it('stays broken under a MAXIMALLY HEALTHY payload — the boundary that matters', () => {
    // Every read answered; every model approved AND in production; cadence ENABLED. Any
    // implementation that derived enforce's health from the data would go green here.
    const perfect = response({
      rows: liveRows().map((r) => ({ ...r, approved: true, in_use: true })),
      funnel: funnel({
        by_stage: { candidate: 0, evaluated: 0, gated: 0, approved: 0, in_use: 134 },
        gate_pass: 134, gate_fail: 0, gate_undecidable: 0, not_evaluated: 0,
        in_use_unevaluated: 0, in_use_failing: 0, in_use_unapproved: 0, evaluated_unused: 0,
      }),
    });
    const stages = loopStages({
      onboarding: perfect,
      spineMeasured: true,
      automation: automation({
        cadence_status: CADENCE_ENABLED,
        will_fire: true,
        stale_drift_expected: false,
        schedule: { ...automation().schedule, state: 'ENABLED' },
      }),
      automationMeasured: true,
    });

    const enforce = stages.find((s) => s.stage === 'enforce');
    expect(enforce).toBeDefined();
    expect(enforce!.health).toBe('ready_unattached');
    expect(enforce!.health).not.toBe('measured');
    expect(enforce!.isBreak).toBe(true);
    expect(enforce!.count).toBeNull();

    // And it is the ONLY break: a second severed stage would make the real one routine.
    expect(stages.filter((s) => s.isBreak).map((s) => s.stage)).toEqual(['enforce']);
    expect(stages.filter((s) => s.health === 'ready_unattached').map((s) => s.stage)).toEqual(['enforce']);
    // AND NOTHING IS `broken` ON THIS FIXTURE. Re-pointed 2026-11-11: this line asserted
    // `health === 'broken'` was exactly `['enforce']`, which is what pinned the false
    // label. `broken` is still a reachable state — the `schedule` stage takes it when its
    // cadence is absent — so it is asserted EMPTY here rather than deleted, which keeps
    // the two states distinguishable instead of merely renaming one.
    expect(stages.filter((s) => s.health === 'broken').map((s) => s.stage)).toEqual([]);
  });

  // TITLE CORRECTED 2026-11-12: it said "built, refusing and attached to nothing", and the
  // body had already stopped asserting a refusal (`not.toMatch(/IT IS REFUSING/)`). A test
  // title describing the opposite of what the test checks is the next author's briefing.
  it('names the mechanism AND that it ran, was reverted, and is attached to nothing', () => {
    // RE-POINTED 2026-11-11. This test was titled "names the missing mechanism, not just
    // the missing control" and asserted `ENFORCE_GAP.verdict` matched /not built/i. The
    // mechanism is no longer missing, so the gate now has to pin three things at once:
    // that the mechanism is named, that it EXISTS, and that it is NOT in effect.
    expect(ENFORCE_GAP.why).toMatch(/bedrock:InvokeModel/);
    expect(ENFORCE_GAP.what).toMatch(/nothing stops a denied model being invoked/i);
    expect(enforceStage().state).toBe(ENFORCE_GAP.what);

    // THE EXISTENCE HALF. The method must name the route, the AWS call and the gating, or
    // a reader is being told an absence again.
    expect(ENFORCE_GAP.method).toMatch(/model-deny-apply/);
    expect(ENFORCE_GAP.method).toMatch(/iam:PutRolePolicy/);
    expect(ENFORCE_GAP.method).toMatch(/ADMIN/);
    expect(ENFORCE_GAP.method).toMatch(/dry_run defaults true/i);
    /**
     * THE NOT-IN-EFFECT HALF. Re-pointed again later the same day: it asserted
     * `/REFUSING/` plus `ready_to_confirm false` / `plan_complete false`, which held for
     * about an hour. Narrowing two unsatisfiable guards removed the refusal, and the act
     * was then driven against the account — so the method must now carry the APPLY as its
     * evidence while still establishing that nothing is attached NOW.
     *
     * This is the third wording of this stage in one day. Each was true when written, and
     * each became false because the product improved underneath it. That is the argument
     * for pinning the CURRENT measured state rather than a narrative.
     */
    // RE-POINTED 2026-11-12 off /HAS RUN/. That marker covered the WRITE proof only, and
    // the field now carries two distinct proofs that must not be conflated: the write
    // lands, AND the resulting policy genuinely prevents an invocation. The second was
    // established on a throwaway canary role because all ten in-plan roles have
    // `invocations: 0` and none is assumable, so no in-plan before/after exists.
    expect(ENFORCE_GAP.method).toMatch(/THE WRITE LANDS/);
    expect(ENFORCE_GAP.method).toMatch(/PREVENTS/);
    expect(ENFORCE_GAP.method).toMatch(/explicit deny in an identity-based policy/);
    expect(ENFORCE_GAP.method).toMatch(/prove-deny-prevents\.sh/);
    // THE COUNTERWEIGHT, and the assertion that stops the prevention proof being read as
    // "the control is working". Publishing prevention WITHOUT this sentence would be the
    // conflation this field exists to prevent.
    expect(ENFORCE_GAP.method).toMatch(/WOULD PREVENT NOTHING TODAY/);
    expect(ENFORCE_GAP.method).toMatch(/uninvocable/i);
    expect(ENFORCE_GAP.method).toMatch(/9 roles written/);
    expect(ENFORCE_GAP.method).toMatch(/reverted/i);
    expect(ENFORCE_GAP.method).not.toMatch(/IT IS REFUSING/);
    // RE-POINTED 2026-11-14. These asserted the method quoted the response as
    // "attached false / enforced false". That was a faithful quotation right up to the
    // point the plan route started MEASURING attachment -- a constant that quotes a
    // response field goes stale precisely when that field becomes honest. The method must
    // now say the state is measured and name HOW, rather than assert a value.
    expect(ENFORCE_GAP.method).toMatch(/MEASURED BY THE PLAN/i);
    expect(ENFORCE_GAP.method).toMatch(/iam:GetRolePolicy/);
    // And the three-state contract must be stated, since it is the thing that makes the
    // measurement trustworthy: a failed read is null, never false.
    expect(ENFORCE_GAP.method).toMatch(/null rather than false/i);
    expect(ENFORCE_GAP.method).not.toMatch(/attached false and enforced false/i);
    // The original predicate for the invocation path is carried forward, not dropped.
    expect(ENFORCE_GAP.method).toMatch(/invoke_model/);
    expect(ENFORCE_GAP.method).toMatch(/approval decision/);

    // The verdict names BOTH facts and is sayable as neither an absence nor a success.
    //
    // RE-POINTED 2026-11-12, and in the opposite direction to every previous re-point of
    // this line. It asserted `toContain('Built and ready')`. That was not stale — it was
    // UNDER-stated: `method` is gated above to carry HAS RUN / 9 roles / reverted, so the
    // proof existed, and the verdict was still phrased the way an unexercised control would
    // be. "Built and ready" is satisfied by code nobody has executed, so as a gate it could
    // not tell the two apart. It now has to publish that the act RAN.
    /*
     * RE-POINTED 2026-11-14, AND THIS GATE WAS ENFORCING A FALSEHOOD.
     *
     * It required the verdict to contain 'nothing is attached' and 'the loop does not close
     * here' and to match /reverted/i. All three were true when written and all three went
     * false on 2026-11-13, when a canary attach landed on `soc-agent-bedrock-role`: the
     * write was NOT reverted this time, something IS attached, and the plan route measures
     * it (`attached: true`). So the gate was holding a stale claim in place — the one shape
     * this repo has corrected most often, now in its sharpest form, because a test was the
     * thing preventing the fix.
     *
     * THE PROPERTY IS INVERTED NOW, and the reason is structural rather than a wording
     * preference: `ENFORCE_GAP` is a CONSTANT rendered by `SectionOpener` at mount, before
     * the deny plan is fetched (the plan is click-gated because it runs a billable Logs
     * Insights query). It therefore cannot know the attachment state, so it must not assert
     * one in either direction. `ATTACHED_STATEMENT` on the plan response is the only thing
     * entitled to say what is attached, and it names the roles.
     *
     * What the constant may still assert is the durable fact: the control exists and is
     * proven to prevent.
     */
    expect(ENFORCE_GAP.verdict).toMatch(/proven/i);
    expect(ENFORCE_GAP.verdict).toMatch(/prevent/i);
    // It must point the reader at the thing that MEASURES attachment...
    expect(ENFORCE_GAP.verdict).toMatch(/measured|below/i);
    // ...and must not claim an attachment state it structurally cannot know.
    expect(ENFORCE_GAP.verdict).not.toContain('nothing is attached');
    expect(ENFORCE_GAP.verdict).not.toMatch(/is attached to|now attached/i);
    expect(ENFORCE_GAP.verdict).not.toMatch(/not built|refusing/i);
    // It must not regress to the weaker phrasing that cannot distinguish run from unrun.
    expect(ENFORCE_GAP.verdict).not.toMatch(/ready to run|built and ready/i);
    // And it must not claim the loop is closed or enforcement is on. `complete` is NOT in
    // this list: "run end to end" and "enforcement is on" are different claims, and the
    // verdict has to be able to say the first. `enforced` and `closed` still cover the
    // over-claim this guards.
    expect(ENFORCE_GAP.verdict).not.toMatch(/enforced|closed/i);

    /*
     * THE PROOF MUST RENDER, NOT JUST EXIST — `why` renders in full, `method` sits behind a
     * "click to expand", and carrying the evidence only in `method` is how this fact stayed
     * invisible while being fully gated.
     *
     * NARROWED 2026-11-12, AND THE REASON IS A GENUINE CONFLICT BETWEEN TWO GATES, both
     * right. This block (written hours earlier) demanded the full apply evidence in `why`:
     * `nine invoking roles`, `iam:get-role-policy`, `read back`. Then an operator read the
     * rendered card and reported that it repeated itself — measured at "nothing is attached"
     * 4x, "a decision nobody has taken" 3x, "the reach is a floor" 3x in ~400 words. The
     * duplication was partly THIS GATE'S DOING: it required `why` to restate what `method`
     * already carried.
     *
     * "Renders" and "stated three times" are different properties, so both can be had. The
     * resolution: `why` must state THAT prevention is proven, in one clause, and `method`
     * carries the evidence. So the assertion moves from the evidence DETAIL to the
     * evidential CLAIM, and the detail is pinned on `method` above (where it is now
     * stronger — it covers prevention, not just the write).
     */
    expect(ENFORCE_GAP.why).toMatch(/measured, not argued/i);
    expect(ENFORCE_GAP.why).toMatch(/explicit\s+deny after/i);
    expect(ENFORCE_GAP.why).not.toMatch(/ready to run/i);
    // The detail must still exist SOMEWHERE, or narrowing this gate would have deleted it.
    expect(ENFORCE_GAP.method).toMatch(/9 roles written/);
    expect(ENFORCE_GAP.method).toMatch(/iam:GetRolePolicy/);
    // And `why` must stay readable. This is a rendered card, and the length IS the defect
    // the operator reported — so it is pinned as a number rather than left to judgement.
    /*
     * THE CEILING MOVED TO WHAT ACTUALLY RENDERS, 2026-11-13.
     *
     * This was `why.length < 900`, which I added hours earlier with the reasoning "this is a
     * rendered card and the length IS the defect the operator reported". That reasoning was
     * right and it no longer describes `why`: the card now renders `mechanism`, the limits
     * list and `scp` as separate elements, and `why` is only the COMPOSED sentence feeding
     * `SectionOpener`'s tooltip. Measured 1159 chars.
     *
     * So the ceiling applies to the rendered LEAD PARAGRAPH instead. Keeping it on `why`
     * would have forced the composition to stay short at the cost of the three parts it
     * composes — gating a tooltip to protect a card. A generous bound stays on `why` so it
     * cannot balloon unboundedly, but it is no longer the readability gate.
     */
    expect(ENFORCE_GAP.mechanism.length).toBeLessThan(600);
    expect(ENFORCE_GAP.why.length).toBeLessThan(1400);
    // Each limit is a scannable row, not a paragraph. This is the real density control now.
    for (const l of ENFORCE_GAP.limits) {
      expect(l.limit.length).toBeLessThan(120);
      expect(l.mitigation.length).toBeLessThan(260);
    }
  });

  /**
   * The old wording asserted "without AWS Organizations there is no SCP to attach". That
   * is a claim about THIS ACCOUNT that nothing here measured, and the repo ships an
   * Organizations SCP reader (backend/src/models/govern_governance.py reads
   * organizations:ListPolicies), so the account may well be in an organization. The
   * surface must name the mechanism conditionally and never assert the account's state.
   */
  it('its claim about SCPs is MEASURED, and carries the measurement', () => {
    /**
     * THIS GATE CHANGED SHAPE ON 2026-11-03, and the reason is the point.
     *
     * It used to REQUIRE the hedge `/if this account sits in an organization/` and forbid
     * any assertion about SCPs, because nothing had measured the organization. That was
     * correct then. The fact has since been measured live, and the hedge became the
     * dishonest option: the account IS in an organization, it is the MANAGEMENT account
     * (SCPs never apply to it), and the root reports an empty `PolicyTypes` list, so the
     * SCP type is not even enabled.
     *
     * So the gate no longer pins a hedge. It pins the RULE the hedge existed to serve:
     * a claim about the account must carry its measurement. An unmeasured assertion and a
     * measured one are both single sentences; only the second may name a conclusion.
     */
    // The conclusion is now allowed BECAUSE it is measured, and it must be accompanied.
    //
    // RE-POINTED 2026-11-12 off the phrase /measured rather than assumed/i, which was
    // dropped when this field was shortened. Asserting a PHRASE was always the weaker
    // choice: a reader is owed the two measured REASONS, and "measured rather than
    // assumed" is a claim about provenance that any text could carry. Both reasons are now
    // pinned individually, which is strictly harder to satisfy by accident.
    /*
     * RE-POINTED AGAIN 2026-11-13, AND THIS TIME THE WORLD CHANGED UNDER THE GATE RATHER
     * THAN THE TEXT DRIFTING.
     *
     * These asserted "no SCP policy type enabled" and "two independent reasons". The
     * operator then enabled SCPs on the organization, and `aws organizations list-roots`
     * now returns SERVICE_CONTROL_POLICY **ENABLED** — so one of the two reasons is gone
     * and a gate demanding both would have forced the surface to keep publishing a stale
     * fact. A gate that pins a MEASUREMENT must be re-derived when the measurement moves;
     * pinning the count of reasons was the brittle part.
     *
     * The remaining blocker is topology and is stricter than it sounds: `list-accounts`
     * returns ONE account, it is the management account, and SCPs never apply there — so no
     * SCP can take effect anywhere in this org. That is what must be stated, and it must
     * NOT be rounded up to "SCPs are available now".
     */
    expect(ENFORCE_GAP.why).toMatch(/management account/i);
    // The capability is present and must be said so, or the surface understates the position.
    expect(ENFORCE_GAP.why).toMatch(/ENABLED/);
    // And it must not claim SCPs are usable here, which they are not.
    expect(ENFORCE_GAP.why).not.toMatch(/SCPs are available|now available|can now enforce/i);
    // The stale reason must be gone, paired with the positive above so this is not vacuous.
    expect(ENFORCE_GAP.why).not.toMatch(/no SCP policy type enabled/i);
    // THE MECHANISM MUST LEAD. An operator read this card and asked whether an IAM policy
    // could be used, when an IAM policy IS the control — the SCP material had buried it.
    // So the Deny must be named BEFORE the SCP discussion, asserted on ORDER.
    expect(ENFORCE_GAP.why.indexOf('explicit Deny'))
      .toBeLessThan(ENFORCE_GAP.why.indexOf('SCP'));
    // And the honest cost of choosing IAM over an SCP must stay on screen.
    expect(ENFORCE_GAP.why).toMatch(/per-principal/i);
    expect(ENFORCE_GAP.why).toMatch(/iam:DeleteRolePolicy/);
    expect(ENFORCE_GAP.why).toMatch(/not roles/i);
    // The superseded hedge must not come back: it now understates what is known.
    expect(ENFORCE_GAP.why).not.toMatch(/if this account sits in an organization/i);
    // And the still-unmeasurable framing stays banned. "Without AWS Organizations" is
    // false here -- Organizations is present and still cannot help.
    expect(ENFORCE_GAP.why).not.toMatch(/without aws organizations/i);
    expect(ENFORCE_GAP.why).not.toMatch(/until organizations/i);
    // The method field must carry the organization evidence, not just the code traversal,
    // or the conclusion above is an unsourced assertion.
    expect(ENFORCE_GAP.method).toMatch(/policytypes/i);
    expect(ENFORCE_GAP.method).toMatch(/management account/i);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════
// MUTATION 2 — A DISABLED CADENCE SHOWN AS AN ERROR
// ══════════════════════════════════════════════════════════════════════════════════════

describe('four cadence states stay four states', () => {
  it('maps each published status to its own tone', () => {
    expect(cadenceTone(CADENCE_ENABLED)).toBe('active');
    expect(cadenceTone(CADENCE_DISABLED)).toBe('off_by_design');
    expect(cadenceTone(CADENCE_NONE)).toBe('absent');
    expect(cadenceTone(CADENCE_UNKNOWN)).toBe('unknown');
    // Four distinct tones out of four distinct states — no pair collapses.
    expect(new Set([
      cadenceTone(CADENCE_ENABLED), cadenceTone(CADENCE_DISABLED),
      cadenceTone(CADENCE_NONE), cadenceTone(CADENCE_UNKNOWN),
    ]).size).toBe(4);
  });

  it('a state nobody wrote code for is unknown, never guessed at', () => {
    expect(cadenceTone('PAUSED_BY_AWS')).toBe('unknown');
    expect(cadenceTone(null)).toBe('unknown');
    expect(cadenceTone(undefined)).toBe('unknown');
  });

  it('configured_disabled is NOT an error and no_cadence IS', () => {
    expect(cadenceIsError(cadenceTone(CADENCE_DISABLED))).toBe(false);
    expect(cadenceIsError(cadenceTone(CADENCE_NONE))).toBe(true);
    // An unmeasured control is not a failure of the estate either.
    expect(cadenceIsError(cadenceTone(CADENCE_UNKNOWN))).toBe(false);
    expect(cadenceIsError(cadenceTone(CADENCE_ENABLED))).toBe(false);
  });

  it('the disabled tone is not painted in the error colour', () => {
    expect(CADENCE_TONE_CLASS.off_by_design).not.toMatch(/rose/);
    expect(CADENCE_TONE_CLASS.absent).toMatch(/rose/);
    expect(CADENCE_TONE_CLASS.off_by_design).not.toBe(CADENCE_TONE_CLASS.absent);
    expect(CADENCE_TONE_CLASS.off_by_design).not.toBe(CADENCE_TONE_CLASS.unknown);
  });

  it('the schedule stage reads off_by_design, not broken and not unknown', () => {
    const [schedule] = loopStages({
      onboarding: response(), spineMeasured: true,
      automation: automation(), automationMeasured: true,
    });
    expect(schedule.stage).toBe('schedule');
    expect(schedule.health).toBe('off_by_design');
    expect(schedule.health).not.toBe('broken');
    expect(schedule.health).not.toBe('unknown');
    // The backend's own sentence, verbatim — not a paraphrase of it.
    expect(schedule.state).toBe(automation().cadence_summary);
    /**
     * RE-POINTED 2026-11-09, AND THIS GATE WAS PINNING THE DEFECT.
     *
     * It asserted `countLabel === 'cron(0 6 ? * MON *)'`, i.e. that the rail renders a raw
     * AWS cron expression. The user asked why the schedule was showing cron; the answer was
     * that the derive published `schedule_expression` verbatim into a slot that renders,
     * and this test required it to.
     *
     * The label is plain English now. The expression is NOT deleted — it is the only exact
     * statement of when a billable probe fires, so it stays in `method` and reaches a
     * reader through the stage tooltip, which is asserted below.
     */
    expect(schedule.countLabel).toBe('Mondays at 06:00 UTC');
    expect(schedule.countLabel).not.toMatch(/^cron\(/);
    // ...and the literal is still reachable, so this is a relocation rather than a loss.
    expect(schedule.method).toContain('cron(0 6 ? * MON *)');
  });

  it('no_cadence makes the schedule stage broken — the state that IS a finding', () => {
    const [schedule] = loopStages({
      onboarding: response(), spineMeasured: true,
      automation: automation({
        cadence_status: CADENCE_NONE,
        will_fire: false,
        stale_drift_expected: true,
        schedule: { name: 'ava-govern-model-eval-probe', read_ok: true, exists: false, state: null },
      }),
      automationMeasured: true,
    });
    expect(schedule.health).toBe('broken');
    expect(schedule.health).not.toBe('off_by_design');
  });

  it('an unread cadence is unknown, and the stage says so rather than blaming the estate', () => {
    const [schedule] = loopStages({
      onboarding: response(), spineMeasured: true,
      automation: null, automationMeasured: false,
    });
    expect(schedule.health).toBe('unknown');
    expect(schedule.health).not.toBe('broken');
    expect(schedule.countLabel).toBe(CANNOT_TELL);
    // Pins the MEANING, not the wording. This asserted `/not "no cadence"/i` until
    // 2026-11-04, when "cadence" was removed from every user-visible string as scheduler
    // jargon the reader does not share. The property that matters is unchanged and is what
    // the sentence must still carry: an unread schedule is UNKNOWN, and must not be
    // reported as an absent one.
    expect(schedule.state).toMatch(/not "no schedule"/i);
    expect(schedule.state).toMatch(/did not answer/i);
    expect(schedule.method).toMatch(/did not answer/i);
  });

  it('stale drift is explained VERBATIM, and only when the backend says to expect it', () => {
    const a = automation();
    expect(staleDriftExplanation(a)).toBe(a.stale_drift_reason);
    // Not expected => no explanation. Offering one anyway would excuse a real staleness.
    expect(staleDriftExplanation(automation({ stale_drift_expected: false }))).toBeNull();
    // Unknown cadence => the backend forbids stating it, so neither does this.
    expect(staleDriftExplanation(automation({ stale_drift_expected: null }))).toBeNull();
    expect(staleDriftExplanation(null)).toBeNull();
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════
// MUTATION 3 — A NULL RENDERED AS 0
// ══════════════════════════════════════════════════════════════════════════════════════

describe('null is not zero, in either direction', () => {
  it('formatCount has no numeric fallback and keeps a real 0', () => {
    expect(formatCount(null)).toBe(NOT_MEASURED);
    expect(formatCount(undefined)).toBe(NOT_MEASURED);
    expect(formatCount(null)).not.toBe('0');
    expect(formatCount(undefined)).not.toBe('0');
    // A measured zero is a real finding and must survive intact.
    expect(formatCount(0)).toBe('0');
    expect(formatCount(9)).toBe('9');
    expect(formatCount(1234)).toBe((1234).toLocaleString());
  });

  it('isMeasured treats 0 as measured and null as not', () => {
    expect(isMeasured(0)).toBe(true);
    expect(isMeasured(null)).toBe(false);
    expect(isMeasured(undefined)).toBe(false);
  });

  it('inversionSeverity keeps unknown apart from a measured zero', () => {
    expect(inversionSeverity(null)).toBe('unknown');
    expect(inversionSeverity(undefined)).toBe('unknown');
    expect(inversionSeverity(0)).toBe('none');
    expect(inversionSeverity(3)).toBe('present');
    // The reassuring colour must not be reachable from an unread value.
    expect(INVERSION_CLASS.unknown).not.toMatch(/emerald/);
    expect(INVERSION_CLASS.none).toMatch(/emerald/);
    expect(INVERSION_CLASS.present).toMatch(/rose/);
  });

  it('a null inversion renders as words, with its denominator intact', () => {
    const [unevaluated, , unapproved] = inversions(funnel({
      in_use_unevaluated: null,
      in_use_unapproved: null,
    }));
    expect(unevaluated.value).toBeNull();
    expect(unevaluated.severity).toBe('unknown');
    expect(formatCount(unevaluated.value)).not.toBe('0');
    expect(unapproved.value).toBeNull();
    expect(unapproved.severity).toBe('unknown');
    // The denominator survives even when the numerator did not.
    expect(unevaluated.denominator).toBe(134);
  });

  it('the live inversions carry their measured values and denominators', () => {
    const inv = inversions(funnel());
    expect(inv.map((i) => [i.key, i.value])).toEqual([
      ['in_use_unevaluated', 3],
      ['evaluated_unused', 19],
      ['in_use_unapproved', 9],
    ]);
    expect(inv.every((i) => i.denominator === 134)).toBe(true);
    expect(inv[0].severity).toBe('present');
    expect(inv[2].severity).toBe('present');
  });

  it('no inversion at all when the funnel did not answer — not a row of zeros', () => {
    expect(inversions(null)).toEqual([]);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════
// the row-level predicates
// ══════════════════════════════════════════════════════════════════════════════════════

describe('counts carry their predicate and their read', () => {
  it('submittedCounts counts models AND jobs off eval_job_count', () => {
    const s = submittedCounts(response());
    expect(s.models).toBe(25);
    expect(s.jobs).toBe(34);
  });

  it('submittedCounts is null when the evaluation read failed', () => {
    const s = submittedCounts(response({ evals_measured: false }));
    expect(s.models).toBeNull();
    expect(s.jobs).toBeNull();
    // A 0 here would say "nobody has ever submitted a job" over an unread estate.
    expect(formatCount(s.jobs)).not.toBe('0');
  });

  it('scoredCount keys on records_scored, NOT on the evaluated flag', () => {
    expect(scoredCount(response())).toBe(25);
    // A completed job whose S3 output did not parse: evaluated, with no score. Counting
    // the flag would quietly promote it into the scored population.
    const unparsed = response({
      rows: [row({ evaluated: true, eval_job_count: 1, records_scored: null })],
    });
    expect(scoredCount(unparsed)).toBe(0);
    expect(submittedCounts(unparsed).models).toBe(1);
  });

  it('scoredCount is null when the evaluation read failed', () => {
    expect(scoredCount(response({ evals_measured: false }))).toBeNull();
    expect(scoredCount(null)).toBeNull();
  });

  it('approvedCount: a MEASURED false is 0, an UNREAD store is null', () => {
    // The live state. The store answered and holds no deploy decision for any model, so
    // this is a real zero and a real governance gap — not an unknown to be excused.
    const measured = approvedCount(response());
    expect(measured.count).toBe(0);
    expect(measured.count).not.toBeNull();
    expect(measured.unknown).toBe(0);
    expect(formatCount(measured.count)).toBe('0');

    // The store itself did not answer. Now it IS unknown, and must not read as 0.
    const unread = approvedCount(response({ approvals_measured: false }));
    expect(unread.count).toBeNull();
    expect(formatCount(unread.count)).toBe(NOT_MEASURED);
    expect(formatCount(unread.count)).not.toBe('0');
  });

  it('approvedCount keys on === true, and a per-row null makes the count a floor', () => {
    const mixed = approvedCount(response({
      rows: [
        row({ approved: true }),
        row({ approved: false }),
        row({ approved: null }),
        row({ approved: undefined }),
      ],
    }));
    expect(mixed.count).toBe(1);
    expect(mixed.unknown).toBe(2);
  });

  it('inProductionCount keys on === true and never on truthiness', () => {
    expect(inProductionCount(response()).count).toBe(9);
    const mixed = inProductionCount(response({
      rows: [row({ in_use: true }), row({ in_use: false }), row({ in_use: null })],
    }));
    expect(mixed.count).toBe(1);
    expect(mixed.unknown).toBe(1);

    const unread = inProductionCount(response({ invocations_measured: false }));
    expect(unread.count).toBeNull();
    expect(formatCount(unread.count)).not.toBe('0');
  });

  it('gatedCount sums the three measured verdicts off published fields', () => {
    expect(gatedCount(funnel())).toBe(25);
    expect(gatedCount(funnel({ gate_undecidable: 0, not_evaluated: 112 }))).toBe(22);
  });

  /**
   * THE SORT FIXTURE HAS TO CROSS THE ZERO BOUNDARY, AND THE FIRST VERSION DID NOT.
   *
   * The original rows were 692 / 1 / null. Under the correct rule (null -> -1) that sorts
   * big, small, null; under the broken rule (`invocations ?? 0`) it sorts big, small, 0 —
   * THE SAME ORDER — so the mutation survived. The distinguishing input is a row with a
   * MEASURED 0 placed BEFORE the null row: an unmeasured count must sort below a real
   * zero, and a stable sort leaves the `?? 0` version with them in input order.
   */
  it('ungovernedInProduction keys on in_use === true and puts an unmeasured count LAST', () => {
    const rows = [
      row({ model_id: 'unknown-invocations', in_use: true, gate_verdict: 'not_evaluated', invocations: null }),
      row({ model_id: 'measured-zero', in_use: true, gate_verdict: 'not_evaluated', invocations: 0 }),
      row({ model_id: 'small', in_use: true, gate_verdict: 'not_evaluated', invocations: 1 }),
      row({ model_id: 'big', in_use: true, gate_verdict: 'not_evaluated', invocations: 692 }),
      row({ model_id: 'in-use-unknown', in_use: null, gate_verdict: 'not_evaluated', invocations: 9999 }),
      row({ model_id: 'evaluated', in_use: true, gate_verdict: 'pass', invocations: 500 }),
    ];
    const out = ungovernedInProduction(rows).map((r) => r.model_id);
    // `in_use === null` is excluded (it is not a known production model) and `pass` is not
    // ungoverned. A model whose invocation count did not parse is not the LEAST-used
    // model — it is an unmeasured one — so it sorts below the measured zero.
    expect(out).toEqual(['big', 'small', 'measured-zero', 'unknown-invocations']);
    expect(out.indexOf('unknown-invocations')).toBeGreaterThan(out.indexOf('measured-zero'));
  });

  it('ungovernedInProduction excludes a null in_use rather than treating it as truthy', () => {
    // `boolean | null` has no truthy-non-true value, so `=== true` and truthiness agree on
    // every value this field can hold — which is why a mutation between them is EQUIVALENT
    // and cannot be killed. What IS killable is the looser `!== false`, which would pull a
    // null into a list of models asserted to be serving traffic.
    const out = ungovernedInProduction([
      row({ model_id: 'known', in_use: true, gate_verdict: 'not_evaluated', invocations: 5 }),
      row({ model_id: 'unread', in_use: null, gate_verdict: 'not_evaluated', invocations: 5 }),
      row({ model_id: 'undef', in_use: undefined, gate_verdict: 'not_evaluated', invocations: 5 }),
    ]).map((r) => r.model_id);
    expect(out).toEqual(['known']);
    expect(out).not.toContain('unread');
    expect(out).not.toContain('undef');
  });

  it('legacyWithEol takes only LEGACY rows that carry a real date, soonest first', () => {
    // Each row carries BOTH dates, arranged so the legacy-mark order is the REVERSE of
    // the sunset order — see the dedicated section below for why that arrangement is
    // mandatory and why the live estate cannot supply it.
    const rows = [
      row({ model_id: 'late', lifecycle: 'LEGACY', eol_date: '2026-11-30', legacy_at: '2026-01-02' }),
      row({ model_id: 'soon', lifecycle: 'LEGACY', eol_date: '2026-11-26', legacy_at: '2026-09-02' }),
      row({ model_id: 'no-date', lifecycle: 'LEGACY', eol_date: null, legacy_at: '2026-02-02' }),
      row({ model_id: 'active', lifecycle: 'ACTIVE', eol_date: '2026-11-01', legacy_at: null }),
    ];
    const out = legacyWithEol(rows).map((r) => r.model_id);
    expect(out).toEqual(['soon', 'late']);
    // Sorting on `legacy_at` would give ['late', 'soon'] over exactly this input.
    expect(out).not.toEqual(['late', 'soon']);
    // Pure: the caller's array is not reordered underneath it.
    expect(rows.map((r) => r.model_id))
      .toEqual(['late', 'soon', 'no-date', 'active']);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════
// MUTATION 4 — THE SUNSET COUNTDOWN TAKEN FROM THE WRONG LIFECYCLE DATE
// ══════════════════════════════════════════════════════════════════════════════════════

/**
 * THE EIGHT LIVE PAIRS, measured 2026-11-03 by the briefing author via
 * `list_foundation_models` in us-east-1 and us-east-2. 13 LEGACY catalog rows collapse to
 * these 8 canonical models; 0 of the 8 lack an `endOfLifeTime` and 0 of 208 ACTIVE models
 * carry one, so `eol_date != null` is equivalent to LEGACY on today's estate.
 *
 * THESE ARE FIXED INPUTS, NOT ASSERTIONS ABOUT THE ACCOUNT, and they are deliberately NOT
 * the whole gate — see `SYNTHETIC_REVERSING` below for why.
 */
const LIVE_LEGACY: Array<{ id: string; legacy: string; eol: string }> = [
  { id: 'ai21.jamba-1-5-large-v1:0', legacy: '2026-05-26T08:00:00+00:00', eol: '2026-11-26T08:00:00+00:00' },
  { id: 'ai21.jamba-1-5-mini-v1:0', legacy: '2026-05-26T08:00:00+00:00', eol: '2026-11-26T08:00:00+00:00' },
  { id: 'twelvelabs.marengo-embed-2-7-v1:0', legacy: '2026-05-29T08:00:00+00:00', eol: '2026-11-30T08:00:00+00:00' },
  { id: 'anthropic.claude-opus-4-1-20250805-v1:0', legacy: '2026-07-08T08:00:00+00:00', eol: '2027-01-08T08:00:00+00:00' },
  { id: 'writer.palmyra-x4-v1:0', legacy: '2026-09-09T08:00:00+00:00', eol: '2027-03-09T08:00:00+00:00' },
  { id: 'writer.palmyra-x5-v1:0', legacy: '2026-09-21T08:00:00+00:00', eol: '2027-03-21T08:00:00+00:00' },
  { id: 'twelvelabs.pegasus-1-2-v1:0', legacy: '2026-09-22T08:00:00+00:00', eol: '2027-03-22T08:00:00+00:00' },
  { id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', legacy: '2026-10-08T08:00:00+00:00', eol: '2027-04-08T08:00:00+00:00' },
];

const liveLegacyRows = () =>
  LIVE_LEGACY.map((m) => row({
    model_id: m.id, lifecycle: 'LEGACY', eol_date: m.eol, legacy_at: m.legacy,
  }));

/**
 * SYNTHETIC, AND IT HAS TO BE. The briefing that produced this change said the
 * legacy-mark order and the sunset order are different permutations of the live 8
 * ("marengo sorts LAST of the three by EOL date"). They are not: every one of the 8 gaps
 * is 181-185 days and the smallest inter-model spacing is a single day, so sorting the
 * live set by either field gives the SAME sequence — marengo is third by both. A
 * regression from `eol_date` back to `legacy_at` is therefore INVISIBLE against live data,
 * which is the exact shape of the five unfailable gates this repo wrote in one night.
 *
 * So the ordering gate stands on a pair whose two orderings disagree. Nothing in the AWS
 * contract fixes the gap at any value at all — the 8 live ones are 181, 181, 181, 182,
 * 184, 184, 184, 185 days, so there is no offset that converts one date into the other —
 * so this is a reachable input and not a straw man.
 */
const SYNTHETIC_REVERSING = [
  { id: 'synthetic.marked-first-sunsets-last', legacy: '2026-01-10T00:00:00+00:00', eol: '2027-06-01T00:00:00+00:00' },
  { id: 'synthetic.marked-last-sunsets-first', legacy: '2026-09-01T00:00:00+00:00', eol: '2026-11-26T00:00:00+00:00' },
];

/** Midday on the day the correction landed. Fixed, so the countdowns are assertable. */
const NOW = Date.parse('2026-11-03T12:00:00Z');

/** One LEGACY row that publishes BOTH dates — the shape `sunsetDetail` has to describe. */
const LEGACY_ROW = row({
  model_id: 'ai21.jamba-1-5-large-v1:0', lifecycle: 'LEGACY',
  eol_date: LIVE_LEGACY[0].eol, legacy_at: LIVE_LEGACY[0].legacy,
});

/** A LEGACY row that is IN PRODUCTION, which is what puts it on the retirement row. */
function legacyRow(id: string, eol: string, legacy: string): AwsModelOnboardingRow {
  return row({
    model_id: id, lifecycle: 'LEGACY', eol_date: eol, legacy_at: legacy,
    in_use: true, invocations: 100,
  });
}

/**
 * A payload carrying ONLY the rows under test.
 *
 * `response()` above returns the 134-row reference account, which has no LEGACY row at
 * all — so a retirement gate standing on it would be asserting over an empty list, which
 * is the vacuous-fixture failure this suite keeps catching. This one replaces the rows and
 * keeps every `*_measured` flag true so the measured arm is the one being exercised.
 */
function attentionResponse(rows: AwsModelOnboardingRow[]): AwsModelOnboardingResponse {
  return response({ rows });
}

describe('two lifecycle dates, and only the sunset is a deadline', () => {
  it('isoDay trims an ISO instant to its day and refuses anything that is not one', () => {
    expect(isoDay('2026-11-26T08:00:00+00:00')).toBe('2026-11-26');
    expect(isoDay('2026-11-26')).toBe('2026-11-26');
    // The five label sites did `String(x).slice(0, 10)`, which prints the first ten
    // characters of ANYTHING as though it were a date. The shape is checked first.
    expect(isoDay('LEGACY')).toBeNull();
    expect(isoDay('None')).toBeNull();
    expect(isoDay('not-a-date')).toBeNull();
    expect(isoDay('null')).toBeNull();
    expect(isoDay(null)).toBeNull();
    expect(isoDay(undefined)).toBeNull();
    expect(isoDay('')).toBeNull();
  });

  it('daysUntil has NO numeric fallback — null in, null out, never 0', () => {
    expect(daysUntil(null, NOW)).toBeNull();
    expect(daysUntil(undefined, NOW)).toBeNull();
    expect(daysUntil('', NOW)).toBeNull();
    // `Date.parse('nonsense')` is NaN, and NaN under `|| 0` renders as "stops serving
    // within a day" — a fabricated emergency on a retirement field.
    expect(daysUntil('nonsense', NOW)).toBeNull();
    expect(daysUntil('nonsense', NOW)).not.toBe(0);
    expect(Number.isNaN(daysUntil('nonsense', NOW) as number)).toBe(false);
    // A MEASURED zero is real and must survive: the sunset is inside the next day.
    expect(daysUntil('2026-11-04T00:00:00Z', NOW)).toBe(0);
  });

  it('daysUntil floors toward now, so a partial day is never a day you still have', () => {
    // 22 hours out. A ceil (which is what `-Math.floor(now - t)` silently is) would hand
    // the reader a whole day that does not exist.
    expect(daysUntil('2026-11-04T10:00:00Z', NOW)).toBe(0);
    expect(daysUntil('2026-11-04T10:00:00Z', NOW)).not.toBe(1);
    // 25 hours out is one whole day plus change.
    expect(daysUntil('2026-11-04T13:00:00Z', NOW)).toBe(1);
    // And the same flooring applies in the past rather than rounding toward zero.
    expect(daysUntil('2026-11-03T02:00:00Z', NOW)).toBe(-1);
  });

  it('formatDaysLeft has four outputs for four facts and null is not one of the numbers', () => {
    expect(formatDaysLeft(null)).toBe(SUNSET_NOT_PUBLISHED);
    // The whole point: an unpublished date must not render as a quantity of any kind.
    expect(formatDaysLeft(null)).not.toMatch(/\d/);
    expect(formatDaysLeft(null)).not.toBe(formatDaysLeft(0));
    expect(formatDaysLeft(0)).toBe('stops serving within a day');
    expect(formatDaysLeft(22)).toBe('22 day(s) left');
    expect(formatDaysLeft(-162)).toBe('stopped serving 162 day(s) ago');
  });

  it('the countdown comes from endOfLifeTime, and from legacyTime it is 184 days wrong', () => {
    // ai21.jamba-1-5-large, the soonest live sunset. THE boundary: the two fields put the
    // model on opposite sides of today, so the mutation cannot survive by magnitude alone.
    const jamba = LIVE_LEGACY[0];
    expect(daysUntil(jamba.eol, NOW)).toBe(22);
    expect(daysUntil(jamba.legacy, NOW)).toBe(-162);
    expect(formatDaysLeft(daysUntil(jamba.eol, NOW))).toBe('22 day(s) left');
    expect(formatDaysLeft(daysUntil(jamba.legacy, NOW)))
      .toBe('stopped serving 162 day(s) ago');

    const [first] = legacySunsets(liveLegacyRows(), NOW);
    expect(first.modelId).toBe('ai21.jamba-1-5-large-v1:0');
    expect(first.eolDay).toBe('2026-11-26');
    expect(first.legacyDay).toBe('2026-05-26');
    expect(first.daysLeft).toBe(22);
    expect(first.daysLeftText).toBe('22 day(s) left');
    // The sign is the assertion. A countdown off the mark is NEGATIVE — it would tell an
    // operator the model is already dead while it is still serving traffic.
    expect(first.daysLeft as number).toBeGreaterThan(0);
    expect(first.daysLeftText).not.toMatch(/stopped serving/);
  });

  it('THREE live models stop serving in November and none of them has already stopped', () => {
    const out = legacySunsets(liveLegacyRows(), NOW);
    expect(out).toHaveLength(8);
    expect(out.filter((s) => (s.eolDay as string).startsWith('2026-11'))).toHaveLength(3);
    // Under the old field EVERY one of the 8 was in the past. None is.
    for (const s of out) {
      expect(s.daysLeft as number).toBeGreaterThan(0);
      expect(s.daysLeftText).toMatch(/day\(s\) left$/);
      // ...and every legacy mark IS in the past, which is why it can never be a countdown.
      expect(daysUntil(s.row.legacy_at, NOW) as number).toBeLessThan(0);
    }
  });

  it('sorts soonest SUNSET first, on a pair whose two orderings disagree', () => {
    // THE load-bearing test. With `SYNTHETIC_REVERSING`, sorting by `legacy_at` yields the
    // exact reverse — so this is the one input on which the regression is visible.
    const rows = SYNTHETIC_REVERSING.map((m) => row({
      model_id: m.id, lifecycle: 'LEGACY', eol_date: m.eol, legacy_at: m.legacy,
    }));
    expect(legacySunsets(rows, NOW).map((s) => s.modelId)).toEqual([
      'synthetic.marked-last-sunsets-first',
      'synthetic.marked-first-sunsets-last',
    ]);
    expect(legacyWithEol(rows).map((r) => r.model_id)).toEqual([
      'synthetic.marked-last-sunsets-first',
      'synthetic.marked-first-sunsets-last',
    ]);
    // Stated as its own assertion so the next reader cannot miss that the orderings
    // differ: the mark order is the reverse of the sunset order over this input.
    expect([...rows].sort((a, b) => String(a.legacy_at).localeCompare(String(b.legacy_at)))
      .map((r) => r.model_id)).toEqual([
      'synthetic.marked-first-sunsets-last',
      'synthetic.marked-last-sunsets-first',
    ]);
    // Headline on the surface is `legacy[0]`, so soonest-first is not cosmetic.
    expect(legacySunsets(rows, NOW)[0].eolDay).toBe('2026-11-26');
  });

  it('the LIVE eight cannot gate the sort, and that is recorded here so nobody re-derives it', () => {
    // Documented, not assumed: AWS set every live gap to 181-185 days, so the two
    // orderings coincide and a regression to `legacy_at` would pass against this input.
    const byEol = [...LIVE_LEGACY].sort((a, b) => a.eol.localeCompare(b.eol)).map((m) => m.id);
    const byLegacy = [...LIVE_LEGACY].sort((a, b) => a.legacy.localeCompare(b.legacy)).map((m) => m.id);
    expect(byEol).toEqual(byLegacy);
    for (const m of LIVE_LEGACY) {
      const gap = Math.round((Date.parse(m.eol) - Date.parse(m.legacy)) / 86_400_000);
      expect(gap).toBeGreaterThanOrEqual(181);
      expect(gap).toBeLessThanOrEqual(185);
    }
  });

  it('keeps BOTH halves of the filter even though they are currently equivalent', () => {
    // Measured: `eol_date != null` and LEGACY select the same 8 rows today. Each half
    // still guards a different half of what the panel RENDERS — the heading says LEGACY,
    // and the content is a date — and AWS can announce an end of life before flipping the
    // status, so the equivalence is a measurement of one day and not an invariant.
    const rows = [
      row({ model_id: 'legacy-with-date', lifecycle: 'LEGACY', eol_date: '2026-11-26T08:00:00+00:00' }),
      row({ model_id: 'legacy-no-date', lifecycle: 'LEGACY', eol_date: null, legacy_at: '2026-05-26T08:00:00+00:00' }),
      row({ model_id: 'active-with-date', lifecycle: 'ACTIVE', eol_date: '2027-01-08T08:00:00+00:00' }),
      row({ model_id: 'lifecycle-unread', lifecycle: null, eol_date: '2026-12-01T08:00:00+00:00' }),
    ];
    expect(legacyWithEol(rows).map((r) => r.model_id)).toEqual(['legacy-with-date']);
    // Dropping `!!eol_date` would admit a LEGACY row with nothing to show.
    expect(legacyWithEol(rows).map((r) => r.model_id)).not.toContain('legacy-no-date');
    // Dropping the status test would put an ACTIVE model under a LEGACY heading.
    expect(legacyWithEol(rows).map((r) => r.model_id)).not.toContain('active-with-date');
    expect(legacyWithEol(rows).map((r) => r.model_id)).not.toContain('lifecycle-unread');
  });

  it('a row whose date is present but unparseable yields null days, never 0', () => {
    // `!!r.eol_date` is true for any non-empty string, so this row reaches the countdown.
    // It is the only input that exercises the null arm INSIDE legacySunsets.
    const [s] = legacySunsets([
      row({ model_id: 'garbled', lifecycle: 'LEGACY', eol_date: 'None', legacy_at: 'None' }),
    ], NOW);
    expect(s.eolDay).toBeNull();
    expect(s.legacyDay).toBeNull();
    expect(s.daysLeft).toBeNull();
    expect(s.daysLeftText).toBe(SUNSET_NOT_PUBLISHED);
    expect(s.daysLeftText).not.toMatch(/\d/);
    expect(formatCount(s.daysLeft)).not.toBe('0');
  });

  it('inProduction keys on in_use === true, so an unread invocation is not "idle"', () => {
    const rows = [
      row({ model_id: 'serving', lifecycle: 'LEGACY', eol_date: '2026-11-26T08:00:00+00:00', in_use: true }),
      row({ model_id: 'idle', lifecycle: 'LEGACY', eol_date: '2026-11-27T08:00:00+00:00', in_use: false }),
      row({ model_id: 'unread', lifecycle: 'LEGACY', eol_date: '2026-11-28T08:00:00+00:00', in_use: null }),
    ];
    expect(legacySunsets(rows, NOW).map((s) => [s.modelId, s.inProduction])).toEqual([
      ['serving', true], ['idle', false], ['unread', false],
    ]);
  });

  it('sunsetDetail names the AWS field for each date and calls only one a deadline', () => {
    const detail = sunsetDetail(row({
      model_id: 'ai21.jamba-1-5-large-v1:0', lifecycle: 'LEGACY',
      eol_date: LIVE_LEGACY[0].eol, legacy_at: LIVE_LEGACY[0].legacy,
    }), NOW);
    // Both dates, both field names — the short form on screen cannot say which is which.
    expect(detail).toContain('Stops serving 2026-11-26');
    expect(detail).toContain('22 day(s) left');
    expect(detail).toContain('modelLifecycle.endOfLifeTime');
    expect(detail).toContain('marked it LEGACY on 2026-05-26');
    expect(detail).toContain('modelLifecycle.legacyTime');
    expect(detail).toContain('provenance, not a deadline');
    // The mark must never be the thing that "stops serving", in either order.
    expect(detail).not.toContain('Stops serving 2026-05-26');
    expect(detail).not.toMatch(/stopped serving \d+ day/);
  });

  it('sunsetDetail says UNKNOWN rather than "no deadline" when AWS published no date', () => {
    const detail = sunsetDetail(row({
      model_id: 'x', lifecycle: 'LEGACY', eol_date: null, legacy_at: '2026-05-26T08:00:00+00:00',
    }), NOW);
    expect(detail).toContain('published no modelLifecycle.endOfLifeTime');
    expect(detail).toContain('unknown, not "no deadline"');
    // No fabricated countdown and no fabricated date anywhere in the sunset half.
    expect(detail).not.toMatch(/day\(s\) left/);
    expect(detail).not.toContain('Stops serving');
    // The mark is still reported, because it IS measured.
    expect(detail).toContain('2026-05-26');

    const neither = sunsetDetail(row({ model_id: 'y', lifecycle: 'LEGACY' }), NOW);
    expect(neither).toContain('published no modelLifecycle.endOfLifeTime');
    expect(neither).toContain('published no modelLifecycle.legacyTime');
    expect(neither).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════
// the drop-off and its inversion
// ══════════════════════════════════════════════════════════════════════════════════════

describe('the drop-off headline', () => {
  it('publishes the five rungs against one population', () => {
    const d = dropOff(response(), true);
    expect(d.total).toBe(134);
    expect(d.steps.map((s) => [s.key, s.count])).toEqual([
      ['candidates', 134],
      ['submitted', 25],
      ['cleared', 20],
      ['approved', 0],
      ['operated', 9],
    ]);
    // Every rung carries its predicate alongside its number.
    expect(d.steps.every((s) => s.method.length > 0)).toBe(true);
    // The evaluated rung names its axis IN THE LABEL, because 25 (has a job) and the
    // spine ladder's `by_stage.evaluated` of 2 are different questions and a reader
    // comparing the two would otherwise think one surface is broken.
    // "Evaluated", not "Evaluated (has a job)": the parenthetical explained our data
    // model inside an axis label. The predicate still travels in the row's tooltip, and
    // `method` is separately gated to be non-empty.
    expect(d.steps.find((s) => s.key === 'submitted')!.label).toBe('Evaluated');
    // Both halves, because the method is built from two concatenated string literals and
    // a mutation that gutted only the FIRST half survived an assertion on only the second.
    const submittedMethod = d.steps.find((s) => s.key === 'submitted')!.method;
    expect(submittedMethod).toMatch(/eval_job_count > 0/);
    expect(submittedMethod).toMatch(/at least one evaluation job exists for the model/);
    expect(submittedMethod).toMatch(/NOT the spine ladder/);
  });

  it('states the inversion as a sentence when both sides were measured', () => {
    const d = dropOff(response(), true);
    expect(d.moreOperatedThanApproved).toBe(true);
    expect(d.sentence).toMatch(/9 model\(s\) are in production and 0 have ever been approved/);
    expect(d.sentence).toMatch(/nothing in the loop prevents that/);
  });

  it('withholds the comparison entirely when the approval read did not answer', () => {
    const d = dropOff(response({ approvals_measured: false }), true);
    // null, NOT false. A false would claim approvals cover production, which is exactly
    // the flattering half of the guess.
    expect(d.moreOperatedThanApproved).toBeNull();
    expect(d.moreOperatedThanApproved).not.toBe(false);
    expect(d.sentence).toBeNull();
    // The rung is still listed, so a reader sees that it is unmeasured rather than absent.
    expect(d.steps.find((s) => s.key === 'approved')!.count).toBeNull();
  });

  it('withholds it when the invocation read did not answer either', () => {
    const d = dropOff(response({ invocations_measured: false }), true);
    expect(d.moreOperatedThanApproved).toBeNull();
    expect(d.sentence).toBeNull();
  });

  it('says so when approvals genuinely do cover production', () => {
    const d = dropOff(response({
      rows: liveRows().map((r) => ({ ...r, approved: true })),
    }), true);
    expect(d.moreOperatedThanApproved).toBe(false);
    expect(d.sentence).toMatch(/covered by a recorded approval/);
  });

  /**
   * THE EQUALITY BOUNDARY — the one the comparison actually branches on.
   *
   * With the live numbers (9 in production, 0 approved) `>` and `>=` BOTH return true, so
   * a mutation from one to the other survived the first version of this suite. The
   * distinguishing input is exact equality: approvals that cover production EXACTLY must
   * read as covered, not as an inversion. A `>=` would call 9 == 9 an inversion and put a
   * rose banner over a correct estate — a false alarm, which is the cheaper error here
   * but still a wrong number.
   */
  it('exact parity is NOT an inversion', () => {
    // Approve precisely the 9 models that are in production, and nothing else.
    const d = dropOff(response({
      rows: liveRows().map((r) => ({ ...r, approved: r.in_use === true })),
    }), true);
    expect(approvedCount(response({
      rows: liveRows().map((r) => ({ ...r, approved: r.in_use === true })),
    })).count).toBe(9);
    expect(d.steps.find((s) => s.key === 'approved')!.count).toBe(9);
    expect(d.steps.find((s) => s.key === 'operated')!.count).toBe(9);
    expect(d.moreOperatedThanApproved).toBe(false);
    expect(d.sentence).toMatch(/covered by a recorded approval/);
    expect(d.sentence).not.toMatch(/More models are running/);
  });

  it('draws nothing at all when the population itself is unknown', () => {
    const d = dropOff(response(), false);
    expect(d.steps).toEqual([]);
    expect(d.total).toBeNull();
    expect(d.sentence).toBeNull();
    expect(dropOff(null, true).steps).toEqual([]);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════
// the loop shape, and which reads answered
// ══════════════════════════════════════════════════════════════════════════════════════

describe('loopStages', () => {
  it('returns all seven stages in LOOP_STAGES order', () => {
    const stages = loopStages({
      onboarding: response(), spineMeasured: true,
      automation: automation(), automationMeasured: true,
    });
    expect(stages).toHaveLength(7);
    expect(stages.map((s) => s.stage)).toEqual([...LOOP_STAGES]);
  });

  it('every clickable stage carries non-empty drill-through wording', () => {
    // A selectable card with an empty `ctaLabel` renders as a button with no affordance
    // text — clickable and silent about where it goes. All seven are selectable here, so
    // all seven must be worded.
    const stages = loopStages({
      onboarding: response(), spineMeasured: true,
      automation: automation(), automationMeasured: true,
    });
    const selectable = stages.filter((s) => s.selectable);
    expect(selectable.length).toBe(7);
    for (const s of selectable) {
      expect(s.ctaLabel.trim().length).toBeGreaterThan(0);
    }
    // And they are not all the same sentence: the destinations differ, and `enforce`'s in
    // particular has to read as a finding.
    expect(new Set(selectable.map((s) => s.ctaLabel)).size).toBe(7);
  });

  it('carries the live counts, each with its published denominator', () => {
    const stages = loopStages({
      onboarding: response(), spineMeasured: true,
      automation: automation(), automationMeasured: true,
    });
    const by = Object.fromEntries(stages.map((s) => [s.stage, s]));
    expect(by.submit.count).toBe(25);
    expect(by.score.count).toBe(25);
    expect(by.gate.count).toBe(20);
    expect(by.approve.count).toBe(0);
    expect(by.operate.count).toBe(9);
    for (const k of ['submit', 'score', 'gate', 'approve', 'operate']) {
      expect(by[k].denominator).toBe(134);
      expect(by[k].method.length).toBeGreaterThan(0);
    }
    // The gate's method is the POLICY threshold description, not a measurement.
    expect(by.gate.method).toMatch(/POLICY/);
    expect(by.gate.method).toMatch(/quality >= 0\.95/);
    // The operate method names the API, the window and the predicate.
    expect(by.operate.method).toMatch(/cloudwatch-logs-insights/);
    expect(by.operate.method).toMatch(/720h window/);
    expect(by.operate.method).toMatch(/in_use === true/);
  });

  it('every model stage goes unknown with a null count when the spine did not answer', () => {
    const stages = loopStages({
      onboarding: response(), spineMeasured: false,
      automation: automation(), automationMeasured: true,
    });
    const by = Object.fromEntries(stages.map((s) => [s.stage, s]));
    for (const k of ['submit', 'score', 'gate', 'approve', 'operate']) {
      expect(by[k].health).toBe('unknown');
      expect(by[k].count).toBeNull();
      expect(formatCount(by[k].count)).not.toBe('0');
    }
    // The cadence read is independent and still answered.
    expect(by.schedule.health).toBe('off_by_design');
    // And enforce is still refusing, which is the one thing no read affects.
    expect(by.enforce.health).toBe('ready_unattached');
  });

  it('the approve stage says unknown rather than rejected when the store did not answer', () => {
    const stages = loopStages({
      onboarding: response({ approvals_measured: false }), spineMeasured: true,
      automation: automation(), automationMeasured: true,
    });
    const approve = stages.find((s) => s.stage === 'approve')!;
    expect(approve.count).toBeNull();
    expect(formatCount(approve.count)).toBe(NOT_MEASURED);
    // The sentence must deny BOTH verdicts. "0 approved" would read as a measured gap and
    // "rejected" would read as a decision; the truth is that neither was established.
    expect(approve.state).toMatch(/no model is approved and no model is rejected/i);
    expect(approve.state).toMatch(/approval is simply unknown/i);
    expect(approve.state).not.toMatch(/\b0 model/);
  });

  it('a truncated invocation grouping is disclosed on the operate stage', () => {
    const stages = loopStages({
      onboarding: response({ invocations_truncated: true }), spineMeasured: true,
      automation: automation(), automationMeasured: true,
    });
    expect(stages.find((s) => s.stage === 'operate')!.state).toMatch(/row cap/);
  });
});

describe('which reads answered', () => {
  it('names all four sources and what each failure costs', () => {
    const all = readStates({
      spineMeasured: true, driftMeasured: true,
      dependenciesMeasured: true, automationMeasured: true,
    });
    expect(all.map((r) => r.key)).toEqual(['spine', 'drift', 'dependencies', 'automation']);
    expect(all.every((r) => r.consequence.length > 0)).toBe(true);
    expect(unansweredReads({
      spineMeasured: true, driftMeasured: true,
      dependenciesMeasured: true, automationMeasured: true,
    })).toEqual([]);
  });

  it('a failed dependency read is reported as unknown, never as "no dependents"', () => {
    const out = unansweredReads({
      spineMeasured: true, driftMeasured: true,
      dependenciesMeasured: false, automationMeasured: true,
    });
    expect(out.map((r) => r.key)).toEqual(['dependencies']);
    expect(out[0].consequence).toMatch(/UNKNOWN, not none/i);
    expect(out[0].consequence).toMatch(/opposite instruction/);
  });

  it('a failed drift read is distinguished from a model with no evaluation', () => {
    const out = unansweredReads({
      spineMeasured: true, driftMeasured: false,
      dependenciesMeasured: true, automationMeasured: true,
    });
    expect(out.map((r) => r.key)).toEqual(['drift']);
    expect(out[0].consequence).toMatch(/opposite facts/);
  });

  it('reports every failure when every read dies', () => {
    expect(unansweredReads({
      spineMeasured: false, driftMeasured: false,
      dependenciesMeasured: false, automationMeasured: false,
    })).toHaveLength(4);
  });
});

/**
 * THE CALL SITES, NOT JUST THE HELPERS.
 *
 * Found by mutation on a sibling surface in this repo: the pure rule was gated, the WIRING
 * was not, and swapping the component back to the unchecked helper passed 53/53. The same
 * trap applies here in a sharper form — `isoDay(row.legacy_at)` and `isoDay(row.eol_date)`
 * are both perfectly typed, both render a plausible date, and the wrong one is 181-185
 * days off (measured over all 8 live pairs — there is no fixed offset, so the error cannot
 * be corrected after the fact either). Nothing a value test on this module can see would
 * catch a component that reads the other field.
 *
 * Three of the four label sites live in files whose own derive modules
 * (`deploymentGateData.ts`, `runProbeDerive.ts`) are not available to change, so these
 * helpers are their shared home and this is where their call sites are pinned. The fourth
 * (`DeploymentGate.tsx`) is pinned in test_deployment_gate_repoint.test.ts as well.
 *
 * Every assertion names the CALLER'S variable (`m.eolDate`, `r.eol_date`, `s.daysLeftText`)
 * so none of them can be satisfied by an import line or a type reference — the substring
 * trap that has produced five unfailable gates in this repo. Source is read through
 * `codeOnly`, so the comments that explain these rules cannot satisfy them either.
 */
describe('a measured zero keeps its ink on the rung chart', () => {
  const GOVERN = join(__dirname, '..', 'components', 'govern');
  const readRaw = (...p: string[]) => readFileSync(join(GOVERN, ...p), 'utf8');

  /**
   * BROWSER-VERIFIED DEFECT, 2026-11-03, and the second attempt is the one that matters.
   *
   * The rung funnel was a Recharts `<BarChart layout="vertical">`. Driven against the
   * live account it rendered FOUR bar rectangles for FIVE rows --
   * `querySelectorAll('.recharts-bar-rectangle').length === 4` with all five categories
   * on the axis. Recharts emits no rectangle for a zero-valued bar, and the label layer
   * iterates rectangles, so `<LabelList>` never receives that row either. A custom
   * `content` renderer was tried FIRST and also failed, for the same reason: it cannot be
   * called for a row the library declined to create.
   *
   * The dropped row was `Approved` = 0 against 9 in production, this module's headline
   * finding. So the chart was deleting the number that made it a finding.
   *
   * The funnel is now plain elements, which is why these gates look for markup rather
   * than a chart config: with the zero row emitted by the same JSX as every other row, it
   * is structurally unskippable. THE LESSON WORTH KEEPING: the first fix passed typecheck
   * and passed three source-text gates I wrote, and was still wrong on screen. Source
   * assertions cannot see a library's rendering decisions -- drive it.
   */
  it('the rung funnel does not use Recharts, which drops zero-valued bars', () => {
    const code = codeOnly(readRaw('loop', 'ModelLoopView.tsx'));
    // The funnel's own chart primitives must be gone. `BarChart`/`LabelList`/`Cell` were
    // all part of the implementation that silently dropped the zero.
    expect(code).not.toContain('<BarChart');
    expect(code).not.toContain('<LabelList');
    // And the failed first fix must not come back either.
    expect(code).not.toContain('RungLabel');
    // `minPointSize` is not the answer: a stub bar for a zero trades an invisible number
    // for a misleading one. (codeOnly, so the doc comment naming it does not satisfy this
    // -- asserting over the raw text FAILED on exactly that, the substring trap inverted.)
    expect(code).not.toContain('minPointSize');
  });

  /**
   * RE-POINTED 2026-11-09: the funnel bars are gone, the property is not.
   *
   * The five proportional rows were deleted when the lifecycle board replaced them — the
   * board publishes the same six numbers as stage counts, and one population rendered
   * twice on one screen is the defect this module spent November fixing. So `row.count`
   * no longer exists to assert on.
   *
   * WHAT DOES NOT CHANGE IS WHY THIS TEST EXISTS. A measured zero must keep its ink, and
   * must stay distinguishable from an unmeasured read. That property moved to
   * `BoardStageCard`, so this asserts it there. Deleting the test with the markup would
   * have retired the lesson along with the implementation.
   */
  it('every stage renders its count unconditionally, including a measured zero', () => {
    const code = codeOnly(readRaw('loop', 'ModelLoopView.tsx'));
    // The count is `{formatCount(view.count)}` with no conditional in front of it: the
    // formatter is total over `number | null`, so a 0 prints as "0" and a null prints as
    // NOT_MEASURED. A truthiness guard here is the defect returning in hand-written form.
    // THE RAIL OWNS THE NUMERIC COUNT, EXACTLY ONCE -- measured, not assumed. The detail
    // row renders `countLabel` instead (the cron expression, for `schedule`), so the
    // number is not printed twice on one screen: that duplication is what this module
    // spent November removing, and two sites would be two places to drift.
    expect((code.match(/formatCount\((?:s\.)?view\.count\)/g) ?? [])).toHaveLength(1);
    expect(code).toContain('{formatCount(s.view.count)}');
    // ...and the row publishes the label half, so a stage with no number is not blank.
    expect(code).toContain('{view.countLabel}');
    expect(code).not.toMatch(/view\.count\s*&&/);
    expect(code).not.toMatch(/view\.count\s*\|\|/);
    expect(code).not.toMatch(/view\.count\s*>\s*0\s*\?/);
    // MEASURED vs UNMEASURED is branched on `isMeasured`, never on truthiness — a measured
    // 0 takes the same bold treatment as any other count, and only a null goes italic.
    // The measured/unmeasured branch is on `isMeasured`, never truthiness. Asserted on
    // the rail, which is the surface that renders the number -- and on the ITALIC arm
    // rather than a font size, because the two surfaces size text differently and a gate
    // pinned to a font size breaks on a layout change while having no view about layout.
    expect(code).toMatch(/isMeasured\(s\.view\.count\)\s*\n?\s*\?/);
    expect(code).toContain('text-slate-400 italic');
    // And the derive still distinguishes them, proven as a value rather than as markup.
    expect(formatCount(0)).toBe('0');
    expect(formatCount(null)).toBe(NOT_MEASURED);
  });

  /**
   * RE-POINTED 2026-11-09, and the arithmetic hazard moved rather than went away.
   *
   * There is no bar to size, so there is no width to degrade. But the board does the one
   * other piece of arithmetic on this screen — the drop between two stages — and it has
   * the identical failure mode: a subtraction against an unanswered read produces a
   * fabricated number, and rendering it as a dash would read as "none fell out".
   */
  it('the stage-to-stage drop is only computed where BOTH sides answered', () => {
    const code = codeOnly(readRaw('loop', 'modelLifecycleBoard.ts'));
    // Explicit null checks on both operands. `previous.count - view.count` with either
    // side null yields a number in JS (null coerces to 0), so this cannot be left to
    // truthiness or to a `??` — a null previous would silently publish the stage's own
    // count as the drop.
    expect(code).toContain('previous.count !== null && view.count !== null');
    expect(code).not.toMatch(/previous\.count\s*\?\?/);
    expect(code).not.toMatch(/\(previous\.count\s*\|\|\s*0\)/);
    // And the surface renders it only when it is a real, positive, measured drop.
    const view = codeOnly(readRaw('loop', 'ModelLoopView.tsx'));
    expect(view).toMatch(
      /(?:stage|s)\.dropFromPrevious !== null && (?:stage|s)\.dropFromPrevious > 0/,
    );
  });

  /**
   * RE-POINTED 2026-11-09. The chart filtered rows; the board must filter NONE.
   *
   * The old gate guarded a `.filter(isMeasured)` that kept a measured 0 and dropped only
   * nulls. The board has no such filter and must not grow one: all seven stages render,
   * and a stage whose read failed shows its own `unknown` pill rather than vanishing. That
   * is a stronger version of the same property — the old chart could legitimately omit an
   * unmeasured row, and omitting a row is how a zero disappeared in the first place.
   */
  it('the board renders every stage, so none can disappear for being unmeasured', () => {
    const board = codeOnly(readRaw('loop', 'modelLifecycleBoard.ts'));
    // The derive maps over the canonical ordered array, so the length is the array's.
    // NOT asserted as one multi-line string: this file is CRLF, so a `\n` in the needle
    // never matches. Two single-line fragments plus an ORDER check is both newline-blind
    // and stronger — it pins that the map is over `LOOP_STAGES` and not over the argument.
    expect(board).toContain('const ordered = LOOP_STAGES');
    expect(board).toContain('.map((name) => stages.find((s) => s.stage === name))');
    expect(board.indexOf('const ordered = LOOP_STAGES'))
      .toBeLessThan(board.indexOf('.map((name) => stages.find((s) => s.stage === name))'));
    // The ONLY filter in the derive drops stages the caller did not supply at all; there
    // is no filter on `count`, which is what would hide an unanswered stage.
    expect(board).not.toMatch(/\.filter\([^)]*\.count\)/);
    expect(board).not.toMatch(/filter\([^)]*isMeasured/);
    // The surface splits on `isBreak` only — the break gets its own severed panel — and
    // the two arms together are every stage. A filter on health or count here would be
    // the chart's omission returning.
    const view = codeOnly(readRaw('loop', 'ModelLoopView.tsx'));
    // THE RAIL IS THE UNFILTERED SURFACE and that is stronger than before. It maps
    // `board.stages` with NO filter at all, so all seven appear including the break --
    // a reader must see that the sequence ends in a step that does not exist.
    expect(view).toContain('{board.stages.map((s, i) => (');
    // The DETAIL rows are filtered, deliberately and only on `isBreak` + `needsDetailRow`.
    // Filtering on health or count directly is how an unanswered stage would vanish.
    expect(view).toContain('board.stages.filter((s) => !s.view.isBreak && needsDetailRow(s))');
    expect(view).not.toMatch(/board\.stages\.filter\([^)]*\.health\s*===/);
    expect(view).not.toMatch(/board\.stages\.filter\([^)]*\.count/);
    // ...and `needsDetailRow` must include the non-measured arm, or a stage whose STATE is
    // the finding (schedule is `off_by_design` here) would have no row at all.
    expect(view).toContain("s.view.health !== 'measured'");
  });
});

describe('every label site reads the sunset field, and shows both dates', () => {
  const GOVERN = join(__dirname, '..', 'components', 'govern');
  const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

  /**
   * RE-POINTED 2026-11-04: the retirement queue moved to the card that leads the page.
   *
   * It used to render inside `ModelLoopView`'s "What needs attention" card. That card was
   * merged with `ModelGovernanceFindings` — 1,142px answering one question from two code
   * paths, measured in a browser — so the queue, the row chips and both tooltips are in
   * `ModelManagement.tsx` now and the loop view renders no date at all.
   *
   * THE TWO FIELD-NAME ASSERTIONS CHANGED SHAPE AND GOT STRONGER. They used to look for
   * `modelLifecycle.endOfLifeTime` as RENDERED COPY, which only worked because a paragraph
   * spelled it out; that paragraph was the kind of body copy the module was told to stop
   * writing. The names now reach a reader through `sunsetDetail`, whose output is
   * value-gated above (`:984`-`:1007` assert BOTH names and both "published no ..." arms),
   * so the chain to assert is: the surface renders `detail` in a tooltip, and `detail` is
   * proven to name the field. A source match on a sentence could be satisfied by a comment;
   * this cannot.
   */
  it('the attention card counts down from the sunset and attributes every date', () => {
    const code = read('ModelManagement.tsx');
    // The queue, its countdown and its tooltip all come from the gated derive.
    expect(code).toContain('{s.daysLeftText}');
    expect(code).toContain('{s.eolDay ?? SUNSET_NOT_PUBLISHED}');
    expect(code).toContain('title={s.detail}');
    // The row chip: shape-checked day, and a tooltip naming both fields.
    expect(code).toContain('title={sunsetDetail(r, nowMs)}');
    expect(code).toContain('isoDay(r.eol_date)');
    // Gone: the unguarded slice, and the bare "EOL" label that described the wrong date.
    expect(code).not.toContain('String(r.eol_date).slice(');
    expect(code).not.toContain('r.eol_date.slice(');
    expect(code).not.toContain('EOL');
    // The names reach the screen through the tooltip the two sites above render.
    expect(sunsetDetail(LEGACY_ROW, NOW)).toContain('modelLifecycle.endOfLifeTime');
    expect(sunsetDetail(LEGACY_ROW, NOW)).toContain('legacyTime');
    // And the loop view no longer draws a date, so there is no second countdown to drift.
    const loop = read('loop', 'ModelLoopView.tsx');
    expect(loop).not.toContain('legacySunsets');
    expect(loop).not.toContain('sunsetDetail');
    expect(loop).not.toContain('daysLeftText');
  });

  /**
   * THE SORT ORDER IS LOAD-BEARING AND IS NOW GATED AS A VALUE, NOT AS A HEADLINE STRING.
   *
   * The old gate asserted the surface printed `legacy[0].eolDay` — i.e. that the SOONEST
   * sunset led the panel. The panel is a row of chips now, soonest-first, and the row's
   * ACT deep-links to the soonest model's dossier, so the thing that depends on the order
   * is the act target. That is a value, so assert the value: a fixture whose two orderings
   * DISAGREE, which is the fixture the sort gate above already explains the need for.
   */
  it('the retirement act targets the SOONEST sunset, not the first row', () => {
    const soon = legacyRow('b.soon', '2026-11-20T00:00:00Z', '2026-05-20T00:00:00Z');
    const later = legacyRow('a.later', '2026-12-30T00:00:00Z', '2026-07-01T00:00:00Z');
    // `a.later` is FIRST in the input and LAST by sunset, so an unsorted read picks it.
    const payload = attentionResponse([later, soon]);
    const item = attentionItems(payload, NOW).find((i) => i.key === 'legacy_in_use')!;
    expect(item.act).not.toBeNull();
    expect(item.act!.target).toEqual({ to: 'model', modelId: 'b.soon' });
    expect(item.act!.target).not.toEqual({ to: 'model', modelId: 'a.later' });
    // ...and the chips are in the same order, so the act matches the first chip a reader
    // sees rather than silently pointing at a different model.
    expect(item.sunsets.map((s) => s.modelId)).toEqual(['b.soon', 'a.later']);
  });

  it('ModelRegistry carries both dates onto its row and labels the badge', () => {
    const code = read('ModelRegistry.tsx');
    // The mark is projected onto the display row at all — it used to be dropped, so the
    // badge had one date and no way to say which.
    expect(code).toContain('legacyAt: r.legacy_at ?? null');
    expect(code).toContain('isoDay(m.eolDate)');
    expect(code).toContain('isoDay(m.legacyAt)');
    expect(code).toContain('stops serving ${isoDay(m.eolDate)}');
    expect(code).toContain('provenance, not a deadline');
    // Gone: the RAW ISO instant in the badge (`LEGACY · 2026-11-26T08:00:00+00:00`) and
    // the "end of life" label over a field that held the legacy mark.
    expect(code).not.toContain('· ${m.eolDate}');
    expect(code).not.toContain('end of life ${m.eolDate}');
    // The fallback arm must still publish the field, as null — a missing key would make
    // the two arms disagree in shape rather than in measurement.
    expect(code).toContain('legacyAt: null');
  });

  it('RunProbeAction states both dates in the tooltip on the button that spends money', () => {
    const code = read('evals', 'RunProbeAction.tsx');
    expect(code).toContain('title={sunsetDetail(r, nowMs)}');
    // Gone: the raw ISO instant under a label that described the wrong date, and the
    // `undefined` tooltip that left a non-ACTIVE badge saying nothing at all.
    expect(code).not.toContain('AWS end-of-life ${r.eol_date}');
    expect(code).not.toContain('r.eol_date ?');
  });

  /**
   * NO FILE MAY CLAIM A FIXED OFFSET BETWEEN THE TWO DATES.
   *
   * The briefing behind this change said the gap is "~183 days / about six months" and
   * four comments across this file set repeated it. It is false in a way that matters: the
   * 8 live gaps are 181, 181, 181, 182, 184, 184, 184 and 185 days, so 183 does not occur
   * at all and there is NO offset that converts one date into the other. A reader who
   * believes there is one will "recover" the sunset from the mark instead of reading the
   * field, and be up to four days wrong — on the field a retirement decision rests on.
   *
   * Read on RAW source, deliberately, NOT through `codeOnly`. The claim lived entirely in
   * comments, and a comment is precisely what the next author restates into a rendered
   * string: that is how one wrong sentence about SR 26-2 reached six strings and six
   * comments in this repo. The guard there was unfailable; this one is mutation-proven.
   */
  it('no file claims a fixed offset between legacyTime and endOfLifeTime', () => {
    const raw = (...p: string[]) => readFileSync(join(GOVERN, ...p), 'utf8');
    const files: Array<[string, string]> = [
      ['modelLoopDerive.ts', raw('loop', 'modelLoopDerive.ts')],
      ['ModelLoopView.tsx', raw('loop', 'ModelLoopView.tsx')],
      // ADDED 2026-11-04: the retirement queue renders here now, so this is a file where
      // a reader could acquire the false belief. The negative half below applies to it for
      // that reason, and so does the enumeration half.
      ['ModelManagement.tsx', raw('ModelManagement.tsx')],
      ['modelOnboardingDerive.ts', raw('onboarding', 'modelOnboardingDerive.ts')],
      ['ModelRegistry.tsx', raw('ModelRegistry.tsx')],
      ['DeploymentGate.tsx', raw('DeploymentGate.tsx')],
      ['RunProbeAction.tsx', raw('evals', 'RunProbeAction.tsx')],
    ];
    for (const [name, text] of files) {
      expect(text, name).not.toMatch(/six months/i);
      expect(text, name).not.toMatch(/~ ?6 months/i);
      expect(text, name).not.toMatch(/~ ?183/);
      expect(text, name).not.toMatch(/half a year/i);
    }
    // Deleting the falsehood is not enough — the measured truth has to be ON the record
    // where the next author will read it, or the ratchet is satisfiable by deleting the
    // explanation.
    //
    // TWO VERSIONS OF THIS HALF WERE UNFAILABLE AND ONLY MUTATION FOUND EITHER.
    //
    //   v1: `/\b181\b/` over the WHOLE of modelLoopDerive.ts. That file states the range
    //       in THREE places — the docblock rule, the correction note and the section note
    //       — so gutting one left two matches and the mutation survived 124/124.
    //   v2: the same assertion scoped to the `legacyWithEol` section. TWO of the three
    //       statements live inside that section, so it survived again.
    //
    // A presence assertion cannot work here, because the property being defended is "the
    // range is stated at every place that discusses the gap" and presence only sees the
    // first one. So this is a COUNT, pinned at the current 3 and disclosed as a ratchet:
    // a consolidation that genuinely wants two mentions has to lower this number on
    // purpose, which is the point.
    const derive = files.find(([k]) => k === 'modelLoopDerive.ts')![1];
    expect((derive.match(/181-185/g) ?? []).length,
      'modelLoopDerive.ts must state the measured range at all 3 sites').toBeGreaterThanOrEqual(3);

    // The two component comments enumerate all eight gaps. Compared as NUMBERS so the
    // assertion survives line-wrapping and an "and" before the last one — a brittle
    // string match here is how a correct comment gets deleted to make a gate pass.
    //
    // `ModelLoopView.tsx` WAS in this list and is not any more, and the reason is the
    // point of the whole ratchet: the retirement queue moved to `ModelManagement.tsx` on
    // 2026-11-04 and the loop view now renders no date at all, so the explanation has to
    // follow the code that needs it. Leaving a stale enumeration behind in a file that
    // reads no lifecycle field is how a comment becomes decoration. The assertion above
    // (`loop` contains no `legacySunsets` / `sunsetDetail` / `daysLeftText`) is what makes
    // this removal checkable rather than a convenience.
    const gapNumbers = (text: string) => (text.match(/\b18\d\b/g) ?? []).map(Number);
    for (const name of ['ModelManagement.tsx', 'ModelRegistry.tsx']) {
      const text = files.find(([k]) => k === name)![1];
      expect(gapNumbers(text).slice(0, 8), name)
        .toEqual([181, 181, 181, 182, 184, 184, 184, 185]);
    }
  });

  /**
   * FLOOR, NOT TRUNC — pinned as a value because the two helpers in this repo differ.
   *
   * `dossier/modelDossierDerive.ts`'s `wholeDaysUntil` uses `Math.trunc`; `daysUntil` here
   * uses `Math.floor`. They agree on every future sunset, which is all 8 live models, and
   * disagree by exactly one once a sunset has PASSED. A comment in modelLoopDerive.ts used
   * to assert they had "the same semantics"; they do not. This test is what makes a future
   * "unify these two" change a decision rather than an assumption.
   */
  it('floors a PAST sunset away from zero, where trunc would be a day short', () => {
    // 29 days and 4 hours dead. trunc -> -29, floor -> -30.
    const past = new Date(NOW - (29 * 86_400_000 + 4 * 3_600_000)).toISOString();
    expect(daysUntil(past, NOW)).toBe(-30);
    expect(daysUntil(past, NOW)).not.toBe(-29);
    expect(formatDaysLeft(daysUntil(past, NOW))).toBe('stopped serving 30 day(s) ago');
    // ...and the direction is the same one applied to a future partial day, so the rule is
    // "never a whole day you do not have" in both directions rather than two rules.
    expect(daysUntil(new Date(NOW + (29 * 86_400_000 + 4 * 3_600_000)).toISOString(), NOW))
      .toBe(29);
  });
});

describe('policy provenance is reproduced, never paraphrased', () => {
  it('carries both payloads word for word', () => {
    const lines = policyProvenanceLines(THRESHOLDS, automation());
    expect(lines).toEqual([THRESHOLDS.provenance, automation().policy_provenance]);
    expect(lines[0]).toMatch(/chosen by an operator/);
    expect(lines[1]).toMatch(/POLICY, NOT MEASUREMENT/);
  });

  it('omits a payload that did not answer rather than inventing a line', () => {
    expect(policyProvenanceLines(null, automation())).toEqual([automation().policy_provenance]);
    expect(policyProvenanceLines(THRESHOLDS, null)).toEqual([THRESHOLDS.provenance]);
    expect(policyProvenanceLines(null, null)).toEqual([]);
  });

  it('deduplicates an identical statement from both sources', () => {
    const same = 'POLICY, chosen by an operator.';
    expect(policyProvenanceLines(
      { ...THRESHOLDS, provenance: same },
      automation({ policy_provenance: same }),
    )).toEqual([same]);
  });
});

describe('the evaluated rung is disclosed as a floor when jobs went unread', () => {
  const GOVERN = join(__dirname, '..', 'components', 'govern');
  const readRaw = (...p: string[]) => readFileSync(join(GOVERN, ...p), 'utf8');

  /**
   * Found by DRIVING this screen, 2026-11-03: the Evaluated rung read 25, then 22, then 25
   * across cold loads while `catalog_measured` / `evals_measured` / `approvals_measured` /
   * `invocations_measured` all stayed true. A count that decreases is the tell -- an
   * evaluation does not un-complete.
   *
   * Cause: the leaderboard time-boxes its per-job S3 reads and publishes
   * `unscored` / `total_completed`; the spine filtered on `scored` and threw the shortfall
   * away. The backend now carries `evals_unscored` + `evals_completed_total`; this is the
   * gate that it reaches a reader.
   */
  it('gates on the unscored COUNT, not on evals_measured', () => {
    const code = readRaw('loop', 'ModelLoopView.tsx');
    // The two are different states. Gating on `!evals_measured` makes the partial arm
    // unreachable, which is how this stayed invisible.
    expect(code).toContain('(d.onboarding.evals_unscored ?? 0) > 0');
    expect(code).not.toMatch(/!d\.onboarding\.evals_measured\s*&&[\s\S]{0,80}floor/i);
  });

  it('publishes the shortfall WITH its denominator', () => {
    const code = readRaw('loop', 'ModelLoopView.tsx');
    expect(code).toContain('{d.onboarding.evals_unscored}');
    expect(code).toContain('{d.onboarding.evals_completed_total}');
    // "N of M", never a bare N.
    expect(code).toMatch(/\{d\.onboarding\.evals_unscored\}\s*of\s*\{d\.onboarding\.evals_completed_total\}/);
  });

  it('says UNKNOWN rather than zero, and names what the floor affects', () => {
    const code = readRaw('loop', 'ModelLoopView.tsx');
    expect(code).toMatch(/UNKNOWN rather than zero/);
    expect(code).toMatch(/floor/i);
    // The caveat must name the counts it taints, or a reader qualifies the wrong number.
    //
    // RE-POINTED 2026-11-09. It asserted `/Cleared the gate/` — a FUNNEL ROW LABEL. The
    // funnel is gone and the caveat moved onto the board, where the things it taints are
    // STAGES, so it names the stage labels a reader now sees on the cards it sits above.
    // The names are not free text: they are `STAGE_META[...].label`, asserted as values
    // below so a stage rename cannot leave this sentence pointing at nothing.
    expect(code).toMatch(/Score, Gate and every verdict count are/);
    expect(STAGE_META.score.label).toBe('Score');
    expect(STAGE_META.gate.label).toBe('Gate');
  });
});

/**
 * "NEVER RUN" MUST NOT BE EXPLAINED BY AN UNCHECKED ASSERTION ABOUT STATE.
 *
 * Added 2026-11-11 after finding a rendered false statement. The `never_run === true`
 * branch said "the schedule exists and has never been enabled" for EVERY never-run case.
 * That second clause is a claim about `cadence_status` which the branch never read, and it
 * went false the moment the cadence was enabled (`a3f6c49b`): measured 2026-11-11,
 * `scheduler:GetSchedule` reports State=ENABLED with `never_run: true`, so the paragraph
 * was reassuring a reader with a false reason one line below a card reading "The cadence
 * is ENABLED".
 *
 * The two causes are OPPOSITE in what they ask of an operator -- enabled-and-never-fired
 * is pending and the question is "when", disabled is a decision -- so one sentence cannot
 * serve both. `unknown` gets a third arm because a status read that did not answer must
 * not be reported as either.
 */
describe('a never-run cadence is explained by its MEASURED status, not an assumption', () => {
  // Local, matching the convention of the three describes above: each scopes its own
  // GOVERN rather than relying on a module-level one that does not exist.
  const GOVERN = join(__dirname, '..', 'components', 'govern');
  const src = () => readFileSync(join(GOVERN, 'loop', 'ModelLoopView.tsx'), 'utf8');

  it('branches on cadence_status instead of asserting the schedule is off', () => {
    const code = codeOnly(src());
    // The branch must READ the status. Asserted on the whole comparison, not the bare
    // field name, which appears elsewhere in this file for the cadence card.
    expect(code).toContain("automation.cadence_status === 'enabled'");
    expect(code).toContain("automation.cadence_status === 'disabled'");
    // Both guarded arms plus the unknown fallback: three outcomes, so a status that did
    // not answer cannot borrow either explanation.
    expect(code.match(/automation\.cadence_status === '/g)).toHaveLength(2);
  });

  it('the enabled arm says the firing is AHEAD, and claims nothing has failed', () => {
    const code = codeOnly(src());
    expect(code).toContain('the schedule IS enabled');
    expect(code).toMatch(/first\s+'\s*\+\s*'firing is still ahead of it/);
    /**
     * THE WHOLE CLAUSE, NOT THE FRAGMENT. `toContain('Nothing has failed and no point
     * has ')` SURVIVED a mutation that changed only the NEXT concatenated fragment to
     * "something has clearly gone wrong here" -- leaving the arm asserting both "Nothing
     * has failed" and that something had, and the gate green. Found by mutation, and it
     * is the same fragment-vs-construct hole this repo keeps hitting: a concatenated
     * string has as many hiding places as it has `+`.
     */
    expect(code).toContain(
      "'been produced yet: a drift series needs runs this has not made.'",
    );
    // And paired negatives: a pending cadence must not be described in failure language,
    // which is what sends an operator to fix a configuration that is correct.
    for (const wrong of [/gone wrong/i, /\berror\b/i, /\bbroken\b/i]) {
      expect(code.slice(code.indexOf('the schedule IS enabled'),
        code.indexOf('the schedule is disabled'))).not.toMatch(wrong);
    }
  });

  it('the disabled arm keeps the cost reason, which is why disabled is the default', () => {
    const code = codeOnly(src());
    expect(code).toContain('the schedule is disabled');
    expect(code).toMatch(/decision, not a failure/);
    expect(code).toMatch(/every firing bills inference/);
  });

  it('the unknown arm refuses to call it deliberately off', () => {
    const code = codeOnly(src());
    expect(code).toMatch(/why it has not run is UNKNOWN/);
  });

  it('the superseded false clause is quoted only AFTER its correction marker', () => {
    /**
     * ORDER, not absence. The old sentence is deliberately kept in the comment -- a
     * correction that deletes what it supersedes teaches the next reader nothing, and
     * this repo has had the same false claim reintroduced that way. But `codeOnly`
     * STRIPS block comments, so a `not.toContain` over it could never fail, and over RAW
     * source it would be red for documenting its own fix. `indexOf` is the only device
     * that works for a claim living in a comment.
     */
    const raw = src();
    const marker = raw.indexOf('CORRECTED 2026-11-11');
    const stale = raw.indexOf('has never been enabled');
    expect(marker).toBeGreaterThan(-1);
    expect(stale).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(stale);
    // And it must survive only as prose: the rendered arms above are what a reader sees,
    // and none of them may carry it. `codeOnly` is correct here precisely because the
    // claim must be gone from CODE while staying in the comment.
    expect(codeOnly(raw)).not.toContain('has never been enabled');
    // Paired positive, because `not.toContain` over a stripped string is weak on its own.
    expect(codeOnly(raw)).toContain('The loop has never run, and the schedule IS enabled');
  });
});

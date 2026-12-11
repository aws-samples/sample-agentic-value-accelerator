/**
 * WHICH PIPELINE STAGES CAN ACT, and which only navigate. One accounting, derived.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE DISTINCTION THIS FILE EXISTS TO MAKE
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The user: *"we need all steps fully functional and built out"*. Answering that required
 * separating two things the pipeline board had been treating alike — a stage whose button
 * WRITES, and a stage whose button merely NAVIGATES to a filtered list.
 *
 * Measured by enumerating `app.routes` on the running backend at 13:10 on 2026-11-10, and
 * recorded here because a count without its method is the thing this repo keeps retracting:
 *
 *     stage      write endpoint                                    state
 *     schedule   (none existed)                                    BUILT 2026-11-10
 *     submit     POST /govern/evals/jobs                           already live
 *     score      -- none needed; scoring is a read of job output    n/a
 *     gate       (none existed)                                    BUILT 2026-11-10
 *     approve    POST /approval-requests/{id}/approve               already live
 *     operate    POST /govern/models/{change,decommission,eol-alarms}  already live
 *     enforce    POST /govern/enforcement/model-deny-apply          2e38513d
 *
 * `score` IS DELIBERATELY `none` RATHER THAN A GAP. Scoring is parsing a completed job's
 * output; there is nothing to write. Its act is to submit another evaluation, which is
 * stage 2's write, and attributing stage 2's button to stage 3 would be the kind of
 * double-count the board was restructured to remove.
 *
 * ── WHY THIS IS A TABLE AND NOT A FIELD ON THE STAGE VIEW ─────────────────────────────────
 * `LoopStageView` comes from the backend read. Whether a stage can WRITE is a fact about
 * this frontend's wiring — which endpoint a button calls — so putting it on the backend
 * view would make the backend assert something only the UI knows. Keeping it here also
 * means the accounting is checkable: the gate below asserts the table is total over
 * `LOOP_STAGES`, so a new stage cannot be added without someone deciding whether it acts.
 */

import { LOOP_STAGES, type LoopStage } from './useModelControlLoop';

/**
 * What a stage's control does.
 *
 *   write       it calls an endpoint that changes the account or the policy store
 *   navigate    it opens a filtered list. Useful, but it is a READ
 *   none        there is nothing to do here, and that is correct rather than missing
 */
export type StageActKind = 'write' | 'navigate' | 'none';

/**
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT A WRITE ACTUALLY MUTATES — THE ACT LENS, ADDED 2026-11-10
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * User framing: *"ensuring that we can actually interact with our AWS services via AVA
 * Govern"*. `kind: 'write'` cannot answer that, and the gap is not academic — it was
 * hiding a real ambiguity on this very table.
 *
 * TWO COMPLETELY DIFFERENT THINGS WERE BOTH `kind: 'write'`:
 *
 *   · a call that CHANGES AN AWS RESOURCE. `scheduler:UpdateSchedule` really does start a
 *     recurring bill; `iam:PutRolePolicy` really does stop a model being invoked.
 *   · a call that RECORDS A DECISION IN AVA'S OWN DynamoDB. An approval row and a
 *     decommission row change nothing in Bedrock. The model keeps serving traffic.
 *
 * A reader who clicks "Record decommission" and sees a success toast may reasonably believe
 * the model is now retired. It is not. Nothing in AWS changed. That belief is the most
 * expensive thing this module could create, and `kind: 'write'` was the field that allowed
 * it.
 *
 * `operate` is the sharpest case and the reason this is a separate field rather than a
 * narrower `kind`: it owns THREE endpoints, two of which record and one of which creates a
 * real CloudWatch alarm. One stage, both reaches.
 *
 * ── MEASURED, NOT ASSUMED ─────────────────────────────────────────────────────────────────
 * Every `api` below was traced on 2026-11-10 from the route to the boto3 call in the
 * service, not inferred from the endpoint name:
 *
 *     schedule   services/govern_eval_automation_service.py   scheduler:UpdateSchedule
 *     submit     services/govern_evals_service.py             bedrock:CreateEvaluationJob
 *     gate       core DynamoDB (GOVERN_ENFORCEMENT)           -- record only
 *     approve    core/model_decision_store.py (us-east-2)     -- record only
 *     operate    services/govern_models_service.py            cloudwatch:PutMetricAlarm
 *                core/model_decision_store.py                 -- and records
 *     enforce    services/govern_model_enforcement_service.py iam:PutRolePolicy
 *
 * `enforce` additionally calls `iam:SimulatePrincipalPolicy` BEFORE writing, which is why
 * its plan can say what traffic a rule would stop rather than guessing.
 */
export type ActReach =
  /** Changes a resource in the AWS account. `api` names the call, so the claim is checkable. */
  | { to: 'aws'; api: string }
  /** Writes AVA's own store and nothing else. The AWS estate is unchanged. */
  | { to: 'record'; store: string }
  /** Both: at least one endpoint on this stage mutates AWS and at least one only records. */
  | { to: 'both'; api: string; store: string };

/**
 * HAS THIS ACT EVER ACTUALLY RUN AGAINST THE ACCOUNT?
 *
 * ── WHY A FOURTH FIELD, ADDED 2026-11-11 ──────────────────────────────────────────────
 * `reach` says what an act WOULD mutate. It says nothing about whether anyone has ever
 * made it do so, and those are different claims that this file was conflating. A reader
 * deciding whether to trust the pipeline needs the second distinction, and a table that
 * offers only the first invites the reading that every named API is a demonstrated
 * capability.
 *
 * ── SUPERSEDED 2026-11-12: THE EXAMPLE HERE WENT FALSE IN FIVE HOURS, WHICH IS THE ARGUMENT
 * This paragraph read: *"'This stage calls `iam:PutRolePolicy`' is true of `enforce` and
 * has NEVER happened; 'this stage calls `cloudwatch:PutMetricAlarm`' is true of `operate`
 * and there is a real alarm in us-east-1 right now."* It was accurate when written at 08:14
 * on 2026-11-11 and false by 13:05, when `d538cb32` applied the Deny to nine roles and
 * reverted it. So from then until 2026-11-12 this file said `iam:PutRolePolicy` "has NEVER
 * happened" **185 lines above** the `proof: { state: 'exercised' }` entry recording that it
 * had — the comment contradicting the data structure it was introducing, in the same file.
 *
 * Corrected by DELETING the per-stage example rather than updating it. An illustration keyed
 * to a specific stage's current proof state is a second place where that state is written
 * down, and this file exists because facts written in two places drift. `STAGE_ACTS` below
 * is the one place; read `proof` there. (Measured 2026-11-12: all four AWS-reaching acts
 * carry `state: 'exercised'`, so an example contrasting "never" with "proven" could not be
 * drawn from this table today even if one were wanted.)
 *
 * It also stops a drift this file had already started: the proof was being recorded, but
 * in COMMENTS, inconsistently — `schedule` carried a "PROVEN LIVE 2026-11-10" note,
 * `operate` mentioned its alarm in prose, `submit` and `enforce` said nothing. A fact
 * worth writing three times in comments is a field.
 *
 * ── THIS IS A DECLARED HISTORICAL FACT, WHICH IS A RISK, SO IT CARRIES ITS EVIDENCE ───
 * Nothing in the account can derive "an operator once clicked this". So unlike `reach`,
 * which is checkable against the route table, each entry here is a dated claim with the
 * command that established it — the repo's standing rule for a fact that cannot be
 * derived. `evidence` is mandatory on the exercised arm precisely so a future "yes I
 * think we tested that" cannot be entered without one.
 *
 * What IS derived is the POPULATION: proof is required exactly when `reach` touches AWS
 * (`aws` or `both`) and must be null otherwise, asserted both directions by
 * `test_stage_act_derive`. So a new AWS-reaching act cannot compile without a decision
 * here, and an act downgraded to record-only cannot keep a stale proof.
 */
export type ActProof =
  /** It has run against the real account. `evidence` is the command that showed it. */
  | { state: 'exercised'; on: string; evidence: string }
  /** Built and reachable, but never once run against the account. `why` says what stops it. */
  | { state: 'never'; why: string };

export interface StageAct {
  kind: StageActKind;
  /** The endpoint the write calls, so a claim about capability is checkable. */
  endpoint: string | null;
  /** Why, for a tooltip. States the BILLABLE ones as billable. */
  why: string;
  /**
   * What the write REACHES. Null only when `kind` is not `'write'` — there is nothing to
   * describe the reach of. Required, so a new write cannot be added without someone
   * deciding whether it touches AWS or only AVA's records.
   */
  reach: ActReach | null;
  /**
   * Whether the act has ever run against the account. Non-null EXACTLY when `reach`
   * touches AWS; null for record-only acts and for stages that cannot act.
   *
   * Record-only acts are deliberately out of scope rather than marked unknown: the
   * question this field answers is "can AVA really move the AWS estate", and inventing a
   * proof state for a DynamoDB write would pad the tally with rows that do not speak to
   * it. An honest null beats a guessed value.
   */
  proof: ActProof | null;
}

/**
 * TOTAL over `LoopStage`, so a stage cannot be added without a decision about its act.
 *
 * Every `write` here is an endpoint I confirmed exists in the route table. If one is
 * removed from the backend, `test_stage_act_derive` fails rather than this surface quietly
 * offering a dead button — which is the defect an earlier audit of this repo found across
 * three modules.
 */
export const STAGE_ACTS: Record<LoopStage, StageAct> = {
  schedule: {
    kind: 'write',
    endpoint: 'POST /govern/evals/automation-apply',
    why: 'Enables or disables the recurring evaluation probe. BILLABLE on enable: every '
      + 'firing bills Bedrock inference per dataset record per model, plus the judge once '
      + 'per metric. Disabled is the correct default, so enabling is a deliberate act and '
      + 'goes through plan, estimate, confirm, apply.',
    reach: { to: 'aws', api: 'scheduler:UpdateSchedule' },
    // Re-verified first-hand 2026-11-11 rather than carried over from the 2026-11-10
    // note that used to sit here: read back as State=ENABLED, cron(0 6 ? * MON *), UTC.
    proof: {
      state: 'exercised',
      on: '2026-11-10, re-verified 2026-11-11',
      evidence: "aws scheduler get-schedule --name ava-govern-model-eval-probe -> "
        + "State=ENABLED, cron(0 6 ? * MON *) UTC. Read from AWS, not from the apply "
        + "response's own read-back.",
    },
  },
  submit: {
    kind: 'write',
    endpoint: 'POST /govern/evals/jobs',
    why: 'Creates a real Bedrock model-evaluation job against the pinned probe dataset. '
      + 'BILLABLE, and the only control in the module that spends money per click, which '
      + 'is why it states its cost before it asks for a confirmation.',
    reach: { to: 'aws', api: 'bedrock:CreateEvaluationJob' },
    // PROVEN 2026-11-11, and this one had never been driven from the UI before: the
    // resources existed since 2026-11-02 and six jobs had run from a SCRIPT, while the
    // product refused because all four GOVERN_EVAL_* settings were empty. Wiring them was
    // the whole fix. Driven through RunProbeAction end to end -- select, plan (free),
    // read the $0.39 estimate, type the confirmation, run.
    proof: {
      state: 'exercised',
      on: '2026-11-11',
      evidence: 'Driven from RunProbeAction against the account: job '
        + 'ava-probe-amazon-nova-micro-v1-0-202611111352 (id eee2iqyxs88q). Confirmed '
        + 'independently of the UI with aws bedrock list-evaluation-jobs -> '
        + 'Status=InProgress. $0.39 estimated, 150 model + 600 judge inferences.',
    },
  },
  score: {
    kind: 'none',
    endpoint: null,
    why: 'Nothing to write. Scoring parses a completed job output, so the act that changes '
      + 'this stage is submitting another evaluation - stage 2 own write. Giving this '
      + 'stage a button would be stage 2 counted twice.',
    // Null because `kind` is not a write. There is no reach to describe.
    reach: null,
    // Null follows from `reach` being null: no reach to AWS, so no proof to give.
    proof: null,
  },
  gate: {
    kind: 'write',
    endpoint: 'POST /govern/models/gate-thresholds',
    why: 'Sets the policy thresholds every verdict is judged against. NOT billable, but it '
      + 're-judges the whole estate: a model that passed yesterday can fail today with no '
      + 'change to the model. So the write carries provenance and previews how many models '
      + 'it would flip before it is taken.',
    // RECORD ONLY. The thresholds live in AVA's own GOVERN_ENFORCEMENT table; no AWS
    // resource changes. What changes is how AVA JUDGES the estate, which is real but is
    // a policy fact rather than an account fact.
    reach: { to: 'record', store: 'AVA DynamoDB (GOVERN_ENFORCEMENT)' },
    // Record-only, so out of scope by construction -- see `proof` on the interface.
    proof: null,
  },
  approve: {
    kind: 'write',
    endpoint: 'POST /approval-requests/{id}/approve',
    why: 'Records a human deploy decision for a model. Recording an approval restricts '
      + 'nothing - the stage that would PREVENT an unapproved model from being invoked is '
      + 'stage 7.',
    // RECORD ONLY, and this is the stage where that matters most. An approval row changes
    // nothing in Bedrock: the model was invocable before it and is invocable after it.
    // The `why` above already says so; `reach` makes it machine-checkable.
    reach: { to: 'record', store: 'AVA DynamoDB (us-east-2 decision store)' },
    // Record-only, so out of scope by construction -- see `proof` on the interface.
    proof: null,
  },
  operate: {
    kind: 'write',
    endpoint: 'POST /govern/models/{change,decommission,eol-alarms}',
    why: 'Records a change, plans a decommission, or creates a real CloudWatch alarm for an '
      + 'approaching end-of-life date.',
    // BOTH, and it is the only stage that is. Two of its three endpoints record a
    // decision; `eol-alarms` creates a real CloudWatch alarm. One such alarm exists in
    // us-east-1 today, created through this UI.
    reach: {
      to: 'both',
      api: 'cloudwatch:PutMetricAlarm',
      store: 'AVA DynamoDB (us-east-2 decision store)',
    },
    // `both` counts as AWS-reaching, so this needs a proof and has one. Note the alarm
    // NOTIFIES NOBODY -- AlarmActions is empty -- which is recorded here because "an
    // alarm exists" is otherwise an easy thing to read as "someone gets told".
    proof: {
      state: 'exercised',
      on: '2026-11-09, re-verified 2026-11-11',
      evidence: 'A real alarm created through this UI exists in us-east-1: '
        + 'AVA-Govern-eol-model-us-anthropic-claude-sonnet-4-5-20250929-v1-0. '
        + 'aws cloudwatch describe-alarms --alarm-name-prefix AVA-Govern-eol-model -> '
        + 'StateValue=OK, AlarmActions=[] (it notifies nobody).',
    },
  },
  enforce: {
    kind: 'write',
    endpoint: 'POST /govern/enforcement/model-deny-apply',
    why: 'Attaches an IAM Deny on bedrock:InvokeModel to the invoking roles. The only '
      + 'surface in Govern that writes to a governed account identity layer, so it refuses '
      + 'unless nine conditions are clear and dry_run defaults true.',
    // THE ONLY ACT IN THIS MODULE THAT CAN STOP A MODEL BEING USED. It calls
    // `iam:SimulatePrincipalPolicy` first, which is why its plan can state what traffic a
    // rule WOULD stop rather than estimating: measured 2 of 134 denied with 0 in use for
    // the narrow rule, 133 of 134 with 7 BEING CALLED for the widest.
    reach: { to: 'aws', api: 'iam:PutRolePolicy' },
    // PROVEN 2026-11-11, and it was the LAST of the four. It had never run, and the
    // reason was NOT a missing capability: two guards were refusing on grounds that could
    // never be satisfied. Both were fixed by narrowing them to what they are actually
    // about, never by overriding a refusal:
    //   · `plan_complete` counted measured COVERAGE gaps as missing inputs, so an estate
    //     containing any non-role caller (a service principal invoking Bedrock is normal
    //     and permanent) could never produce an appliable plan. Coverage moved to
    //     `coverage_gaps`, which still renders. Read failures still refuse.
    //   · one role that can create evaluation jobs vetoed the write for all ten. It is an
    //     EXCLUSION now -- skipped, named, and reported as a `skipped` outcome -- which is
    //     the same device `NEVER_DENY_ROLE_PREFIXES` already uses. The self-sealing role
    //     is still never denied; it just no longer speaks for the other nine.
    proof: {
      state: 'exercised',
      on: '2026-11-11',
      evidence: 'Driven on the narrow rule (gate_verdict_fail): 2 of 136 models denied, 0 '
        + 'in use, 9 roles written and 1 excluded. Verified INDEPENDENTLY of the apply '
        + 'response with aws iam get-role-policy --policy-name AvaModelGovernanceDeny on '
        + 'all 9 (Effect=Deny over exactly the 2 model ARNs) and confirmed absent on the '
        + 'excluded role. Fully reverted with iam:DeleteRolePolicy: 9 removed, 0 left. '
        + 'The put/get/delete cycle was proven on a throwaway policy BEFORE the real '
        + 'write, because a write whose cleanup is unproven is not reversible.',
    },
  },
};

/** How many stages can write. The pipeline's own capability line. */
export function stageActTally(): {
  write: number; navigate: number; none: number; total: number;
} {
  const kinds = LOOP_STAGES.map((s) => STAGE_ACTS[s].kind);
  return {
    write: kinds.filter((k) => k === 'write').length,
    navigate: kinds.filter((k) => k === 'navigate').length,
    none: kinds.filter((k) => k === 'none').length,
    total: LOOP_STAGES.length,
  };
}

/**
 * The sentence the board publishes about its own capability.
 *
 * Deliberately names the `none` stage rather than folding it into the total, because
 * "6 of 7 can act" invites the question about the seventh and the answer is good: there is
 * nothing to write there. A bare fraction would read as a gap.
 */
export function stageActSentence(): string {
  const t = stageActTally();
  const nones = LOOP_STAGES.filter((s) => STAGE_ACTS[s].kind === 'none');
  const tail = nones.length === 0
    ? ''
    : ` ${nones.length === 1 ? 'The remaining stage' : 'The remaining stages'} (`
      + `${nones.join(', ')}) ${nones.length === 1 ? 'has' : 'have'} nothing to write: `
      + 'it is a read of job output.';
  const r = actReachTally();
  return `${t.write} of ${t.total} stages can act, and ${r.changesAws} of those `
    + `${r.changesAws === 1 ? 'changes' : 'change'} AWS.${tail}`;
}

/**
 * HOW MANY ACTS REACH AWS, AND HOW MANY ONLY RECORD A DECISION.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE NUMBER THE ACT LENS ASKS FOR
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * "6 of 7 stages can act" is true and was not enough: it counts an approval row in AVA's
 * own DynamoDB the same as an IAM Deny that stops a model being invoked. A reader planning
 * a governance programme on the first number would believe this module can retire a model.
 * It cannot — it can record that someone decided to.
 *
 * `both` counts toward BOTH tallies on purpose, so the two numbers do not sum to the write
 * count. That is correct and is the honest shape: `operate` really does have one endpoint
 * that changes AWS and two that only record, and forcing it into one bucket would be a lie
 * whichever bucket won. A caller who needs a partition must say which half it means.
 */
export function actReachTally(): {
  changesAws: number; recordsOnly: number; both: number; writes: number;
} {
  const reaches = LOOP_STAGES
    .map((s) => STAGE_ACTS[s])
    .filter((a) => a.kind === 'write')
    .map((a) => a.reach);
  return {
    changesAws: reaches.filter((r) => r?.to === 'aws' || r?.to === 'both').length,
    recordsOnly: reaches.filter((r) => r?.to === 'record' || r?.to === 'both').length,
    both: reaches.filter((r) => r?.to === 'both').length,
    writes: reaches.length,
  };
}

/**
 * HOW MANY OF THE AWS-REACHING ACTS HAVE ACTUALLY RUN.
 *
 * The next question after `actReachTally`, and the one a reader actually wants: of the
 * acts that CAN move the account, how many have ever been made to. Derived from `proof`,
 * whose population is in turn derived from `reach`, so this cannot drift out of step with
 * either.
 *
 * `awsActs === exercised + never` is an accounting identity the gate asserts, because the
 * useful failure is a new AWS act added with no proof decision — which the type already
 * blocks at compile time, but a tally that silently dropped it would hide a stale entry.
 */
export function actProofTally(): {
  awsActs: number; exercised: number; never: number;
} {
  const proofs = LOOP_STAGES
    .map((s) => STAGE_ACTS[s])
    .filter((a) => a.reach !== null && (a.reach.to === 'aws' || a.reach.to === 'both'))
    .map((a) => a.proof);
  return {
    awsActs: proofs.length,
    exercised: proofs.filter((p) => p?.state === 'exercised').length,
    never: proofs.filter((p) => p?.state === 'never').length,
  };
}

/**
 * One sentence: how much of this module's AWS reach is demonstrated rather than declared.
 *
 * NAMES THE UNPROVEN ONES. A bare "3 of 4" invites the reader to assume the missing one is
 * arbitrary; it is the only act that can stop a model being invoked, which is the one a
 * governance reader cares most about. So the stages are named, not counted.
 */
export function actProofSentence(): string {
  const t = actProofTally();
  if (t.never === 0) {
    return `All ${t.awsActs} acts that change AWS have been run against this account.`;
  }
  const unproven = LOOP_STAGES.filter((s) => STAGE_ACTS[s].proof?.state === 'never');
  return `${t.exercised} of ${t.awsActs} acts that change AWS have been run against this `
    + `account. Not yet run: ${unproven.join(', ')} — built and reachable, never exercised.`;
}

/**
 * The AWS APIs this module can actually call, de-duplicated and sorted.
 *
 * DERIVED FROM THE TABLE, never a hand-kept list, because that is the claim a reader is
 * most likely to want to check against their own IAM policy — and a hand-kept copy of it
 * would be the twenty-ninth unsafe list in this repo.
 */
export function awsApisReachable(): string[] {
  const apis = LOOP_STAGES
    .map((s) => STAGE_ACTS[s].reach)
    .flatMap((r) => (r && (r.to === 'aws' || r.to === 'both') ? [r.api] : []));
  return [...new Set(apis)].sort();
}

/** Plain English for one stage's reach, for a tooltip. Null when the stage cannot act. */
export function reachLabel(stage: LoopStage): string | null {
  const { reach } = STAGE_ACTS[stage];
  if (reach === null) return null;
  switch (reach.to) {
    case 'aws':
      return `Changes AWS: calls ${reach.api}.`;
    case 'record':
      return `Records a decision in ${reach.store}. Nothing in AWS changes, so the model `
        + 'keeps behaving exactly as it did before.';
    case 'both':
      return `Both: one control calls ${reach.api} and changes AWS; the others record a `
        + `decision in ${reach.store} and change nothing in AWS.`;
    default: {
      const unhandled: never = reach;
      return unhandled;
    }
  }
}

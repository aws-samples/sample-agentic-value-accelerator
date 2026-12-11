/**
 * Pure derivations for the end-of-life alarm write path.
 *
 * `POST /govern/models/eol-alarms` has taken an `apply` flag since it was written, and no
 * surface in `frontend/src` ever passed it true: `ModelDeprecationExposure.tsx` called it
 * with `apply: false` and that was the only call site. The plan was reachable, the act was
 * not. This file is the derive half of closing that, and it holds every sentence the panel
 * shows, because none of the rules below is visible to `tsc`.
 *
 * ## WHAT THIS WRITES, AND WHY IT IS THE RIGHT FIRST ACT
 *
 * One CloudWatch metric alarm per deprecated-model call form that this account is still
 * invoking. Measured by driving the plan endpoint 2026-11-05: ONE alarm, on
 * `us.anthropic.claude-sonnet-4-5-20250929-v1:0`, which AWS marks non-ACTIVE with an
 * end-of-life date of 2027-04-08 and which this account has invoked. The alarm is named
 * `AVA-Govern-eol-model-...` and `cloudwatch:DeleteAlarms` is granted on `AVA-*`, so the
 * act has an undo path that does not depend on the act having worked.
 *
 * ## A WRITE IS NOT A READ, AND THE HONESTY RULES DO NOT TRANSFER
 *
 * A failed read leaves a gap in knowledge. A failed write leaves STATE — and this endpoint
 * reports a partial apply rather than rolling back, deliberately ("a half-created alarm set
 * is still better evidence than none"). So:
 *
 *   · `applyOutcome` has a PARTIAL arm. A non-empty `applied` beside a non-empty
 *     `apply_errors` is neither success nor failure, and rendering it as either hides what
 *     the account now contains.
 *   · `applyGate` refuses when `live` is false. That flag is `read_ok` from
 *     `describe_alarms`, not freshness: false means the diff never ran, so the
 *     create/update split is unknown. Offering an apply there would write blind.
 *   · `notifyGate` is a warning shown BEFORE the apply, not a note after it. Without an
 *     SNS topic the alarms are created with `ActionsEnabled=false` and "record state but
 *     notify NOBODY" — a fact an operator needs while deciding, which the backend can only
 *     tell them once the write has already happened.
 *   · `creationIsNotCoverage` exists because the backend discloses that a created alarm can
 *     sit in `INSUFFICIENT_DATA`: the subject set comes from the invocation log group,
 *     which sees further back than `cloudwatch:ListMetrics`. So a successful apply is
 *     evidence that an alarm EXISTS, never that it is watching a live series.
 *
 * ## THE TWO COUNTS THAT ARE NOT THE SAME COUNT
 *
 * `exposure_count` counts MODELS; `specs` counts ALARMS. They differ in both directions —
 * one model invoked through both `global.` and `us.` needs two alarms, and a model seen
 * only as a masked ARN gets none. The second case is `unalarmable`, which is real exposure
 * that no alarm covers, and it was not even present in the frontend type until today.
 * `coverageGap` publishes both directions rather than letting a reader subtract.
 *
 * Backend contract: backend/src/models/govern_models.py `EolAlarmPlanResponse` and
 * services/govern_models_service.py:1223.
 * Gated by src/tests/test_eol_alarm_derive.test.ts.
 */

import type { AwsEolAlarmPlanResponse, AwsEolAlarmSpec } from '../../../api/client';

/** Where the operator is in the plan → review → apply → outcome arc. */
export type AlarmStage = 'idle' | 'planning' | 'review' | 'applying' | 'outcome';

export type AlarmTone = 'critical' | 'warn' | 'ok' | 'unknown' | 'neutral';

/** Tailwind per tone. One map, so no card invents its own palette. */
export const ALARM_TONE_CLASS: Record<AlarmTone, string> = {
  critical: 'border-rose-200 bg-rose-50 text-rose-800',
  warn: 'border-amber-200 bg-amber-50 text-amber-800',
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  unknown: 'border-slate-300 border-dashed bg-slate-50 text-slate-700',
  neutral: 'border-slate-200 bg-white text-slate-700',
};

/**
 * THE STAGE, derived from the response rather than tracked separately where possible.
 *
 * `dry_run` is the backend's own statement about whether it wrote, so an outcome is
 * recognised from the payload and not from which button the UI remembers pressing. The two
 * in-flight stages are the only ones the component must supply, because a request in flight
 * is not a fact about the account.
 */
export function alarmStage(
  plan: AwsEolAlarmPlanResponse | null,
  inFlight: 'none' | 'planning' | 'applying',
): AlarmStage {
  if (inFlight === 'planning') return 'planning';
  if (inFlight === 'applying') return 'applying';
  if (!plan) return 'idle';
  return plan.dry_run ? 'review' : 'outcome';
}

/** How many alarms this plan would write. `to_update` counts: it is a `put_metric_alarm` too. */
export function writeCount(plan: AwsEolAlarmPlanResponse): number {
  return plan.to_create.length + plan.to_update.length;
}

/**
 * WHETHER AN APPLY MAY BE OFFERED AT ALL, and the reason when it may not.
 *
 * Four arms, in the order they must be checked. `blocked` is not a disabled button: the
 * panel renders no apply control at all, which is a different thing from a control that is
 * present and declining.
 *
 * THE CROSS-REFERENCE HERE WENT STALE AND IS REMOVED, 2026-11-11. It read "the same
 * distinction the deny-plan surface makes between a control that is off and one that does
 * not exist". The deny-plan surface no longer makes that distinction — its control exists
 * and refuses — so pointing a reader at it taught the wrong lesson. This repo has been
 * burned twice by cross-references that rotted because nothing checked the destination;
 * the claim about THIS panel stands on its own above.
 */
export function applyGate(plan: AwsEolAlarmPlanResponse | null): {
  allowed: boolean;
  kind: 'no_plan' | 'diff_failed' | 'nothing_exposed' | 'nothing_to_write' | 'ready';
  tone: AlarmTone;
  headline: string;
  detail: string;
} {
  if (!plan) {
    return {
      allowed: false,
      kind: 'no_plan',
      tone: 'neutral',
      headline: 'Build the plan first',
      detail: 'There is no apply without a plan for these exact inputs: the thing you would '
        + 'be approving is the alarm list, and it has not been read yet.',
    };
  }
  if (!plan.live) {
    return {
      allowed: false,
      kind: 'diff_failed',
      tone: 'unknown',
      headline: 'The existing-alarm read failed, so nothing can be written',
      detail: 'Which alarms already exist is unknown, which means the create-or-update split '
        + 'is unknown too. Writing here would be writing blind, and nothing was written. '
        + 'Try again once the account answers.',
    };
  }
  if (plan.exposure_count === 0) {
    return {
      allowed: false,
      kind: 'nothing_exposed',
      tone: 'ok',
      headline: 'Nothing to alarm on — no deprecated model is being called',
      detail: 'An empty plan here is the correct result, not a planner that did nothing. The '
        + 'read answered and found no invocation of a model AWS has marked non-ACTIVE.',
    };
  }
  if (writeCount(plan) === 0) {
    return {
      allowed: false,
      kind: 'nothing_to_write',
      tone: 'ok',
      headline: 'Already covered — every alarm this plan wants exists and matches',
      detail: `${plan.unchanged.length} alarm(s) are already in the account with the exact `
        + 'settings this plan would write, so applying it would change nothing.',
    };
  }
  return {
    allowed: true,
    kind: 'ready',
    tone: 'warn',
    headline: `${writeCount(plan)} alarm(s) would be written to CloudWatch`,
    detail: 'This is a real write to the governed account. Review each alarm and what it '
      + 'cannot tell you, then confirm.',
  };
}

/**
 * The notify warning, read BEFORE the apply.
 *
 * The backend can only tell you this afterwards — its note says "N alarm(s) written with
 * ActionsEnabled=false" once the write has happened. An operator deciding whether to write
 * needs it first, so this is derived from the input rather than from the response.
 */
export function notifyGate(snsTopicArn: string): {
  notifies: boolean;
  tone: AlarmTone;
  headline: string;
  detail: string;
} {
  if (snsTopicArn.trim()) {
    return {
      notifies: true,
      tone: 'ok',
      headline: 'Alarms will notify the topic you named',
      detail: 'Each alarm is created with that topic as its action, so a breach reaches '
        + 'somebody rather than only being recorded.',
    };
  }
  return {
    notifies: false,
    tone: 'warn',
    headline: 'These alarms will notify nobody',
    detail: 'With no topic they are created with actions disabled: they will record state in '
      + 'CloudWatch and tell no one. That is still useful evidence, and it is not a control. '
      + 'Name a topic to make them tell someone.',
  };
}

/**
 * What a created alarm does and does not prove.
 *
 * A CONSTANT, because it is true of every apply this surface can make and must not read as
 * a property of a particular run. The backend discloses the mechanism: the subject set comes
 * from the invocation log group, which sees traffic older than `cloudwatch:ListMetrics`
 * does, so an alarm can be created against a series that metric-land cannot currently see.
 */
export const CREATION_IS_NOT_COVERAGE = {
  headline: 'A created alarm is not proof of coverage',
  detail: 'These alarms are planned from the invocation log, which sees further back than '
    + 'CloudWatch metrics do, so a new alarm can sit in INSUFFICIENT_DATA and watch nothing '
    + 'yet. Creation proves the alarm exists. Only a state transition proves it is watching.',
} as const;

/**
 * One alarm, as a sentence composed from its own fields.
 *
 * NOT A HARDCODED SENTENCE. Every clause comes from the spec, so a changed threshold or a
 * changed comparison changes what the operator reads. The unfamiliar-shape arm matters as
 * much as the normal one: if the backend ever sends a comparison this function does not
 * know, it says so rather than printing a confident sentence about a rule it misread — and
 * an operator approving a write is exactly the wrong reader to mislead.
 */
export function alarmSentence(spec: AwsEolAlarmSpec): { text: string; recognised: boolean } {
  const window = describeWindow(spec.period_seconds);
  const dimension = spec.dimensions.map(d => `${d.Name}=${d.Value}`).join(', ') || 'no dimension';
  if (spec.comparison === 'GreaterThanThreshold' && spec.threshold === 0) {
    return {
      recognised: true,
      text: `Fires when ${spec.namespace} ${spec.metric_name} (${spec.statistic}) for `
        + `${dimension} is above 0 in any ${window} — that is, the moment this model is `
        + 'called at all.',
    };
  }
  return {
    recognised: false,
    text: `Fires when ${spec.namespace} ${spec.metric_name} (${spec.statistic}) for `
      + `${dimension} is ${spec.comparison} ${spec.threshold} over ${window}. This surface `
      + 'does not recognise that rule shape, so read the alarm settings themselves before '
      + 'approving it.',
  };
}

/** A period in seconds as the words an operator uses. Exact divisions only. */
export function describeWindow(seconds: number): string {
  if (seconds === 3600) return '1-hour window';
  if (seconds === 86400) return '1-day window';
  if (seconds % 3600 === 0) return `${seconds / 3600}-hour window`;
  if (seconds % 60 === 0) return `${seconds / 60}-minute window`;
  return `${seconds}-second window`;
}

/**
 * Where exposure and alarms do not line up, in BOTH directions.
 *
 * Returned as a list of findings rather than one sentence, because the two directions have
 * opposite meanings: more alarms than models is a call-form fan-out and is fine, while more
 * models than alarms means exposure nothing watches.
 */
export function coverageGap(plan: AwsEolAlarmPlanResponse): {
  kind: 'uncovered' | 'fan_out' | 'aligned';
  tone: AlarmTone;
  headline: string;
  detail: string;
}[] {
  const out: { kind: 'uncovered' | 'fan_out' | 'aligned'; tone: AlarmTone; headline: string; detail: string }[] = [];
  if (plan.unalarmable.length > 0) {
    out.push({
      kind: 'uncovered',
      tone: 'critical',
      headline: `${plan.unalarmable.length} deprecated model(s) in use that NO alarm can cover`,
      detail: 'Every call form observed for them was a masked ARN, and a masked account id '
        + `can never match a CloudWatch dimension exactly: ${plan.unalarmable.join(', ')}. `
        + 'This is real exposure, and applying this plan does not address it.',
    });
  }
  if (plan.specs.length > plan.exposure_count) {
    out.push({
      kind: 'fan_out',
      tone: 'neutral',
      headline: `${plan.specs.length} alarms for ${plan.exposure_count} model(s)`,
      detail: 'CloudWatch matches a dimension value exactly, so one model called through more '
        + 'than one prefix needs one alarm per call form. More alarms than models is correct '
        + 'here, not a duplicate.',
    });
  }
  if (out.length === 0) {
    out.push({
      kind: 'aligned',
      tone: 'ok',
      headline: 'Every exposed model has an alarm in this plan',
      detail: 'The alarm count and the exposed-model count agree, and no exposed model was '
        + 'left without an alarmable dimension.',
    });
  }
  return out;
}

/**
 * Alarms AVA owns whose model is no longer exposed. NAMED, never auto-deleted.
 *
 * Deleting them automatically would be a second, unrequested write, and an alarm that no
 * longer has a subject is evidence of a resolved exposure rather than litter.
 */
export function orphanedFinding(plan: AwsEolAlarmPlanResponse): {
  count: number;
  headline: string;
  detail: string;
} | null {
  if (plan.orphaned.length === 0) return null;
  return {
    count: plan.orphaned.length,
    headline: `${plan.orphaned.length} alarm(s) AVA created no longer have an exposed model`,
    detail: 'Either AWS moved the model back to ACTIVE or this account stopped calling it. '
      + 'They are named rather than deleted: removing them is a separate decision, and an '
      + 'alarm with no subject is a record of an exposure that ended.',
  };
}

/**
 * WHAT ACTUALLY HAPPENED. Four arms, and `partial` is the one that must not be rounded off.
 *
 * The endpoint applies each alarm independently and reports failures per alarm rather than
 * rolling back, so `applied` and `apply_errors` can BOTH be non-empty. Calling that a
 * success hides failures; calling it a failure hides alarms that now exist in the account.
 */
export function applyOutcome(plan: AwsEolAlarmPlanResponse): {
  kind: 'not_applied' | 'applied' | 'partial' | 'failed';
  tone: AlarmTone;
  headline: string;
  detail: string;
  applied: string[];
  errors: string[];
} {
  if (plan.dry_run) {
    return {
      kind: 'not_applied',
      tone: 'neutral',
      headline: 'Nothing was written — this is the plan',
      detail: 'The response says it was a dry run, so no alarm was created or changed.',
      applied: [],
      errors: [],
    };
  }
  const applied = plan.applied;
  const errors = plan.apply_errors;
  if (applied.length > 0 && errors.length > 0) {
    return {
      kind: 'partial',
      tone: 'warn',
      headline: `${applied.length} alarm(s) written, ${errors.length} failed`,
      detail: 'A partial apply is reported rather than undone, so the account now holds the '
        + 'ones that succeeded. Re-running is safe: an alarm that already matches is left '
        + 'unchanged.',
      applied,
      errors,
    };
  }
  if (errors.length > 0) {
    return {
      kind: 'failed',
      tone: 'critical',
      headline: `No alarm was written — ${errors.length} failed`,
      detail: 'Every write was attempted and every one failed, so the account is unchanged. '
        + 'The error code is reported per alarm below.',
      applied: [],
      errors,
    };
  }
  if (applied.length === 0) {
    return {
      kind: 'applied',
      tone: 'ok',
      headline: 'Nothing needed writing',
      detail: 'The apply ran and had no work to do: every alarm the plan wanted was already '
        + 'in the account with the same settings.',
      applied: [],
      errors: [],
    };
  }
  return {
    kind: 'applied',
    tone: 'ok',
    headline: `${applied.length} alarm(s) written to CloudWatch`,
    detail: 'Each is named below. They can be removed again with the same scope they were '
      + 'created under, so this act is reversible.',
    applied,
    errors: [],
  };
}

/**
 * The text on the confirm control, which must name the act and its size.
 *
 * "Confirm" alone is a button whose consequence lives somewhere else on the screen. This
 * repo has the rule already for its DynamoDB writes; the same reasoning applies to a
 * CloudWatch write.
 */
export function confirmLabel(plan: AwsEolAlarmPlanResponse): string {
  const n = writeCount(plan);
  return `Create ${n} CloudWatch alarm${n === 1 ? '' : 's'}`;
}

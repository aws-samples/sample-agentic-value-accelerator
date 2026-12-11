/**
 * EolAlarmPlanPanel — plan, review, confirm, apply, for the end-of-life alarms.
 *
 * `POST /govern/models/eol-alarms` has had an `apply` flag since it was written and no
 * surface ever passed it true. This panel is the arm that does, and it replaces the
 * three-line dry-run block that used to sit inside `ModelDeprecationExposure.tsx`.
 *
 * ## WHAT AN OPERATOR SEES, IN THE ORDER IT APPEARS
 *
 *   1. THE DESTINATION AND THE ACT, before anything else: how many alarms, to CloudWatch,
 *      in the governed account. From the response, not from a constant here.
 *   2. WHETHER ANYONE WILL BE TOLD. Without an SNS topic the alarms are created with
 *      actions disabled and notify nobody. The backend can only say so after the write, so
 *      this is derived from the input and shown while the decision is still open.
 *   3. EVERY ALARM, as a sentence built from its own fields, with its own `limitation`
 *      string beside it — the thing it cannot tell you, read before approving rather than
 *      after.
 *   4. WHAT THIS DOES NOT COVER. `unalarmable` is exposure no alarm can watch, and it was
 *      not even in the frontend type until today.
 *   5. CONFIRM, and only when `applyGate` allows it. Not a disabled button: when an apply
 *      is impossible the control does not render, because a greyed button invites a reader
 *      to find the permission rather than the reason.
 *   6. THE OUTCOME, with a PARTIAL arm. The endpoint applies per alarm and does not roll
 *      back, so some-written-some-failed is a real state and is rendered as itself.
 *
 * ## ZERO PARAGRAPH TAGS
 *
 * Every verdict and sentence comes from `eolAlarmDerive.ts`, where it is assertable over a
 * value. Enrolled at zero in `test_model_prose_density.test.ts` in the commit that creates
 * it. Gated by src/tests/test_eol_alarm_derive.test.ts.
 */

import { useCallback, useMemo, useState } from 'react';

import {
  governModelsApi,
  type AwsEolAlarmPlanResponse,
  type AwsEolAlarmSpec,
} from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import {
  ALARM_TONE_CLASS,
  CREATION_IS_NOT_COVERAGE,
  alarmSentence,
  alarmStage,
  applyGate,
  applyOutcome,
  confirmLabel,
  coverageGap,
  notifyGate,
  orphanedFinding,
  writeCount,
} from './eolAlarmDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm';
const CHIP = 'inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border';

export default function EolAlarmPlanPanel() {
  const [plan, setPlan] = useState<AwsEolAlarmPlanResponse | null>(null);
  const [inFlight, setInFlight] = useState<'none' | 'planning' | 'applying'>('none');
  const [error, setError] = useState<string | null>(null);
  const [topic, setTopic] = useState('');
  const [armed, setArmed] = useState(false);

  /** PLAN. `apply` is not passed, so the default false is what the endpoint sees. */
  const runPlan = useCallback(() => {
    setInFlight('planning');
    setError(null);
    setArmed(false);
    governModelsApi
      .planEolAlarms({ apply: false })
      .then(setPlan)
      .catch(e => setError(e instanceof Error ? e.message : 'The plan read did not answer'))
      .finally(() => setInFlight('none'));
  }, []);

  /**
   * APPLY. The only call in this module that passes `apply: true`.
   *
   * It is reachable only from the confirm control, which renders only when `applyGate`
   * allows it AND the operator has armed the step — so there is no path from arrival to a
   * write without a plan for these exact inputs in hand.
   */
  const runApply = useCallback(() => {
    setInFlight('applying');
    setError(null);
    governModelsApi
      .planEolAlarms({ apply: true, snsTopicArn: topic.trim() || undefined })
      .then(r => {
        setPlan(r);
        setArmed(false);
      })
      .catch(e => setError(e instanceof Error ? e.message : 'The apply did not answer'))
      .finally(() => setInFlight('none'));
  }, [topic]);

  const stage = alarmStage(plan, inFlight);
  const gate = applyGate(plan);
  const notify = notifyGate(topic);

  const derived = useMemo(() => {
    if (!plan) return null;
    return {
      gaps: coverageGap(plan),
      orphans: orphanedFinding(plan),
      outcome: applyOutcome(plan),
    };
  }, [plan]);

  return (
    <div className={`${CARD} mt-3`}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <Icon name="bell-alert" className="w-4 h-4 text-amber-500" />
            Alarm on deprecated models still being called
          </h4>
          <span
            className="text-xs text-slate-500 cursor-help"
            title="One CloudWatch alarm per deprecated-model call form this account still invokes. The threshold is structurally zero - any invocation of a model AWS has marked non-ACTIVE is the finding - so unlike the budget and ceiling planners this one needs no number from you."
          >
            Plan it, read what each alarm cannot tell you, then create them
          </span>
        </div>
        {stage === 'planning' ? (
          <PendingDataBadge api="govern/models/eol-alarms" />
        ) : plan ? (
          <LiveDataBadge live={plan.live} source={plan.source} detail={plan.note ?? plan.source} />
        ) : null}
      </div>

      <div className="mt-3 flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={runPlan}
          disabled={inFlight !== 'none'}
          className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors"
        >
          <Icon name="bell-alert" className="w-3.5 h-3.5" />
          {stage === 'planning' ? 'Reading the account' : plan ? 'Plan it again' : 'Plan the alarms'}
        </button>
        <span className="text-[11px] text-slate-500">
          {stage === 'outcome' ? 'Re-plan to see the account as it is now.' : 'Reads only. Nothing is written until you confirm.'}
        </span>
      </div>

      {error ? (
        <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          <span className="font-medium">The request did not complete.</span> {error}
        </div>
      ) : null}

      {plan && derived ? (
        <div className="mt-3 space-y-3">
          {/* NOT RENDERED ON THE OUTCOME, and this was found by driving the apply rather
              than by reading the code. `applyGate` reads the diff the backend computed
              BEFORE the write, so after a successful apply it still said "1 alarm(s) would
              be written to CloudWatch / This is a real write to the governed account" -
              directly above "1 alarm(s) written to CloudWatch". Future tense over a
              completed act, which reads as though the write had not happened. The outcome
              card is the only statement about the account once there is one. */}
          {stage !== 'outcome' ? (
            <div className={`rounded-lg border px-3 py-2 ${ALARM_TONE_CLASS[gate.tone]}`}>
              <div className="text-xs font-semibold">{gate.headline}</div>
              <div className="text-[11px] mt-1 leading-snug">{gate.detail}</div>
            </div>
          ) : null}

          {derived.gaps.map(g => (
            <div key={g.kind} className={`rounded-lg border px-3 py-2 ${ALARM_TONE_CLASS[g.tone]}`}>
              <div className="text-xs font-semibold">{g.headline}</div>
              <div className="text-[11px] mt-1 leading-snug">{g.detail}</div>
            </div>
          ))}

          {plan.specs.length > 0 ? (
            <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
              <div className="text-[10px] uppercase tracking-wide font-medium text-slate-500">
                {plan.specs.length === 1 ? 'The alarm' : `The ${plan.specs.length} alarms`}
              </div>
              <div className="mt-2 space-y-2">
                {plan.specs.map(s => (
                  <SpecRow key={s.name} spec={s} state={specState(plan, s)} />
                ))}
              </div>
            </div>
          ) : null}

          {derived.orphans ? (
            <details className="rounded-lg border border-slate-200 bg-white px-3 py-2">
              <summary className="text-xs font-medium text-slate-700 cursor-pointer">
                {derived.orphans.headline}
              </summary>
              <div className="text-[11px] text-slate-600 mt-1.5 leading-snug">{derived.orphans.detail}</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {plan.orphaned.map(n => (
                  <span key={n} className={`${CHIP} border-slate-200 bg-slate-50 text-slate-600 font-mono`}>
                    {n}
                  </span>
                ))}
              </div>
            </details>
          ) : null}

          {stage === 'outcome' ? (
            <div className={`rounded-lg border-2 px-3 py-2 ${ALARM_TONE_CLASS[derived.outcome.tone]}`}>
              <div className="text-xs font-semibold">{derived.outcome.headline}</div>
              <div className="text-[11px] mt-1 leading-snug">{derived.outcome.detail}</div>
              {derived.outcome.applied.length > 0 ? (
                <div className="mt-2">
                  <div className="text-[10px] uppercase tracking-wide font-medium opacity-80">Written</div>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {derived.outcome.applied.map(n => (
                      <span key={n} className={`${CHIP} border-emerald-200 bg-emerald-50 text-emerald-800 font-mono`}>
                        <Icon name="check-circle" className="w-3 h-3" />
                        {n}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {derived.outcome.errors.length > 0 ? (
                <div className="mt-2">
                  <div className="text-[10px] uppercase tracking-wide font-medium opacity-80">Failed</div>
                  <ul className="mt-1 space-y-0.5 text-[11px] font-mono">
                    {derived.outcome.errors.map(e => (
                      <li key={e}>{e}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div
                className="text-[11px] mt-2 leading-snug cursor-help"
                title={CREATION_IS_NOT_COVERAGE.detail}
              >
                <span className="font-medium">{CREATION_IS_NOT_COVERAGE.headline}.</span>{' '}
                {CREATION_IS_NOT_COVERAGE.detail}
              </div>
            </div>
          ) : null}

          {gate.allowed && stage !== 'outcome' ? (
            <div className="rounded-lg border-2 border-amber-300 bg-amber-50/70 p-3">
              <div className="text-xs font-semibold text-amber-900">
                {confirmLabel(plan)} in the governed account
              </div>
              <label className="flex flex-col gap-1 mt-2">
                <span className="text-[10px] uppercase tracking-wide font-medium text-slate-600">
                  Notify this SNS topic (optional)
                </span>
                <input
                  type="text"
                  value={topic}
                  onChange={e => setTopic(e.target.value)}
                  placeholder="arn:aws:sns:region:account:topic"
                  className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-800 font-mono w-full max-w-xl"
                />
              </label>
              <div className={`mt-2 rounded-lg border px-3 py-2 ${ALARM_TONE_CLASS[notify.tone]}`}>
                <div className="text-[11px] font-semibold">{notify.headline}</div>
                <div className="text-[11px] mt-0.5 leading-snug">{notify.detail}</div>
              </div>
              <div
                className="text-[11px] text-slate-600 mt-2 leading-snug cursor-help"
                title={CREATION_IS_NOT_COVERAGE.detail}
              >
                <span className="font-medium">{CREATION_IS_NOT_COVERAGE.headline}.</span>{' '}
                {CREATION_IS_NOT_COVERAGE.detail}
              </div>
              <label className="flex items-start gap-2 mt-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={armed}
                  onChange={e => setArmed(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-[11px] text-slate-700 leading-snug">
                  I have read what each alarm cannot tell me, and I want to write{' '}
                  {writeCount(plan)} alarm(s) to this account.
                </span>
              </label>
              <button
                type="button"
                onClick={runApply}
                disabled={!armed || inFlight !== 'none'}
                className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <Icon name="bell-alert" className="w-3.5 h-3.5" />
                {stage === 'applying' ? 'Writing' : confirmLabel(plan)}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Whether this spec is a create, an update, or already matches. */
function specState(plan: AwsEolAlarmPlanResponse, spec: AwsEolAlarmSpec): string {
  if (plan.applied.includes(spec.name)) return 'written';
  if (plan.to_create.includes(spec.name)) return 'new';
  if (plan.to_update.includes(spec.name)) return 'changed';
  if (plan.unchanged.includes(spec.name)) return 'already there';
  return 'not in the diff';
}

/**
 * One alarm: what it watches, as a sentence built from its own fields, and what it cannot
 * tell you, from the backend's own `limitation` string.
 *
 * The limitation is rendered, not tucked in a tooltip, because this row sits above a
 * confirm control. A caveat an operator has to hover to find is a caveat they will not read
 * before approving a write.
 */
function SpecRow({ spec, state }: { spec: AwsEolAlarmSpec; state: string }) {
  const sentence = alarmSentence(spec);
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <span className="font-mono text-[11px] text-slate-800 break-all">{spec.name}</span>
        <span className={`${CHIP} ${state === 'written' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-slate-200 bg-slate-50 text-slate-600'}`}>
          {state}
        </span>
      </div>
      <div className={`text-[11px] mt-1 leading-snug ${sentence.recognised ? 'text-slate-700' : 'text-amber-800 font-medium'}`}>
        {sentence.text}
      </div>
      <div className="text-[11px] text-slate-500 mt-1 leading-snug">
        <span className="font-medium text-slate-600">What it cannot tell you:</span> {spec.limitation}
      </div>
    </div>
  );
}

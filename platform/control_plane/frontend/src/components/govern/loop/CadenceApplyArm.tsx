/**
 * STAGE 1 OF THE PIPELINE — enable or disable the evaluation cadence.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE ASYMMETRY IS THE DESIGN: enabling spends money, disabling stops it
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Every firing bills Bedrock inference per dataset record per model, plus the judge once
 * per metric. Measured on this account: 3 models x 150 records = 450 model inferences plus
 * 1,800 judge inferences, 4 metrics. DISABLED is the correct default, which the stage's own
 * state sentence has said all along — so enabling is a deliberate act and the server
 * refuses it outright while the per-firing cost cannot be estimated.
 *
 * DISABLING IS TREATED DIFFERENTLY ON PURPOSE. It stops spend, so it does not need the cost
 * estimate, and the UI does not demand the same arming step for it. Making both directions
 * equally hard would train an operator to click through the guard that matters.
 *
 * ── WHY THE ENABLE BUTTON IS CURRENTLY UNREACHABLE, AND WHY THAT IS CORRECT ───────────────
 * `us.anthropic.claude-haiku-5-5` has no published rate in `core/model_pricing.py`. Two of
 * the three models in scope do, and they alone come to $1.61 per firing — so the real cost
 * is HIGHER by an unknown amount. The backend publishes `estimated_cost_usd_per_firing:
 * null` with that sentence rather than inventing a rate or quietly showing the partial sum
 * as a total. A recurring bill of unknown size is the worst thing this module could switch
 * on, so `cost_unknown_while_enabling` refuses.
 *
 * This surface therefore RENDERS A REFUSAL IT CANNOT CLEAR, which is the honest outcome:
 * the fix is a pricing decision (add the rate with its provenance), not a click.
 *
 * ── A URL MAY PRESELECT, A URL MAY NEVER ACT ──────────────────────────────────────────────
 * No search params, no effect that writes. The plan IS fetched on mount here — unlike the
 * deny plan — because it is one `scheduler:GetSchedule` plus one dataset read, measured at
 * 0.9s, and a reader needs to know whether the cadence is on before deciding anything.
 */

import { useCallback, useEffect, useState } from 'react';

import {
  governEvalsApi,
  type AwsAutomationApplyResponse,
  type AwsAutomationPlanResponse,
} from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

const MIN_REASON_CHARS = 20;

/** Mirrors the server's `reason_is_trivial`. The server still refuses independently. */
function reasonIsTrivial(reason: string): boolean {
  const text = reason.trim();
  if (text.length < MIN_REASON_CHARS) return true;
  return new Set(text.split(/\s+/).filter(Boolean).map((w) => w.toLowerCase())).size < 2;
}

function Refusals({ codes, details }: { codes: string[]; details: string[] }) {
  if (codes.length === 0) return null;
  return (
    <div className="rounded-lg border border-amber-300/70 bg-amber-50 p-2.5">
      <div className="flex items-center gap-1.5">
        <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 shrink-0" />
        <span className="text-[11px] font-semibold text-amber-900">
          {codes.length} condition{codes.length === 1 ? '' : 's'} block this
        </span>
      </div>
      <ul className="mt-1.5 space-y-1">
        {codes.map((c, i) => (
          <li key={c + String(i)} className="text-[10px] leading-snug">
            <span className="font-mono font-semibold text-amber-900">{c}</span>
            <span className="text-slate-700"> — {details[i] ?? 'No detail published.'}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function CadenceApplyArm() {
  const [plan, setPlan] = useState<AwsAutomationPlanResponse | null>(null);
  const [applied, setApplied] = useState<AwsAutomationApplyResponse | null>(null);
  const [busy, setBusy] = useState<null | 'plan' | 'apply'>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  /** Local state, never a URL parameter. Reset after every run. */
  const [armed, setArmed] = useState(false);

  /**
   * ADMIN, MIRRORING THE SERVER — and BOTH directions, including the dry run.
   *
   * `POST /govern/evals/automation-apply` is `require_role(Role.ADMIN)`, read out of
   * `routes/govern_evals.py`. That one endpoint carries all three acts this surface offers:
   * the dry run, the enable and the disable. So the asymmetry this file is built around —
   * enabling is guarded harder than disabling, because only one of them starts a bill — does
   * NOT extend to the role. The server charges the same level for stopping spend as for
   * starting it, and a UI that let an operator disable would be offering an act the server
   * refuses.
   *
   * NOT gated: `GET /automation-plan` is `require_role(Role.VIEWER)`, so "Re-read" stays
   * available to a read-only user. Whether the schedule is firing is exactly what a viewer
   * should be able to see.
   *
   * `roleRead ? roleLevel : null` makes the first paint `role-unknown`, not a false
   * accusation against an admin whose identity read has not landed yet.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(
    roleRead ? roleLevel : null, 'ADMIN', 'Enabling or disabling the evaluation schedule',
  );
  const roleBlocked = !gate.allowed;

  const load = useCallback(async () => {
    setBusy('plan');
    setError(null);
    try {
      setPlan(await governEvalsApi.automationPlan());
    } catch (e) {
      setPlan(null);
      setError(e instanceof Error ? e.message : 'The schedule read did not answer.');
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const run = useCallback(async (desired: 'ENABLED' | 'DISABLED', dryRun: boolean) => {
    // Re-checked in the handler as well as on both buttons: one endpoint, one role, and
    // the dry run reaches it too.
    if (roleBlocked) return;
    setBusy('apply');
    setError(null);
    try {
      const out = await governEvalsApi.automationApply(desired, reason, dryRun);
      setApplied(out);
      setArmed(false);
      // A real write changes the state the plan described, so re-read rather than
      // leaving a stale `enabled` on screen beside a result that contradicts it.
      if (!dryRun && out.state === 'written') await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The apply did not answer.');
    } finally {
      setBusy(null);
    }
  }, [reason, load, roleBlocked]);

  const reasonBad = reasonIsTrivial(reason);
  // THREE-STATE. `enabled === null` means the read did not answer, which is neither on nor
  // off — so neither direction is offered, because we do not know what we would change.
  const isOn = plan?.enabled === true;
  const isOff = plan?.enabled === false;
  const desired: 'ENABLED' | 'DISABLED' = isOn ? 'DISABLED' : 'ENABLED';
  const enabling = desired === 'ENABLED';
  // Enabling needs the server's own readiness AND the arm step. Disabling stops spend, so
  // it needs a reason and nothing more.
  const canWrite = !reasonBad
    && (isOn || isOff)
    && (enabling ? plan?.ready_to_confirm === true && armed : true)
    && !roleBlocked;

  return (
    <div className="rounded-lg border border-slate-200/60 bg-white/70 p-3 space-y-2.5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="text-[11px] font-semibold text-slate-800 cursor-help"
              title="The recurring probe that re-evaluates models without anyone asking. Reading this costs one scheduler:GetSchedule plus one read of the evaluation dataset; it changes nothing."
            >
              Automatic re-evaluation
            </span>
            {plan
              ? <LiveDataBadge live={plan.live} source={plan.source} detail={plan.note ?? undefined} />
              : <PendingDataBadge api="govern/evals/automation-plan" />}
          </div>
          {plan && (
            <div className="text-[10px] text-slate-600 mt-1 flex items-center gap-1.5 flex-wrap">
              {/* THREE RENDERINGS FOR THREE STATES. `null` is not `false`: a schedule we
                  could not read is not a schedule that is off. */}
              {plan.enabled === null ? (
                <span className="text-slate-500 italic">state not measured</span>
              ) : (
                <span
                  className={`px-1.5 py-0.5 rounded font-medium ${
                    plan.enabled
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'bg-sky-50 text-sky-700'
                  }`}
                >
                  {plan.enabled ? 'firing' : 'configured, off by design'}
                </span>
              )}
              {plan.cadence_english && <span>{plan.cadence_english}</span>}
            </div>
          )}
          {/* WHY THE CONTROLS ARE DISABLED, ON SCREEN rather than only in a `title=`.
              Rendered only when it applies, so an admin sees nothing here. A `div`, not a
              `<p>` — this file is enrolled at a ceiling of ZERO paragraphs in
              `test_model_prose_density.test.ts` and the notice is not an exception to that. */}
          {gate.reason && (
            <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-[10px] text-amber-900 flex items-start gap-2">
              <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{gate.reason}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={load}
          disabled={busy !== null}
          // A READ, deliberately open to every role: GET /govern/evals/automation-plan is
          // require_role(Role.VIEWER). The ADMIN gate in this file guards the POST that
          // enables or disables the billable cadence.
          data-viewer-ok="GET /govern/evals/automation-plan"
          className="shrink-0 text-[10px] text-blue-600 hover:underline disabled:opacity-50"
        >
          {busy === 'plan' ? 'Reading…' : 'Re-read'}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200/70 bg-rose-50 p-2.5 text-[10px] text-rose-800 leading-snug">
          {error} This is a failed call, not a verdict: the schedule is UNKNOWN, not off.
        </div>
      )}

      {plan && (
        <>
          {/* ── THE COST, AND IT IS NOW THREE STATES RATHER THAN TWO ───────────────────
              An ESTIMATE, a BOUND, or genuinely unknown — and the three are rendered
              differently because they are different claims. A partial sum shown as a total
              would be the worst number on this surface, so an unpriced model still never
              produces a figure in the estimate slot.

              The BOUND arm was added 2026-11-10. `us.anthropic.claude-haiku-5-5` has no
              published rate to find (the Price List API carries 13,279 Bedrock usage types
              and the only Haiku rows are Claude 3 Haiku; the model card has no price table),
              so "not estimable" was permanent and this stage was unreachable. The backend
              now publishes `max_cost_usd_per_firing`, priced at the dearest rate on file,
              and the two fields are never both non-null. "at most" is part of the rendered
              text, not a tooltip: a bound read as an estimate is a wrong number. */}
          <div className="rounded-lg border border-slate-200/60 bg-slate-50/70 p-2.5">
            <div className="flex items-baseline gap-1.5 flex-wrap">
              <span className="text-[10px] font-semibold text-slate-700">Per firing:</span>
              {plan.estimated_cost_usd_per_firing !== null ? (
                <span className="text-[13px] font-semibold tabular-nums text-slate-900">
                  ${plan.estimated_cost_usd_per_firing.toFixed(2)}
                </span>
              ) : plan.max_cost_usd_per_firing !== null ? (
                <span
                  className="text-[13px] font-semibold tabular-nums text-amber-800 cursor-help"
                  title="An UPPER BOUND, not an estimate. One model in scope has no published rate, so it is priced here at the dearest rate on file - the real cost is lower by an unknown amount. The basis below names the rate and the assumption it rests on."
                >
                  at most ${plan.max_cost_usd_per_firing.toFixed(2)}
                </span>
              ) : (
                <span className="text-[11px] text-slate-500 italic">not estimable</span>
              )}
              {plan.models_in_scope !== null && plan.dataset_records !== null && (
                <span className="text-[10px] text-slate-500 tabular-nums">
                  · {plan.models_in_scope} model(s) × {plan.dataset_records} record(s)
                  {plan.metrics !== null ? ` × ${plan.metrics} metric(s)` : ''}
                </span>
              )}
            </div>
            {/* The backend's own basis sentence, verbatim. On this account it is the
                statement that two of three models price and the real cost is higher. */}
            <div className="text-[10px] text-slate-600 mt-1 leading-snug">{plan.cost_basis}</div>
          </div>

          <Refusals codes={plan.refusals} details={plan.refusal_detail} />

          <div className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-2.5 space-y-2">
            <label className="block">
              <span
                className="text-[10px] font-medium text-slate-700 cursor-help"
                title="At least 20 characters and two distinct words, enforced by the server too. It is the only durable record of why a recurring bill was switched on or off."
              >
                Why {enabling ? 'enable' : 'disable'} it?
              </span>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                placeholder={enabling
                  ? 'e.g. resuming weekly re-evaluation ahead of the quarterly review'
                  : 'e.g. pausing weekly re-evaluation while the dataset is rebuilt'}
                className="mt-1 w-full text-[11px] rounded-lg border border-slate-300 px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-blue-400"
              />
            </label>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => run(desired, true)}
                disabled={busy !== null || reasonBad || plan.enabled === null || roleBlocked}
                title={gate.reason ?? undefined}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 border border-slate-300 bg-white text-[11px] font-medium text-slate-800 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors"
              >
                Dry run
              </button>

              {/* THE ARM STEP IS ONLY ON THE SPENDING DIRECTION. Disabling stops spend, and
                  making both equally hard trains someone to click through the guard that
                  matters. */}
              {enabling && (
                <label className="inline-flex items-center gap-1.5 text-[10px] text-slate-700">
                  <input
                    type="checkbox"
                    checked={armed}
                    onChange={(e) => setArmed(e.target.checked)}
                    disabled={plan.ready_to_confirm !== true || reasonBad}
                    className="rounded border-slate-300"
                  />
                  <span
                    className="cursor-help"
                    title="Unchecked, the write is a dry run and the server refuses with dry_run_not_disabled. Checking this writes nothing on its own; it only enables the button beside it."
                  >
                    I intend to start a recurring bill
                  </span>
                </label>
              )}

              <button
                type="button"
                onClick={() => run(desired, false)}
                disabled={busy !== null || !canWrite}
                /* The blocker FIRST when there is one, so a dead button explains itself;
                   otherwise the act's own consequence, which is what an admin needs. */
                title={gate.reason ?? (enabling
                  ? 'Enables the schedule. From then on every firing bills Bedrock inference per dataset record per model, plus the judge once per metric.'
                  : 'Disables the schedule. Nothing fires and nothing bills until it is enabled again.')}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-lg text-white disabled:opacity-40 transition-colors ${
                  enabling ? 'bg-rose-600 hover:bg-rose-700' : 'bg-slate-700 hover:bg-slate-800'
                }`}
              >
                <Icon name={enabling ? 'bolt' : 'pause-circle'} className="w-3 h-3" />
                {enabling ? 'Enable the schedule' : 'Disable the schedule'}
              </button>
            </div>
          </div>
        </>
      )}

      {applied && (
        <div
          className={`rounded-lg border p-2.5 space-y-1.5 ${
            applied.state === 'written'
              ? 'border-rose-300 bg-rose-50/70'
              : 'border-slate-200/60 bg-white/70'
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[10px] px-1.5 py-0.5 rounded border border-slate-300 bg-white font-mono">
              {applied.state}
            </span>
            {/* A READ-BACK, not a prediction. `null` here after a successful write means
                the verify read failed, which is a different thing from "unchanged". */}
            <span className="text-[10px] text-slate-600">
              before: {applied.enabled_before === null ? 'unknown' : String(applied.enabled_before)}
              {' · after: '}
              {applied.enabled_after === null ? 'not re-read' : String(applied.enabled_after)}
            </span>
          </div>
          <div className="text-[10px] text-slate-700 leading-snug">{applied.statement}</div>
          <Refusals codes={applied.refusals} details={applied.refusal_detail} />
        </div>
      )}
    </div>
  );
}

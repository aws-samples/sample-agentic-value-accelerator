/**
 * THE APPLY ARM — estimate, then confirm, then write. The only surface in Govern that can
 * attach an IAM policy to a governed account's roles.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS IS SHAPED THE WAY IT IS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Stage 7 of the model pipeline was plan-only in the UI: the backend could estimate and
 * apply (`ebae48c3`, `5ccaa39e`) and nothing could call it, so the pipeline's last stage
 * was unreachable from a browser. This closes that.
 *
 * ── A URL MAY PRESELECT, A URL MAY NEVER ACT ──────────────────────────────────────────────
 * There is no query parameter on this component and no effect that writes. Both network
 * calls fire from an explicit click, and the second one additionally requires a typed
 * reason and a deliberate toggle off dry-run. That invariant is gated repo-wide and this is
 * the surface it exists for.
 *
 * ── NOTHING IS FETCHED ON MOUNT, AND THE REASON IS COST ───────────────────────────────────
 * The plan already measures 3.65s with NO server cache, re-running a 720h Logs Insights
 * query per call; the estimate adds one `iam:SimulatePrincipalPolicy` plus several policy
 * reads PER affected role. A panel that fetched on arrival would bill a query every time a
 * reader opened the Enforce section. Same rule the plan panel already follows.
 *
 * ── THE REFUSALS ARE THE PRODUCT, NOT AN ERROR STATE ──────────────────────────────────────
 * The server returns every refusal at once rather than the first, so a reviewer can see
 * whether the act is reachable AT ALL instead of discovering one blocker per round trip.
 * They render as a list, always, including when the only one is dry-run — because a caller
 * who left dry-run on needs to see that nothing was written rather than read an
 * all-`would_write` result as a completed apply.
 *
 * ── WHAT THIS DELIBERATELY DOES NOT DO ────────────────────────────────────────────────────
 * It does not offer a rollback button. Design 6.3 is explicit that rollback is a HUMAN
 * sequence: an automatic un-write issued in response to a failed write means more writes
 * into an identity layer whose state is already uncertain. Each failed outcome renders the
 * `iam:DeleteRolePolicy` instruction instead, which is what an operator actually needs.
 */

import { useCallback, useState } from 'react';

import {
  governEnforcementApi,
  type AwsApplyEstimateResponse,
  type AwsApplyResponse,
  type ModelDenyRule,
} from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** The server's own floor, restated so the control can disable before a round trip. */
const MIN_REASON_CHARS = 20;

/**
 * Does this reason clear the server's bar? Mirrors `reason_is_trivial` deliberately.
 *
 * A CLIENT MIRROR OF A SERVER RULE IS NORMALLY A SECOND OPINION WAITING TO DRIFT, and the
 * repo bans those. It is right here for one reason: the server still refuses
 * independently, so this cannot authorise anything the server would not. It only decides
 * whether the button is enabled, and a button that fires a request guaranteed to be
 * refused is worse UX than one that explains itself first.
 */
function reasonIsTrivial(reason: string): boolean {
  const text = reason.trim();
  if (text.length < MIN_REASON_CHARS) return true;
  const words = text.split(/\s+/).filter(Boolean);
  return new Set(words.map((w) => w.toLowerCase())).size < 2;
}

/** `allowed` | `denied` | `undetermined` -> chip classes. Three states, three looks. */
const ARMABLE_CLASS: Record<string, string> = {
  allowed: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  denied: 'bg-rose-50 text-rose-700 border-rose-200',
  undetermined: 'bg-slate-100 text-slate-600 border-slate-300 border-dashed',
};

/** `cannot` | `can_create` | `unknown`. Both non-`cannot` arms REFUSE the apply. */
const EVAL_CLASS: Record<string, string> = {
  cannot: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  can_create: 'bg-rose-50 text-rose-700 border-rose-200',
  unknown: 'bg-slate-100 text-slate-600 border-slate-300 border-dashed',
};

const EVAL_LABEL: Record<string, string> = {
  cannot: 'cannot run evaluations',
  can_create: 'CAN run evaluations',
  unknown: 'eval capability UNKNOWN',
};

function RefusalList({ codes, details }: { codes: string[]; details: string[] }) {
  if (codes.length === 0) return null;
  return (
    <div className="rounded-lg border border-amber-300/70 bg-amber-50 p-3">
      <div className="flex items-center gap-1.5">
        <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 shrink-0" />
        <span className="text-[11px] font-semibold text-amber-900">
          {codes.length} condition{codes.length === 1 ? '' : 's'} block this write
        </span>
      </div>
      {/* EVERY ONE, not the first. The server returns them all so a reviewer can see
          whether the act is reachable at all rather than discovering one per round trip. */}
      <ul className="mt-2 space-y-1.5">
        {codes.map((code, i) => (
          <li key={code + String(i)} className="text-[10px] leading-snug">
            <span className="font-mono font-semibold text-amber-900">{code}</span>
            <span className="text-slate-700"> — {details[i] ?? 'No detail published.'}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TargetRow({ target }: { target: AwsApplyEstimateResponse['targets'][number] }) {
  const stopped = target.invocations_stopped;
  return (
    <li className="rounded-lg border border-slate-200/60 bg-white/70 p-2.5">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <span className="text-[11px] font-semibold text-slate-800 font-mono truncate">
          {target.role}
        </span>
        <span className="flex items-center gap-1.5 shrink-0">
          <span
            className={`text-[9px] px-1.5 py-0.5 rounded border ${
              ARMABLE_CLASS[target.armable] ?? ARMABLE_CLASS.undetermined
            }`}
          >
            {target.armable}
          </span>
          <span
            className={`text-[9px] px-1.5 py-0.5 rounded border cursor-help ${
              EVAL_CLASS[target.eval_capability] ?? EVAL_CLASS.unknown
            }`}
            title={target.eval_capability_detail}
          >
            {EVAL_LABEL[target.eval_capability] ?? target.eval_capability}
          </span>
        </span>
      </div>
      <div className="mt-1 flex items-baseline gap-1.5 flex-wrap">
        {/* NULL IS NOT ZERO, and 0 is the SAFEST target rather than an unknown one. Three
            renderings for three facts: a measured count, a measured idle role, and a read
            that did not answer. */}
        {stopped === null ? (
          <span
            className="text-[10px] text-slate-400 italic cursor-help underline decoration-dotted"
            title="The invocation count for this role is NOT MEASURED — the log read did not answer for it. This is not zero: applying here could stop traffic nobody has counted."
          >
            invocations not measured
          </span>
        ) : (
          <>
            <span className="text-[13px] font-semibold tabular-nums text-slate-900">
              {stopped}
            </span>
            <span
              className="text-[10px] text-slate-600 cursor-help underline decoration-dotted"
              title={
                stopped === 0
                  ? 'MEASURED ZERO: the log read answered and found no invocations of the denied models by this role over the window. This is the safest role to apply to, and it is a different fact from an unanswered read.'
                  : 'Invocations of the DENIED models by this role over the plan window. Models this plan does not deny are excluded, so this is what the Deny would actually stop.'
              }
            >
              invocation{stopped === 1 ? '' : 's'} would stop
            </span>
            {/* `invocations_stopped_is_floor`, NOT `invocations_floor`. The old name was a
                PHANTOM — see the field's docblock in `api/client.ts`. It was declared
                optional, so `undefined === true` was always false and this chip could
                never render; every target's blast radius printed as exact. */}
            {target.invocations_stopped_is_floor === true && (
              <span
                className="text-[9px] px-1 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 cursor-help"
                title="A FLOOR, not a total: the log read was truncated, or a model id could not be canonicalised. The real figure is at least this."
              >
                floor
              </span>
            )}
          </>
        )}
        {target.models.length > 0 && (
          <span className="text-[10px] text-slate-400">
            · {target.models.length} model{target.models.length === 1 ? '' : 's'}
          </span>
        )}
      </div>
    </li>
  );
}

/**
 * ════════════════════════════════════════════════════════════════════════════════════════
 * WHY `roles_written` / `roles_failed` ARE **NOT** GATED ON `applied.live`, DELIBERATELY.
 * ════════════════════════════════════════════════════════════════════════════════════════
 *
 * Every other number in Govern is withheld when its response says `live: false`, because a
 * degrade carries well-typed zeros and a zero asserts a measurement nobody took. These two
 * are the documented exception, and the reason is read out of the service rather than
 * assumed:
 *
 *   `govern_model_enforcement_service.py:1464`  refusal arm   `live=estimate.live`
 *   `govern_model_enforcement_service.py:1480`  no-document   `live=estimate.live`
 *   `govern_model_enforcement_service.py:1550`  REAL WRITE    `live=estimate.live`
 *
 * So `applied.live` is a statement about the ESTIMATE'S READS — the `iam:SimulatePrincipalPolicy`
 * calls and the per-role policy reads that chose the targets. It says nothing whatever about
 * the write. `roles_written` and `roles_failed` are counted in the `iam:PutRolePolicy` loop
 * itself (`:1485` `written = failed = 0`, incremented per call at `:1507` and `:1520`), so
 * they are FIRST-HAND outcomes of the act. They are never degrade defaults: this component
 * sets `applied` only from a resolved response, and a thrown call sets `error` instead.
 *
 * WITHHOLDING THEM WOULD BE THE WORSE FAILURE. Hiding "9 written" because the estimate's
 * reads were partial would conceal nine real IAM Deny policies now attached to a governed
 * account's roles. Under-reporting a written role is as bad as over-reporting one, and the
 * whole point of this surface is that an identity-layer write is visible afterwards.
 *
 * WHAT WAS ACTUALLY MISSING, AND IS NOW HERE. The block had NO provenance of any kind — no
 * badge, no `source`, no mention of `live` — so a reader could not tell which reads the
 * flag covered, and the counts were not reconciled against the outcome list the server
 * sends beside them. The backend's own `ApplyOutcome.state` docstring says why that
 * matters: "a role that silently vanished between plan and result is how a partial apply
 * reads as a complete one."
 */
export function applyOutcomeCensus(
  applied: Pick<AwsApplyResponse, 'outcomes' | 'roles_written' | 'roles_failed'>,
): {
  written: number;
  failed: number;
  skipped: number;
  /** `would_write` and `refused` — reported on, not acted on. */
  untouched: number;
  total: number;
  /**
   * Whether the two HEADLINE counts agree with the per-role outcomes sent beside them.
   *
   * A REAL IDENTITY, not a tautology: the service increments `written`/`failed` inside the
   * `iam:PutRolePolicy` loop and appends `ApplyOutcome` rows from three separate places
   * (the skipped pre-pass, the failure arm, the success arm). Nothing in the response makes
   * them agree by construction, so a divergence is reportable — and it is the one shape in
   * which "9 written" over ten outcomes could be hiding a tenth role nobody accounted for.
   */
  reconciles: boolean;
} {
  const states = applied.outcomes.map((o) => o.state);
  const written = states.filter((s) => s === 'written').length;
  const failed = states.filter((s) => s === 'failed').length;
  const skipped = states.filter((s) => s === 'skipped').length;
  return {
    written,
    failed,
    skipped,
    untouched: states.length - written - failed - skipped,
    total: states.length,
    reconciles: written === applied.roles_written && failed === applied.roles_failed,
  };
}

function OutcomeRow({ outcome }: { outcome: AwsApplyResponse['outcomes'][number] }) {
  const tone = outcome.state === 'written'
    ? 'border-rose-300 bg-rose-50'
    : outcome.state === 'failed'
      ? 'border-amber-300 bg-amber-50'
      : 'border-slate-200/60 bg-white/70';
  return (
    <li className={`rounded-lg border p-2.5 ${tone}`}>
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <span className="text-[11px] font-semibold text-slate-800 font-mono truncate">
          {outcome.role}
        </span>
        <span className="flex items-center gap-1.5 shrink-0">
          {/* THE STATE, NOT THE BOOLEAN. `written: false` covers a dry run, a refusal and a
              failure, which are three different things an operator must act on differently. */}
          <span className="text-[9px] px-1.5 py-0.5 rounded border border-slate-300 bg-white font-mono">
            {outcome.state}
          </span>
          {outcome.error_code && (
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-mono">
              {outcome.error_code}
            </span>
          )}
        </span>
      </div>
      <div className="text-[10px] text-slate-700 mt-1 leading-snug">{outcome.detail}</div>
    </li>
  );
}

export default function ModelDenyApplyArm({ rule }: { rule: ModelDenyRule }) {
  const [estimate, setEstimate] = useState<AwsApplyEstimateResponse | null>(null);
  const [applied, setApplied] = useState<AwsApplyResponse | null>(null);
  const [busy, setBusy] = useState<null | 'estimate' | 'apply'>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  /**
   * DRY-RUN IS THE DEFAULT AND IT IS LOCAL STATE, never a URL parameter.
   *
   * A query string that could flip this would make the write reachable by editing an
   * address bar, which is the exact thing the design's objection to an `apply` parameter
   * was about. Resetting it to true after every run is deliberate too: a second click
   * should not inherit the first one's intent.
   */
  const [armed, setArmed] = useState(false);

  /**
   * ADMIN, MIRRORING THE SERVER. `POST /govern/enforcement/model-deny-apply` is
   * `require_role(Role.ADMIN)` — read out of the route table, not assumed; the two
   * neighbouring acts I would have guessed at (`evals/automation-apply` and
   * `models/gate-thresholds`) are also ADMIN rather than OPERATOR.
   *
   * THE ESTIMATE BUTTON IS NOT GATED, AND THIS COMMENT USED TO CLAIM THE OPPOSITE ON A
   * FALSE PREMISE. It read: "Gates the ESTIMATE button too … The route refuses a lower role
   * on BOTH arms." That is wrong. `GET /govern/enforcement/model-deny-estimate` is
   * `require_role(Role.VIEWER)` (`govern_model_enforcement.py:205`, whose own docstring says
   * "VIEWER, like the plan … It creates nothing"); only the POST is ADMIN. So the gate
   * refused an operator a read the server grants, which is the MIRROR defect this module
   * treats as equally serious — and it was justified by a sentence about the route that was
   * simply untrue.
   *
   * Found 2026-11-12 by observing the rendered output per role rather than by reading the
   * source, and the two architecturally identical sibling arms had it right all along:
   * `evals/GateThresholdArm.tsx` and `loop/CadenceApplyArm.tsx` both leave their read
   * button on `disabled={busy !== null}` and name the VIEWER route in `data-viewer-ok`.
   *
   * Note the estimate is still EXPENSIVE — it fires `iam:SimulatePrincipalPolicy` plus
   * several policy reads per role — but cost is not authorisation, and the route is the
   * authority on who may call it.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Attaching the IAM Deny');
  // Until the identity read settles, block without ACCUSING: `role-unknown` is a real
  // state and an admin must not be shown "you lack a role" during the first paint.
  const roleBlocked = !gate.allowed;

  const runEstimate = useCallback(async () => {
    setBusy('estimate');
    setError(null);
    setApplied(null);
    try {
      setEstimate(await governEnforcementApi.modelDenyEstimate(rule));
    } catch (e) {
      setEstimate(null);
      setError(e instanceof Error ? e.message : 'The estimate did not answer.');
    } finally {
      setBusy(null);
    }
  }, [rule]);

  const runApply = useCallback(async (dryRun: boolean) => {
    if (!estimate) return;
    setBusy('apply');
    setError(null);
    try {
      const out = await governEnforcementApi.modelDenyApply(
        rule, estimate.idempotency_key, reason, dryRun,
      );
      setApplied(out);
      // RE-DISARMED AFTER EVERY RUN, dry or real. The next click must be its own decision.
      setArmed(false);
      // A real write changes the estate the estimate described, so the estimate it was
      // taken against is now stale. Clearing it forces a fresh one before another write
      // rather than letting a second apply key off a plan that no longer holds.
      if (!dryRun && out.roles_written > 0) setEstimate(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The apply did not answer.');
    } finally {
      setBusy(null);
    }
  }, [estimate, reason, rule]);

  const reasonBad = reasonIsTrivial(reason);
  // `roleBlocked` is a conjunct here as well as on the buttons: the dry run and the real
  // write are both `require_role(Role.ADMIN)` server-side, so neither may be offered.
  const canWrite = estimate?.ready_to_confirm === true && !reasonBad && armed && !roleBlocked;

  return (
    <div className={`${CARD} p-4 space-y-3`}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h4
              className="text-sm font-semibold text-slate-900 cursor-help"
              title="Estimate asks whether the plan could be written, per role: an iam:SimulatePrincipalPolicy for iam:PutRolePolicy, plus a read of each role's policies to prove it cannot create an evaluation job. Both reads. Nothing is attached by opening this."
            >
              Can this plan be applied?
            </h4>
            {estimate
              ? <LiveDataBadge live={estimate.live} source={estimate.source} detail={estimate.note ?? undefined} />
              : <PendingDataBadge api="govern/enforcement/model-deny-estimate" />}
          </div>
          {/* NOT FETCHED ON MOUNT, and the cost is the reason rather than the latency. */}
          <div className="text-[11px] text-slate-500 mt-0.5">
            One IAM simulation and several policy reads per affected role, so it runs on a
            click rather than on arrival.
          </div>
          {/* ── WHY THE CONTROLS ARE DISABLED, ON SCREEN RATHER THAN IN A TOOLTIP ────────
              A `title=` is the reason a user finds AFTER wondering why a button is dead.
              This is the sentence that stops them wondering, and it is rendered only when
              it applies — an admin sees nothing here. `role-unknown` and
              `role-insufficient` read differently on purpose: one says "we could not tell",
              the other says "you may not". Collapsing them would tell an admin whose
              identity read failed that they lack a role they hold. */}
          {gate.reason && (
            <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
              <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{gate.reason}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={runEstimate}
          // NO role conjunct: `GET /govern/enforcement/model-deny-estimate` is
          // require_role(Role.VIEWER). Gating it refused an operator a read the server
          // grants — over-gating is the mirror defect and this module treats it as equally
          // serious. See the docblock above for how the false justification got here.
          disabled={busy !== null}
          data-viewer-ok="GET /govern/enforcement/model-deny-estimate"
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 bg-white text-xs font-medium text-slate-800 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors"
        >
          {busy === 'estimate' ? 'Estimating…' : estimate ? 'Re-estimate' : 'Estimate the write'}
          <Icon name="arrow-right" className="w-3 h-3" />
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200/70 bg-rose-50 p-3 text-[11px] text-rose-800 leading-snug">
          {error} This is a failed call, not a refusal: nothing is known about whether the
          write would have been allowed.
        </div>
      )}

      {estimate && (
        <>
          <div className="flex items-center gap-2 flex-wrap text-[11px]">
            <span
              className={`px-2 py-0.5 rounded border font-medium ${
                estimate.ready_to_confirm
                  ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : 'border-slate-300 bg-slate-50 text-slate-600'
              }`}
            >
              {estimate.ready_to_confirm ? 'Ready to confirm' : 'Not ready'}
            </span>
            <span className="text-slate-600 tabular-nums">
              {estimate.targets.length} target role{estimate.targets.length === 1 ? '' : 's'}
            </span>
            {/* THE TOTAL IS WITHHELD when any target is unknown, because a sum over a
                partial read is a fabricated number on a blast-radius estimate. */}
            {estimate.invocations_stopped_total === null ? (
              <span
                className="text-slate-500 italic cursor-help underline decoration-dotted"
                title="The total is WITHHELD because at least one target's invocation count was not measured. A sum over a partial read would be a fabricated number, and this is the figure an operator would judge the blast radius by."
              >
                total withheld
              </span>
            ) : (
              <span
                className="text-slate-700 tabular-nums cursor-help underline decoration-dotted"
                // "EVERY TARGET ANSWERED" IS TRUE AND WAS NOT THE WHOLE TRUTH. The total
                // is withheld when a target did not answer, so reaching this arm does mean
                // every target answered — and a target can answer with a FLOOR. The flag
                // for that was a phantom (see below), so this tooltip asserted exactness
                // beside a number that could be an under-count of unknown size.
                title={
                  estimate.invocations_stopped_total_is_floor === true
                    ? 'Invocations of the denied models, summed across every target role, over the plan window. Every target answered, but at least one answered with a FLOOR — a truncated log read, or a model id that could not be canonicalised — so the real figure is HIGHER than this. Size the blast radius as "at least".'
                    : 'Invocations of the denied models, summed across every target role, over the plan window. Every target answered, and none of them answered with a floor.'
                }
              >
                {/* `invocations_stopped_total_is_floor`, NOT `..._total_floor`. The old
                    name is not a field the backend has ever sent, and because the
                    interface marked it optional `tsc` accepted it and `undefined === true`
                    silently chose the exact-looking branch. */}
                {estimate.invocations_stopped_total_is_floor === true ? 'at least ' : ''}
                {estimate.invocations_stopped_total} invocation(s) would stop
                {estimate.invocations_stopped_total_is_floor === true ? ' (floor)' : ''}
              </span>
            )}
          </div>

          <RefusalList codes={estimate.refusals} details={estimate.refusal_detail} />

          {estimate.targets.length > 0 && (
            <ul className="space-y-1.5">
              {estimate.targets.map((t) => <TargetRow key={t.role} target={t} />)}
            </ul>
          )}

          {/* ══════════════ THE CONFIRM. Reason, then dry run, then arm. ══════════════ */}
          <div className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-3 space-y-2">
            <label className="block">
              <span
                className="text-[11px] font-medium text-slate-700 cursor-help"
                title="At least 20 characters and two distinct words, enforced by the server as well. It is the only durable record of why an identity-layer write was taken."
              >
                Why is this write being taken?
              </span>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                placeholder="e.g. denying three unapproved models that are serving production traffic"
                className="mt-1 w-full text-[11px] rounded-lg border border-slate-300 px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-blue-400"
              />
              {reasonBad && reason.length > 0 && (
                <span className="text-[10px] text-amber-700">
                  At least {MIN_REASON_CHARS} characters and two distinct words.
                </span>
              )}
            </label>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => runApply(true)}
                disabled={busy !== null || reasonBad || roleBlocked}
                title={gate.reason ?? undefined}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 bg-white text-xs font-medium text-slate-800 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors"
              >
                {busy === 'apply' && !armed ? 'Running…' : 'Dry run'}
                <Icon name="arrow-right" className="w-3 h-3" />
              </button>

              {/* ARMING IS A SEPARATE, DELIBERATE ACT from clicking the button, and it
                  resets after every run. A single control that both armed and fired would
                  make a real IAM write one mis-click from a dry run. */}
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-700">
                <input
                  type="checkbox"
                  checked={armed}
                  onChange={(e) => setArmed(e.target.checked)}
                  disabled={estimate.ready_to_confirm !== true || reasonBad}
                  className="rounded border-slate-300"
                />
                <span
                  className="cursor-help"
                  title="Unchecked, the write is a dry run: the server refuses with dry_run_not_disabled and nothing is attached. Checking this does not write either — it only enables the button below."
                >
                  I intend to attach a real IAM Deny
                </span>
              </label>

              <button
                type="button"
                onClick={() => runApply(false)}
                disabled={busy !== null || !canWrite}
                title={
                  canWrite
                    ? 'Writes an inline IAM Deny policy onto every target role above. Rollback is iam:DeleteRolePolicy and it is a human sequence.'
                    : 'Blocked. Every condition above must be clear, a reason given, and the intent checkbox ticked.'
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-rose-600 text-white text-xs font-medium rounded-lg hover:bg-rose-700 disabled:opacity-40 disabled:hover:bg-rose-600 transition-colors"
              >
                <Icon name="shield-exclamation" className="w-3.5 h-3.5" />
                Attach the Deny
              </button>
            </div>
          </div>
        </>
      )}

      {applied && (
        <div
          className={`rounded-lg border p-3 space-y-2 ${
            applied.enforced ? 'border-rose-300 bg-rose-50/70' : 'border-slate-200/60 bg-white/70'
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] font-semibold text-slate-900">
              {applied.dry_run ? 'Dry run' : applied.enforced ? 'ENFORCED' : 'Nothing written'}
            </span>
            {/* THE COUNTS STAY, AND THEIR PROVENANCE IS NOW STATED. See
                `applyOutcomeCensus` above for why these two are the one exception to the
                withhold-on-`live:false` rule: they are counted in the `iam:PutRolePolicy`
                loop, while `applied.live` is inherited verbatim from the ESTIMATE. */}
            <span className="text-[10px] text-slate-600 tabular-nums">
              {applied.roles_written} written · {applied.roles_failed} failed
            </span>
            {(() => {
              const census = applyOutcomeCensus(applied);
              return (
                <>
                  {/* THE DENOMINATOR. `written + failed` is NOT the role count: a skipped
                      target is reported as an outcome and counted in neither, so
                      "9 written · 0 failed" over ten outcomes left one role unexplained in
                      the headline. */}
                  <span
                    className="text-[10px] text-slate-500 tabular-nums cursor-help underline decoration-dotted"
                    title={`${census.total} role(s) reported on: ${census.written} written, ${census.failed} failed, ${census.skipped} skipped (deliberately not touched — denying them would be self-sealing), ${census.untouched} not attempted (dry run or refused). Skipped roles are counted in neither headline figure.`}
                  >
                    of {census.total} role(s) reported
                    {census.skipped > 0 ? ` · ${census.skipped} skipped` : ''}
                  </span>
                  {!census.reconciles && (
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 font-medium cursor-help"
                      title={`The headline counts do not match the per-role outcomes in the same response: the outcome list holds ${census.written} written and ${census.failed} failed, while the response reports ${applied.roles_written} written and ${applied.roles_failed} failed. Treat the attachment state of these roles as UNKNOWN and check it with aws iam get-role-policy. A role that vanishes between plan and result is how a partial apply reads as a complete one.`}
                    >
                      counts do not reconcile — verify in IAM
                    </span>
                  )}
                </>
              );
            })()}
            {/* `source` IS THE HONEST HALF OF THIS RESPONSE'S PROVENANCE, and it was not
                rendered at all. On the real-write arm it is literally `iam:PutRolePolicy`
                (`service:1551`); on the refusal arms it is the estimate's source. `live` is
                NOT shown as a Live badge here on purpose — a green pill over a write result
                would read as corroboration of the write, which is not what the flag
                covers. It is named for what it is instead. */}
            <span
              className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 font-mono cursor-help"
              title={`source: ${applied.source}. The counts above are first-hand results of this call. The response's own live flag (${String(applied.live)}) is inherited from the ESTIMATE's reads — the IAM simulations and policy reads that chose the target roles — and is not a statement about the write.${applied.note ? ` Estimate note: ${applied.note}` : ''}`}
            >
              {applied.source}
            </span>
            {applied.live === false && (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 cursor-help"
                title={applied.note
                  ?? 'The estimate that selected these target roles did not come back live, so the SET of roles acted on was chosen from a partial read. The per-role outcomes below are still first-hand.'}
              >
                target selection was not fully measured
              </span>
            )}
          </div>
          {/* The server's own statement, verbatim. On a successful write it carries the
              rollback instruction, which is the thing an operator needs next. */}
          <div className="text-[10px] text-slate-700 leading-snug">{applied.statement}</div>
          <RefusalList codes={applied.refusals} details={applied.refusal_detail} />
          {applied.outcomes.length > 0 && (
            <ul className="space-y-1.5">
              {applied.outcomes.map((o, i) => (
                <OutcomeRow key={o.role + String(i)} outcome={o} />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

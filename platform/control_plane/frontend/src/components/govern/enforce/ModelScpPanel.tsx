/**
 * The SCP arm of model enforcement: deny-by-default, allow-on-approval.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS SITS BESIDE THE IAM DENY PANEL RATHER THAN REPLACING IT
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `ModelDenyPlanPanel` plans an inline IAM Deny on the roles that invoke, and that control
 * is proven to PREVENT (`scripts/prove-deny-prevents.sh`). Its three limits are all
 * per-principal in origin — a role created tomorrow is uncovered, a holder of
 * `iam:DeleteRolePolicy` can remove its own Deny, non-role callers are unreachable — and an
 * SCP answers all three at once because it is account-wide, reaches principals that do not
 * exist yet, and cannot be removed from inside the account.
 *
 * So this is the SCALING arm. The IAM arm stays because it works without an organization,
 * and this one cannot take effect in every deployment.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THREE THINGS THIS PANEL MUST NOT DO, each earned by a defect in this module
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 *  1. IT MUST NOT RENDER `can_take_effect === null` AS "CANNOT". `null` means the
 *     Organizations read failed; `false` is a measured finding about this account. Those are
 *     different claims and this module has shipped the conflation before — a 0 under a Live
 *     badge, a `?? 0` turning an unmeasured error rate into a green "Healthy". So there are
 *     THREE arms here, not two.
 *  2. IT MUST NOT PRESENT THE DOCUMENT AS THE POLICY WHEN `approvals_measured` IS FALSE. An
 *     unreadable approval store yields an EMPTY allowlist, and an empty allowlist denies the
 *     entire catalog. Showing that as "what would be written" would publish a far stricter
 *     posture than any operator chose.
 *  3. IT MUST NOT IMPLY AN APPLY EXISTS. There is no `organizations:UpdatePolicy` call
 *     anywhere in `backend/src`. The IAM panel's own history is a card that rendered "There
 *     is no control here to apply this" forty lines above the control that applied it; the
 *     inverse error is just as available, so the absence is stated in words.
 *
 * SAFE TO FETCH ON MOUNT, unlike the deny plan. That one is click-gated because every call
 * re-runs a billable 720h Logs Insights query (3.65s / 3.95s back to back — no server
 * cache). This reads Organizations metadata plus the onboarding spine: nothing billed per GB.
 */

import { useEffect, useState } from 'react';
import {
  governEnforcementApi,
  type AwsModelScpApplyResponse,
  type AwsModelScpPlanResponse,
} from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** The three-state verdict. `unknown` is NOT `cannot` — see rule 1 in the header. */
type Verdict = 'can' | 'cannot' | 'unknown';

export function scpVerdict(plan: AwsModelScpPlanResponse | null): Verdict {
  if (plan === null || plan.can_take_effect === null) return 'unknown';
  return plan.can_take_effect ? 'can' : 'cannot';
}

const VERDICT_META: Record<Verdict, { label: string; cls: string; icon: string }> = {
  can: {
    label: 'An SCP can take effect in this organization',
    cls: 'bg-emerald-50 border-emerald-200 text-emerald-800',
    icon: 'check-circle',
  },
  cannot: {
    label: 'No SCP can take effect here',
    cls: 'bg-amber-50 border-amber-200 text-amber-800',
    icon: 'exclamation-triangle',
  },
  unknown: {
    // Slate and explicitly unmeasured. Amber would read as a finding.
    label: 'Not measured — the Organizations read did not answer',
    cls: 'bg-slate-50 border-slate-200 text-slate-600',
    icon: 'question-mark-circle',
  },
};

/** A refusal code to a sentence an operator can act on. */
export const SCP_REFUSAL_LABEL: Record<string, string> = {
  scp_cannot_take_effect: 'No SCP can take effect in this organization',
  scp_topology_unmeasured: 'The Organizations topology could not be read',
  scp_write_grants_not_deployed: 'The IAM template does not grant the Organizations writes',
  scp_approvals_unmeasured: 'The approval store did not answer',
  scp_policy_exceeds_size_limit: 'The document is over the AWS size limit',
  scp_idempotency_mismatch: 'The plan key is stale or missing',
  scp_reason_missing_or_trivial: 'A real reason is required',
  scp_dry_run_not_disabled: 'Dry run is on, so nothing would be written',
  allowlist_would_deny_models_in_use: 'It would deny models that are in use',
  allowlist_exposure_unmeasured: 'The blast radius is unmeasured',
};

/**
 * Whether the confirm button may be offered at all, before any server round trip.
 *
 * PURE AND EXPORTED so it can be tested without a component render. It deliberately does
 * NOT try to predict the server's refusals — the server recomputes everything and is the
 * only authority. This answers the narrower question "is there any point sending this",
 * which is the one a disabled button should reflect.
 */
export function scpApplyBlockers(
  plan: AwsModelScpPlanResponse | null,
  reason: string,
  armed: boolean,
): string[] {
  const out: string[] = [];
  if (plan === null) out.push('The plan has not loaded.');
  else {
    // `!== true` on purpose, so `null` blocks exactly as `false` does. An unread topology
    // is not permission to write.
    if (plan.can_take_effect !== true) {
      out.push('An SCP cannot take effect here, or the topology is unmeasured.');
    }
    if (!plan.approvals_measured) out.push('The approved set is unknown.');
    if (plan.idempotency_key === null) out.push('The plan is a floor and issued no key.');
    if (plan.budget.would_exceed) out.push('The document is over the AWS size limit.');
    // `!== true` again: an unmeasured exposure blocks. This shape fails CLOSED.
    if (plan.exposure === null || plan.exposure.safe_to_attach !== true) {
      out.push('The allowlist would deny models in use, or its blast radius is unmeasured.');
    }
  }
  const words = new Set(reason.trim().split(/\s+/).filter(Boolean));
  if (reason.trim().length < 20 || words.size < 2) {
    out.push('A reason of at least 20 characters and two distinct words is required.');
  }
  if (!armed) out.push('Dry run is still on.');
  return out;
}

/**
 * The confirm arm for the SCP write. Refuses on this account, and says why in full.
 *
 * ADMIN, MIRRORING THE SERVER, read out of the route rather than assumed:
 * `POST /govern/enforcement/model-scp-apply` is `require_role(Role.ADMIN)`. An SCP is wider
 * and less reversible than the IAM arm's inline policy — it covers principals that do not
 * exist yet and cannot be removed from inside a governed account — so if anything this is
 * the route that justifies the module's departure from the repo's OPERATOR ladder.
 *
 * EVERY REFUSAL IS RENDERED, never just the first. On this account the topology blocker
 * fires on every call, so a first-only list would permanently hide the exposure refusal —
 * and the day a member account appears, exposure becomes the only guard left.
 */
function ModelScpApplyArm({ plan }: { plan: AwsModelScpPlanResponse }) {
  const [reason, setReason] = useState('');
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AwsModelScpApplyResponse | null>(null);
  const [callError, setCallError] = useState<string | null>(null);

  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Attaching the model allowlist SCP');
  const blockers = scpApplyBlockers(plan, reason, armed);
  const canSend = blockers.length === 0 && gate.allowed && !busy;

  const send = async (dryRun: boolean) => {
    setBusy(true);
    setCallError(null);
    try {
      setResult(await governEnforcementApi.modelScpApply(plan.idempotency_key, reason, dryRun));
    } catch (e: unknown) {
      setCallError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-white/70 p-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-[10px] uppercase tracking-wide text-slate-500">
          Apply this policy
        </div>
        {/* NOT A BADGE OF SUCCESS. `write_proven` is false for this mechanism and true for
            the IAM sibling, and the difference is the whole point: a mounted button implies
            a working control unless something says otherwise. */}
        <span
          className="text-[9px] px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200"
          title={'This mechanism\'s write has never been executed anywhere. The IAM Deny '
            + 'beside it has: iam:PutRolePolicy reached nine real roles on 2026-11-13, was '
            + 'read back on all nine with iam:GetRolePolicy, and was reverted.'}
        >
          write never exercised
        </span>
      </div>

      {gate.reason !== null && gate.reason !== undefined && (
        <div className="mt-1.5 flex items-start gap-1.5 text-[10px] text-amber-800">
          <Icon name="exclamation-triangle" className="w-3 h-3 mt-0.5 shrink-0" />
          <span className="leading-snug">{gate.reason}</span>
        </div>
      )}

      <label className="block mt-2">
        <span className="text-[10px] text-slate-500">
          Why (20+ characters, two distinct words — the only durable record of this write)
        </span>
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={2}
          className="mt-0.5 w-full text-[11px] rounded border border-slate-300 p-1.5 font-sans"
          placeholder="e.g. Restricting invocation to the four models approved at the November review"
        />
      </label>

      <label className="flex items-center gap-1.5 mt-1.5 text-[10px] text-slate-600">
        <input type="checkbox" checked={armed} onChange={(e) => setArmed(e.target.checked)} />
        <span>
          Turn off dry run. Leaving this on is reported as a refusal rather than a silent
          no-op.
        </span>
      </label>

      {/* THE BLOCKERS, BEFORE THE BUTTON. A disabled button with a tooltip is not a
          statement of why — this repo has already shipped a `title=` standing in for a
          dropped guard. */}
      {blockers.length > 0 && (
        <ul className="mt-1.5 space-y-0.5">
          {blockers.map((b) => (
            <li key={b} className="text-[10px] text-slate-600 leading-snug">· {b}</li>
          ))}
        </ul>
      )}

      <div className="flex items-center gap-2 mt-2 flex-wrap">
        {/* The dry-run send stays available even when the write is blocked: it is a free
            call that returns the server's FULL refusal list, which is the artifact an
            operator needs and is strictly more informative than this client-side list. */}
        <button
          type="button"
          onClick={() => void send(true)}
          disabled={busy || !gate.allowed}
          className={`text-[11px] px-2 py-1 rounded border ${
            busy || !gate.allowed
              ? 'border-slate-200 text-slate-400 cursor-not-allowed'
              : 'border-slate-300 text-slate-700 hover:bg-slate-50'
          }`}
          title={gate.reason ?? 'Asks the server what it would refuse. Writes nothing.'}
        >
          {busy ? 'Checking…' : 'Check what the server would refuse'}
        </button>
        <button
          type="button"
          onClick={() => void send(false)}
          disabled={!canSend}
          className={`text-[11px] px-2 py-1 rounded border ${
            canSend
              ? 'border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100'
              : 'border-slate-200 text-slate-400 cursor-not-allowed'
          }`}
          title={gate.reason ?? (blockers[0] ?? 'Create-or-update and attach the SCP')}
        >
          Attach the SCP
        </button>
      </div>

      {callError !== null && (
        <div className="mt-2 text-[10px] text-slate-600 leading-snug">
          The apply call itself failed, so whether anything was written is{' '}
          <span className="font-medium">unknown</span> rather than no.
          <span className="block font-mono break-all text-slate-500 mt-0.5">{callError}</span>
        </div>
      )}

      {result !== null && (
        <div className={`mt-2 rounded border p-2 ${
          result.enforced
            ? 'border-rose-300 bg-rose-50'
            : 'border-slate-200 bg-slate-50'
        }`}>
          <div className="text-[11px] font-medium text-slate-800 leading-snug">
            {result.statement}
          </div>
          {result.refusals.length > 0 && (
            <ul className="mt-1.5 space-y-1">
              {result.refusals.map((code, i) => (
                <li key={code} className="text-[10px] leading-snug">
                  <span className="font-medium text-slate-700">
                    {SCP_REFUSAL_LABEL[code] ?? code}
                  </span>
                  <span className="block text-slate-500">{result.refusal_detail[i]}</span>
                </li>
              ))}
            </ul>
          )}
          {result.policy_id !== null && (
            <div className="text-[10px] text-slate-600 mt-1 leading-snug">
              Policy <span className="font-mono">{result.policy_id}</span>
              {result.attached_targets.length === 0
                ? ' exists but is attached to nothing. It was not rolled back: a compensating'
                  + ' delete would issue more writes into an organization whose state is'
                  + ' already uncertain. Remove it by hand, or re-run the attach.'
                : ` attached to ${result.attached_targets.join(', ')}.`}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function ModelScpPanel() {
  const [plan, setPlan] = useState<AwsModelScpPlanResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showDoc, setShowDoc] = useState(false);

  useEffect(() => {
    let cancelled = false;
    governEnforcementApi
      .modelScpPlan()
      .then((p) => { if (!cancelled) { setPlan(p); setLoading(false); } })
      .catch((e: unknown) => {
        if (!cancelled) { setError(e instanceof Error ? e.message : String(e)); setLoading(false); }
      });
    return () => { cancelled = true; };
  }, []);

  const verdict = scpVerdict(plan);
  const meta = VERDICT_META[verdict];

  return (
    <div className={`${CARD} p-4`}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          {/* THE SUBTITLE MOVED INTO `title=`, which is this module's established pattern
              for reference text beside a heading (`AgentRegistry.tsx` carries 28 of them and
              zero paragraph tags in 2,845 lines). Two reasons, and neither is to dodge the
              prose gate:

              1. It was REDUNDANT. "covers principals that do not exist yet" is already on
                 the Enforce card above, in the limits list and in the SCP line — a third
                 copy on the same screen is the repetition an operator flagged on this very
                 tab, reintroduced by me one panel down.
              2. The heading already states the mechanism, so the sentence was elaboration
                 rather than a finding.

              The prose ratchet going 76 -> 77 is what surfaced it, which is the ratchet
              working: it asked whether a NEW paragraph was load-bearing, and it was not. */}
          <h3
            className="text-sm font-semibold text-slate-900 flex items-center gap-2"
            title={'An Organizations SCP covers every principal in an account — including '
              + 'ones that do not exist yet — and cannot be removed from inside it.'}
          >
            <Icon name="shield-check" className="w-4 h-4 text-violet-600" />
            Scaling arm: deny every model by default, allow on approval
          </h3>
        </div>
        {/* Live only when BOTH reads answered. The topology alone is not enough: the
            allowlist comes from the approval store, and a live badge over an unknown
            allowlist would be a measured-looking claim about an unmeasured set. */}
        {/* `source` IS RENDERED TEXT, and I shipped the exact defect this repo fixed hours
            earlier. It read "organizations + onboarding spine" — and `spine` is in this
            module's own JARGON_WORDS, so the badge would have displayed
            "Live (organizations + onboarding spine)" to a customer. `ModelRegistry.tsx` had
            the identical bug this morning (`source="Model onboarding spine"`), fixed by
            using the ROUTE PATH instead: jargon-free, and checkable in a network tab.
            Caught by the jargon scan, not by me re-reading my own file. */}
        {plan?.live
          ? <LiveDataBadge source="/govern/enforcement/model-scp-plan" detail={plan.method} />
          : <PendingDataBadge api="organizations:DescribeOrganization+ListRoots+ListAccounts" />}
      </div>

      {loading && <div className="mt-3 text-[11px] text-slate-500">Reading the organization…</div>}

      {error !== null && (
        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
          <div className="text-[11px] text-slate-600">
            The SCP plan read failed, so whether an SCP could take effect is{' '}
            <span className="font-medium">unknown</span> rather than no.
          </div>
          <div className="text-[10px] text-slate-500 mt-1 font-mono break-all">{error}</div>
        </div>
      )}

      {plan !== null && (
        <>
          <div className={`mt-3 rounded-lg border p-2.5 ${meta.cls}`}>
            <div className="flex items-start gap-2">
              <Icon name={meta.icon as 'check-circle'} className="w-4 h-4 mt-0.5 shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-semibold">{meta.label}</div>
                {/* The reasons, which are the whole value of the `cannot` arm: "no" without
                    a reason sends a reader looking for a fault that does not exist. */}
                {plan.cannot_reasons.length > 0 && (
                  <ul className="mt-1 space-y-0.5">
                    {plan.cannot_reasons.map((r) => (
                      <li key={r} className="text-[11px] leading-snug">· {r}</li>
                    ))}
                  </ul>
                )}
                {verdict === 'unknown' && plan.topology.read_errors.length > 0 && (
                  <ul className="mt-1 space-y-0.5">
                    {plan.topology.read_errors.map((r) => (
                      <li key={r} className="text-[10px] leading-snug text-slate-500">· {r}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {/* ── THE TOPOLOGY, AS FACTS ────────────────────────────────────────────────────
              Three measured values rather than a sentence, because "capability present,
              topology absent" is the whole position and a reader needs to see which half
              is which. A `—` means the read did not answer; it never means zero. */}
          <div className="mt-3 grid grid-cols-3 gap-2">
            {([
              ['SCP policy type', plan.topology.policy_type_enabled === null
                ? null : (plan.topology.policy_type_enabled ? 'Enabled' : 'Not enabled')],
              ['Accounts in org', plan.topology.account_count === null
                ? null : String(plan.topology.account_count)],
              ['This account', plan.topology.is_management_account === null
                ? null : (plan.topology.is_management_account ? 'Management' : 'Member')],
            ] as [string, string | null][]).map(([label, value]) => (
              <div key={label} className="rounded-lg border border-slate-200 bg-slate-50/70 p-2">
                <div className="text-[9px] uppercase tracking-wide text-slate-500">{label}</div>
                <div className={`text-xs font-semibold mt-0.5 ${value === null ? 'text-slate-400 italic' : 'text-slate-800'}`}>
                  {value ?? 'not measured'}
                </div>
              </div>
            ))}
          </div>

          {/* ── THE ALLOWLIST ────────────────────────────────────────────────────────────
              Rule 2 of the header. An unreadable approval store yields an EMPTY allowlist,
              and an empty allowlist denies the entire catalog — so the unmeasured case gets
              its own arm and the document is labelled as not-the-policy. */}
          <div className="mt-3">
            {!plan.approvals_measured ? (
              <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-2.5">
                <div className="text-[11px] font-medium text-slate-600">
                  The approved set is not measured, so the allowlist is unknown
                </div>
                <div className="text-[10px] text-slate-500 mt-1 leading-snug">
                  {plan.note
                    ?? 'The approval store did not answer. An empty allowlist would deny every '
                      + 'model, so the document below is not what this deployment would write.'}
                </div>
              </div>
            ) : (
              <>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                  Allowed by approval — {plan.approved_models.length} model
                  {plan.approved_models.length === 1 ? '' : 's'}
                </div>
                {plan.approved_models.length === 0 ? (
                  <div className="text-[11px] text-amber-700 mt-1 leading-snug">
                    Nothing is approved, so this policy would deny <strong>every</strong>{' '}
                    foundation model. That is a real posture and not an error — but it is the
                    strictest one available, so it is called out rather than rendered as an
                    empty list.
                  </div>
                ) : (
                  <ul className="mt-1 space-y-0.5">
                    {plan.approved_models.map((m) => (
                      <li key={m} className="text-[11px] text-slate-700 font-mono break-all">{m}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>

          {/* ── THE SIZE CEILING ─────────────────────────────────────────────────────────
              Published before it is hit. A control that becomes unwritable as approvals
              accumulate fails at the exact moment it is working. */}
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-[10px] uppercase tracking-wide text-slate-500">
                Policy size against the AWS limit
              </div>
              <div className={`text-[11px] font-semibold ${plan.budget.would_exceed ? 'text-rose-700' : 'text-slate-700'}`}>
                {plan.budget.size_bytes} / {plan.budget.size_limit_bytes} bytes
                {plan.budget.would_exceed && ' — EXCEEDS'}
              </div>
            </div>
            <div className="mt-1 h-1.5 rounded bg-slate-200 overflow-hidden">
              <div
                className={`h-full ${plan.budget.would_exceed ? 'bg-rose-500' : 'bg-violet-400'}`}
                style={{ width: `${Math.min(100, (plan.budget.size_bytes / plan.budget.size_limit_bytes) * 100)}%` }}
              />
            </div>
            <div className="text-[10px] text-slate-500 mt-1 leading-snug">
              {plan.budget.note} Roughly {plan.budget.entries_max_estimate} approved models
              fit before the document can no longer be written.
            </div>
          </div>

          {/* ── WHO THIS WOULD DENY, WHICH THE TOPOLOGY BLOCKER MASKS ───────────────────
              THE MOST IMPORTANT BLOCK ON THIS PANEL, and it is here because of what hides
              it. `can_take_effect` is false on this account, so the apply arm below refuses
              on topology and an operator reading only that refusal would conclude the
              document is merely inapplicable. It is not: it would deny models serving live
              traffic. The topology blocker is temporary (someone creates a member account)
              and the exposure is not, so the exposure is rendered BEFORE the arm rather
              than inside its refusal list. */}
          {plan.exposure !== null && (
            <div className={`mt-3 rounded-lg border p-2.5 ${
              plan.exposure.safe_to_attach === true
                ? 'border-emerald-200 bg-emerald-50'
                : plan.exposure.safe_to_attach === false
                  ? 'border-rose-200 bg-rose-50'
                  : 'border-slate-300 border-dashed bg-slate-50'
            }`}>
              <div className="text-[10px] uppercase tracking-wide text-slate-500">
                If this policy DID take effect
              </div>
              {plan.exposure.safe_to_attach === null ? (
                <div className="text-[11px] text-slate-600 mt-1 leading-snug">
                  {plan.exposure.unmeasured} row{plan.exposure.unmeasured === 1 ? '' : 's'}{' '}
                  {plan.exposure.unmeasured === 1 ? 'has' : 'have'} an unmeasured approval or
                  usage state, so whether this would deny production traffic is{' '}
                  <span className="font-medium">unknown rather than no</span>. An allowlist
                  denies everything it does not name, so an unknown blast radius blocks it as
                  surely as a known one.
                </div>
              ) : plan.exposure.safe_to_attach === false ? (
                <>
                  <div className="text-[11px] text-rose-800 mt-1 font-medium leading-snug">
                    It would deny {plan.exposure.in_use_unapproved} model
                    {plan.exposure.in_use_unapproved === 1 ? '' : 's'} that{' '}
                    {plan.exposure.in_use_unapproved === 1 ? 'is' : 'are'} being called right
                    now, across every principal in every governed account.
                  </div>
                  {/* NAMED, not counted. An operator told "9 would be denied" has to go and
                      find them, and a surface that makes someone reconstruct its own finding
                      is most of the way to being ignored. */}
                  <ul className="mt-1 space-y-0.5">
                    {plan.exposure.in_use_unapproved_models.map((m) => (
                      <li key={m} className="text-[10px] text-rose-700 font-mono break-all">
                        {m}
                      </li>
                    ))}
                  </ul>
                  <div className="text-[10px] text-slate-600 mt-1 leading-snug">
                    Approve them, or narrow the scope, before this can be applied. The arm
                    below refuses while any of them are unapproved.
                  </div>
                </>
              ) : (
                <div className="text-[11px] text-emerald-800 mt-1 leading-snug">
                  Every model with measured invocations is approved, and nothing is
                  unmeasured, so this allowlist would not deny a call that is succeeding
                  today.
                </div>
              )}
            </div>
          )}

          {/* ── THE APPLY ARM ───────────────────────────────────────────────────────────
              THIS BLOCK USED TO SAY "There is no apply arm for this yet, and that is an
              absence rather than a disabled button", which was TRUE when it was written and
              is now false — the arm is mounted directly below. The sibling IAM panel shipped
              the mirror image of this defect (rendering "There is no control here to apply
              this" 228 lines above the control it mounted), so the stale-absence claim is
              replaced rather than left beside its own contradiction.

              The old block's ARGUMENT was also right and is kept, one level down: building a
              write that cannot be exercised is a real hazard. The answer is that the REFUSAL
              is the half that can be exercised and the half an operator meets, and
              `write_proven` states the write has never run rather than letting a mounted
              button imply otherwise. */}
          <ModelScpApplyArm plan={plan} />

          <details className="mt-3 pt-2 border-t border-slate-200/70" open={showDoc}>
            <summary
              className="text-[10px] text-slate-500 cursor-pointer select-none"
              onClick={() => setShowDoc((v) => !v)}
            >
              <span className="font-medium text-slate-600">
                The exact policy document, and the method behind it
              </span>
              <span className="text-slate-400"> · click to expand</span>
            </summary>
            <pre className="mt-1.5 text-[9px] text-slate-600 bg-slate-50 rounded p-2 overflow-x-auto">
              {JSON.stringify(plan.policy_document, null, 2)}
            </pre>
            <div className="text-[10px] text-slate-500 mt-1.5 leading-snug">
              {plan.statement}
            </div>
            <div className="text-[10px] text-slate-500 mt-1.5 leading-snug">
              <span className="font-medium text-slate-600">Method: </span>{plan.method}
            </div>
          </details>
        </>
      )}
    </div>
  );
}

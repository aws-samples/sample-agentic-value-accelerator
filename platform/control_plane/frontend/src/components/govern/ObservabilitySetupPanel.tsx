/**
 * ObservabilitySetupPanel — the measured observability setup, and the two acts it gates.
 *
 * ## What this replaces
 *
 * `AgentCoreObservability.tsx` carried the hardcoded sentence "CloudWatch Transaction
 * Search is already enabled in this account." Measured 2026-11-01 it was TRUE
 * (destination CloudWatchLogs, status ACTIVE) — and it had never been read. It would have
 * gone on saying so after somebody turned it off, which is the same defect class as a
 * number under a Live badge that nothing measured.
 *
 * Meanwhile `POST enable-transaction-search` and `POST enable-tracing/{agent_id}` both
 * existed, were both ADMIN-gated, and were reachable from NOTHING — zero frontend call
 * sites, confirmed by exact grep. An act nobody can reach is the same as no act.
 *
 * ## Why the subject set is the whole design
 *
 * `enable-tracing` writes FOUR AWS resources (log group, delivery source, destination,
 * delivery) and does NOT check for an existing source under the other naming convention.
 * So offering it against the wrong runtime duplicates infrastructure. Three rules follow,
 * all enforced by `enableTracingTargets` below rather than by whoever writes the JSX:
 *
 *   1. Only `runtimes_without_delivery` is a target. The `partial` bucket already has a
 *      source — enabling again is a duplicate, not a repair.
 *   2. Nothing is a target when `live` is false. The backend already returns the list
 *      empty in that case; this re-checks rather than trusting it, because the cost of
 *      being wrong is an AWS write.
 *   3. Transaction Search is offered ONLY on a measured `false`. Not on `null` — null
 *      means the state could not be read, and enabling against an unknown state is a
 *      blind account-wide write.
 *
 * Rule 3 is the one a reader is most likely to "simplify" into `!enabled`, which is true
 * for null. `transactionSearchAction` exists so that mistake is a test failure.
 *
 * ## Who may take either act
 *
 * BOTH are ADMIN, read off the decorators rather than assumed:
 * `POST /govern/agentcore/enable-transaction-search` at
 * `backend/src/api/routes/govern_agentcore.py:535-536` and
 * `POST /govern/agentcore/enable-tracing/{agent_id}` at `:521-522`, each
 * `Depends(require_role(Role.ADMIN))`.
 *
 * They are gated SEPARATELY even though the level is identical, because the act phrases
 * are not interchangeable and the sentence a blocked user reads should name what they
 * were trying to do. One is an account-wide X-Ray reconfiguration; the other writes four
 * AWS resources against one named runtime.
 *
 * The subject-set rules above already withhold a control whose target is unmeasured. This
 * withholds a control whose CALLER may not use it — a different question, and the 403 is
 * still the enforcement: `act()`'s catch renders it verbatim.
 */

import { useCallback, useEffect, useState } from 'react';

import {
  governAgentCoreApi,
  type AwsEnableActionResult,
  type AwsObservabilitySetupResponse,
} from '../../api/client';
import { LiveDataBadge, PendingDataBadge } from './DataSourceIndicator';
import { Icon } from './icons';
import { roleGate } from './rbacGate';
import { useCallerRole } from './useCallerRole';

/** What the Transaction Search control should do, given a three-state reading. */
export type TransactionSearchAction = 'none-enabled' | 'offer-enable' | 'none-unmeasured';

/**
 * Decide the Transaction Search affordance.
 *
 * `null` yields `none-unmeasured`, NOT `offer-enable`. Writing this as `!enabled` would
 * offer an account-wide X-Ray reconfiguration on a read that failed.
 */
export function transactionSearchAction(
  enabled: boolean | null | undefined,
): TransactionSearchAction {
  if (enabled === true) return 'none-enabled';
  if (enabled === false) return 'offer-enable';
  return 'none-unmeasured';
}

/**
 * The runtimes `enable-tracing` may safely be called for.
 *
 * Returns [] when the read is not live, even if the payload carries names — belt and
 * braces against a backend that stops emptying the list, because the failure mode is an
 * AWS write against an unmeasured subject.
 */
export function enableTracingTargets(
  setup: Pick<AwsObservabilitySetupResponse, 'live' | 'runtimes_without_delivery'> | null,
): string[] {
  if (!setup || !setup.live) return [];
  return [...(setup.runtimes_without_delivery ?? [])];
}

/** Coverage headline. Returns null when unmeasured, so no denominator is invented. */
export function coverageHeadline(
  setup: AwsObservabilitySetupResponse | null,
): string | null {
  if (!setup || !setup.live) return null;
  const { runtimes_complete: done, runtimes_partial: part, runtimes_total: total } = setup;
  const bits = [`${done} of ${total} runtime(s) fully wired`];
  if (part > 0) bits.push(`${part} partial`);
  const bare = (setup.runtimes_without_delivery ?? []).length;
  if (bare > 0) bits.push(`${bare} with no delivery at all`);
  return bits.join(' · ');
}

export default function ObservabilitySetupPanel() {
  const [setup, setSetup] = useState<AwsObservabilitySetupResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ label: string; r: AwsEnableActionResult } | null>(null);

  /**
   * `roleRead ? roleLevel : null` so the first paint takes the `role-unknown` arm. An
   * admin must not be told they lack a role they hold while the identity read is still
   * in flight, and unknown must never collapse to read-only.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const tsGate = roleGate(
    roleRead ? roleLevel : null, 'ADMIN', 'Enabling Transaction Search account-wide',
  );
  const tracingGate = roleGate(
    roleRead ? roleLevel : null, 'ADMIN', 'Enabling log and trace delivery for a runtime',
  );

  const load = useCallback(() => {
    setLoading(true);
    governAgentCoreApi
      .observabilitySetup()
      .then(setSetup)
      .catch(() => setSetup(null))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  const act = useCallback(
    async (label: string, fn: () => Promise<AwsEnableActionResult>) => {
      setBusy(label);
      setOutcome(null);
      try {
        const r = await fn();
        setOutcome({ label, r });
        // Re-read rather than mutating local state: the act's effect on the subject set
        // is AWS's answer, not ours to predict.
        load();
      } catch (e) {
        setOutcome({
          label,
          r: { success: false, error_code: e instanceof Error ? e.name : 'RequestFailed',
               message: e instanceof Error ? e.message : 'Request failed' },
        });
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  const tsAction = transactionSearchAction(setup?.transaction_search_enabled);
  const targets = enableTracingTargets(setup);
  const headline = coverageHeadline(setup);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <Icon name="signal" className="w-4 h-4 text-slate-500" />
            Observability setup
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Which runtimes actually deliver logs and traces, read from CloudWatch rather
            than assumed.
          </p>
        </div>
        {loading ? (
          <PendingDataBadge api="govern/agentcore/observability-setup" />
        ) : (
          <LiveDataBadge
            live={!!setup?.live}
            source="xray:GetTraceSegmentDestination + logs:DescribeDeliverySources/Deliveries + ListAgentRuntimes"
            detail={setup?.source}
          />
        )}
      </div>

      {!loading && !setup?.live ? (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
          <span className="font-medium text-slate-700">Not assessed.</span>{' '}
          {setup?.note
            ?? 'The delivery-configuration read did not return, so per-runtime coverage is unknown. No enable action is offered against an unmeasured subject set.'}
        </div>
      ) : null}

      {!loading && setup?.live ? (
        <>
          {headline ? (
            <p className="text-[11px] text-slate-600 mb-3">
              {headline}
              <span className="text-slate-400">
                {' '}· {setup.delivery_sources_total} delivery source(s)
                {setup.cloudwatch_owned_sources > 0
                  ? `, ${setup.cloudwatch_owned_sources} owned by CloudWatch itself`
                  : ''}
              </span>
            </p>
          ) : null}

          {/* ── Transaction Search: account-wide, three-state ───────────────── */}
          <div className="rounded-lg border border-slate-200 px-3 py-2.5 mb-2">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-800">
                  CloudWatch Transaction Search
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  {setup.transaction_search_note}
                </div>
              </div>
              {tsAction === 'none-enabled' ? (
                <span className="shrink-0 inline-flex items-center gap-1 text-[10px] font-medium px-2 py-1 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                  <Icon name="check-circle" className="w-3 h-3" />
                  On
                </span>
              ) : tsAction === 'offer-enable' ? (
                <button
                  type="button"
                  disabled={busy !== null || !tsGate.allowed}
                  title={tsGate.reason ?? undefined}
                  onClick={() => act('Transaction Search', governAgentCoreApi.enableTransactionSearch)}
                  className="shrink-0 inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 disabled:opacity-50 transition-colors"
                >
                  {busy === 'Transaction Search' ? 'Enabling…' : 'Enable (account-wide)'}
                </button>
              ) : (
                /* Unmeasured. No button: enabling against an unknown state is a blind
                   account-wide write. */
                <span
                  className="shrink-0 text-[10px] text-slate-400 border border-dashed border-slate-300 rounded px-2 py-1 cursor-help"
                  title="State could not be read, so no action is offered. Unknown is not off."
                >
                  Not measured
                </span>
              )}
            </div>
            {/* ONLY WHERE THE CONTROL EXISTS. `tsAction` has already withheld the button on
                an unmeasured or already-enabled state, and a lock notice beside a control
                that was never offered reads as a second, false refusal. A `div`, not a
                `<p>`: the prose-density gate counts rendered paragraphs. */}
            {tsAction === 'offer-enable' && tsGate.reason && (
              <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-[11px] text-amber-900 flex items-start gap-2">
                <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>{tsGate.reason}</span>
              </div>
            )}
          </div>

          {/* ── Per-runtime tracing: act only on the measured subject set ───── */}
          <div className="rounded-lg border border-slate-200 px-3 py-2.5">
            <div className="text-xs font-medium text-slate-800 mb-1">
              Per-runtime log & trace delivery
            </div>
            {targets.length === 0 ? (
              <p className="text-[11px] text-slate-500">
                Every runtime with a delivery source is accounted for. Nothing to enable.
                {setup.runtimes_partial > 0 ? (
                  <>
                    {' '}
                    <span className="text-amber-700">
                      {setup.runtimes_partial} runtime(s) are partially wired
                    </span>{' '}
                    — they already have a source, so enabling again would duplicate it
                    rather than repair it. Fix those in CloudWatch directly.
                  </>
                ) : null}
              </p>
            ) : (
              <>
                <p className="text-[11px] text-slate-600 mb-2">
                  <span className="font-medium text-slate-700">{targets.length}</span>{' '}
                  runtime(s) have no delivery source at all. Enabling creates a log group,
                  a delivery source, a destination and a delivery for each.
                </p>
                {/* ONE notice for the whole list, not one per row: the blocker is a property
                    of the caller, so N identical sentences would be N copies of one fact. */}
                {tracingGate.reason && (
                  <div className="mb-2 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-[11px] text-amber-900 flex items-start gap-2">
                    <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>{tracingGate.reason}</span>
                  </div>
                )}
                <ul className="space-y-1">
                  {targets.map(name => (
                    <li key={name} className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-slate-700 truncate">{name}</span>
                      <button
                        type="button"
                        disabled={busy !== null || !tracingGate.allowed}
                        title={tracingGate.reason ?? undefined}
                        onClick={() => act(name, () => governAgentCoreApi.enableTracing(name))}
                        className="shrink-0 inline-flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors"
                      >
                        {busy === name ? 'Enabling…' : 'Enable tracing'}
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>

          {setup.undelivered_sources.length > 0 ? (
            <p
              className="text-[11px] text-amber-700 mt-2 cursor-help"
              title={setup.undelivered_sources.join('\n')}
            >
              <Icon name="exclamation-triangle" className="w-3 h-3 inline mr-1" />
              {setup.undelivered_sources.length} delivery source(s) exist with no delivery
              linking them, so they emit nowhere despite looking configured.
            </p>
          ) : null}

          {setup.naming_conventions_seen.length > 1 ? (
            <p className="text-[9px] text-slate-400 mt-1">
              Two source naming conventions are in use in this account
              ({setup.naming_conventions_seen.join(', ')}); both are recognised, so an
              already-instrumented runtime is not offered the action again.
            </p>
          ) : null}

          {outcome ? (
            <div
              className={`mt-2 rounded-lg px-3 py-2 text-[11px] border ${
                outcome.r.success
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              <span className="font-medium">{outcome.label}:</span>{' '}
              {outcome.r.message ?? (outcome.r.success ? 'Done.' : 'Failed.')}
              {/* `error_code` not `error`: the raw AWS message used to carry the
                  backend's own role ARN, and is now masked at the service. */}
              {!outcome.r.success && outcome.r.error_code ? (
                <span className="font-mono"> [{outcome.r.error_code}]</span>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

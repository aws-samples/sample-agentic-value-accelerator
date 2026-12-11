/**
 * Agent Session Explorer — the rung between agent and trace.
 *
 * WHAT THIS ANSWERS that the trace explorer cannot: "what did one user-agent interaction
 * do, and what did it cost". `session.id` was always carried on every span and rendered
 * per row, but nothing rolled it up, so a session was only ever visible one span at a
 * time. This reads `GET /govern/agentcore/sessions`, which groups the SAME TTL-cached
 * span set `/traces` returns — no additional AWS call, and the two views cannot disagree
 * about a window.
 *
 * THE ONE THING TO UNDERSTAND BEFORE CHANGING ANY NUMBER HERE: token counts NEST.
 * Measured live on 2026-10-30 across 10 sessions, `SUM(input_tokens)` over every span
 * returns 111,648 for traffic that consumed 37,216 — exactly 3x — because the framework
 * span reports the whole-invocation total and the INTERNAL `chat` wrapper duplicates the
 * CLIENT span beneath it. The backend therefore sums ONE layer and carries the framework's
 * own figure separately. This component renders BOTH, plus their agreement, and never a
 * single blended "total tokens". Do not add a tile that sums them.
 *
 * Nor is a partial sum a total: `spans_reporting_tokens` / `model_call_count` is the
 * coverage, and when it is short the figure renders as a floor with that stated.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import GovernPageLayout from '../GovernPageLayout';
import AuditEmbedLayout from './AuditEmbedLayout';
import StatCard from '../StatCard';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';
import {
  governAgentCoreApi,
  type AwsAgentSession,
  type AwsAgentSessionsResponse,
  type AwsCeilingAlarmPlanResponse,
  type AwsTokenCeilingsResponse,
} from '../../../api/client';

/** Shown wherever a value was not measured. Never 0, never "none". */
const UNKNOWN = '—';

const WINDOW_OPTIONS = [1, 7, 14, 30] as const;
const WINDOW_DEFAULT = 7;

/**
 * SPAN row limit, not a session limit — it is passed straight through to the span query.
 * Matches the trace explorer's limit so both views see the same span set and therefore the
 * same sessions. Raising it here without raising it there would make the two disagree.
 */
const ROW_LIMIT = 500;

function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return UNKNOWN;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(0)} ms`;
}

function formatStamp(value: string | null | undefined): string {
  if (!value) return UNKNOWN;
  // Rendered verbatim after trimming the sub-second tail. Not re-parsed into a Date and
  // re-formatted: the backend hands back the span's own timestamp string, and a local-time
  // conversion would silently restate a UTC measurement as something else.
  return value.replace('T', ' ').slice(0, 19);
}

/**
 * Whether the summed token figure covers every model call in the session.
 *
 * Exported and pure so the floor-vs-total distinction is testable without a DOM — this
 * repo's frontend tests are pure-logic (src/tests/).
 *
 * `model_call_count === 0` returns `true` for "nothing to be short of": a session with no
 * model calls has complete (empty) coverage, and reporting it as partial would put a
 * warning on a session that is not missing anything.
 */
export function tokenCoverageIsComplete(
  session: Pick<AwsAgentSession, 'model_call_count' | 'spans_reporting_tokens'>,
): boolean {
  return session.spans_reporting_tokens >= session.model_call_count;
}

/**
 * How the cross-check between the two independent token measurements should read.
 *
 * Three outcomes, deliberately not two. `null` from the backend means one side was absent,
 * and that must NOT render as agreement — it is the difference between "two measurements
 * matched" and "there was only one measurement".
 */
export type CrossCheckVerdict = 'agree' | 'disagree' | 'not-comparable';

export function crossCheckVerdict(
  session: Pick<AwsAgentSession, 'token_totals_agree'>,
): CrossCheckVerdict {
  if (session.token_totals_agree === true) return 'agree';
  if (session.token_totals_agree === false) return 'disagree';
  return 'not-comparable';
}

const CROSS_CHECK_CONFIG: Record<
  CrossCheckVerdict,
  { label: string; icon: IconName; chip: string; meaning: string }
> = {
  agree: {
    label: 'Cross-checked',
    icon: 'check-circle',
    chip: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    meaning:
      'Two independent measurements of the same quantity match: the sum over this session’s outbound model calls equals the figure the agent framework reported for the whole invocation.',
  },
  disagree: {
    label: 'Totals disagree',
    icon: 'exclamation-triangle',
    chip: 'bg-amber-50 text-amber-700 border-amber-200',
    meaning:
      'The sum over the outbound model calls does NOT equal the framework’s reported total. Usually this session is truncated — spans fell past the row limit — so the summed figure is a floor. Neither number should be presented as authoritative.',
  },
  'not-comparable': {
    // `minus-circle`, not an info or warning glyph: this is the ABSENCE of a second
    // measurement, which is neither a finding nor a reassurance.
    icon: 'minus-circle',
    label: 'No cross-check',
    chip: 'bg-slate-50 text-slate-500 border-slate-200',
    meaning:
      'Only one of the two measurements is present, so they cannot be compared. This is not agreement — it means the second measurement is missing.',
  },
};

function CrossCheckChip({ session }: { session: AwsAgentSession }) {
  const cfg = CROSS_CHECK_CONFIG[crossCheckVerdict(session)];
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${cfg.chip}`}
      title={cfg.meaning}
    >
      <Icon name={cfg.icon} className="w-3 h-3" />
      {cfg.label}
    </span>
  );
}

/**
 * The token cell. Renders the summed figure, its coverage, and the framework's separate
 * figure — never one merged number.
 */
function TokenCell({ session }: { session: AwsAgentSession }) {
  const summedIn = session.model_input_tokens;
  const summedOut = session.model_output_tokens;
  const complete = tokenCoverageIsComplete(session);

  if (summedIn == null && summedOut == null) {
    return (
      <div className="text-[11px] text-slate-400">
        <span
          className="cursor-help"
          title={
            session.model_call_count === 0
              ? 'This session made no outbound model calls, so there are no token counts to report.'
              : `${session.model_call_count} model call(s) in this session, none of which reported a token count. Not zero tokens — unreported.`
          }
        >
          {UNKNOWN} not reported
        </span>
      </div>
    );
  }

  return (
    <div className="text-[11px] leading-5">
      <div className="font-mono text-slate-900">
        {summedIn != null ? summedIn.toLocaleString() : UNKNOWN} in
        <span className="text-slate-300 mx-1">/</span>
        {summedOut != null ? summedOut.toLocaleString() : UNKNOWN} out
        {!complete && (
          <span
            className="ml-1 text-amber-700 font-sans font-semibold cursor-help"
            title={`Only ${session.spans_reporting_tokens} of ${session.model_call_count} model calls in this session reported a token count, so this is a FLOOR, not a total.`}
          >
            (floor)
          </span>
        )}
      </div>
      <div className="text-slate-400">
        <span
          className="cursor-help"
          title={
            'Summed over this session’s outbound (CLIENT) model calls only. Summing every span would triple it: the framework span reports the whole-invocation total and the internal wrapper repeats each call.'
          }
        >
          {session.spans_reporting_tokens}/{session.model_call_count} model calls reported
        </span>
        {session.framework_reported_input_tokens != null && (
          <span
            className="ml-2 cursor-help"
            title="The agent framework’s own figure for the whole invocation — an independent second measurement of the same input-token quantity, shown separately rather than blended."
          >
            · framework {session.framework_reported_input_tokens.toLocaleString()} in
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Format a sub-cent USD figure without rounding it to nothing.
 *
 * A session costs fractions of a cent, so `toFixed(2)` renders every row as `$0.00` and
 * the column becomes decoration. Exported and pure so that is pinned by a test.
 */
export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || Number.isNaN(usd)) return UNKNOWN;
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(5)}`;
  return `$${usd.toFixed(2)}`;
}

/**
 * The cost cell: the figure, whether it is a floor, and whether its rates are traceable.
 *
 * Three things are deliberately never done here. The figure is not presented as billed
 * spend — it is measured tokens times a rate card, and Cost Explorer is a different
 * number. A `null` is not rendered as `$0.00`, because "nothing was priceable" and "this
 * cost nothing" are different facts. And a `best_known` rate is labelled, because a total
 * is no more trustworthy than its weakest input.
 */
function CostCell({ session }: { session: AwsAgentSession }) {
  const usd = session.estimated_cost_usd;
  if (usd == null) {
    return (
      <span
        className="text-[11px] text-slate-400 cursor-help"
        title={
          session.unpriced_model_ids.length > 0
            ? `Nothing priceable: the rate table has no entry for ${session.unpriced_model_ids.join(', ')}. The tokens are measured; the cost is not available.`
            : 'Nothing priceable in this session — no model span carried both a model id and a token count. This does not mean the session was free.'
        }
      >
        {UNKNOWN} not priceable
      </span>
    );
  }
  const estimated = session.cost_rate_provenance !== 'verified';
  return (
    <div className="text-[11px] leading-5">
      <span className="font-mono text-slate-900">{formatUsd(usd)}</span>
      {session.cost_is_floor && (
        <span
          className="ml-1 text-amber-700 font-semibold cursor-help"
          title="At least one priced leg had no measured token count, or some model calls reported no tokens. This figure UNDERSTATES the session — it is a floor, not a total."
        >
          (floor)
        </span>
      )}
      <div className="text-slate-400">
        <span
          className="cursor-help"
          title={
            estimated
              ? 'At least one model rate used here is not traceable to a published AWS source, so this whole figure is an estimate. Current-generation Claude models are Marketplace-billed and absent from the AWS Price List API.'
              : 'Every model rate used here traces to the AWS Price List API. The tokens are measured and the rates are published — but this is still tokens x rate card, not billed spend from Cost Explorer.'
          }
        >
          {estimated ? 'estimated rate' : 'verified rate'}
        </span>
        {session.unpriced_model_ids.length > 0 && (
          <span
            className="ml-1 text-amber-700 cursor-help"
            title={`These models were called but have no rate, so their measured tokens contribute nothing to the figure: ${session.unpriced_model_ids.join(', ')}`}
          >
            · {session.unpriced_model_ids.length} model(s) unpriced
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * How a ceiling verdict renders. Six statuses, and the two that are NOT verdicts about
 * usage come first because they are the ones a reader most readily mistakes for a pass.
 */
const CEILING_CONFIG: Record<string, { label: string; chip: string; icon: IconName }> = {
  unconfigured: {
    label: 'No ceiling set',
    chip: 'bg-slate-50 text-slate-500 border-slate-200',
    icon: 'minus-circle',
  },
  unmeasured: {
    label: 'Not measured',
    chip: 'bg-slate-50 text-slate-500 border-slate-200 border-dashed',
    icon: 'minus-circle',
  },
  ok: { label: 'Within', chip: 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: 'check-circle' },
  warn: { label: 'Warn', chip: 'bg-amber-50 text-amber-700 border-amber-200', icon: 'exclamation-triangle' },
  critical: { label: 'Critical', chip: 'bg-orange-50 text-orange-700 border-orange-300', icon: 'exclamation-triangle' },
  breached: { label: 'Breached', chip: 'bg-rose-50 text-rose-700 border-rose-300', icon: 'exclamation-circle' },
};

/**
 * One ceiling verdict, with its claim strength shown rather than implied.
 *
 * The `(unproven)` suffix is the whole point: a green "Within" derived from a floor is NOT
 * evidence the agent is inside its ceiling, only that it has not been shown to exceed it.
 * A breach needs no such caveat — a floor that already exceeds the ceiling proves the real
 * figure does too.
 */
function CeilingChip({
  status,
  fraction,
  sound,
  note,
}: {
  status: string;
  fraction: number | null | undefined;
  sound: boolean;
  note: string;
}) {
  const cfg = CEILING_CONFIG[status] ?? {
    label: status,
    chip: 'bg-white text-slate-600 border-slate-300',
    icon: 'minus-circle' as IconName,
  };
  const assessed = status !== 'unconfigured' && status !== 'unmeasured';
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${cfg.chip}`}
      title={note}
    >
      <Icon name={cfg.icon} className="w-3 h-3" />
      {cfg.label}
      {fraction != null && <span className="font-mono font-normal opacity-80">{(fraction * 100).toFixed(0)}%</span>}
      {assessed && !sound && (
        <span className="font-sans font-normal italic opacity-80">unproven</span>
      )}
    </span>
  );
}

/**
 * Whether the Apply button may be reachable at all.
 *
 * Four conditions, and each one is a separate way an accidental write happens:
 *   - a plan must exist, so nobody writes without having fetched one;
 *   - it must still be a DRY RUN, so an already-applied plan cannot be applied twice;
 *   - it must have pending changes, so the button is dead when there is nothing to do;
 *   - `live` must hold, because a plan built after a failed `describe_alarms` read was
 *     diffed against an EMPTY existing set and would propose creating alarms that may
 *     already exist. The server refuses that case too; this is the second line.
 *
 * Exported and pure so all four are testable — this repo's frontend tests are pure-logic,
 * and a guard this consequential should not rest on a render-time boolean nobody can
 * exercise.
 */
export function applyIsReachable(
  plan: Pick<AwsCeilingAlarmPlanResponse, 'dry_run' | 'to_create' | 'to_update' | 'live'> | null,
): boolean {
  if (plan === null) return false;
  if (!plan.dry_run) return false;
  if (!plan.live) return false;
  return plan.to_create.length + plan.to_update.length > 0;
}

/**
 * The ACT affordance: plan the CloudWatch alarms, then — separately — create them.
 *
 * THE TWO-STEP IS THE DESIGN, not friction for its own sake. `Apply` stays disabled until
 * a plan has been fetched and shown, so nobody can write alarms to an AWS account without
 * first having seen the list, the thresholds and each alarm's own stated limitation. The
 * server defaults to a dry run as well, so this is defence in depth rather than the only
 * guard.
 *
 * `Apply` also re-plans first rather than trusting the plan on screen: a stale plan could
 * have been computed before someone else changed an alarm, and the server's diff is
 * authoritative. The button therefore reports what the SERVER did, never what this
 * component predicted.
 *
 * ── WHO MAY TAKE EITHER STEP: ADMIN, AND THAT INCLUDES THE DRY RUN ────────────────────────
 * Both steps are the SAME endpoint. `POST /govern/agentcore/ceiling-alarms` is
 * `Depends(require_role(Role.ADMIN))` at `backend/src/api/routes/govern_agentcore.py:439-457`
 * — read off the decorator, not assumed — and `apply` is a query parameter on it, so the
 * server refuses a lower role on the plan arm exactly as it does on the write arm.
 *
 * The plan button is therefore gated too. A control that fires a request guaranteed to 403
 * is the same defect in a smaller form, and leaving it live would teach a read-only user
 * that the dry run is theirs to take right up until it is refused. Same reasoning
 * `enforce/ModelDenyApplyArm.tsx` applies to its estimate button, for the same reason: one
 * route, one required role, both arms.
 */
function AlarmActions({ days }: { days: number }) {
  const [plan, setPlan] = useState<AwsCeilingAlarmPlanResponse | null>(null);
  const [busy, setBusy] = useState<'plan' | 'apply' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  // `roleRead ? roleLevel : null` keeps the first paint on the `role-unknown` arm, which
  // is its own sentence: an admin whose identity read has not settled must not be told
  // they lack the role, and a failed read must never read as read-only.
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Creating the CloudWatch alarms');
  const roleBlocked = !gate.allowed;

  const run = useCallback(
    async (apply: boolean) => {
      setBusy(apply ? 'apply' : 'plan');
      setError(null);
      try {
        const res = await governAgentCoreApi.ceilingAlarms({ days, apply });
        setPlan(res);
        setConfirming(false);
      } catch (err: unknown) {
        // The plan is CLEARED on failure: a plan left on screen after a failed apply
        // would invite a second click against an unknown account state.
        setPlan(null);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
    },
    [days],
  );

  const canApply = applyIsReachable(plan);

  return (
    <div className="border-t border-slate-200 bg-slate-50/60 px-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => run(false)}
          disabled={busy !== null || roleBlocked}
          title={gate.reason ?? undefined}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          <Icon name={busy === 'plan' ? 'spinner' : 'magnifying-glass'} className={`w-3 h-3 ${busy === 'plan' ? 'animate-spin' : ''}`} />
          Plan alarms (dry run)
        </button>

        {!confirming ? (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            disabled={!canApply || busy !== null || roleBlocked}
            /* The ROLE reason wins the tooltip when there is one: it is the blocker the
               reader cannot resolve by taking a dry run, so telling them to take one
               first would send them round a loop that ends in the same refusal. */
            title={
              gate.reason ?? (canApply
                ? 'Create the alarms in the plan above.'
                : 'Take a dry run first. Apply stays disabled until a plan with pending changes has been shown.')
            }
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-lg border border-slate-900 bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Icon name="bell-alert" className="w-3 h-3" />
            Create alarms in AWS
          </button>
        ) : (
          <span className="inline-flex items-center gap-2 text-[11px]">
            <span className="text-slate-700 font-medium">
              Write {plan ? plan.to_create.length + plan.to_update.length : 0} alarm(s) to this AWS account?
            </span>
            <button
              type="button"
              onClick={() => run(true)}
              disabled={busy !== null || roleBlocked}
              title={gate.reason ?? undefined}
              className="px-2 py-0.5 rounded border border-rose-300 bg-rose-600 text-white font-semibold hover:bg-rose-700 disabled:opacity-50"
            >
              {busy === 'apply' ? 'Writing…' : 'Yes, create them'}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="px-2 py-0.5 rounded border border-slate-300 bg-white text-slate-700"
            >
              Cancel
            </button>
          </span>
        )}

        {plan && (
          <span
            className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${
              plan.dry_run
                ? 'bg-slate-100 text-slate-600 border-slate-300'
                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
            }`}
            title={
              plan.dry_run
                ? 'Nothing was written to AWS. This is what WOULD happen.'
                : `${plan.applied.length} alarm(s) were written to the account.`
            }
          >
            <Icon name={plan.dry_run ? 'eye' : 'check-circle'} className="w-3 h-3" />
            {plan.dry_run ? 'Dry run — nothing written' : `Applied ${plan.applied.length}`}
          </span>
        )}
      </div>

      {/* WHY BOTH BUTTONS ARE DEAD, ON SCREEN rather than only in their `title=`. A
          tooltip is the reason a user finds AFTER wondering why a control does nothing.
          Rendered only when it applies, so an admin sees nothing here; `role-unknown` and
          `role-insufficient` read differently on purpose. A `div`, never a `<p>` — the
          prose-density gate counts rendered paragraphs. */}
      {gate.reason && (
        <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-[11px] text-amber-900 flex items-start gap-2">
          <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>{gate.reason}</span>
        </div>
      )}

      {error && (
        <p className="mt-2 text-[11px] text-rose-700 font-mono break-words">{error}</p>
      )}

      {plan && (
        <div className="mt-2 space-y-1.5">
          <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-slate-600">
            <span>create <span className="font-mono text-slate-900">{plan.to_create.length}</span></span>
            <span title="Exists with a different threshold, comparison or period — this CHANGES when an existing alarm fires.">
              update <span className="font-mono text-slate-900">{plan.to_update.length}</span>
            </span>
            <span>unchanged <span className="font-mono text-slate-900">{plan.unchanged.length}</span></span>
            <span title="AVA-owned alarms for subjects no longer in this window. Named, never auto-deleted.">
              orphaned <span className="font-mono text-slate-900">{plan.orphaned.length}</span>
            </span>
            <span title="AVA-owned alarms already in the account.">
              existing <span className="font-mono text-slate-900">{plan.existing_ai_alarms}</span>
            </span>
          </div>

          {plan.apply_errors.length > 0 && (
            <div className="rounded border border-rose-200 bg-rose-50 px-2 py-1.5">
              <p className="text-[11px] font-semibold text-rose-900">
                {plan.apply_errors.length} alarm(s) failed to write
              </p>
              <ul className="mt-0.5 text-[10px] font-mono text-rose-700 space-y-0.5">
                {plan.apply_errors.map(e => <li key={e}>{e}</li>)}
              </ul>
              <p className="mt-1 text-[10px] text-rose-800">
                A partial write is a real outcome and is not rolled back — the successes above are
                in the account.
              </p>
            </div>
          )}

          {plan.specs.length > 0 && (
            <details className="text-[11px]">
              <summary className="cursor-pointer text-slate-700 font-medium">
                {plan.specs.length} proposed alarm(s), and what each cannot tell you
              </summary>
              <ul className="mt-1 space-y-1.5">
                {plan.specs.map(s => (
                  <li key={s.name} className="border-l-2 border-slate-200 pl-2">
                    <div className="font-mono text-[10px] text-slate-900 break-all">{s.name}</div>
                    <div className="text-[10px] text-slate-500 font-mono">
                      {s.namespace} / {s.metric_name} · {s.band} at {s.threshold.toLocaleString()}
                      {s.metric_has_no_data && (
                        <span
                          className="ml-1 font-sans text-amber-700"
                          title="This metric has no series in the account, so the alarm would sit in INSUFFICIENT_DATA. Still a usable tripwire, but it is not watching anything today."
                        >
                          no data
                        </span>
                      )}
                    </div>
                    <div className="text-[10px] text-slate-500 leading-relaxed">{s.limitation}</div>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {plan.note && (
            <p className="text-[10px] text-slate-500 leading-relaxed">{plan.note}</p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Per-agent ceilings, and the statement that none of them is enforced.
 *
 * Mounted inside the session view rather than as its own tab: it is a rollup of the SAME
 * span set, so a separate surface would duplicate the read and the reasoning. One extra
 * HTTP call, warm off the cache the session read already filled.
 */
function CeilingPanel({ days }: { days: number }) {
  const [data, setData] = useState<AwsTokenCeilingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    governAgentCoreApi
      .tokenCeilings(days, ROW_LIMIT)
      .then(res => {
        if (!cancelled) {
          setData(res);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setData(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [days]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-3 py-2 border-b border-slate-200/60">
        <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
          <Icon name="shield-check" className="w-4 h-4 text-slate-400" />
          Per-agent ceilings
          {data && (
            <span className="ml-1 text-[11px] font-normal text-slate-400">
              {data.agents_with_ceilings} of {data.rows.length} assessed
            </span>
          )}
        </h3>
      </div>

      {/* The capability statement sits ABOVE the table, because a reader who skips it will
          otherwise read the rows as enforced limits. */}
      {data && !data.enforcement_available && (
        <div className="px-3 py-2 bg-amber-50/70 border-b border-amber-200">
          <p className="text-[11px] text-amber-900 leading-relaxed">
            <span className="font-semibold">These are alerting thresholds, not limits. </span>
            {data.enforcement_note}
          </p>
        </div>
      )}

      {error && (
        <p className="px-3 py-3 text-[11px] text-rose-700 font-mono break-words">{error}</p>
      )}

      {data && data.rows.length === 0 && !error && (
        <p className="px-3 py-3 text-[11px] text-slate-500">
          No agent had measured usage in this window, so there is nothing to assess.
        </p>
      )}

      {data && data.rows.length > 0 && (
        <>
          {data.agents_with_ceilings === 0 && (
            <div className="px-3 py-2 bg-slate-50 border-b border-slate-200">
              <p className="text-[11px] text-slate-600 leading-relaxed">
                <span className="font-semibold">No ceiling is configured for any agent, </span>
                so none has been assessed — which is not the same as all being within budget.
                Set <span className="font-mono">GOVERN_TOKEN_CEILING_DEFAULT</span> and{' '}
                <span className="font-mono">GOVERN_COST_CEILING_USD_DEFAULT</span>, or per-agent
                overrides via <span className="font-mono">GOVERN_TOKEN_CEILINGS</span> /{' '}
                <span className="font-mono">GOVERN_COST_CEILINGS_USD</span>.
              </p>
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 bg-slate-50/70">
                  <th className="px-3 py-2 text-left">Agent</th>
                  <th className="px-3 py-2 text-right">Sessions</th>
                  <th className="px-3 py-2 text-right">Input tokens</th>
                  <th className="px-3 py-2 text-left">Token ceiling</th>
                  <th className="px-3 py-2 text-right">Cost</th>
                  <th className="px-3 py-2 text-left">Cost ceiling</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map(r => (
                  <tr key={r.agent_id} className="border-t border-slate-100">
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-900 break-all">
                      {r.agent_id}
                      {!r.measurement_is_complete && (
                        <span
                          className="ml-1 font-sans text-[10px] text-amber-700 cursor-help"
                          title="Not every session for this agent had complete token coverage, or the span query was truncated. Its measured figures are floors."
                        >
                          floor
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-[11px] text-right font-mono text-slate-700">{r.session_count}</td>
                    <td className="px-3 py-2 text-[11px] text-right font-mono text-slate-700">
                      {r.measured_input_tokens != null ? r.measured_input_tokens.toLocaleString() : UNKNOWN}
                    </td>
                    <td className="px-3 py-2">
                      <CeilingChip
                        status={r.token_status}
                        fraction={r.token_fraction}
                        sound={r.token_claim_is_sound}
                        note={r.token_note}
                      />
                      {r.token_ceiling != null && (
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                          of {r.token_ceiling.toLocaleString()} / {data.window_days}d
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-[11px] text-right font-mono text-slate-700">
                      {formatUsd(r.measured_cost_usd)}
                    </td>
                    <td className="px-3 py-2">
                      <CeilingChip
                        status={r.cost_status}
                        fraction={r.cost_fraction}
                        sound={r.cost_claim_is_sound}
                        note={r.cost_note}
                      />
                      {r.cost_ceiling != null && (
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                          of {formatUsd(r.cost_ceiling)} / {data.window_days}d
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <AlarmActions days={data.window_days} />
          <p className="px-3 py-2 text-[10px] text-slate-400 leading-relaxed border-t border-slate-100">
            Ceilings are configured per DAY and scaled to the {data.window_days}-day window shown.
            A verdict marked <span className="italic">unproven</span> rests on a floor: it means the
            agent has not been SHOWN to exceed its ceiling, not that it is within it. A breach needs
            no such caveat — a floor already over the ceiling can only be exceeded by the real figure.
          </p>
        </>
      )}
    </div>
  );
}

function useFetchPhase() {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const loadedOnce = useRef(false);
  const begin = useCallback(() => {
    if (loadedOnce.current) setRefreshing(true);
    else setLoading(true);
  }, []);
  const end = useCallback(() => {
    loadedOnce.current = true;
    setLoading(false);
    setRefreshing(false);
  }, []);
  return { loading, refreshing, begin, end };
}

function useAgentSessions(days: number) {
  const { loading, refreshing, begin, end } = useFetchPhase();
  const [data, setData] = useState<AwsAgentSessionsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    begin();
    governAgentCoreApi
      .sessions(days, ROW_LIMIT)
      .then(res => {
        if (cancelled) return;
        setData(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Previous sessions are dropped on failure, so an older window's list can never
        // sit on screen looking like the window that was requested.
        setData(null);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) end();
      });
    return () => {
      cancelled = true;
    };
  }, [days, nonce, begin, end]);

  const refresh = useCallback(() => setNonce(n => n + 1), []);
  return { loading, refreshing, data, error, refresh, live: !!data?.live };
}

function SessionRow({
  session,
  expanded,
  onToggle,
}: {
  session: AwsAgentSession;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <tr
        className={`border-t border-slate-100 hover:bg-slate-50/70 cursor-pointer ${expanded ? 'bg-slate-50' : ''}`}
        onClick={onToggle}
      >
        <td className="px-3 py-2 align-top">
          <div className="flex items-start gap-1.5">
            <Icon
              name={expanded ? 'chevron-down' : 'chevron-right'}
              className="w-3 h-3 text-slate-400 mt-1 flex-shrink-0"
            />
            <div className="min-w-0">
              <div className="font-mono text-[11px] text-slate-900 break-all">{session.session_id}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">{formatStamp(session.started_at)}</div>
            </div>
          </div>
        </td>
        <td className="px-3 py-2 align-top text-[11px] text-slate-700">
          {session.agent_ids.length === 0 ? (
            <span className="text-slate-400" title="No span in this session named an agent.">
              {UNKNOWN}
            </span>
          ) : (
            <div className="space-y-0.5">
              {session.agent_ids.map(a => (
                <div key={a} className="font-mono break-all">
                  {a}
                </div>
              ))}
              {session.agent_ids.length > 1 && (
                <div
                  className="text-[10px] text-indigo-700 font-sans cursor-help"
                  title="More than one agent emitted spans in this session — a cross-agent hop. A trace id does survive InvokeAgentRuntime between runtimes."
                >
                  cross-agent hop
                </div>
              )}
            </div>
          )}
        </td>
        <td className="px-3 py-2 align-top text-[11px] text-right font-mono text-slate-700">
          {session.trace_count}
        </td>
        <td className="px-3 py-2 align-top text-[11px] text-right font-mono text-slate-700">
          {session.span_count}
        </td>
        <td className="px-3 py-2 align-top text-[11px] text-right font-mono text-slate-700">
          {formatMs(session.root_latency_ms)}
        </td>
        <td className="px-3 py-2 align-top">
          <TokenCell session={session} />
        </td>
        <td className="px-3 py-2 align-top">
          <CostCell session={session} />
        </td>
        <td className="px-3 py-2 align-top text-[11px]">
          {session.tool_invocations === 0 ? (
            <span className="text-slate-400" title="No execute_tool span in this session. A measured zero.">
              0
            </span>
          ) : (
            <span className="font-mono text-slate-700">
              {session.tool_invocations}
              <span className="text-slate-400"> / {session.tool_names.length} distinct</span>
            </span>
          )}
        </td>
        <td className="px-3 py-2 align-top">
          <div className="flex flex-col items-start gap-1">
            <CrossCheckChip session={session} />
            {session.error_count > 0 && (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-rose-50 text-rose-700 border-rose-300 whitespace-nowrap"
                title="Spans in this session whose OpenTelemetry status reported a failure."
              >
                <Icon name="exclamation-triangle" className="w-3 h-3" />
                {session.error_count} failed
              </span>
            )}
          </div>
        </td>
      </tr>
      {expanded && (
        <tr className="bg-slate-50/60 border-t border-slate-100">
          <td colSpan={9} className="px-3 py-3">
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 mb-1">
                  Tools invoked
                </div>
                {session.tool_names.length === 0 ? (
                  <p className="text-[11px] text-slate-400">
                    None. This session called no declared tool — a measured zero, not a gap.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {session.tool_names.map(t => (
                      <span
                        key={t}
                        className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded border bg-indigo-50 text-indigo-700 border-indigo-200"
                      >
                        <Icon name="wrench-screwdriver" className="w-3 h-3" />
                        {t}
                      </span>
                    ))}
                  </div>
                )}
                <p className="text-[10px] text-slate-400 mt-1.5 leading-relaxed">
                  Distinct tool names, from the <span className="font-mono">execute_tool</span> spans the
                  agent framework emits. The AWS APIs those tools then called are separate spans and are
                  not listed here as tools.
                </p>
              </div>

              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 mb-1">
                  Runtime log stream join
                </div>
                {session.log_stream_prefixes.length === 0 ? (
                  <p className="text-[11px] text-slate-400">
                    No prefix could be built for this session.
                  </p>
                ) : (
                  <ol className="space-y-1">
                    {session.log_stream_prefixes.map((p, i) => (
                      <li key={p} className="font-mono text-[10px] text-slate-600 break-all">
                        <span className="font-sans text-slate-400 mr-1">{i === 0 ? 'modern' : 'legacy'}</span>
                        {p}
                      </li>
                    ))}
                  </ol>
                )}
                <p className="text-[10px] text-slate-400 mt-1.5 leading-relaxed">
                  DescribeLogStreams prefixes, to try in order. The session id is byte-identical to the
                  session segment of the runtime log stream name, which makes this the one join in this
                  telemetry that infers nothing. Two naming formats coexist in the same log group, so
                  both are offered.
                </p>
              </div>
            </div>

            <div className="mt-3 pt-3 border-t border-slate-200 flex flex-wrap gap-x-5 gap-y-1 text-[10px] text-slate-500">
              <span>
                window in this result: <span className="font-mono">{formatStamp(session.started_at)}</span> →{' '}
                <span className="font-mono">{formatStamp(session.ended_at)}</span>
              </span>
              <span>
                model calls: <span className="font-mono">{session.model_call_count}</span>
              </span>
            </div>
            <p className="text-[10px] text-slate-400 mt-1 leading-relaxed">
              Both timestamps describe the spans RETURNED, not the session. A session that began before
              the lookback window is truncated, so the start is a ceiling and the end a floor.
            </p>
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * The limits of this view, stated on the surface rather than in a doc.
 *
 * Kept as a rendered block for the same reason the trace explorer has one: every item here
 * is a question a reader will otherwise answer wrongly from the numbers above.
 */
function WhatThisCannotShow({ data }: { data: AwsAgentSessionsResponse | null }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
        <Icon name="information-circle" className="w-4 h-4 text-slate-400" />
        What this view cannot show
      </h3>
      <ul className="mt-2 space-y-1.5 text-[11px] text-slate-600 leading-relaxed list-disc pl-4">
        <li>
          <span className="font-semibold">The cost column is not billed spend.</span> It is measured
          tokens multiplied by a published rate, which is a different number from what AWS invoices —
          Cost Explorer reports per usage type per day and cannot be read per session at all. Use this
          to compare sessions to each other, not to reconcile a bill. Rates whose source is not
          traceable are labelled <span className="italic">estimated rate</span> per row.
        </li>
        <li>
          <span className="font-semibold">There is no single token total, on purpose.</span> Token counts
          nest — the framework span reports the whole-invocation total and the internal wrapper repeats
          each model call — so summing every span triples the real figure. The summed outbound total and
          the framework's own total are shown separately, with their agreement.
        </li>
        <li>
          <span className="font-semibold">A session is only as complete as the span window.</span> Spans
          outside the lookback window, or past the {ROW_LIMIT}-row span limit, are not here, and a session
          that straddles the edge is partial.{' '}
          {data?.truncated
            ? 'The row limit WAS hit for this read, so at least one session below is incomplete.'
            : 'The row limit was not hit for this read.'}
        </li>
        <li>
          <span className="font-semibold">Spans with no session id are absent.</span>{' '}
          {data == null
            ? 'Unknown for this read.'
            : data.spans_without_session === 0
              ? 'None in this read — every span returned carried a session id.'
              : `${data.spans_without_session} span(s) in this read carried none. They are excluded here and still visible in the trace explorer.`}{' '}
          They are never grouped together, because an empty session key would join unrelated spans into
          one fictitious session.
        </li>
        <li>
          <span className="font-semibold">An agent that emits no spans has no sessions here.</span> An
          uninstrumented runtime is invisible to this view, which is not the same as an idle one.
        </li>
      </ul>
    </div>
  );
}

/**
 * `embedded` swaps page chrome for a section header so this can be a tab of an Audit &
 * Incidents workspace as well as its own route. WRAPPER ONLY — the lookback selector stays
 * in `actions`, which `AuditEmbedLayout` keeps, because a session list silently pinned to
 * one window is worse than one that says which window it shows.
 */
export default function AgentSessionExplorer({ embedded = false }: { embedded?: boolean } = {}) {
  const Shell = embedded ? AuditEmbedLayout : GovernPageLayout;
  const [days, setDays] = useState<number>(WINDOW_DEFAULT);
  const { loading, refreshing, data, error, refresh, live } = useAgentSessions(days);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const sessions = data?.sessions ?? [];

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      s =>
        s.session_id.toLowerCase().includes(q) ||
        s.agent_ids.some(a => a.toLowerCase().includes(q)) ||
        s.tool_names.some(t => t.toLowerCase().includes(q)),
    );
  }, [sessions, search]);

  /**
   * Fleet totals over the RETURNED sessions, labelled as such on every tile.
   *
   * `model_input_tokens` is summed across sessions, which is safe in a way summing across
   * SPANS is not: the per-session figure is already one layer. Sessions whose figure is a
   * floor are counted so the fleet figure can say it is a floor too, rather than quietly
   * inheriting the caveat.
   */
  const totals = useMemo(() => {
    let inTokens: number | null = null;
    let reporting = 0;
    let modelCalls = 0;
    let floors = 0;
    let disagreements = 0;
    let tools = 0;
    let usd: number | null = null;
    let costFloors = 0;
    let anyEstimatedRate = false;
    const unpriced = new Set<string>();
    for (const s of sessions) {
      if (s.model_input_tokens != null) inTokens = (inTokens ?? 0) + s.model_input_tokens;
      reporting += s.spans_reporting_tokens;
      modelCalls += s.model_call_count;
      if (!tokenCoverageIsComplete(s)) floors += 1;
      if (s.token_totals_agree === false) disagreements += 1;
      tools += s.tool_invocations;
      if (s.estimated_cost_usd != null) usd = (usd ?? 0) + s.estimated_cost_usd;
      if (s.cost_is_floor) costFloors += 1;
      if (s.estimated_cost_usd != null && s.cost_rate_provenance !== 'verified') {
        anyEstimatedRate = true;
      }
      for (const m of s.unpriced_model_ids) unpriced.add(m);
    }
    return {
      inTokens, reporting, modelCalls, floors, disagreements, tools,
      usd, costFloors, anyEstimatedRate, unpriced: [...unpriced].sort(),
    };
  }, [sessions]);

  const badge = loading ? (
    <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
      <Icon name="spinner" className="w-3 h-3 animate-spin" />
      Rolling up sessions
    </span>
  ) : !data ? (
    <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-rose-50 text-rose-700 border border-rose-200">
      <Icon name="exclamation-triangle" className="w-3 h-3" />
      No read
    </span>
  ) : (
    <LiveDataBadge
      source={data.source || 'CloudWatch Logs Insights'}
      detail={`${sessions.length} session(s) rolled up from ${data.spans_considered} span(s) read over ${data.window_days} day(s). No additional AWS call: the same span set the trace explorer reads.`}
      live={live}
    />
  );

  const actions = (
    <div className="flex items-center gap-2">
      <div className="flex rounded-lg border border-slate-200 bg-white overflow-hidden">
        {WINDOW_OPTIONS.map(opt => (
          <button
            key={opt}
            type="button"
            onClick={() => setDays(opt)}
            className={`px-2.5 py-1 text-[11px] font-medium transition-colors ${
              days === opt ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50'
            }`}
          >
            {opt}d
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={refresh}
        disabled={loading || refreshing}
        // A READ, deliberately open to every role. The ADMIN gate in this file guards the
        // three alarm-CREATION controls; this one only re-reads sessions. `data-viewer-ok`
        // is what lets the RBAC census require the blocker on every OTHER disabled control
        // here — without it, "at least one control is gated" was satisfied by the siblings
        // while the primary alarm button's blocker could be dropped unnoticed.
        data-viewer-ok="re-reads sessions; no write"
        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50"
      >
        <Icon name={refreshing ? 'spinner' : 'arrow-path'} className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
        Re-read
      </button>
    </div>
  );

  return (
    <Shell
      title="Agent Session Explorer"
      description="One AgentCore runtime session per row, rolled up from its spans: which agents it reached, which tools it invoked, how long its root span ran, and the token usage its model calls actually reported. Groups the same span set the Agent Trace Explorer reads, so it issues no additional AWS call."
      backPath="/govern/audit"
      backLabel="Audit & Incidents"
      badge={badge}
      actions={actions}
    >
      <div className="space-y-4">
        {error && (
          <div className="bg-rose-50 border border-rose-200 rounded-xl p-3">
            <div className="flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-600 mt-0.5 flex-shrink-0" />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-rose-900">The session read did not land</p>
                <p className="text-[11px] text-rose-700 mt-0.5 font-mono break-words">{error}</p>
                <p className="text-[11px] text-rose-700 mt-1">
                  Nothing below is shown from an earlier window — the list is cleared on failure rather
                  than left looking current.
                </p>
              </div>
            </div>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <StatCard
            label="Sessions returned"
            value={loading ? UNKNOWN : sessions.length}
            sub={data ? `from ${data.spans_considered} span(s) in ${data.window_days}d` : 'not read'}
          />
          <StatCard
            label="Input tokens (summed)"
            value={loading ? UNKNOWN : totals.inTokens != null ? totals.inTokens.toLocaleString() : UNKNOWN}
            sub={
              totals.inTokens == null
                ? 'no session reported a token count'
                : totals.floors > 0
                  ? `a FLOOR — ${totals.floors} session(s) have partial coverage`
                  : `${totals.reporting}/${totals.modelCalls} model calls reported`
            }
          />
          <StatCard
            label="Token cost (tokens × rate)"
            value={loading ? UNKNOWN : formatUsd(totals.usd)}
            sub={
              totals.usd == null
                ? 'nothing priceable in this window'
                : totals.unpriced.length > 0
                  ? `omits ${totals.unpriced.length} unpriced model(s) — incomplete`
                  : totals.costFloors > 0
                    ? `a FLOOR — ${totals.costFloors} session(s) understate`
                    : totals.anyEstimatedRate
                      ? 'estimated — some rates not AWS-published'
                      : 'all rates traced to the AWS Price List API'
            }
          />
          <StatCard
            label="Tool invocations"
            value={loading ? UNKNOWN : totals.tools}
            sub="execute_tool spans across the returned sessions"
          />
          <StatCard
            label="Totals disagreeing"
            value={loading ? UNKNOWN : totals.disagreements}
            sub={
              totals.disagreements === 0
                ? 'every comparable session cross-checked'
                : 'summed vs framework total differ — read as floors'
            }
          />
        </div>

        {data?.note && (
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-3">
            <p className="text-[11px] text-slate-600 leading-relaxed">
              <span className="font-semibold text-slate-700">Read provenance: </span>
              {data.note}
            </p>
          </div>
        )}

        {!loading && data && sessions.length === 0 && (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
            <h3 className="text-sm font-semibold text-slate-900">No sessions in this window</h3>
            <p className="text-[11px] text-slate-600 mt-1 leading-relaxed">
              {data.window_queried
                ? `The span query completed over every span log group and returned ${data.spans_considered} span(s), of which none carried a session id that could be grouped. For this window that is a measured absence.`
                : 'The span query did NOT complete over every window and log group, so this empty list measures nothing at all. It must not be read as "no agent activity".'}
            </p>
            <Link
              to="/govern/audit/traces"
              className="inline-flex items-center gap-1.5 mt-3 text-[11px] font-medium text-slate-700 hover:text-slate-900"
            >
              <Icon name="share" className="w-3 h-3" />
              Open the Agent Trace Explorer on the same span set
            </Link>
          </div>
        )}

        {sessions.length > 0 && (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            <div className="px-3 py-2 border-b border-slate-200/60 flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Sessions
                <span className="ml-1.5 text-[11px] font-normal text-slate-400">
                  {filtered.length === sessions.length
                    ? `${sessions.length}`
                    : `${filtered.length} of ${sessions.length}`}
                </span>
              </h3>
              <input
                type="search"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Filter by session, agent or tool"
                className="px-2 py-1 text-[11px] rounded-lg border border-slate-200 bg-white text-slate-700 placeholder:text-slate-400 w-56"
              />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 bg-slate-50/70">
                    <th className="px-3 py-2 text-left">Session</th>
                    <th className="px-3 py-2 text-left">Agent</th>
                    <th className="px-3 py-2 text-right">Traces</th>
                    <th className="px-3 py-2 text-right">Spans</th>
                    <th
                      className="px-3 py-2 text-right cursor-help"
                      title="Duration of the longest ROOT span. Child latencies are never summed — children run inside their parents, so a sum would exceed real elapsed time."
                    >
                      Root latency
                    </th>
                    <th className="px-3 py-2 text-left">Tokens (measured)</th>
                    <th
                      className="px-3 py-2 text-left cursor-help"
                      title="Measured tokens priced through the backend's rate table. This is NOT billed spend — Cost Explorer is a separate, coarser number."
                    >
                      Cost (tokens x rate)
                    </th>
                    <th className="px-3 py-2 text-left">Tools</th>
                    <th className="px-3 py-2 text-left">Checks</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(s => (
                    <SessionRow
                      key={s.session_id}
                      session={s}
                      expanded={expanded === s.session_id}
                      onToggle={() => setExpanded(expanded === s.session_id ? null : s.session_id)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            {filtered.length === 0 && (
              <p className="px-3 py-4 text-[11px] text-slate-500">
                No session matches that filter. {sessions.length} session(s) were returned.
              </p>
            )}
          </div>
        )}

        <CeilingPanel days={days} />

        <WhatThisCannotShow data={data} />
      </div>
    </Shell>
  );
}

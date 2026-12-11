/**
 * What the promotion-readiness POLICY decided for one use case, and what enforcement would
 * have cost.
 *
 * THE POLICY IS ADVISORY. Every row here is a decision that was computed and NOT enforced -
 * the operator's standing instruction is "we don't want to block anything now, but we want
 * to be able to via policy later". So this panel's job is not to show refusals; it is to
 * show what refusals WOULD have happened, before anybody turns them on.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * FOUR STATES, AND TWO OF THEM PRODUCE AN EMPTY LIST
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 *   measured && records.length === 0   A FINDING: the log answered and no transition of this
 *                                      use case has ever been evaluated. Nothing is wrong
 *                                      with the read.
 *   measured && records.length > 0     The history, newest first.
 *   !measured                          UNKNOWN. The empty list is the absence of a
 *                                      MEASUREMENT, not the absence of decisions, and must
 *                                      never be drawn as "no decisions recorded".
 *   truncated === true                 The history is CAPPED. Every count derived from it is
 *                                      a FLOOR, including the counterfactual's.
 *
 * This repo shipped the first two as byte-identical once, on `GET
 * /govern/enforcement/decisions` - a failed read and an empty audit trail returning the same
 * bytes, on the enforcement trail, which is the worst possible place for that ambiguity. The
 * backend now separates them with `decisions_measured`; this panel is the other half,
 * because an unread log drawn as "clean" is the same false assurance one layer up.
 *
 * ── `would_refuse` IS NEVER RENDERED ALONE ───────────────────────────────────────────────
 * `refusals_resting_on_unreadable_signals` sits beside it UNCONDITIONALLY, not only when
 * non-zero. A candidate that refuses 40 of 50 promotions looks strict; if 38 of those
 * refusals come from signals AVA could not READ, it is not strict, it is broken - and
 * enabling it would teach operators that the override is the normal path, which is how a
 * control becomes decoration. The qualifier is the number that distinguishes those two
 * readings, so hiding it when zero would be hiding it exactly when the reader has learned to
 * stop looking.
 *
 * ── THE COUNTERFACTUAL IS A READ ─────────────────────────────────────────────────────────
 * It is a POST only because the candidate policy is a structured body. Nothing is written,
 * the shipped policy is not modified, and the button says so. It is OPERATOR-gated
 * server-side, so offering it to a VIEWER buys a 403 instead of an answer - the role is
 * checked here before the control is drawn, and the blocker sentence is rendered rather than
 * the control being silently absent.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  useCasePortfolioApi,
  type CounterfactualReport,
  type PromotionDecisionLog,
  type PromotionDecisionRecord,
} from '../../../api/client';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import type { RoleGate } from '../rbacGate';

/** Disposition -> how it is drawn. Total over the three the backend can emit. */
const DISPOSITION: Record<
  'allow' | 'pause' | 'deny',
  { label: string; icon: IconName; cls: string }
> = {
  allow: { label: 'Allowed', icon: 'check-circle', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  pause: { label: 'Paused', icon: 'hand-raised', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  deny: { label: 'Refused', icon: 'no-symbol', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
};

function Pill({ disposition }: { disposition: 'allow' | 'pause' | 'deny' }) {
  const d = DISPOSITION[disposition];
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border ${d.cls}`}
    >
      <Icon name={d.icon} className="w-3 h-3" />
      {d.label}
    </span>
  );
}

function Row({ record }: { record: PromotionDecisionRecord }) {
  const notEvaluated = record.requirements_not_evaluated.length;
  return (
    <li className="py-2 border-b border-slate-100 last:border-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-slate-900">
            {record.from_stage ?? 'entry'} <Icon name="arrow-right" className="w-3 h-3 inline mx-0.5" />{' '}
            <span className="font-medium">{record.to_stage}</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5 truncate" title={record.matched_by}>
            {record.matched_by}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <Pill disposition={record.disposition} />
          {/* ADVISORY: this is what enforcement WOULD have done, not what happened. */}
          {record.would_block && (
            <span className="text-[10px] text-rose-600" title="This transition was ALLOWED. Enforcement would have refused it.">
              would block
            </span>
          )}
          {record.allowed_on_unreadable_signal && (
            <span
              className="inline-flex items-center gap-1 text-[10px] text-amber-700"
              title="At least one requirement could not be READ. The gate was allowed on an unreadable signal - fail-open, counted here so it is not silent."
            >
              <Icon name="eye-slash" className="w-3 h-3" />
              unreadable signal
            </span>
          )}
        </div>
      </div>
      {notEvaluated > 0 && (
        <div
          className="text-[10px] text-amber-700 mt-1"
          title={record.requirements_not_evaluated.join(', ')}
        >
          {notEvaluated} requirement{notEvaluated === 1 ? '' : 's'} the gate declares were NOT
          evaluated: {record.requirements_not_evaluated.join(', ')}
        </div>
      )}
    </li>
  );
}

/**
 * THE FOUR LOG STATES. Exported and PURE so a gate can reach them.
 *
 * `renderToStaticMarkup` does not run `useEffect`, so a test pointed at the panel itself
 * would only ever grade the "Reading the decision log…" line - it could never see any of the
 * states below. Taking the log as a prop is what makes them gradeable, and it is the same
 * split `UseCaseConditionsPanel` made for the same reason.
 *
 * THE TWO THAT MUST NEVER COLLAPSE are `!measured` and `measured && empty`. Both render no
 * rows. One means "we could not read the log"; the other means "nothing has been evaluated",
 * which is a FINDING about this use case and not about the read. Drawing the first as the
 * second publishes a clean history over an estate nobody looked at.
 */
export function DecisionLogBody({ log }: { log: PromotionDecisionLog | null }) {
  if (log === null) {
    return <p className="text-xs text-slate-400">Reading the decision log…</p>;
  }
  if (log.decisions_measured !== true) {
    return (
      <div className="flex items-start gap-2 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-2.5">
        <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
        <span>
          <span className="font-medium text-slate-900">Not measured.</span>{' '}
          {log.note ??
            'The decision log could not be read, so whether any promotion has been evaluated is unknown.'}{' '}
          This is not a statement that no decision exists.
        </span>
      </div>
    );
  }
  if (log.records.length === 0) {
    return (
      <div className="flex items-start gap-2 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-2.5">
        <Icon name="clock" className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
        <span>
          <span className="font-medium text-slate-900">No transition evaluated yet.</span> The
          log was read successfully and holds nothing for this use case — the policy has not
          seen a promotion of it.
        </span>
      </div>
    );
  }
  return (
    <>
      {log.truncated === true && (
        <div className="flex items-start gap-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2 mb-2">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>
            History is <span className="font-medium">capped</span>. Any count below is a floor,
            not a total.
          </span>
        </div>
      )}
      <ul className="mb-3">
        {log.records.map((r) => (
          <Row key={r.decision_id} record={r} />
        ))}
      </ul>
    </>
  );
}

/**
 * The counterfactual totals. Exported and PURE for the same reason as `DecisionLogBody`.
 *
 * `refusals_resting_on_unreadable_signals` is rendered UNCONDITIONALLY beside
 * `would_refuse` - see the file header. Showing it only when non-zero would hide it exactly
 * when a reader has learned to stop looking for it.
 */
export function CounterfactualSummary({ report }: { report: CounterfactualReport }) {
  return (
    <div className="mt-2 text-xs text-slate-700 space-y-1">
      {!report.decisions_measured && (
        <p className="text-[11px] text-amber-700">
          Computed over an <span className="font-medium">unmeasured</span> history, so these
          totals are not a measurement.
        </p>
      )}
      {report.truncated === true && (
        <p className="text-[11px] text-amber-700">
          Computed over a <span className="font-medium">capped</span> history — these totals
          are floors.
        </p>
      )}
      <p>
        {report.in_scope} of {report.considered} recorded decision
        {report.considered === 1 ? '' : 's'} were in policy scope.
      </p>
      <p>
        Under the current policy: <span className="font-medium">{report.would_allow}</span>{' '}
        allowed, <span className="font-medium">{report.would_pause}</span> paused,{' '}
        <span className="font-medium">{report.would_refuse}</span> refused.
      </p>
      <p
        className={
          report.refusals_resting_on_unreadable_signals > 0
            ? 'text-amber-700'
            : 'text-slate-500'
        }
      >
        {report.refusals_resting_on_unreadable_signals} of {report.would_refuse} refusal
        {report.would_refuse === 1 ? '' : 's'} rest on a signal AVA could not read.
      </p>
    </div>
  );
}

export default function UseCasePromotionDecisionsPanel({
  useCaseId,
  gate,
}: {
  useCaseId: string;
  /**
   * THE WHOLE GATE OBJECT, NOT `gate.allowed`, and the distinction is a recorded lesson from
   * `UseCaseConditionsPanel` in this directory: passing the boolean "would satisfy a census
   * while the blocker sentence - the only thing that tells a read-only user why the control
   * is dead - never reaches the component that renders it".
   *
   * It also preserves a THIRD state. `roleGate` returns `blocker: 'role-unknown'` when the
   * identity read FAILED, which is not the same as read-only permission: a boolean collapses
   * "you may not" and "we could not tell whether you may" into one answer, and only the
   * first is about the user. The `reason` string differs per blocker and is rendered
   * verbatim rather than paraphrased here.
   *
   * Passed in rather than read locally so the detail page's single identity read serves both
   * its transition control and this one.
   */
  gate: RoleGate;
}) {
  const [log, setLog] = useState<PromotionDecisionLog | null>(null);
  const [report, setReport] = useState<CounterfactualReport | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setLog(await useCasePortfolioApi.promotionDecisions(useCaseId));
    } catch {
      // A thrown request is NOT an empty log. Synthesise the unmeasured state rather than
      // leaving `log` null, so the render path cannot mistake a failure for "nothing yet".
      setLog({
        records: [],
        decisions_measured: false,
        live: false,
        source: 'promotion-decision-log',
        note: 'The decision log request failed, so whether any decision exists is unknown.',
        truncated: null,
      });
    }
  }, [useCaseId]);

  useEffect(() => {
    void load();
  }, [load]);

  const runCounterfactual = useCallback(async () => {
    setRunning(true);
    setError(null);
    try {
      // No candidate policy: replays the SHIPPED policy, which answers "what is the current
      // policy doing?" - the honest first question while nothing is enforced.
      setReport(await useCasePortfolioApi.promotionCounterfactual({ use_case_id: useCaseId }));
    } catch {
      setError('The counterfactual could not be computed, so no cost estimate is available.');
    } finally {
      setRunning(false);
    }
  }, [useCaseId]);

  // Gates the counterfactual button: scoring an UNREAD history answers nothing, so the
  // control is disabled rather than offered and then disclaimed.
  const measured = log?.decisions_measured === true;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="flex items-center justify-between gap-2 mb-1">
        <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
          <Icon name="scale" className="w-4 h-4 text-slate-400" />
          Promotion readiness decisions
        </h3>
        <LiveDataBadge
          source={log?.source}
          live={log ? log.live : undefined}
          detail={log?.note ?? undefined}
        />
      </div>

      <p className="text-[11px] text-slate-500 mb-3">
        The readiness policy is <span className="font-medium">advisory</span>: every decision
        below was computed and <span className="font-medium">not enforced</span>. “Would
        block” is what enforcement would have done.
      </p>

      <DecisionLogBody log={log} />

      {/* ── the counterfactual ────────────────────────────────────────────────────────── */}
      <div className="mt-3 pt-3 border-t border-slate-200/60">
        {!gate.allowed ? (
          /* THE GATE'S OWN REASON, verbatim. It differs by blocker: `role-unknown` says the
             identity read FAILED and that unknown is not permission, which is a different
             message from read-only and must not be flattened into one. */
          <p
            className="text-[11px] text-slate-500"
            data-blocker={gate.blocker}
          >
            {gate.reason}
          </p>
        ) : (
          <>
            <button
              type="button"
              onClick={() => void runCounterfactual()}
              disabled={running || !measured}
              className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
              title="Replays the recorded history against the CURRENT policy. Reads only - nothing is written and the policy is not changed."
            >
              <Icon name="beaker" className="w-3.5 h-3.5" />
              {running ? 'Scoring…' : 'Score the current policy against this history'}
            </button>
            <p className="text-[10px] text-slate-400 mt-1">
              Read-only. Nothing is written and the active policy is not modified.
            </p>
          </>
        )}

        {error && <p className="text-[11px] text-rose-600 mt-2">{error}</p>}

        {report && <CounterfactualSummary report={report} />}
      </div>
    </div>
  );
}

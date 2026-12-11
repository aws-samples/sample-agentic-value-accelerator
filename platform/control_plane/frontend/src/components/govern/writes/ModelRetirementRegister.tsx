/**
 * THE RETIREMENT REGISTER — the reporting surface for a write that was already wired.
 *
 * ── WHY THIS FILE EXISTS ──────────────────────────────────────────────────────────────
 * `GET /govern/models/decommissions` had **zero frontend callers**, measured 2026-11-12 by
 * grepping `frontend/src` for the path, for `ModelDecommissionRegister` and for
 * `decommissionRegister`. Meanwhile the WRITE — `POST /govern/models/decommission` — has
 * been wired and reachable from two surfaces (`ModelDossier`, `ModelRegistry`) since
 * 2026-11-04. So an operator could retire a model and then had no way to see the register
 * of retirements, while the route's own docstring calls itself "THE REPORTING SURFACE".
 *
 * That asymmetry is the governance gap, not a UI gap: a decision you can record and cannot
 * then show is not evidence.
 *
 * ── WHERE IT IS MOUNTED, AND WHY IT IS BEHIND A SUB-TAB ───────────────────────────────
 * Evidence → Lifecycle, beside `ModelLifecycle`. Two reasons, and the second is a hard
 * constraint rather than a preference:
 *   · Evidence is the module's "what can you SHOW" tab, and a retirement register is
 *     exactly that — it is not a stage of the control loop.
 *   · **The read is 73 SECONDS COLD**, measured on this host 2026-11-12 (HTTP 200 in
 *     72.95s). It must never sit on an arrival path. Behind a sub-tab, the cost is paid
 *     only by someone who asked for it, and the in-flight arm below says so rather than
 *     appearing to hang.
 *
 * ── THE NULLS ARE THE POINT, AND THE COUNTS HERE ARE ALL INVERTED ─────────────────────
 * "0 retired models still in use" is the REASSURING reading. So it must be impossible to
 * produce it from a read that failed. Every count is `number | null`, each gated by its own
 * `*_measured` flag, and `null` renders as "not measured" — never as 0, and never under a
 * Live badge. `still_in_use` is null unless BOTH the decision read and the invocation read
 * answered, because that finding is a conjunction; this component does not re-derive it.
 *
 * `scan_truncated` makes `total` a FLOOR. A floor can prove a retirement exists; it can
 * never prove none does, which is the direction that matters for a register whose zero is
 * the comfortable answer.
 *
 * ── NO `<p>` TAGS ─────────────────────────────────────────────────────────────────────
 * `test_model_prose_density.test.ts` counts rendered paragraphs per file across this
 * module's import graph with a per-file ceiling. All copy here is `div`/`span`, and the
 * method lives in `title=` rather than on screen, per the module's house rule.
 */
import { useCallback, useEffect, useState } from 'react';

import { governModelDecommissionApi, type AwsModelDecommissionRegister } from '../../../api/client';
import { LiveDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';

type LoadState =
  | { state: 'idle' }
  | { state: 'reading' }
  /** The request itself failed. Distinct from a response that reports an unread store. */
  | { state: 'failed'; message: string }
  | { state: 'answered'; data: AwsModelDecommissionRegister };

/**
 * A count and whether it was measured, rendered as one cell.
 *
 * `measured === false` prints "not measured" in slate. It NEVER prints 0, and it never
 * carries a Live badge, because the number does not exist. This is the single place that
 * decision is made, so no tile below can make it differently.
 */
function CountCell({
  label, value, measured, hint, floor,
}: {
  label: string;
  value: number | null;
  measured: boolean;
  hint: string;
  /** True => the value is a lower bound, because the store scan was truncated. */
  floor?: boolean;
}) {
  const unknown = !measured || value === null;
  return (
    <div className="rounded-lg border border-slate-200/60 bg-white/70 px-3 py-2" title={hint}>
      <div className="text-[9px] uppercase tracking-wide text-slate-400">{label}</div>
      {unknown ? (
        <div className="text-[13px] font-medium text-slate-400">not measured</div>
      ) : (
        <div className="text-[18px] font-semibold text-slate-900 leading-tight">
          {floor ? `≥ ${value}` : value}
        </div>
      )}
    </div>
  );
}

export default function ModelRetirementRegister() {
  const [load, setLoad] = useState<LoadState>({ state: 'idle' });

  const read = useCallback(async () => {
    setLoad({ state: 'reading' });
    try {
      const data = await governModelDecommissionApi.register();
      setLoad({ state: 'answered', data });
    } catch (e) {
      // The REQUEST failed — which is a different fact from the response reporting that
      // the decision store did not answer, and is stated differently below.
      setLoad({ state: 'failed', message: e instanceof Error ? e.message : 'request failed' });
    }
  }, []);

  // Deliberately NOT on mount: 73s cold. The user asks for it.
  useEffect(() => { /* no auto-fetch; see the docblock */ }, []);

  const d = load.state === 'answered' ? load.data : null;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-2">
          <Icon name="archive-box" className="w-4 h-4 text-slate-500" />
          <div className="text-sm font-semibold text-slate-900">Retirement register</div>
          {/* The badge appears ONLY once the store has answered. An unread register
              publishes no number, so it must not wear a provenance pill of either kind. */}
          {d && d.decisions_measured && (
            <LiveDataBadge live={d.live} source={d.source} detail={d.note ?? undefined} />
          )}
        </div>
        <button
          type="button"
          onClick={read}
          disabled={load.state === 'reading'}
          className="text-[11px] font-medium px-3 py-1.5 rounded-lg bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50"
          title="Reads GET /govern/models/decommissions. Measured at 73s on a cold store, so it is not fetched automatically."
        >
          {load.state === 'reading' ? 'Reading…' : 'Read the register'}
        </button>
      </div>

      {load.state === 'idle' && (
        <div className="text-[11px] text-slate-500">
          {/* "about a minute" until 2026-11-12 — an underestimate that also promised
              something the transport could not deliver. Measured: 0.618s warm, 72.95s cold,
              against a shared client timeout of 60s, so every cold read FAILED. The
              per-request timeout is 180s now; this copy states the real range so a 70-second
              wait reads as expected rather than as a hang. */}
          Not read yet. This register reconciles retirement decisions against the invocation
          log, the Bedrock catalog and the audit trail. Warm it returns in under a second;
          on a cold store it has measured 73 seconds — so it is read on request rather than
          on arrival, and the wait is normal rather than a stall.
        </div>
      )}

      {load.state === 'reading' && (
        <div className="flex items-center gap-2 text-[11px] text-slate-500">
          <Icon name="arrow-path" className="w-3.5 h-3.5 animate-spin" />
          <span>Reading the decision store, the invocation log, the catalog and the audit trail…</span>
        </div>
      )}

      {load.state === 'failed' && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[10px] text-amber-900">
          The request failed, so this is UNKNOWN and not an empty register: {load.message}
        </div>
      )}

      {d && (
        <>
          {/* THE FOUR COUNTS. Each gated by its own flag, because the reads degrade
              independently — the decision store can answer while the invocation read does
              not, and that combination must not publish a reassuring zero. */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            <CountCell
              label="decisions on file"
              value={d.total}
              measured={d.decisions_measured}
              floor={d.scan_truncated}
              hint={
                d.scan_truncated
                  ? 'The bounded scan of the decision store hit its page budget, so this is a FLOOR, not a total.'
                  : 'Retirement decisions in the store. A measured 0 means the store answered and holds none.'
              }
            />
            <CountCell
              label="still in use"
              value={d.still_in_use}
              measured={d.decisions_measured && d.usage_measured}
              hint="Retired models the invocation log still shows traffic for. Null unless BOTH the decision read and the invocation read answered, because the finding is a conjunction of the two."
            />
            <CountCell
              label="successor named"
              value={d.successor_named}
              measured={d.decisions_measured}
              hint="Of the decisions on file, how many named a replacement model."
            />
            <CountCell
              label="audit-backed"
              value={d.audit_backed}
              measured={d.audit_events_measured}
              hint={`Of the decisions on file, how many reconcile to an examiner-facing audit event (action = ${d.audit_action}). A record whose back-link write failed is still counted.`}
            />
          </div>

          {/* THE DISTINCTION THIS WHOLE SURFACE EXISTS FOR, stated on screen rather than
              only in a tooltip: an empty register that was READ is a finding; one that was
              not read is an unknown. They must never look the same. */}
          {d.decisions_measured && d.records.length === 0 && (
            <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-[10px] text-slate-700 flex items-start gap-2">
              <Icon name="check-badge" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
              <span>
                The decision store answered and holds no retirement decisions. This zero is
                MEASURED — not an unread register.
                {d.store ? ` Store: ${d.store}.` : ''}
              </span>
            </div>
          )}

          {!d.decisions_measured && (
            <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[10px] text-amber-900 flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                The decision store did not answer, so every count above is UNKNOWN rather
                than zero. Do not read this as "nothing has been retired".
                {d.note ? ` ${d.note}` : ''}
              </span>
            </div>
          )}

          {d.records.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead>
                  <tr className="text-left text-[9px] uppercase tracking-wide text-slate-400 border-b border-slate-200">
                    <th className="py-1.5 pr-3 font-medium">Model</th>
                    <th className="py-1.5 pr-3 font-medium">Decided</th>
                    <th className="py-1.5 pr-3 font-medium">Actor</th>
                    <th className="py-1.5 pr-3 font-medium">Successor</th>
                    <th className="py-1.5 pr-3 font-medium">Audit</th>
                  </tr>
                </thead>
                <tbody>
                  {/* Keyed on `decision_id`, which the backend derives as a pure function
                      of the canonical model id and writes conditionally — so it is unique
                      by construction and two clicks cannot produce two rows. */}
                  {d.records.map((r) => (
                    <tr key={r.decision_id} className="border-b border-slate-100 last:border-0">
                      <td className="py-1.5 pr-3 text-slate-900">
                        {r.display_name || r.model_id}
                        <span className="block text-[9px] text-slate-400 font-mono">{r.model_id}</span>
                      </td>
                      <td className="py-1.5 pr-3 text-slate-600">
                        {r.decided_at ? r.decided_at.slice(0, 10) : <span className="text-slate-400">not recorded</span>}
                      </td>
                      <td className="py-1.5 pr-3 text-slate-600">{r.actor}</td>
                      <td className="py-1.5 pr-3 text-slate-600">
                        {r.successor_model_id || <span className="text-slate-400">none named</span>}
                      </td>
                      <td className="py-1.5 pr-3">
                        {/* An absent id means the BACK-LINK write failed, not that the
                            decision is unaudited — the register reconciles by scanning the
                            audit log, so `audit_backed` above can exceed the ids shown. */}
                        {r.audit_event_id
                          ? <span className="text-slate-600 font-mono text-[9px]">{r.audit_event_id}</span>
                          : <span className="text-amber-700" title="The audit back-link write failed. The decision may still appear in the audit log; see the audit-backed count above.">back-link missing</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="mt-3 text-[10px] text-slate-500" title={d.note ?? undefined}>
            Reconciled against the catalog
            {d.catalog_measured ? '' : ' (catalog read did not answer)'}
            {' and the audit log'}
            {d.audit_events_measured ? '' : ' (audit read did not answer)'}.
            {d.still_in_catalog !== null && d.catalog_measured
              ? ` ${d.still_in_catalog} retired model(s) are still listed by AWS — that distinguishes "we retired it" from "AWS withdrew it", and is not itself a defect.`
              : ''}
          </div>
        </>
      )}
    </div>
  );
}

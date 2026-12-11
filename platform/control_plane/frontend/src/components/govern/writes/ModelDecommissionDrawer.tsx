/**
 * ModelDecommissionDrawer — record OUR decision to retire a model.
 *
 * `POST /api/v1/govern/models/decommission`. The first write path in the model module, and
 * the sequence is PLAN then REVIEW then CONFIRM then APPLY, with the plan arm as the only
 * thing a page load can reach.
 *
 * ═══════════════════════════ WHY THIS ACTION LIVES ON THE DOSSIER ══════════════════════
 *
 * The dossier is where ONE model is inspected: eight sections over four independent reads,
 * each badged with its own provenance. The two facts that decide whether a retirement is
 * safe are both on that screen already — whether anything still invokes the model, and
 * whether anything still DEPENDS on it — and for a retirement an unread dependency list
 * and a measured-empty one are the difference between "do not touch this" and "safe".
 *
 * It is deliberately NOT on a list row. A list offers the act next to 130 neighbours at
 * one click, and the store is append-only with no reinstate path, so the one surface that
 * makes you look at the model first is the right one.
 *
 * ══════════════════════════ A URL MAY PRESELECT, A URL MAY NEVER ACT ═══════════════════
 *
 * `?model=` chooses WHICH dossier renders, and this drawer takes that id as its subject.
 * That is a preselection. Nothing else about this write is reachable from a URL: `open` is
 * local React state set by a click, the reason is typed, the confirmation is typed, and
 * the apply call is made by one `onClick` that `applyGate` guards. There is no effect in
 * this file that reads a search parameter, and no code path by which a link could fill in
 * the reason or the confirmation. Same rule and same reasoning as `ActOnAgentLink`, where
 * a forged confirmation would be byte-identical to a real one so the UI is the only place
 * it can be held.
 *
 * ══════════════════════════════ ZERO PARAGRAPH TAGS ════════════════════════════════════
 *
 * Capped at 0 by `src/tests/test_model_prose_density.test.ts`, which also caps the module
 * total — a new file is exactly how that total gets sidestepped, so this one was enrolled
 * in the same change that created it. Every sentence here comes from `modelWriteDerive.ts`
 * or sits in a `title=`.
 *
 * Gated by src/tests/test_model_write_derive.test.ts.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  governModelDecommissionApi,
  userApi,
  type ModelDecommissionRequestBody,
  type ModelDecommissionResult,
} from '../../../api/client';
import Drawer from '../Drawer';
import { Icon } from '../icons';
import { settleRead, type ReadFailure } from '../operations/readFailure';
import WritePlanReview from './WritePlanReview';
import {
  NOT_MEASURED,
  applyGate,
  confirmSatisfied,
  decommissionContextRows,
  decommissionKey,
  planGate,
  reasonState,
  writeStage,
  type Held,
} from './modelWriteDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm';

export interface ModelDecommissionDrawerProps {
  open: boolean;
  onClose: () => void;
  /** The subject. Canonical model id — PRESELECTED by the dossier, never acted on. */
  modelId: string;
  /** For the drawer title only. The id is what is written. */
  displayName?: string | null;
  /**
   * Called ONCE, after a write that actually landed (`applied === true`).
   *
   * Not on a no-op and not on a failure: refreshing a surface after a call that wrote
   * nothing would make the reload itself look like the consequence of an act.
   */
  onApplied?: () => void;
}

export default function ModelDecommissionDrawer({
  open, onClose, modelId, displayName, onApplied,
}: ModelDecommissionDrawerProps) {
  const [reason, setReason] = useState('');
  const [successor, setSuccessor] = useState('');
  const [typed, setTyped] = useState('');

  const [plan, setPlan] = useState<Held<ModelDecommissionResult> | null>(null);
  const [outcome, setOutcome] = useState<Held<ModelDecommissionResult> | null>(null);
  const [planning, setPlanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [planFailure, setPlanFailure] = useState<ReadFailure | null>(null);
  const [applyFailure, setApplyFailure] = useState<ReadFailure | null>(null);

  // --- role. A FAILED read leaves this null = UNKNOWN, which the gates treat as
  // "disabled with a reason" and never as VIEWER (a negative finding) or as permission.
  const [roleLevel, setRoleLevel] = useState<number | null>(null);
  const [roleRead, setRoleRead] = useState(false);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    userApi.getCurrentUser()
      .then((u) => {
        if (!cancelled) setRoleLevel(typeof u.role_level === 'number' ? u.role_level : null);
      })
      .catch(() => { /* stays null: UNKNOWN */ })
      .finally(() => { if (!cancelled) setRoleRead(true); });
    return () => { cancelled = true; };
  }, [open]);

  // Closing discards everything. A reason typed for one model must not survive into a
  // drawer opened over another, and a stale plan must not be re-reviewable.
  useEffect(() => {
    if (open) return;
    setReason(''); setSuccessor(''); setTyped('');
    setPlan(null); setOutcome(null);
    setPlanFailure(null); setApplyFailure(null);
  }, [open]);

  const body: ModelDecommissionRequestBody = useMemo(() => ({
    model_id: modelId,
    reason,
    successor_model_id: successor.trim().length > 0 ? successor.trim() : null,
  }), [modelId, reason, successor]);

  const currentKey = decommissionKey(body);

  const stage = writeStage({
    plan, outcome, currentKey, planning, applying, planFailure, applyFailure,
  });

  const pGate = planGate({
    roleLevel: roleRead ? roleLevel : null,
    modelId,
    reason,
    inFlight: planning || applying,
  });
  const aGate = applyGate({
    plan, outcome, currentKey,
    confirmed: confirmSatisfied(typed, modelId),
    roleLevel: roleRead ? roleLevel : null,
    inFlight: planning || applying,
  });

  const rState = reasonState(reason);

  /**
   * Editing the form invalidates the plan AND the typed confirmation.
   *
   * The gate catches a stale plan via the request key anyway; clearing the confirmation is
   * the half the key cannot do, because a phrase typed against the previous inputs would
   * otherwise carry over into the next plan unreviewed.
   */
  const edit = useCallback((apply: () => void) => {
    apply();
    setTyped('');
    setPlanFailure(null);
    setApplyFailure(null);
  }, []);

  const runPlan = useCallback(() => {
    setPlanning(true);
    setPlanFailure(null);
    setApplyFailure(null);
    setOutcome(null);
    const key = decommissionKey(body);
    // `settleRead` rather than a bare catch: a 404 (a backend older than this UI), a 403
    // and a 60s client abort are three different findings with three different responses,
    // and a plan that merely timed out must not be reported as a refusal.
    settleRead(governModelDecommissionApi.plan(body), 'The retirement dry run')
      .then((settled) => {
        if (settled.ok) setPlan({ requestKey: key, result: settled.payload });
        else { setPlan(null); setPlanFailure(settled.failure); }
      })
      .finally(() => setPlanning(false));
  }, [body]);

  /**
   * THE WRITE. Guarded by `aGate.allowed`, which requires a plan bound to these exact
   * inputs, a destination, no blocking condition, and the model id typed back.
   */
  const runApply = useCallback(() => {
    if (!aGate.allowed) return;
    setApplying(true);
    setApplyFailure(null);
    const key = decommissionKey(body);
    settleRead(governModelDecommissionApi.apply(body), 'The retirement write')
      .then((settled) => {
        if (!settled.ok) { setApplyFailure(settled.failure); return; }
        setOutcome({ requestKey: key, result: settled.payload });
        // ONLY on a write that landed. `applied === false` with a 200 is an apply that
        // wrote nothing, and refreshing then would dress a no-op as a consequence.
        if (settled.payload.applied === true && onApplied) onApplied();
      })
      .finally(() => setApplying(false));
  }, [aGate.allowed, body, onApplied]);

  const shown = outcome ?? plan;
  const contextRows = shown === null ? [] : decommissionContextRows(shown.result.plan);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Retire this model"
      subtitle={`${displayName ?? modelId} — records our decision; it does not stop traffic`}
      width="xl"
    >
      <div className="space-y-3">
        {/* ── THE SUBJECT, read-only. The id is the join key, so it is not editable. ── */}
        <div className={CARD}>
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <div className="text-[10px] uppercase tracking-wide text-slate-400 font-medium">
                Model being retired
              </div>
              <div className="text-sm font-semibold text-slate-900 font-mono break-all">
                {modelId}
              </div>
            </div>
            <span
              className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border bg-slate-50 border-slate-300 text-slate-600 cursor-help"
              title="Chosen by the dossier you opened this from. A URL may PRESELECT which model is inspected; it may never record anything. The reason and the confirmation below are typed, and the write is one click guarded by a gate — there is no query parameter on this surface that can act."
            >
              <Icon name="cursor-arrow-rays" className="w-3 h-3" />
              preselected, not acted on
            </span>
          </div>
        </div>

        {/* ── 1. THE FORM ── */}
        <div className={CARD}>
          <label className="block">
            <span className="text-[11px] font-medium text-slate-700">
              Why is this model being retired?
            </span>
            <textarea
              value={reason}
              onChange={(e) => edit(() => setReason(e.target.value))}
              rows={3}
              placeholder="superseded by a cheaper model with equal scores"
              className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
            />
          </label>
          <div className="mt-1 flex items-center gap-2">
            <span
              className={`text-[10px] tabular-nums ${rState.ok ? 'text-slate-400' : 'text-amber-700'}`}
            >
              {rState.chars} characters
            </span>
            {rState.message !== null && (
              <span className="text-[10px] text-amber-700 leading-snug">{rState.message}</span>
            )}
          </div>

          <label className="block mt-3">
            <span
              className="text-[11px] font-medium text-slate-700 cursor-help"
              title="Optional on purpose: plenty of retirements have no replacement, and a required field would be filled with noise. When given, it is canonicalised the same way as the model id, and the plan warns if it is not in the current model list — which is also what a typo looks like."
            >
              Replacement model, if there is one
            </span>
            <input
              type="text"
              value={successor}
              onChange={(e) => edit(() => setSuccessor(e.target.value))}
              placeholder="optional"
              className="mt-1 w-full text-xs font-mono px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
            />
          </label>

          <div className="mt-3 flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={runPlan}
              disabled={!pGate.allowed}
              className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border font-medium transition-colors ${
                pGate.allowed
                  ? 'bg-white text-slate-800 border-slate-300 hover:bg-slate-100'
                  : 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
              }`}
              title={
                pGate.reason
                ?? 'Ask the backend exactly what it would write. The dry run sends neither flag and writes nothing.'
              }
            >
              <Icon name={planning ? 'arrow-path' : 'document-text'} className="w-3.5 h-3.5" />
              {planning ? 'Planning…' : plan === null ? 'Show me what would be written' : 'Re-plan'}
            </button>
            {!pGate.allowed && pGate.reason !== null && (
              <span className="text-[11px] text-slate-500 flex items-start gap-1 min-w-0">
                <Icon name="lock-closed" className="w-3.5 h-3.5 mt-px shrink-0 text-slate-400" />
                <span className="leading-snug">{pGate.reason}</span>
              </span>
            )}
          </div>

          {stage === 'compose' && planFailure === null && (
            <div className="mt-2 text-[11px] text-slate-500 leading-snug">
              Nothing has been planned, so there is no write to confirm and no apply control
              on this screen. The dry run is free and returns the exact row, the table and
              the region.
            </div>
          )}

          {planning && (
            <div className="mt-2 flex items-center gap-2">
              <Icon name="spinner" className="w-3.5 h-3.5 text-slate-400 animate-spin" />
              <span className="text-[11px] text-slate-500">
                The dry run reads the whole model estate, which takes about a minute on a
                cold cache. Nothing is being written.
              </span>
            </div>
          )}
        </div>

        {/* ── 2 to 6. Destination, issues, context, the item, confirm, outcome. ── */}
        <WritePlanReview
          kind="decommission"
          stage={stage}
          modelId={modelId}
          plan={shown === null ? null : shown.result.plan}
          deterministicId={shown === null ? null : shown.result.plan.decision_id}
          idLabel="decision"
          result={outcome === null ? null : outcome.result}
          planFailure={planFailure}
          applyFailure={applyFailure}
          typed={typed}
          onTyped={setTyped}
          applyGateResult={aGate}
          onApply={runApply}
          applyLabel="Record the retirement"
          context={
            contextRows.length === 0 ? null : (
              <div className={CARD}>
                <div
                  className="text-[11px] font-semibold text-slate-800 cursor-help"
                  title="Read LIVE at plan time and joined by model id. None of it is copied onto the record: AWS can move a lifecycle date, and a stale copy would win on the one surface that matters. The exception is the usage reading, which is snapshotted because the 30-day window moves and it is not re-derivable later."
                >
                  What this model is doing right now
                </div>
                <div className="mt-2 space-y-1">
                  {contextRows.map((r) => (
                    <div key={r.label} className="flex items-baseline gap-2 text-[11px]">
                      <span className="shrink-0 w-40 text-slate-400 cursor-help" title={r.hint}>
                        {r.label}
                      </span>
                      <span
                        className={
                          r.measured
                            ? 'text-slate-800 font-medium min-w-0 break-all'
                            : 'text-slate-400 italic min-w-0 break-all'
                        }
                        title={r.hint}
                      >
                        {r.value}
                      </span>
                    </div>
                  ))}
                </div>
                {contextRows.some((r) => r.value === NOT_MEASURED) && (
                  <div className="mt-2 text-[10px] text-slate-500 leading-snug">
                    An unmeasured field above is UNKNOWN. It is not a zero and not a
                    negative, and on a retirement register the flattering reading of either
                    would be the wrong one.
                  </div>
                )}
              </div>
            )
          }
        />
      </div>
    </Drawer>
  );
}

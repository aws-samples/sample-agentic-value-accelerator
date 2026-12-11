/**
 * RecordModelChangeDrawer — add a row to the model change register.
 *
 * `POST /api/v1/govern/models/change`. PLAN then REVIEW then CONFIRM then APPLY, with the
 * plan arm as the only thing a page load can reach.
 *
 * ══════════════════════════ WHY THIS ACTION LIVES ON THE REGISTER ══════════════════════
 *
 * `changes/ModelChangeTimeline.tsx` is the register this writes to. It renders what is on
 * file; this adds to it; and after a write that landed the register re-reads so the
 * operator sees the consequence rather than a toast. Putting the action anywhere else
 * would mean recording history on one screen and reading it on another.
 *
 * ══════════════════════ FOUR OF SIX CHANGE TYPES, AND WHY ══════════════════════════════
 *
 * `approved` and `decommissioned` are refused by the endpoint with a 400 naming the
 * endpoint that writes them, because both are auto-written from a decision that lives in
 * the approval store — a hand-written one would be a record of a decision nobody took.
 * The picker therefore offers the four manually recordable types, and that list is derived
 * from the register own closed union rather than typed out, so a seventh type cannot
 * appear here unclassified. `AUTO_WRITTEN_REFUSAL` states the exclusion on screen rather
 * than leaving the four to look like the whole set.
 *
 * ══════════════════ THE SUCCESSOR VERDICT IS THE SHARPEST PART ═════════════════════════
 *
 * A named successor is checked ACTIVE plus evaluated plus approved IN THE DRY RUN, so an
 * unfit successor is visible BEFORE confirming rather than after. The verdict is rendered
 * through `changes/modelChangeDerive.successorView` — the same function the register uses,
 * which already holds the sonnet-4-5 precedent and is value-gated there — so the plan and
 * the row it becomes cannot describe the same verdict differently. A FAILED verification
 * does not block: the write proceeds with the failure attached, loudly, because refusing
 * it would lose the record of a migration that happened anyway.
 *
 * ══════════════════════════ A URL MAY PRESELECT, A URL MAY NEVER ACT ═══════════════════
 *
 * `open` is local React state set by a click. Nothing in this file reads a search
 * parameter, the model is chosen from the onboarding spine in a control, the reason and
 * the confirmation are typed, and the write is one guarded `onClick`.
 *
 * Capped at 0 paragraphs by `src/tests/test_model_prose_density.test.ts`, enrolled in the
 * same change that created the file. Gated by src/tests/test_model_write_derive.test.ts.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  governModelChangesApi,
  governModelOnboardingApi,
  userApi,
  type AwsModelOnboardingRow,
  type ModelChangeRequestBody,
  type ModelChangeResult,
} from '../../../api/client';
import Drawer from '../Drawer';
import { Icon } from '../icons';
import { settleRead, type ReadFailure } from '../operations/readFailure';
import { successorView } from '../changes/modelChangeDerive';
import WritePlanReview from './WritePlanReview';
import {
  AUTO_WRITTEN_CHANGE_TYPES,
  AUTO_WRITTEN_REFUSAL,
  CHANGE_TYPE_OPTIONS,
  MANUAL_CHANGE_TYPES,
  NOT_MEASURED,
  applyGate,
  changeKey,
  confirmSatisfied,
  occurredAtIso,
  planGate,
  reasonState,
  snapshotRows,
  successorViewInput,
  writeStage,
  type Held,
  type ManualChangeType,
} from './modelWriteDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm';
const CHIP = 'inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border';

export interface RecordModelChangeDrawerProps {
  open: boolean;
  onClose: () => void;
  /**
   * Preselects the model in the picker when the register was already scoped to one.
   *
   * PRESELECTION ONLY: it fills a control the operator can change, and it cannot reach
   * the reason, the confirmation or the write.
   */
  initialModelId?: string | null;
  /** Called ONCE, after a write that actually landed. Never on a no-op or a failure. */
  onApplied?: () => void;
}

export default function RecordModelChangeDrawer({
  open, onClose, initialModelId, onApplied,
}: RecordModelChangeDrawerProps) {
  const [modelId, setModelId] = useState(initialModelId ?? '');
  const [changeType, setChangeType] = useState<ManualChangeType>(MANUAL_CHANGE_TYPES[0]);
  const [reason, setReason] = useState('');
  const [occurredLocal, setOccurredLocal] = useState('');
  const [successor, setSuccessor] = useState('');
  const [rollback, setRollback] = useState('');
  const [justifiedBy, setJustifiedBy] = useState('');
  const [typed, setTyped] = useState('');

  const [plan, setPlan] = useState<Held<ModelChangeResult> | null>(null);
  const [outcome, setOutcome] = useState<Held<ModelChangeResult> | null>(null);
  const [planning, setPlanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [planFailure, setPlanFailure] = useState<ReadFailure | null>(null);
  const [applyFailure, setApplyFailure] = useState<ReadFailure | null>(null);

  const [roleLevel, setRoleLevel] = useState<number | null>(null);
  const [roleRead, setRoleRead] = useState(false);

  /**
   * The model population, from the onboarding spine.
   *
   * ONE POPULATION. This surface does not keep a model list of its own: the defect the
   * whole module was rebuilt to fix was four disjoint populations of "model", and a picker
   * built from anything else here would be a fifth. A FAILED spine read leaves this null,
   * which the control reports as "could not look" and then accepts a typed id with the
   * caveat that it cannot be checked against the population — rather than rendering an
   * empty picker, which reads as "this account has no models".
   */
  const [rows, setRows] = useState<AwsModelOnboardingRow[] | null>(null);
  const [rowsLoading, setRowsLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setRowsLoading(true);
    userApi.getCurrentUser()
      .then((u) => {
        if (!cancelled) setRoleLevel(typeof u.role_level === 'number' ? u.role_level : null);
      })
      .catch(() => { /* stays null: UNKNOWN, which is not permission */ })
      .finally(() => { if (!cancelled) setRoleRead(true); });
    governModelOnboardingApi.get()
      .then((r) => { if (!cancelled) setRows(r.rows ?? []); })
      .catch(() => { if (!cancelled) setRows(null); })
      .finally(() => { if (!cancelled) setRowsLoading(false); });
    return () => { cancelled = true; };
  }, [open]);

  /**
   * Closing discards everything typed and every plan held, and re-seeds the model from the
   * preselection so the next open is a fresh form.
   *
   * Guarded on `!open` rather than on the open transition on purpose: a preselection that
   * changes WHILE the drawer is open must not clobber a model the operator has chosen by
   * hand, and the only way to be sure of that is for this effect to do nothing while open.
   */
  useEffect(() => {
    if (open) return;
    setModelId(initialModelId ?? '');
    setReason(''); setOccurredLocal(''); setSuccessor(''); setRollback('');
    setJustifiedBy(''); setTyped('');
    setPlan(null); setOutcome(null);
    setPlanFailure(null); setApplyFailure(null);
  }, [open, initialModelId]);

  const occurred = occurredAtIso(occurredLocal);

  const body: ModelChangeRequestBody = useMemo(() => ({
    model_id: modelId,
    change_type: changeType,
    reason,
    occurred_at: occurred.iso,
    successor_model_id: successor.trim().length > 0 ? successor.trim() : null,
    rollback_to: rollback.trim().length > 0 ? rollback.trim() : null,
    justified_by_job: justifiedBy.trim().length > 0 ? justifiedBy.trim() : null,
  }), [modelId, changeType, reason, occurred.iso, successor, rollback, justifiedBy]);

  const currentKey = changeKey(body);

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
  const option = CHANGE_TYPE_OPTIONS.find((o) => o.id === changeType) ?? CHANGE_TYPE_OPTIONS[0];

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
    const key = changeKey(body);
    settleRead(governModelChangesApi.plan(body), 'The change-record dry run')
      .then((settled) => {
        if (settled.ok) setPlan({ requestKey: key, result: settled.payload });
        else { setPlan(null); setPlanFailure(settled.failure); }
      })
      .finally(() => setPlanning(false));
  }, [body]);

  /** THE WRITE. Guarded by `aGate.allowed`. */
  const runApply = useCallback(() => {
    if (!aGate.allowed) return;
    setApplying(true);
    setApplyFailure(null);
    const key = changeKey(body);
    settleRead(governModelChangesApi.apply(body), 'The change-record write')
      .then((settled) => {
        if (!settled.ok) { setApplyFailure(settled.failure); return; }
        setOutcome({ requestKey: key, result: settled.payload });
        if (settled.payload.applied === true && onApplied) onApplied();
      })
      .finally(() => setApplying(false));
  }, [aGate.allowed, body, onApplied]);

  const shown = outcome ?? plan;
  const shownPlan = shown === null ? null : shown.result.plan;
  const verification = shownPlan?.successor_verification ?? null;
  const sView = successorView(successorViewInput(verification));
  const snapshot = snapshotRows(shownPlan?.before ?? null);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Record a model change"
      subtitle="One row per change to a model's governed state. Append-only and never edited."
      width="xl"
    >
      <div className="space-y-3">
        {/* ── 1. THE FORM ── */}
        <div className={CARD}>
          <label className="block">
            <span className="text-[11px] font-medium text-slate-700">Which model changed?</span>
            {rows !== null ? (
              <select
                value={modelId}
                onChange={(e) => edit(() => setModelId(e.target.value))}
                className="mt-1 w-full text-xs font-mono px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
              >
                <option value="">— select a model —</option>
                {rows.map((r) => (
                  <option key={r.model_id} value={r.model_id}>{r.model_id}</option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={modelId}
                onChange={(e) => edit(() => setModelId(e.target.value))}
                placeholder="anthropic.claude-sonnet-4-0-20250514-v1:0"
                className="mt-1 w-full text-xs font-mono px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
              />
            )}
          </label>
          <div className="mt-1 flex items-center gap-2 flex-wrap">
            {rowsLoading ? (
              <span className="text-[10px] text-slate-500 flex items-center gap-1">
                <Icon name="spinner" className="w-3 h-3 animate-spin" />
                reading the model list
              </span>
            ) : rows !== null ? (
              <span
                className={`${CHIP} bg-slate-50 border-slate-200 text-slate-600 cursor-help`}
                title="The model list: one row per model, and the single list this module counts. This picker keeps no list of its own."
              >
                {rows.length} models to choose from
              </span>
            ) : (
              <span
                className={`${CHIP} bg-amber-50 border-amber-300 text-amber-900 cursor-help`}
                title="The model list could not be loaded, so the id typed here cannot be checked against it. This is a failed read, not an empty estate — the backend canonicalises whatever is sent, so an ARN or a prefixed id resolves, but a typo will create a row against an id nothing else joins to."
              >
                <Icon name="exclamation-triangle" className="w-3 h-3" />
                model list unknown — the id cannot be checked
              </span>
            )}
          </div>

          <label className="block mt-3">
            <span className="text-[11px] font-medium text-slate-700">What kind of change?</span>
            <select
              value={changeType}
              onChange={(e) => edit(() => setChangeType(e.target.value as ManualChangeType))}
              className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
            >
              {CHANGE_TYPE_OPTIONS.map((o) => (
                <option key={o.id} value={o.id}>{o.label}</option>
              ))}
            </select>
          </label>
          <div className="mt-1 flex items-center gap-1.5 flex-wrap">
            <span
              className={`${CHIP} cursor-help ${
                option.decidedBy === 'aws'
                  ? 'bg-amber-100 border-amber-300 text-amber-900 font-semibold'
                  : 'bg-white border-slate-300 text-slate-600'
              }`}
              title={option.meaning}
            >
              <Icon name={option.decidedBy === 'aws' ? 'bolt' : 'scale'} className="w-3 h-3" />
              {option.decidedBy === 'aws' ? 'AWS decided' : 'We decided'}
            </span>
            <span
              className={`${CHIP} bg-slate-50 border-dashed border-slate-300 text-slate-500 cursor-help`}
              title={AUTO_WRITTEN_REFUSAL}
            >
              {MANUAL_CHANGE_TYPES.length} of {MANUAL_CHANGE_TYPES.length + AUTO_WRITTEN_CHANGE_TYPES.length} types
              can be recorded by hand
            </span>
          </div>

          <label className="block mt-3">
            <span className="text-[11px] font-medium text-slate-700">Why?</span>
            <textarea
              value={reason}
              onChange={(e) => edit(() => setReason(e.target.value))}
              rows={2}
              placeholder="moved the research workload onto a supported model"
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

          <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span
                className="text-[11px] font-medium text-slate-700 cursor-help"
                title="When the change HAPPENED, if it was not now. A change recorded after the fact is the normal case, and the gap between this and the moment the row is written is the recording lag — the first real lead-time number this module can produce. It is also part of the idempotency key."
              >
                When did it happen?
              </span>
              <input
                type="datetime-local"
                value={occurredLocal}
                onChange={(e) => edit(() => setOccurredLocal(e.target.value))}
                className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
              />
              {occurred.message !== null && (
                <span
                  className={`mt-1 block text-[10px] leading-snug ${
                    occurred.invalid ? 'text-rose-700' : 'text-slate-500'
                  }`}
                >
                  {occurred.message}
                </span>
              )}
            </label>
            <label className="block">
              <span
                className="text-[11px] font-medium text-slate-700 cursor-help"
                title="The evaluation job whose scores justified this change, if one did. Stored AS GIVEN and not verified at write time — corroboration is a read-time join against the leaderboard, and the plan warns when the cited job cannot be corroborated."
              >
                Evaluation job that justified it
              </span>
              <input
                type="text"
                value={justifiedBy}
                onChange={(e) => edit(() => setJustifiedBy(e.target.value))}
                placeholder="optional"
                className="mt-1 w-full text-xs font-mono px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
              />
            </label>
            <label className="block">
              <span
                className="text-[11px] font-medium text-slate-700 cursor-help"
                title="The replacement. Optional — a routing or threshold change often has none. When given it is checked ACTIVE plus evaluated plus approved in the dry run, and the verdict is stored with the record. A failed check is recorded and flagged, never silently accepted and never silently refused."
              >
                Replacement model
              </span>
              <input
                type="text"
                value={successor}
                onChange={(e) => edit(() => setSuccessor(e.target.value))}
                placeholder="optional"
                className="mt-1 w-full text-xs font-mono px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
              />
            </label>
            <label className="block">
              <span
                className="text-[11px] font-medium text-slate-700 cursor-help"
                title="What to revert to. NOT inferred from the model id: on a routing change the revert target can be a third model, and assuming otherwise is how a rollback plan comes to name the wrong thing."
              >
                Revert to
              </span>
              <input
                type="text"
                value={rollback}
                onChange={(e) => edit(() => setRollback(e.target.value))}
                placeholder="optional"
                className="mt-1 w-full text-xs font-mono px-2 py-1.5 rounded-lg border border-slate-300 bg-white"
              />
            </label>
          </div>

          <div className="mt-3 flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={runPlan}
              disabled={!pGate.allowed || occurred.invalid}
              className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border font-medium transition-colors ${
                pGate.allowed && !occurred.invalid
                  ? 'bg-white text-slate-800 border-slate-300 hover:bg-slate-100'
                  : 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
              }`}
              title={
                pGate.reason
                ?? 'Ask the backend exactly what it would write, plus the pre-change snapshot and the successor verdict. The dry run sends neither flag and writes nothing.'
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
              on this screen.
            </div>
          )}
        </div>

        {/* ── 2 to 6. Destination, issues, context, the item, confirm, outcome. ── */}
        <WritePlanReview
          kind="change"
          stage={stage}
          modelId={modelId}
          plan={shownPlan}
          deterministicId={shownPlan === null ? null : shownPlan.change_id}
          idLabel="change"
          result={outcome === null ? null : outcome.result}
          planFailure={planFailure}
          applyFailure={applyFailure}
          typed={typed}
          onTyped={setTyped}
          applyGateResult={aGate}
          onApply={runApply}
          applyLabel="Record the change"
          context={
            shownPlan === null ? null : (
              <>
                {/* THE SUCCESSOR VERDICT, computed in the dry run so an unfit successor is
                    visible BEFORE confirming. `failed` is a banner, not a chip. */}
                {sView.state !== 'none' && (
                  <div
                    className={`rounded-xl border-2 p-3 ${
                      sView.state === 'failed'
                        ? 'border-rose-300 bg-rose-50/70'
                        : sView.state === 'verified'
                          ? 'border-emerald-200 bg-emerald-50/60'
                          : 'border-dashed border-slate-300 bg-slate-50'
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      <Icon
                        name={
                          sView.state === 'failed' ? 'shield-exclamation'
                            : sView.state === 'verified' ? 'check-circle'
                              : 'circle-half'
                        }
                        className={`w-5 h-5 mt-0.5 shrink-0 ${
                          sView.state === 'failed' ? 'text-rose-600'
                            : sView.state === 'verified' ? 'text-emerald-600'
                              : 'text-slate-400'
                        }`}
                      />
                      <div className="min-w-0">
                        <div
                          className={`text-[11px] font-semibold cursor-help ${
                            sView.state === 'failed' ? 'text-rose-900'
                              : sView.state === 'verified' ? 'text-emerald-900'
                                : 'text-slate-700'
                          }`}
                          title={sView.detail}
                        >
                          {sView.label}
                        </div>
                        <div className="text-[10px] font-mono text-slate-600 mt-0.5 break-all">
                          {sView.successorId}
                        </div>
                        {verification !== null && (
                          <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                            {([
                              ['ACTIVE in AWS', verification.active],
                              ['evaluated', verification.evaluated],
                              ['approved here', verification.approved],
                            ] as const).map(([label, leg]) => (
                              <span
                                key={label}
                                className={`${CHIP} cursor-help ${
                                  leg === 'pass' ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                    : leg === 'fail' ? 'bg-rose-100 border-rose-300 text-rose-900 font-semibold'
                                      : 'bg-slate-50 border-dashed border-slate-300 text-slate-500 italic'
                                }`}
                                title={
                                  leg === 'unknown'
                                    ? 'This leg was NOT MEASURED. Unknown is not a failure and not a pass.'
                                    : verification.evidence.join(' ')
                                }
                              >
                                {label}: {leg}
                              </span>
                            ))}
                          </div>
                        )}
                        {sView.state === 'failed' && (
                          <div className="mt-1.5 text-[11px] text-rose-900/90 leading-snug">
                            This change is still RECORDABLE and would be stored with the
                            failed verdict attached. It is neither silently accepted nor
                            silently refused — but do not migrate onto this model on the
                            strength of the row.
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* THE PRE-CHANGE SNAPSHOT the row would store. */}
                <div className={CARD}>
                  <div className="flex items-start justify-between gap-2 flex-wrap">
                    <div
                      className="text-[11px] font-semibold text-slate-800 cursor-help"
                      title="The governance state this change LEAVES, read from the model list at plan time. It carries our decisions and our measurements and NONE of AWS's lifecycle facts: those are read live and joined by model id, because a copy would be a second source for a date AWS can move."
                    >
                      The state this change would leave
                    </div>
                    {shownPlan.context_measured === false && (
                      <span
                        className={`${CHIP} bg-slate-50 border-dashed border-slate-300 text-slate-600 cursor-help`}
                        title="The read behind the snapshot and the verification did not answer, so the snapshot is empty and every verification leg is UNKNOWN."
                      >
                        <Icon name="eye-slash" className="w-3 h-3" />
                        model list read did not answer
                      </span>
                    )}
                  </div>
                  <div className="mt-2 space-y-1">
                    {snapshot.map((r) => (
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
                  {snapshot.some((r) => r.value === NOT_MEASURED) && (
                    <div className="mt-2 text-[10px] text-slate-500 leading-snug">
                      An unmeasured field above is UNKNOWN, never zero — and for the safety
                      mean, zero is the BEST value, so a fabricated one would read as
                      flawless.
                    </div>
                  )}
                </div>
              </>
            )
          }
        />
      </div>
    </Drawer>
  );
}

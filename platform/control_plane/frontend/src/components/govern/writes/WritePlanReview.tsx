/**
 * WritePlanReview — the plan, the destination, the confirm step and the outcome, shared by
 * both model write paths.
 *
 * ONE PANEL, TWO ENDPOINTS, deliberately. `POST /govern/models/decommission` and
 * `POST /govern/models/change` have the same contract — plan by default, write only on two
 * independent flags, the plan returns the literal DynamoDB item — so the thing an operator
 * reviews is the same thing in both cases. Two copies would agree on the day they were
 * written; the honesty properties here are the ones this module cannot afford to have
 * drift, so they live in one place and the per-endpoint drawers supply only what differs
 * (their form, their live context, and whether there is a fourth post-apply fact).
 *
 * ══════════════════════ WHAT IS ON SCREEN, IN THE ORDER IT APPEARS ═════════════════════
 *
 *   1. THE DESTINATION, FIRST. The table name and the region, from the plan response and
 *      not from a constant in this UI, before anything else. An operator who cannot see
 *      which table and which region they are writing to cannot consent to it, and this
 *      repo has a documented near-miss in the other direction.
 *   2. THE TWO REGIONS, KEPT APART. `table_region` is where the ROW lands and
 *      `item.decided_in_region` is where the model estate was READ. They differ on this
 *      deployment and they are not interchangeable.
 *   3. BLOCKING, then WARNINGS. A blocking condition means an apply is IMPOSSIBLE and the
 *      confirm control does not render at all. A warning is read, not cleared.
 *   4. THE ITEM, twice: a flattened table for scanning and the literal bytes in a
 *      collapsed block for checking. Deferred fields keep their row and carry a chip,
 *      because dropping them makes the item shown smaller than the item written.
 *   5. CONFIRM, and only on the review stage. The apply control does not exist before a
 *      plan for these exact inputs is in hand — there is no apply-without-plan path.
 *   6. THE OUTCOME, as independent facts. Three for a change, four for a retirement.
 *
 * ═══════════════ THIS FILE DECIDES NOTHING, AND ZERO PARAGRAPH TAGS ════════════════════
 *
 * Every verdict, tone, sentence and gate comes from `modelWriteDerive.ts`, where it is
 * assertable over a value — vitest here has no jsdom and `tsc` cannot tell a null from a
 * false, which is the entire distinction this surface holds.
 *
 * `src/tests/test_model_prose_density.test.ts` caps this file at 0 paragraphs and the
 * module total at 41. The exemplar is `models/ModelRuntimeView.tsx`. Explanatory text
 * lives in a `title=`, a dashed `cursor-help` chip, or a collapsed block with a count
 * pill — never body copy.
 *
 * Gated by src/tests/test_model_write_derive.test.ts (values + this file source).
 */

import type { ReactNode } from 'react';

import { Icon, type IconName } from '../icons';
import type { ReadFailure } from '../operations/readFailure';
import {
  NO_UNDO,
  RETRY_IS_SAFE,
  TWO_FLAGS,
  appliedFacts,
  applyFailureView,
  confirmPrompt,
  deferredCount,
  destination,
  itemBytes,
  itemRows,
  noOpView,
  outcomeHeadline,
  planFailureView,
  planIssues,
  regionSplit,
  type AppliedFact,
  type FactTone,
  type Gate,
  type WriteKind,
  type WriteStage,
} from './modelWriteDerive';
import type {
  ModelChangeResult,
  ModelDecommissionResult,
} from '../../../api/client';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm';
const CHIP = 'inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border';

/**
 * The shape of a plan this panel reads. Both `ModelDecommissionPlan` and `ModelChangePlan`
 * satisfy it structurally, so neither is imported by name and a field added to one of them
 * cannot silently change what this renders.
 */
export interface ReviewPlanShape {
  table_name: string | null;
  table_region: string | null;
  item: Record<string, unknown> | null;
  writes: number;
  already_recorded: boolean;
  blocking: string[];
  warnings: string[];
  context_measured: boolean;
}

const FACT_TONE_CLASS: Record<FactTone, string> = {
  recorded: 'bg-emerald-50 border-emerald-200/70 text-emerald-900',
  // A real hole in the record. Rose, and never softened.
  defect: 'bg-rose-50 border-rose-300 text-rose-900',
  // It did not happen and the thing it protects survives another way. Amber, not rose.
  cosmetic: 'bg-amber-50 border-amber-200/70 text-amber-900',
  // Not reported. Dashed slate, the treatment every unmeasured thing in Govern wears.
  unknown: 'bg-slate-50 border-dashed border-slate-300 text-slate-600',
};

const FACT_TONE_ICON: Record<FactTone, IconName> = {
  recorded: 'check-circle',
  defect: 'exclamation-triangle',
  cosmetic: 'information-circle',
  // Deliberately neither the tick nor the triangle: half-known.
  unknown: 'circle-half',
};

/** One post-apply fact, on its own row, with its own tone and its own word. */
function FactRow({ fact }: { fact: AppliedFact }) {
  return (
    <div className={`rounded-lg border px-2.5 py-2 ${FACT_TONE_CLASS[fact.tone]}`}>
      <div className="flex items-start gap-2">
        <Icon name={FACT_TONE_ICON[fact.tone]} className="w-4 h-4 mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-[11px] font-medium">{fact.label}</span>
            <span
              className={`${CHIP} cursor-help bg-white/70 border-slate-300/60`}
              title={fact.detail}
            >
              {fact.headline}
            </span>
          </div>
          {fact.value !== null && (
            <div className="text-[10px] font-mono mt-0.5 opacity-80 break-all">{fact.value}</div>
          )}
        </div>
      </div>
    </div>
  );
}

export interface WritePlanReviewProps {
  kind: WriteKind;
  stage: WriteStage;
  /** The subject. PRESELECTED by the surface that opened the drawer; never acted on. */
  modelId: string;
  /** The plan in hand, or null before one has been fetched. */
  plan: ReviewPlanShape | null;
  /** The deterministic key the apply would use, and what to call it. */
  deterministicId: string | null;
  idLabel: string;
  /** The type-specific live context the plan returned. Rendered between 3 and 4. */
  context?: ReactNode;
  /** The apply result, once there is one. Drives the outcome block only. */
  result: ModelDecommissionResult | ModelChangeResult | null;
  planFailure: ReadFailure | null;
  applyFailure: ReadFailure | null;
  /** The confirm field state, owned by the drawer so a close clears it. */
  typed: string;
  onTyped: (v: string) => void;
  applyGateResult: Gate<string>;
  onApply: () => void;
  /** The label on the write control. Plain English, never the endpoint name. */
  applyLabel: string;
}

export default function WritePlanReview({
  kind, stage, modelId, plan, deterministicId, idLabel, context, result,
  planFailure, applyFailure, typed, onTyped, applyGateResult, onApply, applyLabel,
}: WritePlanReviewProps) {
  // ── 1. THE PLAN FAILED. Nothing was written and nothing could have been. ──
  if (stage === 'plan-failed' && planFailure !== null) {
    const view = planFailureView(planFailure, kind);
    return (
      <div className="rounded-xl border-2 border-dashed border-amber-300 bg-amber-50/60 p-4">
        <div className="flex items-start gap-2">
          <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
          <div className="min-w-0">
            <div className="text-sm font-semibold text-amber-900">{view.headline}</div>
            <div className="text-xs text-amber-900/90 mt-1 leading-snug">{view.cause}</div>
            <div className="text-[11px] text-amber-900/80 mt-2 leading-snug">{view.advice}</div>
            {view.detail !== null && (
              <div className="text-[10px] text-slate-500 font-mono mt-2 break-all">
                {view.detail}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (plan === null) return null;

  const dest = destination(plan);
  const regions = regionSplit(plan);
  const issues = planIssues(plan);
  const rows = itemRows(plan.item);
  const deferred = deferredCount(rows);
  const bytes = itemBytes(plan.item);
  const facts: AppliedFact[] = result === null ? [] : appliedFacts(result, kind);
  const outcome = facts.length === 0 ? null : outcomeHeadline(facts, kind);

  return (
    <div className="space-y-3">
      {/* ── THE DESTINATION. First, because it is what consent is given to. ── */}
      <div
        className={
          dest.configured
            ? 'rounded-xl border border-slate-300 bg-slate-50/80 p-3'
            : 'rounded-xl border-2 border-dashed border-rose-300 bg-rose-50/60 p-3'
        }
      >
        <div className="flex items-start gap-2">
          <Icon
            name={dest.configured ? 'database' : 'exclamation-triangle'}
            className={`w-4 h-4 mt-0.5 shrink-0 ${dest.configured ? 'text-slate-500' : 'text-rose-600'}`}
          />
          <div className="min-w-0 flex-1">
            <div className="text-[10px] uppercase tracking-wide text-slate-400 font-medium">
              This write goes to
            </div>
            <div
              className={`text-sm font-semibold font-mono break-all cursor-help ${
                dest.configured ? 'text-slate-900' : 'text-rose-900'
              }`}
              title={dest.detail}
            >
              {dest.headline}
            </div>
            <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
              <span
                className={`${CHIP} cursor-help ${
                  regions.differ
                    ? 'bg-amber-50 border-amber-300 text-amber-900'
                    : 'bg-white border-slate-300 text-slate-600'
                }`}
                title={regions.detail}
              >
                <Icon name="globe-alt" className="w-3 h-3" />
                {regions.headline}
              </span>
              <span
                className={`${CHIP} bg-white border-slate-300 text-slate-600 cursor-help`}
                title={`The deterministic key this write would use. It is a pure function of the inputs, so it is derivable and therefore checkable from the store side. ${RETRY_IS_SAFE}`}
              >
                <Icon name="key" className="w-3 h-3" />
                {idLabel} {deterministicId === null ? 'not reported' : deterministicId}
              </span>
              <span
                className={`${CHIP} cursor-help ${
                  plan.writes > 0
                    ? 'bg-white border-slate-300 text-slate-600'
                    : 'bg-slate-100 border-dashed border-slate-300 text-slate-500 italic'
                }`}
                title="How many DynamoDB puts an apply would perform. Zero means the row is already on file or the store is unusable, and an apply would write nothing."
              >
                {plan.writes} put{plan.writes === 1 ? '' : 's'}
              </span>
              {plan.already_recorded && (
                <span
                  className={`${CHIP} bg-sky-50 border-sky-200 text-sky-800 cursor-help`}
                  title="A decision under this exact key is already on file. The store is append-only, so an apply would report the existing row rather than overwrite it, and nothing would be written."
                >
                  <Icon name="check-circle" className="w-3 h-3" />
                  already on file
                </span>
              )}
              {plan.context_measured === false && (
                <span
                  className={`${CHIP} bg-slate-50 border-dashed border-slate-300 text-slate-600 cursor-help`}
                  title="The live context read behind this plan did not answer, so every context field is null. Unknown, never zero and never 'not in use'."
                >
                  <Icon name="eye-slash" className="w-3 h-3" />
                  live context did not answer
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── BLOCKING. An apply is impossible; the confirm control will not render. ── */}
      {issues.blocked && (
        <div className="rounded-xl border-2 border-rose-300 bg-rose-50/70 p-3">
          <div className="flex items-start gap-2">
            <Icon name="no-symbol" className="w-5 h-5 text-rose-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-rose-900">{issues.headline}</div>
              <ul className="mt-1 space-y-1">
                {issues.blocking.map((b) => (
                  <li key={b} className="text-[11px] text-rose-900/90 leading-snug flex gap-1.5">
                    <span className="text-rose-400 shrink-0">&bull;</span>
                    <span>{b}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* ── WARNINGS. Read, not cleared. Verbatim: each carries its own denominator. ── */}
      {issues.warnings.length > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-3">
          <div className="flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="text-[11px] font-semibold text-amber-900">{issues.headline}</div>
              <ul className="mt-1 space-y-1">
                {issues.warnings.map((w) => (
                  <li key={w} className="text-[11px] text-amber-900/90 leading-snug flex gap-1.5">
                    <span className="text-amber-400 shrink-0">&bull;</span>
                    <span>{w}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* ── The type-specific live context: usage, snapshot, successor verdict. ── */}
      {context}

      {/* ── THE ITEM. The bytes, not a description of them. ── */}
      <div className={CARD}>
        <div className="flex items-start justify-between gap-2">
          <div
            className="text-[11px] font-semibold text-slate-800 cursor-help"
            title="The literal DynamoDB item an apply would put, minus nothing. The plan and the apply build it through ONE function on the backend, so a reviewer who reads this dry run has read the write."
          >
            The exact row that would be written
          </div>
          <div className="flex items-center gap-1.5">
            <span className={`${CHIP} bg-slate-50 border-slate-200 text-slate-600`}>
              {rows.length} field{rows.length === 1 ? '' : 's'}
            </span>
            {deferred > 0 && (
              <span
                className={`${CHIP} bg-slate-50 border-dashed border-slate-300 text-slate-500 cursor-help`}
                title="These fields are filled by the server at the moment of the write — the actor from the verified token, and the timestamps. The plan cannot know them yet, so the row is shown with the placeholder rather than hidden."
              >
                <Icon name="clock" className="w-3 h-3" />
                {deferred} set on write
              </span>
            )}
          </div>
        </div>

        {rows.length === 0 ? (
          <div className="mt-2 text-[11px] text-slate-500 italic">
            The plan returned no item, so there is nothing an apply would write. This is a
            configuration finding, not an empty decision.
          </div>
        ) : (
          <div className="mt-2 max-h-72 overflow-y-auto pr-1">
            <table className="w-full text-[10px]">
              <tbody>
                {rows.map((r) => (
                  <tr key={r.path} className="border-b border-slate-200/40 last:border-0">
                    <td className="py-0.5 pr-2 text-slate-500 font-mono align-top whitespace-nowrap">
                      {r.path}
                    </td>
                    <td className="py-0.5 align-top break-all">
                      {r.deferred ? (
                        <span
                          className="text-slate-400 italic cursor-help"
                          title="Resolved by the server at the moment of the write."
                        >
                          set on write
                        </span>
                      ) : r.isNull ? (
                        <span
                          className="text-slate-400 italic cursor-help"
                          title="JSON null. Not measured, and never zero or false."
                        >
                          null
                        </span>
                      ) : (
                        <span className="text-slate-800">{r.value}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {bytes !== null && (
          <details className="mt-2 rounded-lg border border-slate-200/60 bg-white/60">
            <summary className="px-2 py-1.5 cursor-pointer flex items-center justify-between gap-2">
              <span className="flex items-center gap-2">
                <span className="text-[11px] font-medium text-slate-700">The literal bytes</span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                  {bytes.length} characters
                </span>
              </span>
              <span className="text-[10px] text-slate-400 shrink-0">Click to expand</span>
            </summary>
            <pre className="px-2 pb-2 pt-1 border-t border-slate-100 text-[9px] font-mono text-slate-700 overflow-x-auto whitespace-pre">
              {bytes}
            </pre>
          </details>
        )}
      </div>

      {stage === 'applying' && (
        <div className="rounded-xl border border-slate-300 bg-slate-50 p-3 flex items-center gap-2">
          <Icon name="spinner" className="w-4 h-4 text-slate-500 animate-spin shrink-0" />
          <span className="text-[11px] text-slate-700">
            Writing the row shown above. Do not re-send: if this times out, the key is
            deterministic and a retry cannot create a second row.
          </span>
        </div>
      )}

      {/* ── THE WRITE DID NOT RETURN. Not a failed plan, and not a success. ── */}
      {stage === 'apply-failed' && applyFailure !== null && (() => {
        const view = applyFailureView(applyFailure, kind, deterministicId);
        return (
          <div className="rounded-xl border-2 border-rose-400 bg-rose-50/80 p-4">
            <div className="flex items-start gap-2">
              <Icon name="shield-exclamation" className="w-5 h-5 text-rose-600 mt-0.5 shrink-0" />
              <div className="min-w-0">
                <div className="text-sm font-semibold text-rose-900">{view.headline}</div>
                <div className="text-xs text-rose-900/90 mt-1 leading-snug">{view.cause}</div>
                <div className="text-[11px] text-rose-900/80 mt-2 leading-snug">{view.advice}</div>
                {view.detail !== null && (
                  <div className="text-[10px] text-slate-500 font-mono mt-2 break-all">
                    {view.detail}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── HTTP 200 AND NOTHING WRITTEN. Neither arm of the pair above. ── */}
      {stage === 'apply-no-op' && result !== null && (() => {
        const view = noOpView(result, kind);
        return (
          <div className="rounded-xl border-2 border-dashed border-slate-400 bg-slate-50 p-4">
            <div className="flex items-start gap-2">
              <Icon name="minus-circle" className="w-5 h-5 text-slate-500 mt-0.5 shrink-0" />
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-900">{view.headline}</div>
                <div className="text-xs text-slate-700 mt-1 leading-snug">{view.note}</div>
                <div className="text-[11px] text-slate-600 mt-2 leading-snug">{view.advice}</div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── APPLIED. The facts, each on its own row. No single tick over the set. ── */}
      {stage === 'applied' && result !== null && outcome !== null && (
        <div
          className={`rounded-xl border-2 p-4 ${
            outcome.clean ? 'border-emerald-300 bg-emerald-50/70' : 'border-amber-300 bg-amber-50/70'
          }`}
        >
          <div className="flex items-start gap-2">
            <Icon
              name={outcome.clean ? 'check-badge' : 'exclamation-triangle'}
              className={`w-5 h-5 mt-0.5 shrink-0 ${outcome.clean ? 'text-emerald-600' : 'text-amber-600'}`}
            />
            <div className="min-w-0 flex-1">
              <div
                className={`text-sm font-semibold ${outcome.clean ? 'text-emerald-900' : 'text-amber-900'}`}
              >
                {outcome.headline}
              </div>
              <div
                className="text-[11px] mt-1 leading-snug text-slate-600 cursor-help"
                title="Four independent facts for a retirement and three for a change record, each read from its own response field. A single tick over all of them would be the fabrication this module exists to avoid: the row can land while the audit event is buffered-only, the back-link fails and the change-log entry is missing."
              >
                {facts.length} independent facts, reported separately
              </div>
              <div className="mt-2 space-y-1.5">
                {facts.map((f) => (
                  <FactRow key={f.key} fact={f} />
                ))}
              </div>
              {(result.note ?? '').trim().length > 0 && (
                <details className="mt-2 rounded-lg border border-slate-200/60 bg-white/70">
                  <summary className="px-2 py-1.5 cursor-pointer flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-slate-700">
                      What the backend said
                    </span>
                    <span className="text-[10px] text-slate-400 shrink-0">Click to expand</span>
                  </summary>
                  <div className="px-2 pb-2 pt-1 border-t border-slate-100 text-[10px] text-slate-600 leading-snug break-words">
                    {result.note}
                  </div>
                </details>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── CONFIRM. The deliberate second act, and the LAST thing on the panel.
             TWO STAGES REACH IT, and the second one is not an oversight:

               review        a plan for these exact inputs is in hand and nothing has
                             been written. The normal path.
               apply-failed  the previous write did not RETURN. The banner directly above
                             says the row may or may not have landed and that retrying is
                             SAFE — the key is a pure function of the inputs and the put is
                             conditional — so the control that acts on that advice has to
                             exist. Telling an operator a retry is safe and then giving
                             them nothing to retry with is how they go and do it by hand.

             It renders AFTER the three outcome blocks so that on a failure the reader
             meets the failure first and the retry second. A blocking condition removes it
             entirely: an apply would be refused, so there is nothing to confirm. ── */}
      {(stage === 'review' || stage === 'apply-failed') && !issues.blocked && (
        <div className="rounded-xl border-2 border-slate-400 bg-white p-3">
          <div className="flex items-start gap-2">
            <Icon name="lock-closed" className="w-4 h-4 text-slate-500 mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-semibold text-slate-900">
                {stage === 'apply-failed'
                  ? 'Retry the write — the key is deterministic, so this cannot double-write'
                  : 'Confirm the write — a separate act from reviewing the plan'}
              </div>
              <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                <span
                  className={`${CHIP} bg-slate-50 border-slate-300 text-slate-600 cursor-help`}
                  title={TWO_FLAGS}
                >
                  <Icon name="shield-check" className="w-3 h-3" />
                  two flags, not one
                </span>
                <span
                  className={`${CHIP} bg-slate-50 border-slate-300 text-slate-600 cursor-help`}
                  title={RETRY_IS_SAFE}
                >
                  <Icon name="arrow-path" className="w-3 h-3" />
                  a second click is safe
                </span>
                <span
                  className={`${CHIP} bg-amber-50 border-amber-300 text-amber-900 cursor-help`}
                  title={NO_UNDO}
                >
                  <Icon name="archive-box" className="w-3 h-3" />
                  append-only, no undo
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={typed}
                  onChange={(e) => onTyped(e.target.value)}
                  placeholder={modelId}
                  aria-label={confirmPrompt(modelId)}
                  className="text-[11px] font-mono px-2 py-1.5 rounded-lg border border-slate-300 bg-white flex-1 min-w-[16rem]"
                />
                <button
                  type="button"
                  onClick={onApply}
                  disabled={!applyGateResult.allowed}
                  className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border font-medium transition-colors ${
                    applyGateResult.allowed
                      ? 'bg-slate-900 text-white border-slate-900 hover:bg-slate-800'
                      : 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
                  }`}
                  title={applyGateResult.reason ?? 'Write the row shown above.'}
                >
                  <Icon name="pencil-square" className="w-3.5 h-3.5" />
                  {stage === 'apply-failed' ? `${applyLabel} (retry)` : applyLabel}
                </button>
              </div>
              <div className="mt-1 text-[10px] text-slate-500">
                {confirmPrompt(modelId)}
              </div>
              {!applyGateResult.allowed && applyGateResult.reason !== null && (
                <div className="mt-1.5 text-[11px] text-slate-600 leading-snug">
                  {applyGateResult.reason}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

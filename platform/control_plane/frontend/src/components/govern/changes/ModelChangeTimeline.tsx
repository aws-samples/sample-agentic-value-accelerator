/**
 * ModelChangeTimeline — the model change record, as rows.
 *
 * `GET /api/v1/govern/models/changes`, one row per change to a model's governed state.
 * Mounted as the fifth sub-tab of Evidence (`?tab=evidence&sub=changes`), beside the
 * decommission register the module's own guide already describes as living there: "the
 * decommission register — including models retired deliberately, which stay on the record
 * rather than vanishing from the population" (UnifiedGuide.tsx:549). A change log is the
 * same artefact extended through time.
 *
 * ══════════ THE ONE THING THIS SURFACE HAS TO GET RIGHT, AND HOW IT DOES IT ══════════
 *
 * AN AWS-FORCED END-OF-LIFE AND A CHANGE WE ELECTED ARE NOT THE SAME EVENT. They differ in
 * four ways on screen, not one, because any single signal can be missed:
 *
 *   1. LEFT RAIL + FILL   amber `border-l-4` on a tinted row, vs a neutral rail on the
 *                         house white card. Visible at a glance down the column.
 *   2. ICON               `bolt` ONLY for `aws_end_of_life`. Elective types carry
 *                         check-badge / archive-box / arrows-right-left / signal / scale.
 *   3. DECIDER CHIP       the words "AWS decided" vs "We decided", on every row.
 *   4. THE DISTINCTION, STATED, in the decider chip's `title=` and in the header legend —
 *         verbatim, 60-odd words, not summarised. `title=` is this house's first choice for
 *         method and provenance text precisely so a statement this long does not become a
 *         paragraph on the page.
 *
 * A THIRD STATE EXISTS AND IS NOT A ROUNDING ERROR. An unrecognised `change_type` renders
 * dashed, grey, labelled with the RAW TOKEN, and counted as neither. Defaulting it to
 * elective would assert that somebody here chose something nobody here has seen.
 *
 * AND THE TWO SOURCES ARE CROSS-CHECKED, not merely duplicated. The backend publishes
 * `decided_by` as a computed field off `change_type`; this UI maps the same six types
 * itself. They cannot disagree on the backend and they CAN disagree here, and a genuine
 * contradiction — both sides claiming to know, differently — renders as a rose banner on
 * the row rather than a tooltip, because it means the amber rail may be attributing an AWS
 * decision to us. A newer backend serving a type this build does not model is NOT a
 * contradiction and is not flagged as one.
 *
 * THE SUCCESSOR VERDICT IS TRI-STATE. `=== true` emerald, `=== false` ROSE and bold with a
 * banner above the list, `=== null` dashed grey and in words: "the check did not run". The
 * defect this exists to catch already shipped once — sonnet-4-5 was recommended as the
 * migration target for sonnet-4-0 after AWS had marked sonnet-4-5 LEGACY. All three arms
 * are decided in `successorView()` where they are value-assertable; `tsc` cannot tell a
 * null from a false.
 *
 * ═══════════════════════ PROSE DENSITY: ZERO PARAGRAPH TAGS ════════════════════════
 *
 * (Written out rather than shown as the tag, deliberately. `countParagraphs` in the gate
 * below strips comments now, but it did not at first, and a comment ABOUT a paragraph tag
 * failing the gate that polices paragraph tags is a trap worth not re-laying.)
 *
 * `src/tests/test_model_prose_density.test.ts` caps this file at 0 paragraphs and the
 * module total at 41. The exemplar is `models/ModelRuntimeView.tsx`: 570 JSX lines, 11 card
 * shells, zero paragraphs. Every explanatory string on this surface lives in a `title=`, a
 * dashed `cursor-help` chip, or a collapsed `<details>` — and every one of them comes from
 * `modelChangeDerive.ts`, so the gate on the derive keeps the text alive even though no
 * pixel renders it permanently. Shrink what you RENDER, never what the derive RETURNS.
 *
 * TRUNCATION: `slice(0, 25)` plus `Showing n of m` plus the filter chips as the onward
 * path. There is no "show more" in Govern and inner scroll is not the fix for a tall panel.
 *
 * Gated by src/tests/test_model_change_derive.test.ts (values + this file's source).
 */

import { useEffect, useMemo, useState } from 'react';

import { governModelChangesApi, type ModelChangeLog } from '../../../api/client';
import { ProvenanceBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import { settleRead, type ReadFailure } from '../operations/readFailure';
// The write path into THIS register. It lives here because this is the surface that reads
// what it writes, and after a write that landed the read below re-runs.
import RecordModelChangeDrawer from '../writes/RecordModelChangeDrawer';
import {
  FILTER_ALL,
  MEASURED_EMPTY,
  NOT_RECORDED,
  TIMELINE_CAP,
  changeTotals,
  changeVisual,
  dayOf,
  deciderDisagreement,
  filterChips,
  linkChips,
  retrospectiveNote,
  sameFilter,
  stateDiff,
  successorView,
  timeOf,
  timelineRead,
  visibleRows,
  type ChangeFilter,
  type ModelChangeType,
} from './modelChangeDerive';
import type { ModelChangeRecord } from '../../../api/client';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm';
const CHIP = 'inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border';

/** The forced/elective vocabulary, once, at the top. Two chips, both with the statement. */
function DeciderLegend() {
  const forced = changeVisual('aws_end_of_life' satisfies ModelChangeType);
  const elective = changeVisual('migrated' satisfies ModelChangeType);
  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      <span className={`${CHIP} ${forced.chipClass} cursor-help`} title={forced.deciderDetail}>
        <Icon name={forced.icon} className="w-3 h-3" />
        AWS decided — a deadline, not a choice
      </span>
      <span
        className={`${CHIP} bg-white text-slate-600 border-slate-300 cursor-help`}
        title={elective.deciderDetail}
      >
        <Icon name={elective.icon} className="w-3 h-3" />
        We decided — reversible here
      </span>
    </div>
  );
}

/** A count with its own tooltip. Never a bare number. */
function TotalChip({
  value, label, detail, tone,
}: {
  value: number;
  label: string;
  detail: string;
  tone: 'forced' | 'elective' | 'unknown' | 'bad';
}) {
  const tones: Record<string, string> = {
    forced: 'bg-amber-50 border-amber-200/70 text-amber-900',
    elective: 'bg-slate-50 border-slate-200/70 text-slate-800',
    unknown: 'bg-slate-50 border-dashed border-slate-300 text-slate-500',
    bad: 'bg-rose-50 border-rose-200/70 text-rose-800',
  };
  return (
    <div className={`rounded-lg border px-3 py-2 cursor-help ${tones[tone]}`} title={detail}>
      <div className="text-xl font-semibold tabular-nums leading-none">{value}</div>
      <div className="text-[10px] font-medium mt-1">{label}</div>
    </div>
  );
}

/**
 * The tri-state successor verdict.
 *
 * `none` renders NOTHING rather than an "n/a" chip: a routing or threshold change has no
 * successor to name and a grey "none" chip on every such row is noise that trains the eye
 * to skip the column where the rose chip lives.
 */
function SuccessorChip({ row }: { row: ModelChangeRecord }) {
  const view = successorView(row);
  if (view.state === 'none') return null;
  return (
    <span className={`${CHIP} ${view.chipClass} cursor-help`} title={view.detail}>
      <Icon
        name={
          view.state === 'verified' ? 'check-circle'
            : view.state === 'failed' ? 'exclamation-triangle'
              // `circle-half` for the null arm, deliberately neither the tick nor the
              // warning triangle: the check did not run, so the row is half-known.
              : 'circle-half'
        }
        className="w-3 h-3"
      />
      <span className="font-mono">{view.successorId}</span>
      <span>· {view.label}</span>
    </span>
  );
}

/** The four cross-references, each with its absent arm rendered rather than dropped. */
function LinkChips({ row }: { row: ModelChangeRecord }) {
  return (
    <div className="flex items-center gap-1 flex-wrap">
      {linkChips(row).map((link) => (
        <span
          key={link.label}
          className={`${CHIP} cursor-help ${
            link.present
              ? 'bg-white/70 border-slate-200/70 text-slate-600'
              : 'bg-transparent border-dashed border-slate-300 text-slate-400 italic'
          }`}
          title={link.detail}
        >
          <span className="opacity-70">{link.label}</span>
          <span className={link.present ? 'font-mono' : ''}>{link.value}</span>
        </span>
      ))}
    </div>
  );
}

/** The before/after snapshot, collapsed, with `absent` kept distinct from `identical`. */
function SnapshotDetails({ row }: { row: ModelChangeRecord }) {
  const diff = stateDiff(row.before, row.after);
  const changedCount = diff.fields.filter((f) => f.changed).length;
  const pill =
    diff.kind === 'absent' ? 'no snapshot'
      : diff.kind === 'identical' ? 'no captured field moved'
        : `${changedCount} of ${diff.fields.length} fields`;
  const pillClass =
    diff.kind === 'absent'
      ? 'bg-slate-100 text-slate-500 border border-dashed border-slate-300'
      : diff.kind === 'identical'
        ? 'bg-slate-100 text-slate-600'
        : 'bg-indigo-100 text-indigo-700';

  return (
    <details className="rounded-lg border border-slate-200/60 bg-white/60">
      <summary className="px-2 py-1.5 cursor-pointer flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 min-w-0">
          <span className="text-[11px] font-medium text-slate-700">State snapshot</span>
          <span className={`text-[9px] px-1.5 py-0.5 rounded ${pillClass}`}>{pill}</span>
          <span className="text-[10px] text-slate-500 truncate" title={diff.note}>{diff.note}</span>
        </span>
        <span className="text-[10px] text-slate-400 shrink-0">Click to expand</span>
      </summary>
      <div className="px-2 pb-2 pt-1 border-t border-slate-100">
        {diff.fields.length === 0 ? (
          <div className="text-[10px] text-slate-500 italic">{diff.note}</div>
        ) : (
          <table className="w-full text-[10px]">
            <tbody>
              {diff.fields.map((f) => (
                <tr key={f.field} className="border-b border-slate-200/40 last:border-0">
                  <td className="py-0.5 pr-2 text-slate-500 font-mono align-top">{f.field}</td>
                  <td className="py-0.5 pr-2 text-slate-600 align-top break-all">{f.before}</td>
                  <td className="py-0.5 pr-1 text-slate-400 align-top">→</td>
                  <td
                    className={`py-0.5 align-top break-all ${
                      f.changed ? 'text-slate-900 font-medium' : 'text-slate-500'
                    }`}
                  >
                    {f.after}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="mt-1.5 pt-1.5 border-t border-slate-100 flex items-center gap-2 flex-wrap">
          <span className="text-[9px] text-slate-400 font-mono">{row.change_id}</span>
          <span className="text-[9px] text-slate-400">
            schema {row.schema_version === null || row.schema_version === undefined
              ? NOT_RECORDED
              : String(row.schema_version)}
          </span>
        </div>
      </div>
    </details>
  );
}

/** One change. Four signals separate a forced row from an elective one — see the docblock. */
function ChangeRow({ row }: { row: ModelChangeRecord }) {
  const visual = changeVisual(row.change_type);
  const day = dayOf(row.occurred_at);
  const time = timeOf(row.occurred_at);
  // Both are null on a healthy row, so neither costs a pixel when there is nothing to say.
  const disagreement = deciderDisagreement(row);
  const retrospective = retrospectiveNote(row);
  return (
    <div className={`rounded-xl p-3 space-y-2 ${visual.rowClass}`}>
      {/* The decider cross-check. A contradiction between `change_type` and the backend's
          `decided_by` means the amber rail may be attributing an AWS decision to us, or
          the reverse — the one thing this surface exists to get right — so it is rendered
          ABOVE the row's own claim rather than inside a tooltip on it. */}
      {disagreement !== null && (
        <div className="rounded-lg border border-rose-300 bg-rose-100/80 px-2 py-1 flex items-start gap-1.5">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-rose-700 mt-0.5 shrink-0" />
          <span className="text-[10px] text-rose-900 leading-snug">{disagreement}</span>
        </div>
      )}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2 min-w-0">
          <Icon
            name={visual.icon}
            className={`w-4 h-4 mt-0.5 shrink-0 ${
              visual.decider === 'forced' ? 'text-amber-600'
                : visual.decider === 'unknown' ? 'text-slate-400'
                  : 'text-slate-500'
            }`}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className={`${CHIP} ${visual.chipClass} cursor-help`} title={visual.meaning}>
                {visual.label}
              </span>
              <span
                className={`${CHIP} cursor-help ${
                  visual.decider === 'forced'
                    ? 'bg-amber-200/70 border-amber-400 text-amber-900 font-semibold'
                    : visual.decider === 'unknown'
                      ? 'bg-slate-100 border-dashed border-slate-300 text-slate-500 italic'
                      : 'bg-white border-slate-300 text-slate-600'
                }`}
                title={visual.deciderDetail}
              >
                {visual.deciderLabel}
              </span>
              <SuccessorChip row={row} />
            </div>
            <div className="mt-1 min-w-0">
              <div className="text-xs font-semibold text-slate-900 truncate">
                {row.display_name || row.model_id || NOT_RECORDED}
              </div>
              {/* The canonical id stays visible even when a display name exists: the id is
                  the join key an examiner checks, and the name is not unique. */}
              {row.display_name && (
                <div className="text-[10px] text-slate-500 font-mono truncate">{row.model_id}</div>
              )}
            </div>
          </div>
        </div>
        <div className="text-right shrink-0">
          <div className={`text-[11px] tabular-nums ${day === NOT_RECORDED ? 'text-slate-400 italic' : 'text-slate-700'}`}>
            {day}
          </div>
          {time !== '' && <div className="text-[10px] text-slate-400 tabular-nums">{time}</div>}
        </div>
      </div>

      <div className="flex items-baseline gap-2 text-[11px]">
        <span className="text-slate-400 shrink-0">by</span>
        <span className={row.actor ? 'text-slate-700' : 'text-slate-400 italic'}>
          {row.actor || NOT_RECORDED}
        </span>
        <span className="text-slate-300">·</span>
        <span
          className={`truncate ${row.reason ? 'text-slate-600 cursor-help' : 'text-slate-400 italic'}`}
          title={row.reason || 'No reason was recorded for this change.'}
        >
          {row.reason || 'no reason recorded'}
        </span>
      </div>

      <div className="flex items-center gap-1 flex-wrap">
        <LinkChips row={row} />
        {/* `=== false` only. A null `before_precedes_change` is "not measured" and must
            not render as a defect. */}
        {retrospective !== null && (
          <span
            className={`${CHIP} bg-amber-100 text-amber-900 border-amber-300 cursor-help`}
            title={retrospective}
          >
            <Icon name="arrow-uturn-left" className="w-3 h-3" />
            before snapshot is retrospective
          </span>
        )}
        {row.state_capture_note && (
          <span
            className={`${CHIP} bg-slate-50 text-slate-500 border-dashed border-slate-300 italic cursor-help`}
            title={row.state_capture_note}
          >
            snapshot incomplete
          </span>
        )}
      </div>
      <SnapshotDetails row={row} />
    </div>
  );
}

export interface ModelChangeTimelineProps {
  /**
   * The model selected by the shared `?model=` pill, used ONLY to offer an extra filter
   * chip — and only when at least one row matches it. It does NOT scope the read: the pill
   * selects from `MODELS` (the mock registry) and `model_id` here comes off the wire, so
   * scoping the request to it would silently empty the register on a population mismatch.
   */
  scopeModelId?: string | null;
}

export default function ModelChangeTimeline({ scopeModelId }: ModelChangeTimelineProps) {
  const [payload, setPayload] = useState<ModelChangeLog | null>(null);
  const [failure, setFailure] = useState<ReadFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<ChangeFilter>(FILTER_ALL);

  /**
   * The record-a-change drawer. LOCAL STATE, SET BY A CLICK.
   *
   * `?model=` reaches this component as `scopeModelId` and is passed to the drawer as a
   * PRESELECTION for its model picker — a control the operator can change. It cannot open
   * the drawer, fill its reason, or satisfy its confirmation. A URL may PRESELECT; a URL
   * may never ACT.
   */
  const [recordOpen, setRecordOpen] = useState(false);

  /**
   * Bumped after a write that landed, to re-run the read below.
   *
   * The whole point of putting the action on the register: the operator sees the row they
   * just wrote appear in the log, not a toast claiming it did. Fired only on
   * `applied === true` — an apply that returned 200 and wrote nothing does not refresh,
   * because a reload then would dress a no-op as a consequence.
   */
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    let active = true;
    // `settleRead` rather than `.catch(() => null)`: a 404 — a backend older than this UI —
    // must be reported as "no endpoint here" and not as a generic failure, and a 60s client
    // abort must not be reported as a backend outage. See operations/readFailure.ts.
    //
    // NO ARGUMENTS. The whole log, unfiltered: the endpoint's `model_id` filter makes
    // `total` the FILTERED count, and filtering server-side would make the register's size
    // unknowable from this surface. Filtering happens client-side over the returned page,
    // with `stored_total` printed beside it.
    setLoading(true);
    setFailure(null);
    settleRead(governModelChangesApi.list(), 'The model change log read')
      .then((settled) => {
        if (!active) return;
        if (settled.ok) { setPayload(settled.payload); setFailure(null); }
        else { setPayload(null); setFailure(settled.failure); }
        setLoading(false);
      });
    return () => { active = false; };
  }, [reloadNonce]);

  const read = useMemo(
    () => timelineRead({ loading, failure, payload }),
    [loading, failure, payload],
  );
  const totals = useMemo(() => changeTotals(read.rows), [read.rows]);
  const chips = useMemo(() => filterChips(read.rows, scopeModelId), [read.rows, scopeModelId]);
  const view = useMemo(
    () => visibleRows(read.rows, filter, TIMELINE_CAP, read.storedTotal),
    [read.rows, filter, read.storedTotal],
  );

  return (
    <div className="space-y-3">
      <RecordModelChangeDrawer
        open={recordOpen}
        onClose={() => setRecordOpen(false)}
        // PRESELECTION ONLY: it fills the drawer's model picker, which the operator can
        // change. It does not scope the read above and it cannot trigger a write.
        initialModelId={scopeModelId ?? null}
        // Re-read the log after a write that actually landed, so the row appears here
        // rather than being claimed by a toast.
        onApplied={() => setReloadNonce((n) => n + 1)}
      />
      <div className={CARD}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3
                className="text-sm font-semibold text-slate-900 cursor-help"
                title="One row per change to a model's governed state, written by AVA at the moment the change was made. The register is what makes 'we approved this, then AWS end-of-lifed it, then we migrated off it' a readable sequence rather than three unrelated current-state readings. Rows are never edited and a decommissioned model stays on the record rather than vanishing from the model list."
              >
                Model change record
              </h3>
              <ProvenanceBadge
                loading={read.kind === 'reading'}
                live={read.live}
                source="govern/models/changes"
                integration="Model change register (DynamoDB decision store)"
                detail={read.detail}
              />
            </div>
            <div className="mt-2">
              <DeciderLegend />
            </div>
          </div>
          {/* The right-hand group: the act, then the counts. One container so the act does
              not land between the heading and the tiles under `justify-between`. */}
          <div className="flex items-start gap-2 shrink-0">
            {/* THE ACT. It opens a drawer and writes nothing: the drawer plans first,
                shows the exact row with its table and region, and asks for the model id
                to be typed back before the write control is enabled. Offered on EVERY
                read arm, including the failed one — a log that could not be read is still
                a log a change can be recorded into, and hiding the action behind a
                successful read would make a degraded read look like a closed surface. */}
            <button
              type="button"
              onClick={() => setRecordOpen(true)}
              className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border font-medium bg-white text-slate-800 border-slate-300 hover:bg-slate-100 transition-colors shrink-0"
              title="Add a row to this register. Opens a dry run first: nothing is written until the exact row, the table and the region are on screen and the model id has been typed back. Four of the six change types can be recorded by hand; an approval and a retirement are auto-written by the decisions that cause them."
            >
              <Icon name="plus" className="w-3.5 h-3.5" />
              Record a change
            </button>
            {read.kind === 'rows' && (
            <div className="flex items-center gap-2">
              <TotalChip
                value={totals.forced}
                label="AWS-forced"
                tone="forced"
                detail={changeVisual('aws_end_of_life' satisfies ModelChangeType).deciderDetail}
              />
              <TotalChip
                value={totals.elective}
                label="our decisions"
                tone="elective"
                detail={changeVisual('migrated' satisfies ModelChangeType).deciderDetail}
              />
              {totals.unrecognised > 0 && (
                <TotalChip
                  value={totals.unrecognised}
                  label="unrecognised"
                  tone="unknown"
                  detail={changeVisual('__unknown__').deciderDetail}
                />
              )}
              {totals.successorFailed > 0 && (
                <TotalChip
                  value={totals.successorFailed}
                  label="failed successors"
                  tone="bad"
                  detail="Changes naming a successor that was checked and did NOT satisfy ACTIVE + evaluated + approved. Do not migrate onto these on the strength of the row."
                />
              )}
            </div>
            )}
          </div>
        </div>
      </div>

      {/* ── The read did not answer. NOT an empty history, and not styled like one. ── */}
      {read.kind === 'failed' && (
        <div className="rounded-xl border-2 border-dashed border-amber-300 bg-amber-50/60 p-4">
          <div className="flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-amber-900">{read.headline}</div>
              <div className="text-xs text-amber-900/90 mt-1 leading-snug">{read.detail}</div>
              {failure?.detail && (
                <div className="text-[10px] text-slate-500 font-mono mt-2 break-all">
                  {failure.detail}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── MEASURED ZERO: the log answered and the register is empty. Neutral, not amber,
             not dashed, and it carries a check rather than a warning — because an empty
             register is a true reading of this account, not a defect in the read. ── */}
      {read.kind === 'empty' && (
        <div className={CARD}>
          <div className="flex items-start gap-2">
            <Icon name="check-circle" className="w-5 h-5 text-slate-400 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-800">{MEASURED_EMPTY}</div>
              <div className="text-xs text-slate-600 mt-1 leading-snug">{read.detail}</div>
            </div>
          </div>
        </div>
      )}

      {read.kind === 'reading' && (
        <div className={CARD}>
          <div className="h-4 w-64 bg-slate-100 rounded animate-pulse" />
          <div className="h-24 mt-3 bg-slate-50 rounded animate-pulse" />
        </div>
      )}

      {read.kind === 'rows' && (
        <>
          {/* The banner. `=== false` only — a `null` verdict must never raise it. */}
          {totals.successorFailed > 0 && (
            <div className="rounded-xl border-2 border-rose-300 bg-rose-50/70 p-4">
              <div className="flex items-start gap-2">
                <Icon name="shield-exclamation" className="w-5 h-5 text-rose-600 mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-rose-900">
                    {totals.successorFailed} of {totals.total} changes name a successor that FAILED verification
                  </div>
                  <div
                    className="text-xs text-rose-900/90 mt-1 leading-snug cursor-help"
                    title="Verification requires all three of: ACTIVE in AWS, evaluated, and approved in this account. This exact defect shipped once — the old surface recommended sonnet-4-5 as the migration target for sonnet-4-0 AFTER AWS had marked sonnet-4-5 LEGACY. A separate count is kept for successors whose check did not RUN, which is a different and much weaker claim."
                  >
                    Do not migrate onto these. {totals.successorUnverified} further change
                    {totals.successorUnverified === 1 ? '' : 's'} name a successor whose check
                    did not run — unknown, not failed.
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="flex items-center gap-1.5 flex-wrap">
            {chips.map((chip) => {
              const active = sameFilter(chip.filter, filter);
              return (
                <button
                  key={`${chip.filter.kind}:${chip.label}`}
                  onClick={() => setFilter(chip.filter)}
                  title={chip.detail}
                  className={`text-[11px] px-2 py-1 rounded-lg border transition-colors ${
                    active
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white/70 text-slate-600 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {chip.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-slate-500">{view.summary}</span>
            {/* The page-budget disclosure. Every count on this surface is a FLOOR while
                this is set, and a floor presented as a total is the quiet version of the
                fabrication this whole module replaced. */}
            {read.floorNote !== null && (
              <span
                className={`${CHIP} bg-amber-50 text-amber-900 border-amber-300 cursor-help`}
                title={read.floorNote}
              >
                <Icon name="exclamation-triangle" className="w-3 h-3" />
                page, not the whole log — counts are a floor
              </span>
            )}
          </div>

          {view.rows.length === 0 ? (
            <div className={CARD}>
              <div className="text-xs text-slate-500 italic">
                No recorded change matches this filter. {view.total} change
                {view.total === 1 ? '' : 's'} are in the register.
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {view.rows.map((row) => (
                <ChangeRow key={row.change_id} row={row} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

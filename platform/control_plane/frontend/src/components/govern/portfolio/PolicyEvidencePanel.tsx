/**
 * Store-wide: did a POLICY decide each approval, or did nothing decide it?
 *
 * WHY THIS SITS ON THE PORTFOLIO TAB AND NOT ON THE PER-USE-CASE PANEL. These figures are
 * ONE fact about ONE read of the whole approval store. Restating them beside a single use
 * case invites a reader to believe that row was measured independently, which is the reason
 * the backend keeps `ApprovalScopeCoverage` separate from `UseCaseApprovalsResponse`. It
 * renders above `<UseCaseApprovals />` as a store-wide header, never inside it.
 *
 * TWO SIGNALS, NOT MERGED HERE EITHER. The backend goes to the trouble of partitioning the
 * store twice - once by the tri-state fields, once by the legacy `policy_id` +
 * `verdict_snapshot` evidence - because a WIRING gap (the engine was never consulted) and a
 * POLICY gap (consulted, nothing matched) have different fixes. Collapsing them at the
 * display site would undo that distinction one layer further out than the aggregate did.
 *
 * THE ONE RULE THAT MATTERS MOST: `field_gap_rate` IS NULL WHEN NO ROW CARRIES THE FIELDS,
 * and null renders as NOT MEASURED. Rendering 0% there would tell an operator there are no
 * governance gaps, over a signal that has measured nothing at all - and measured 2026-12-02
 * that is the live state (0 of 94 rows carry the fields). `fields_coverage_rate` of 0.0 is a
 * REAL measurement by contrast - rows exist and none carries the fields - so it renders as a
 * number. The two zeros mean opposite things and the component must not blur them.
 */
import type { ReactNode } from 'react';

import { Icon } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import type { ApprovalScopeCoverage } from '../../../api/client';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** A rate as a percentage, or the NOT-MEASURED marker when the denominator was empty. */
function Pct({ value }: { value: number | null }) {
  if (value === null) {
    return (
      <span className="text-slate-400 font-normal text-xs" title="No denominator: nothing was measured, so there is no rate. This is not zero.">
        not measured
      </span>
    );
  }
  return <span>{(value * 100).toFixed(1)}%</span>;
}

function Stat({
  label, value, tone = 'slate', caption,
}: {
  label: string;
  value: ReactNode;
  tone?: 'slate' | 'amber' | 'emerald';
  caption?: string;
}) {
  const toneCls =
    tone === 'amber' ? 'text-amber-700'
    : tone === 'emerald' ? 'text-emerald-700'
    : 'text-slate-900';
  return (
    <div className="min-w-0">
      <div className="text-[11px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`text-lg font-semibold tabular-nums ${toneCls}`}>{value}</div>
      {caption ? <div className="text-[11px] text-slate-500 mt-0.5">{caption}</div> : null}
    </div>
  );
}

export default function PolicyEvidencePanel({
  coverage, coverageError,
}: {
  coverage: ApprovalScopeCoverage | null;
  coverageError: string | null;
}) {
  // THE READ FAILED. Said plainly rather than rendered as an empty census: zeros here would
  // read as "no governance gaps", which is the reassuring direction and therefore the one
  // that must never be guessed.
  if (coverageError) {
    return (
      <div className={`${CARD} p-4`}>
        <div className="flex items-start gap-2 text-xs text-amber-800">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            The approval store could not be read, so the policy-evidence census is{' '}
            <span className="font-medium">unknown rather than empty</span>. {coverageError}
          </span>
        </div>
      </div>
    );
  }

  if (!coverage) return null;

  // `policy_evidence` is null when the read was not live. The backend refuses that
  // combination outright, so this is a belt-and-braces branch rather than a likely one.
  const ev = coverage.policy_evidence;
  if (!coverage.live || !ev) {
    return (
      <div className={`${CARD} p-4`}>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-start gap-2 text-xs text-slate-600">
            <Icon name="information-circle" className="w-4 h-4 mt-0.5 shrink-0 text-slate-400" />
            <span>
              No policy-evidence census was published for this read, so whether a policy
              decided these approvals is <span className="font-medium">unanswered</span>.
            </span>
          </div>
          <LiveDataBadge
            live={coverage.live}
            source={coverage.source}
            detail={coverage.note ?? undefined}
          />
        </div>
      </div>
    );
  }

  const fieldsPresent = ev.store_total - ev.fields_absent;

  return (
    <div className={`${CARD} p-4 space-y-3`}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-900">
            Did a policy decide these approvals?
          </h2>
          <p className="text-xs text-slate-600 mt-0.5 max-w-3xl">
            One fact about one read of the whole approval store, which is why it sits here and
            not beside any single use case. An approved row that no policy decided is not an
            approval - it is an absence wearing one.
          </p>
        </div>
        <LiveDataBadge
          live={coverage.live}
          source={coverage.source}
          detail={coverage.note ?? undefined}
        />
      </div>

      {/* ── the signal that can answer the question today ── */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-1">
        <Stat label="Queue rows" value={ev.store_total} caption="the denominator" />
        <Stat
          label="No policy evidence"
          value={<Pct value={ev.evidence_absent_rate} />}
          tone={ev.evidence_absent > 0 ? 'amber' : 'slate'}
          caption={`${ev.evidence_absent} of ${ev.store_total} carry neither a policy id nor a verdict snapshot`}
        />
        <Stat
          label="Approved anyway"
          value={ev.approved_without_evidence}
          tone={ev.approved_without_evidence > 0 ? 'amber' : 'slate'}
          caption="approved, and unable to name the approving policy"
        />
        <Stat
          label="Policy identified"
          value={ev.evidence_complete}
          tone="emerald"
          caption="policy id AND the verdict as it stood at decision time"
        />
      </div>

      {ev.evidence_partial > 0 ? (
        <div className="flex items-start gap-2 text-xs text-slate-600 border-t border-slate-100 pt-2">
          <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>
            <span className="font-medium text-slate-800">{ev.evidence_partial}</span> row(s)
            carry exactly one of policy id / verdict snapshot. Counted apart from both: an id
            without a snapshot cannot prove what the policy said, and a snapshot without an id
            cannot say which policy it was.
          </span>
        </div>
      ) : null}

      {/* ── the wiring-gap / policy-gap split, which today measures nothing ── */}
      <div className="border-t border-slate-100 pt-3">
        <div className="flex items-center justify-between gap-3 mb-2">
          <span className="text-[11px] uppercase tracking-wide text-slate-500">
            Gap type (wiring vs policy)
          </span>
          <span className="text-xs text-slate-500">
            measured on <span className="tabular-nums font-medium text-slate-700">{fieldsPresent}</span> of{' '}
            <span className="tabular-nums">{ev.store_total}</span> rows
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <Stat
            label="Gap rate"
            value={<Pct value={ev.field_gap_rate} />}
            tone={ev.field_gap_rate !== null && ev.field_gap_rate > 0 ? 'amber' : 'slate'}
          />
          <Stat label="Wiring gaps" value={ev.fields_wiring_gap} caption="engine never consulted" />
          <Stat label="Policy gaps" value={ev.fields_policy_gap} caption="consulted, no rule matched" />
          <Stat label="A rule matched" value={ev.fields_governed} tone="emerald" />
        </div>
        {fieldsPresent === 0 ? (
          <div className="flex items-start gap-2 text-xs text-slate-600 mt-2">
            <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
            <span>
              No row carries the fields this split is derived from, so the gap rate is{' '}
              <span className="font-medium text-slate-800">not measured</span> rather than
              zero. The writer sets them on every row, so this means no stored row was written
              by it - the signal is forward-looking, not clean.
            </span>
          </div>
        ) : null}
        {ev.fields_store_unreadable > 0 ? (
          <div className="flex items-start gap-2 text-xs text-amber-800 mt-2">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>
              <span className="font-medium">{ev.fields_store_unreadable}</span> decision(s)
              were taken while the policy store itself could not be read. That is a third
              state: neither governed nor a gap.
            </span>
          </div>
        ) : null}
      </div>

      {coverage.truncated ? (
        <div className="flex items-start gap-2 text-xs text-amber-800 border-t border-slate-100 pt-2">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>
            The scan was capped, so every count above is a{' '}
            <span className="font-medium">floor</span> and every rate is computed over the
            rows that were read.
          </span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * OpsCompliance — Operations to GRC bridge, narrowed to what is actually measurable.
 *
 * WHAT THIS FILE USED TO DO, AND WHY IT CHANGED
 * ---------------------------------------------
 * It rendered six tabs of fabricated content: a 87.3% "Compliance Score", six frameworks with
 * invented compliant/at-risk/non-compliant counts, three incidents mapped to controls, four
 * policy violations, four change-compliance records, five evidence artefacts and three
 * scheduled audits — roughly 340 lines of literals, behind a single page badge. The only live
 * read was `useComplianceMapping()`, which was a stub that fetched nothing, so the badge could
 * never flip and every number on screen was a literal.
 *
 * `useComplianceMapping` is now wired, and its own contract says what it will and will not
 * hand back: `mapping` stays `null` for ever, because `ComplianceMappingData` is a dashboard
 * shape and four of its seven KPIs have no measurable source (`complianceScoreTrend` needs
 * coverage history nobody stores; `policyViolationsFromOps` and `auditFindingsOpen` have no
 * store at all; `changeCompliancePct` has no denominator). Its `incidentImpacts`,
 * `policyViolations`, `changeCompliance` and `audits` collections have no backing store
 * either. The hook says: render `coverage` and `frameworks` instead. This file now does
 * exactly that, and the literals are gone rather than being re-badged as "Demo" — a demo badge
 * over an invented compliance score is still an invented compliance score on a GRC screen.
 *
 * WHAT IS MEASURED HERE (three sources, counted, never OR-ed)
 * ----------------------------------------------------------
 *   1. `useComplianceMapping()`  -> frameworks + per-framework coverage, derived from ACTUAL
 *      AVA control state. `coverage_percentage` is a server-side number over a real
 *      denominator; it is shown as sent and never recomputed from a filtered list.
 *   2. `useEvidenceGaps(fw)`     -> requirements with NO AVA control mapped (findings), plus
 *      the server's count of mapped-but-unevidenced controls.
 *   3. `useAuditEvidence(fw)`    -> the evidence items themselves, with per-item provenance.
 *
 * Same backend as the sibling Evidence tab (`/govern/compliance-evidence/**`). Those endpoints
 * carry NO live/source/note envelope, so honesty lives one level down, per item, in
 * `ComplianceEvidenceItem.provenance`: 'measured' means read from its named source,
 * 'illustrative' means a worked example. The backend DEFAULTS `provenance` to 'illustrative',
 * so this file tests FOR 'measured' and treats a missing value as not-measured.
 *
 * THE THREE DISTINCTIONS THIS SCREEN EXISTS TO KEEP APART
 * ------------------------------------------------------
 *   covered      — a framework requirement with an AVA control mapped AND evidence for it.
 *   UNCOVERED    — no AVA control mapped at all. This IS a finding. Rose, counted, listed.
 *   UNMEASURED   — mapped but no evidence read, or a control outside the evidence sweep, or a
 *                  read that failed. NOT a finding, NOT zero. Em dash, muted slate, named.
 *
 * Every ratio on this page prints its denominator. A percentage is only ever shown next to the
 * `covered/total` it came from, and a framework with zero controls reads "no denominator"
 * rather than "0%".
 *
 * COVERAGE IS COLLECTION-DEPENDENT, AND THAT USED TO RACE ITSELF HERE
 * ------------------------------------------------------------------
 * The backend COLLECTS a control's evidence on first read, and the evidence store is
 * IN-MEMORY. So a coverage response taken before the evidence sweep finishes summarises a
 * store that the sweep is still filling: this tab read `0 of 7` for SOC 2 in rose while the
 * sibling Evidence tab read `1 of 7` for the same account a moment later. Two GRC surfaces
 * disagreeing about a compliance percentage is the worst failure this screen can produce, so
 * coverage is now held behind a skeleton until one post-sweep re-read has been issued — the
 * same `coverageSynced` gate `AuditEvidence.tsx` uses, applied to BOTH coverage readers here
 * (`useComplianceMapping`, estate-wide, and `useEvidenceGaps`, per framework).
 *
 * A zero is also no longer painted rose on a framework that has never had a collection
 * attempt. `last_updated: null` on a coverage row is the documented signal that nothing has
 * been collected for it in this backend process, and 0% under that condition is a cold-start
 * floor, not a measured compliance failure. Those rows are muted and say so, and each one
 * carries a Collect action (`POST .../collect-all`) so the reader can turn the floor into a
 * measurement instead of reading a fabricated finding. Only the SELECTED framework is ever
 * swept on mount, so without that per-row action most controls in the estate never have a
 * collection attempted at all.
 *
 * `illustrative` is never flattened into `collected` anywhere below. A collected illustrative
 * item is a worked example the collector produced; it does not cover a control and it is not
 * evidence an auditor can rely on. That distinction is the point of the screen.
 */

// One import path, deliberately: fourteen hook names collide across five files in this
// directory with opposite contracts. `useOpsLiveData` is where the compliance-evidence hooks
// actually call the API (`useComplianceMapping` / `useAuditEvidence` / `useEvidenceGaps` are
// real reads here, not the sleep-then-empty stubs that share this module with them), so the
// specifier is spelled out rather than re-exported through an index.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons';
import StatCard from '../StatCard';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import EmptyState from '../EmptyState';
import {
  useComplianceMapping,
  useAuditEvidence,
  useEvidenceGaps,
  type BulkCollectResponse,
  type ComplianceFramework,
  type FrameworkCoverageResponse,
  type ComplianceEvidenceItem,
  type ControlMapping,
  type EvidenceGap,
  type OpsReadState,
} from './useOpsLiveData';

// ============================================================================
// Constants
// ============================================================================

/** Framework inspected until the reader picks another. SOC 2 is the one with real AVA mappings. */
const DEFAULT_FRAMEWORK: ComplianceFramework = 'soc2';

/**
 * How many controls the evidence sweep covers. Passed explicitly rather than left to the
 * hook's default so this component KNOWS the window: a control at index >= this value has
 * unknown evidence, not zero, and is rendered as such.
 */
const EVIDENCE_SWEEP_CAP = 12;

/**
 * What a cold framework reads, in one place so it stays verbatim wherever it appears.
 *
 * It exists because "0%" and "0% because nobody looked" are different statements and only one
 * of them is a finding. Rendered only when both signals agree that nothing was collected: the
 * coverage row carries no `last_updated` AND the sweep returned no measured item.
 */
const NO_EVIDENCE_COPY =
  'No evidence has been collected for this framework. Coverage reads 0% because nothing was ' +
  'attempted, not because controls failed.';

/**
 * The evidence store's lifetime, which decides how long any percentage on this page survives.
 *
 * ── 2026-11-20: THIS IS A FALLBACK NOW, AND IT USED TO BE THE WHOLE DISCLOSURE ──────────
 * It is a HAND-WRITTEN PARAPHRASE of the server's `note`, and the paraphrase dropped two of
 * that note's three clauses. The backend ships `STORAGE_NOT_PERSISTED_NOTE`
 * (`backend/src/models/govern_compliance_evidence.py:242`) on every coverage row, and read
 * on 2026-11-20 it says — beyond the restart clause this sentence does carry — that "with
 * multiple worker processes each worker holds a different store, so two identical requests
 * can return different results", and that "despite the 'Evidence Chain' name there is no
 * hash chain, digest or chain of custody: nothing here is tamper-evident. Do not treat this
 * as a durable or auditable record."
 *
 * Neither of those reached this page. The second is the consequential one: a compliance
 * screen that discloses only "it resets on restart" invites the reading that what IS there
 * is an auditable record, which the producer explicitly denies. That is the defect class
 * this pass exists for — a caveat the backend published with no route to the surface — and
 * the paraphrase is WHY it had no route: restating a note in your own words silently fixes
 * it at the moment you wrote it, so later clauses never arrive.
 *
 * `evidenceStoreDisclosure` renders the server's own string verbatim. This constant is used
 * only when the response published no note, and the fallback SAYS it is partial rather than
 * passing itself off as the whole disclosure.
 */
const IN_MEMORY_CAVEAT =
  'The evidence store is in memory, so a backend restart discards every collected item and ' +
  'coverage returns to this floor.';

/**
 * What the coverage read itself says about the durability and standing of the store its
 * percentages were computed over.
 *
 * `persisted` is read as a THREE-state value and `=== true` is the only arm that licenses
 * presenting any figure here as stored state. `undefined` means the response could not say
 * — a backend predating the field — and reading that as `true` is the substitution the
 * field's own contract in `client.ts` forbids in as many words ("an ABSENT `persisted` is
 * NOT `true`"). The rows are the population rather than a single framework: they all come
 * from one store, so one disagreeing row means the response is no longer self-consistent
 * and the page should say so instead of picking a winner.
 */
export type EvidenceStoreDisclosure = {
  /** `true` = durable. `false` = process memory. `null` = the response did not say. */
  persisted: boolean | null;
  /** The server's own words, verbatim, or `null` when it published none. */
  note: string | null;
  /** True when the rows disagree about `persisted`, which no single row can reveal. */
  inconsistent: boolean;
};

export function evidenceStoreDisclosure(
  rows: FrameworkCoverageResponse[],
): EvidenceStoreDisclosure | null {
  if (rows.length === 0) return null;
  const flags = rows.map(r => (typeof r.persisted === 'boolean' ? r.persisted : null));
  const distinct = [...new Set(flags)];
  const notes = rows.map(r => r.note).filter((n): n is string => !!n);
  return {
    persisted: distinct.length === 1 ? distinct[0] : null,
    // Verbatim, and the FIRST one rather than a join: every row carries the same constant,
    // so concatenating them would print the same paragraph once per framework.
    note: notes.length > 0 ? notes[0] : null,
    inconsistent: distinct.length > 1,
  };
}

type SectionId = 'coverage' | 'gaps' | 'evidence' | 'linkage';

const SECTIONS: { id: SectionId; label: string }[] = [
  { id: 'coverage', label: 'Framework Coverage' },
  // Was 'Unmapped Controls', pointed at `gap_controls`. That set is a structural zero on every
  // framework the service ships - each requirement does have an AVA control mapped - so the tab
  // was honest and permanently empty, while the actionable set (mapped, no measured evidence)
  // had nowhere to be seen. Both are shown now, pending first, and the unmapped list keeps its
  // measured-zero empty state rather than being deleted: it is the stronger finding if it ever
  // returns a row.
  { id: 'gaps', label: 'Unevidenced Controls' },
  { id: 'evidence', label: 'Evidence & Provenance' },
  { id: 'linkage', label: 'Ops Linkage' },
];

const PRIORITY_WEIGHT: Record<EvidenceGap['priority'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const PRIORITY_CHIP: Record<EvidenceGap['priority'], string> = {
  critical: 'bg-rose-100 text-rose-700 border-rose-200',
  high: 'bg-orange-100 text-orange-700 border-orange-200',
  medium: 'bg-amber-100 text-amber-700 border-amber-200',
  low: 'bg-slate-100 text-slate-600 border-slate-200',
};

/**
 * Presentation for the four outcomes of one read (see `OpsReadProvenance`). Only 'rows' is
 * green; 'measured-empty' gets its own teal so a reachable-but-empty source is visibly
 * distinct from a broken one without being alarming, and neither 'not-configured' nor 'failed'
 * can be mistaken for a measurement.
 */
const STATE_CHIP: Record<OpsReadState, { label: string; cls: string; icon: IconName }> = {
  rows: { label: 'Measured', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: 'check-circle' },
  'measured-empty': { label: 'Measured, empty', cls: 'bg-teal-50 text-teal-700 border-teal-200', icon: 'circle' },
  'not-configured': { label: 'No store', cls: 'bg-slate-50 text-slate-500 border-slate-200', icon: 'minus-circle' },
  failed: { label: 'Read failed', cls: 'bg-rose-50 text-rose-700 border-rose-200', icon: 'exclamation-triangle' },
};

/** Human names for the `source` strings the hooks report. */
const SOURCE_LABELS: Record<string, string> = {
  'ava-control-state': 'AVA control state',
  'compliance-evidence': 'compliance-evidence service',
  'request-failed': 'request failed',
  'not-configured': 'no store configured',
  pending: 'not yet read',
  unknown: 'source not stated',
};

function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

// ============================================================================
// Small honest-rendering primitives
// ============================================================================

/**
 * The one way this file renders "we did not measure this". Muted slate: not success, not
 * alarm. Always carries a reason in the tooltip, because an em dash with no explanation is
 * indistinguishable from a rendering bug.
 */
function Unmeasured({ reason, className = '' }: { reason: string; className?: string }) {
  return (
    <span className={`text-slate-400 cursor-help ${className}`} title={reason}>
      &mdash;
    </span>
  );
}

/** `n/d`, always with the denominator. Never a bare numerator, never a bare percentage. */
function Ratio({
  numerator,
  denominator,
  tone = 'text-slate-700',
}: {
  numerator: number;
  denominator: number;
  tone?: string;
}) {
  return (
    <span className={`font-medium ${tone}`}>
      {numerator}
      <span className="text-slate-400 font-normal">/{denominator}</span>
    </span>
  );
}

/**
 * The server's `coverage_percentage`, shown only alongside the ratio it came from. A framework
 * with no controls has no denominator, so it gets that phrase rather than "0%" — 0% would
 * assert a measured failure to cover controls that do not exist.
 *
 * A 0% on a framework with no collection timestamp is labelled as such. The number is the
 * server's and it is shown, but unqualified it reads as "these controls failed" when what
 * happened is that nothing was attempted.
 */
function Percent({
  pct,
  denominator,
  lastUpdated,
}: {
  pct: number;
  denominator: number;
  lastUpdated?: string | null;
}) {
  if (denominator <= 0) {
    return (
      <span className="text-slate-400" title="This framework reports no controls, so there is no denominator to take a percentage of.">
        no denominator
      </span>
    );
  }
  if (pct === 0 && !lastUpdated) {
    return (
      <span
        className="text-slate-400"
        title={`${NO_EVIDENCE_COPY} ${IN_MEMORY_CAVEAT} Use Collect on this row to attempt every control in it.`}
      >
        0% — not collected
      </span>
    );
  }
  return <span className="text-slate-500">{pct.toFixed(1)}%</span>;
}

/**
 * The store's own standing, rendered from the response rather than described.
 *
 * Deliberately NOT collapsed behind a disclosure toggle and not reduced to a tooltip: it
 * qualifies every percentage in the table beneath it, and the clause the old paraphrase
 * dropped ("nothing here is tamper-evident") is the one a reader of a compliance screen is
 * most likely to assume the other way.
 */
function StoreDisclosure({ rows }: { rows: FrameworkCoverageResponse[] }) {
  const disclosure = evidenceStoreDisclosure(rows);
  if (!disclosure) return null;
  // `=== true` is the only arm that may present these figures as stored state. Absent is
  // rendered as absent, never as durable.
  if (disclosure.persisted === true && !disclosure.inconsistent) return null;
  const headline =
    disclosure.persisted === false
      ? 'These percentages are not a stored record.'
      : disclosure.inconsistent
        ? 'This response disagrees with itself about whether the evidence store is durable.'
        : 'This response did not say whether the evidence store is durable.';
  return (
    <div className="mx-4 mt-3 mb-1 rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2 flex items-start gap-2">
      <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-500 flex-shrink-0 mt-0.5" />
      <div className="text-[11px] text-amber-900 leading-relaxed">
        <span className="font-semibold">{headline}</span>{' '}
        {disclosure.note ?? (
          <>
            {IN_MEMORY_CAVEAT} This read published no durability note of its own, so that
            sentence is this page&apos;s own summary and may be incomplete — it is not the
            server&apos;s wording.
          </>
        )}
      </div>
    </div>
  );
}

function StateChip({ state }: { state: OpsReadState }) {
  const cfg = STATE_CHIP[state];
  return (
    <span className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border ${cfg.cls}`}>
      <Icon name={cfg.icon} className="w-3 h-3" />
      {cfg.label}
    </span>
  );
}

/**
 * One line of provenance for one source: what was read, what the read established, and the
 * store's own words about it, verbatim. Gated on `loading` so the PENDING_READ sentinel
 * ('failed' / 'pending') is never rendered as a real failure.
 */
function ProvenanceRow({
  name,
  endpoint,
  loading,
  state,
  source,
  note,
}: {
  name: string;
  endpoint: string;
  loading: boolean;
  state: OpsReadState;
  source: string;
  note: string | null;
}) {
  return (
    <div className="flex items-start gap-2 py-1.5">
      <div className="w-40 shrink-0">
        <div className="text-xs font-medium text-slate-700">{name}</div>
        <div className="text-[10px] text-slate-400 font-mono truncate" title={endpoint}>
          {endpoint}
        </div>
      </div>
      {loading ? (
        <span className="inline-flex items-center gap-1 text-[10px] text-slate-400">
          <Icon name="spinner" className="w-3 h-3 animate-spin" />
          reading…
        </span>
      ) : (
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <StateChip state={state} />
            <span className="text-[10px] text-slate-500">{sourceLabel(source)}</span>
          </div>
          {note && <p className="text-[10px] text-slate-500 mt-1 leading-relaxed">{note}</p>}
        </div>
      )}
    </div>
  );
}

function SectionCard({
  title,
  subtitle,
  right,
  children,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
          {subtitle && <p className="text-xs text-slate-500 mt-0.5">{subtitle}</p>}
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

/**
 * The body of a section that has no rows, told apart by WHY. A reachable-but-empty source
 * names what would populate it; a failed read says it is unknown rather than none.
 */
function SectionState({
  loading,
  state,
  note,
  emptyIcon,
  emptyTitle,
  emptyDescription,
  emptyTips,
}: {
  loading: boolean;
  state: OpsReadState;
  note: string | null;
  emptyIcon: IconName;
  emptyTitle: string;
  emptyDescription: string;
  emptyTips?: string[];
}) {
  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-8 text-sm text-slate-500">
        <Icon name="spinner" className="w-4 h-4 text-indigo-500 animate-spin" />
        Reading compliance state…
      </div>
    );
  }

  if (state === 'failed') {
    return (
      <div className="p-4">
        <div className="flex items-start gap-3 p-3 rounded-lg bg-rose-50 border border-rose-200">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 mt-0.5 shrink-0" />
          <div>
            <div className="text-sm font-medium text-rose-700">This read did not complete</div>
            <p className="text-xs text-rose-600 mt-1 leading-relaxed">
              {note ?? 'No detail was returned. Treat this as unknown, not as zero.'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (state === 'not-configured') {
    return (
      <div className="p-4">
        <div className="flex items-start gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200">
          <Icon name="minus-circle" className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
          <div>
            <div className="text-sm font-medium text-slate-600">No store backs this view</div>
            <p className="text-xs text-slate-500 mt-1 leading-relaxed">
              {note ?? 'Nothing is configured to read, so there is no number to show.'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="py-2">
      <EmptyState icon={emptyIcon} title={emptyTitle} description={emptyDescription} tips={emptyTips} />
      {note && <p className="px-6 pb-4 text-[10px] text-slate-400 text-center leading-relaxed">{note}</p>}
    </div>
  );
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Parse a backend timestamp as UTC. The compliance-evidence models serialise
 * `datetime.utcnow()` with no offset, and `Date.parse` reads an offset-less string as LOCAL
 * time, which shifts every "collected" age by the viewer's UTC offset.
 */
function utcMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const hasZone = /(?:Z|z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isNaN(ms) ? null : ms;
}

function timeAgo(value: string | null | undefined): string | null {
  const ms = utcMs(value);
  if (ms == null) return null;
  const mins = Math.floor((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Evidence types arrive as snake_case enum members; this is display only. */
function prettyEnum(value: string): string {
  return value.replace(/_/g, ' ');
}

/**
 * `control_mapping_id` is `"{framework}#{control_id}"`
 * (`govern_compliance_evidence_service.py:506`). Split on the last '#' rather than
 * reconstructing the composite, so a change to the prefix cannot silently orphan every item.
 */
function controlIdOf(item: ComplianceEvidenceItem): string {
  const idx = item.control_mapping_id.lastIndexOf('#');
  return idx >= 0 ? item.control_mapping_id.slice(idx + 1) : item.control_mapping_id;
}

/** Three-way provenance verdict. A missing `provenance` is NOT measured and NOT illustrative. */
type ItemProvenance = 'measured' | 'illustrative' | 'unstated';

function provenanceOf(item: ComplianceEvidenceItem): ItemProvenance {
  if (item.provenance === 'measured') return 'measured';
  if (item.provenance === 'illustrative') return 'illustrative';
  return 'unstated';
}

const PROVENANCE_CHIP: Record<ItemProvenance, { label: string; cls: string; icon: IconName; title: string }> = {
  measured: {
    label: 'Measured',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    icon: 'check-circle',
    title: 'Read from the source named on this item. This is the only evidence an auditor can rely on.',
  },
  illustrative: {
    label: 'Illustrative',
    cls: 'bg-amber-50 text-amber-700 border-dashed border-amber-300',
    icon: 'light-bulb',
    title: 'A worked example returned by the collector, not a reading. Do not present it as collected evidence.',
  },
  unstated: {
    label: 'Provenance not stated',
    cls: 'bg-slate-50 text-slate-500 border-slate-200',
    icon: 'information-circle',
    title: 'This item arrived without a provenance field, so it is not counted as measured.',
  },
};

/**
 * Colour for a coverage ratio. Success green only on full coverage over a real denominator.
 *
 * A zero is only rose when something was actually collected for this framework. Coverage is
 * collection-dependent — a control counts as covered only once a MEASURED evidence item exists
 * for it, and the in-memory store starts empty — so `last_updated == null` means the 0 is a
 * cold-start floor. Rose there asserts a compliance failure nothing measured, which is the
 * fabrication this page exists to avoid; muted slate, with the cell explaining why.
 */
function coverageTone(row: FrameworkCoverageResponse): string {
  if (row.total_controls <= 0) return 'text-slate-400';
  if (row.covered_controls >= row.total_controls) return 'text-emerald-700';
  if (row.covered_controls === 0) return row.last_updated ? 'text-rose-700' : 'text-slate-400';
  return 'text-amber-700';
}

/** Evidence items bucketed by the control they were collected for. */
function groupByControl(items: ComplianceEvidenceItem[]): Map<string, ComplianceEvidenceItem[]> {
  const map = new Map<string, ComplianceEvidenceItem[]>();
  for (const item of items) {
    const key = controlIdOf(item);
    const bucket = map.get(key);
    if (bucket) bucket.push(item);
    else map.set(key, [item]);
  }
  return map;
}

// ============================================================================
// Collection — the one write this page makes
// ============================================================================

/** One in-flight or finished `collect-all` call, per framework. */
interface CollectRun {
  status: 'running' | 'done' | 'error';
  data: BulkCollectResponse | null;
  error: string | null;
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * `POST /compliance-evidence/frameworks/{fw}/collect-all` for one framework.
 *
 * OPERATOR-only and slow by design: it attempts a collector for every control in the
 * framework. This is the only honest way to turn a cold-start 0% into a number, and until this
 * button existed the hook's `collectEvidence` had no caller anywhere in the frontend, so only
 * the framework selected on mount was ever swept.
 */
function CollectButton({
  framework,
  frameworkName,
  run,
  disabled,
  onCollect,
  compact = false,
}: {
  framework: ComplianceFramework;
  frameworkName: string;
  run: CollectRun | undefined;
  disabled?: boolean;
  onCollect: (framework: ComplianceFramework) => void;
  compact?: boolean;
}) {
  const running = run?.status === 'running';
  return (
    <button
      onClick={() => onCollect(framework)}
      disabled={running || disabled}
      title={
        `POST /compliance-evidence/frameworks/${framework}/collect-all — attempts a collector for ` +
        `every ${frameworkName} control, then re-reads coverage. OPERATOR only: a 403 means the ` +
        'signed-in role is below OPERATOR, not that collection failed. An illustrative result is a ' +
        'worked example and still does not cover a control.'
      }
      className={`inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 disabled:hover:bg-indigo-50 transition-colors ${
        compact ? 'text-[10px] px-1.5 py-0.5' : 'text-xs px-2 py-1'
      }`}
    >
      <Icon
        name={running ? 'spinner' : 'beaker'}
        className={`${compact ? 'w-3 h-3' : 'w-3.5 h-3.5'} ${running ? 'animate-spin' : ''}`}
      />
      {running ? 'Collecting…' : compact ? 'Collect' : 'Collect evidence'}
    </button>
  );
}

/**
 * What one `collect-all` call established. `controls_processed` counts attempts that did not
 * raise — NOT controls now evidenced — so it is labelled as attempts and the coverage re-read
 * is named as the actual answer. Errors are printed verbatim.
 */
function CollectRunNote({ framework, run }: { framework: ComplianceFramework; run: CollectRun }) {
  if (run.status === 'running') {
    return (
      <div className="flex items-center gap-2 px-3 py-2 rounded-lg border border-indigo-200 bg-indigo-50/70 text-[11px] text-indigo-700">
        <Icon name="spinner" className="w-3.5 h-3.5 animate-spin" />
        Attempting a collector for every {framework} control. This is slow by design; coverage is re-read
        when it finishes.
      </div>
    );
  }

  if (run.status === 'error') {
    return (
      <div className="px-3 py-2 rounded-lg border border-rose-200 bg-rose-50">
        <div className="text-[11px] font-semibold text-rose-700 mb-0.5">Collection failed for {framework}</div>
        <p className="text-[11px] text-rose-700 break-words">{run.error}</p>
        <p className="text-[10px] text-rose-600 mt-1 leading-relaxed">
          A 403 here means the signed-in role is below OPERATOR, not that the framework has no evidence.
          Coverage is unchanged, not zero.
        </p>
      </div>
    );
  }

  if (!run.data) return null;
  const errors = run.data.errors ?? [];
  return (
    <div className="px-3 py-2 rounded-lg border border-slate-200 bg-slate-50">
      <div className="text-[11px] font-semibold text-slate-700 mb-0.5">
        {framework}: {run.data.controls_processed} control{run.data.controls_processed === 1 ? '' : 's'} attempted
        {errors.length > 0 ? `, ${errors.length} raised` : ''}
      </div>
      <p className="text-[10px] text-slate-500 leading-relaxed">
        That is a count of attempts that did not raise, not of controls now evidenced. The coverage numbers
        above were re-read afterwards and are the answer. {IN_MEMORY_CAVEAT}
      </p>
      {errors.length > 0 && (
        <ul className="mt-1.5 space-y-0.5">
          {errors.slice(0, 5).map(e => (
            <li key={e.control_id} className="text-[10px] text-rose-600">
              <span className="font-mono">{e.control_id}</span>: {e.error}
            </li>
          ))}
          {errors.length > 5 && (
            <li className="text-[10px] text-slate-400">+{errors.length - 5} more not listed</li>
          )}
        </ul>
      )}
    </div>
  );
}

// ============================================================================
// Main Component
// ============================================================================

/**
 * One mapped requirement the sweep read, which holds no MEASURED evidence. Controls outside the
 * sweep window are deliberately absent: their evidence is unknown, and an unknown must not be
 * counted as a pending gap.
 */
interface UnevidencedRow {
  mapping: ControlMapping;
  items: ComplianceEvidenceItem[];
  illustrative: number;
  unstated: number;
}

export default function OpsCompliance() {
  const [activeSection, setActiveSection] = useState<SectionId>('coverage');
  const [frameworkChoice, setFrameworkChoice] = useState<ComplianceFramework | null>(null);
  const [expandedControl, setExpandedControl] = useState<string | null>(null);
  const [collectRuns, setCollectRuns] = useState<Partial<Record<ComplianceFramework, CollectRun>>>({});

  const mapping = useComplianceMapping();
  const { frameworks, coverage } = mapping;

  // Derived, not stateful: the reader's pick wins, else SOC 2 if the service offers it, else
  // whatever it does offer. No effect needed, so there is no window where the selection and
  // the framework list disagree.
  const activeFramework: ComplianceFramework =
    frameworkChoice ??
    (frameworks.some(f => f.id === DEFAULT_FRAMEWORK) ? DEFAULT_FRAMEWORK : (frameworks[0]?.id ?? DEFAULT_FRAMEWORK));

  const gaps = useEvidenceGaps(activeFramework);
  const evidence = useAuditEvidence(undefined, activeFramework, EVIDENCE_SWEEP_CAP);

  const anyLoading = mapping.loading || gaps.loading || evidence.loading;

  const mappingRefresh = mapping.refresh;
  const gapsRefresh = gaps.refresh;
  const evidenceRefresh = evidence.refresh;
  const collect = mapping.collectEvidence;
  const evidenceLoading = evidence.loading;
  const sweepSyncedRef = useRef(false);
  const [coverageSynced, setCoverageSynced] = useState(false);

  /**
   * Re-read coverage once the evidence sweep settles. Ported from `AuditEvidence.tsx:1728`,
   * which was written for exactly this race; the difference here is that TWO readers take
   * coverage (`useComplianceMapping` estate-wide and `useEvidenceGaps` for the selected
   * framework), so both are re-read.
   *
   * The backend COLLECTS a control's evidence on first read, and every hook fires on mount, so
   * a coverage response can predate the collection it is supposed to summarise — this tab
   * reported 0 of 7 covered for a framework the Evidence tab read as 1 of 7 a moment later.
   * That pre-collection number is not wrong, it is early, and 0.0% in rose across two
   * disagreeing GRC tabs is the worst first impression this surface can leave. So coverage is
   * held behind a skeleton until the post-sweep read is requested, and exactly one re-read is
   * issued per sweep.
   *
   * This cannot loop: neither refresh touches `evidence.loading`, and `mappingRefresh` only
   * re-resolves the same framework ids, so `activeFramework` — and therefore the sweep's own
   * effect dependencies — does not change.
   */
  useEffect(() => {
    if (evidenceLoading) {
      sweepSyncedRef.current = false;
      setCoverageSynced(false);
      return;
    }
    if (sweepSyncedRef.current) return;
    sweepSyncedRef.current = true;
    mappingRefresh();
    gapsRefresh();
    setCoverageSynced(true);
  }, [evidenceLoading, mappingRefresh, gapsRefresh]);

  /**
   * Coverage is unusable until the sweep settles and the re-read is in flight, so everything
   * derived from it is held rather than shown early. One reason string for all of them, because
   * "still loading" and "held for the sweep" are the same fact from the reader's side.
   */
  const coverageSettling = mapping.loading || evidence.loading || !coverageSynced;
  const gapCoverageSettling = gaps.loading || evidence.loading || !coverageSynced;
  const coverageHeldReason =
    'Coverage is held until the evidence sweep settles. The backend collects a control\'s evidence ' +
    'on first read, so a coverage response taken before the sweep undercounts what is covered.';

  /**
   * The page badge COUNTS its sources. OR-ing them would let one measured read light a green
   * pill over two unknowns.
   */
  const sources = [mapping, gaps, evidence];
  const measuredSources = sources.filter(s => s.measured).length;
  const allMeasured = measuredSources === sources.length;

  /**
   * Estate totals across the frameworks whose coverage actually came back. A framework whose
   * coverage read failed is omitted by the hook and named in its note, so these sums are over
   * a stated denominator rather than quietly treating an unread framework as 0.
   */
  const totals = useMemo(() => {
    if (coverage.length === 0) return null;
    return coverage.reduce(
      (acc, row) => ({
        controls: acc.controls + row.total_controls,
        covered: acc.covered + row.covered_controls,
        pending: acc.pending + row.pending_controls,
        gaps: acc.gaps + row.gap_controls,
      }),
      { controls: 0, covered: 0, pending: 0, gaps: 0 },
    );
  }, [coverage]);

  const sortedCoverage = useMemo(
    () => [...coverage].sort((a, b) => b.gap_controls - a.gap_controls || a.framework_name.localeCompare(b.framework_name)),
    [coverage],
  );

  const sortedGaps = useMemo(
    () =>
      [...gaps.gapControls].sort(
        (a, b) => PRIORITY_WEIGHT[a.priority] - PRIORITY_WEIGHT[b.priority] || a.controlId.localeCompare(b.controlId),
      ),
    [gaps.gapControls],
  );

  /**
   * The actionable half of this framework's gap list: requirements that DO have an AVA control
   * mapped but hold no measured evidence. Derived from the sweep rather than from the server's
   * `pending_controls`, because a count cannot be acted on — but the server's number is printed
   * alongside it, and when the two disagree both are shown rather than one being preferred.
   *
   * `evidenced` and `outsideSweep` are tracked so the list can state its own denominator: a
   * control past the sweep cap is unknown, not pending.
   */
  const sweep = useMemo(() => {
    const byControl = groupByControl(evidence.items);
    const rows: UnevidencedRow[] = [];
    let mapped = 0;
    let evidenced = 0;
    let outsideSweep = 0;

    evidence.mappings.forEach((control, index) => {
      if ((control.ava_controls ?? []).length === 0) return; // unmapped: a different finding
      mapped += 1;
      if (index >= EVIDENCE_SWEEP_CAP) {
        outsideSweep += 1;
        return;
      }
      const items = byControl.get(control.control_id) ?? [];
      if (items.some(it => provenanceOf(it) === 'measured')) {
        evidenced += 1;
        return;
      }
      rows.push({
        mapping: control,
        items,
        illustrative: items.filter(it => provenanceOf(it) === 'illustrative').length,
        unstated: items.filter(it => provenanceOf(it) === 'unstated').length,
      });
    });

    rows.sort(
      (a, b) =>
        PRIORITY_WEIGHT[a.mapping.priority] - PRIORITY_WEIGHT[b.mapping.priority] ||
        a.mapping.control_id.localeCompare(b.mapping.control_id),
    );
    return { rows, mapped, evidenced, outsideSweep };
  }, [evidence.items, evidence.mappings]);

  // Both signals have to agree before this page says nothing was collected: the coverage row
  // carries no timestamp AND the sweep found no measured item. A failed coverage read leaves
  // `gaps.coverage` null, which is unknown rather than "nothing collected", so it says nothing.
  const activeCoverage = gaps.coverage;
  const nothingCollected =
    !gapCoverageSettling &&
    activeCoverage !== null &&
    !activeCoverage.last_updated &&
    evidence.measuredItems.length === 0;

  const activeFrameworkName = frameworks.find(f => f.id === activeFramework)?.name ?? activeFramework;

  // The sweep re-fires, and the effect above then issues its own coverage re-read, so `gaps` is
  // refreshed twice on a manual refresh. One redundant GET is cheaper than a refresh button that
  // leaves one of three reads stale.
  const refreshAll = () => {
    mapping.refresh();
    gaps.refresh();
    evidence.refresh();
  };

  /**
   * Collect for one framework, then re-read what changed. `controls_processed` is not consulted
   * as a result — it counts attempts that did not raise — so the re-reads are the answer. For
   * the selected framework the evidence sweep is re-run, and the `coverageSynced` effect issues
   * the coverage re-read behind it; for any other framework the hook's own coverage re-read
   * (inside `collectEvidence`) is all that is on screen for it.
   */
  const handleCollect = useCallback(
    (fw: ComplianceFramework) => {
      setCollectRuns(prev => ({ ...prev, [fw]: { status: 'running', data: null, error: null } }));
      collect(fw)
        .then(data => {
          setCollectRuns(prev => ({ ...prev, [fw]: { status: 'done', data, error: null } }));
          if (fw === activeFramework) evidenceRefresh();
        })
        .catch(err =>
          setCollectRuns(prev => ({ ...prev, [fw]: { status: 'error', data: null, error: errMessage(err) } })),
        );
    },
    [collect, activeFramework, evidenceRefresh],
  );

  const activeRuns = (Object.entries(collectRuns) as [ComplianceFramework, CollectRun][]).filter(
    ([, run]) => !!run,
  );

  const coverageUnmeasuredReason =
    mapping.note ?? 'No framework coverage has been read, so there is no denominator to count against.';

  return (
    <div className="space-y-6">
      {/* Header: counted badge, framework picker, refresh.
          No pillar marker: this view lives under `ai-ops`, which is not a core module. */}
      <div className="flex flex-wrap items-center gap-2">
        {anyLoading ? (
          <PendingDataBadge api="govern/compliance-evidence" />
        ) : allMeasured ? (
          <LiveDataBadge
            source="AVA control state"
            live={allMeasured}
            detail={
              `All ${sources.length} compliance sources returned a measurement. Coverage is derived from ` +
              'actual AVA control state; evidence provenance is per item.' +
              (nothingCollected
                ? ` The reads are measured, the coverage is not a posture: ${NO_EVIDENCE_COPY}`
                : '')
            }
          />
        ) : (
          <PendingDataBadge api={`${measuredSources} of ${sources.length} compliance sources measured`} />
        )}
        <span className="text-[10px] text-slate-500">
          {anyLoading ? 'reading…' : `${measuredSources}/${sources.length} sources measured`}
        </span>

        <div className="ml-auto flex items-center gap-2">
          <label className="text-[10px] text-slate-500 uppercase tracking-wide" htmlFor="ops-compliance-framework">
            Framework
          </label>
          <select
            id="ops-compliance-framework"
            value={activeFramework}
            onChange={e => {
              setFrameworkChoice(e.target.value as ComplianceFramework);
              setExpandedControl(null);
            }}
            disabled={frameworks.length === 0}
            className="text-xs border border-slate-200 rounded-lg px-2 py-1 bg-white text-slate-700 disabled:text-slate-400 disabled:bg-slate-50"
          >
            {frameworks.length === 0 ? (
              <option value={activeFramework}>{mapping.loading ? 'reading…' : 'no framework read'}</option>
            ) : (
              frameworks.map(f => (
                <option key={f.id} value={f.id}>
                  {f.name} ({f.control_count} controls)
                </option>
              ))
            )}
          </select>
          <CollectButton
            framework={activeFramework}
            frameworkName={activeFrameworkName}
            run={collectRuns[activeFramework]}
            disabled={anyLoading || frameworks.length === 0}
            onCollect={handleCollect}
          />
          <button
            onClick={refreshAll}
            disabled={anyLoading}
            className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50 transition-colors"
          >
            <Icon name="arrow-path" className={`w-3 h-3 ${anyLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Cold start — stated before any percentage is read, because 0% and "nobody looked" are
          different claims and only one of them belongs on a findings list. */}
      {nothingCollected && (
        <div className="flex flex-col sm:flex-row sm:items-start gap-3 p-4 rounded-xl border border-amber-200 bg-amber-50/70">
          <Icon name="information-circle" className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-amber-800">
              Cold start for {activeFrameworkName}
            </div>
            <p className="text-xs text-amber-700 mt-1 leading-relaxed">{NO_EVIDENCE_COPY}</p>
            <p className="text-[10px] text-amber-600 mt-1.5 leading-relaxed">
              {IN_MEMORY_CAVEAT} Collecting attempts a collector for every control in this framework; a
              result marked illustrative is a worked example and still does not cover a control.
            </p>
          </div>
          <CollectButton
            framework={activeFramework}
            frameworkName={activeFrameworkName}
            run={collectRuns[activeFramework]}
            disabled={anyLoading}
            onCollect={handleCollect}
          />
        </div>
      )}

      {/* What each collection attempt actually established, per framework */}
      {activeRuns.length > 0 && (
        <div className="space-y-2">
          {activeRuns.map(([fw, run]) => (
            <CollectRunNote key={fw} framework={fw} run={run} />
          ))}
        </div>
      )}

      {/* KPI row — every tile prints its denominator, or an em dash */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
        <StatCard
          label="Controls Covered"
          value={
            coverageSettling ? (
              <Unmeasured reason={coverageHeldReason} />
            ) : totals ? (
              <Ratio numerator={totals.covered} denominator={totals.controls} />
            ) : (
              <Unmeasured reason={coverageUnmeasuredReason} />
            )
          }
          sub={
            !totals
              ? 'not measured'
              : mapping.evidenceCollected
                ? `mapped + evidenced, across ${coverage.length} framework${coverage.length === 1 ? '' : 's'} read`
                : 'cold-start floor — no collection has been attempted in this backend process'
          }
          /* Never 'success' while nothing has been collected: covered counts MEASURED evidence,
             so on a cold backend this ratio is a floor and green would assert a posture. */
          variant={
            !totals || totals.controls === 0 || !mapping.evidenceCollected
              ? 'muted'
              : totals.covered >= totals.controls
                ? 'success'
                : 'default'
          }
        />
        <StatCard
          label="Unmapped Controls"
          value={
            coverageSettling ? (
              <Unmeasured reason={coverageHeldReason} />
            ) : totals ? (
              totals.gaps
            ) : (
              <Unmeasured reason={coverageUnmeasuredReason} />
            )
          }
          sub={totals ? `of ${totals.controls} requirements — no AVA control mapped` : 'not measured'}
          variant={totals && totals.gaps > 0 ? 'danger' : 'default'}
        />
        <StatCard
          label="Mapped, Unevidenced"
          value={
            coverageSettling ? (
              <Unmeasured reason={coverageHeldReason} />
            ) : totals ? (
              totals.pending
            ) : (
              <Unmeasured reason={coverageUnmeasuredReason} />
            )
          }
          sub={totals ? `of ${totals.controls} requirements — a gap in evidence, not in control design` : 'not measured'}
          variant={totals && totals.pending > 0 ? 'warning' : 'default'}
        />
        <StatCard
          label="Measured Evidence"
          value={
            evidence.loading ? (
              <Unmeasured reason="Evidence is still being read." />
            ) : evidence.measured ? (
              <Ratio numerator={evidence.measuredItems.length} denominator={evidence.items.length} />
            ) : (
              <Unmeasured
                reason={evidence.note ?? 'Evidence for this framework could not be read, so nothing is known about it.'}
              />
            )
          }
          sub={
            evidence.measured
              ? `items read from their source · ${evidence.illustrativeCount} illustrative`
              : 'not measured'
          }
          variant={evidence.measured && evidence.measuredItems.length > 0 ? 'default' : 'muted'}
        />
        <StatCard
          label="Frameworks Read"
          value={
            mapping.loading ? (
              <Unmeasured reason="The framework list is still being read." />
            ) : frameworks.length > 0 ? (
              <Ratio numerator={coverage.length} denominator={frameworks.length} />
            ) : (
              <Unmeasured reason={mapping.note ?? 'The compliance-evidence service returned no frameworks.'} />
            )
          }
          sub={frameworks.length > 0 ? 'coverage answered / offered' : 'not measured'}
          variant={frameworks.length > 0 && coverage.length < frameworks.length ? 'warning' : 'default'}
        />
      </div>

      {/* Provenance — what was read, and what each read established */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-center gap-2 mb-2">
          <Icon name="finger-print" className="w-4 h-4 text-slate-400" />
          <h3 className="text-sm font-semibold text-slate-900">Where these numbers come from</h3>
        </div>
        <p className="text-[10px] text-slate-500 mb-2 leading-relaxed">
          These endpoints carry no live/source/note envelope, so provenance is assembled from what they do
          expose. Coverage is derived from actual AVA control state, not from a compliance store. Evidence
          honesty is per item: 'measured' means read from its named source, 'illustrative' means a worked
          example.
        </p>
        <div className="divide-y divide-slate-100">
          <ProvenanceRow
            name="Framework coverage"
            endpoint="compliance-evidence/frameworks[/{fw}/coverage]"
            loading={mapping.loading}
            state={mapping.state}
            source={mapping.source}
            note={mapping.note}
          />
          <ProvenanceRow
            name="Control mappings"
            endpoint={`compliance-evidence/frameworks/${activeFramework}/controls`}
            loading={gaps.loading}
            state={gaps.state}
            source={gaps.source}
            note={gaps.note}
          />
          <ProvenanceRow
            name="Evidence items"
            endpoint={`compliance-evidence/frameworks/${activeFramework}/evidence/{control}`}
            loading={evidence.loading}
            state={evidence.state}
            source={evidence.source}
            note={evidence.note}
          />
        </div>
      </div>

      {/* Section tabs */}
      <div className="border-b border-slate-200">
        <div className="flex gap-1">
          {SECTIONS.map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveSection(tab.id)}
              className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                activeSection === tab.id
                  ? 'border-indigo-600 text-indigo-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {activeSection === 'coverage' && (
        <FrameworkCoverageTable
          rows={sortedCoverage}
          totals={totals}
          /* Held until the sweep settles and the post-sweep re-read is in flight, so the
             headline is the number that reflects the collection, not the one that raced it. */
          loading={coverageSettling}
          state={mapping.state}
          note={mapping.note}
          activeFramework={activeFramework}
          onSelectFramework={fw => {
            setFrameworkChoice(fw);
            setExpandedControl(null);
          }}
          collectRuns={collectRuns}
          onCollect={handleCollect}
          collectDisabled={anyLoading}
        />
      )}

      {activeSection === 'gaps' && (
        <ControlGaps
          framework={activeFramework}
          frameworkName={activeFrameworkName}
          unmappedRows={sortedGaps}
          unevidenced={sweep.rows}
          mappedCount={sweep.mapped}
          evidencedCount={sweep.evidenced}
          outsideSweep={sweep.outsideSweep}
          coverage={activeCoverage}
          pendingControls={gaps.pendingControls}
          loading={gaps.loading}
          coverageLoading={gapCoverageSettling}
          evidenceLoading={evidence.loading}
          state={gaps.state}
          note={gaps.note}
          evidenceState={evidence.state}
          evidenceNote={evidence.note}
          nothingCollected={nothingCollected}
          collectRun={collectRuns[activeFramework]}
          onCollect={handleCollect}
          collectDisabled={anyLoading}
        />
      )}

      {activeSection === 'evidence' && (
        <EvidenceProvenance
          framework={activeFramework}
          frameworkName={activeFrameworkName}
          nothingCollected={nothingCollected}
          collectRun={collectRuns[activeFramework]}
          onCollect={handleCollect}
          collectDisabled={anyLoading}
          mappings={evidence.mappings}
          items={evidence.items}
          measuredCount={evidence.measuredItems.length}
          illustrativeCount={evidence.illustrativeCount}
          controlsRead={evidence.controlsRead}
          loading={evidence.loading}
          state={evidence.state}
          note={evidence.note}
          expandedControl={expandedControl}
          onToggleControl={id => setExpandedControl(expandedControl === id ? null : id)}
        />
      )}

      {activeSection === 'linkage' && <OpsLinkage />}
    </div>
  );
}

// ============================================================================
// Framework Coverage
// ============================================================================

function FrameworkCoverageTable({
  rows,
  totals,
  loading,
  state,
  note,
  activeFramework,
  onSelectFramework,
  collectRuns,
  onCollect,
  collectDisabled,
}: {
  rows: FrameworkCoverageResponse[];
  totals: { controls: number; covered: number; pending: number; gaps: number } | null;
  loading: boolean;
  state: OpsReadState;
  note: string | null;
  activeFramework: ComplianceFramework;
  onSelectFramework: (framework: ComplianceFramework) => void;
  collectRuns: Partial<Record<ComplianceFramework, CollectRun>>;
  onCollect: (framework: ComplianceFramework) => void;
  collectDisabled: boolean;
}) {
  /**
   * Frameworks that have never had a collection attempt in this backend process. Their rows are
   * not 0% failures; they are 0% unattempted, and only the selected framework is swept on mount,
   * so without a per-row Collect most of the estate's controls are never attempted at all.
   */
  const uncollected = rows.filter(r => !r.last_updated);
  const uncollectedControls = uncollected.reduce((n, r) => n + r.total_controls, 0);
  const allControls = rows.reduce((n, r) => n + r.total_controls, 0);

  return (
    <SectionCard
      title="Framework Coverage"
      subtitle="Covered / total controls per framework, derived from actual AVA control state. Percentages are the server's, over the denominator shown next to them."
    >
      {rows.length === 0 ? (
        <SectionState
          loading={loading}
          state={state}
          note={note}
          emptyIcon="clipboard-document-check"
          emptyTitle="No framework coverage to show"
          emptyDescription="The compliance-evidence service answered and reported no frameworks. This table populates once a framework with control mappings is registered."
          emptyTips={['Coverage comes from AVA control state, not from an uploaded spreadsheet']}
        />
      ) : (
        <>
          {/* ABOVE the table, not below it and not in a tooltip: it qualifies every number
              in it. See `evidenceStoreDisclosure` for what the old hand-written caveat was
              leaving out and why a paraphrase was the mechanism rather than an accident. */}
          <StoreDisclosure rows={rows} />
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                <th className="text-left py-2.5 px-4 font-medium">Framework</th>
                <th className="text-center py-2.5 px-4 font-medium">Covered / Total</th>
                <th className="text-center py-2.5 px-4 font-medium">Coverage</th>
                <th className="text-center py-2.5 px-4 font-medium" title="Mapped to an AVA control but no evidence read. Unmeasured, not a finding.">
                  Mapped, Unevidenced
                </th>
                <th className="text-center py-2.5 px-4 font-medium" title="No AVA control mapped at all. This is a finding.">
                  Unmapped
                </th>
                <th className="text-left py-2.5 px-4 font-medium" title="When evidence was last collected for this framework. Absent means no collection has been attempted in this backend process.">
                  Last Collected
                </th>
                <th className="text-right py-2.5 px-4 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => {
                const isActive = row.framework === activeFramework;
                const age = timeAgo(row.last_updated);
                return (
                  <tr
                    key={row.framework}
                    className={`border-t border-slate-100 hover:bg-slate-50/50 transition-colors ${
                      isActive ? 'bg-indigo-50/40' : ''
                    }`}
                  >
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900">{row.framework_name}</div>
                      <div className="text-[10px] text-slate-400 font-mono">{row.framework}</div>
                    </td>
                    <td className="py-3 px-4 text-center">
                      <Ratio numerator={row.covered_controls} denominator={row.total_controls} tone={coverageTone(row)} />
                    </td>
                    <td className="py-3 px-4 text-center text-xs">
                      <Percent
                        pct={row.coverage_percentage}
                        denominator={row.total_controls}
                        lastUpdated={row.last_updated}
                      />
                    </td>
                    <td className="py-3 px-4 text-center">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                          row.pending_controls > 0 ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-500'
                        }`}
                        title="Mapped to an AVA control, but no evidence has been read for it. Unmeasured, not an uncovered control."
                      >
                        {row.pending_controls}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-center">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                          row.gap_controls > 0 ? 'bg-rose-100 text-rose-700' : 'bg-slate-100 text-slate-500'
                        }`}
                        title="No AVA control is mapped to these requirements. Each one is a finding."
                      >
                        {row.gap_controls}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-xs">
                      {age ? (
                        <span className="text-slate-500" title={row.last_updated ?? undefined}>
                          {age}
                        </span>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border bg-slate-50 text-slate-500 border-slate-200 cursor-help"
                          title={`No collection has been attempted for this framework in this backend process, so its coverage above is a cold-start floor rather than a posture. ${IN_MEMORY_CAVEAT}`}
                        >
                          <Icon name="minus-circle" className="w-3 h-3" />
                          never collected
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={() => onSelectFramework(row.framework)}
                          className={`text-xs font-medium ${
                            isActive ? 'text-slate-400 cursor-default' : 'text-indigo-600 hover:text-indigo-800'
                          }`}
                          disabled={isActive}
                        >
                          {isActive ? 'Selected' : 'Select'}
                        </button>
                        {/* Per row, because only the SELECTED framework is swept on mount. Without
                            this, every control in every other framework goes unattempted for ever. */}
                        <CollectButton
                          framework={row.framework}
                          frameworkName={row.framework_name}
                          run={collectRuns[row.framework]}
                          disabled={collectDisabled}
                          onCollect={onCollect}
                          compact
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {totals && (
              <tfoot>
                <tr className="border-t-2 border-slate-200 bg-slate-50/50 text-xs">
                  <td className="py-2.5 px-4 font-medium text-slate-600">
                    Across {rows.length} framework{rows.length === 1 ? '' : 's'} read
                  </td>
                  <td className="py-2.5 px-4 text-center">
                    <Ratio numerator={totals.covered} denominator={totals.controls} />
                  </td>
                  <td className="py-2.5 px-4 text-center text-slate-400" title="A blended percentage across frameworks would weight unlike control sets against each other, so only the ratio is summed.">
                    not aggregated
                  </td>
                  <td className="py-2.5 px-4 text-center font-medium text-slate-600">{totals.pending}</td>
                  <td className="py-2.5 px-4 text-center font-medium text-slate-600">{totals.gaps}</td>
                  <td className="py-2.5 px-4" colSpan={2} />
                </tr>
              </tfoot>
            )}
          </table>
          {!loading && uncollected.length > 0 && (
            <p className="px-4 py-2 text-[11px] text-slate-600 border-t border-slate-100 leading-relaxed bg-amber-50/40">
              <span className="font-medium">
                {uncollected.length} of {rows.length} framework{rows.length === 1 ? '' : 's'} read
              </span>{' '}
              ({uncollected.map(r => r.framework).join(', ')}) have never had a collection attempted in this
              backend process — {uncollectedControls} of {allControls} controls. Their percentages above are
              cold-start floors, not findings. Collect on a row attempts every control in it.
            </p>
          )}
          {note && <p className="px-4 py-2 text-[10px] text-slate-400 border-t border-slate-100 leading-relaxed">{note}</p>}
          </div>
        </>
      )}
    </SectionCard>
  );
}

// ============================================================================
// Control gaps — the unevidenced (pending) set first, the unmapped set kept apart from it
// ============================================================================

/**
 * This tab used to render only `gap_controls`: requirements with no AVA control mapped at all.
 * That set is a structural zero on every framework the service ships, so the tab was honest and
 * permanently empty, while the set anyone would act on — mapped requirements holding no MEASURED
 * evidence — had nowhere to appear. Both are here now, the actionable one first.
 *
 * The two are NOT merged, and neither is coloured like the other. Unmapped is a gap in control
 * DESIGN and is a finding. Unevidenced is a gap in READING: the control exists, the evidence does
 * not, and on a cold backend it does not exist because nothing was attempted. Calling that
 * non-compliant would be a fabricated finding.
 */
function ControlGaps({
  framework,
  frameworkName,
  unmappedRows,
  unevidenced,
  mappedCount,
  evidencedCount,
  outsideSweep,
  coverage,
  pendingControls,
  loading,
  coverageLoading,
  evidenceLoading,
  state,
  note,
  evidenceState,
  evidenceNote,
  nothingCollected,
  collectRun,
  onCollect,
  collectDisabled,
}: {
  framework: ComplianceFramework;
  frameworkName: string;
  unmappedRows: EvidenceGap[];
  unevidenced: UnevidencedRow[];
  mappedCount: number;
  evidencedCount: number;
  outsideSweep: number;
  coverage: FrameworkCoverageResponse | null;
  pendingControls: number | null;
  loading: boolean;
  coverageLoading: boolean;
  evidenceLoading: boolean;
  state: OpsReadState;
  note: string | null;
  evidenceState: OpsReadState;
  evidenceNote: string | null;
  nothingCollected: boolean;
  collectRun: CollectRun | undefined;
  onCollect: (framework: ComplianceFramework) => void;
  collectDisabled: boolean;
}) {
  const sweptMapped = mappedCount - outsideSweep;
  // The server counts `pending_controls` its own way (mapped, no evidence in the store); this
  // list counts mapped controls the sweep found no MEASURED item for. On a cold backend the two
  // agree. When they do not, both are printed rather than one being preferred.
  const serverDisagrees =
    !coverageLoading && !evidenceLoading && pendingControls != null && pendingControls !== unevidenced.length;

  return (
    <div className="space-y-4">
      {/* The distinction, stated on screen rather than only in the code */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* The actionable set. Amber only when something was actually collected and a control
            still has no reading; while nothing has been collected this is unattempted, not
            failing, so it stays slate. */}
        <div
          className={`bg-white/80 backdrop-blur-sm rounded-xl shadow-sm p-4 border ${
            !evidenceLoading && !nothingCollected && unevidenced.length > 0
              ? 'border-amber-200'
              : 'border-slate-200/60'
          }`}
        >
          <div className="flex items-center gap-2 mb-1">
            <Icon
              name="document-magnifying-glass"
              className={`w-4 h-4 ${
                !evidenceLoading && !nothingCollected && unevidenced.length > 0 ? 'text-amber-500' : 'text-slate-400'
              }`}
            />
            <span
              className={`text-xs font-semibold uppercase tracking-wide ${
                !evidenceLoading && !nothingCollected && unevidenced.length > 0 ? 'text-amber-700' : 'text-slate-500'
              }`}
            >
              Mapped, no measured evidence
            </span>
          </div>
          <div className="text-2xl font-semibold text-slate-700">
            {evidenceLoading ? (
              <Unmeasured reason="The evidence sweep has not finished." className="text-2xl" />
            ) : evidenceState === 'failed' ? (
              <Unmeasured
                reason={evidenceNote ?? 'The evidence sweep did not complete, so this is unknown rather than 0.'}
                className="text-2xl"
              />
            ) : sweptMapped <= 0 ? (
              // 0/0 would read as a measured "nothing pending"; there is simply no denominator.
              <Unmeasured
                reason="The sweep read no mapped requirement for this framework, so there is nothing that could be pending and no denominator to count against."
                className="text-2xl"
              />
            ) : (
              <Ratio
                numerator={unevidenced.length}
                denominator={sweptMapped}
                tone={!nothingCollected && unevidenced.length > 0 ? 'text-amber-700' : 'text-slate-700'}
              />
            )}
          </div>
          <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
            {sweptMapped > 0
              ? `Of the ${sweptMapped} mapped requirement${sweptMapped === 1 ? '' : 's'} the sweep read, ${evidencedCount} hold${evidencedCount === 1 ? 's' : ''} a measured evidence item. The control exists; the reading does not. Reporting these as non-compliant would be a fabricated finding.`
              : 'The sweep read no mapped requirement for this framework, so nothing here is pending. Requirements with no AVA control at all are the list below.'}
          </p>
          <p className="text-[10px] text-slate-400 mt-1.5 leading-relaxed">
            The service's own count is{' '}
            {coverageLoading ? (
              <Unmeasured reason="Coverage is held until the evidence sweep settles." />
            ) : pendingControls == null ? (
              <Unmeasured reason="Coverage counts could not be read, so 'mapped but unevidenced' is unknown, not 0." />
            ) : coverage ? (
              <Ratio numerator={pendingControls} denominator={coverage.total_controls} tone="text-slate-500" />
            ) : (
              pendingControls
            )}
            {serverDisagrees ? ' — both numbers are shown rather than one being preferred.' : '.'}
            {outsideSweep > 0
              ? ` ${outsideSweep} mapped control(s) sit outside the ${EVIDENCE_SWEEP_CAP}-control sweep, so their evidence is unknown rather than pending.`
              : ''}
          </p>
        </div>

        {/* Alarm colour only when there is actually a finding. A measured zero findings is not
            an alarm, and colouring it rose would teach the reader to ignore the colour. */}
        <div
          className={`bg-white/80 backdrop-blur-sm rounded-xl shadow-sm p-4 border ${
            !loading && state !== 'failed' && unmappedRows.length > 0 ? 'border-rose-200' : 'border-slate-200/60'
          }`}
        >
          <div className="flex items-center gap-2 mb-1">
            <Icon
              name="shield-exclamation"
              className={`w-4 h-4 ${!loading && unmappedRows.length > 0 ? 'text-rose-500' : 'text-slate-400'}`}
            />
            <span
              className={`text-xs font-semibold uppercase tracking-wide ${
                !loading && unmappedRows.length > 0 ? 'text-rose-700' : 'text-slate-500'
              }`}
            >
              Findings — unmapped
            </span>
          </div>
          <div className={`text-2xl font-semibold ${unmappedRows.length > 0 ? 'text-rose-700' : 'text-slate-600'}`}>
            {loading ? (
              <Unmeasured reason="Control mappings are still being read." className="text-2xl" />
            ) : state === 'failed' ? (
              <Unmeasured reason={note ?? 'The control mappings could not be read.'} className="text-2xl" />
            ) : coverage ? (
              <Ratio
                numerator={unmappedRows.length}
                denominator={coverage.total_controls}
                tone={unmappedRows.length > 0 ? 'text-rose-700' : 'text-slate-600'}
              />
            ) : (
              unmappedRows.length
            )}
          </div>
          <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
            Requirements with no AVA control mapped to them. Each is a real gap in control design and belongs
            on a findings list. Derived from the mappings themselves, so no evidence read is needed to
            establish it.
          </p>
        </div>
      </div>

      {/* The pending list itself — the actionable half of this tab */}
      <SectionCard
        title={`Mapped ${framework} requirements with no measured evidence`}
        subtitle="One row per mapped requirement the sweep read and found no measured item for. An illustrative item is a worked example, so a control holding only illustrative items is still unevidenced and says so."
        right={
          <CollectButton
            framework={framework}
            frameworkName={frameworkName}
            run={collectRun}
            disabled={collectDisabled}
            onCollect={onCollect}
            compact
          />
        }
      >
        {nothingCollected && (
          <p className="px-4 py-2.5 text-[11px] text-amber-700 bg-amber-50/70 border-b border-amber-100 leading-relaxed">
            {NO_EVIDENCE_COPY} Every row below is unevidenced for that reason, not because a control failed.
          </p>
        )}
        {unevidenced.length === 0 ? (
          <SectionState
            loading={evidenceLoading}
            state={evidenceState}
            note={evidenceNote}
            emptyIcon={mappedCount === 0 ? 'document-magnifying-glass' : 'check-badge'}
            emptyTitle={
              mappedCount === 0
                ? 'No mapped requirement to evidence'
                : 'Every mapped requirement in the sweep holds a measured evidence item'
            }
            emptyDescription={
              mappedCount === 0
                ? 'The control mappings read returned no requirement with an AVA control attached, so nothing can be pending. Those requirements are on the unmapped list below.'
                : `A measured zero over the ${sweptMapped} mapped control(s) the sweep read. Illustrative items do not count toward it — see the Evidence tab for per-item provenance.`
            }
          />
        ) : (
          <div className="divide-y divide-slate-100">
            {unevidenced.map(row => {
              const mappedControls = row.mapping.ava_controls ?? [];
              return (
                <div key={row.mapping.control_id} className="p-4 hover:bg-slate-50/50 transition-colors">
                  <div className="flex items-start gap-3">
                    <div className="p-2 rounded-lg bg-slate-50 border border-slate-200 shrink-0">
                      <Icon name="document-magnifying-glass" className="w-4 h-4 text-slate-400" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 mb-1">
                        <span className="text-xs font-mono text-slate-500">{row.mapping.control_id}</span>
                        <span
                          className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${PRIORITY_CHIP[row.mapping.priority]}`}
                        >
                          {row.mapping.priority}
                        </span>
                        <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-600 border border-indigo-100">
                          {mappedControls.length} AVA control{mappedControls.length === 1 ? '' : 's'}
                        </span>
                        {row.items.length === 0 ? (
                          <span
                            className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-100 text-slate-500"
                            title="The endpoint answered and returned no evidence item for this control."
                          >
                            no evidence returned
                          </span>
                        ) : (
                          <span
                            className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-dashed border-amber-300"
                            title="Worked examples the collector produced, not readings. They are not flattened into 'collected' and they do not cover the control."
                          >
                            {[
                              row.illustrative > 0 ? `${row.illustrative} illustrative` : null,
                              row.unstated > 0 ? `${row.unstated} provenance not stated` : null,
                            ]
                              .filter(Boolean)
                              .join(', ')}{' '}
                            — none measured
                          </span>
                        )}
                      </div>
                      <p className="text-sm font-medium text-slate-900">{row.mapping.control_name}</p>
                      <dl className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-xs">
                        <div className="flex gap-2">
                          <dt className="text-slate-400 shrink-0">Evidence required</dt>
                          <dd className="text-slate-600">
                            {(row.mapping.evidence_types ?? []).length > 0 ? (
                              (row.mapping.evidence_types ?? []).map(prettyEnum).join(', ')
                            ) : (
                              <Unmeasured reason="This mapping names no evidence types." />
                            )}
                          </dd>
                        </div>
                        <div className="flex gap-2">
                          <dt className="text-slate-400 shrink-0">AVA controls</dt>
                          <dd className="text-slate-600">{mappedControls.map(prettyEnum).join(', ')}</dd>
                        </div>
                      </dl>
                      {row.mapping.notes && (
                        <p className="text-[11px] text-slate-500 mt-1.5 leading-relaxed">{row.mapping.notes}</p>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
            {evidenceNote && <p className="px-4 py-2 text-[10px] text-slate-400 leading-relaxed">{evidenceNote}</p>}
          </div>
        )}
      </SectionCard>

      <SectionCard
        title={`Unmapped ${framework} requirements`}
        subtitle="Derived from the control mappings themselves, so every row is measured: no evidence read is needed to establish that nothing is mapped."
        right={
          coverage ? (
            <span className="text-[10px] text-slate-500">
              {coverage.total_controls} requirement{coverage.total_controls === 1 ? '' : 's'} in this framework
            </span>
          ) : undefined
        }
      >
        {unmappedRows.length === 0 ? (
          <SectionState
            loading={loading}
            state={state}
            note={note}
            emptyIcon="check-badge"
            emptyTitle="Every requirement has an AVA control mapped to it"
            emptyDescription="A measured zero, not an empty table. Mapped is not the same as evidenced — the list above is the set that has a control but no reading."
          />
        ) : (
          <div className="divide-y divide-slate-100">
            {unmappedRows.map(gap => (
              <div key={gap.controlId} className="p-4 hover:bg-slate-50/50 transition-colors">
                <div className="flex items-start gap-3">
                  <div className="p-2 rounded-lg bg-rose-50 border border-rose-100 shrink-0">
                    <Icon name="x-circle" className="w-4 h-4 text-rose-500" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <span className="text-xs font-mono text-slate-500">{gap.controlId}</span>
                      <span
                        className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${PRIORITY_CHIP[gap.priority]}`}
                      >
                        {gap.priority}
                      </span>
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-rose-100 text-rose-700">
                        no AVA control mapped
                      </span>
                    </div>
                    <p className="text-sm font-medium text-slate-900">{gap.controlName}</p>
                    <dl className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-xs">
                      <div className="flex gap-2">
                        <dt className="text-slate-400 shrink-0">Evidence required</dt>
                        <dd className="text-slate-600">
                          {gap.requiredEvidence ? (
                            prettyEnum(gap.requiredEvidence)
                          ) : (
                            <Unmeasured reason="This mapping names no evidence types." />
                          )}
                        </dd>
                      </div>
                      <div className="flex gap-2">
                        <dt className="text-slate-400 shrink-0">Mapping note</dt>
                        <dd className="text-slate-600">
                          {gap.remediation ? (
                            gap.remediation
                          ) : (
                            <Unmeasured reason="The control mapping carries no note. Remediation text is not invented here." />
                          )}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </div>
              </div>
            ))}
            {note && <p className="px-4 py-2 text-[10px] text-slate-400 leading-relaxed">{note}</p>}
          </div>
        )}
      </SectionCard>
    </div>
  );
}

// ============================================================================
// Evidence & Provenance
// ============================================================================

function EvidenceProvenance({
  framework,
  frameworkName,
  nothingCollected,
  collectRun,
  onCollect,
  collectDisabled,
  mappings,
  items,
  measuredCount,
  illustrativeCount,
  controlsRead,
  loading,
  state,
  note,
  expandedControl,
  onToggleControl,
}: {
  framework: ComplianceFramework;
  frameworkName: string;
  nothingCollected: boolean;
  collectRun: CollectRun | undefined;
  onCollect: (framework: ComplianceFramework) => void;
  collectDisabled: boolean;
  mappings: ControlMapping[];
  items: ComplianceEvidenceItem[];
  measuredCount: number;
  illustrativeCount: number;
  controlsRead: number;
  loading: boolean;
  state: OpsReadState;
  note: string | null;
  expandedControl: string | null;
  onToggleControl: (controlId: string) => void;
}) {
  /** Items grouped by the control they were collected for. */
  const byControl = useMemo(() => groupByControl(items), [items]);

  const sweptCount = Math.min(mappings.length, EVIDENCE_SWEEP_CAP);
  const unstatedCount = items.filter(it => provenanceOf(it) === 'unstated').length;

  return (
    <div className="space-y-4">
      {/* Evidence tally — measured, illustrative, and neither, over one denominator */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-start justify-between gap-3 mb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Evidence returned for {framework}</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              An illustrative item is a worked example the collector produced, not a reading. It is not
              evidence an auditor can rely on, and it is counted separately here for that reason.
            </p>
          </div>
          {!loading && <StateChip state={state} />}
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
            <div className="text-xl font-semibold text-slate-700">
              {loading ? <Unmeasured reason="Evidence is still being read." /> : items.length}
            </div>
            <div className="text-[10px] text-slate-500 mt-1">Items returned</div>
          </div>
          <div
            className={`p-3 rounded-lg border ${
              measuredCount > 0 ? 'bg-emerald-50 border-emerald-200' : 'bg-slate-50 border-slate-200'
            }`}
          >
            <div className={`text-xl font-semibold ${measuredCount > 0 ? 'text-emerald-700' : 'text-slate-500'}`}>
              {loading ? (
                <Unmeasured reason="Evidence is still being read." />
              ) : (
                <Ratio
                  numerator={measuredCount}
                  denominator={items.length}
                  tone={measuredCount > 0 ? 'text-emerald-700' : 'text-slate-500'}
                />
              )}
            </div>
            <div className="text-[10px] text-slate-500 mt-1">Measured — read from source</div>
          </div>
          <div
            className={`p-3 rounded-lg border ${
              illustrativeCount > 0 ? 'bg-amber-50 border-dashed border-amber-300' : 'bg-slate-50 border-slate-200'
            }`}
          >
            <div className={`text-xl font-semibold ${illustrativeCount > 0 ? 'text-amber-700' : 'text-slate-500'}`}>
              {loading ? <Unmeasured reason="Evidence is still being read." /> : illustrativeCount}
            </div>
            <div className="text-[10px] text-slate-500 mt-1">
              Illustrative{unstatedCount > 0 ? ` (+${unstatedCount} provenance not stated)` : ''}
            </div>
          </div>
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
            <div className="text-xl font-semibold text-slate-700">
              {loading ? (
                <Unmeasured reason="The control sweep has not finished." />
              ) : (
                <Ratio numerator={controlsRead} denominator={mappings.length} tone="text-slate-700" />
              )}
            </div>
            <div className="text-[10px] text-slate-500 mt-1">
              Controls answered{mappings.length > sweptCount ? ` · sweep capped at ${sweptCount}` : ''}
            </div>
          </div>
        </div>
        {note && <p className="text-[10px] text-slate-400 mt-3 leading-relaxed">{note}</p>}
      </div>

      <SectionCard
        title="Control mappings and their evidence"
        subtitle="One row per framework requirement. Evidence is only known for controls inside the sweep window; the rest are unmeasured, not empty."
        right={
          <CollectButton
            framework={framework}
            frameworkName={frameworkName}
            run={collectRun}
            disabled={collectDisabled}
            onCollect={onCollect}
            compact
          />
        }
      >
        {/* Said before the rows, because a row reading "no evidence returned" is the same shape
            whether the collector found nothing or was never asked. Here it was never asked. */}
        {nothingCollected && (
          <p className="px-4 py-2.5 text-[11px] text-amber-700 bg-amber-50/70 border-b border-amber-100 leading-relaxed">
            {NO_EVIDENCE_COPY} {IN_MEMORY_CAVEAT}
          </p>
        )}
        {mappings.length === 0 ? (
          <SectionState
            loading={loading}
            state={state}
            note={note}
            emptyIcon="document-magnifying-glass"
            emptyTitle="No control mappings for this framework"
            emptyDescription="The compliance-evidence service answered and returned no mappings. This table populates once framework requirements are mapped to AVA controls."
          />
        ) : (
          <div className="divide-y divide-slate-100">
            {mappings.map((mapped, index) => {
              const swept = index < EVIDENCE_SWEEP_CAP;
              const controlItems = byControl.get(mapped.control_id) ?? [];
              const measuredHere = controlItems.filter(it => provenanceOf(it) === 'measured').length;
              const mappedControls = mapped.ava_controls ?? [];
              const isOpen = expandedControl === mapped.control_id;

              return (
                <div key={mapped.control_id}>
                  <button
                    onClick={() => onToggleControl(mapped.control_id)}
                    className="w-full text-left p-4 hover:bg-slate-50/50 transition-colors"
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 mb-1">
                          <span className="text-xs font-mono text-slate-500">{mapped.control_id}</span>
                          <span
                            className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${PRIORITY_CHIP[mapped.priority]}`}
                          >
                            {mapped.priority}
                          </span>
                          {mappedControls.length === 0 ? (
                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-rose-100 text-rose-700">
                              no AVA control mapped
                            </span>
                          ) : (
                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-600 border border-indigo-100">
                              {mappedControls.length} AVA control{mappedControls.length === 1 ? '' : 's'}
                            </span>
                          )}
                          {!swept ? (
                            <span
                              className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-100 text-slate-500"
                              title={`Outside the ${EVIDENCE_SWEEP_CAP}-control evidence sweep, so its evidence is unknown rather than zero.`}
                            >
                              evidence not swept
                            </span>
                          ) : measuredHere > 0 ? (
                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                              {measuredHere} measured item{measuredHere === 1 ? '' : 's'}
                            </span>
                          ) : controlItems.length > 0 ? (
                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-dashed border-amber-300">
                              {controlItems.length} item{controlItems.length === 1 ? '' : 's'}, none measured
                            </span>
                          ) : (
                            <span
                              className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-100 text-slate-500"
                              title="The sweep returned no evidence item for this control. If its read failed, the note above names it."
                            >
                              no evidence returned
                            </span>
                          )}
                        </div>
                        <p className="text-sm font-medium text-slate-900">{mapped.control_name}</p>
                        <p className="text-xs text-slate-500 mt-0.5 line-clamp-2">{mapped.description}</p>
                        <div className="flex flex-wrap gap-1 mt-2">
                          {(mapped.evidence_types ?? []).map(type => (
                            <span
                              key={type}
                              className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600"
                            >
                              {prettyEnum(type)}
                            </span>
                          ))}
                        </div>
                      </div>
                      <Icon
                        name={isOpen ? 'chevron-up' : 'chevron-down'}
                        className="w-4 h-4 text-slate-400 shrink-0 mt-1"
                      />
                    </div>
                  </button>

                  {isOpen && (
                    <div className="px-4 pb-4 space-y-3">
                      <div>
                        <h5 className="text-xs font-medium text-slate-700 mb-1.5">AVA controls mapped</h5>
                        {mappedControls.length === 0 ? (
                          <p className="text-xs text-rose-600">
                            None. This requirement is uncovered, which is a finding rather than a missing reading.
                          </p>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {mappedControls.map(ctrl => (
                              <span
                                key={ctrl}
                                className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-100"
                              >
                                <Icon name="shield-check" className="w-3 h-3" />
                                {prettyEnum(ctrl)}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div>
                        <h5 className="text-xs font-medium text-slate-700 mb-1.5">Evidence items</h5>
                        {!swept ? (
                          <p className="text-xs text-slate-500">
                            Not swept. The evidence read is capped at {EVIDENCE_SWEEP_CAP} controls per framework
                            because the backend collects on first read, so this control's evidence is unknown
                            rather than absent.
                          </p>
                        ) : controlItems.length === 0 ? (
                          <p className="text-xs text-slate-500">
                            The endpoint answered and returned no item for this control.
                          </p>
                        ) : (
                          <div className="space-y-1.5">
                            {controlItems.map(item => (
                              <EvidenceItemRow key={item.evidence_id} item={item} />
                            ))}
                          </div>
                        )}
                      </div>

                      {mapped.notes && (
                        <p className="text-[11px] text-slate-500 leading-relaxed border-t border-slate-100 pt-2">
                          {mapped.notes}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>
    </div>
  );
}

function EvidenceItemRow({ item }: { item: ComplianceEvidenceItem }) {
  const prov = provenanceOf(item);
  const chip = PROVENANCE_CHIP[prov];
  const collected = timeAgo(item.collected_at);

  return (
    <div className="flex items-start gap-2 p-2 rounded-lg bg-slate-50 border border-slate-100">
      <div className="flex-1 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-slate-800">{prettyEnum(item.evidence_type)}</span>
          <span
            className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border ${chip.cls}`}
            title={chip.title}
          >
            <Icon name={chip.icon} className="w-3 h-3" />
            {chip.label}
          </span>
          <span className="text-[10px] text-slate-400" title="The service's own status for this item.">
            status: {item.status}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-3 mt-1 text-[10px] text-slate-500">
          <span className="flex items-center gap-1">
            <Icon name="server-stack" className="w-3 h-3" />
            {item.source}
          </span>
          <span className="flex items-center gap-1">
            <Icon name="clock" className="w-3 h-3" />
            {collected ? (
              <span title={item.collected_at}>collected {collected}</span>
            ) : (
              <Unmeasured reason="This item carries no parseable collection timestamp." />
            )}
          </span>
          <span className="flex items-center gap-1">
            <Icon name="user" className="w-3 h-3" />
            {item.collected_by}
          </span>
          <span>valid {item.validity_period_days}d</span>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// Ops Linkage — what this bridge cannot measure yet, and what would populate it
// ============================================================================

/**
 * This replaces four tabs of literals: Incident Mapping, Policy Violations, Change Compliance
 * and Upcoming Audits. Each rendered invented rows, and none has a store behind it. Stating
 * that plainly is more useful to a reviewer than a "Demo" badge over an invented compliance
 * score, and it names exactly what has to exist before the view can return.
 */
const LINKAGE_GAPS: { icon: IconName; title: string; whyAbsent: string; whatWouldPopulate: string }[] = [
  {
    icon: 'exclamation-triangle',
    title: 'Incident to control mapping',
    whyAbsent:
      'No AVA store records which framework controls an incident touched. The operations table can hold incidents, but nothing links one to a control, so the mapping cannot be measured at any incident count.',
    whatWouldPopulate:
      'A per-incident control-impact record written when an incident is triaged. Incident records themselves are on the Incidents tab, which reads the operations store directly.',
  },
  {
    icon: 'shield-exclamation',
    title: 'Operational policy violations',
    whyAbsent:
      'There is no violation store and no route to read one. Change-without-approval, escalation-bypass and runbook-skip are all derived from an approval trail that is not configured in this deployment.',
    whatWouldPopulate:
      'A configured approval-requests table plus a change feed, so a deployment without an approval record can be detected rather than asserted.',
  },
  {
    icon: 'arrows-right-left',
    title: 'Change compliance (pre / post deploy)',
    whyAbsent:
      'The deployments store holds no rows, so a pre-deployment pass rate has no denominator. A percentage over zero changes would be a fabricated number, not a 100% or a 0%.',
    whatWouldPopulate:
      'Change records with pre- and post-deployment check outcomes. Until then the Changes tab shows the measured zero directly.',
  },
  {
    icon: 'calendar',
    title: 'Audit schedule and prep status',
    whyAbsent:
      'No audit-schedule store exists. Evidence packages are not listed either: they are generated on demand per framework by the export endpoint, so "0 packages" would be the absence of a registry rather than a measured zero.',
    whatWouldPopulate:
      'An audit calendar with per-audit evidence requirements. Coverage and evidence for any framework can already be exported on demand from the Evidence tab.',
  },
];

function OpsLinkage() {
  return (
    <SectionCard
      title="Ops linkage: not measurable yet"
      subtitle="Four views used to render invented rows here. They are listed rather than drawn, with the store each one needs."
      right={<StateChip state="not-configured" />}
    >
      <div className="divide-y divide-slate-100">
        {LINKAGE_GAPS.map(gap => (
          <div key={gap.title} className="p-4">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-lg bg-slate-100 shrink-0">
                <Icon name={gap.icon} className="w-4 h-4 text-slate-400" />
              </div>
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <h4 className="text-sm font-medium text-slate-700">{gap.title}</h4>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">no store</span>
                </div>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">{gap.whyAbsent}</p>
                <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">
                  <span className="text-slate-400">Would populate from: </span>
                  {gap.whatWouldPopulate}
                </p>
              </div>
            </div>
          </div>
        ))}
      </div>
      <p className="px-4 py-3 text-[10px] text-slate-400 border-t border-slate-100 leading-relaxed">
        Absence of a store is not a compliance finding, and it is not rendered as one. The measurable half of
        this bridge is on the other three tabs: framework coverage over real denominators, uncovered
        requirements as findings, and per-item evidence provenance.
      </p>
    </SectionCard>
  );
}

/**
 * AuditEvidence — the compliance evidence chain for one framework, as measured.
 *
 * WHAT THIS TAB NOW RENDERS, AND WHY IT LOOKS EMPTIER THAN IT DID
 * ---------------------------------------------------------------
 * This component used to render 18 hand-written evidence items, 8 fabricated
 * auto-collection rules (PagerDuty / ServiceNow / Confluence / SharePoint — none of which
 * AVA integrates with), 6 invented gaps and 4 audit packages with invented item counts and
 * author names, all under a page badge that OR-ed three hooks together. The packages view
 * rendered `MOCK_PACKAGES` unconditionally while that badge could read "Live".
 *
 * Every one of those rows is gone. Nothing on this page is seeded. What replaces them comes
 * from `/api/v1/govern/compliance-evidence`, which derives coverage from ACTUAL AVA control
 * state:
 *
 *   • framework coverage — server-side `covered / total` over a real denominator. For SOC 2
 *     that is 1 of 7 controls (14.3%): only the kill-switch collector reads a real source.
 *     That is a FINDING, rendered with its denominator visible — not a failure to load.
 *   • control mappings   — the framework requirement -> AVA control map, with the evidence
 *     types each requirement needs.
 *   • evidence items     — per item, `provenance` is 'measured' (read from the named source)
 *     or 'illustrative' (a worked example). 11 of the 12 backend collectors return hardcoded
 *     literals, so illustrative is the common case. An illustrative item is NEVER presented
 *     as collected: the backend's own coverage maths counts an illustrative-only control as
 *     PENDING, and this view uses the same ladder.
 *   • frameworks         — the supported-framework catalogue with real control counts.
 *
 * WHAT IS DELIBERATELY ABSENT
 *   • Attestation. There is no attestation store; the old flow wrote approvals into
 *     localStorage and rendered an invented attestor name and timestamp against them.
 *     Attestation lives in AttestationWorkflow.tsx, not here, and inventing an audit trail is
 *     the one thing an evidence page must not do.
 *   • An evidence-category taxonomy (incident / change / access / …). `ComplianceEvidenceItem`
 *     carries no category, so those six cards were computing completeness percentages over
 *     mock rows.
 *   • A package registry. `GET .../frameworks/{fw}/export` GENERATES a package on demand and
 *     is OPERATOR-only; nothing lists stored packages. "0 packages" would be the absence of a
 *     store, not a measured zero, so the Export view says so and offers the real action.
 *
 * HONESTY RULES APPLIED HERE
 *   • The page badge COUNTS its four reads; it never ORs them.
 *   • `null` is rendered as an em dash in slate, never as 0, and never in a success colour.
 *   • A reachable-but-empty read gets copy naming what would populate it — not a spinner and
 *     not a fabricated row.
 *   • Every read's own `note` is printed verbatim rather than paraphrased.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import StatCard, { type StatCardVariant } from '../StatCard';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import {
  useAuditEvidence,
  useAuditPackages,
  useEvidenceGaps,
  type ComplianceEvidenceItem,
  type ComplianceFramework,
  type ComplianceFrameworkInfo,
  type ControlMapping,
  type EvidenceExport,
  type EvidenceGap,
  type FrameworkCoverageResponse,
  type OpsReadProvenance,
  type OpsReadState,
} from './useOpsLiveData';

// ─────────────────────────── Constants ───────────────────────────

/** Unmeasured. Muted slate, never a 0, never success or alarm. */
const NOT_MEASURED = '—';

/** SOC 2 is the framework with real AVA control mappings, so it is the landing framework. */
const DEFAULT_FRAMEWORK: ComplianceFramework = 'soc2';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How one completed read is labelled. Mirrors `OpsReadState` exactly so the four outcomes
 * stay four outcomes on screen: a measured zero is not a failure and a failure is not a zero.
 */
const READ_STATE_CHIP: Record<OpsReadState, { label: string; cls: string; icon: IconName }> = {
  rows: {
    label: 'Measured',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    icon: 'check-circle',
  },
  'measured-empty': {
    label: 'Measured · empty',
    cls: 'bg-slate-100 text-slate-600 border-slate-200',
    icon: 'minus-circle',
  },
  'not-configured': {
    label: 'Not configured',
    cls: 'bg-slate-100 text-slate-500 border-slate-200',
    icon: 'no-symbol',
  },
  failed: {
    label: 'Read failed',
    cls: 'bg-rose-50 text-rose-700 border-rose-200',
    icon: 'exclamation-triangle',
  },
};

/**
 * The four states a requirement can be in, using the BACKEND's ladder
 * (`govern_compliance_evidence_service.py:534-545`) rather than a second convention:
 * measured evidence -> covered; illustrative-only -> pending; mapped with no evidence ->
 * pending; nothing mapped -> gap.
 */
type ControlState = 'measured' | 'illustrative' | 'pending' | 'unmapped';

const CONTROL_STATE_CHIP: Record<ControlState, { label: string; cls: string; title: string }> = {
  measured: {
    label: 'Measured',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    title: 'At least one evidence item was read from its named source. This is the only state an auditor can rely on.',
  },
  illustrative: {
    label: 'Illustrative only',
    cls: 'bg-amber-50 text-amber-700 border-dashed border-amber-300',
    title: 'Evidence items exist for this control but every one is a worked example, not a reading. The backend counts this control as PENDING, not covered.',
  },
  pending: {
    label: 'Mapped · unevidenced',
    cls: 'bg-slate-100 text-slate-600 border-slate-200',
    title: 'AVA controls are mapped to this requirement and no evidence item came back for it.',
  },
  unmapped: {
    label: 'Unmapped',
    cls: 'bg-rose-50 text-rose-700 border-rose-200',
    title: 'No AVA control is mapped to this requirement at all. Nothing can produce evidence for it.',
  },
};

const PRIORITY_CHIP: Record<ControlMapping['priority'], string> = {
  critical: 'bg-rose-100 text-rose-700',
  high: 'bg-amber-100 text-amber-700',
  medium: 'bg-blue-100 text-blue-700',
  low: 'bg-slate-100 text-slate-600',
};

/** The backend's per-item status vocabulary. 'illustrative' is deliberately not green. */
const ITEM_STATUS_CLS: Record<string, string> = {
  collected: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  illustrative: 'bg-amber-50 text-amber-700 border-dashed border-amber-300',
  pending: 'bg-slate-100 text-slate-600 border-slate-200',
  gap: 'bg-rose-50 text-rose-700 border-rose-200',
  expired: 'bg-slate-100 text-slate-500 border-slate-200',
};

// ─────────────────────────── Helpers ───────────────────────────

/**
 * Parse a backend timestamp as UTC.
 *
 * `collected_at` / `generated_at` are `datetime.utcnow()` serialised with NO offset, and
 * `Date.parse` reads an offset-less timestamp as LOCAL time — which shifted every collection
 * time by the viewer's UTC offset and could push an expiry across a day boundary.
 * useOpsLiveData.ts carries an identical module-private helper (`opsUtcMs`); this is a
 * deliberate local copy rather than a second convention.
 */
function utcMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const hasZone = /(?:Z|z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isNaN(ms) ? null : ms;
}

function formatMs(ms: number | null): string {
  if (ms === null) return NOT_MEASURED;
  return new Date(ms).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatStamp(value: string | null | undefined): string {
  return formatMs(utcMs(value));
}

function formatDay(value: string | null | undefined): string {
  const ms = utcMs(value);
  if (ms === null) return NOT_MEASURED;
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/** 'killswitch_status' -> 'Killswitch status'. Display only; the raw value is shown in mono. */
function humanize(value: string): string {
  const spaced = value.replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** `control_mapping_id` is `"{framework}#{control_id}"`; no control id contains a '#'. */
function controlIdOf(item: ComplianceEvidenceItem): string {
  const idx = item.control_mapping_id.indexOf('#');
  return idx >= 0 ? item.control_mapping_id.slice(idx + 1) : item.control_mapping_id;
}

function isMeasured(item: ComplianceEvidenceItem): boolean {
  // Tested FOR 'measured', not against 'illustrative': the field is optional on the wire type
  // and the backend model defaults it to 'illustrative', so an item that arrives without it
  // must not inherit the claim.
  return item.provenance === 'measured';
}

function maxMs(values: (number | null)[]): number | null {
  const real = values.filter((n): n is number => n !== null);
  return real.length > 0 ? Math.max(...real) : null;
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// ─────────────────────────── Derived shapes ───────────────────────────

interface ControlRow {
  mapping: ControlMapping;
  items: ComplianceEvidenceItem[];
  measured: number;
  illustrative: number;
  lastCollectedMs: number | null;
  state: ControlState;
}

interface CollectorRow {
  evidenceType: string;
  sources: string[];
  total: number;
  measured: number;
  lastCollectedMs: number | null;
  requiredBy: string[];
}

// ─────────────────────────── Small shared pieces ───────────────────────────

function Unmeasured({ title }: { title: string }) {
  return (
    <span className="text-slate-400 cursor-help" title={title}>
      {NOT_MEASURED}
    </span>
  );
}

function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 space-y-2">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="h-4 rounded bg-slate-100 animate-pulse" style={{ width: `${95 - i * 12}%` }} />
      ))}
    </div>
  );
}

/**
 * A reachable source with nothing in it. Slate icon, never an emerald tick: "no rows" is not
 * good news, and `hint` has to name what would put rows here.
 */
function EmptyState({
  icon,
  title,
  body,
  hint,
}: {
  icon: IconName;
  title: string;
  body: string;
  hint?: string;
}) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8 text-center">
      <Icon name={icon} className="w-10 h-10 text-slate-300 mx-auto mb-3" />
      <div className="text-sm font-semibold text-slate-700 mb-1">{title}</div>
      <p className="text-xs text-slate-500 max-w-2xl mx-auto leading-relaxed">{body}</p>
      {hint && (
        <p className="text-[11px] text-slate-400 max-w-2xl mx-auto mt-2 leading-relaxed">
          What would populate this: {hint}
        </p>
      )}
    </div>
  );
}

/** One read's outcome plus its own words. `note` is printed verbatim, never paraphrased. */
function ReadNote({
  label,
  endpoint,
  prov,
  loading,
}: {
  label: string;
  endpoint: string;
  prov: OpsReadProvenance;
  loading: boolean;
}) {
  if (loading) {
    return (
      <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 flex items-center gap-2">
        <Icon name="spinner" className="w-3 h-3 text-slate-400 animate-spin" />
        <span className="text-[11px] text-slate-500">Reading {label}…</span>
      </div>
    );
  }
  const chip = READ_STATE_CHIP[prov.state];
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2">
      <div className="flex items-center flex-wrap gap-2">
        <span className={`inline-flex items-center gap-1 text-[9px] font-medium px-1.5 py-0.5 rounded border ${chip.cls}`}>
          <Icon name={chip.icon} className="w-3 h-3" />
          {chip.label}
        </span>
        <span className="text-[11px] font-medium text-slate-700">{label}</span>
        <span className="text-[10px] text-slate-400 font-mono">{endpoint}</span>
        <span className="text-[10px] text-slate-400 font-mono ml-auto">source: {prov.source}</span>
      </div>
      {prov.note && <p className="text-[11px] text-slate-600 mt-1.5 leading-relaxed">{prov.note}</p>}
    </div>
  );
}

function ProvenanceCell({ item }: { item: ComplianceEvidenceItem }) {
  if (isMeasured(item)) {
    return (
      <span
        className="inline-flex items-center gap-1 text-[9px] font-medium px-1.5 py-0.5 rounded border bg-emerald-50 text-emerald-700 border-emerald-200"
        title={`Read from ${item.source}. This is auditable evidence.`}
      >
        <Icon name="check-circle" className="w-3 h-3" />
        Measured
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 text-[9px] font-medium px-1.5 py-0.5 rounded border border-dashed bg-amber-50 text-amber-700 border-amber-300"
      title={
        item.provenance
          ? 'A worked example, not a reading from the named source. Not evidence an auditor can rely on.'
          : 'This item arrived with no provenance field. It is treated as illustrative: the backend defaults provenance to "illustrative" so a collector has to opt in to claiming it measured something.'
      }
    >
      <Icon name="light-bulb" className="w-3 h-3" />
      Illustrative
    </span>
  );
}

function ControlStateChip({ state }: { state: ControlState }) {
  const chip = CONTROL_STATE_CHIP[state];
  return (
    <span
      className={`inline-flex items-center text-[9px] font-medium px-1.5 py-0.5 rounded border cursor-help ${chip.cls}`}
      title={chip.title}
    >
      {chip.label}
    </span>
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
      <div className="px-5 py-3 border-b border-slate-100 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
          {subtitle && <p className="text-[11px] text-slate-500 mt-0.5">{subtitle}</p>}
        </div>
        {right}
      </div>
      {children}
    </div>
  );
}

// ─────────────────────────── Framework picker ───────────────────────────

function FrameworkPicker({
  framework,
  frameworks,
  loading,
  onSelect,
}: {
  framework: ComplianceFramework;
  frameworks: ComplianceFrameworkInfo[];
  loading: boolean;
  onSelect: (fw: ComplianceFramework) => void;
}) {
  if (loading) {
    return <div className="h-7 w-48 rounded-lg bg-slate-100 animate-pulse" />;
  }
  if (frameworks.length === 0) {
    // No invented fallback list: the catalogue is the only source of framework names and
    // control counts, so when it cannot be read the picker offers exactly what is in use.
    return (
      <span
        className="text-[11px] text-slate-500 border border-slate-200 rounded-lg px-2 py-1 cursor-help"
        title="The framework catalogue could not be read, so no other framework can be offered. Retry the reads to populate it."
      >
        {framework} <span className="text-slate-400">(catalogue unavailable)</span>
      </span>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <label htmlFor="evidence-framework" className="text-[11px] text-slate-500">
        Framework
      </label>
      <select
        id="evidence-framework"
        value={framework}
        onChange={e => onSelect(e.target.value as ComplianceFramework)}
        className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white"
      >
        {frameworks.map(f => (
          <option key={f.id} value={f.id}>
            {f.name} ({f.control_count} controls)
          </option>
        ))}
      </select>
    </div>
  );
}

// ─────────────────────────── Coverage view ───────────────────────────

function coverageVariant(pct: number | null): StatCardVariant {
  if (pct === null) return 'muted';
  if (pct >= 90) return 'success';
  if (pct >= 50) return 'warning';
  return 'danger';
}

interface CoverageViewProps {
  framework: ComplianceFramework;
  frameworkName: string;
  coverage: FrameworkCoverageResponse | null;
  coverageLoading: boolean;
  coverageProv: OpsReadProvenance;
  evidenceProv: OpsReadProvenance;
  evidenceLoading: boolean;
  mappingCount: number;
  itemCount: number;
  measuredCount: number;
  illustrativeCount: number;
  controlsRead: number;
  frameworks: ComplianceFrameworkInfo[];
  frameworksLoading: boolean;
  onSelectFramework: (fw: ComplianceFramework) => void;
}

function CoverageView({
  framework,
  frameworkName,
  coverage,
  coverageLoading,
  coverageProv,
  evidenceProv,
  evidenceLoading,
  mappingCount,
  itemCount,
  measuredCount,
  illustrativeCount,
  controlsRead,
  frameworks,
  frameworksLoading,
  onSelectFramework,
}: CoverageViewProps) {
  const pct = coverage ? coverage.coverage_percentage : null;
  const total = coverage ? coverage.total_controls : null;
  const covered = coverage ? coverage.covered_controls : null;
  const pending = coverage ? coverage.pending_controls : null;
  const gap = coverage ? coverage.gap_controls : null;
  const evidenceFailed = evidenceProv.state === 'failed';

  return (
    <div className="space-y-4">
      {coverageLoading ? (
        <Skeleton rows={4} />
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <StatCard
            label="Coverage"
            value={pct === null ? <Unmeasured title="Coverage counts could not be read, so there is no denominator. This is unknown, not 0%." /> : `${pct.toFixed(1)}%`}
            sub={
              pct === null
                ? 'No denominator'
                : `${covered} of ${total} controls carry measured evidence`
            }
            variant={coverageVariant(pct)}
            icon={<Icon name="chart-pie" className="w-4 h-4 text-slate-400" />}
          />
          <StatCard
            label="Controls"
            value={total ?? (mappingCount > 0 ? mappingCount : <Unmeasured title="Neither the coverage read nor the control-mapping read returned a control count." />)}
            sub={total === null && mappingCount > 0 ? 'From control mappings' : `${frameworkName} requirements`}
            variant="default"
            icon={<Icon name="clipboard-document-list" className="w-4 h-4 text-slate-400" />}
          />
          <StatCard
            label="Evidenced"
            value={covered ?? <Unmeasured title="Coverage counts could not be read." />}
            sub={covered === null ? 'Unknown' : covered === 0 ? 'No control has measured evidence' : 'Measured evidence on file'}
            variant={
              covered === null || total === 0
                ? 'muted'
                : covered === total
                  ? 'success'
                  : covered === 0
                    ? 'warning'
                    : 'default'
            }
            icon={<Icon name="check-badge" className="w-4 h-4 text-slate-400" />}
          />
          <StatCard
            label="Mapped, unevidenced"
            value={pending ?? <Unmeasured title="Coverage counts could not be read, so &quot;mapped but unevidenced&quot; is unknown, not 0." />}
            sub={pending === null ? 'Unknown' : pending === 0 ? 'Measured zero' : 'AVA control mapped, no reading yet'}
            variant={pending === null ? 'muted' : pending === 0 ? 'default' : 'warning'}
            icon={<Icon name="clock" className="w-4 h-4 text-slate-400" />}
          />
          <StatCard
            label="Unmapped"
            value={gap ?? <Unmeasured title="Coverage counts could not be read." />}
            sub={gap === null ? 'Unknown' : gap === 0 ? 'Every requirement is mapped — a measured zero' : 'No AVA control mapped'}
            variant={gap === null ? 'muted' : gap === 0 ? 'default' : 'danger'}
            icon={<Icon name="link-slash" className="w-4 h-4 text-slate-400" />}
          />
          <StatCard
            label="Measured items"
            value={evidenceFailed ? <Unmeasured title="The evidence sweep failed, so the item count is unknown." /> : measuredCount}
            sub={
              evidenceFailed
                ? 'Sweep failed'
                : `of ${itemCount} returned · ${illustrativeCount} illustrative`
            }
            variant={evidenceFailed ? 'muted' : measuredCount > 0 ? 'default' : 'warning'}
            icon={<Icon name="document-check" className="w-4 h-4 text-slate-400" />}
          />
        </div>
      )}

      {/* What the number means, in plain words, with the denominator spelled out. */}
      {!coverageLoading && coverage && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
          <div className="flex items-start gap-3">
            <Icon name="information-circle" className="w-5 h-5 text-blue-500 flex-shrink-0 mt-0.5" />
            <div className="text-xs text-slate-600 leading-relaxed">
              <span className="font-semibold text-slate-900">
                {coverage.covered_controls} of {coverage.total_controls} {coverage.framework_name} controls
              </span>{' '}
              carry evidence that was actually read from its named source ({coverage.coverage_percentage}%).
              A control counts as covered only when at least one unexpired evidence item has
              provenance <span className="font-mono text-[11px]">measured</span>; the backend counts an
              illustrative-only control as <span className="font-semibold">pending</span>, not covered.
              {coverage.pending_controls > 0 && (
                <>
                  {' '}
                  {coverage.pending_controls} control{coverage.pending_controls === 1 ? ' is' : 's are'} mapped to an
                  AVA control but not yet evidenced.
                </>
              )}
              {coverage.gap_controls > 0 && (
                <>
                  {' '}
                  {coverage.gap_controls} requirement{coverage.gap_controls === 1 ? ' has' : 's have'} no AVA control
                  mapped at all.
                </>
              )}{' '}
              This is a finding with a visible denominator, not a failed load.
              {coverage.last_updated && (
                <span className="text-slate-400"> Most recent measured evidence: {formatStamp(coverage.last_updated)}.</span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Read provenance for both reads that feed the numbers above. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <ReadNote
          label="Framework coverage"
          endpoint={`GET /compliance-evidence/frameworks/${framework}/coverage`}
          prov={coverageProv}
          loading={coverageLoading}
        />
        <ReadNote
          label={`Evidence sweep (${controlsRead} control${controlsRead === 1 ? '' : 's'} read)`}
          endpoint={`GET …/frameworks/${framework}/evidence/{control}`}
          prov={evidenceProv}
          loading={evidenceLoading}
        />
      </div>

      <div className="rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2 flex items-start gap-2">
        <Icon name="exclamation-circle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
        <p className="text-[11px] text-amber-800 leading-relaxed">
          Collection is lazy: the backend collects a control's evidence the first time that control's
          evidence endpoint is read, so coverage read at the same instant as the sweep predates it.
          This view re-reads coverage once the sweep settles, which is why the percentage can move
          on first load.
        </p>
      </div>

      {/* The framework catalogue — a real read. No coverage is shown for the frameworks that
          were not queried, because none was measured for them. */}
      <SectionCard
        title="Supported frameworks"
        subtitle="Control counts are the catalogue's own. Coverage is only read for the selected framework."
      >
        {frameworksLoading ? (
          <div className="p-4">
            <Skeleton rows={2} />
          </div>
        ) : frameworks.length === 0 ? (
          <EmptyState
            icon="rectangle-stack"
            title="No framework catalogue"
            body="GET /compliance-evidence/frameworks returned no frameworks, so there is nothing to select between."
            hint="a reachable compliance-evidence service — the framework list is static server-side configuration, so an empty list means the read did not land."
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 p-4">
            {frameworks.map(f => {
              const selected = f.id === framework;
              return (
                <button
                  key={f.id}
                  onClick={() => onSelectFramework(f.id)}
                  className={`text-left rounded-lg border p-3 transition-all ${
                    selected
                      ? 'border-indigo-300 bg-indigo-50/60 shadow-sm'
                      : 'border-slate-200 bg-white hover:border-slate-300 hover:shadow-sm'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900">{f.name}</span>
                    {/* "0 controls" would read as a measured empty estate. An unmapped
                        framework is labelled as such instead, because the count is not the
                        interesting fact about it — the absence of a crosswalk is. */}
                    {f.mapped === false ? (
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 whitespace-nowrap"
                        title={f.unmapped_reason ?? undefined}
                      >
                        not mapped
                      </span>
                    ) : (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 whitespace-nowrap">
                        {f.control_count} controls
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1 leading-snug">{f.description}</p>
                  <div className="mt-2 text-[10px]">
                    {f.mapped === false ? (
                      /* No "select to measure" affordance: selecting it measures nothing,
                         and offering the action implies a reading is available. */
                      <span className="text-slate-400">
                        Modelled, not mapped — no coverage to read
                      </span>
                    ) : selected ? (
                      <span className="text-indigo-600 font-medium">
                        Coverage read:{' '}
                        {coverage ? `${coverage.covered_controls}/${coverage.total_controls}` : NOT_MEASURED}
                      </span>
                    ) : (
                      <span className="text-slate-400">Coverage not read — select to measure</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </SectionCard>
    </div>
  );
}

// ─────────────────────────── Controls view ───────────────────────────

function ControlsView({
  framework,
  rows,
  loading,
  prov,
}: {
  framework: ComplianceFramework;
  rows: ControlRow[];
  loading: boolean;
  prov: OpsReadProvenance;
}) {
  if (loading) return <Skeleton rows={6} />;

  if (rows.length === 0) {
    return (
      <div className="space-y-3">
        {/* A failed read and an empty framework are different findings and get different copy:
            "no mappings came back" must not be printed over a request that never landed. */}
        <EmptyState
          icon="clipboard-document-list"
          title={prov.state === 'failed' ? 'Control mappings could not be read' : 'No control mappings for this framework'}
          body={
            prov.state === 'failed'
              ? `The read of GET /compliance-evidence/frameworks/${framework}/controls did not complete, so the mapping set is unknown — not empty. The read's own words are below.`
              : `GET /compliance-evidence/frameworks/${framework}/controls returned no requirement-to-AVA-control mappings, so there is nothing to evidence against.`
          }
          hint={
            prov.state === 'failed'
              ? undefined
              : 'a framework mapping table on the server (FRAMEWORK_MAPPINGS). An empty list here means this framework has no mappings defined, not that its controls all pass.'
          }
        />
        <ReadNote
          label="Control mappings"
          endpoint={`GET /compliance-evidence/frameworks/${framework}/controls`}
          prov={prov}
          loading={false}
        />
      </div>
    );
  }

  const measured = rows.filter(r => r.state === 'measured').length;
  const illustrativeOnly = rows.filter(r => r.state === 'illustrative').length;
  const pending = rows.filter(r => r.state === 'pending').length;
  const unmapped = rows.filter(r => r.state === 'unmapped').length;

  return (
    <div className="space-y-3">
      <SectionCard
        title="Requirement to AVA control mapping"
        subtitle={`${rows.length} requirement${rows.length === 1 ? '' : 's'} · ${measured} measured · ${illustrativeOnly} illustrative-only · ${pending} unevidenced · ${unmapped} unmapped`}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
                <th scope="col" className="px-4 py-2 text-left font-medium">Control</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Priority</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">AVA controls</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Required evidence</th>
                <th scope="col" className="px-4 py-2 text-center font-medium">Items</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Last collected</th>
                <th scope="col" className="px-4 py-2 text-center font-medium">State</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map(row => (
                <tr key={row.mapping.control_id} className="hover:bg-slate-50/40 align-top">
                  <td className="px-4 py-2">
                    <div className="font-mono text-xs text-slate-500">{row.mapping.control_id}</div>
                    <div className="text-xs font-medium text-slate-900">{row.mapping.control_name}</div>
                    {row.mapping.notes && (
                      <div className="text-[10px] text-slate-500 mt-0.5 max-w-sm leading-snug">{row.mapping.notes}</div>
                    )}
                  </td>
                  <td className="px-4 py-2">
                    <span className={`text-[9px] font-medium px-1.5 py-0.5 rounded ${PRIORITY_CHIP[row.mapping.priority]}`}>
                      {row.mapping.priority}
                    </span>
                  </td>
                  <td className="px-4 py-2">
                    {(row.mapping.ava_controls ?? []).length === 0 ? (
                      <span className="text-[10px] text-rose-600">none mapped</span>
                    ) : (
                      <div className="flex flex-wrap gap-1 max-w-[180px]">
                        {(row.mapping.ava_controls ?? []).map(c => (
                          <span key={c} className="text-[9px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-100 font-mono">
                            {c}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-2">
                    <div className="flex flex-wrap gap-1 max-w-[200px]">
                      {(row.mapping.evidence_types ?? []).map(t => (
                        <span key={t} className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-mono">
                          {t}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="px-4 py-2 text-center text-xs">
                    {row.items.length === 0 ? (
                      <Unmeasured title="No evidence item came back for this control." />
                    ) : (
                      <span className="text-slate-700">
                        <span className={row.measured > 0 ? 'text-emerald-700 font-semibold' : 'text-slate-400'}>
                          {row.measured}
                        </span>
                        <span className="text-slate-400"> / {row.items.length}</span>
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2 text-xs text-slate-500 whitespace-nowrap">
                    {row.lastCollectedMs === null ? (
                      <Unmeasured title="Nothing has been collected for this control." />
                    ) : (
                      formatMs(row.lastCollectedMs)
                    )}
                  </td>
                  <td className="px-4 py-2 text-center">
                    <ControlStateChip state={row.state} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>
      <ReadNote
        label="Control mappings and evidence sweep"
        endpoint={`GET …/frameworks/${framework}/controls + /evidence/{control}`}
        prov={prov}
        loading={false}
      />
    </div>
  );
}

// ─────────────────────────── Evidence view ───────────────────────────

function EvidenceDetail({ item, onClose }: { item: ComplianceEvidenceItem; onClose: () => void }) {
  const collectedMs = utcMs(item.collected_at);
  const expiresMs = collectedMs === null ? null : collectedMs + item.validity_period_days * DAY_MS;
  const entries = Object.entries(item.data ?? {});

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="bg-white rounded-xl shadow-xl max-w-3xl w-full max-h-[90vh] overflow-auto"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Evidence item detail"
      >
        <div className="px-6 py-4 border-b border-slate-100 flex items-start justify-between sticky top-0 bg-white">
          <div>
            <div className="flex items-center flex-wrap gap-2">
              <span className="font-mono text-xs text-slate-500">{item.evidence_id}</span>
              <ProvenanceCell item={item} />
              <span
                className={`text-[9px] font-medium px-1.5 py-0.5 rounded border ${
                  ITEM_STATUS_CLS[item.status] ?? 'bg-slate-100 text-slate-600 border-slate-200'
                }`}
              >
                {humanize(item.status)}
              </span>
            </div>
            <h3 className="text-lg font-semibold text-slate-900 mt-1">{humanize(item.evidence_type)}</h3>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-slate-100 transition-colors" aria-label="Close">
            <Icon name="x-mark" className="w-5 h-5 text-slate-400" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          {!isMeasured(item) && (
            <div className="rounded-lg border border-dashed border-amber-300 bg-amber-50/60 px-3 py-2 flex items-start gap-2">
              <Icon name="light-bulb" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
              <p className="text-[11px] text-amber-800 leading-relaxed">
                This item is a worked example, not a reading from <span className="font-mono">{item.source}</span>. It
                shows the shape the evidence would take. Do not put it in front of an auditor as collected
                evidence — the backend does not count it toward coverage either.
              </p>
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">Control</div>
              <div className="text-sm font-mono text-slate-900">{controlIdOf(item)}</div>
            </div>
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">Source</div>
              <div className="text-xs font-mono text-slate-900 break-all">{item.source}</div>
            </div>
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">Collected</div>
              <div className="text-sm text-slate-900">{formatMs(collectedMs)}</div>
              <div className="text-[10px] text-slate-400">by {item.collected_by}</div>
            </div>
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">Valid until</div>
              <div className="text-sm text-slate-900">{formatMs(expiresMs)}</div>
              <div className="text-[10px] text-slate-400">{item.validity_period_days}-day validity</div>
            </div>
          </div>

          <div>
            <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">
              Evidence payload
            </div>
            {entries.length === 0 ? (
              <p className="text-xs text-slate-500">
                This item carries no payload. An evidence item with no data proves nothing; treat it as a
                collector that answered without reading anything.
              </p>
            ) : (
              <div className="rounded-lg border border-slate-200 divide-y divide-slate-100">
                {entries.map(([key, value]) => (
                  <div key={key} className="px-3 py-2 grid grid-cols-3 gap-3">
                    <span className="text-[11px] font-mono text-slate-500 break-all">{key}</span>
                    <span className="col-span-2 text-[11px] text-slate-800 font-mono whitespace-pre-wrap break-all">
                      {value === null || value === undefined
                        ? NOT_MEASURED
                        : typeof value === 'object'
                          ? JSON.stringify(value, null, 2)
                          : String(value)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function EvidenceView({
  framework,
  items,
  measuredCount,
  controlsRead,
  mappingCount,
  loading,
  prov,
}: {
  framework: ComplianceFramework;
  items: ComplianceEvidenceItem[];
  measuredCount: number;
  controlsRead: number;
  mappingCount: number;
  loading: boolean;
  prov: OpsReadProvenance;
}) {
  const [search, setSearch] = useState('');
  const [provFilter, setProvFilter] = useState<'all' | 'measured' | 'illustrative'>('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [selected, setSelected] = useState<ComplianceEvidenceItem | null>(null);

  const types = useMemo(() => [...new Set(items.map(i => i.evidence_type))].sort(), [items]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return items.filter(item => {
      if (provFilter === 'measured' && !isMeasured(item)) return false;
      if (provFilter === 'illustrative' && isMeasured(item)) return false;
      if (typeFilter !== 'all' && item.evidence_type !== typeFilter) return false;
      if (needle) {
        const haystack = `${item.evidence_id} ${item.evidence_type} ${item.source} ${controlIdOf(item)}`.toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
  }, [items, provFilter, typeFilter, search]);

  if (loading) return <Skeleton rows={6} />;

  if (items.length === 0) {
    return (
      <div className="space-y-3">
        <EmptyState
          icon="rectangle-stack"
          title="No evidence item was returned"
          body={
            prov.state === 'failed'
              ? `The evidence sweep for ${framework} did not complete, so this is unknown rather than empty. The read's own words are below.`
              : `The evidence endpoints answered for ${controlsRead} of ${mappingCount} ${framework} control${mappingCount === 1 ? '' : 's'} and returned no item at all. That is a measured zero, not a failed load.`
          }
          hint="a collector wired to a real source for at least one of this framework's evidence types. The Collectors tab lists which evidence types each requirement asks for."
        />
        <ReadNote
          label="Evidence sweep"
          endpoint={`GET …/frameworks/${framework}/evidence/{control}`}
          prov={prov}
          loading={false}
        />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {measuredCount === 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2 flex items-start gap-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
          <p className="text-[11px] text-amber-800 leading-relaxed">
            {items.length} item{items.length === 1 ? '' : 's'} came back and not one of them was measured. Every
            row below is a worked example showing the shape the evidence would take. None of it is evidence an
            auditor can rely on, and the backend counts none of it toward coverage.
          </p>
        </div>
      )}

      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[200px]">
            <Icon name="search" className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search id, control, type or source…"
              className="w-full text-sm border border-slate-200 rounded-lg pl-9 pr-3 py-1.5 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            />
          </div>
          <select
            value={provFilter}
            onChange={e => setProvFilter(e.target.value as 'all' | 'measured' | 'illustrative')}
            className="text-xs border border-slate-200 rounded-lg px-2 py-1.5"
            aria-label="Filter by provenance"
          >
            <option value="all">All provenance ({items.length})</option>
            <option value="measured">Measured only ({measuredCount})</option>
            <option value="illustrative">Illustrative only ({items.length - measuredCount})</option>
          </select>
          <select
            value={typeFilter}
            onChange={e => setTypeFilter(e.target.value)}
            className="text-xs border border-slate-200 rounded-lg px-2 py-1.5"
            aria-label="Filter by evidence type"
          >
            <option value="all">All evidence types</option>
            {types.map(t => (
              <option key={t} value={t}>
                {humanize(t)}
              </option>
            ))}
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
                <th scope="col" className="px-4 py-2 text-left font-medium">Control</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Evidence type</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Source</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Collected</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Valid until</th>
                <th scope="col" className="px-4 py-2 text-center font-medium">Provenance</th>
                <th scope="col" className="px-4 py-2 text-center font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map(item => {
                const collectedMs = utcMs(item.collected_at);
                const expiresMs = collectedMs === null ? null : collectedMs + item.validity_period_days * DAY_MS;
                const expired = expiresMs !== null && expiresMs < Date.now();
                return (
                  <tr
                    key={item.evidence_id}
                    onClick={() => setSelected(item)}
                    className="hover:bg-slate-50/40 cursor-pointer"
                  >
                    <td className="px-4 py-2 font-mono text-[11px] text-slate-500">{controlIdOf(item)}</td>
                    <td className="px-4 py-2 text-xs text-slate-800">{humanize(item.evidence_type)}</td>
                    <td className="px-4 py-2 text-[11px] font-mono text-slate-500 max-w-[220px] truncate" title={item.source}>
                      {item.source}
                    </td>
                    <td className="px-4 py-2 text-xs text-slate-500 whitespace-nowrap">{formatMs(collectedMs)}</td>
                    <td className="px-4 py-2 text-xs whitespace-nowrap">
                      {expiresMs === null ? (
                        <Unmeasured title="No collection timestamp, so no expiry can be computed." />
                      ) : (
                        <span className={expired ? 'text-rose-600 font-medium' : 'text-slate-500'}>
                          {formatDay(new Date(expiresMs).toISOString())}
                          {expired && ' (expired)'}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-center">
                      <ProvenanceCell item={item} />
                    </td>
                    <td className="px-4 py-2 text-center">
                      <span
                        className={`text-[9px] font-medium px-1.5 py-0.5 rounded border ${
                          ITEM_STATUS_CLS[item.status] ?? 'bg-slate-100 text-slate-600 border-slate-200'
                        }`}
                      >
                        {humanize(item.status)}
                      </span>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-sm text-slate-500">
                    No evidence item matches the current filters. {items.length} item
                    {items.length === 1 ? '' : 's'} were returned in total.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="px-4 py-2 border-t border-slate-100 text-[11px] text-slate-500">
          Showing {filtered.length} of {items.length} item{items.length === 1 ? '' : 's'} ·{' '}
          <span className={measuredCount > 0 ? 'text-emerald-700 font-medium' : 'text-slate-500'}>
            {measuredCount} measured
          </span>{' '}
          · {items.length - measuredCount} illustrative
        </div>
      </div>

      <ReadNote
        label="Evidence sweep"
        endpoint={`GET …/frameworks/${framework}/evidence/{control}`}
        prov={prov}
        loading={false}
      />

      {selected && <EvidenceDetail item={selected} onClose={() => setSelected(null)} />}
    </div>
  );
}

// ─────────────────────────── Gaps view ───────────────────────────

function GapsView({
  framework,
  frameworkName,
  gapControls,
  pendingControls,
  unevidencedRows,
  loading,
  prov,
}: {
  framework: ComplianceFramework;
  frameworkName: string;
  gapControls: EvidenceGap[];
  pendingControls: number | null;
  unevidencedRows: ControlRow[];
  loading: boolean;
  prov: OpsReadProvenance;
}) {
  if (loading) return <Skeleton rows={5} />;

  const derivedPending = unevidencedRows.length;
  const disagree = pendingControls !== null && pendingControls !== derivedPending;

  return (
    <div className="space-y-4">
      {/* Unmapped requirements — nothing in AVA can produce evidence for these. */}
      <SectionCard
        title="Unmapped requirements"
        subtitle="Framework requirements with no AVA control mapped to them at all."
        right={
          <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 whitespace-nowrap">
            {prov.state === 'failed' ? (
              <Unmeasured title="The control-mapping read did not complete, so the unmapped set is unknown, not zero." />
            ) : (
              `${gapControls.length} unmapped`
            )}
          </span>
        }
      >
        {gapControls.length === 0 ? (
          /* "Every requirement is mapped" is a reassurance, so it is only printed when the
             mapping read actually established it. A failed read gets the opposite copy. */
          prov.state === 'failed' ? (
            <div className="p-6 text-center">
              <Icon name="exclamation-triangle" className="w-9 h-9 text-rose-300 mx-auto mb-3" />
              <div className="text-sm font-semibold text-slate-700 mb-1">Unmapped requirements are unknown</div>
              <p className="text-xs text-slate-500 max-w-2xl mx-auto leading-relaxed">
                The control-mapping read did not complete, so this is not &ldquo;nothing is unmapped&rdquo; — nothing
                was established either way. The read&apos;s own words are at the bottom of this tab.
              </p>
            </div>
          ) : (
            <div className="p-6 text-center">
              <Icon name="link" className="w-9 h-9 text-slate-300 mx-auto mb-3" />
              <div className="text-sm font-semibold text-slate-700 mb-1">
                Every {frameworkName} requirement has an AVA control mapped
              </div>
              <p className="text-xs text-slate-500 max-w-2xl mx-auto leading-relaxed">
                A measured zero, read from the control-mapping table rather than assumed. Mapped is not
                evidenced: see &ldquo;Mapped but unevidenced&rdquo; below, which is the set that actually needs work.
              </p>
            </div>
          )
        ) : (
          <div className="divide-y divide-slate-100">
            {gapControls.map(gap => (
              <div key={gap.controlId} className="px-5 py-3 flex items-start gap-3">
                <Icon name="x-circle" className="w-5 h-5 text-rose-500 flex-shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center flex-wrap gap-2 mb-1">
                    <span className="font-mono text-xs text-slate-500">{gap.controlId}</span>
                    <span className="text-sm font-medium text-slate-900">{gap.controlName}</span>
                    <span className={`text-[9px] px-1.5 py-0.5 rounded ${PRIORITY_CHIP[gap.priority]}`}>
                      {gap.priority}
                    </span>
                  </div>
                  <div className="text-xs text-slate-600">
                    Required evidence:{' '}
                    {gap.requiredEvidence ? (
                      <span className="font-mono text-[11px]">{gap.requiredEvidence}</span>
                    ) : (
                      <span className="text-slate-400">the mapping names no evidence type</span>
                    )}
                  </div>
                  {gap.remediation && (
                    <div className="mt-2 p-2 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-600">
                      {gap.remediation}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </SectionCard>

      {/* Mapped but unevidenced — the server's count, with the derived list beside it. */}
      <SectionCard
        title="Mapped but unevidenced"
        subtitle="An AVA control is mapped, and no MEASURED evidence item came back for the requirement."
        right={
          <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 whitespace-nowrap">
            {pendingControls === null ? (
              <Unmeasured title="Coverage counts could not be read, so the server-side pending count is unknown, not 0." />
            ) : (
              `${pendingControls} pending (server)`
            )}
          </span>
        }
      >
        <div className="px-5 py-3 space-y-3">
          <p className="text-[11px] text-slate-500 leading-relaxed">
            The count on the right is the coverage endpoint&apos;s own <span className="font-mono">pending_controls</span>.
            The list below is derived from the same reads — requirements whose evidence came back
            illustrative-only, or not at all.
            {disagree && (
              <span className="text-amber-700">
                {' '}
                The two disagree ({pendingControls} server vs {derivedPending} derived); both numbers are shown
                rather than one being preferred.
              </span>
            )}
          </p>

          {unevidencedRows.length === 0 ? (
            <p className="text-xs text-slate-600">
              {prov.state === 'failed'
                ? 'The control-mapping read did not complete, so which requirements lack measured evidence is unknown — not none.'
                : `No mapped requirement is missing measured evidence in this read${
                    pendingControls === null ? ' (the server-side count could not be read to confirm it)' : ''
                  }.`}
            </p>
          ) : (
            <div className="divide-y divide-slate-100 -mx-5">
              {unevidencedRows.map(row => (
                <div key={row.mapping.control_id} className="px-5 py-2.5 flex items-start gap-3">
                  <Icon
                    name={row.state === 'illustrative' ? 'light-bulb' : 'clock'}
                    className={`w-4 h-4 flex-shrink-0 mt-0.5 ${
                      row.state === 'illustrative' ? 'text-amber-500' : 'text-slate-400'
                    }`}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center flex-wrap gap-2">
                      <span className="font-mono text-xs text-slate-500">{row.mapping.control_id}</span>
                      <span className="text-xs font-medium text-slate-900">{row.mapping.control_name}</span>
                      <ControlStateChip state={row.state} />
                      <span className={`text-[9px] px-1.5 py-0.5 rounded ${PRIORITY_CHIP[row.mapping.priority]}`}>
                        {row.mapping.priority}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {row.state === 'illustrative'
                        ? `${row.items.length} illustrative item${row.items.length === 1 ? '' : 's'} on file — worked examples, so this requirement is not evidenced.`
                        : `Needs ${(row.mapping.evidence_types ?? []).join(', ') || 'an evidence type the mapping does not name'}.`}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </SectionCard>

      <ReadNote
        label="Coverage and control mappings"
        endpoint={`GET …/frameworks/${framework}/coverage + /controls`}
        prov={prov}
        loading={false}
      />
    </div>
  );
}

// ─────────────────────────── Collectors view ───────────────────────────

function CollectorsView({
  framework,
  rows,
  loading,
  prov,
}: {
  framework: ComplianceFramework;
  rows: CollectorRow[];
  loading: boolean;
  prov: OpsReadProvenance;
}) {
  if (loading) return <Skeleton rows={5} />;

  if (rows.length === 0) {
    return (
      <div className="space-y-3">
        <EmptyState
          icon="cog"
          title={prov.state === 'failed' ? 'Collector inventory is unknown' : 'No collectors to report'}
          body={
            prov.state === 'failed'
              ? `The control-mapping and evidence reads for ${framework} did not complete, so which collectors would run is unknown — not none.`
              : `No control mapping for ${framework} names an evidence type, so there is no collector inventory to show.`
          }
          hint={
            prov.state === 'failed'
              ? undefined
              : 'a framework mapping that lists evidence_types for at least one requirement.'
          }
        />
        <ReadNote
          label="Evidence sweep"
          endpoint={`GET …/frameworks/${framework}/evidence/{control}`}
          prov={prov}
          loading={false}
        />
      </div>
    );
  }

  const measuring = rows.filter(r => r.measured > 0).length;

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 flex items-start gap-2">
        <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
        <p className="text-[11px] text-slate-600 leading-relaxed">
          Observed collectors, not a configuration screen. Each row is an evidence type this framework&apos;s
          requirements ask for, and what the sweep actually got back for it:{' '}
          <span className="font-semibold text-slate-800">{measuring} of {rows.length}</span> returned at least one
          measured item. There is no schedule, no frequency and no next-run time to show — collection is
          triggered by reading a control&apos;s evidence endpoint, not by a cron.
        </p>
      </div>

      <SectionCard
        title="Evidence collectors"
        subtitle="Which collector read a real source, and which returned a worked example."
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
                <th scope="col" className="px-4 py-2 text-left font-medium">Evidence type</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Source read</th>
                <th scope="col" className="px-4 py-2 text-center font-medium">Measured / returned</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Last collected</th>
                <th scope="col" className="px-4 py-2 text-left font-medium">Required by</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map(row => (
                <tr key={row.evidenceType} className="hover:bg-slate-50/40 align-top">
                  <td className="px-4 py-2">
                    <div className="text-xs font-medium text-slate-900">{humanize(row.evidenceType)}</div>
                    <div className="text-[10px] font-mono text-slate-400">{row.evidenceType}</div>
                  </td>
                  <td className="px-4 py-2">
                    {row.sources.length === 0 ? (
                      <span className="text-[11px] text-slate-400">no item returned</span>
                    ) : (
                      <div className="space-y-0.5 max-w-[260px]">
                        {row.sources.map(s => (
                          <div key={s} className="text-[11px] font-mono text-slate-600 break-all">
                            {s}
                          </div>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-2 text-center text-xs">
                    {row.total === 0 ? (
                      <Unmeasured title="This evidence type is required by a control and the sweep returned nothing for it." />
                    ) : (
                      <span>
                        <span className={row.measured > 0 ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                          {row.measured}
                        </span>
                        <span className="text-slate-400"> / {row.total}</span>
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2 text-xs text-slate-500 whitespace-nowrap">
                    {row.lastCollectedMs === null ? (
                      <Unmeasured title="Nothing has been collected for this evidence type." />
                    ) : (
                      formatMs(row.lastCollectedMs)
                    )}
                  </td>
                  <td className="px-4 py-2">
                    <div className="flex flex-wrap gap-1 max-w-[220px]">
                      {row.requiredBy.map(c => (
                        <span key={c} className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-mono">
                          {c}
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>

      <ReadNote
        label="Evidence sweep"
        endpoint={`GET …/frameworks/${framework}/evidence/{control}`}
        prov={prov}
        loading={false}
      />
    </div>
  );
}

// ─────────────────────────── Export view ───────────────────────────

interface ExportRun {
  status: 'running' | 'done' | 'error';
  data: EvidenceExport | null;
  error: string | null;
}

/**
 * The standing of an export package, from the package's own fields.
 *
 * `persisted` is read as a THREE-state value. `=== true` is the only arm that licenses
 * presenting this package as a retrieval of a stored record; `undefined` means the response
 * could not say, and `client.ts` states the rule for that case in as many words — an absent
 * `persisted` is NOT `true`. The export's own field is preferred over the nested report's
 * because the export is the object described as "auditor-ready"; the report's is read only
 * when the export omitted it, and a disagreement between them is surfaced rather than
 * resolved, because a package whose two halves disagree about its own durability is a worse
 * finding than either value.
 */
export type ExportStanding = {
  /** `true` = from durable storage. `false` = process memory. `null` = not stated. */
  persisted: boolean | null;
  /** The server's own disclosure, verbatim, or `null` when none was published. */
  note: string | null;
  /** True when the export and its nested report disagree about `persisted`. */
  inconsistent: boolean;
  /** Whether this package may be presented as a durable, auditable record. */
  auditable: boolean;
};

export function exportStanding(exp: EvidenceExport): ExportStanding {
  const outer = typeof exp.persisted === 'boolean' ? exp.persisted : null;
  const inner = typeof exp.report?.persisted === 'boolean' ? exp.report.persisted : null;
  const inconsistent = outer !== null && inner !== null && outer !== inner;
  const persisted = outer !== null ? outer : inner;
  return {
    persisted,
    note: exp.note ?? exp.report?.note ?? null,
    inconsistent,
    auditable: persisted === true && !inconsistent,
  };
}

/**
 * THE DOWNLOADED FILE LEAVES THE BUILDING, so the disclosure has to travel inside it.
 *
 * This serialised `exp` and nothing else, which made the file's honesty entirely dependent
 * on the backend having populated two OPTIONAL fields. `persisted` and `note` are optional
 * on the wire by contract (a backend predating them omits them), so an older producer
 * yields a JSON document carrying an `attestation_statement`, a coverage percentage and a
 * control-by-control table, and NOTHING anywhere in it saying the evidence came out of a
 * process-memory dict with no hash chain and no chain of custody. That document is what an
 * auditor keeps.
 *
 * `_ava_export_standing` is therefore written from `exportStanding`, which has an explicit
 * not-stated arm — so the absent case produces "this package does not state whether …"
 * rather than silence that reads as assurance. The key is prefixed and the original payload
 * is spread UNMODIFIED beneath it: nothing the server said is edited, overwritten or
 * dropped, only added to.
 */
export function exportDownloadPayload(exp: EvidenceExport): Record<string, unknown> {
  const standing = exportStanding(exp);
  return {
    _ava_export_standing: {
      persisted: standing.persisted,
      durable_and_auditable: standing.auditable,
      server_note: standing.note,
      disclosure:
        standing.persisted === false
          ? 'This package was generated from a process-memory evidence store. It is not a retrieval of a stored record, it is not reproducible across workers or restarts, and it carries no hash chain, digest or chain of custody - nothing in it is tamper-evident.'
          : standing.persisted === null
            ? 'This package does not state whether its evidence came from durable storage, so it must not be relied on as a durable or tamper-evident record. Absence of the field is not a statement that it is durable.'
            : 'This package reports that its evidence came from durable storage. Verify the chain-of-custody fields before relying on it as tamper-evident.',
      ...(standing.inconsistent
        ? {
          warning:
              'The export and its nested report disagree about `persisted`. Treat the package as non-durable until that is resolved.',
        }
        : {}),
    },
    ...exp,
  };
}

/**
 * A SEPARATE, EXPORTED, PURE BUILDER ON PURPOSE. `downloadExport` reaches `Blob`,
 * `document` and `URL.createObjectURL`, none of which exist in this repo's vitest
 * environment (`vitest.config.ts` sets no `environment`, so it is node). A gate on the
 * downloaded bytes would therefore have had to be a source-text assertion — and a source
 * assertion over this file is satisfied by the docblock above, which quotes
 * `_ava_export_standing` by name. Splitting the payload out makes the disclosure assertable
 * BY VALUE, which is the only form that survives mutation here.
 */
function downloadExport(exp: EvidenceExport) {
  const blob = new Blob([JSON.stringify(exportDownloadPayload(exp), null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${exp.framework}-evidence-${exp.export_id}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function ExportResult({ exp }: { exp: EvidenceExport }) {
  const items = exp.report.evidence_items ?? [];
  const measured = items.filter(isMeasured).length;
  const summary = Object.entries(exp.evidence_summary ?? {});
  const standing = exportStanding(exp);

  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-3">
      {/* ── THE PACKAGE'S OWN STANDING, FIRST, AND THE BACKEND HAD BEEN PUBLISHING IT ─────
          This block rendered a coverage percentage, four count tiles, a per-control table
          and the `attestation_statement` VERBATIM, and said nothing at all about durability
          or tamper-evidence. `persisted` and `note` ship on this exact response
          (`backend/src/models/govern_compliance_evidence.py:319-334`) and were read by
          NOTHING here — the note's own words are "despite the 'Evidence Chain' name there is
          no hash chain, digest or chain of custody: nothing here is tamper-evident. Do not
          treat this as a durable or auditable record."

          The nearby blurb above the Generate buttons does disclose that there is no stored
          package REGISTRY, which is a different claim and reads as the only caveat that
          applies: it explains why no list of past packages is shown, not that the package in
          front of you is non-durable and not tamper-evident. An attestation statement
          rendered with no such qualifier is the most consequential overstatement in this
          area, because the thing an auditor relies on is the sentence AVA attests in.

          It sits ABOVE the numbers, in the server's own words, and is not collapsible: a
          caveat behind a toggle is not carried by a screenshot. Rose only on a stated
          non-durability; the not-stated arm is amber, because "nobody said" is weaker
          evidence than "it is not" and must not be dressed as the same finding. */}
      {!standing.auditable && (
        <div
          className={`rounded-lg border px-3 py-2 flex items-start gap-2 ${
            standing.persisted === false
              ? 'border-rose-200 bg-rose-50'
              : 'border-amber-200 bg-amber-50'
          }`}
        >
          <Icon
            name="exclamation-triangle"
            className={`w-4 h-4 flex-shrink-0 mt-0.5 ${
              standing.persisted === false ? 'text-rose-500' : 'text-amber-500'
            }`}
          />
          <div
            className={`text-[11px] leading-relaxed ${
              standing.persisted === false ? 'text-rose-800' : 'text-amber-900'
            }`}
          >
            <span className="font-semibold">
              {standing.inconsistent
                ? 'This package disagrees with itself about whether its evidence is durable.'
                : standing.persisted === false
                  ? 'Not a durable or tamper-evident record.'
                  : 'This package does not state whether its evidence is durable.'}
            </span>{' '}
            {standing.note ??
              'The response published no durability note, so nothing here establishes that this package came from stored evidence, and an absent field is not a statement that it did.'}{' '}
            <span className="font-medium">
              The attestation statement below is reproduced verbatim from the server; read it
              against this.
            </span>
          </div>
        </div>
      )}

      <div className="flex items-center flex-wrap gap-2">
        <span className="text-[10px] font-mono text-slate-500">{exp.export_id}</span>
        <span className="text-[10px] text-slate-400">
          generated {formatStamp(exp.generated_at)} by {exp.generated_by} for {exp.organization}
        </span>
        <button
          onClick={() => downloadExport(exp)}
          className="ml-auto text-xs px-2 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-700 flex items-center gap-1"
        >
          <Icon name="arrow-down-tray" className="w-3 h-3" />
          Download JSON
        </button>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">Coverage</div>
          <div className="text-lg font-semibold text-slate-900">{exp.report.coverage_percentage}%</div>
          <div className="text-[10px] text-slate-400">
            {exp.report.covered_controls} of {exp.report.total_controls} controls
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">Measured items</div>
          <div className={`text-lg font-semibold ${measured > 0 ? 'text-slate-900' : 'text-amber-700'}`}>
            {measured}
          </div>
          <div className="text-[10px] text-slate-400">of {items.length} in the package</div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">Pending / unmapped</div>
          <div className="text-lg font-semibold text-slate-900">
            {exp.report.pending_controls} / {exp.report.gap_controls}
          </div>
          <div className="text-[10px] text-slate-400">mapped-unevidenced / no control</div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">Reporting period</div>
          <div className="text-xs text-slate-800 mt-1">
            {formatDay(exp.reporting_period_start)} → {formatDay(exp.reporting_period_end)}
          </div>
          <div className="text-[10px] text-slate-400">{exp.report.validity_days}-day validity</div>
        </div>
      </div>

      {items.length > measured && (
        <p className="text-[11px] text-amber-800 leading-relaxed">
          {items.length - measured} of the {items.length} items in this package are illustrative worked
          examples. The attestation statement below counts every item, measured or not — read it against the
          measured figure above before sending the package to an auditor.
        </p>
      )}

      {summary.length > 0 && (
        <div>
          <div className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">Items by evidence type</div>
          <div className="flex flex-wrap gap-1">
            {summary.map(([type, count]) => (
              <span key={type} className="text-[10px] px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600 font-mono">
                {type}: {count}
              </span>
            ))}
          </div>
        </div>
      )}

      {(exp.report.control_coverages ?? []).length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-[10px] text-slate-500 uppercase tracking-wide">
                <th scope="col" className="px-2 py-1 text-left font-medium">Control</th>
                <th scope="col" className="px-2 py-1 text-center font-medium">Status</th>
                <th scope="col" className="px-2 py-1 text-center font-medium">Items</th>
                <th scope="col" className="px-2 py-1 text-left font-medium">Last evidence</th>
                <th scope="col" className="px-2 py-1 text-left font-medium">Gap reason</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {exp.report.control_coverages.map(cc => (
                <tr key={cc.control_id}>
                  <td className="px-2 py-1 font-mono text-[11px] text-slate-600">{cc.control_id}</td>
                  <td className="px-2 py-1 text-center">
                    <span
                      className={`text-[9px] font-medium px-1.5 py-0.5 rounded border ${
                        ITEM_STATUS_CLS[cc.evidence_status] ?? 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      {humanize(cc.evidence_status)}
                    </span>
                  </td>
                  <td className="px-2 py-1 text-center text-slate-600">{cc.evidence_count}</td>
                  <td className="px-2 py-1 text-slate-500 whitespace-nowrap">
                    {cc.last_evidence_at ? formatStamp(cc.last_evidence_at) : <Unmeasured title="No evidence recorded for this control." />}
                  </td>
                  <td className="px-2 py-1 text-slate-500">{cc.gap_reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div>
        <div className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">
          Attestation statement (verbatim)
        </div>
        <blockquote className="text-[11px] text-slate-700 border-l-2 border-slate-300 pl-3 leading-relaxed">
          {exp.attestation_statement}
        </blockquote>
      </div>
    </div>
  );
}

function ExportView({
  frameworks,
  frameworksLoading,
  prov,
  runs,
  onExport,
}: {
  frameworks: ComplianceFrameworkInfo[];
  frameworksLoading: boolean;
  prov: OpsReadProvenance;
  runs: Partial<Record<ComplianceFramework, ExportRun>>;
  onExport: (fw: ComplianceFramework) => void;
}) {
  if (frameworksLoading) return <Skeleton rows={4} />;

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 flex items-start gap-2">
        <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
        <p className="text-[11px] text-slate-600 leading-relaxed">
          There is no stored package registry, so there are no packages to list, no item counts to show and no
          author names to print. A package is <span className="font-semibold">generated on demand</span> by
          <span className="font-mono"> GET /compliance-evidence/frameworks/&#123;framework&#125;/export</span>, which
          collects evidence for every control first and is therefore slow. The endpoint requires the OPERATOR
          role — a VIEWER will get a 403, which is shown verbatim if it happens. The response is a JSON
          envelope in every case; the <span className="font-mono">format</span> parameter only labels it, so no
          CSV button is offered here.
        </p>
      </div>

      {frameworks.length === 0 ? (
        <div className="space-y-3">
          <EmptyState
            icon="document-arrow-down"
            title="No framework can be exported"
            body="The framework catalogue could not be read, so there is nothing to generate a package for."
            hint="a reachable GET /compliance-evidence/frameworks."
          />
          <ReadNote
            label="Framework catalogue"
            endpoint="GET /compliance-evidence/frameworks"
            prov={prov}
            loading={false}
          />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {frameworks.map(f => {
              const run = runs[f.id];
              return (
                <div key={f.id} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-sm font-semibold text-slate-900">{f.name}</div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        {f.control_count} controls · <span className="font-mono">{f.id}</span>
                      </div>
                    </div>
                    <button
                      onClick={() => onExport(f.id)}
                      disabled={run?.status === 'running'}
                      className="text-xs px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1 whitespace-nowrap"
                    >
                      {run?.status === 'running' ? (
                        <>
                          <Icon name="spinner" className="w-3 h-3 animate-spin" />
                          Collecting…
                        </>
                      ) : (
                        <>
                          <Icon name="document-arrow-down" className="w-3 h-3" />
                          {run?.status === 'done' ? 'Regenerate' : 'Generate export'}
                        </>
                      )}
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-2 leading-snug">{f.description}</p>

                  {!run && (
                    <p className="text-[11px] text-slate-400 mt-2">
                      Not generated. Nothing is exported until you ask for it.
                    </p>
                  )}
                  {run?.status === 'error' && (
                    <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2">
                      <div className="text-[11px] font-semibold text-rose-700 mb-0.5">Export failed</div>
                      <p className="text-[11px] text-rose-700 break-words">{run.error}</p>
                      <p className="text-[10px] text-rose-600 mt-1">
                        A 403 here means the signed-in role is below OPERATOR, not that the framework has no
                        evidence.
                      </p>
                    </div>
                  )}
                  {run?.status === 'done' && run.data && <ExportResult exp={run.data} />}
                </div>
              );
            })}
          </div>
          <ReadNote
            label="Package registry"
            endpoint="GET /compliance-evidence/frameworks (no list-packages endpoint exists)"
            prov={prov}
            loading={false}
          />
        </>
      )}
    </div>
  );
}

// ─────────────────────────── Main component ───────────────────────────

type ViewMode = 'coverage' | 'controls' | 'evidence' | 'gaps' | 'collectors' | 'export';

const TABS: { id: ViewMode; label: string; icon: IconName }[] = [
  { id: 'coverage', label: 'Coverage', icon: 'chart-pie' },
  { id: 'controls', label: 'Controls', icon: 'clipboard-document-list' },
  { id: 'evidence', label: 'Evidence', icon: 'rectangle-stack' },
  { id: 'gaps', label: 'Gaps', icon: 'exclamation-triangle' },
  { id: 'collectors', label: 'Collectors', icon: 'cog' },
  { id: 'export', label: 'Export', icon: 'document-arrow-down' },
];

export default function AuditEvidence() {
  const [viewMode, setViewMode] = useState<ViewMode>('coverage');
  const [framework, setFramework] = useState<ComplianceFramework>(DEFAULT_FRAMEWORK);
  const [exportRuns, setExportRuns] = useState<Partial<Record<ComplianceFramework, ExportRun>>>({});

  // Three live reads. `useAuditEvidence` takes a category it does not send, so it is passed
  // undefined rather than a value that would imply filtering.
  const evidence = useAuditEvidence(undefined, framework);
  const gaps = useEvidenceGaps(framework);
  const packages = useAuditPackages();

  const gapsRefresh = gaps.refresh;
  const evidenceLoading = evidence.loading;
  const sweepSyncedRef = useRef(false);
  const [coverageSynced, setCoverageSynced] = useState(false);

  /**
   * Re-read coverage once the evidence sweep settles.
   *
   * The backend COLLECTS a control's evidence on first read, and both hooks fire on mount, so
   * the coverage response can predate the collection it is supposed to summarise — reporting
   * 0 of 7 covered for a framework that reads 1 of 7 a moment later. That pre-collection
   * number is not wrong, but it is early, and 0.0% in rose is the wrong first impression to
   * leave. So coverage is held behind a skeleton until the post-sweep read is requested, and
   * one re-read is issued per sweep. `gapsRefresh` does not touch `evidence.loading`, so this
   * cannot loop.
   */
  useEffect(() => {
    if (evidenceLoading) {
      sweepSyncedRef.current = false;
      setCoverageSynced(false);
      return;
    }
    if (sweepSyncedRef.current) return;
    sweepSyncedRef.current = true;
    gapsRefresh();
    setCoverageSynced(true);
  }, [evidenceLoading, gapsRefresh]);

  const controlRows = useMemo<ControlRow[]>(() => {
    const byControl = new Map<string, ComplianceEvidenceItem[]>();
    for (const item of evidence.items) {
      const cid = controlIdOf(item);
      const bucket = byControl.get(cid);
      if (bucket) bucket.push(item);
      else byControl.set(cid, [item]);
    }
    return evidence.mappings.map((mapping): ControlRow => {
      const items = byControl.get(mapping.control_id) ?? [];
      const measured = items.filter(isMeasured).length;
      // The backend's own ladder, not a second convention: measured evidence covers a
      // control, illustrative-only does not, and "nothing mapped" is a different finding
      // from "mapped but unevidenced".
      const state: ControlState =
        measured > 0
          ? 'measured'
          : items.length > 0
            ? 'illustrative'
            : (mapping.ava_controls ?? []).length > 0
              ? 'pending'
              : 'unmapped';
      return {
        mapping,
        items,
        measured,
        illustrative: items.length - measured,
        lastCollectedMs: maxMs(items.map(i => utcMs(i.collected_at))),
        state,
      };
    });
  }, [evidence.items, evidence.mappings]);

  /** Mapped requirements with no measured evidence — the actionable set behind `pending_controls`. */
  const unevidencedRows = useMemo(
    () => controlRows.filter(r => r.state === 'pending' || r.state === 'illustrative'),
    [controlRows],
  );

  const collectorRows = useMemo<CollectorRow[]>(() => {
    const required = new Map<string, string[]>();
    for (const mapping of evidence.mappings) {
      for (const type of mapping.evidence_types ?? []) {
        const list = required.get(type);
        if (list) list.push(mapping.control_id);
        else required.set(type, [mapping.control_id]);
      }
    }
    // Types that only appear on returned items (a collector answering for a type the mapping
    // does not list) still get a row rather than being dropped.
    for (const item of evidence.items) {
      if (!required.has(item.evidence_type)) required.set(item.evidence_type, []);
    }

    return [...required.entries()]
      .map(([evidenceType, requiredBy]) => {
        const items = evidence.items.filter(i => i.evidence_type === evidenceType);
        return {
          evidenceType,
          sources: [...new Set(items.map(i => i.source))],
          total: items.length,
          measured: items.filter(isMeasured).length,
          lastCollectedMs: maxMs(items.map(i => utcMs(i.collected_at))),
          requiredBy,
        };
      })
      .sort((a, b) => b.measured - a.measured || a.evidenceType.localeCompare(b.evidenceType));
  }, [evidence.items, evidence.mappings]);

  const frameworkName =
    gaps.coverage?.framework_name ?? packages.frameworks.find(f => f.id === framework)?.name ?? framework;

  const handleExport = useCallback(
    (fw: ComplianceFramework) => {
      setExportRuns(prev => ({ ...prev, [fw]: { status: 'running', data: null, error: null } }));
      packages
        .exportPackage(fw)
        .then(data => setExportRuns(prev => ({ ...prev, [fw]: { status: 'done', data, error: null } })))
        .catch(err =>
          setExportRuns(prev => ({ ...prev, [fw]: { status: 'error', data: null, error: errMessage(err) } })),
        );
    },
    [packages],
  );

  const handleRefresh = useCallback(() => {
    evidence.refresh();
    gaps.refresh();
    packages.refresh();
  }, [evidence, gaps, packages]);

  /**
   * The page badge COUNTS its reads. It never ORs them: three answering reads and one measured
   * item must not add up to a page that claims to be Live, and one failed read must not hide
   * behind three that worked.
   */
  const sources = [
    {
      id: 'coverage',
      reachable: gaps.state !== 'failed',
      measured: gaps.coverage !== null && gaps.coverage.total_controls > 0,
    },
    { id: 'mappings', reachable: evidence.state !== 'failed', measured: evidence.mappings.length > 0 },
    {
      id: 'evidence',
      reachable: evidence.state !== 'failed',
      measured: evidence.measuredItems.length > 0,
    },
    { id: 'frameworks', reachable: packages.state !== 'failed', measured: packages.frameworks.length > 0 },
  ];
  const sourceCount = sources.length;
  const reachableCount = sources.filter(s => s.reachable).length;
  const measuredCount = sources.filter(s => s.measured).length;
  const anyLoading = evidence.loading || gaps.loading || packages.loading;
  const badgeTitle =
    `${reachableCount} of ${sourceCount} compliance-evidence reads answered; ` +
    `${measuredCount} of ${sourceCount} carry a measured value ` +
    '(framework coverage, control mappings, measured evidence items, framework catalogue). ' +
    'Coverage counts only evidence whose provenance is "measured"; illustrative worked examples ' +
    'are labelled as such everywhere on this page and count toward nothing.';

  const tabCount: Record<ViewMode, number | null> = {
    coverage: null,
    controls: evidence.loading ? null : evidence.mappings.length,
    evidence: evidence.loading ? null : evidence.items.length,
    gaps: gaps.loading ? null : gaps.gapControls.length,
    collectors: evidence.loading ? null : collectorRows.length,
    export: packages.loading ? null : packages.frameworks.length,
  };

  return (
    <div className="space-y-6">
      {/* Header: framework selector, refresh, and a badge that counts its sources */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Compliance Evidence Chain</h2>
          <p className="text-[12px] text-slate-500 mt-0.5">
            Coverage derived from actual AVA control state for {frameworkName}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <FrameworkPicker
            framework={framework}
            frameworks={packages.frameworks}
            loading={packages.loading}
            onSelect={setFramework}
          />
          <button
            onClick={handleRefresh}
            disabled={anyLoading}
            className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50 flex items-center gap-1"
          >
            <Icon name="arrow-path" className={`w-3 h-3 ${anyLoading ? 'animate-spin' : ''}`} />
            Re-read
          </button>
          {anyLoading ? (
            <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
              <Icon name="spinner" className="w-3 h-3 animate-spin" />
              Reading sources
            </span>
          ) : measuredCount === sourceCount ? (
            /* `live` is passed explicitly, not left to the default: if this branch condition
               is ever loosened, the badge's own honesty gate degrades it to a Demo badge
               rather than painting a green Live pill over unmeasured reads. */
            <LiveDataBadge
              source="Compliance Evidence Chain"
              detail={badgeTitle}
              live={measuredCount === sourceCount}
            />
          ) : measuredCount > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-amber-100 text-amber-800 cursor-help"
              title={badgeTitle}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
              Mixed ({measuredCount} of {sourceCount} measured)
            </span>
          ) : reachableCount > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200 cursor-help"
              title={badgeTitle}
            >
              <Icon name="minus-circle" className="w-3 h-3" />
              Connected · 0 of {sourceCount} measured
            </span>
          ) : (
            <span
              className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-rose-50 text-rose-700 border border-rose-200 cursor-help"
              title={badgeTitle}
            >
              <Icon name="exclamation-triangle" className="w-3 h-3" />
              Unavailable · 0 of {sourceCount} answered
            </span>
          )}
        </div>
      </div>

      {/* A read that threw says so at the top, once, with the reason. */}
      {(evidence.error || gaps.error || packages.error) && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 space-y-1">
          {[
            { label: 'Evidence sweep', error: evidence.error },
            { label: 'Coverage and mappings', error: gaps.error },
            { label: 'Framework catalogue', error: packages.error },
          ]
            .filter(e => e.error)
            .map(e => (
              <p key={e.label} className="text-[11px] text-rose-700 leading-relaxed">
                <span className="font-semibold">{e.label}:</span> {e.error}
              </p>
            ))}
        </div>
      )}

      {/* Tabs */}
      <div className="flex items-center flex-wrap gap-2 border-b border-slate-200 pb-3">
        {TABS.map(tab => {
          const count = tabCount[tab.id];
          const active = viewMode === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setViewMode(tab.id)}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all flex items-center gap-1.5 ${
                active ? 'bg-indigo-600 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              <Icon name={tab.icon} className="w-4 h-4" />
              {tab.label}
              {count !== null && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                    active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'
                  }`}
                >
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {viewMode === 'coverage' && (
        <CoverageView
          framework={framework}
          frameworkName={frameworkName}
          coverage={gaps.coverage}
          /* Held until the sweep settles AND the post-sweep coverage re-read is in flight, so
             the headline is the number that reflects the collection, not the one that raced it. */
          coverageLoading={gaps.loading || evidence.loading || !coverageSynced}
          coverageProv={gaps}
          evidenceProv={evidence}
          evidenceLoading={evidence.loading}
          mappingCount={evidence.mappings.length}
          itemCount={evidence.items.length}
          measuredCount={evidence.measuredItems.length}
          illustrativeCount={evidence.illustrativeCount}
          controlsRead={evidence.controlsRead}
          frameworks={packages.frameworks}
          frameworksLoading={packages.loading}
          onSelectFramework={setFramework}
        />
      )}

      {viewMode === 'controls' && (
        <ControlsView framework={framework} rows={controlRows} loading={evidence.loading} prov={evidence} />
      )}

      {viewMode === 'evidence' && (
        <EvidenceView
          framework={framework}
          items={evidence.items}
          measuredCount={evidence.measuredItems.length}
          controlsRead={evidence.controlsRead}
          mappingCount={evidence.mappings.length}
          loading={evidence.loading}
          prov={evidence}
        />
      )}

      {viewMode === 'gaps' && (
        <GapsView
          framework={framework}
          frameworkName={frameworkName}
          gapControls={gaps.gapControls}
          pendingControls={gaps.pendingControls}
          unevidencedRows={unevidencedRows}
          loading={gaps.loading || evidence.loading}
          prov={gaps}
        />
      )}

      {viewMode === 'collectors' && (
        <CollectorsView framework={framework} rows={collectorRows} loading={evidence.loading} prov={evidence} />
      )}

      {viewMode === 'export' && (
        <div className="space-y-3">
          <div className="flex justify-end">
            <PendingDataBadge api="No evidence-package registry — packages are generated on demand per framework" />
          </div>
          <ExportView
            frameworks={packages.frameworks}
            frameworksLoading={packages.loading}
            prov={packages}
            runs={exportRuns}
            onExport={handleExport}
          />
        </div>
      )}
    </div>
  );
}

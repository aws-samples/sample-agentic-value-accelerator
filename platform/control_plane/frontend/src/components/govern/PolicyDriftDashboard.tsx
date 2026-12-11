/**
 * PolicyDriftDashboard - Dedicated Policy-Reality Drift Detection Dashboard
 *
 * Provides a focused view of policy drift analysis including:
 * - Summary KPIs (total findings, compliance gap, worst offender, last analysis)
 * - Drift by type visualization (pie/donut chart)
 * - Main findings table with filtering, sorting, and expandable rows
 * - Worst offenders panel with mini bar chart
 * - 7-day trend chart
 * - Policy comparison panel showing expected vs actual
 *
 * Data source: AWS CloudTrail via governPolicyDriftApi
 *
 * ── RESOLVING IS OPERATOR, AND IT IS THE ONLY ACT HERE ───────────────────────────────────
 * `POST /govern/policy-drift/findings/{id}/resolve` is `Depends(require_role(Role.OPERATOR))`,
 * read out of `backend/src/api/routes/govern_policy_drift.py` rather than inferred. Every
 * other call this page makes is a `GET` at VIEWER, so OPERATOR is the only level gated —
 * deliberately NOT ADMIN, which would refuse an operator the one act they are entitled to.
 *
 * Four controls lead to that single write and all four carry the blocker: the row tick, the
 * bulk "Resolve N selected", the expanded row's button, and the confirm in the drawer. The
 * first and third only OPEN the confirmation drawer, so gating them is not strictly needed
 * to stop the write — it is needed so a viewer is not walked through a form whose last
 * button is dead.
 *
 * This content is also mounted inside `DevToolsGovernance`, which gates its own copy of the
 * same act. Two `useCallerRole()` reads of one cheap endpoint is the accepted cost of each
 * surface owning its own affordance; a shared context would make the blocker an ambient
 * fact rather than a local one.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import GovernPageLayout from './GovernPageLayout';
import { MockDataBadge, LiveDataBadge, PendingDataBadge } from './DataSourceIndicator';
import StatCard from './StatCard';
import { NOT_MEASURED, NotMeasuredChip } from './KpiProvenance';
import { Icon } from './icons';
import Drawer from './Drawer';
import { useDataSources } from './DataSourceContext';
import { DataSourceInfo, getPageDataSources } from './DataSourceInfo';
import { roleGate } from './rbacGate';
import { useCallerRole } from './useCallerRole';
import {
  governPolicyDriftApi,
  type DriftAnalysisResponse,
  type DriftType,
  type DriftSeverity,
  type PolicyDriftFinding,
  type WorstOffendersResponse,
} from '../../api/client';
import {
  settleDriftRead,
  deriveDriftAnalysis,
  deriveDriftOffenders,
  driftFindingRows,
  driftTotalFindings,
  driftComplianceGap,
  driftSeverityBreakdown,
  driftTypeSlices,
  driftOffenderRows,
  driftWorstOffender,
  driftFindingsTileVariant,
  driftGapTileVariant,
  failedDriftReads,
  measuredScanBasis,
  type DriftRead,
  type DriftAnalysisState,
  type DriftOffendersState,
} from './policyDriftDerive';
import {
  PieChart,
  Pie,
  Cell,
  ResponsiveContainer,
  XAxis,
  YAxis,
  Tooltip,
  LineChart,
  Line,
  CartesianGrid,
  Legend,
} from 'recharts';

// ─────────────────────────── Constants & Types ───────────────────────────

const DRIFT_TYPE_LABELS: Record<DriftType, string> = {
  tier_violation: 'Tier Violation',
  path_violation: 'Path Violation',
  unknown_harness: 'Unknown Harness',
};

const DRIFT_TYPE_COLORS: Record<DriftType, string> = {
  tier_violation: '#ef4444',    // red-500
  path_violation: '#f97316',    // orange-500
  unknown_harness: '#6b7280',   // gray-500
};

const SEVERITY_STYLES: Record<DriftSeverity, { bg: string; text: string; border: string }> = {
  critical: { bg: 'bg-rose-100', text: 'text-rose-700', border: 'border-rose-200' },
  high: { bg: 'bg-orange-100', text: 'text-orange-700', border: 'border-orange-200' },
  medium: { bg: 'bg-amber-100', text: 'text-amber-700', border: 'border-amber-200' },
  low: { bg: 'bg-slate-100', text: 'text-slate-600', border: 'border-slate-200' },
};

const SEVERITY_ORDER: DriftSeverity[] = ['critical', 'high', 'medium', 'low'];

// Mock trend data for the 7-day chart
const MOCK_TREND_DATA = [
  { date: 'Day 1', findings: 3, resolved: 2 },
  { date: 'Day 2', findings: 5, resolved: 3 },
  { date: 'Day 3', findings: 2, resolved: 4 },
  { date: 'Day 4', findings: 4, resolved: 2 },
  { date: 'Day 5', findings: 1, resolved: 3 },
  { date: 'Day 6', findings: 3, resolved: 1 },
  { date: 'Day 7', findings: 2, resolved: 2 },
];

// ─────────────────────────── Helper Functions ───────────────────────────

function formatTimestamp(ts: string): string {
  return new Date(ts).toLocaleString();
}

function timeAgo(ts: string): string {
  const now = Date.now();
  const then = new Date(ts).getTime();
  const diff = now - then;

  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// ─────────────────────────── Sub-Components ───────────────────────────

interface SeverityBadgeProps {
  severity: DriftSeverity;
}

function SeverityBadge({ severity }: SeverityBadgeProps) {
  const style = SEVERITY_STYLES[severity];
  return (
    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded uppercase ${style.bg} ${style.text}`}>
      {severity}
    </span>
  );
}

interface DriftTypeBadgeProps {
  type: DriftType;
}

function DriftTypeBadge({ type }: DriftTypeBadgeProps) {
  return (
    <span
      className="text-[10px] font-medium px-2 py-0.5 rounded"
      style={{
        backgroundColor: `${DRIFT_TYPE_COLORS[type]}20`,
        color: DRIFT_TYPE_COLORS[type],
      }}
    >
      {DRIFT_TYPE_LABELS[type]}
    </span>
  );
}

/**
 * The slate panel for a quantity nobody measured.
 *
 * Deliberately NOT emerald and NOT a zero. Every surface on this page that used to
 * assert a clean estate now routes its unmeasured case here, so "the read failed" is
 * visually distinct from "the scan found nothing".
 */
function UnmeasuredPanel({
  title,
  detail,
  className = 'py-6',
}: {
  title: string;
  detail: string;
  className?: string;
}) {
  return (
    <div className={`text-center ${className}`}>
      <Icon name="minus-circle" className="w-8 h-8 text-slate-300 mx-auto mb-2" />
      <div className="text-sm font-medium text-slate-600">{title}</div>
      <div className="text-[11px] text-slate-500 mt-1 max-w-md mx-auto">{detail}</div>
    </div>
  );
}

interface DriftTypeChartProps {
  /** `null` means the breakdown was never measured — not that every count was zero. */
  slices: { type: DriftType; count: number }[] | null;
  /** The measured-zero caption, stating events scanned and window. */
  basis: string | null;
  onSelectType: (type: DriftType | null) => void;
  selectedType: DriftType | null;
}

function DriftTypeChart({ slices, basis, onSelectType, selectedType }: DriftTypeChartProps) {
  if (slices === null) {
    return (
      <div className="h-48 flex items-center justify-center">
        <UnmeasuredPanel
          className="py-0"
          title="Breakdown not measured"
          detail="The drift analysis did not answer, so there is no type breakdown for this window — this is not a finding of zero violations."
        />
      </div>
    );
  }

  const total = slices.reduce((acc, d) => acc + d.count, 0);
  if (total === 0) {
    return (
      <div className="h-48 flex flex-col items-center justify-center text-center px-2">
        <div className="text-sm text-slate-500">No drift findings detected</div>
        {basis && <div className="text-[11px] text-slate-400 mt-1">{basis}</div>}
      </div>
    );
  }

  const chartData = slices.map((d) => ({
    name: DRIFT_TYPE_LABELS[d.type],
    value: d.count,
    type: d.type,
    fill: DRIFT_TYPE_COLORS[d.type],
  }));

  return (
    <div className="h-48">
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie
            data={chartData}
            cx="50%"
            cy="50%"
            innerRadius={40}
            outerRadius={70}
            paddingAngle={2}
            dataKey="value"
            onClick={(_entry, index) => {
              const t = chartData[index].type;
              onSelectType(selectedType === t ? null : t);
            }}
            cursor="pointer"
          >
            {chartData.map((entry, index) => (
              <Cell
                key={`cell-${index}`}
                fill={entry.fill}
                opacity={selectedType && selectedType !== entry.type ? 0.3 : 1}
                stroke={selectedType === entry.type ? '#1e293b' : 'transparent'}
                strokeWidth={2}
              />
            ))}
          </Pie>
          <Tooltip
            formatter={(value, name) => [`${value} findings`, name]}
            contentStyle={{
              backgroundColor: 'white',
              border: '1px solid #e2e8f0',
              borderRadius: '8px',
              fontSize: '11px',
            }}
          />
        </PieChart>
      </ResponsiveContainer>
      <div className="flex flex-wrap justify-center gap-3 mt-2">
        {chartData.map((d) => (
          <button
            key={d.type}
            onClick={() => onSelectType(selectedType === d.type ? null : d.type)}
            className={`flex items-center gap-1.5 text-[10px] px-2 py-1 rounded transition ${
              selectedType === d.type
                ? 'bg-slate-900 text-white'
                : 'hover:bg-slate-100'
            }`}
          >
            <span
              className="w-2 h-2 rounded-full"
              style={{ backgroundColor: d.fill }}
            />
            <span>{d.name}</span>
            <span className="font-semibold">({d.value})</span>
          </button>
        ))}
      </div>
    </div>
  );
}

interface WorstOffendersPanelProps {
  /** This panel's OWN read state. It used to be badged off the analyze payload's flag. */
  state: DriftOffendersState;
  onSelectOffender: (identity: string | null) => void;
  selectedOffender: string | null;
}

function WorstOffendersPanel({ state, onSelectOffender, selectedOffender }: WorstOffendersPanelProps) {
  if (state.kind === 'reading') {
    return (
      <div className="p-4 text-sm text-slate-400 text-center animate-pulse">
        Reading offender rankings...
      </div>
    );
  }

  if (state.kind === 'unavailable') {
    return (
      <UnmeasuredPanel
        className="py-4"
        title="Offender ranking unavailable"
        detail={`The offenders read failed (${state.error}), so no identity was ranked. This is not a finding that nobody violated policy.`}
      />
    );
  }

  const offenders = driftOffenderRows(state);
  const top5 = offenders.slice(0, 5);
  const maxCount = Math.max(...top5.map((o) => o.finding_count), 1);

  if (top5.length === 0) {
    return (
      <div className="p-4 text-center">
        <div className="text-sm text-slate-500">No offenders detected</div>
        <div className="text-[11px] text-slate-400 mt-1">
          {state.live
            ? `${state.source} ranked the window and no identity violated policy.`
            : `${state.source} did not report live detection for this window — see the badge above.`}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {top5.map((offender, idx) => (
        <button
          key={offender.identity}
          onClick={() => onSelectOffender(selectedOffender === offender.identity ? null : offender.identity)}
          className={`w-full text-left p-3 rounded-lg border transition ${
            selectedOffender === offender.identity
              ? 'border-slate-900 bg-slate-50'
              : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50/50'
          }`}
        >
          <div className="flex items-center justify-between mb-1.5">
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-bold text-slate-400">#{idx + 1}</span>
              <span className="text-xs font-medium text-slate-900 truncate max-w-[180px]">
                {offender.identity}
              </span>
            </div>
            <span className={`text-[10px] px-1.5 py-0.5 rounded ${
              offender.identity_type === 'user' ? 'bg-blue-100 text-blue-700' : 'bg-violet-100 text-violet-700'
            }`}>
              {offender.identity_type}
            </span>
          </div>
          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full rounded-full transition-all"
              style={{
                width: `${(offender.finding_count / maxCount) * 100}%`,
                backgroundColor: offender.critical_count > 0 ? '#ef4444' : offender.high_count > 0 ? '#f97316' : '#6b7280',
              }}
            />
          </div>
          <div className="flex items-center gap-3 mt-1.5 text-[10px] text-slate-500">
            <span>{offender.finding_count} findings</span>
            {offender.critical_count > 0 && (
              <span className="text-rose-600">{offender.critical_count} critical</span>
            )}
            {offender.high_count > 0 && (
              <span className="text-orange-600">{offender.high_count} high</span>
            )}
          </div>
        </button>
      ))}
    </div>
  );
}

interface TrendChartProps {
  data: { date: string; findings: number; resolved: number }[];
}

function TrendChart({ data }: TrendChartProps) {
  return (
    <div className="h-48">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
          <XAxis
            dataKey="date"
            tick={{ fontSize: 10, fill: '#64748b' }}
            axisLine={{ stroke: '#e2e8f0' }}
          />
          <YAxis
            tick={{ fontSize: 10, fill: '#64748b' }}
            axisLine={{ stroke: '#e2e8f0' }}
            allowDecimals={false}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: 'white',
              border: '1px solid #e2e8f0',
              borderRadius: '8px',
              fontSize: '11px',
            }}
          />
          <Legend
            wrapperStyle={{ fontSize: '10px' }}
            iconSize={8}
          />
          <Line
            type="monotone"
            dataKey="findings"
            stroke="#ef4444"
            strokeWidth={2}
            dot={{ r: 3 }}
            name="New Findings"
          />
          <Line
            type="monotone"
            dataKey="resolved"
            stroke="#10b981"
            strokeWidth={2}
            dot={{ r: 3 }}
            name="Resolved"
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

interface FindingsTableProps {
  findings: PolicyDriftFinding[];
  /** The analyze read's state, so the empty table can say WHICH kind of empty it is. */
  analysisState: DriftAnalysisState;
  /** Whether a filter is narrowing the rows, so "no rows" is attributed correctly. */
  filtered: boolean;
  selectedIds: Set<string>;
  onToggleSelect: (id: string) => void;
  onToggleSelectAll: () => void;
  onExpand: (finding: PolicyDriftFinding) => void;
  onResolve: (finding: PolicyDriftFinding) => void;
  /** True when the caller may not resolve, or when their role is UNKNOWN. */
  roleBlocked: boolean;
  /**
   * The sentence explaining `roleBlocked`. Null when the caller may act.
   *
   * REQUIRED, not optional: it comes from the one `roleGate` call in the page, and an
   * optional reason is how a dead control ends up with no explanation beside it.
   */
  roleReason: string | null;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  onSort: (field: string) => void;
}

function FindingsTable({
  findings,
  analysisState,
  filtered,
  selectedIds,
  onToggleSelect,
  onToggleSelectAll,
  onExpand,
  onResolve,
  roleBlocked,
  roleReason,
  sortBy,
  sortDir,
  onSort,
}: FindingsTableProps) {
  const allSelected = findings.length > 0 && findings.every((f) => selectedIds.has(f.finding_id));
  const someSelected = findings.some((f) => selectedIds.has(f.finding_id));

  const SortHeader = ({ field, label }: { field: string; label: string }) => (
    <button
      onClick={() => onSort(field)}
      className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500 hover:text-slate-700"
    >
      {label}
      {sortBy === field && (
        <Icon
          name={sortDir === 'asc' ? 'chevron-up' : 'chevron-down'}
          className="w-3 h-3"
        />
      )}
    </button>
  );

  if (findings.length === 0) {
    // THE DEFECT THIS BRANCH USED TO CARRY: an emerald shield-check over "No drift
    // findings · detection found no violations" rendered whenever `findings` was empty —
    // including when the read failed and the array was empty because nothing was ever
    // fetched. The reassuring arm is now reachable only from an `answered` state.
    if (analysisState.kind === 'reading') {
      return (
        <div className="bg-white/80 rounded-xl border border-slate-200/60 p-8 text-center text-sm text-slate-400 animate-pulse">
          Reading policy-reality drift findings...
        </div>
      );
    }

    if (analysisState.kind === 'unavailable') {
      return (
        <div className="bg-white/80 rounded-xl border border-amber-200 p-8">
          <UnmeasuredPanel
            className="py-0"
            title="Drift detection unavailable"
            detail={`The analysis endpoint did not answer (${analysisState.error}), so no CloudTrail activity was compared against policy for this window. This is not a finding of "no drift" — tier and path violations in this period would be unreported either way.`}
          />
        </div>
      );
    }

    const basis = measuredScanBasis(analysisState);
    return (
      <div className="bg-white/80 rounded-xl border border-slate-200/60 p-8 text-center">
        <Icon
          name={analysisState.live ? 'shield-check' : 'shield-exclamation'}
          className={`w-12 h-12 mx-auto mb-3 ${analysisState.live ? 'text-emerald-300' : 'text-amber-300'}`}
        />
        <div className="text-sm font-semibold text-slate-800 mb-1">No drift findings</div>
        <p className="text-[11px] text-slate-500 max-w-md mx-auto">
          {filtered
            ? 'Findings exist in this window but none match the current view — the Status filter defaults to Unresolved. Clear the filters to see all of them.'
            : basis ?? 'Policy-reality drift detection reported no violations for this window.'}
        </p>
      </div>
    );
  }

  return (
    <div className="bg-white/80 rounded-xl border border-slate-200/60 overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="bg-slate-50 border-b border-slate-200/60">
              <th className="w-10 px-4 py-3">
                <input
                  type="checkbox"
                  checked={allSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = someSelected && !allSelected;
                  }}
                  onChange={onToggleSelectAll}
                  className="rounded border-slate-300"
                />
              </th>
              <th className="px-4 py-3 text-left">
                <SortHeader field="severity" label="Severity" />
              </th>
              <th className="px-4 py-3 text-left">
                <SortHeader field="drift_type" label="Type" />
              </th>
              <th className="px-4 py-3 text-left">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Harness
                </span>
              </th>
              <th className="px-4 py-3 text-left">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Expected vs Actual
                </span>
              </th>
              <th className="px-4 py-3 text-left">
                <SortHeader field="detected_at" label="Detected" />
              </th>
              <th className="px-4 py-3 text-left">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Actions
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {findings.map((finding) => (
              <tr
                key={finding.finding_id}
                className={`border-b border-slate-100 hover:bg-slate-50/50 transition ${
                  selectedIds.has(finding.finding_id) ? 'bg-blue-50/50' : ''
                }`}
              >
                <td className="px-4 py-3">
                  <input
                    type="checkbox"
                    checked={selectedIds.has(finding.finding_id)}
                    onChange={() => onToggleSelect(finding.finding_id)}
                    className="rounded border-slate-300"
                  />
                </td>
                <td className="px-4 py-3">
                  <SeverityBadge severity={finding.severity} />
                </td>
                <td className="px-4 py-3">
                  <DriftTypeBadge type={finding.drift_type} />
                </td>
                <td className="px-4 py-3">
                  <span className="text-xs text-slate-700">{finding.harness_type}</span>
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-2 text-[11px]">
                    <span className="text-emerald-600 truncate max-w-[100px]" title={finding.expected}>
                      {finding.expected}
                    </span>
                    <Icon name="arrow-right" className="w-3 h-3 text-slate-400 flex-shrink-0" />
                    <span className="text-rose-600 truncate max-w-[100px]" title={finding.actual}>
                      {finding.actual}
                    </span>
                  </div>
                </td>
                <td className="px-4 py-3">
                  <span className="text-[11px] text-slate-500" title={formatTimestamp(finding.detected_at)}>
                    {timeAgo(finding.detected_at)}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => onExpand(finding)}
                      className="p-1.5 rounded hover:bg-slate-100 transition text-slate-400 hover:text-slate-600"
                      title="View details"
                    >
                      <Icon name="eye" className="w-4 h-4" />
                    </button>
                    {!finding.resolved && (
                      <button
                        onClick={() => onResolve(finding)}
                        disabled={roleBlocked}
                        className="p-1.5 rounded hover:bg-emerald-50 transition text-slate-400 hover:text-emerald-600 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-slate-400"
                        title={roleReason ?? 'Mark as resolved'}
                      >
                        <Icon name="check-circle" className="w-4 h-4" />
                      </button>
                    )}
                    {finding.resolved && (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">
                        Resolved
                      </span>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface PolicyComparisonPanelProps {
  finding: PolicyDriftFinding | null;
}

function PolicyComparisonPanel({ finding }: PolicyComparisonPanelProps) {
  if (!finding) {
    return (
      <div className="p-4 text-sm text-slate-400 text-center">
        Select a finding to view policy comparison
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-600 mb-1">
            Expected (Policy)
          </div>
          <div className="text-sm text-emerald-800 font-mono">{finding.expected}</div>
        </div>
        <div className="p-3 rounded-lg bg-rose-50 border border-rose-200">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-rose-600 mb-1">
            Actual (Reality)
          </div>
          <div className="text-sm text-rose-800 font-mono">{finding.actual}</div>
        </div>
      </div>
      <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
          Discrepancy Details
        </div>
        <div className="space-y-2 text-[11px]">
          <div className="flex items-center gap-2">
            <span className="text-slate-500">Policy ID:</span>
            <span className="font-mono text-slate-700">{finding.policy_id}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-slate-500">Harness:</span>
            <span className="text-slate-700">{finding.harness_type}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-slate-500">Type:</span>
            <DriftTypeBadge type={finding.drift_type} />
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Main Component ───────────────────────────

/**
 * PolicyDriftContent - The inner content without page layout wrapper.
 * Use this when embedding in another page (like DevToolsGovernance tabs).
 */
export function PolicyDriftContent() {
  /**
   * Each endpoint keeps its OWN settled read. `null` means "no verdict yet".
   *
   * This replaces `findings`/`summary`/`offenders`/`loading`/`isLive`, where a failed
   * read left `summary` null and the KPI memo answered with a hand-written all-zero
   * object that then rendered emerald. Nothing here can set a read back to `null`, so
   * the loading gate is `read == null` — the `loading && !data` rule expressed as one
   * value, immune to the StrictMode double-invoke that can leave a `loading` boolean
   * stuck true when only one of the two duplicate requests settles.
   */
  const [analysisRead, setAnalysisRead] = useState<DriftRead<DriftAnalysisResponse> | null>(null);
  const [offendersRead, setOffendersRead] = useState<DriftRead<WorstOffendersResponse> | null>(null);

  /**
   * Local resolutions, keyed by finding id, overlaid on the read.
   *
   * An overlay rather than a second copy of the findings array: a mutable `findings`
   * state that starts at `[]` is itself a fabricated empty, and the read stays the one
   * source of truth for provenance.
   */
  const [resolvedOverlay, setResolvedOverlay] = useState<Record<string, string>>({});

  // Filters
  const [typeFilter, setTypeFilter] = useState<DriftType | null>(null);
  const [severityFilter, setSeverityFilter] = useState<DriftSeverity | null>(null);
  const [resolvedFilter, setResolvedFilter] = useState<boolean | null>(false);
  const [offenderFilter, setOffenderFilter] = useState<string | null>(null);

  // Selection and sorting
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [sortBy, setSortBy] = useState<string>('detected_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  /**
   * OPERATOR, mirroring the server. Resolving is the only write this surface makes, so one
   * gate covers all four of its controls.
   *
   * `roleRead ? roleLevel : null` so the first paint blocks WITHOUT accusing: until the
   * identity read settles the blocker is `role-unknown`, which says the read did not answer
   * rather than telling an operator they lack a role they hold.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'OPERATOR', 'Resolving a drift finding');
  const roleBlocked = !gate.allowed;

  // Drawer
  const [expandedFinding, setExpandedFinding] = useState<PolicyDriftFinding | null>(null);
  const [resolving, setResolving] = useState<PolicyDriftFinding | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');

  // Data source context
  const { updateSource } = useDataSources();

  // Load data
  useEffect(() => {
    let mounted = true;

    async function loadData() {
      // Settled per endpoint rather than `Promise.all` + one try/catch. `Promise.all`
      // rejects on the first failure, so a healthy analyze response was thrown away
      // whenever the offenders call failed — and vice versa. A partial outage must
      // degrade only the panel that lost its source.
      const [analysis, offenders] = await Promise.all([
        settleDriftRead(governPolicyDriftApi.analyze(24)),
        settleDriftRead(governPolicyDriftApi.offenders(24, 10)),
      ]);

      if (!mounted) return;

      setAnalysisRead(analysis);
      setOffendersRead(offenders);

      // Report the source's real condition, including the failure. The previous version
      // only ever reported 'live', so a dead CloudTrail left the global data-source
      // status bar sitting on 'unknown'.
      if (!analysis.ok) {
        updateSource('aws-cloudtrail', { status: 'error', error: analysis.error });
      } else if (analysis.payload.live === true) {
        updateSource('aws-cloudtrail', { status: 'live', lastFetch: Date.now() });
      } else {
        updateSource('aws-cloudtrail', { status: 'demo', error: analysis.payload.note ?? undefined });
      }
    }

    loadData();

    return () => {
      mounted = false;
    };
  }, [updateSource]);

  // ── Read states. Every number below is derived from these, never from a default. ──
  const analysis = useMemo(() => deriveDriftAnalysis(analysisRead), [analysisRead]);
  const offendersState = useMemo(() => deriveDriftOffenders(offendersRead), [offendersRead]);

  /**
   * Findings with local resolutions applied. Empty for every non-answered state, and
   * paired with a `null` count so the emptiness can never print as a measured zero.
   */
  const findings = useMemo(() => {
    const rows = driftFindingRows(analysis);
    if (Object.keys(resolvedOverlay).length === 0) return rows;
    return rows.map((f) =>
      resolvedOverlay[f.finding_id]
        ? { ...f, resolved: true, resolved_at: resolvedOverlay[f.finding_id] }
        : f
    );
  }, [analysis, resolvedOverlay]);

  const readFailures = useMemo(
    () => failedDriftReads(analysis, offendersState),
    [analysis, offendersState]
  );

  // Filter and sort findings
  const filteredFindings = useMemo(() => {
    let result = [...findings];

    // Apply filters
    if (typeFilter) {
      result = result.filter((f) => f.drift_type === typeFilter);
    }
    if (severityFilter) {
      result = result.filter((f) => f.severity === severityFilter);
    }
    if (resolvedFilter !== null) {
      result = result.filter((f) => f.resolved === resolvedFilter);
    }
    if (offenderFilter) {
      result = result.filter(
        (f) =>
          f.evidence.username === offenderFilter ||
          f.harness_type === offenderFilter
      );
    }

    // Sort
    result.sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case 'severity':
          cmp = SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
          break;
        case 'drift_type':
          cmp = a.drift_type.localeCompare(b.drift_type);
          break;
        case 'detected_at':
          cmp = new Date(a.detected_at).getTime() - new Date(b.detected_at).getTime();
          break;
        default:
          cmp = 0;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });

    return result;
  }, [findings, typeFilter, severityFilter, resolvedFilter, offenderFilter, sortBy, sortDir]);

  // Drift type chart slices. `null` when the breakdown was never measured — the old
  // version returned `[]`, which the donut rendered as "No drift findings detected".
  const typeSlices = useMemo(() => driftTypeSlices(analysis), [analysis]);

  // Handlers
  const handleSort = useCallback((field: string) => {
    if (sortBy === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(field);
      setSortDir('desc');
    }
  }, [sortBy]);

  const handleToggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const handleToggleSelectAll = useCallback(() => {
    if (selectedIds.size === filteredFindings.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredFindings.map((f) => f.finding_id)));
    }
  }, [filteredFindings, selectedIds.size]);

  const handleResolve = useCallback(async (finding: PolicyDriftFinding) => {
    setResolving(finding);
    setResolutionNote('');
  }, []);

  const handleConfirmResolve = useCallback(async () => {
    if (!resolving) return;

    try {
      await governPolicyDriftApi.resolve(resolving.finding_id, resolutionNote || undefined);
      setResolvedOverlay((prev) => ({
        ...prev,
        [resolving.finding_id]: new Date().toISOString(),
      }));
      setResolving(null);
      setResolutionNote('');
    } catch (err) {
      console.error('Failed to resolve finding:', err);
    }
  }, [resolving, resolutionNote]);

  const handleBulkResolve = useCallback(async () => {
    const ids = Array.from(selectedIds);
    // Only the ids whose POST actually succeeded get marked resolved. The previous
    // version marked EVERY selected row resolved after the loop regardless of outcome,
    // so a failed resolve still painted a green "Resolved" chip — the same class of
    // defect as the measured zero: a UI asserting something nobody confirmed.
    const resolvedAt = new Date().toISOString();
    const succeeded: Record<string, string> = {};
    for (const id of ids) {
      try {
        await governPolicyDriftApi.resolve(id, 'Bulk resolved');
        succeeded[id] = resolvedAt;
      } catch (err) {
        console.error(`Failed to resolve ${id}:`, err);
      }
    }
    setResolvedOverlay((prev) => ({ ...prev, ...succeeded }));
    setSelectedIds(new Set());
  }, [selectedIds]);

  /**
   * KPIs. Every numeric field is `number | null`, and `null` means UNMEASURED.
   *
   * This memo used to open with `if (!summary) return { totalFindings: 0,
   * complianceGap: 0, severityBreakdown: {critical:0,...} }`. `summary` is null exactly
   * when the read failed, so a dead CloudTrail produced a 0 and a 0.0% that the tile
   * variants below then painted emerald — identical to a real scan of 2,000 events that
   * found nothing. Nothing is defaulted now; unmeasured inputs are excluded and render
   * as an em dash under the slate `muted` variant.
   */
  const kpis = useMemo(() => {
    const worst = driftWorstOffender(offendersState);
    return {
      totalFindings: driftTotalFindings(analysis),
      complianceGap: driftComplianceGap(analysis),
      worstOffender: worst?.identity ?? null,
      worstOffenderType: worst?.identityType ?? null,
      // The backend's own analysis timestamp: `analyze` is cached (120s TTL), so the
      // client fetch time can read "~0m ago" while the CloudTrail scan is minutes old.
      // No fallback to `new Date()` — a fetch time is not an analysis time.
      lastAnalysis: analysis.kind === 'answered' ? analysis.lastAnalysis : null,
      severityBreakdown: driftSeverityBreakdown(analysis),
      findingsVariant: driftFindingsTileVariant(analysis),
      gapVariant: driftGapTileVariant(analysis),
    };
  }, [analysis, offendersState]);

  const scanBasis = useMemo(() => measuredScanBasis(analysis), [analysis]);

  // Clear filters
  const clearFilters = useCallback(() => {
    setTypeFilter(null);
    setSeverityFilter(null);
    setResolvedFilter(false);
    setOffenderFilter(null);
  }, []);

  const hasActiveFilters = typeFilter || severityFilter || resolvedFilter !== false || offenderFilter;

  return (
      <div className="space-y-6">
        {/* Header for embedded mode */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-semibold text-slate-900">Policy-Reality Drift</h2>
            {/* Three arms, not two. The old ternary was `isLive ? Live : Demo`, and
                `isLive` was false both while the request was in flight and after it
                failed — so a dead endpoint and an un-started one both claimed seeded
                data was on screen, when in fact there was no data at all. */}
            {analysis.kind === 'reading' ? (
              <PendingDataBadge api="CloudTrail policy-drift analysis" />
            ) : analysis.kind === 'unavailable' ? (
              <PendingDataBadge api="GET /govern/policy-drift/analyze — the read failed, so nothing was scanned" />
            ) : analysis.live ? (
              <LiveDataBadge
                source={analysis.source}
                detail={`${findings.length} findings${
                  analysis.eventsAnalyzed !== null
                    ? ` from ${analysis.eventsAnalyzed.toLocaleString()} events analyzed`
                    : ''
                }`}
              />
            ) : (
              <MockDataBadge integration="AWS CloudTrail + Policy Registry" />
            )}
          </div>
          <p className="text-sm text-slate-500 max-w-md">
            Detect discrepancies between declared policies and actual behavior.
          </p>
        </div>

        {/* Which reads failed, named individually rather than as one generic banner. */}
        {readFailures.length > 0 && (
          <div className="bg-rose-50 border border-rose-200 rounded-lg p-4 text-sm text-rose-700">
            <div className="flex items-start gap-2">
              <Icon name="exclamation-circle" className="w-5 h-5 flex-shrink-0 mt-px" />
              <div>
                <div className="font-medium">
                  {readFailures.length === 1 ? 'A drift read failed' : 'Drift reads failed'} — the
                  panels below report what was not measured rather than zero.
                </div>
                <ul className="mt-1 space-y-0.5 text-[11px]">
                  {readFailures.map((f) => (
                    <li key={f.label}>
                      <span className="font-medium">{f.label}:</span> {f.error}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )}

        {/* The backend's own caveat, straight from the analyze payload's `note`. On a
            degrade it reads "CloudTrail unavailable or cloudtrail:LookupEvents not
            granted" — which the page used to drop on the floor entirely. */}
        {analysis.kind === 'answered' && analysis.note && (
          <div className="rounded-lg border border-slate-200/70 bg-slate-50/70 p-2.5 text-[11px] text-slate-600 flex items-start gap-1.5">
            <Icon name="information-circle" className="w-3.5 h-3.5 text-slate-400 mt-px flex-shrink-0" />
            <span>{analysis.note}</span>
          </div>
        )}

        {/* WHETHER THIS CALLER MAY RESOLVE, SAID BEFORE THE CLICK rather than by a 403
            afterwards. Rendered only when a blocker applies, so an operator sees nothing
            here. `role-unknown` and `role-insufficient` read differently on purpose: one
            says the identity read did not answer, the other says the role is too low —
            collapsing them would tell an admin whose read failed that they lack a role they
            hold. A `div`, not a `<p>`: the rendered-paragraph ceiling is a gate. */}
        {gate.reason && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-[11px] text-amber-900 flex items-start gap-2">
            <Icon name="lock-closed" className="w-4 h-4 mt-px flex-shrink-0" />
            <div className="min-w-0">
              <div className="font-semibold">Resolving is unavailable to you.</div>
              <div className="mt-0.5 leading-relaxed">{gate.reason}</div>
              <div className="mt-0.5 leading-relaxed">
                Everything else on this page is a read and is unaffected: the findings, the
                offenders and the KPIs are all visible at any role.
              </div>
            </div>
          </div>
        )}

        {/* Loading state. Gated on the read being absent, never on a `loading` boolean:
            nothing sets a read back to null, so a StrictMode double-invoke cannot pin
            this skeleton on screen forever. */}
        {analysis.kind === 'reading' && offendersState.kind === 'reading' && (
          <div className="bg-white/80 rounded-xl border border-slate-200/60 p-8 text-center text-sm text-slate-400 animate-pulse">
            Analyzing policy-reality drift...
          </div>
        )}

        {!(analysis.kind === 'reading' && offendersState.kind === 'reading') && (
          <>
            {/* Summary KPIs */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {/* `typeof x === 'number'`, never truthiness: a measured 0 is falsy, and
                  treating it as absent would hide a measurement that WAS taken — the
                  mirror image of the defect this page carried. */}
              <StatCard
                label="Total Drift Findings"
                value={typeof kpis.totalFindings === 'number' ? kpis.totalFindings : NOT_MEASURED}
                sub={
                  kpis.severityBreakdown ? (
                    <span className="flex items-center gap-2">
                      {kpis.severityBreakdown.critical > 0 && (
                        <span className="text-rose-600">{kpis.severityBreakdown.critical} critical</span>
                      )}
                      {kpis.severityBreakdown.high > 0 && (
                        <span className="text-orange-600">{kpis.severityBreakdown.high} high</span>
                      )}
                    </span>
                  ) : (
                    <NotMeasuredChip title="The drift analysis did not answer, so there is no finding count for this window. This is not zero findings." />
                  )
                }
                variant={kpis.findingsVariant}
                icon={<Icon name="exclamation-triangle" className="w-5 h-5 text-current opacity-50" />}
              />
              <StatCard
                label="Compliance Gap"
                value={
                  typeof kpis.complianceGap === 'number'
                    ? `${kpis.complianceGap.toFixed(1)}%`
                    : NOT_MEASURED
                }
                sub={
                  typeof kpis.complianceGap === 'number' ? (
                    'policy vs reality variance'
                  ) : (
                    <NotMeasuredChip title="No policy-vs-reality comparison was computed, so there is no variance. An unmeasured gap is not a 0% gap." />
                  )
                }
                variant={kpis.gapVariant}
                icon={<Icon name="scale" className="w-5 h-5 text-current opacity-50" />}
              />
              <StatCard
                label="Worst Offender"
                value={kpis.worstOffender ?? NOT_MEASURED}
                sub={
                  kpis.worstOffenderType ?? (
                    <NotMeasuredChip title="The offenders read failed, so no identity was ranked. The old card printed 'None', which claims the scan found nobody." />
                  )
                }
                variant={kpis.worstOffender ? 'default' : 'muted'}
                icon={<Icon name="user" className="w-5 h-5 text-slate-400" />}
              />
              <StatCard
                label="Last Analysis"
                value={kpis.lastAnalysis ? timeAgo(kpis.lastAnalysis) : NOT_MEASURED}
                sub={
                  kpis.lastAnalysis
                    ? formatTimestamp(kpis.lastAnalysis)
                    : analysis.kind === 'unavailable'
                      ? 'The analysis endpoint did not answer'
                      : 'No analysis timestamp reported'
                }
                variant="muted"
                icon={<Icon name="clock" className="w-5 h-5 text-slate-400" />}
              />
            </div>

            {/* Main content grid */}
            <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
              {/* Left column: Chart + Worst Offenders */}
              <div className="lg:col-span-1 space-y-6">
                {/* Drift by Type */}
                <div className="bg-white/80 rounded-xl border border-slate-200/60 p-5 shadow-sm">
                  <div className="flex items-center justify-between mb-4">
                    <h3 className="text-sm font-semibold text-slate-900">Drift by Type</h3>
                    {typeFilter && (
                      <button
                        onClick={() => setTypeFilter(null)}
                        className="text-[10px] text-blue-600 hover:text-blue-700"
                      >
                        Clear filter
                      </button>
                    )}
                  </div>
                  <DriftTypeChart
                    slices={typeSlices}
                    basis={scanBasis}
                    onSelectType={setTypeFilter}
                    selectedType={typeFilter}
                  />
                </div>

                {/* Worst Offenders */}
                <div className="bg-white/80 rounded-xl border border-slate-200/60 p-5 shadow-sm">
                  <div className="flex items-center justify-between mb-4">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">Worst Offenders</h3>
                      {/* This panel's OWN provenance. It used to inherit the page badge,
                          which is gated on the ANALYZE payload — a different read. */}
                      {offendersState.kind === 'reading' ? (
                        <PendingDataBadge api="CloudTrail offender ranking" />
                      ) : offendersState.kind === 'unavailable' ? (
                        <PendingDataBadge api="GET /govern/policy-drift/offenders — the read failed, so nothing was ranked" />
                      ) : (
                        <LiveDataBadge live={offendersState.live} source={offendersState.source} />
                      )}
                    </div>
                    {offenderFilter && (
                      <button
                        onClick={() => setOffenderFilter(null)}
                        className="text-[10px] text-blue-600 hover:text-blue-700"
                      >
                        Clear filter
                      </button>
                    )}
                  </div>
                  <WorstOffendersPanel
                    state={offendersState}
                    onSelectOffender={setOffenderFilter}
                    selectedOffender={offenderFilter}
                  />
                </div>
              </div>

              {/* Right column: Table + Trend + Comparison */}
              <div className="lg:col-span-3 space-y-6">
                {/* Filter bar */}
                <div className="bg-white/80 rounded-xl border border-slate-200/60 p-4 shadow-sm">
                  <div className="flex items-center justify-between flex-wrap gap-3">
                    <div className="flex items-center gap-3">
                      {/* Severity filter */}
                      <select
                        value={severityFilter ?? ''}
                        onChange={(e) => setSeverityFilter(e.target.value as DriftSeverity || null)}
                        className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white"
                      >
                        <option value="">All Severities</option>
                        {SEVERITY_ORDER.map((s) => (
                          <option key={s} value={s}>
                            {s.charAt(0).toUpperCase() + s.slice(1)}
                          </option>
                        ))}
                      </select>

                      {/* Resolved filter */}
                      <select
                        value={resolvedFilter === null ? 'all' : resolvedFilter ? 'resolved' : 'unresolved'}
                        onChange={(e) => {
                          const v = e.target.value;
                          setResolvedFilter(v === 'all' ? null : v === 'resolved');
                        }}
                        className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white"
                      >
                        <option value="all">All Status</option>
                        <option value="unresolved">Unresolved</option>
                        <option value="resolved">Resolved</option>
                      </select>

                      {hasActiveFilters && (
                        <button
                          onClick={clearFilters}
                          className="text-[11px] text-blue-600 hover:text-blue-700"
                        >
                          Clear all filters
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {selectedIds.size > 0 && (
                        <button
                          onClick={handleBulkResolve}
                          // The one control here that writes with NO confirmation step, so
                          // it is the one the blocker matters most on.
                          disabled={roleBlocked}
                          title={gate.reason ?? undefined}
                          className="text-xs px-3 py-1.5 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-emerald-600 transition"
                        >
                          Resolve {selectedIds.size} selected
                        </button>
                      )}
                      {/* An em dash, not "0 findings", when nothing was read. The row
                          count of an array that was never populated is not a count. */}
                      {analysis.kind === 'answered' ? (
                        <span className="text-[11px] text-slate-400">
                          {filteredFindings.length} findings
                        </span>
                      ) : (
                        <span
                          className="text-[11px] text-slate-400 cursor-help"
                          title={
                            analysis.kind === 'unavailable'
                              ? 'The analysis read failed, so no findings were retrieved. This is not zero findings.'
                              : 'Still reading.'
                          }
                        >
                          {NOT_MEASURED} findings
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Findings Table */}
                <FindingsTable
                  findings={filteredFindings}
                  analysisState={analysis}
                  // Findings exist in the window but none survive the current view. The
                  // default Status filter is "Unresolved", so this is reachable with no
                  // filter the user set — and the measured-zero caption would be wrong.
                  filtered={findings.length > 0}
                  selectedIds={selectedIds}
                  onToggleSelect={handleToggleSelect}
                  onToggleSelectAll={handleToggleSelectAll}
                  onExpand={setExpandedFinding}
                  onResolve={handleResolve}
                  roleBlocked={roleBlocked}
                  roleReason={gate.reason}
                  sortBy={sortBy}
                  sortDir={sortDir}
                  onSort={handleSort}
                />

                {/* Bottom section: Trend + Comparison side by side */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {/* Trend Chart */}
                  <div className="bg-white/80 rounded-xl border border-slate-200/60 p-5 shadow-sm">
                    <div className="flex items-center justify-between mb-4">
                      <h3 className="text-sm font-semibold text-slate-900">7-Day Drift Trend</h3>
                      <MockDataBadge integration="CloudTrail Lake trend history" />
                    </div>
                    <TrendChart data={MOCK_TREND_DATA} />
                  </div>

                  {/* Policy Comparison */}
                  <div className="bg-white/80 rounded-xl border border-slate-200/60 p-5 shadow-sm">
                    <h3 className="text-sm font-semibold text-slate-900 mb-4">Policy Comparison</h3>
                    <PolicyComparisonPanel finding={expandedFinding} />
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {/* Finding Detail Drawer */}
        <Drawer
          open={expandedFinding != null}
          onClose={() => setExpandedFinding(null)}
          title={expandedFinding ? `Drift Finding ${expandedFinding.finding_id.slice(0, 8)}...` : ''}
          subtitle={expandedFinding ? formatTimestamp(expandedFinding.detected_at) : ''}
          width="md"
        >
          {expandedFinding && (
            <div className="space-y-5">
              {/* Badges */}
              <div className="flex flex-wrap gap-2">
                <SeverityBadge severity={expandedFinding.severity} />
                <DriftTypeBadge type={expandedFinding.drift_type} />
                {expandedFinding.resolved && (
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-700">
                    Resolved
                  </span>
                )}
              </div>

              {/* Policy Comparison */}
              <PolicyComparisonPanel finding={expandedFinding} />

              {/* CloudTrail Evidence */}
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
                  CloudTrail Evidence
                </div>
                <div className="bg-slate-50 rounded-lg p-4 space-y-2">
                  <div className="grid grid-cols-2 gap-3 text-[11px]">
                    <div>
                      <span className="text-slate-500">Event ID:</span>
                      <span className="font-mono text-slate-700 ml-1">{expandedFinding.evidence.event_id}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">Event Name:</span>
                      <span className="text-slate-700 ml-1">{expandedFinding.evidence.event_name}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">Source:</span>
                      <span className="text-slate-700 ml-1">{expandedFinding.evidence.event_source}</span>
                    </div>
                    {expandedFinding.evidence.username && (
                      <div>
                        <span className="text-slate-500">User:</span>
                        <span className="text-slate-700 ml-1">{expandedFinding.evidence.username}</span>
                      </div>
                    )}
                    {expandedFinding.evidence.event_time && (
                      <div>
                        <span className="text-slate-500">Time:</span>
                        <span className="text-slate-700 ml-1">
                          {formatTimestamp(expandedFinding.evidence.event_time)}
                        </span>
                      </div>
                    )}
                    {expandedFinding.evidence.user_agent && (
                      <div className="col-span-2">
                        <span className="text-slate-500">User Agent:</span>
                        <span className="text-slate-700 ml-1 truncate block">
                          {expandedFinding.evidence.user_agent}
                        </span>
                      </div>
                    )}
                  </div>

                  {expandedFinding.evidence.request_params && (
                    <div className="mt-3">
                      <div className="text-[10px] text-slate-500 mb-1">Request Parameters:</div>
                      <pre className="text-[10px] text-slate-700 bg-slate-100 rounded p-2 overflow-auto max-h-32">
                        {JSON.stringify(expandedFinding.evidence.request_params, null, 2)}
                      </pre>
                    </div>
                  )}

                  {expandedFinding.evidence.error_code && (
                    <div className="text-[11px] text-rose-600">
                      Error: {expandedFinding.evidence.error_code}
                    </div>
                  )}
                </div>
              </div>

              {/* Resolution info */}
              {expandedFinding.resolved && (
                <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-600 mb-1">
                    Resolution
                  </div>
                  <div className="text-[11px] text-emerald-800">
                    {expandedFinding.resolution_note || 'No notes provided'}
                  </div>
                  {expandedFinding.resolved_at && (
                    <div className="text-[10px] text-emerald-600 mt-1">
                      Resolved {timeAgo(expandedFinding.resolved_at)} by {expandedFinding.resolved_by || 'system'}
                    </div>
                  )}
                </div>
              )}

              {/* Resolve button */}
              {!expandedFinding.resolved && (
                <div className="pt-3 border-t border-slate-100">
                  <button
                    onClick={() => handleResolve(expandedFinding)}
                    disabled={roleBlocked}
                    title={gate.reason ?? undefined}
                    className="w-full px-3 py-2 rounded-lg bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-emerald-600 transition"
                  >
                    Mark as Resolved
                  </button>
                </div>
              )}
            </div>
          )}
        </Drawer>

        {/* Resolve Confirmation Drawer */}
        <Drawer
          open={resolving != null}
          onClose={() => {
            setResolving(null);
            setResolutionNote('');
          }}
          title="Resolve Drift Finding"
          subtitle={resolving ? `${resolving.finding_id.slice(0, 8)}...` : ''}
          width="md"
        >
          {resolving && (
            <div className="space-y-4">
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                <div className="flex items-center gap-2 mb-2">
                  <SeverityBadge severity={resolving.severity} />
                  <DriftTypeBadge type={resolving.drift_type} />
                </div>
                <div className="text-[11px] text-slate-600">
                  <span className="text-emerald-600">{resolving.expected}</span>
                  {' -> '}
                  <span className="text-rose-600">{resolving.actual}</span>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-700 mb-1">
                  Resolution Note (optional)
                </label>
                <textarea
                  value={resolutionNote}
                  onChange={(e) => setResolutionNote(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 text-sm resize-none"
                  rows={3}
                  placeholder="Describe how this was resolved..."
                />
              </div>

              {/* Repeated INSIDE the drawer because the drawer covers the page banner, and
                  a dead confirm button with its explanation hidden behind an overlay is the
                  same unexplained refusal this work exists to remove. */}
              {gate.reason && (
                <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-[11px] text-amber-900 flex items-start gap-2">
                  <Icon name="lock-closed" className="w-3.5 h-3.5 mt-px flex-shrink-0" />
                  <span>{gate.reason}</span>
                </div>
              )}

              <div className="flex gap-2">
                <button
                  onClick={() => {
                    setResolving(null);
                    setResolutionNote('');
                  }}
                  className="flex-1 px-3 py-2 rounded-lg border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-50 transition"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmResolve}
                  disabled={roleBlocked}
                  title={gate.reason ?? undefined}
                  className="flex-1 px-3 py-2 rounded-lg bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-emerald-600 transition"
                >
                  Confirm Resolve
                </button>
              </div>
            </div>
          )}
        </Drawer>

        {/* Data Source Info Panel */}
        <DataSourceInfo
          pageId="policy-drift"
          pageTitle="Policy-Reality Drift Dashboard"
          sources={getPageDataSources('policy-drift')}
        />
      </div>
  );
}

/**
 * PolicyDriftDashboard - Full page version with layout wrapper.
 * Use this for standalone /govern/policy-drift route.
 */
export default function PolicyDriftDashboard() {
  return (
    <GovernPageLayout
      title="Policy-Reality Drift"
      description="Detect and remediate discrepancies between declared policies and actual AI system behavior."
    >
      <PolicyDriftContent />
    </GovernPageLayout>
  );
}

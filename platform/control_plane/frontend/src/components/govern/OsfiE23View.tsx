/**
 * OsfiE23View — OSFI E-23 Model Risk Management deep-dive view.
 *
 * Canada's OSFI Guideline E-23, "Model Risk Management (2027)", published
 * 11 September 2025 and effective 1 May 2027 for all Federally Regulated
 * Financial Institutions (FRFIs). It covers ALL models, and AI/ML models are
 * in scope by the guideline's own definition of "model".
 *
 * FACT-CHECKED 2026-10-23 against OSFI; every date, the title, the issuer and
 * the institutional scope now come from `./osfiE23Provenance.ts`, which is the
 * single source of truth. This header previously read "(Enterprise-wide Model
 * Risk Management) ... Final guideline issued September 2024, effective
 * January 1, 2025" — three errors in one sentence. "Enterprise-wide" is the
 * title of the 2017 guideline this one REPLACES; nothing was published in
 * September 2024; and the effective date is 2027, not 2025, so a reader was
 * being told a deadline had passed when it had not yet arrived.
 *
 * Key features:
 * - Hero section explaining OSFI E-23 scope and applicability
 * - Canadian regulatory context callout
 * - Control categories grouping AVA's decomposition of the guideline
 * - Comparison to US SR 26-2
 * - Stats cards showing compliance progress
 * - Supports `embedded` prop for ComplianceCenter integration
 */
import { useState, useMemo } from 'react';
import GovernPageLayout from './GovernPageLayout';
import { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import StatCard from './StatCard';
import { COMPLIANCE_CENTER_FRAMEWORKS } from './mockData';
import { useControlEvaluation, resolveVerdict } from './useControlEvaluation';
import { SR26_AI_SCOPE_IS_INFERENCE } from './sr26Provenance';
import {
  OSFI_E23_AI_SCOPE_IS_THE_REGULATORS,
  OSFI_E23_APPLIES_TO,
  OSFI_E23_CONTROL_DECOMPOSITION_IS_AVA,
  OSFI_E23_KEY_DATES,
  OSFI_E23_LIFECYCLE_COMPONENTS,
  OSFI_E23_PENSION_PLANS_EXCLUDED,
  OSFI_E23_PROVENANCE_NOTE,
  OSFI_E23_SOURCE_URL,
  OSFI_E23_SUPERSEDES,
  OSFI_E23_VERIFIED_EFFECTIVE,
  OSFI_E23_VERIFIED_PUBLISHED,
} from './osfiE23Provenance';
import { Icon } from './icons';

// The local `liveControlStatus` mapper this file used to carry is gone; see `resolveVerdict`
// in ./useControlEvaluation. It was typed against a `ControlEvaluation['status']` union that
// did not match the wire, so it type-checked while returning the raw strings 'partial',
// 'unknown' and 'error' into a four-member control status field.

// ─────────────────────────── Types ───────────────────────────

interface OsfiE23Control {
  id: string;
  label: string;
  section: string;
  status: 'pass' | 'in-progress' | 'fail' | 'not-started';
  evidence?: string;
  owner?: string;
  dueDate?: string;
}

interface OsfiE23Category {
  name: string;
  controls: OsfiE23Control[];
}

interface OsfiE23Framework {
  id: string;
  name: string;
  shortName: string;
  description: string;
  color: string;
  lastAudit: string;
  nextAudit: string;
  categories: OsfiE23Category[];
}

// ─────────────────────────── Status Metadata ───────────────────────────

const statusMeta: Record<string, { icon: string; label: string; badge: string }> = {
  pass: { icon: '+', label: 'Compliant', badge: 'bg-emerald-100 text-emerald-700' },
  'in-progress': { icon: '!', label: 'In Progress', badge: 'bg-amber-100 text-amber-700' },
  fail: { icon: '-', label: 'Gap', badge: 'bg-rose-100 text-rose-700' },
  'not-started': { icon: '=', label: 'Not Started', badge: 'bg-slate-100 text-slate-500' },
};

// ─────────────────────────── Helper Functions ───────────────────────────

function computeCategoryStats(category: OsfiE23Category) {
  const total = category.controls.length;
  const passed = category.controls.filter(c => c.status === 'pass').length;
  const inProgress = category.controls.filter(c => c.status === 'in-progress').length;
  const failed = category.controls.filter(c => c.status === 'fail').length;
  // Match the hub denominator: % is pass over applicable (total minus not-started), not raw total.
  const applicable = total - category.controls.filter(c => c.status === 'not-started').length;
  const compliancePct = applicable > 0 ? Math.round((passed / applicable) * 100) : 0;
  return { total, passed, inProgress, failed, compliancePct };
}

/**
 * Which part of E-23 a category's controls are drawn from, keyed off the REAL lettered
 * structure in `OSFI_E23_REAL_STRUCTURE` rather than off the category's display name.
 *
 * FIXED 2026-10-24. This replaced `category.name.toLowerCase().includes('lifecycle')`,
 * which was DEAD CODE: not one of the six category names in `COMPLIANCE_CENTER_FRAMEWORKS`
 * contains the substring "lifecycle" ('Governance & Accountability', 'Model Development',
 * 'Model Validation', 'Model Implementation', 'Ongoing Monitoring', 'Appendix 1:
 * Information tracking for models'), so the predicate was always `false`. Every category
 * therefore rendered the emerald `GV` badge — including the four that are E-23 model
 * LIFECYCLE components and the one that is an appendix. A two-letter badge reading "GV"
 * over 'Model Validation' is not a cosmetic defect: `GV` is this view's own abbreviation
 * for governance, so the badge asserted the wrong provenance for 15 of 26 controls.
 *
 * Removing the branch instead of fixing it was rejected: that would have kept the single
 * wrong `GV` label on all six. The predicate now reads the `section` field, which already
 * carries the guideline's real lettered heading, and there are THREE arms rather than two
 * because 'Appendix 1' is neither §B governance nor a §D.2 lifecycle component.
 *
 * Falls through to `'other'` — deliberately a neutral slate, not one of the two
 * substantive labels. An unrecognised section must not be asserted as governance.
 */
type E23Part = 'governance' | 'lifecycle' | 'appendix' | 'other';

function classifyCategory(category: OsfiE23Category): E23Part {
  const sections = category.controls.map(c => c.section ?? '');
  const hit = (re: RegExp) => sections.some(s => re.test(s));
  // Order matters: Appendix 1 is checked first because it is the most specific.
  if (hit(/Appendix\s*1/i)) return 'appendix';
  if (hit(/§?\s*D\.2/i)) return 'lifecycle';
  if (hit(/§?\s*B\.[0-9]/i)) return 'governance';
  return 'other';
}

const E23_PART_META: Record<E23Part, {
  badge: string; label: string; chipBg: string; text: string; headerBg: string; title: string;
}> = {
  governance: {
    badge: 'GV', label: 'E-23 §B — enterprise-wide model risk management',
    chipBg: 'bg-emerald-100', text: 'text-emerald-600', headerBg: 'bg-emerald-50/50', title: 'text-emerald-800',
  },
  lifecycle: {
    badge: 'LC', label: 'E-23 §D.2 — components of the model lifecycle',
    chipBg: 'bg-blue-100', text: 'text-blue-600', headerBg: 'bg-blue-50/50', title: 'text-blue-800',
  },
  appendix: {
    badge: 'A1', label: 'E-23 Appendix 1 — information tracking for models',
    chipBg: 'bg-violet-100', text: 'text-violet-600', headerBg: 'bg-violet-50/50', title: 'text-violet-800',
  },
  other: {
    badge: '—', label: 'Section not recorded on these controls',
    chipBg: 'bg-slate-100', text: 'text-slate-500', headerBg: 'bg-slate-50/50', title: 'text-slate-800',
  },
};

function computeOverallStats(categories: OsfiE23Category[]) {
  const allControls = categories.flatMap(c => c.controls);
  const total = allControls.length;
  const passed = allControls.filter(c => c.status === 'pass').length;
  const inProgress = allControls.filter(c => c.status === 'in-progress').length;
  const failed = allControls.filter(c => c.status === 'fail').length;
  // Match the hub denominator: % is pass over applicable (total minus not-started), not raw total.
  const applicable = total - allControls.filter(c => c.status === 'not-started').length;
  const compliancePct = applicable > 0 ? Math.round((passed / applicable) * 100) : 0;
  return { total, passed, inProgress, failed, compliancePct };
}

// ─────────────────────────── Lifecycle Phase Metadata ───────────────────────────

const lifecyclePhases = [
  { key: 'design', name: 'Design', icon: 'D', color: 'text-violet-700', bg: 'bg-violet-50', border: 'border-violet-200' },
  { key: 'review', name: 'Review', icon: 'R', color: 'text-blue-700', bg: 'bg-blue-50', border: 'border-blue-200' },
  { key: 'approval', name: 'Approval', icon: 'A', color: 'text-cyan-700', bg: 'bg-cyan-50', border: 'border-cyan-200' },
  { key: 'deployment', name: 'Deploy', icon: 'P', color: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200' },
  { key: 'monitoring', name: 'Monitor', icon: 'M', color: 'text-amber-700', bg: 'bg-amber-50', border: 'border-amber-200' },
  { key: 'decommission', name: 'Retire', icon: 'X', color: 'text-slate-700', bg: 'bg-slate-50', border: 'border-slate-200' },
];

// ─────────────────────────── Component ───────────────────────────

interface OsfiE23ViewProps {
  embedded?: boolean;
  onNavigateToProgram?: () => void;
}

export default function OsfiE23View({ embedded = false, onNavigateToProgram }: OsfiE23ViewProps) {
  // The default-expanded key must be BYTE-IDENTICAL to a `category.name` in
  // COMPLIANCE_CENTER_FRAMEWORKS, because the render test is `expandedCategories.has(category.name)`.
  // It was 'Governance & Accountability (Outcomes)' — the ' (Outcomes)' suffix exists on no
  // category, so `.has()` never matched and the view opened with ALL SIX categories collapsed
  // despite plainly intending to open the first. A Set miss is silent: there is no fallback
  // arm to land on and nothing logs, so the only symptom was a page that looked deliberately
  // empty. Same failure mode as the 'sr26' / 'sr26-2' navigation key, and the same fix — match
  // the catalog exactly. The six real keys are 'Governance & Accountability', 'Model
  // Development', 'Model Validation', 'Model Implementation', 'Ongoing Monitoring' and
  // 'Appendix 1: Information tracking for models'.
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set(['Governance & Accountability']));
  const [filterStatus, setFilterStatus] = useState<string>('all');

  // Get OSFI E-23 data from mock data
  const frameworkData = useMemo(() => {
    const fw = COMPLIANCE_CENTER_FRAMEWORKS.find(f => f.id === 'osfi-e23');
    return fw as OsfiE23Framework | undefined;
  }, []);

  // All controls flattened for live evaluation — only those with an
  // autoDetectSource are actually sent to the backend by the hook.
  const frameworkControls = useMemo(
    () => frameworkData?.categories.flatMap(c => c.controls) ?? [],
    [frameworkData],
  );

  // Live control evaluation against CloudTrail/CloudWatch/Bedrock/Config/
  // SageMaker/IAM/Glue. Degrades gracefully to static data when unavailable.
  const { evaluations: liveEvaluations, live: controlsLive } = useControlEvaluation({
    controls: frameworkControls,
    skip: !frameworkData,
  });

  // Categories with live status overlaid onto controls that returned a live
  // evaluation. When the eval isn't live we keep the static framework data.
  const liveCategories = useMemo((): OsfiE23Category[] => {
    const cats = frameworkData?.categories ?? [];
    if (!controlsLive) return cats;
    return cats.map(cat => ({
      ...cat,
      controls: cat.controls.map(c => {
        const ev = liveEvaluations.get(c.id);
        if (!ev) return c;
        const verdict = resolveVerdict(ev.status);
        // No verdict ('unknown' / 'error') leaves the control alone. It is neither a pass
        // nor a fail, and the previous mapper wrote those raw strings straight into
        // `status`, so the row rendered with no status config at all.
        if (verdict.kind !== 'verdict') return c;
        return { ...c, status: verdict.status, evidence: ev.evidence || c.evidence };
      }),
    }));
  }, [frameworkData, controlsLive, liveEvaluations]);

  const overallStats = useMemo(() => {
    if (!frameworkData) return { total: 0, passed: 0, inProgress: 0, failed: 0, compliancePct: 0 };
    return computeOverallStats(liveCategories);
  }, [frameworkData, liveCategories]);

  const toggleCategory = (name: string) => {
    const next = new Set(expandedCategories);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setExpandedCategories(next);
  };

  const filteredCategories = useMemo(() => {
    if (!frameworkData) return [];
    if (filterStatus === 'all') return liveCategories;
    return liveCategories.map(cat => ({
      ...cat,
      controls: cat.controls.filter(c => c.status === filterStatus),
    })).filter(cat => cat.controls.length > 0);
  }, [frameworkData, liveCategories, filterStatus]);

  if (!frameworkData) {
    return (
      <div className="bg-white/80 rounded-xl border border-slate-200/60 shadow-sm p-6 text-center text-[12px] text-slate-400">
        OSFI E-23 framework data not found.
      </div>
    );
  }

  const body = (
    <div className="space-y-6">
      {/* Hero: OSFI E-23 Overview */}
      <div className="bg-gradient-to-br from-slate-50 to-slate-100/50 rounded-2xl border border-slate-200/60 shadow-sm p-6 overflow-hidden">
        <div className="flex items-start justify-between mb-4">
          <div className="flex-1">
            <div className="flex items-center gap-3 mb-2">
              <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-emerald-500 to-emerald-600 flex items-center justify-center text-white font-bold text-lg shadow-sm">
                E23
              </div>
              <div>
                <h2 className="text-lg font-semibold text-slate-900">OSFI Guideline E-23</h2>
                {/* Was "Enterprise-wide Model Risk Management for Canadian FRFIs". That is the
                    title of the 2017 guideline this one REPLACES — the 2027 text drops
                    "Enterprise-Wide" precisely because it is no longer deposit-taking-only. */}
                <p className="text-[11px] text-slate-500">Model Risk Management (2027) — Canadian FRFIs</p>
              </div>
            </div>
            {/* FACT-CHECKED 2026-10-23 against the letter itself (sr2602.htm); full record in
                ./sr26Provenance.ts. This read "Unlike US SR 26-2 which focuses primarily on
                AI/ML, E-23 applies to all models" — doubly wrong. The letter never mentions
                AI, ML or machine learning, and the contrast was inverted: SR 26-2 IS the
                all-models MRM letter ("Revised Guidance on Model Risk Management"). The false
                contrast is gone; E-23's own scope is stated on its own. */}
            <p className="text-[12px] text-slate-600 leading-relaxed max-w-2xl">
              OSFI E-23 establishes requirements for how <strong>Federally Regulated Financial Institutions (FRFIs)</strong> in
              Canada must manage model risk across the enterprise. E-23 applies to <strong>all models</strong> including
              traditional quantitative models, scoring models, and AI/ML systems — the AI/ML reach is the
              guideline's own, written into its definition of "model".
            </p>
          </div>
          <div className="text-right ml-6">
            <div className="text-3xl font-bold text-slate-900">{overallStats.compliancePct}%</div>
            <div className="text-[10px] text-slate-500">Overall Compliance</div>
            <div className="text-[10px] text-emerald-600 mt-1">{overallStats.passed}/{overallStats.total} controls</div>
          </div>
        </div>

        {/* Key dates.
            FACT-CHECKED 2026-10-23 against OSFI; full record in ./osfiE23Provenance.ts.
            These read "Final guideline: September 2024" and "Effective date: January 1,
            2025". Neither date appears in any OSFI publication: the final guideline was
            published 2025-09-11 and takes effect 2027-05-01 after an 18-month transition.
            The old pair told a reader the deadline was almost two years behind them when it
            is still ahead, which is the most consequential kind of wrong a date can be. */}
        <div className="flex items-center gap-6 mt-4 pt-4 border-t border-slate-200/60">
          <div className="text-[10px]">
            <span className="text-slate-500">Published:</span>
            <span className="font-semibold text-slate-700 ml-1">{OSFI_E23_VERIFIED_PUBLISHED}</span>
          </div>
          <div className="text-[10px]">
            <span className="text-slate-500">Effective date:</span>
            <span className="font-semibold text-emerald-700 ml-1">{OSFI_E23_VERIFIED_EFFECTIVE}</span>
          </div>
          <div className="text-[10px]">
            <span className="text-slate-500">Last audit:</span>
            <span className="font-medium text-slate-600 ml-1">{frameworkData.lastAudit}</span>
          </div>
          <div className="text-[10px]">
            <span className="text-slate-500">Next audit:</span>
            <span className="font-medium text-slate-600 ml-1">{frameworkData.nextAudit}</span>
          </div>
        </div>

        {/* One source of truth, imported. Neutral slate and not an alarm: the guideline is
            real, in force on a known date, and genuinely does cover AI/ML. */}
        <p className="text-[10px] text-slate-500 leading-relaxed mt-4 pt-3 border-t border-slate-200/60">
          {OSFI_E23_PROVENANCE_NOTE}{' '}
          <a
            href={OSFI_E23_SOURCE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-slate-600 underline hover:text-slate-800"
          >
            OSFI source
          </a>
        </p>
      </div>

      {/* Canadian Regulatory Context Callout */}
      <div className="bg-red-50 rounded-xl border border-red-200/60 px-5 py-4">
        <div className="flex items-start gap-4">
          <div className="w-10 h-10 rounded-lg bg-white border border-red-200 flex items-center justify-center flex-shrink-0 text-2xl">
            {/* Maple leaf representation */}
            <span className="text-red-600">*</span>
          </div>
          <div className="flex-1">
            <div className="text-sm font-semibold text-red-800 mb-1">Canadian Regulatory Context</div>
            {/* FACT-CHECKED 2026-10-23. OSFI does supervise federally regulated pension plans,
                but E-23 does NOT reach them — OSFI: "pension plans are excluded from the scope
                of this Guideline due to their distinct supervisory framework". The old copy put
                pension plans in the same breath as E-23's remit and then listed them as a
                covered institution type, so a pension-plan reader was told to comply with a
                guideline that exempts them. The badge is replaced with foreign bank branches,
                which ARE in scope and were missing. */}
            <p className="text-[11px] text-red-700 leading-relaxed">
              OSFI (Office of the Superintendent of Financial Institutions) is Canada's federal prudential regulator.
              {' '}{OSFI_E23_APPLIES_TO} {OSFI_E23_PENSION_PLANS_EXCLUDED} E-23 complements other OSFI
              guidelines including <strong>B-10</strong> (Third-Party Risk Management), <strong>B-13</strong> (Technology
              and Cyber Risk Management), and <strong>E-21</strong> (Operational Resilience).
            </p>
            <div className="flex items-center gap-4 mt-3 text-[10px]">
              <span className="px-2 py-1 bg-white rounded border border-red-200 text-red-700">Banks</span>
              <span className="px-2 py-1 bg-white rounded border border-red-200 text-red-700">Foreign Bank Branches</span>
              <span className="px-2 py-1 bg-white rounded border border-red-200 text-red-700">Insurance Co.</span>
              <span className="px-2 py-1 bg-white rounded border border-red-200 text-red-700">Trust &amp; Loan</span>
            </div>
            <p className="text-[10px] text-red-600/80 leading-relaxed mt-2">
              Replaces {OSFI_E23_SUPERSEDES}
            </p>
          </div>
        </div>
      </div>

      {/* Program Builder Link */}
      {onNavigateToProgram && (
        <div className="flex items-center justify-between bg-emerald-50 rounded-xl border border-emerald-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-emerald-600 text-sm">*</span>
            <span className="text-sm text-emerald-800">Track OSFI E-23 controls in your governance program</span>
          </div>
          <button
            onClick={onNavigateToProgram}
            className="text-xs font-medium px-3 py-1.5 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition-colors"
          >
            Add to Program
          </button>
        </div>
      )}

      {/* Stats Cards */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <StatCard label="Total Controls" value={overallStats.total} />
        <StatCard label="Compliant" value={overallStats.passed} variant="success" />
        <StatCard label="In Progress" value={overallStats.inProgress} variant="warning" />
        <StatCard label="Gaps" value={overallStats.failed} variant={overallStats.failed > 0 ? 'danger' : 'muted'} />
        <StatCard label="Compliance" value={`${overallStats.compliancePct}%`} variant="info" />
      </div>

      {/* Model Lifecycle Visualization */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="mb-4">
          <div className="text-sm font-semibold text-slate-900">E-23 Model Lifecycle</div>
          {/* The six phases below are a condensed view. E-23 section D.2 names NINE
              components, so the strip is AVA's compression of them, not the guideline's own
              list — stated rather than implied, because a reader counting phases against the
              guideline would otherwise find three missing. */}
          <div className="text-[10px] text-slate-500">
            E-23 section D.2 names nine lifecycle components: {OSFI_E23_LIFECYCLE_COMPONENTS.join(', ')}.
            The six phases below are AVA's condensed view of them.
          </div>
        </div>
        <div className="relative">
          {/* Connection line */}
          <div className="absolute top-1/2 left-0 right-0 h-0.5 bg-gradient-to-r from-violet-200 via-emerald-200 to-slate-200 -translate-y-1/2 hidden md:block" />
          <div className="grid grid-cols-3 md:grid-cols-6 gap-3 relative">
            {lifecyclePhases.map((phase, idx) => (
              <div
                key={phase.key}
                className={`relative p-3 rounded-xl border-2 ${phase.bg} ${phase.border} text-center`}
              >
                <div className={`absolute -top-2 -left-2 w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold ${phase.bg} ${phase.color} border-2 ${phase.border}`}>
                  {idx + 1}
                </div>
                <div className={`w-8 h-8 mx-auto rounded-lg flex items-center justify-center ${phase.bg} mb-2`}>
                  <span className={`text-lg font-bold ${phase.color}`}>{phase.icon}</span>
                </div>
                <div className={`text-[11px] font-semibold ${phase.color}`}>{phase.name}</div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* The control list below is AVA's, and says so. E-23 enumerates outcomes and
          expectations, not numbered controls, and the product has stated the count as 26,
          15, 8 and "6 sections" in different files. One source of truth, imported. */}
      <p className="text-[10px] text-slate-500 leading-relaxed px-1">
        {OSFI_E23_CONTROL_DECOMPOSITION_IS_AVA}
      </p>

      {/* Filter bar */}
      <div className="flex items-center gap-4 bg-white/80 rounded-xl border border-slate-200/60 px-4 py-2.5">
        <span className="text-[11px] text-slate-500 font-medium">Filter by status:</span>
        <div className="flex items-center gap-2">
          {[
            { value: 'all', label: 'All' },
            { value: 'pass', label: 'Compliant' },
            { value: 'in-progress', label: 'In Progress' },
            { value: 'fail', label: 'Gaps' },
          ].map(opt => (
            <button
              key={opt.value}
              onClick={() => setFilterStatus(opt.value)}
              className={`text-[10px] px-2.5 py-1 rounded-lg transition-colors ${
                filterStatus === opt.value
                  ? 'bg-slate-800 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Control Categories */}
      {filteredCategories.map(category => {
        const isExpanded = expandedCategories.has(category.name);
        const stats = computeCategoryStats(category);
        const part = E23_PART_META[classifyCategory(category)];

        return (
          <div
            key={category.name}
            className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden"
          >
            {/* Category header */}
            <button
              onClick={() => toggleCategory(category.name)}
              className={`w-full px-5 py-3 flex items-center gap-4 hover:bg-slate-50/50 transition-colors ${
                isExpanded ? part.headerBg : ''
              }`}
            >
              <div
                className={`w-10 h-10 rounded-xl flex items-center justify-center ${part.chipBg}`}
                title={part.label}
              >
                <span className={`text-xl font-bold ${part.text}`}>
                  {part.badge}
                </span>
              </div>
              <div className="flex-1 text-left">
                <div className={`text-sm font-semibold ${part.title}`}>
                  {category.name}
                </div>
                <div className="text-[10px] text-slate-500">{stats.total} controls · {part.label}</div>
              </div>
              <div className="flex items-center gap-4">
                <div className="text-right">
                  <div className={`text-lg font-bold ${
                    stats.compliancePct >= 80 ? 'text-emerald-600' :
                    stats.compliancePct >= 50 ? 'text-amber-600' : 'text-rose-600'
                  }`}>{stats.compliancePct}%</div>
                  <div className="text-[9px] text-slate-500">{stats.passed}/{stats.total} compliant</div>
                </div>
                <Icon
                  name="chevron-down"
                  className={`w-5 h-5 text-slate-400 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                  strokeWidth={2}
                />
              </div>
            </button>

            {/* Controls list */}
            {isExpanded && (
              <div className="border-t border-slate-100 divide-y divide-slate-100">
                {category.controls.map(ctrl => {
                  const sm = statusMeta[ctrl.status];
                  return (
                    <div key={ctrl.id} className="px-5 py-3">
                      <div className="flex items-start gap-3">
                        {/* Status icon */}
                        <div className={`w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 ${sm.badge}`}>
                          <span className="text-[11px] font-bold">{sm.icon}</span>
                        </div>

                        {/* Control info */}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[11px] font-semibold text-slate-800">{ctrl.id}</span>
                            <span className="text-[11px] text-slate-700">{ctrl.label}</span>
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">
                              {ctrl.section}
                            </span>
                          </div>
                          <div className="flex items-center gap-4 mt-1 text-[10px]">
                            {ctrl.evidence && (
                              <span className="text-slate-500">
                                Evidence: <span className="text-slate-600">{ctrl.evidence}</span>
                              </span>
                            )}
                            {ctrl.owner && (
                              <span className="text-slate-500">
                                Owner: <span className="text-slate-600">{ctrl.owner}</span>
                              </span>
                            )}
                            {ctrl.dueDate && (
                              <span className="text-amber-600">
                                Due: {ctrl.dueDate}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      {/* Comparison to SR 26-2 */}
      <div className="bg-slate-50 rounded-xl border border-slate-200/60 p-5">
        <div className="text-sm font-semibold text-slate-900 mb-3">Comparison: OSFI E-23 vs US SR 26-2</div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="bg-white rounded-lg border border-slate-200 p-4">
            <div className="flex items-center gap-2 mb-3">
              <div className="w-8 h-8 rounded-lg bg-emerald-100 flex items-center justify-center">
                <span className="text-emerald-700 font-bold text-[11px]">E23</span>
              </div>
              <div>
                <div className="text-[12px] font-semibold text-slate-800">OSFI E-23 (Canada)</div>
                {/* Was "Effective Jan 2025" — a date OSFI does not publish. The two
                    instruments carry different KINDS of date and the labels now say which:
                    E-23 has a published effective date, SR 26-2 has only an issuance date. */}
                <div className="text-[10px] text-slate-500">Effective May 1, 2027</div>
              </div>
            </div>
            <ul className="space-y-1 text-[10px] text-slate-600">
              <li><span className="text-emerald-500">+</span> Covers <strong>all models</strong>, AI/ML in scope by definition</li>
              <li><span className="text-emerald-500">+</span> Enterprise-wide MRM framework required</li>
              <li><span className="text-emerald-500">+</span> Nine lifecycle components defined (D.2)</li>
              <li><span className="text-emerald-500">+</span> Board/senior management accountability</li>
              <li><span className="text-emerald-500">+</span> Proportionate to model risk rating</li>
            </ul>
            {/* The mirror image of the SR 26-2 note opposite, and the reason both modules
                exist: E-23's AI scope is the regulator's, SR 26-2's is AVA's. The SR 26-2
                disclaimer must not be copied onto this side of the table. */}
            <p className="text-[9px] text-slate-500 leading-relaxed mt-2 pt-2 border-t border-slate-100">
              {OSFI_E23_AI_SCOPE_IS_THE_REGULATORS}
            </p>
          </div>
          <div className="bg-white rounded-lg border border-slate-200 p-4">
            <div className="flex items-center gap-2 mb-3">
              <div className="w-8 h-8 rounded-lg bg-blue-100 flex items-center justify-center">
                <span className="text-blue-700 font-bold text-[11px]">SR</span>
              </div>
              <div>
                <div className="text-[12px] font-semibold text-slate-800">US SR 26-2</div>
                {/* Was "Effective Apr 2026". The letter publishes an ISSUANCE date and
                    nothing else — there is no effective or compliance date to show, so
                    the label now says which kind of date this is. */}
                <div className="text-[10px] text-slate-500">Issued Apr 17, 2026</div>
              </div>
            </div>
            {/* FACT-CHECKED 2026-10-23 against sr2602.htm AND its attachment SR2602a1.pdf; full
                record in ./sr26Provenance.ts. NOTE the fetch that matters is the ATTACHMENT — an
                SR letter's web page is only a cover note, and checking the .htm and stopping is
                what produced the refuted "never mentions AI" claim this file used to carry.
                Three of these five bullets were refuted by the letter:
                  - "Focused on AI/ML models" — it is the all-models MRM letter, and footnote 3
                    puts generative and agentic AI expressly OUT of scope.
                  - "Supersedes SR 11-7 for AI systems" — the supersession is unqualified, not
                    AI-scoped, and it omitted the second limb: SR 21-8 (2021) is superseded too.
                  - "Agent-specific considerations" — the letter contains none. Replaced with
                    the interagency fact, which is on the letter; the agent framing is now
                    attributed to AVA in the note below rather than to the agencies. */}
            <ul className="space-y-1 text-[10px] text-slate-600">
              <li><span className="text-blue-500">+</span> Covers <strong>all models</strong> (enterprise-wide MRM)</li>
              <li><span className="text-blue-500">+</span> Supersedes <strong>SR 11-7</strong> (2011) and <strong>SR 21-8</strong> (2021) in full</li>
              <li><span className="text-blue-500">+</span> Interagency: Federal Reserve, OCC and FDIC</li>
              <li><span className="text-blue-500">+</span> Effective challenge requirements</li>
              <li><span className="text-blue-500">+</span> Model inventory + validation pillars</li>
            </ul>
            {/* Neutral slate, not amber: the instrument is real and this is a factual
                attribution, not a severity. One source of truth, imported. */}
            <p className="text-[9px] text-slate-500 leading-relaxed mt-2 pt-2 border-t border-slate-100">
              {SR26_AI_SCOPE_IS_INFERENCE}
            </p>
          </div>
        </div>
        <div className="mt-4 p-3 bg-blue-50 rounded-lg border border-blue-100">
          <div className="text-[11px] font-semibold text-blue-800 mb-1">Cross-Border Compliance</div>
          {/* The closing clause read "though AI-specific requirements in SR 26-2 may need
              additional attention". SR 26-2 has no AI-specific requirements, so the clause is
              gone. "E-23's broader scope (all models)" went with it: both instruments are
              enterprise MRM frameworks over all model types, so neither has the broader model
              scope.

              SECOND CORRECTION, against AVA's interest: this block then said SR 26-2 "does not
              mention AI at all". That was read off the COVER NOTE (sr2602.htm). The guidance is
              the ATTACHMENT (SR2602a1.pdf) and its footnote 3 mentions AI in order to EXCLUDE
              generative and agentic AI from scope. The asymmetry with E-23 is therefore real and
              SHARPER than the silence claim made it: E-23 pulls AI/ML in by definition, SR 26-2
              carves the generative and agentic kind out by footnote. That is the difference a
              cross-border reader has to plan around, so it is stated rather than softened. */}
          <div className="text-[10px] text-blue-700 leading-relaxed">
            Organizations operating in both Canada and the US should map controls between E-23 and SR 26-2.
            Both are enterprise-wide model risk frameworks covering all model types, so compliance with
            E-23 provides a strong foundation for SR 26-2. The frameworks are not symmetric on AI, and they
            point in OPPOSITE directions: E-23 names AI/ML in its definition of "model" and carries
            AI-specific provisions, while SR 26-2 expressly places generative and agentic AI
            <strong> outside</strong> its scope at footnote 3. A control mapped from E-23's AI provisions
            therefore has no SR 26-2 clause to land on. AVA's own judgement, not either regulator's.
          </div>
        </div>
      </div>

      {/* E-23 Notable Requirements */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="text-sm font-semibold text-slate-900 mb-3">E-23 Notable Requirements</div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="p-3 bg-violet-50 rounded-lg border border-violet-200">
            <div className="text-[11px] font-semibold text-violet-800 mb-1">Enterprise Integration</div>
            <div className="text-[10px] text-violet-700">
              MRM must be integrated into overall enterprise risk management (ERM) framework, not siloed.
            </div>
          </div>
          <div className="p-3 bg-amber-50 rounded-lg border border-amber-200">
            {/* The appendix is real, but its heading is "Information tracking for models",
                not "Model Inventory" — the latter is a Key Term defined in A.4. */}
            <div className="text-[11px] font-semibold text-amber-800 mb-1">Appendix 1: Information tracking for models</div>
            <div className="text-[10px] text-amber-700">
              Minimum data to track per model: model ID, name, risk rating, owner, developer and origin,
              with further fields required for inventoried models.
            </div>
          </div>
          <div className="p-3 bg-cyan-50 rounded-lg border border-cyan-200">
            <div className="text-[11px] font-semibold text-cyan-800 mb-1">AI/ML Specific Risks</div>
            <div className="text-[10px] text-cyan-700">
              AI/ML provisions on explainability, model drift, autonomous decision making, autonomous
              re-parametrization and third-party models. A footnote adopts the OECD definition of an AI system.
            </div>
          </div>
        </div>
      </div>

      {/* Key dates, from the provenance module. Was a one-line footer asserting
          "Enterprise-wide Model Risk Management — Final September 2024, effective
          January 1, 2025": the 2017 guideline's title and two dates OSFI never published. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="text-sm font-semibold text-slate-900 mb-3">E-23 Timeline</div>
        <ul className="space-y-1.5">
          {OSFI_E23_KEY_DATES.map(d => (
            <li key={d.date} className="flex items-start gap-3 text-[10px]">
              <span className="font-mono font-semibold text-slate-700 w-20 flex-shrink-0">{d.date}</span>
              <span className="text-slate-600">{d.event}</span>
            </li>
          ))}
        </ul>
      </div>

      {/* Footer note */}
      <div className="text-[10px] text-slate-400 text-center">
        OSFI Guideline E-23 — Model Risk Management (2027). Published {OSFI_E23_VERIFIED_PUBLISHED},
        effective {OSFI_E23_VERIFIED_EFFECTIVE}. Applies to all Federally Regulated Financial
        Institutions (FRFIs) in Canada; pension plans are excluded.
      </div>
    </div>
  );

  // Hoisted so the embedded path can render it too. Dropping the badge when embedded left
  // this view sitting under ComplianceCenter's page-level provenance claim rather than its
  // own - a framework whose controls are seeded would inherit a Live header.
  const badge = controlsLive
    ? <LiveDataBadge source="AWS control evaluation" detail="Controls with an AWS auto-detect source evaluated live against CloudTrail, CloudWatch, Bedrock, Config, SageMaker, IAM, and Glue" />
    : <MockDataBadge integration="OSFI E-23 controls — control-plane backend (DynamoDB)" />;

  if (embedded) return (
    <div className="space-y-3">
      <div className="flex items-center justify-end">{badge}</div>
      {body}
    </div>
  );

  return (
    <GovernPageLayout
      title="OSFI E-23"
      description="OSFI Guideline E-23 — Model Risk Management (2027), Canada's model risk framework for FRFIs. Covers all models; AI/ML is in scope by the guideline's own definition of 'model'. Effective 1 May 2027."
      badge={badge}
    >
      {body}
    </GovernPageLayout>
  );
}

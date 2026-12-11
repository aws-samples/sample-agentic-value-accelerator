/**
 * EuAiActView — EU AI Act (Regulation 2024/1689) deep-dive compliance view.
 *
 * Comprehensive view showing:
 * - Risk Classification Pyramid (Prohibited -> High-Risk -> Limited -> Minimal)
 * - Organization's AI systems mapped to risk tiers
 * - Provider vs Deployer obligations matrix
 * - Conformity Assessment tracker (Art. 43) with timeline
 * - Article-by-article control status (Art. 9-15 High-Risk requirements)
 * - GPAI obligations section
 * - Application timeline (Art. 113 rollout, 2024-2028), derived from ./euAiActProvenance
 *
 * Backend-first design; falls back to mock data when offline.
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import GovernPageLayout from './GovernPageLayout';
import { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import StatCard from './StatCard';
import { Icon } from './icons';
import { COMPLIANCE_CENTER_FRAMEWORKS, MODEL_DETAILS } from './mockData';
import {
  EU_AI_ACT_AMENDMENT,
  EU_AI_ACT_APPLICATION_SCHEME,
  EU_AI_ACT_GENERAL_APPLICATION,
  EU_AI_ACT_HIGH_RISK_APPLICATION,
} from './euAiActProvenance';
import { checklistCompletenessPct } from './controlBasis';
import { useControlEvaluation, resolveVerdict } from './useControlEvaluation';
import GpaiModelCard from './compliance/GpaiModelCard';
import { ComplianceGapGuidanceCompact } from './compliance/ComplianceGapGuidance';

// The local `liveControlStatus` mapper this file used to carry is gone; see `resolveVerdict`
// in ./useControlEvaluation. It was typed against a `ControlEvaluation['status']` union that
// did not match the wire, so it type-checked while returning the raw strings 'partial',
// 'unknown' and 'error' into a four-member ControlStatus field.

// ───────────────────────────────────── Types ─────────────────────────────────────

type RiskTier = 'prohibited' | 'high-risk' | 'limited-risk' | 'minimal-risk';

interface AiSystem {
  id: string;
  name: string;
  description: string;
  tier: RiskTier;
  annexRef?: string;
  model?: string;
  status: 'compliant' | 'in-progress' | 'gap';
}

interface TimelineEvent {
  date: string;
  label: string;
  description: string;
  status: 'complete' | 'current' | 'upcoming';
}

interface ObligationItem {
  id: string;
  obligation: string;
  article: string;
  provider: boolean;
  deployer: boolean;
  status: 'pass' | 'in-progress' | 'not-started';
}

// ───────────────────────────────────── Risk Tier Meta ─────────────────────────────────────

const riskTierMeta: Record<RiskTier, { label: string; color: string; bgLight: string; border: string; description: string }> = {
  prohibited: {
    label: 'Prohibited',
    color: 'text-rose-700',
    bgLight: 'bg-rose-50',
    border: 'border-rose-200',
    description: 'AI practices banned under Art. 5 (manipulation, social scoring, real-time biometric ID for law enforcement except narrow exceptions)',
  },
  'high-risk': {
    label: 'High-Risk',
    color: 'text-amber-700',
    bgLight: 'bg-amber-50',
    border: 'border-amber-200',
    description: 'AI systems in Annex III areas (biometrics, critical infrastructure, education, employment, credit, law enforcement, migration, justice)',
  },
  'limited-risk': {
    label: 'Limited Risk',
    color: 'text-blue-700',
    bgLight: 'bg-blue-50',
    border: 'border-blue-200',
    description: 'AI with transparency obligations (chatbots, emotion recognition, deepfakes) — users must be informed they interact with AI',
  },
  'minimal-risk': {
    label: 'Minimal Risk',
    color: 'text-emerald-700',
    bgLight: 'bg-emerald-50',
    border: 'border-emerald-200',
    description: 'AI with no specific obligations (spam filters, AI in video games) — voluntary codes of conduct encouraged',
  },
};

const statusMeta: Record<string, { icon: string; badge: string; label: string }> = {
  pass: { icon: '', badge: 'bg-emerald-100 text-emerald-700', label: 'Conformant' },
  'in-progress': { icon: '!', badge: 'bg-amber-100 text-amber-700', label: 'In Progress' },
  fail: { icon: '', badge: 'bg-rose-100 text-rose-700', label: 'Gap' },
  'not-started': { icon: '', badge: 'bg-slate-100 text-slate-500', label: 'Not Started' },
  compliant: { icon: '', badge: 'bg-emerald-100 text-emerald-700', label: 'Compliant' },
  gap: { icon: '', badge: 'bg-rose-100 text-rose-700', label: 'Gap' },
};

// ───────────────────────────────────── Mock Data ─────────────────────────────────────

// Organization's AI systems classified by risk tier
const AI_SYSTEMS: AiSystem[] = [
  { id: 'sys-001', name: 'Credit Decisioning Agent', description: 'Automated credit scoring and loan approval recommendations', tier: 'high-risk', annexRef: 'Annex III(5)(b) — creditworthiness assessment', model: 'Claude Sonnet 4.5', status: 'compliant' },
  { id: 'sys-002', name: 'Fraud Detection Agent', description: 'Real-time transaction fraud scoring and investigation triage', tier: 'high-risk', annexRef: 'Annex III(5)(a) — financial services risk assessment', model: 'Claude Sonnet 4.5', status: 'compliant' },
  { id: 'sys-003', name: 'Trading Assistant', description: 'Trade rationale generation and market commentary', tier: 'high-risk', annexRef: 'Annex III(5)(c) — financial advice', model: 'Claude Opus 4.7', status: 'in-progress' },
  { id: 'sys-004', name: 'Customer Service Bot', description: 'Customer inquiry handling and FAQ routing', tier: 'limited-risk', annexRef: 'Art. 50 — chatbot transparency', model: 'Claude Haiku 4.5', status: 'in-progress' },
  { id: 'sys-005', name: 'Document Classification', description: 'Internal document categorization and routing', tier: 'minimal-risk', model: 'Claude Haiku 4.5', status: 'compliant' },
  { id: 'sys-006', name: 'KYC Document Extraction', description: 'Identity document parsing and verification support', tier: 'limited-risk', annexRef: 'Art. 50 — transparency to users', model: 'Claude Haiku 4.5', status: 'compliant' },
  { id: 'sys-007', name: 'Internal Ops Triage', description: 'Internal ticket classification and routing', tier: 'minimal-risk', model: 'Nova Pro', status: 'compliant' },
  { id: 'sys-008', name: 'Log Summarization', description: 'Operational log analysis and summarization', tier: 'minimal-risk', model: 'Nova Pro', status: 'compliant' },
];

// Provider vs Deployer obligations matrix
const OBLIGATIONS_MATRIX: ObligationItem[] = [
  { id: 'ob-01', obligation: 'Risk management system (Art. 9)', article: 'Art. 9', provider: true, deployer: false, status: 'pass' },
  { id: 'ob-02', obligation: 'Data governance requirements (Art. 10)', article: 'Art. 10', provider: true, deployer: false, status: 'pass' },
  { id: 'ob-03', obligation: 'Technical documentation (Art. 11, Annex IV)', article: 'Art. 11', provider: true, deployer: false, status: 'pass' },
  { id: 'ob-04', obligation: 'Record-keeping / automatic logging (Art. 12)', article: 'Art. 12', provider: true, deployer: true, status: 'pass' },
  { id: 'ob-05', obligation: 'Transparency to deployers (Art. 13)', article: 'Art. 13', provider: true, deployer: false, status: 'in-progress' },
  { id: 'ob-06', obligation: 'Human oversight measures (Art. 14)', article: 'Art. 14', provider: true, deployer: true, status: 'pass' },
  { id: 'ob-07', obligation: 'Accuracy, robustness, cybersecurity (Art. 15)', article: 'Art. 15', provider: true, deployer: false, status: 'pass' },
  { id: 'ob-08', obligation: 'Quality management system (Art. 17)', article: 'Art. 17', provider: true, deployer: false, status: 'in-progress' },
  { id: 'ob-09', obligation: 'Use per instructions, monitor, log (Art. 26)', article: 'Art. 26', provider: false, deployer: true, status: 'in-progress' },
  { id: 'ob-10', obligation: 'FRIA before deployment (Art. 27)', article: 'Art. 27', provider: false, deployer: true, status: 'in-progress' },
  { id: 'ob-11', obligation: 'Conformity assessment (Art. 43)', article: 'Art. 43', provider: true, deployer: false, status: 'in-progress' },
  { id: 'ob-12', obligation: 'EU declaration of conformity (Art. 47)', article: 'Art. 47', provider: true, deployer: false, status: 'not-started' },
  { id: 'ob-13', obligation: 'Register in EU database (Art. 49/71)', article: 'Art. 49', provider: true, deployer: true, status: 'not-started' },
  { id: 'ob-14', obligation: 'Serious incident reporting (Art. 73)', article: 'Art. 73', provider: true, deployer: true, status: 'in-progress' },
];

// EU AI Act APPLICATION timeline — Article 113, AS AMENDED by Reg. (EU) 2026/1744.
//
// DERIVED from ./euAiActProvenance.ts, not restated here. This file used to carry its own
// five-row copy of the scheme, and the copy is exactly what went wrong: it was correct when
// written and went stale on 2026-07-27, after which it still rendered a single 2027-08-02
// "Annex I Systems" row (the amendment replaced that with TWO dates keyed on Annex, and
// moved Annex I to 2028-08-02) and still described 2026-08-02 as "All Annex III high-risk AI
// system requirements apply" (the amendment deferred that whole obligation set to
// 2027-12-02). Deriving means the next amendment to the scheme reaches this view by editing
// one module, and a new tranche cannot be silently missing from the timeline.
//
// `status` is COMPUTED against the clock rather than hardcoded. The old array pinned
// `status: 'current'` on 2026-08-02, so the amber "you are here" marker would have stayed on
// that row for ever — including after 2027-12-02, when it would have been actively
// misleading about whether the high-risk regime had started.
const TODAY_ISO = new Date().toISOString().slice(0, 10);

/** Tranches already in application, chronologically. ISO dates compare lexicographically. */
const APPLIED_STAGES = EU_AI_ACT_APPLICATION_SCHEME.filter(d => d.date <= TODAY_ISO);

/** The most recent tranche to have taken effect, or null before the first one. */
const CURRENT_STAGE = APPLIED_STAGES.length > 0
  ? APPLIED_STAGES[APPLIED_STAGES.length - 1]
  : null;

/** The next tranche, or null once the scheme is fully in application. */
const NEXT_STAGE = EU_AI_ACT_APPLICATION_SCHEME.find(d => d.date > TODAY_ISO) ?? null;

const TIMELINE_EVENTS: TimelineEvent[] = EU_AI_ACT_APPLICATION_SCHEME.map(d => ({
  date: d.date,
  label: d.label,
  description: d.brief,
  status: d.date > TODAY_ISO
    ? 'upcoming'
    : d.date === CURRENT_STAGE?.date ? 'current' : 'complete',
}));

/** "2024-2028" — read off the scheme so it cannot say 2027 after a tranche moves to 2028. */
const TIMELINE_SPAN = TIMELINE_EVENTS.length > 0
  ? `${TIMELINE_EVENTS[0].date.slice(0, 4)}-${TIMELINE_EVENTS[TIMELINE_EVENTS.length - 1].date.slice(0, 4)}`
  : '';

// Conformity assessment milestones — AVA'S OWN INTERNAL PROGRAMME TARGETS, NOT STATUTORY
// DATES. Nothing in Article 113 or Article 43 sets any of the dates below.
//
// WHY THEY ARE LEFT EXACTLY AS THEY ARE. They appear to have been calendared against the
// assumption that the Annex III high-risk obligations went live on 2026-08-02. THAT IS AN
// INFERENCE FROM THE CLUSTERING, not a documented fact: the two completed steps fall in
// the five months before that date (2026-03-15, 2026-04-01) and all four open ones in the
// four months after it (2026-09-01, 2026-10-01, 2026-11-01, 2026-12-01), with none more
// than four months away from it in either direction. Reg. (EU) 2026/1744 replaced
// Art. 113's point (c) and moved that obligation set to 2027-12-02 — SIXTEEN MONTHS LATER
// — so whatever they were keyed to, the statutory date nearest them has moved.
//
// Re-dating them would be INVENTING A SCHEDULE. There is no measured source for when a
// customer's compliance team intends to finish a quality management system, and picking
// 2027-dated equivalents would manufacture a plan nobody agreed to and render it as fact.
// So the dates stand, and the SURFACE states what they are and what moved underneath them
// (see the note rendered in the Conformity Assessment card). The statutory anchor in that
// note is imported from ./euAiActProvenance, so it tracks the next amendment instead of
// becoming a third stale copy.
//
// If real programme dates are ever supplied, they belong in the backend operations store
// with an owner and a revision, not in a literal here.
const CONFORMITY_MILESTONES = [
  { step: 'Risk Classification', status: 'complete' as const, date: '2026-03-15', owner: 'RAI Council' },
  { step: 'Technical Documentation (Annex IV)', status: 'complete' as const, date: '2026-04-01', owner: 'ML Platform' },
  { step: 'Quality Management System (Art. 17)', status: 'in-progress' as const, dueDate: '2026-09-01', owner: 'Compliance' },
  { step: 'Internal Conformity Assessment', status: 'in-progress' as const, dueDate: '2026-10-01', owner: 'Compliance' },
  { step: 'EU Declaration of Conformity (Art. 47)', status: 'not-started' as const, dueDate: '2026-11-01', owner: 'Legal' },
  { step: 'EU Database Registration (Art. 49/71)', status: 'not-started' as const, dueDate: '2026-12-01', owner: 'Compliance' },
];

// ───────────────────────────────────── Component ─────────────────────────────────────

interface EuAiActViewProps {
  embedded?: boolean;
  onNavigateToProgram?: () => void;
}

export default function EuAiActView({ embedded = false, onNavigateToProgram }: EuAiActViewProps = {}) {
  const [selectedTier, setSelectedTier] = useState<RiskTier | 'all'>('all');
  const [showGpaiCards, setShowGpaiCards] = useState(false);

  // Get the EU AI Act framework from COMPLIANCE_CENTER_FRAMEWORKS
  const euAiActFramework = useMemo(() => {
    return COMPLIANCE_CENTER_FRAMEWORKS.find(fw => fw.id === 'eu-ai-act');
  }, []);

  // All controls flattened for live evaluation — only those with an
  // autoDetectSource are actually sent to the backend by the hook.
  const frameworkControls = useMemo(
    () => euAiActFramework?.categories.flatMap(c => c.controls) ?? [],
    [euAiActFramework],
  );

  // Live control evaluation against CloudTrail/CloudWatch/Bedrock/Config/
  // SageMaker/IAM/Glue. Degrades gracefully to static data when unavailable.
  const { evaluations: liveEvaluations, live: controlsLive } = useControlEvaluation({
    controls: frameworkControls,
    skip: !euAiActFramework,
  });

  // Categories with live status overlaid onto controls that returned a live
  // evaluation. When the eval isn't live we keep the static framework data.
  const liveCategories = useMemo(() => {
    const cats = euAiActFramework?.categories ?? [];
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
  }, [euAiActFramework, controlsLive, liveEvaluations]);

  // Compute stats from the (live-overlaid) framework controls
  const stats = useMemo(() => {
    // `conformancePct: null`, not 0, on the no-framework path too. A framework this view
    // cannot find is an unanswered question, not an estate that scored zero — and the two
    // render identically if both are spelled `0`.
    if (!euAiActFramework) return { total: 0, passed: 0, inProgress: 0, failed: 0, conformancePct: null };
    const allControls = liveCategories.flatMap(c => c.controls);
    const total = allControls.length;
    const passed = allControls.filter(c => c.status === 'pass').length;
    const inProgress = allControls.filter(c => c.status === 'in-progress').length;
    const failed = allControls.filter(c => c.status === 'fail').length;
    const notStarted = allControls.filter(c => c.status === 'not-started').length;
    // NULLABLE via the shared helper, which returns null when nothing was assessed. The
    // inline `applicable > 0 ? ... : 0` this replaced put a confident 0% on the tile for a
    // catalog nobody had looked at — indistinguishable from "every assessed control
    // failed", the strongest failure claim available. Since the seeded statuses all became
    // `'not-started'` the null arm is the COMMON case: a verdict reaches these controls
    // only from a live AWS evaluator above.
    const conformancePct = checklistCompletenessPct(passed, total, notStarted);
    return { total, passed, inProgress, failed, conformancePct };
  }, [euAiActFramework, liveCategories]);

  // Count systems by tier
  const systemsByTier = useMemo(() => {
    const counts: Record<RiskTier, number> = { prohibited: 0, 'high-risk': 0, 'limited-risk': 0, 'minimal-risk': 0 };
    AI_SYSTEMS.forEach(sys => { counts[sys.tier]++; });
    return counts;
  }, []);

  // Filter systems by selected tier
  const filteredSystems = useMemo(() => {
    if (selectedTier === 'all') return AI_SYSTEMS;
    return AI_SYSTEMS.filter(sys => sys.tier === selectedTier);
  }, [selectedTier]);

  // Get GPAI model info from MODEL_DETAILS
  const gpaiModels = useMemo(() => {
    return Object.values(MODEL_DETAILS).filter(m =>
      m.attestation?.euAiAct?.classification?.includes('High risk') ||
      m.id?.includes('claude') || m.id?.includes('opus') || m.id?.includes('sonnet')
    ).slice(0, 3);
  }, []);

  const body = (
    <div className="space-y-6">
      {/* Program Builder Link */}
      {onNavigateToProgram && (
        <div className="flex items-center justify-between bg-violet-50 rounded-xl border border-violet-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <Icon name="clipboard-document-list" className="w-4 h-4 text-violet-600" />
            <span className="text-sm text-violet-800">Track EU AI Act controls in your governance program</span>
          </div>
          <button
            onClick={onNavigateToProgram}
            className="text-xs font-medium px-3 py-1.5 bg-violet-600 text-white rounded-lg hover:bg-violet-700 transition-colors"
          >
            Add to Program →
          </button>
        </div>
      )}

      {/* KPI Stats */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <StatCard label="Total Controls" value={stats.total} />
        <StatCard label="Conformant" value={stats.passed} variant="success" />
        <StatCard label="In Progress" value={stats.inProgress} variant="warning" />
        <StatCard label="Gaps" value={stats.failed} variant={stats.failed > 0 ? 'danger' : 'muted'} />
        {/* `=== null` FIRST, before any numeric branch. `null` is not a small number here:
            `${null}%` prints the literal "null%", and the `: 0` fallback this replaced
            printed a confident blue 0%. A measured 0 still prints `0%` in the info variant
            — only the unmeasured case becomes a dash, and the `sub` swaps with it so the
            disclosure matches whichever arm rendered ("excl. not started" is meaningless
            when the exclusion consumed the whole denominator). */}
        <StatCard
          label="Conformance"
          value={
            stats.conformancePct === null
              ? (
                <span
                  className="text-slate-400"
                  title={`0 of ${stats.total} controls assessed — nothing to score. Not assessed is not the same as failing.`}
                >
                  —
                </span>
              )
              : `${stats.conformancePct}%`
          }
          variant={stats.conformancePct === null ? 'muted' : 'info'}
          sub={stats.conformancePct === null ? `0 of ${stats.total} assessed` : 'excl. not started'}
        />
      </div>

      {/* Risk Classification Pyramid — Hero Visual */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Risk Classification Pyramid</h2>
            <p className="text-[10px] text-slate-500 mt-0.5">EU AI Act risk-based approach — systems classified by potential harm</p>
          </div>
          <select
            value={selectedTier}
            onChange={e => setSelectedTier(e.target.value as RiskTier | 'all')}
            className="text-[10px] border border-slate-200 rounded px-2 py-1 text-slate-600"
            aria-label="Filter by risk tier"
          >
            <option value="all">All tiers</option>
            <option value="prohibited">Prohibited</option>
            <option value="high-risk">High-Risk</option>
            <option value="limited-risk">Limited Risk</option>
            <option value="minimal-risk">Minimal Risk</option>
          </select>
        </div>

        {/* Pyramid Visualization */}
        <div className="flex flex-col items-center py-6">
          {/* Tier 1: Prohibited (narrowest) */}
          <button
            onClick={() => setSelectedTier(selectedTier === 'prohibited' ? 'all' : 'prohibited')}
            className={`w-[30%] py-2.5 rounded-t-lg border-2 transition-all ${
              selectedTier === 'prohibited' || selectedTier === 'all'
                ? 'bg-rose-100 border-rose-300 shadow-md'
                : 'bg-rose-50/50 border-rose-200/50'
            }`}
          >
            <div className="text-[11px] font-bold text-rose-700">PROHIBITED</div>
            <div className="text-[9px] text-rose-600">Art. 5</div>
            <div className="text-[10px] font-semibold text-rose-800 mt-0.5">{systemsByTier.prohibited} systems</div>
          </button>

          {/* Tier 2: High-Risk */}
          <button
            onClick={() => setSelectedTier(selectedTier === 'high-risk' ? 'all' : 'high-risk')}
            className={`w-[50%] py-2.5 border-x-2 border-b-2 transition-all ${
              selectedTier === 'high-risk' || selectedTier === 'all'
                ? 'bg-amber-100 border-amber-300 shadow-md'
                : 'bg-amber-50/50 border-amber-200/50'
            }`}
          >
            <div className="text-[11px] font-bold text-amber-700">HIGH-RISK</div>
            <div className="text-[9px] text-amber-600">Annex III + Annex I</div>
            <div className="text-[10px] font-semibold text-amber-800 mt-0.5">{systemsByTier['high-risk']} systems</div>
          </button>

          {/* Tier 3: Limited Risk */}
          <button
            onClick={() => setSelectedTier(selectedTier === 'limited-risk' ? 'all' : 'limited-risk')}
            className={`w-[70%] py-2.5 border-x-2 border-b-2 transition-all ${
              selectedTier === 'limited-risk' || selectedTier === 'all'
                ? 'bg-blue-100 border-blue-300 shadow-md'
                : 'bg-blue-50/50 border-blue-200/50'
            }`}
          >
            <div className="text-[11px] font-bold text-blue-700">LIMITED RISK</div>
            <div className="text-[9px] text-blue-600">Art. 50 Transparency</div>
            <div className="text-[10px] font-semibold text-blue-800 mt-0.5">{systemsByTier['limited-risk']} systems</div>
          </button>

          {/* Tier 4: Minimal Risk (widest) */}
          <button
            onClick={() => setSelectedTier(selectedTier === 'minimal-risk' ? 'all' : 'minimal-risk')}
            className={`w-[90%] py-2.5 border-x-2 border-b-2 rounded-b-lg transition-all ${
              selectedTier === 'minimal-risk' || selectedTier === 'all'
                ? 'bg-emerald-100 border-emerald-300 shadow-md'
                : 'bg-emerald-50/50 border-emerald-200/50'
            }`}
          >
            <div className="text-[11px] font-bold text-emerald-700">MINIMAL RISK</div>
            <div className="text-[9px] text-emerald-600">Voluntary codes</div>
            <div className="text-[10px] font-semibold text-emerald-800 mt-0.5">{systemsByTier['minimal-risk']} systems</div>
          </button>
        </div>

        {/* Selected Tier Description */}
        {selectedTier !== 'all' && (
          <div className={`mt-4 p-3 rounded-lg ${riskTierMeta[selectedTier].bgLight} ${riskTierMeta[selectedTier].border} border`}>
            <div className={`text-[11px] font-semibold ${riskTierMeta[selectedTier].color}`}>{riskTierMeta[selectedTier].label}</div>
            <div className="text-[10px] text-slate-600 mt-0.5">{riskTierMeta[selectedTier].description}</div>
          </div>
        )}
      </div>

      {/* AI Systems by Risk Tier */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-2.5 border-b border-slate-100 flex items-center justify-between">
          <div className="text-sm font-semibold text-slate-900">AI Systems Classification</div>
          <div className="text-[10px] text-slate-500">{filteredSystems.length} systems</div>
        </div>
        <div className="divide-y divide-slate-100">
          {filteredSystems.map(sys => {
            const tierMeta = riskTierMeta[sys.tier];
            const statusM = statusMeta[sys.status];
            return (
              <div key={sys.id} className="px-5 py-3 flex items-center gap-4">
                <span className={`text-[9px] font-semibold px-2 py-1 rounded ${tierMeta.bgLight} ${tierMeta.color} ${tierMeta.border} border`}>
                  {tierMeta.label}
                </span>
                <div className="flex-1 min-w-0">
                  <div className="text-[11px] font-semibold text-slate-800 truncate">{sys.name}</div>
                  <div className="text-[10px] text-slate-500 truncate">{sys.description}</div>
                  {sys.annexRef && <div className="text-[9px] text-slate-400 mt-0.5">{sys.annexRef}</div>}
                </div>
                <div className="text-right flex-shrink-0">
                  <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${statusM.badge}`}>{statusM.label}</span>
                  {sys.model && <div className="text-[9px] text-slate-400 mt-0.5">{sys.model}</div>}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Provider vs Deployer Obligations Matrix */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-2.5 border-b border-slate-100">
          <div className="text-sm font-semibold text-slate-900">Provider vs Deployer Obligations</div>
          <div className="text-[10px] text-slate-500 mt-0.5">High-Risk AI obligations mapped by responsible party (you may be both)</div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[11px]">
            <thead className="bg-slate-50">
              <tr>
                <th className="px-4 py-2 text-left font-semibold text-slate-700">Obligation</th>
                <th className="px-4 py-2 text-center font-semibold text-slate-700 w-20">Article</th>
                <th className="px-4 py-2 text-center font-semibold text-slate-700 w-24">Provider</th>
                <th className="px-4 py-2 text-center font-semibold text-slate-700 w-24">Deployer</th>
                <th className="px-4 py-2 text-center font-semibold text-slate-700 w-24">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {OBLIGATIONS_MATRIX.map(ob => {
                const statusM = statusMeta[ob.status];
                return (
                  <tr key={ob.id} className="hover:bg-slate-50/50">
                    <td className="px-4 py-2 text-slate-700">{ob.obligation}</td>
                    <td className="px-4 py-2 text-center text-slate-500">{ob.article}</td>
                    <td className="px-4 py-2 text-center">
                      {ob.provider ? (
                        <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-violet-100 text-violet-700 text-[10px] font-bold">P</span>
                      ) : (
                        <span className="text-slate-300">-</span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-center">
                      {ob.deployer ? (
                        <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-sky-100 text-sky-700 text-[10px] font-bold">D</span>
                      ) : (
                        <span className="text-slate-300">-</span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-center">
                      <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${statusM.badge}`}>{statusM.label}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="px-5 py-2 bg-slate-50 border-t border-slate-100 flex items-center gap-4 text-[10px] text-slate-500">
          <span className="flex items-center gap-1">
            <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-violet-100 text-violet-700 text-[9px] font-bold">P</span>
            Provider (develops/places AI on market)
          </span>
          <span className="flex items-center gap-1">
            <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-sky-100 text-sky-700 text-[9px] font-bold">D</span>
            Deployer (uses AI under own authority)
          </span>
        </div>
      </div>

      {/* Conformity Assessment Tracker (Art. 43) */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-2.5 border-b border-slate-100">
          <div className="flex items-center justify-between gap-3">
            <div className="text-sm font-semibold text-slate-900">Conformity Assessment (Art. 43)</div>
            <MockDataBadge integration="Internal programme plan — not sourced from a system of record" />
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">Internal conformity assessment for Annex III high-risk systems (self-certification per Art. 43(2))</div>
          {/*
            The milestones below are INTERNAL TARGETS, and the statutory date they were
            planned against has moved. Saying so is the whole point: a viewer who reads
            "Due: 2026-12-01" next to an EU AI Act heading will read it as a regulatory
            deadline. The statutory date is imported, never typed, so this note cannot
            drift from EU_AI_ACT_HIGH_RISK_APPLICATION.
          */}
          <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-50 border border-amber-200/70 px-2.5 py-1.5">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-px" />
            <div className="text-[10px] text-amber-800 leading-snug">
              <span className="font-semibold">Internal programme targets, not statutory deadlines.</span>{' '}
              Article 43 sets no dates. These were calendared against an assumed
              Annex III high-risk go-live of {EU_AI_ACT_GENERAL_APPLICATION}; Regulation (EU) 2026/1744
              replaced Article 113(3), point (c), and moved those obligations to{' '}
              <span className="font-semibold">{EU_AI_ACT_HIGH_RISK_APPLICATION.annexIII}</span>{' '}
              for Annex III systems (and {EU_AI_ACT_HIGH_RISK_APPLICATION.annexI} for Annex I).
              The target dates below have not been re-planned against the new date.
            </div>
          </div>
        </div>
        <div className="p-5">
          <div className="relative">
            {/* Timeline line */}
            <div className="absolute left-3 top-3 bottom-3 w-0.5 bg-slate-200" />

            <div className="space-y-4">
              {CONFORMITY_MILESTONES.map((m, idx) => {
                const isComplete = m.status === 'complete';
                const isInProgress = m.status === 'in-progress';
                return (
                  <div key={idx} className="relative flex items-start gap-4 pl-8">
                    {/* Timeline dot */}
                    <div className={`absolute left-0 w-6 h-6 rounded-full flex items-center justify-center ${
                      isComplete ? 'bg-emerald-100 border-2 border-emerald-400' :
                      isInProgress ? 'bg-amber-100 border-2 border-amber-400 animate-pulse' :
                      'bg-slate-100 border-2 border-slate-300'
                    }`}>
                      {isComplete && <span className="text-emerald-600 text-[10px]">&#10003;</span>}
                      {isInProgress && <span className="text-amber-600 text-[10px]">!</span>}
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-semibold text-slate-800">{m.step}</span>
                        <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                          isComplete ? 'bg-emerald-100 text-emerald-700' :
                          isInProgress ? 'bg-amber-100 text-amber-700' :
                          'bg-slate-100 text-slate-500'
                        }`}>
                          {isComplete ? 'Complete' : isInProgress ? 'In Progress' : 'Not Started'}
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">
                        {m.date ? `Completed: ${m.date}` : `Due: ${m.dueDate}`} | Owner: {m.owner}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Article-by-Article Control Status (from framework data) */}
      {euAiActFramework && (
        <>
          {liveCategories.map(cat => (
            <div key={cat.name} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="px-5 py-2.5 border-b border-slate-100 text-sm font-semibold text-slate-900">{cat.name}</div>
              <div className="divide-y divide-slate-100">
                {cat.controls.map(ctrl => {
                  const sm = statusMeta[ctrl.status] ?? statusMeta['not-started'];
                  return (
                    <div key={ctrl.id} className="px-5 py-3 flex items-center gap-3">
                      <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded ${sm.badge}`}>{sm.label}</span>
                      <div className="flex-1">
                        <div className="text-[11px] font-semibold text-slate-800">{ctrl.id} | {ctrl.label}</div>
                        <div className="text-[10px] text-slate-400">{ctrl.section}{ctrl.owner ? ` | Owner: ${ctrl.owner}` : ''}</div>
                        {ctrl.evidence && ctrl.evidence !== '' && <div className="text-[9px] text-slate-400 mt-0.5">Evidence: {ctrl.evidence}</div>}
                      </div>
                      {ctrl.dueDate && <div className="text-[9px] text-amber-600">Due: {ctrl.dueDate}</div>}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </>
      )}

      {/* GPAI Obligations Section */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-2.5 border-b border-slate-100 flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold text-slate-900">GPAI Model Obligations (Art. 51-55)</div>
            <div className="text-[10px] text-slate-500 mt-0.5">General-Purpose AI model requirements — applies to foundation model providers; deployers rely on provider compliance</div>
          </div>
          <button
            onClick={() => setShowGpaiCards(true)}
            className="px-3 py-1.5 rounded-lg bg-amber-100 text-amber-700 text-xs font-medium hover:bg-amber-200 transition-colors flex items-center gap-1.5"
          >
            <Icon name="document-text" className="w-3.5 h-3.5" />
            View Model Cards
          </button>
        </div>
        <div className="p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-3 rounded-lg bg-violet-50 border border-violet-200">
              <div className="text-[11px] font-semibold text-violet-800">Standard GPAI (Art. 53)</div>
              <ul className="mt-2 space-y-1.5 text-[10px] text-violet-700">
                <li className="flex items-start gap-2"><span className="text-emerald-600">&#10003;</span> Technical documentation maintained</li>
                <li className="flex items-start gap-2"><span className="text-emerald-600">&#10003;</span> Info provided to downstream deployers</li>
                <li className="flex items-start gap-2"><span className="text-emerald-600">&#10003;</span> Copyright policy in place</li>
                <li className="flex items-start gap-2"><span className="text-amber-600">!</span> Training-content summary (awaiting provider)</li>
              </ul>
            </div>
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200">
              <div className="text-[11px] font-semibold text-rose-800">Systemic Risk GPAI (Art. 55)</div>
              <div className="text-[9px] text-rose-600 mb-2">&gt;10^25 FLOPs presumption threshold</div>
              <ul className="mt-2 space-y-1.5 text-[10px] text-rose-700">
                <li className="flex items-start gap-2"><span className="text-amber-600">!</span> Adversarial evaluation (red-team WIP)</li>
                <li className="flex items-start gap-2"><span className="text-amber-600">!</span> Serious incident reporting process</li>
                <li className="flex items-start gap-2"><span className="text-emerald-600">&#10003;</span> Cybersecurity protections</li>
              </ul>
            </div>
          </div>

          {/* GPAI Model Cards Summary */}
          <div className="p-4 rounded-xl bg-gradient-to-br from-amber-50 to-orange-50 border border-amber-200">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Icon name="document-text" className="w-4 h-4 text-amber-600" />
                <span className="text-xs font-semibold text-amber-800">GPAI Model Transparency Cards (Art. 53)</span>
              </div>
              {/* These pills used to read "3 Complete / 2 Partial / 1 Systemic Risk",
                  hardcoded from a GPAI_MODELS_REGISTRY fixture that has since been
                  DELETED - its "1 Systemic Risk" asserted an Article 51 determination
                  about a named vendor model that nobody had made. The modal this button
                  opens now reads SageMaker model-cards live and reports 0 cards against
                  123 models in scope, so leaving these would have put a confident
                  3/2/1 on the button and a measured 0% behind it.

                  Deliberately NOT replaced with a live count here: that would duplicate
                  the modal's own read on a button label, and this view does not fetch it.
                  The modal is where the measurement belongs. */}
              <span className="text-[9px] text-slate-500">
                card inventory read live inside
              </span>
            </div>
            <p className="text-[10px] text-amber-700 mb-3">
              Article 53 requires GPAI model providers to maintain transparency documentation including training data summaries,
              capabilities, limitations, evaluation results, and risk mitigations. Models exceeding 10^25 FLOPs have additional
              obligations under Article 51 (systemic risk).
            </p>
            <button
              onClick={() => setShowGpaiCards(true)}
              className="w-full py-2 rounded-lg bg-amber-600 text-white text-xs font-medium hover:bg-amber-700 transition-colors flex items-center justify-center gap-2"
            >
              <Icon name="document-text" className="w-4 h-4" />
              Open GPAI Model Card Registry
            </button>
          </div>

          {/* GPAI Models in Use */}
          <div className="mt-4">
            <div className="text-[11px] font-semibold text-slate-700 mb-2">Foundation Models in Use</div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {gpaiModels.map(m => (
                <div key={m.id} className="p-2 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-[11px] font-semibold text-slate-800">{m.osfiInventory.modelName}</div>
                  <div className="text-[9px] text-slate-500">
                    {m.attestation?.euAiAct?.classification || 'Classification pending'}
                  </div>
                  <div className={`text-[9px] mt-1 flex items-center gap-1 ${m.attestation?.euAiAct?.documented ? 'text-emerald-600' : 'text-amber-600'}`}>
                    {m.attestation?.euAiAct?.documented ? (
                      <><Icon name="check" className="w-3 h-3" />Documented</>
                    ) : (
                      <><Icon name="exclamation-triangle" className="w-3 h-3" />Documentation pending</>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Effective Dates Timeline */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-2.5 border-b border-slate-100">
          <div className="text-sm font-semibold text-slate-900">EU AI Act Rollout Timeline</div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            Phased implementation {TIMELINE_SPAN} — Art. 113 as amended by Reg. (EU) 2026/1744
          </div>
        </div>
        <div className="p-5">
          <div className="flex items-center overflow-x-auto pb-2">
            {TIMELINE_EVENTS.map((evt, idx) => {
              const isComplete = evt.status === 'complete';
              const isCurrent = evt.status === 'current';
              return (
                <div key={idx} className="flex items-center">
                  {/* Event */}
                  <div className="flex flex-col items-center min-w-[140px]">
                    <div className={`w-4 h-4 rounded-full ${
                      isComplete ? 'bg-emerald-500' :
                      isCurrent ? 'bg-amber-500 animate-pulse' :
                      'bg-slate-300'
                    }`} />
                    <div className={`text-[10px] font-semibold mt-2 ${
                      isComplete ? 'text-emerald-700' :
                      isCurrent ? 'text-amber-700' :
                      'text-slate-500'
                    }`}>{evt.date}</div>
                    <div className="text-[10px] font-semibold text-slate-800 mt-1 text-center">{evt.label}</div>
                    <div className="text-[9px] text-slate-500 text-center mt-0.5 max-w-[130px]">{evt.description}</div>
                  </div>
                  {/* Connector line */}
                  {idx < TIMELINE_EVENTS.length - 1 && (
                    <div className={`h-0.5 w-8 ${
                      isComplete && TIMELINE_EVENTS[idx + 1].status !== 'upcoming' ? 'bg-emerald-400' : 'bg-slate-200'
                    }`} />
                  )}
                </div>
              );
            })}
          </div>

          {/* Current Status Callout — derived from the scheme, never asserted.
              This block previously read "Current Phase: High-Risk AI Systems / As of
              August 2, 2026, all Annex III high-risk AI system requirements apply." Both
              sentences were superseded on 2026-07-27: Reg. (EU) 2026/1744 replaced Art.
              113's point (c) and deferred Chapter III Sections 1-3 to 2027-12-02 (Annex
              III) and 2028-08-02 (Annex I). Telling a customer their high-risk conformity
              assessment was already due would be the most costly single claim on this
              page, so the phase and the next deadline are now read off the scheme. */}
          <div className="mt-4 p-3 rounded-lg bg-amber-50 border border-amber-200">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
              <span className="text-[11px] font-semibold text-amber-800">
                {CURRENT_STAGE
                  ? `Current Phase: ${CURRENT_STAGE.label}`
                  : 'No tranche of the Regulation is in application yet'}
              </span>
            </div>
            <div className="text-[10px] text-amber-700 mt-1">
              {CURRENT_STAGE
                ? `${CURRENT_STAGE.scope} (${CURRENT_STAGE.article}, from ${CURRENT_STAGE.date}.)`
                : 'The earliest date in the Article 113 scheme is still in the future.'}
              {NEXT_STAGE && (
                <>
                  {' '}Next: {NEXT_STAGE.label} from {NEXT_STAGE.date} ({NEXT_STAGE.article}).
                  {NEXT_STAGE.highRiskRoute
                    && ` Scoped to systems classified as high-risk pursuant to ${NEXT_STAGE.highRiskRoute.classifiedUnder} and ${NEXT_STAGE.highRiskRoute.annex}.`}
                </>
              )}
            </div>
            <div className="text-[9px] text-amber-600 mt-1.5">
              Article 113 as amended by {EU_AI_ACT_AMENDMENT.title.split(' amending ')[0]}
              {' '}({EU_AI_ACT_AMENDMENT.ojReference}), in force {EU_AI_ACT_AMENDMENT.entryIntoForce}.
              {!EU_AI_ACT_AMENDMENT.consolidatedVersionAvailable
                && ' No consolidated text of Regulation (EU) 2024/1689 is published, so the amendment is applied by hand from the authentic text of both regulations.'}
            </div>
          </div>
        </div>
      </div>

      {/* Beyond the Platform - Organizational Actions */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <Icon name="clipboard-document-list" className="w-4 h-4 text-violet-600" strokeWidth={2} />
            <span className="text-sm font-semibold text-slate-800">EU AI Act: Organizational Actions Required</span>
          </div>
          <Link
            to="/govern/compliance?tab=gap-guidance"
            className="text-[10px] text-violet-600 hover:text-violet-700 font-medium flex items-center gap-1"
          >
            View All Gaps
            <Icon name="arrow-right" className="w-3 h-3" />
          </Link>
        </div>
        <p className="text-[10px] text-slate-500 mb-3">
          The platform automates technical controls, but these EU AI Act requirements need organizational processes and external actions.
        </p>
        <ComplianceGapGuidanceCompact framework="EU AI Act" />
      </div>

      {/* Footnote */}
      <p className="text-[10px] text-slate-400">
        Reference: Regulation (EU) 2024/1689 of the European Parliament and of the Council — EU AI Act.
        Control statuses are illustrative pending integration with a compliance management backend.
      </p>

      {/* GPAI Model Cards Modal */}
      {showGpaiCards && (
        <div className="fixed inset-0 z-50 overflow-y-auto">
          <div className="flex min-h-full items-center justify-center p-4">
            <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={() => setShowGpaiCards(false)} />
            <div className="relative w-full max-w-5xl max-h-[90vh] overflow-y-auto bg-white rounded-2xl shadow-xl">
              <GpaiModelCard embedded onClose={() => setShowGpaiCards(false)} />
            </div>
          </div>
        </div>
      )}
    </div>
  );

  // Hoisted so the embedded path can render it too. Dropping the badge when embedded left
  // this view sitting under ComplianceCenter's page-level provenance claim rather than its
  // own - a framework whose controls are seeded would inherit a Live header.
  const badge = controlsLive
    ? <LiveDataBadge source="AWS control evaluation" detail="Controls with an AWS auto-detect source evaluated live against CloudTrail, CloudWatch, Bedrock, Config, SageMaker, IAM, and Glue" />
    : <MockDataBadge integration="EU AI Act mapping — control-plane backend (DynamoDB)" />;

  if (embedded) return (
    <div className="space-y-3">
      <div className="flex items-center justify-end">{badge}</div>
      {body}
    </div>
  );

  return (
    <GovernPageLayout
      title="EU AI Act (Regulation 2024/1689)"
      description="Risk-based AI regulation with obligations for High-Risk AI systems and General-Purpose AI models. Phased implementation 2024-2027."
      badge={badge}
    >
      {body}
    </GovernPageLayout>
  );
}

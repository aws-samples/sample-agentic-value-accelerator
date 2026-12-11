/**
 * SecurityPolicyTemplates - Pre-built security policy templates for AI agents
 *
 * Provides reusable, FSI-focused security policy templates that define:
 * - Guardrail configurations (content filters, PII handling, denied topics)
 * - Logging requirements
 * - Human-in-the-loop (HITL) requirements
 * - Data access restrictions
 * - Allowed tool categories
 *
 * Similar to Microsoft Agent365's policy template functionality.
 *
 * ────────────────────────────────────────────────────────────────────────────────
 * THIS PAGE IS A CATALOGUE. IT WRITES NOTHING.
 * ────────────────────────────────────────────────────────────────────────────────
 *
 * Three buttons used to claim otherwise:
 *
 *  - "Apply" ran `handleApplyToAgent`, which showed a green-ticked toast reading
 *    `Applied "FSI Strict" policy to Prototype Agent` — past tense, success-styled —
 *    and closed the drawer. There was no API call of any kind. The drawer promised
 *    "This will apply all guardrail, logging, HITL, data access, and tool
 *    configurations…" and the page header promised to "enforce guardrails, logging,
 *    and access controls in one click".
 *  - "Customize" / "Create Variant" collected a template name and description, then
 *    toasted "Opening editor…" and discarded the input.
 *  - "Create Custom" toasted "Opening custom policy template editor…" and opened
 *    nothing at all.
 *
 * DECISION: Apply is KEPT and gated behind an explicit two-step demo confirmation
 * (the house pattern from `safety/IncidentPlaybooks.tsx`), because the apply workflow
 * is this page's reason to exist and a gated affordance still demonstrates it. The
 * result is now a neutral, present-tense preview of what a real apply WOULD change,
 * with links to the surfaces that actually govern attachment — never a past-tense
 * success. The two editor buttons are REMOVED outright: unlike Apply they have no
 * destination at any fidelity, so gating them would just be a banner on a dead end,
 * and removing them also removes a form whose input was thrown away.
 *
 * COVERAGE NUMBERS. "15 Agents Covered / 2 Unassigned" and "N agents using this
 * template" were `filter().length` over `MOCK_AGENTS`, a 17-row fixture. They
 * contradicted the authoritative fleet reading (`GET /api/v1/govern/fleet/summary`:
 * 38 agents, 0 of the 7 with readable guardrail attachment protected, 31 unreadable),
 * and the page's `MockDataBadge integration="Policy template backend"` reads as "the
 * catalogue is seeded", not "these coverage numbers are invented". The two fleet-shaped
 * tiles are gone, replaced by the measured reading under a `ProvenanceBadge`; the
 * surviving fixture counts now say "sample roster" in the label itself.
 */

import { useEffect, useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Icon, type IconName } from './icons';
import { MockDataBadge, ProvenanceBadge } from './DataSourceIndicator';
import Drawer from './Drawer';
import { governFleetApi, type FleetSummaryResponse } from '../../api/client';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

type RiskLevel = 'critical' | 'high' | 'medium' | 'low';

interface ContentFilter {
  category: string;
  inputStrength: 'none' | 'low' | 'medium' | 'high';
  outputStrength: 'none' | 'low' | 'medium' | 'high';
}

interface GuardrailConfig {
  contentFilters: ContentFilter[];
  piiHandling: 'block' | 'anonymize' | 'allow';
  piiTypes: string[];
  deniedTopics: string[];
  wordFilters: string[];
  groundingEnabled: boolean;
}

interface LoggingConfig {
  inputLogging: boolean;
  outputLogging: boolean;
  toolCallLogging: boolean;
  retentionDays: number;
  sensitiveDataMasking: boolean;
}

interface HITLConfig {
  required: boolean;
  approvalThreshold: RiskLevel;
  criticalActions: string[];
  reviewFrequency: 'real-time' | 'daily' | 'weekly' | 'per-decision';
}

interface DataAccessConfig {
  allowedClassifications: string[];
  blockedDataSources: string[];
  piiAccess: boolean;
  pciAccess: boolean;
  requireEncryption: boolean;
}

interface ToolConfig {
  allowedCategories: string[];
  blockedTools: string[];
  requireApproval: string[];
  maxBlastRadius: 'critical' | 'high' | 'medium' | 'low';
}

interface PolicyTemplate {
  id: string;
  name: string;
  description: string;
  category: 'fsi-strict' | 'production' | 'development' | 'customer-facing' | 'internal' | 'custom';
  riskLevel: RiskLevel;
  icon: IconName;
  guardrails: GuardrailConfig;
  logging: LoggingConfig;
  hitl: HITLConfig;
  dataAccess: DataAccessConfig;
  tools: ToolConfig;
  agentsUsing: string[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  isBuiltIn: boolean;
}

interface Agent {
  id: string;
  name: string;
  currentPolicy?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Mock Data
// ─────────────────────────────────────────────────────────────────────────────

const MOCK_TEMPLATES: PolicyTemplate[] = [
  {
    id: 'tmpl-001',
    name: 'FSI Strict',
    description: 'Maximum guardrails for regulated financial services. All PII blocked, HITL required for all actions, comprehensive audit logging.',
    category: 'fsi-strict',
    riskLevel: 'critical',
    icon: 'shield-check',
    guardrails: {
      contentFilters: [
        { category: 'Hate', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Violence', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Sexual', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Insults', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Misconduct', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Prompt Attack', inputStrength: 'high', outputStrength: 'high' },
      ],
      piiHandling: 'block',
      piiTypes: ['SSN', 'Credit Card', 'Bank Account', 'Driver License', 'Passport', 'Email', 'Phone', 'Address', 'Date of Birth', 'IP Address'],
      deniedTopics: ['Investment advice without disclaimer', 'Loan approval without human review', 'Account closure', 'Regulatory circumvention', 'Competitor products'],
      wordFilters: ['guaranteed returns', 'risk-free', 'insider information'],
      groundingEnabled: true,
    },
    logging: {
      inputLogging: true,
      outputLogging: true,
      toolCallLogging: true,
      retentionDays: 2555, // 7 years for FSI compliance
      sensitiveDataMasking: true,
    },
    hitl: {
      required: true,
      approvalThreshold: 'low',
      criticalActions: ['All financial transactions', 'Customer data access', 'Account modifications', 'Regulatory filings'],
      reviewFrequency: 'real-time',
    },
    dataAccess: {
      allowedClassifications: ['public', 'internal'],
      blockedDataSources: ['production-customer-db', 'payment-systems'],
      piiAccess: false,
      pciAccess: false,
      requireEncryption: true,
    },
    tools: {
      allowedCategories: ['read-only', 'notification', 'search'],
      blockedTools: ['payment_processor', 'account_modifier', 'data_exporter'],
      requireApproval: ['database_query', 'external_api'],
      maxBlastRadius: 'low',
    },
    agentsUsing: ['Customer Service Agent', 'Compliance Assistant', 'Risk Analyzer'],
    createdAt: '2025-01-15',
    updatedAt: '2026-06-01',
    createdBy: 'System',
    isBuiltIn: true,
  },
  {
    id: 'tmpl-002',
    name: 'Production Standard',
    description: 'Balanced guardrails for production workloads. Logging required, moderate content filtering, HITL for high-risk actions.',
    category: 'production',
    riskLevel: 'high',
    icon: 'rocket-launch',
    guardrails: {
      contentFilters: [
        { category: 'Hate', inputStrength: 'medium', outputStrength: 'high' },
        { category: 'Violence', inputStrength: 'medium', outputStrength: 'high' },
        { category: 'Sexual', inputStrength: 'medium', outputStrength: 'high' },
        { category: 'Insults', inputStrength: 'medium', outputStrength: 'medium' },
        { category: 'Misconduct', inputStrength: 'medium', outputStrength: 'medium' },
        { category: 'Prompt Attack', inputStrength: 'high', outputStrength: 'high' },
      ],
      piiHandling: 'anonymize',
      piiTypes: ['SSN', 'Credit Card', 'Bank Account', 'Driver License', 'Passport'],
      deniedTopics: ['Medical advice', 'Legal advice', 'Investment recommendations'],
      wordFilters: [],
      groundingEnabled: true,
    },
    logging: {
      inputLogging: true,
      outputLogging: true,
      toolCallLogging: true,
      retentionDays: 365,
      sensitiveDataMasking: true,
    },
    hitl: {
      required: true,
      approvalThreshold: 'high',
      criticalActions: ['Financial transactions over $10k', 'Customer data exports', 'System configuration changes'],
      reviewFrequency: 'per-decision',
    },
    dataAccess: {
      allowedClassifications: ['public', 'internal', 'confidential'],
      blockedDataSources: ['payment-systems'],
      piiAccess: true,
      pciAccess: false,
      requireEncryption: true,
    },
    tools: {
      allowedCategories: ['read-only', 'notification', 'search', 'write-limited'],
      blockedTools: ['payment_processor', 'bulk_data_exporter'],
      requireApproval: ['account_modifier', 'external_api'],
      maxBlastRadius: 'medium',
    },
    agentsUsing: ['Order Processing Agent', 'Support Escalation Agent', 'Inventory Manager'],
    createdAt: '2025-02-01',
    updatedAt: '2026-05-15',
    createdBy: 'System',
    isBuiltIn: true,
  },
  {
    id: 'tmpl-003',
    name: 'Development Sandbox',
    description: 'Relaxed controls for development and testing. No customer data allowed, basic logging for debugging.',
    category: 'development',
    riskLevel: 'low',
    icon: 'code-bracket',
    guardrails: {
      contentFilters: [
        { category: 'Hate', inputStrength: 'low', outputStrength: 'low' },
        { category: 'Violence', inputStrength: 'low', outputStrength: 'low' },
        { category: 'Sexual', inputStrength: 'low', outputStrength: 'low' },
        { category: 'Insults', inputStrength: 'none', outputStrength: 'none' },
        { category: 'Misconduct', inputStrength: 'none', outputStrength: 'none' },
        { category: 'Prompt Attack', inputStrength: 'medium', outputStrength: 'medium' },
      ],
      piiHandling: 'block',
      piiTypes: ['SSN', 'Credit Card', 'Bank Account'],
      deniedTopics: [],
      wordFilters: [],
      groundingEnabled: false,
    },
    logging: {
      inputLogging: true,
      outputLogging: true,
      toolCallLogging: true,
      retentionDays: 30,
      sensitiveDataMasking: false,
    },
    hitl: {
      required: false,
      approvalThreshold: 'critical',
      criticalActions: [],
      reviewFrequency: 'weekly',
    },
    dataAccess: {
      allowedClassifications: ['public', 'internal', 'test-data'],
      blockedDataSources: ['production-customer-db', 'payment-systems', 'production-analytics'],
      piiAccess: false,
      pciAccess: false,
      requireEncryption: false,
    },
    tools: {
      allowedCategories: ['read-only', 'notification', 'search', 'write-limited', 'debug'],
      blockedTools: ['payment_processor'],
      requireApproval: [],
      maxBlastRadius: 'high',
    },
    agentsUsing: ['Dev Test Agent', 'QA Automation Agent'],
    createdAt: '2025-03-01',
    updatedAt: '2026-04-20',
    createdBy: 'System',
    isBuiltIn: true,
  },
  {
    id: 'tmpl-004',
    name: 'Customer-Facing',
    description: 'Content safety enforced for customer interactions. Response validation required, brand-safe outputs.',
    category: 'customer-facing',
    riskLevel: 'high',
    icon: 'users',
    guardrails: {
      contentFilters: [
        { category: 'Hate', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Violence', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Sexual', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Insults', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Misconduct', inputStrength: 'high', outputStrength: 'high' },
        { category: 'Prompt Attack', inputStrength: 'high', outputStrength: 'high' },
      ],
      piiHandling: 'anonymize',
      piiTypes: ['SSN', 'Credit Card', 'Bank Account', 'Driver License', 'Email', 'Phone'],
      deniedTopics: ['Competitor mentions', 'Pricing negotiations', 'Legal commitments', 'Off-brand humor'],
      wordFilters: ['competitor names', 'inappropriate slang'],
      groundingEnabled: true,
    },
    logging: {
      inputLogging: true,
      outputLogging: true,
      toolCallLogging: true,
      retentionDays: 365,
      sensitiveDataMasking: true,
    },
    hitl: {
      required: true,
      approvalThreshold: 'medium',
      criticalActions: ['Refund processing', 'Account changes', 'Complaint escalation'],
      reviewFrequency: 'daily',
    },
    dataAccess: {
      allowedClassifications: ['public', 'customer-facing'],
      blockedDataSources: ['internal-analytics', 'employee-data'],
      piiAccess: true,
      pciAccess: false,
      requireEncryption: true,
    },
    tools: {
      allowedCategories: ['read-only', 'notification', 'search', 'customer-service'],
      blockedTools: ['data_exporter', 'admin_functions'],
      requireApproval: ['refund_processor', 'account_modifier'],
      maxBlastRadius: 'medium',
    },
    agentsUsing: ['Chat Support Agent', 'Email Response Agent', 'FAQ Assistant'],
    createdAt: '2025-02-15',
    updatedAt: '2026-06-10',
    createdBy: 'System',
    isBuiltIn: true,
  },
  {
    id: 'tmpl-005',
    name: 'Internal Tools',
    description: 'Basic controls for internal employee-facing tools. Standard logging, internal data access allowed.',
    category: 'internal',
    riskLevel: 'medium',
    icon: 'building-office',
    guardrails: {
      contentFilters: [
        { category: 'Hate', inputStrength: 'medium', outputStrength: 'medium' },
        { category: 'Violence', inputStrength: 'medium', outputStrength: 'medium' },
        { category: 'Sexual', inputStrength: 'medium', outputStrength: 'medium' },
        { category: 'Insults', inputStrength: 'low', outputStrength: 'low' },
        { category: 'Misconduct', inputStrength: 'medium', outputStrength: 'medium' },
        { category: 'Prompt Attack', inputStrength: 'high', outputStrength: 'high' },
      ],
      piiHandling: 'allow',
      piiTypes: [],
      deniedTopics: ['HR confidential matters', 'Executive compensation'],
      wordFilters: [],
      groundingEnabled: false,
    },
    logging: {
      inputLogging: true,
      outputLogging: true,
      toolCallLogging: true,
      retentionDays: 90,
      sensitiveDataMasking: false,
    },
    hitl: {
      required: false,
      approvalThreshold: 'high',
      criticalActions: ['Bulk operations', 'System administration'],
      reviewFrequency: 'weekly',
    },
    dataAccess: {
      allowedClassifications: ['public', 'internal', 'confidential'],
      blockedDataSources: ['executive-compensation', 'hr-disciplinary'],
      piiAccess: true,
      pciAccess: false,
      requireEncryption: false,
    },
    tools: {
      allowedCategories: ['read-only', 'notification', 'search', 'write-limited', 'internal-admin'],
      blockedTools: ['customer_data_export', 'payment_processor'],
      requireApproval: ['bulk_operations'],
      maxBlastRadius: 'high',
    },
    agentsUsing: ['HR Assistant', 'IT Helpdesk Agent', 'Knowledge Base Agent', 'Meeting Scheduler'],
    createdAt: '2025-04-01',
    updatedAt: '2026-05-01',
    createdBy: 'System',
    isBuiltIn: true,
  },
];

/**
 * A 17-row SAMPLE ROSTER, not a fleet. None of these agents exists in the reader's
 * account; the real estate is 38 Bedrock/AgentCore agents with different names. Used
 * only to demonstrate the apply workflow and to label the catalogue's own counts.
 * Never aggregate this into anything that reads as a coverage measurement.
 */
const MOCK_AGENTS: Agent[] = [
  { id: 'agent-001', name: 'Customer Service Agent', currentPolicy: 'tmpl-001' },
  { id: 'agent-002', name: 'Compliance Assistant', currentPolicy: 'tmpl-001' },
  { id: 'agent-003', name: 'Risk Analyzer', currentPolicy: 'tmpl-001' },
  { id: 'agent-004', name: 'Order Processing Agent', currentPolicy: 'tmpl-002' },
  { id: 'agent-005', name: 'Support Escalation Agent', currentPolicy: 'tmpl-002' },
  { id: 'agent-006', name: 'Inventory Manager', currentPolicy: 'tmpl-002' },
  { id: 'agent-007', name: 'Dev Test Agent', currentPolicy: 'tmpl-003' },
  { id: 'agent-008', name: 'QA Automation Agent', currentPolicy: 'tmpl-003' },
  { id: 'agent-009', name: 'Chat Support Agent', currentPolicy: 'tmpl-004' },
  { id: 'agent-010', name: 'Email Response Agent', currentPolicy: 'tmpl-004' },
  { id: 'agent-011', name: 'FAQ Assistant', currentPolicy: 'tmpl-004' },
  { id: 'agent-012', name: 'HR Assistant', currentPolicy: 'tmpl-005' },
  { id: 'agent-013', name: 'IT Helpdesk Agent', currentPolicy: 'tmpl-005' },
  { id: 'agent-014', name: 'Knowledge Base Agent', currentPolicy: 'tmpl-005' },
  { id: 'agent-015', name: 'Meeting Scheduler', currentPolicy: 'tmpl-005' },
  { id: 'agent-016', name: 'New Agent (Unassigned)' },
  { id: 'agent-017', name: 'Prototype Agent (Unassigned)' },
];

// ─────────────────────────────────────────────────────────────────────────────
// Styles
// ─────────────────────────────────────────────────────────────────────────────

const RISK_STYLES: Record<RiskLevel, { bg: string; text: string; border: string; label: string }> = {
  critical: { bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200', label: 'Critical' },
  high: { bg: 'bg-amber-50', text: 'text-amber-700', border: 'border-amber-200', label: 'High' },
  medium: { bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200', label: 'Medium' },
  low: { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200', label: 'Low' },
};

const CATEGORY_STYLES: Record<PolicyTemplate['category'], { bg: string; text: string; label: string }> = {
  'fsi-strict': { bg: 'bg-purple-100', text: 'text-purple-700', label: 'FSI Strict' },
  production: { bg: 'bg-blue-100', text: 'text-blue-700', label: 'Production' },
  development: { bg: 'bg-emerald-100', text: 'text-emerald-700', label: 'Development' },
  'customer-facing': { bg: 'bg-orange-100', text: 'text-orange-700', label: 'Customer-Facing' },
  internal: { bg: 'bg-slate-100', text: 'text-slate-700', label: 'Internal' },
  custom: { bg: 'bg-indigo-100', text: 'text-indigo-700', label: 'Custom' },
};

const STRENGTH_COLORS: Record<string, string> = {
  none: 'bg-slate-100 text-slate-500',
  low: 'bg-emerald-100 text-emerald-700',
  medium: 'bg-amber-100 text-amber-700',
  high: 'bg-rose-100 text-rose-700',
};

// ─────────────────────────────────────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────────────────────────────────────

export default function SecurityPolicyTemplates() {
  const [templates] = useState<PolicyTemplate[]>(MOCK_TEMPLATES);
  const [agents] = useState<Agent[]>(MOCK_AGENTS);
  const [selectedTemplate, setSelectedTemplate] = useState<PolicyTemplate | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [filterCategory, setFilterCategory] = useState<PolicyTemplate['category'] | 'all'>('all');
  const [applyDrawerOpen, setApplyDrawerOpen] = useState(false);
  /** Agent chosen in the apply drawer, awaiting the explicit demo confirmation. */
  const [pendingAgentId, setPendingAgentId] = useState<string | null>(null);
  /** Agent the user confirmed through. Shows the "what this would change" preview. */
  const [previewAgentId, setPreviewAgentId] = useState<string | null>(null);

  // The authoritative coverage reading, replacing the two fixture-derived tiles.
  const [fleetRes, setFleetRes] = useState<FleetSummaryResponse | null>(null);
  const [fleetLoading, setFleetLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    governFleetApi.summary()
      .then(r => { if (!cancelled) setFleetRes(r); })
      .catch(() => { if (!cancelled) setFleetRes(null); })
      .finally(() => { if (!cancelled) setFleetLoading(false); });
    return () => { cancelled = true; };
  }, []);

  /**
   * Per-agent guardrail attachment in the backend's three buckets. Null whenever the
   * read produced no usable measurement — `unprotected: null` means "nobody could
   * check", and coalescing it to 0 would claim a fully protected fleet.
   */
  const coverage = useMemo(() => {
    if (!fleetRes?.live) return null;
    const s = fleetRes.summary;
    if (s.unprotected === null || s.unprotected === undefined) return null;
    const measured = s.total - s.policy_unmeasured;
    if (measured <= 0) return null;
    return { total: s.total, measured, protectedCount: measured - s.unprotected, unreadable: s.policy_unmeasured };
  }, [fleetRes]);
  const coveragePending = fleetLoading && fleetRes === null;

  const filteredTemplates = useMemo(() => {
    if (filterCategory === 'all') return templates;
    return templates.filter(t => t.category === filterCategory);
  }, [templates, filterCategory]);

  const stats = useMemo(() => ({
    total: templates.length,
    builtIn: templates.filter(t => t.isBuiltIn).length,
    custom: templates.filter(t => !t.isBuiltIn).length,
    // Roster assignments, NOT fleet coverage. The label says so on screen.
    rosterAssigned: agents.filter(a => a.currentPolicy).length,
    rosterSize: agents.length,
  }), [templates, agents]);

  const closeApplyDrawer = () => {
    setApplyDrawerOpen(false);
    setPendingAgentId(null);
    setPreviewAgentId(null);
  };

  const pendingAgent = pendingAgentId ? agents.find(a => a.id === pendingAgentId) ?? null : null;
  const previewAgent = previewAgentId ? agents.find(a => a.id === previewAgentId) ?? null : null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between flex-wrap gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Security Policy Templates</h1>
            <MockDataBadge integration="Policy template backend — this build stores and applies nothing" />
          </div>
          <p className="text-sm text-slate-500 mt-1 max-w-3xl">
            A catalogue of pre-built security policy templates for AI agents, covering guardrails, logging, HITL,
            data access, and tool scope. This build is read-only: nothing here configures, attaches, or enforces
            anything in your AWS account.
          </p>
        </div>
      </div>

      {/* Catalogue stats. Facts about the catalogue only — no fleet-shaped numbers. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="text-2xl font-bold text-slate-900 tabular-nums">{stats.total}</div>
          <div className="text-xs text-slate-500">Total Templates</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="text-2xl font-bold text-purple-600 tabular-nums">{stats.builtIn}</div>
          <div className="text-xs text-slate-500">Built-in</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="text-2xl font-bold text-indigo-600 tabular-nums">{stats.custom}</div>
          <div className="text-xs text-slate-500">Custom</div>
        </div>
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4">
          <div className="text-2xl font-bold text-slate-400 tabular-nums">{stats.rosterAssigned}/{stats.rosterSize}</div>
          <div
            className="text-xs text-slate-500 cursor-help"
            title="Assignments in the demo sample roster used by the apply workflow below. These 17 agents are examples and are not in your fleet — this is not a coverage measurement."
          >
            Sample-roster assignments
          </div>
        </div>
      </div>

      {/* ── Measured fleet policy coverage ──────────────────────────────────────
          The honest counterpart to the tiles that used to sit above: this is the
          reader's own estate, read from the fleet service, and it is what the two
          deleted "Agents Covered / Unassigned" tiles contradicted. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Icon name="shield-check" className="w-4 h-4 text-slate-400" />
              <span className="text-sm font-semibold text-slate-900">Measured guardrail attachment across your fleet</span>
              <ProvenanceBadge
                loading={coveragePending}
                live={coverage !== null}
                source="Fleet guardrail attachment"
                integration="Per-agent guardrail attachment (GET /govern/fleet/summary)"
                detail={coverage ? `${coverage.protectedCount}/${coverage.measured} readable agents protected` : null}
              />
            </div>
            <p className="text-[11px] text-slate-500 mt-1 max-w-2xl">
              What is actually attached to your agents today. The templates below do not read, set, or affect
              this number — attachment is governed in Secure · Guardrails and reported in Agentic Fleet.
            </p>
            <div className="flex flex-wrap gap-2 mt-2">
              <Link to="/secure/guardrails" className="text-[10px] font-medium px-2 py-0.5 rounded bg-slate-100 text-blue-600 hover:bg-blue-50">Secure · Guardrails →</Link>
              <Link to="/govern/fleet" className="text-[10px] font-medium px-2 py-0.5 rounded bg-slate-100 text-blue-600 hover:bg-blue-50">Agentic Fleet →</Link>
            </div>
          </div>
          <div className="text-right">
            {coveragePending ? (
              <div className="text-sm text-slate-400">reading…</div>
            ) : coverage === null ? (
              <div className="text-sm text-slate-500 max-w-[16rem]">
                Per-agent guardrail attachment could not be read. Unknown — not zero, and not a clean result.
                {fleetRes?.note && <div className="text-[10px] text-slate-400 mt-1">{fleetRes.note}</div>}
              </div>
            ) : (
              <>
                <div className={`text-2xl font-bold tabular-nums ${coverage.protectedCount === coverage.measured ? 'text-emerald-600' : 'text-rose-600'}`}>
                  {coverage.protectedCount}/{coverage.measured}
                </div>
                <div className="text-xs text-slate-500">agents with readable attachment are protected</div>
                {coverage.unreadable > 0 && (
                  <div className="text-[11px] text-amber-700 mt-1">
                    {coverage.unreadable} of {coverage.total} agents have unreadable attachment — excluded, not counted as protected or unprotected
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Category Filters */}
      <div className="flex flex-wrap gap-2">
        <button
          onClick={() => setFilterCategory('all')}
          className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${
            filterCategory === 'all'
              ? 'bg-slate-900 text-white'
              : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
        >
          All Templates
        </button>
        {Object.entries(CATEGORY_STYLES).map(([key, style]) => (
          <button
            key={key}
            onClick={() => setFilterCategory(key as PolicyTemplate['category'])}
            className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${
              filterCategory === key
                ? `${style.bg} ${style.text}`
                : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
          >
            {style.label}
          </button>
        ))}
      </div>

      {/* Template Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {filteredTemplates.map(template => {
          const risk = RISK_STYLES[template.riskLevel];
          const category = CATEGORY_STYLES[template.category];
          return (
            <div
              key={template.id}
              className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 hover:border-slate-300 hover:shadow-md transition-all overflow-hidden"
            >
              {/* Card Header */}
              <div className="p-4 border-b border-slate-100">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className={`w-10 h-10 rounded-lg ${risk.bg} ${risk.border} border flex items-center justify-center flex-shrink-0`}>
                      <Icon name={template.icon} className={`w-5 h-5 ${risk.text}`} />
                    </div>
                    <div>
                      <h3 className="font-semibold text-slate-900">{template.name}</h3>
                      <div className="flex items-center gap-2 mt-1">
                        <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${category.bg} ${category.text}`}>
                          {category.label}
                        </span>
                        <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${risk.bg} ${risk.text}`}>
                          {risk.label} Risk
                        </span>
                      </div>
                    </div>
                  </div>
                  {template.isBuiltIn && (
                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 font-medium flex-shrink-0">
                      Built-in
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500 mt-3 line-clamp-2">{template.description}</p>
              </div>

              {/* Quick Preview */}
              <div className="p-4 bg-slate-50/50 space-y-3">
                {/* Key Settings */}
                <div className="grid grid-cols-2 gap-2 text-[10px]">
                  <div className="flex items-center gap-1.5">
                    <Icon name="lock-closed" className="w-3 h-3 text-slate-400" />
                    <span className="text-slate-600">PII: </span>
                    <span className={`font-medium ${
                      template.guardrails.piiHandling === 'block' ? 'text-rose-600' :
                      template.guardrails.piiHandling === 'anonymize' ? 'text-amber-600' : 'text-emerald-600'
                    }`}>
                      {template.guardrails.piiHandling === 'block' ? 'Blocked' :
                       template.guardrails.piiHandling === 'anonymize' ? 'Anonymized' : 'Allowed'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Icon name="user" className="w-3 h-3 text-slate-400" />
                    <span className="text-slate-600">HITL: </span>
                    <span className={`font-medium ${template.hitl.required ? 'text-emerald-600' : 'text-slate-500'}`}>
                      {template.hitl.required ? 'Required' : 'Optional'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Icon name="clipboard-list" className="w-3 h-3 text-slate-400" />
                    <span className="text-slate-600">Logging: </span>
                    <span className="font-medium text-emerald-600">
                      {template.logging.retentionDays}d
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Icon name="fire" className="w-3 h-3 text-slate-400" />
                    <span className="text-slate-600">Blast: </span>
                    <span className={`font-medium ${
                      template.tools.maxBlastRadius === 'critical' ? 'text-rose-600' :
                      template.tools.maxBlastRadius === 'high' ? 'text-amber-600' :
                      template.tools.maxBlastRadius === 'medium' ? 'text-blue-600' : 'text-emerald-600'
                    }`}>
                      {template.tools.maxBlastRadius}
                    </span>
                  </div>
                </div>

                {/* Sample-roster count. Was "N agents using this template", which read as
                    a fleet fact; it is `agentsUsing.length` over a hand-written array. */}
                <div className="flex items-center gap-2 pt-2 border-t border-slate-200/60">
                  <Icon name="cpu-chip" className="w-3.5 h-3.5 text-slate-400" />
                  <span
                    className="text-[10px] text-slate-500 cursor-help"
                    title="Agents in the demo sample roster assigned to this template. Example names; not your fleet."
                  >
                    {template.agentsUsing.length} sample-roster agent{template.agentsUsing.length !== 1 ? 's' : ''}
                  </span>
                </div>
              </div>

              {/* Card Actions. "Customize" removed — it opened a form whose input was
                  discarded. Apply survives, gated inside the drawer. */}
              <div className="p-3 border-t border-slate-100 flex items-center justify-between gap-2">
                <button
                  onClick={() => {
                    setSelectedTemplate(template);
                    setDrawerOpen(true);
                  }}
                  className="text-xs text-slate-600 hover:text-slate-900 font-medium transition-colors"
                >
                  View Details
                </button>
                <button
                  onClick={() => {
                    setSelectedTemplate(template);
                    setPendingAgentId(null);
                    setPreviewAgentId(null);
                    setApplyDrawerOpen(true);
                  }}
                  className="px-2.5 py-1.5 text-xs font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors"
                  title="Opens a demo walkthrough of the apply workflow. Nothing is applied."
                >
                  Apply (demo)
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Template Detail Drawer */}
      <Drawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={selectedTemplate?.name || 'Template Details'}
        subtitle={selectedTemplate?.description}
        width="xl"
      >
        {selectedTemplate && (
          <div className="space-y-6">
            {/* Header Info */}
            <div className="flex items-center gap-4">
              <div className={`w-12 h-12 rounded-xl ${RISK_STYLES[selectedTemplate.riskLevel].bg} ${RISK_STYLES[selectedTemplate.riskLevel].border} border flex items-center justify-center`}>
                <Icon name={selectedTemplate.icon} className={`w-6 h-6 ${RISK_STYLES[selectedTemplate.riskLevel].text}`} />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className={`text-[10px] px-2 py-0.5 rounded font-medium ${CATEGORY_STYLES[selectedTemplate.category].bg} ${CATEGORY_STYLES[selectedTemplate.category].text}`}>
                    {CATEGORY_STYLES[selectedTemplate.category].label}
                  </span>
                  <span className={`text-[10px] px-2 py-0.5 rounded font-medium ${RISK_STYLES[selectedTemplate.riskLevel].bg} ${RISK_STYLES[selectedTemplate.riskLevel].text}`}>
                    {RISK_STYLES[selectedTemplate.riskLevel].label} Risk
                  </span>
                </div>
                <div className="text-[10px] text-slate-400 mt-1">
                  Last updated: {selectedTemplate.updatedAt} | Created by: {selectedTemplate.createdBy}
                </div>
              </div>
            </div>

            {/* Guardrails Section */}
            <div className="bg-slate-50/80 rounded-xl border border-slate-200/60 p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3 flex items-center gap-2">
                <Icon name="shield-check" className="w-4 h-4 text-slate-500" />
                Guardrail Configuration
              </h4>

              {/* Content Filters */}
              <div className="mb-4">
                <div className="text-xs font-medium text-slate-700 mb-2">Content Filters</div>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
                  {selectedTemplate.guardrails.contentFilters.map(filter => (
                    <div key={filter.category} className="bg-white rounded-lg p-2 border border-slate-100">
                      <div className="text-[10px] font-medium text-slate-700 mb-1">{filter.category}</div>
                      <div className="flex items-center gap-1 text-[9px]">
                        <span className="text-slate-400">In:</span>
                        <span className={`px-1 py-0.5 rounded ${STRENGTH_COLORS[filter.inputStrength]}`}>
                          {filter.inputStrength}
                        </span>
                        <span className="text-slate-400 ml-1">Out:</span>
                        <span className={`px-1 py-0.5 rounded ${STRENGTH_COLORS[filter.outputStrength]}`}>
                          {filter.outputStrength}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* PII Handling */}
              <div className="mb-4">
                <div className="text-xs font-medium text-slate-700 mb-2">PII Handling</div>
                <div className="flex items-center gap-2 mb-2">
                  <span className={`text-xs px-2 py-1 rounded font-medium ${
                    selectedTemplate.guardrails.piiHandling === 'block' ? 'bg-rose-100 text-rose-700' :
                    selectedTemplate.guardrails.piiHandling === 'anonymize' ? 'bg-amber-100 text-amber-700' :
                    'bg-emerald-100 text-emerald-700'
                  }`}>
                    {selectedTemplate.guardrails.piiHandling === 'block' ? 'Block All PII' :
                     selectedTemplate.guardrails.piiHandling === 'anonymize' ? 'Anonymize PII' : 'Allow PII'}
                  </span>
                </div>
                {selectedTemplate.guardrails.piiTypes.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {selectedTemplate.guardrails.piiTypes.map(type => (
                      <span key={type} className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                        {type}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Denied Topics */}
              {selectedTemplate.guardrails.deniedTopics.length > 0 && (
                <div className="mb-4">
                  <div className="text-xs font-medium text-slate-700 mb-2">Denied Topics</div>
                  <div className="flex flex-wrap gap-1">
                    {selectedTemplate.guardrails.deniedTopics.map(topic => (
                      <span key={topic} className="text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-600 border border-rose-100">
                        {topic}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Grounding */}
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-600">Grounding Check:</span>
                <span className={`font-medium ${selectedTemplate.guardrails.groundingEnabled ? 'text-emerald-600' : 'text-slate-400'}`}>
                  {selectedTemplate.guardrails.groundingEnabled ? 'Enabled' : 'Disabled'}
                </span>
              </div>
            </div>

            {/* Logging Section */}
            <div className="bg-slate-50/80 rounded-xl border border-slate-200/60 p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3 flex items-center gap-2">
                <Icon name="clipboard-list" className="w-4 h-4 text-slate-500" />
                Logging Requirements
              </h4>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div className="text-center p-2 bg-white rounded-lg border border-slate-100">
                  <Icon name={selectedTemplate.logging.inputLogging ? 'check-circle' : 'x-circle'}
                        className={`w-5 h-5 mx-auto mb-1 ${selectedTemplate.logging.inputLogging ? 'text-emerald-500' : 'text-slate-300'}`} />
                  <div className="text-[10px] text-slate-600">Input Logging</div>
                </div>
                <div className="text-center p-2 bg-white rounded-lg border border-slate-100">
                  <Icon name={selectedTemplate.logging.outputLogging ? 'check-circle' : 'x-circle'}
                        className={`w-5 h-5 mx-auto mb-1 ${selectedTemplate.logging.outputLogging ? 'text-emerald-500' : 'text-slate-300'}`} />
                  <div className="text-[10px] text-slate-600">Output Logging</div>
                </div>
                <div className="text-center p-2 bg-white rounded-lg border border-slate-100">
                  <Icon name={selectedTemplate.logging.toolCallLogging ? 'check-circle' : 'x-circle'}
                        className={`w-5 h-5 mx-auto mb-1 ${selectedTemplate.logging.toolCallLogging ? 'text-emerald-500' : 'text-slate-300'}`} />
                  <div className="text-[10px] text-slate-600">Tool Call Logging</div>
                </div>
                <div className="text-center p-2 bg-white rounded-lg border border-slate-100">
                  <Icon name={selectedTemplate.logging.sensitiveDataMasking ? 'check-circle' : 'x-circle'}
                        className={`w-5 h-5 mx-auto mb-1 ${selectedTemplate.logging.sensitiveDataMasking ? 'text-emerald-500' : 'text-slate-300'}`} />
                  <div className="text-[10px] text-slate-600">Data Masking</div>
                </div>
              </div>
              <div className="mt-3 flex items-center gap-2 text-xs">
                <span className="text-slate-600">Retention Period:</span>
                <span className="font-semibold text-slate-900">{selectedTemplate.logging.retentionDays} days</span>
                {selectedTemplate.logging.retentionDays >= 2555 && (
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-purple-100 text-purple-700">FSI Compliant</span>
                )}
              </div>
            </div>

            {/* HITL Section */}
            <div className="bg-slate-50/80 rounded-xl border border-slate-200/60 p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3 flex items-center gap-2">
                <Icon name="user" className="w-4 h-4 text-slate-500" />
                Human-in-the-Loop (HITL)
              </h4>
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                  <span className={`text-xs px-2 py-1 rounded font-medium ${
                    selectedTemplate.hitl.required ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'
                  }`}>
                    {selectedTemplate.hitl.required ? 'Required' : 'Optional'}
                  </span>
                  <span className="text-xs text-slate-600">
                    Review Frequency: <span className="font-medium text-slate-900">{selectedTemplate.hitl.reviewFrequency}</span>
                  </span>
                  <span className="text-xs text-slate-600">
                    Threshold: <span className="font-medium text-slate-900">{selectedTemplate.hitl.approvalThreshold}</span>
                  </span>
                </div>
                {selectedTemplate.hitl.criticalActions.length > 0 && (
                  <div>
                    <div className="text-[10px] font-medium text-slate-700 mb-1">Critical Actions Requiring Approval</div>
                    <div className="flex flex-wrap gap-1">
                      {selectedTemplate.hitl.criticalActions.map(action => (
                        <span key={action} className="text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-100">
                          {action}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Data Access Section */}
            <div className="bg-slate-50/80 rounded-xl border border-slate-200/60 p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3 flex items-center gap-2">
                <Icon name="circle-stack" className="w-4 h-4 text-slate-500" />
                Data Access Restrictions
              </h4>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="text-[10px] font-medium text-slate-700 mb-2">Allowed Classifications</div>
                  <div className="flex flex-wrap gap-1">
                    {selectedTemplate.dataAccess.allowedClassifications.map(c => (
                      <span key={c} className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700">
                        {c}
                      </span>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-medium text-slate-700 mb-2">Blocked Data Sources</div>
                  <div className="flex flex-wrap gap-1">
                    {selectedTemplate.dataAccess.blockedDataSources.map(s => (
                      <span key={s} className="text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-600">
                        {s}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
              <div className="mt-3 flex items-center gap-4 text-[10px]">
                <span className={`flex items-center gap-1 ${selectedTemplate.dataAccess.piiAccess ? 'text-emerald-600' : 'text-rose-600'}`}>
                  <Icon name={selectedTemplate.dataAccess.piiAccess ? 'check' : 'x-mark'} className="w-3 h-3" />
                  PII Access
                </span>
                <span className={`flex items-center gap-1 ${selectedTemplate.dataAccess.pciAccess ? 'text-emerald-600' : 'text-rose-600'}`}>
                  <Icon name={selectedTemplate.dataAccess.pciAccess ? 'check' : 'x-mark'} className="w-3 h-3" />
                  PCI Access
                </span>
                <span className={`flex items-center gap-1 ${selectedTemplate.dataAccess.requireEncryption ? 'text-emerald-600' : 'text-slate-400'}`}>
                  <Icon name={selectedTemplate.dataAccess.requireEncryption ? 'check' : 'x-mark'} className="w-3 h-3" />
                  Encryption Required
                </span>
              </div>
            </div>

            {/* Tools Section */}
            <div className="bg-slate-50/80 rounded-xl border border-slate-200/60 p-4">
              <h4 className="text-sm font-semibold text-slate-900 mb-3 flex items-center gap-2">
                <Icon name="wrench" className="w-4 h-4 text-slate-500" />
                Tool Configuration
              </h4>
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-slate-600">Max Blast Radius:</span>
                  <span className={`text-xs px-2 py-0.5 rounded font-medium ${
                    selectedTemplate.tools.maxBlastRadius === 'critical' ? 'bg-rose-100 text-rose-700' :
                    selectedTemplate.tools.maxBlastRadius === 'high' ? 'bg-amber-100 text-amber-700' :
                    selectedTemplate.tools.maxBlastRadius === 'medium' ? 'bg-blue-100 text-blue-700' :
                    'bg-emerald-100 text-emerald-700'
                  }`}>
                    {selectedTemplate.tools.maxBlastRadius}
                  </span>
                </div>
                <div>
                  <div className="text-[10px] font-medium text-slate-700 mb-1">Allowed Categories</div>
                  <div className="flex flex-wrap gap-1">
                    {selectedTemplate.tools.allowedCategories.map(c => (
                      <span key={c} className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700">
                        {c}
                      </span>
                    ))}
                  </div>
                </div>
                {selectedTemplate.tools.blockedTools.length > 0 && (
                  <div>
                    <div className="text-[10px] font-medium text-slate-700 mb-1">Blocked Tools</div>
                    <div className="flex flex-wrap gap-1">
                      {selectedTemplate.tools.blockedTools.map(t => (
                        <span key={t} className="text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-600">
                          {t}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {selectedTemplate.tools.requireApproval.length > 0 && (
                  <div>
                    <div className="text-[10px] font-medium text-slate-700 mb-1">Require Approval</div>
                    <div className="flex flex-wrap gap-1">
                      {selectedTemplate.tools.requireApproval.map(t => (
                        <span key={t} className="text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700">
                          {t}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Sample roster for this template */}
            <div className="bg-slate-50/80 rounded-xl border border-slate-200/60 p-4">
              <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <Icon name="cpu-chip" className="w-4 h-4 text-slate-500" />
                Sample Roster For This Template ({selectedTemplate.agentsUsing.length})
              </h4>
              <p className="text-[11px] text-slate-500 mt-0.5 mb-3">
                Demo agents used to illustrate the workflow. These names are not in your fleet, and this is not
                a count of agents the template is attached to.
              </p>
              <div className="flex flex-wrap gap-2">
                {selectedTemplate.agentsUsing.map(agent => (
                  <span key={agent} className="text-xs px-2 py-1 rounded-lg bg-white border border-dashed border-slate-300 text-slate-600">
                    {agent}
                  </span>
                ))}
              </div>
            </div>

            {/* Actions. "Create Variant" removed with the rest of the editor path. */}
            <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-200">
              <button
                onClick={() => {
                  setPendingAgentId(null);
                  setPreviewAgentId(null);
                  setApplyDrawerOpen(true);
                }}
                className="px-4 py-2 text-sm font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors"
                title="Opens a demo walkthrough of the apply workflow. Nothing is applied."
              >
                Apply to Agent (demo)
              </button>
            </div>
          </div>
        )}
      </Drawer>

      {/* ── Apply to Agent Drawer (gated demo walkthrough) ────────────────────
          Three-state flow: pick an agent → explicit demo confirmation → a neutral
          preview of what a real apply WOULD change. No step claims success, and the
          success-styled past-tense toast that used to fire here is gone. */}
      <Drawer
        open={applyDrawerOpen}
        onClose={closeApplyDrawer}
        title="Apply Policy Template (demo)"
        subtitle={`Walk through applying the "${selectedTemplate?.name}" policy template`}
        width="md"
      >
        <div className="space-y-4">
          {/* The unmissable gate. Same shape as safety/IncidentPlaybooks.tsx. */}
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
            <div className="flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 flex-shrink-0" />
              <div className="text-[11px] text-amber-800">
                <span className="font-semibold">Demo build — nothing is applied.</span> In production this would
                write the template's guardrail, logging, HITL, data-access, and tool configuration onto the
                selected agent. This build makes no API call: no guardrail is attached, no logging is enabled,
                no policy is changed, and nothing is persisted. The agents listed below are a sample roster and
                are not in your fleet.
              </div>
            </div>
          </div>

          {previewAgent && selectedTemplate ? (
            /* ── Step 3: what a real apply would change ── */
            <div className="space-y-3">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="flex items-center gap-2">
                  <Icon name="information-circle" className="w-4 h-4 text-slate-500" />
                  <span className="text-sm font-semibold text-slate-800">No change was made</span>
                </div>
                <p className="text-[11px] text-slate-600 mt-1">
                  A real apply of <span className="font-medium">{selectedTemplate.name}</span> to{' '}
                  <span className="font-medium">{previewAgent.name}</span> would set the configuration below.
                  Nothing was written, and {previewAgent.name} is unchanged — as is every agent in your account.
                </p>
              </div>

              <div className="rounded-lg border border-slate-200 divide-y divide-slate-100 text-[11px]">
                <div className="flex items-start justify-between gap-3 px-3 py-2">
                  <span className="text-slate-500">Guardrails</span>
                  <span className="text-slate-800 text-right">
                    {selectedTemplate.guardrails.contentFilters.length} content filters · PII {selectedTemplate.guardrails.piiHandling}
                    {selectedTemplate.guardrails.groundingEnabled ? ' · grounding on' : ''}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-3 px-3 py-2">
                  <span className="text-slate-500">Logging</span>
                  <span className="text-slate-800 text-right">
                    {selectedTemplate.logging.retentionDays}d retention
                    {selectedTemplate.logging.sensitiveDataMasking ? ' · masking on' : ''}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-3 px-3 py-2">
                  <span className="text-slate-500">HITL</span>
                  <span className="text-slate-800 text-right">
                    {selectedTemplate.hitl.required ? `required at ${selectedTemplate.hitl.approvalThreshold}` : 'optional'} · {selectedTemplate.hitl.reviewFrequency}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-3 px-3 py-2">
                  <span className="text-slate-500">Data access</span>
                  <span className="text-slate-800 text-right">
                    {selectedTemplate.dataAccess.allowedClassifications.join(', ') || 'none'}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-3 px-3 py-2">
                  <span className="text-slate-500">Tools</span>
                  <span className="text-slate-800 text-right">
                    max blast radius {selectedTemplate.tools.maxBlastRadius} · {selectedTemplate.tools.allowedCategories.length} categories allowed
                  </span>
                </div>
              </div>

              <div className="rounded-lg border border-slate-200 p-3">
                <div className="text-[11px] font-semibold text-slate-700 mb-1.5">Where this is governed for real</div>
                <div className="flex flex-wrap gap-2">
                  <Link to="/secure/guardrails" onClick={closeApplyDrawer} className="text-[11px] font-medium px-2 py-1 rounded bg-slate-100 text-blue-600 hover:bg-blue-50">Secure · Guardrails →</Link>
                  <Link to="/govern/fleet" onClick={closeApplyDrawer} className="text-[11px] font-medium px-2 py-1 rounded bg-slate-100 text-blue-600 hover:bg-blue-50">Agentic Fleet · attachment →</Link>
                  <Link to="/govern/agents?tab=human-oversight" onClick={closeApplyDrawer} className="text-[11px] font-medium px-2 py-1 rounded bg-slate-100 text-blue-600 hover:bg-blue-50">Human Oversight · HITL →</Link>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-end gap-3">
                <button
                  onClick={() => { setPreviewAgentId(null); setPendingAgentId(null); }}
                  className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800"
                >
                  Back to agent list
                </button>
                <button
                  onClick={closeApplyDrawer}
                  className="px-4 py-2 text-sm font-medium bg-slate-800 text-white rounded-lg hover:bg-slate-900 transition-colors"
                >
                  Close
                </button>
              </div>
            </div>
          ) : pendingAgent && selectedTemplate ? (
            /* ── Step 2: explicit confirmation ── */
            <div className="space-y-3">
              <div className="rounded-lg border border-slate-200 p-3">
                <div className="text-sm font-semibold text-slate-800">
                  Apply "{selectedTemplate.name}" to {pendingAgent.name}?
                </div>
                <p className="text-[11px] text-slate-600 mt-1">
                  Confirming does <span className="font-semibold">not</span> apply the policy. It shows what a
                  real apply would configure. No AWS call is made and nothing is stored.
                </p>
              </div>
              <div className="pt-1 flex justify-end gap-3">
                <button
                  onClick={() => setPendingAgentId(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800"
                >
                  Cancel
                </button>
                <button
                  onClick={() => { setPreviewAgentId(pendingAgent.id); setPendingAgentId(null); }}
                  className="px-4 py-2 text-sm font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors"
                >
                  Continue — nothing will be applied
                </button>
              </div>
            </div>
          ) : (
            /* ── Step 1: pick an agent from the sample roster ── */
            <>
              <div>
                <div className="text-xs font-semibold text-amber-700 mb-2 flex items-center gap-2">
                  <Icon name="exclamation-triangle" className="w-3.5 h-3.5" />
                  Sample roster · no policy assigned
                </div>
                <div className="space-y-2">
                  {agents.filter(a => !a.currentPolicy).map(agent => (
                    <button
                      key={agent.id}
                      onClick={() => setPendingAgentId(agent.id)}
                      className="w-full flex items-center justify-between p-3 bg-amber-50 hover:bg-amber-100 rounded-lg border border-amber-200 transition-colors text-left"
                    >
                      <div className="flex items-center gap-3">
                        <Icon name="cpu-chip" className="w-4 h-4 text-amber-600" />
                        <span className="text-sm font-medium text-slate-900">{agent.name}</span>
                      </div>
                      <span className="text-xs text-amber-600 font-medium">No policy</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="text-xs font-semibold text-slate-700 mb-2 flex items-center gap-2">
                  <Icon name="check-circle" className="w-3.5 h-3.5 text-emerald-500" />
                  Sample roster · policy already assigned (a real apply would override)
                </div>
                <div className="space-y-2 max-h-64 overflow-y-auto">
                  {agents.filter(a => a.currentPolicy).map(agent => {
                    const currentTemplate = templates.find(t => t.id === agent.currentPolicy);
                    return (
                      <button
                        key={agent.id}
                        onClick={() => setPendingAgentId(agent.id)}
                        className="w-full flex items-center justify-between p-3 bg-white hover:bg-slate-50 rounded-lg border border-slate-200 transition-colors text-left"
                      >
                        <div className="flex items-center gap-3">
                          <Icon name="cpu-chip" className="w-4 h-4 text-slate-500" />
                          <span className="text-sm font-medium text-slate-900">{agent.name}</span>
                        </div>
                        <span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                          {currentTemplate?.name || 'Unknown'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </Drawer>
    </div>
  );
}

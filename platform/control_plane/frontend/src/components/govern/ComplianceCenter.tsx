/**
 * ComplianceCenter — Interactive compliance framework management
 *
 * Features:
 * - Compliance Posture Strip with live metrics
 * - Governance Program Builder (6-phase wizard)
 * - Interactive checklists with checkboxes
 * - Evidence attachment and links
 * - Notes per control
 * - Progress tracking with visual indicators
 * - Data Sensitivity framework (PII/PHI/PCI)
 * - Export/audit trail
 * - Revalidation tracking
 * - Attestation management
 */

import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Icon } from './icons';
import {
  COMPLIANCE_CENTER_FRAMEWORKS,
  type ControlStatus,
  type ComplianceFramework,
  type ControlType,
  type ControlCriticality,
} from './mockData';
import UnifiedGuide, { COMPLIANCE_GUIDE } from './UnifiedGuide';
import { MockDataBadge, LiveDataBadge, ProvenanceBadge, PendingDataBadge } from './DataSourceIndicator';
// `./` not `../`: this file sits in components/govern/ alongside RegionCoverageBadge.tsx,
// while the surfaces that pioneered the floor idiom (data/AiEstateInventory.tsx,
// operations/HealthEvents.tsx) import it from one directory deeper.
import { FloorCountBadge } from './RegionCoverageBadge';
import {
  basisOf,
  bucketOf,
  tallyBasis,
  tallyBuckets,
  tallyChecklist,
  tallySeededChecklist,
  checklistCompletenessPct,
  CONTROL_BASIS_META,
  CONTROL_BUCKET_META,
  CONTROL_NO_VERDICT_META,
  CONTROL_STATUS_LABELS,
  type ControlBucket,
  type ControlProvenance,
  type BasisTally,
  type BucketTally,
  type ChecklistTally,
  type SeededChecklistTally,
} from './controlBasis';
import { SEEDED_CATALOG_PROVENANCE } from './seededControlStatuses';
import { governScpApi, governControlsApi, maturityApi, governAuditApi, type AwsConfigRulesResponse, type AwsScpResponse, type ControlStatus as ApiControlStatus, type MaturityAssessment, type GovernAuditEvent } from '../../api/client';
import { useControlEvaluation } from './useControlEvaluation';
// GuardrailsCoverage and FailingConfigRules consolidated into ConfigGuardrailsSideBySide
import { usePersistedState } from './usePersistedState';
import GovernPageLayout from './GovernPageLayout';
import Sr26MappingView from './Sr26MappingView';
// The ONE source of truth for what is known about SR 26-2. Imported, never restated.
import { SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED, SR26_NOT_ENFORCEABLE } from './sr26Provenance';
import ConformanceView from './ConformanceView';
import NistAiRmfView from './NistAiRmfView';
import EuAiActView from './EuAiActView';
import FinosAirView from './FinosAirView';
import OwaspLlmView from './OwaspLlmView';
import { useComplianceAttestations, controlDisplayFields } from './useComplianceAttestations';
import ConfigGuardrailsSideBySide from './ConfigGuardrailsSideBySide';
import PolicyObservability from './PolicyObservability';
import CriAiRmfView from './CriAiRmfView';
import OsfiE23View from './OsfiE23View';
import Iso42001View from './Iso42001View';
import MitreAtlasView from './MitreAtlasView';
import NaicAiView from './NaicAiView';
import CoreBadge from './CoreBadge';
import ConformityAssessmentWorkflow from './compliance/ConformityAssessmentWorkflow';
import FriaWizard from './compliance/FriaWizard';
import ComplianceGapGuidance from './compliance/ComplianceGapGuidance';
import SecurityHubFindingsPanel from './compliance/SecurityHubFindingsPanel';
import AISecurityControlsPanel from './compliance/AISecurityControlsPanel';
import { DataSourceInfo, getPageDataSources } from './DataSourceInfo';
// The shared em-dash for a value nothing measured. Imported rather than re-declared so
// "unmeasured" looks identical here and on every other Govern surface.
import { NOT_MEASURED } from './KpiProvenance';

// ─────────────────────────── Helpers ───────────────────────────

/**
 * Status vocabulary for the framework checklist.
 *
 * The LABELS come from `CONTROL_STATUS_LABELS` in controlBasis.ts and are not spelled here:
 * `not-started` must read "Not Assessed" and never "N/A", and that word is pinned by a unit
 * test, which needs it in a pure module. See that constant for the reasoning. Everything
 * else on this config is presentation (colour, icon) and stays local.
 *
 * One config drives four surfaces — the filter tiles in the stats row, the per-control
 * status badge, the editable status dropdown, and the Status column of the CSV export — so
 * the word is fixed in one place rather than per render site. AWS Config's own
 * `NOT_APPLICABLE` compliance type further down this file keeps its "N/A"/"Not applicable"
 * label: there the term is AWS's and it is accurate.
 */
const STATUS_CONFIG: Record<ControlStatus, { label: string; color: string; bgColor: string; icon: React.ReactNode }> = {
  'pass': { label: CONTROL_STATUS_LABELS['pass'], color: '#10b981', bgColor: 'bg-emerald-50 border-emerald-200 text-emerald-700', icon: <Icon name="check" className="w-3 h-3" /> },
  'in-progress': { label: CONTROL_STATUS_LABELS['in-progress'], color: '#f59e0b', bgColor: 'bg-amber-50 border-amber-200 text-amber-700', icon: <Icon name="circle-half" className="w-3 h-3" /> },
  'fail': { label: CONTROL_STATUS_LABELS['fail'], color: '#ef4444', bgColor: 'bg-rose-50 border-rose-200 text-rose-700', icon: <Icon name="x-mark" className="w-3 h-3" /> },
  'not-started': { label: CONTROL_STATUS_LABELS['not-started'], color: '#6b7280', bgColor: 'bg-slate-100 border-slate-200 text-slate-500', icon: <span>—</span> },
};

const CONTROL_TYPE_CONFIG: Record<ControlType, { label: string; color: string; bgColor: string; description: string }> = {
  'technical': {
    label: 'Technical',
    color: '#3b82f6',
    bgColor: 'bg-blue-50 border-blue-200 text-blue-700',
    description: 'Can be auto-detected from AWS services',
  },
  'non-technical': {
    label: 'Policy',
    color: '#8b5cf6',
    bgColor: 'bg-violet-50 border-violet-200 text-violet-700',
    description: 'Requires manual attestation (policy, process, or documentation)',
  },
  'hybrid': {
    label: 'Hybrid',
    color: '#f59e0b',
    bgColor: 'bg-amber-50 border-amber-200 text-amber-700',
    description: 'Has both technical and policy components',
  },
};

const CRITICALITY_CONFIG: Record<ControlCriticality, { label: string; color: string; bgColor: string; icon: React.ReactNode }> = {
  'critical': {
    label: 'Critical',
    color: '#dc2626',
    bgColor: 'bg-red-100 border-red-300 text-red-800',
    icon: <Icon name="exclamation-circle" className="w-3 h-3 inline-block align-middle" />,
  },
  'high': {
    label: 'High',
    color: '#ea580c',
    bgColor: 'bg-orange-100 border-orange-300 text-orange-800',
    icon: <Icon name="exclamation-triangle" className="w-3 h-3 inline-block align-middle" />,
  },
  'medium': {
    label: 'Medium',
    color: '#ca8a04',
    bgColor: 'bg-yellow-100 border-yellow-300 text-yellow-800',
    icon: <Icon name="circle-half" className="w-3 h-3 inline-block align-middle" />,
  },
  'low': {
    label: 'Low',
    color: '#16a34a',
    bgColor: 'bg-green-100 border-green-300 text-green-800',
    icon: <Icon name="check-circle" className="w-3 h-3 inline-block align-middle" />,
  },
};

/**
 * BasisChip — per-row provenance, so a reader can tell a measured `pass` from a seeded one.
 *
 * Deliberately one chip, not two. This is a dense two-up card grid where each control
 * already carries an id pill, a criticality badge and a control-type badge; a fourth and
 * fifth pill per row would cost more than it explains. So a control an evaluator could not
 * answer for renders the amber "No verdict" chip INSTEAD of its basis chip: that chip's
 * tooltip states the status beside it is unmeasured, which is the fact a reader needs, and
 * "No verdict" is self-evidently not "Measured".
 *
 * The `seeded` variant is intentionally quiet (slate on dashed slate) rather than loud.
 * It appears on roughly 800 of the 826 rows, and an alarming treatment repeated 800 times
 * stops being read at all - whereas a quiet chip next to two colourful ones still answers
 * "is this row backed by anything?" at a glance.
 */
function BasisChip({ control }: { control: ControlProvenance }) {
  const meta = control.basisUnreadable ? CONTROL_NO_VERDICT_META : CONTROL_BASIS_META[basisOf(control)];
  const detail = [meta.title, control.basisSource ? `Source: ${control.basisSource}` : null, control.basisNote]
    .filter(Boolean)
    .join('\n\n');

  return (
    <span
      className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border inline-flex items-center gap-1 cursor-help ${meta.className}`}
      title={detail}
    >
      <Icon name={meta.icon} className="w-3 h-3" />
      {meta.label}
    </span>
  );
}

/**
 * IllustrativeVerdictPill — the recovered seeded verdict, shown as a verdict-shaped thing
 * that cannot be mistaken for one.
 *
 * This is the row-level answer to "make the seeded rows visible again". The 759 literals
 * recovered into ./seededControlStatuses are displayed HERE and nowhere else, and four
 * separate properties keep the display from becoming a claim:
 *
 *   1. IT IS MONOCHROME. Slate text on a dashed slate border, in every case. The status
 *      word is rendered — "Compliant", "In Progress", "Gap" — but never in emerald, rose or
 *      amber, which is what made 649 seeded rows read as a green wall of passes. Colour on
 *      this page means "a backend said so"; nothing else may borrow it.
 *   2. IT IS PREFIXED. The word "Illustrative" precedes the verdict, in the same chip, so
 *      the qualifier cannot be separated from the value by scrolling, sorting, or a
 *      screenshot. A page-level badge and a legend both failed this test before.
 *   3. IT IS NOT THE STATUS CONTROL. The editable status `<select>` to the right of the row
 *      still shows `control.status` — "Not Assessed" — because that is the row's actual
 *      state of record and the thing an attestation write would replace. A reader comparing
 *      the two sees exactly the right thing: a suggestion beside an empty field.
 *   4. IT RENDERS ONLY FOR `bucketOf() === 'seeded'`. A measured or attested row has a real
 *      verdict and this pill is absent, so the literal underneath can never sit next to a
 *      measurement; and a row whose evaluator ran and could not answer gets no pill either
 *      (see the `bucketOf` doc — that adjacency is the original defect).
 *
 * The dashed border is the same treatment `CONTROL_BASIS_META.seeded` has always used for
 * the "Illustrative" basis chip beside it, so there is one visual language for "seeded" on
 * the row rather than two.
 */
function IllustrativeVerdictPill({ control }: { control: ControlProvenance }) {
  const seeded = control.seededStatus;
  // `bucketOf` is the single gate, so this component and the bucket tallies can never
  // disagree about which rows are seeded. `seeded == null` is re-checked only to narrow the
  // type for the index below; it is unreachable when the bucket is 'seeded'.
  if (bucketOf(control) !== 'seeded' || seeded == null) return null;

  return (
    <span
      className="text-[9px] font-semibold px-1.5 py-0.5 rounded border border-dashed border-slate-300 bg-slate-50 text-slate-500 inline-flex items-center gap-1 cursor-help"
      title={
        `Illustrative status: "${CONTROL_STATUS_LABELS[seeded]}".\n\n` +
        `${SEEDED_CATALOG_PROVENANCE.disclosure}\n\n` +
        `This row's actual status is "${CONTROL_STATUS_LABELS['not-started']}" — see the ` +
        `dropdown on the right. The value above is what the framework catalog authored ` +
        `before ${SEEDED_CATALOG_PROVENANCE.verdictCount} such literals were removed from ` +
        `the status field (commit ${SEEDED_CATALOG_PROVENANCE.flippedByCommit}); it is kept ` +
        `visible so the shape of the obligation is reviewable, and it is superseded the ` +
        `moment an attestation or an AWS evaluator supplies a real verdict for this control.`
      }
    >
      <Icon name="beaker" className="w-3 h-3" />
      Illustrative: {CONTROL_STATUS_LABELS[seeded]}
    </span>
  );
}

/**
 * The per-FIELD sibling of `IllustrativeVerdictPill`.
 *
 * `IllustrativeVerdictPill` covers `status`. This covers the other four catalog literals
 * (evidence, owner, lastReviewed, dueDate), which rode `||` fallbacks onto rows the
 * honesty regime reports as measured until 2026-11-02 — see `controlDisplayFields` and
 * the block on `ComplianceControl` in ./mockData.
 *
 * Deliberately tiny and unconditional: the CALLER has already asked
 * `controlDisplayFields` whether this field is illustrative, so putting the gate here as
 * well would give two places that can disagree about one row.
 */
function IllustrativeTag() {
  return (
    <span
      className="ml-1 text-[8px] font-semibold px-1 py-px rounded border border-dashed border-slate-300 bg-slate-50 text-slate-500 cursor-help"
      title={
        'Illustrative — authored in the framework catalog, not measured and not attested. ' +
        `${SEEDED_CATALOG_PROVENANCE.disclosure}\n\n` +
        'The backend supplied no value for this field on this row. A catalog literal is ' +
        'shown here only because the row is not measured; the moment an attestation or an ' +
        'AWS evaluator supplies one, this is replaced and never shown again.'
      }
    >
      Illustrative
    </span>
  );
}

/**
 * ControlTypePct — the measured pass rate for one control type, or an honest dash.
 *
 * Extracted into a component because the same `0%`-on-nothing-measured defect was written
 * out three times in the control-type panel (technical / policy / hybrid), each with its own
 * colour classes and its own copy of the arithmetic. Three copies is three places for the
 * null arm to drift, which is how six framework views each ended up with a different `: 0`
 * guard — one painting 0% emerald and another painting it rose.
 *
 * `null` renders the shared unmeasured dash and NO BAR AT ALL. A zero-width bar in the
 * type's own colour still reads as a measured zero; an empty track reads as "no figure",
 * which is the truth. Same rule as the framework selector tiles below.
 */
function ControlTypePct({
  stats,
  barClass,
  trackClass,
  textClass,
}: {
  stats: { passing: number; applicable: number; total: number; pct: number | null; illustrative: number };
  barClass: string;
  trackClass: string;
  textClass: string;
}) {
  if (stats.pct === null) {
    return (
      <div
        className="flex items-center gap-1 cursor-help"
        title={
          `None of the ${stats.total} controls of this type carries a backend verdict, so there is no ` +
          `pass rate to show. NOT 0% — that would say every one of them was assessed and failed.` +
          (stats.illustrative > 0
            ? ` ${stats.illustrative} of them display an illustrative catalog literal, which is excluded ` +
              `from this figure.`
            : '')
        }
      >
        <div className={`flex-1 h-1 ${trackClass} rounded-full overflow-hidden`} />
        <span className={`text-[10px] ${textClass} font-medium`}>{NOT_MEASURED}</span>
      </div>
    );
  }
  return (
    <div
      className="flex items-center gap-1 cursor-help"
      title={
        `${stats.passing} of the ${stats.applicable} controls of this type that carry a BACKEND verdict are ` +
        `compliant. The other ${stats.total - stats.applicable} of ${stats.total} are outside both sides of ` +
        `the fraction.` +
        (stats.illustrative > 0 ? ` ${stats.illustrative} of those display an illustrative literal.` : '')
      }
    >
      <div className={`flex-1 h-1 ${trackClass} rounded-full overflow-hidden`}>
        <div className={`h-full ${barClass} rounded-full`} style={{ width: `${stats.pct}%` }} />
      </div>
      <span className={`text-[10px] ${textClass} font-medium`}>{stats.pct}%</span>
    </div>
  );
}

// ─────────────────────────── Framework Control Mapping ───────────────────────────
// Maps governance tasks to specific framework controls they satisfy
// This enables showing how one implementation satisfies multiple frameworks

interface FrameworkControlMapping {
  taskId: string;
  taskName: string;
  description: string;
  deliverable: string;
  template?: boolean;
  platform?: string;
  satisfies: {
    /** Must be a `shortName` in COMPLIANCE_CENTER_FRAMEWORKS to resolve a checklist. */
    framework: string;
    /**
     * Control references. Each SHOULD name a control in that framework's checklist, and every
     * consumer resolves it through `splitControlRefs` / CONTROL_REF_INDEX (below) rather than
     * trusting the string: a reference resolves if it equals a `ComplianceControl.id`, or a
     * `ComplianceControl.section` that names exactly one control in that framework.
     *
     * MEASURED 2026-09-14: 36 of the 155 references here resolve to nothing - EU AI Act 18/18
     * (uses an EU-TRANS-1 scheme where the checklist ids are article numbers, 'Art.13'),
     * CRI FS AI RMF 7/15 ('GV-1' vs 'CRI-GV-1.1.1'), OWASP Agentic 6/6 (no checklist exists
     * for it at all), OSFI E-23 3/7 ('E23-DATA-1' where the families are GOV/DEV/VAL/IMP/MON/
     * INV), OWASP LLM 1/15 ('LLM06-3' where LLM06 carries only -1 and -2), NIST AI RMF 1/14
     * ('MEASURE 3.2', a subcategory this checklist stops short of). The other 119 resolve:
     * 106 by id, and 13 NIST references by section - they carry published AI RMF subcategory
     * identifiers ('GOVERN 1.1'), which are verbatim the `section` of exactly one control each.
     *
     * UPDATED 2026-10-23: the OSFI E-23 three are REPAIRED, so the figure is now 33 of 155 and
     * OSFI E-23 resolves 7 of 7. 'E23-DATA-1' -> 'E23-DEV-2', 'E23-MOD-1' -> 'E23-DEV-1' and
     * 'E23-TP-1' -> 'E23-DEV-4'; each is commented at its own site with why that target is the
     * one the task delivers. They qualified under the "internally MIXED" rule below: none of
     * the three was defined anywhere in the repo, no E-23 publication carries a DATA, MOD or TP
     * family, and their siblings in the same lists resolve - so they were unambiguous rather
     * than a second namespace, exactly like the two FINOS ids already repaired. Their `section`
     * labels ('Data', 'Model', 'Third-Party') named no E-23 heading either and now cite §D.2;
     * the guideline's real structure is lettered A-D (see ../osfiE23Provenance.ts).
     *
     * UPDATED 2026-10-24: ALL ELEVEN CRI FS AI RMF entries are repaired, against the framework's
     * published Risk and Control Matrix v1.0 rather than against another surface. CRI now
     * resolves 16 of 16 and the unresolved figure is 26 of 156.
     *
     * The CRI references were worse than "7 of 15 unresolved" made them look, because the 8 that
     * DID resolve were the misleading ones. The FS AI RMF has exactly four Functions - GV, MP,
     * MS, MG - with four-level control objective ids shaped 'GV-1.1.1' (both verified from CRI's
     * Guidebook; see `CRI_FS_AI_RMF_FUNCTIONS` and `CRI_FS_AI_RMF_CONTROL_ID_PATTERN` in
     * ../criFsAiRmfProvenance.ts). Against that, the old entries were three different defects
     * wearing one coat:
     *   - 'GV-1'..'GV-4' (5 refs) named real CRI CATEGORIES at the wrong level, so they could
     *     never resolve to a control - and two of the four named a category about an unrelated
     *     subject ('GV-4' is "Bolstering a Risk-Aware Culture", cited for risk appetite).
     *   - 'DG-1', 'DG-2' (2 refs) named a family that exists in neither CRI nor this repo.
     *   - 'MD-', 'VT-', 'DM-', 'TP-', 'CP-' (8 refs) named families that exist in NO CRI
     *     Function, yet resolved anyway, because AVA's own CRI checklist carries 44 rows under
     *     exactly those prefixes (274 rendered, minus CRI's published 230). A resolving
     *     reference to an AVA-authored id, rendered as a CRI control, is a quieter falsehood
     *     than an unresolved one: nothing in the UI marks it, and the "Not in AVA checklist"
     *     disclosure below cannot fire for it.
     * Each of the eleven is commented at its own site with the published control objective name
     * and the sentence of CRI's that makes it the right target. Where CRI does not cover a
     * task's whole subject the mapping now UNDER-claims and says so (data governance, which the
     * instrument has no category for) rather than reaching for a fifth family.
     *
     * The remaining 33 are NOT all the same defect. Where a framework is internally consistent
     * (EU, OWASP Agentic) the references are a deliberate second namespace - published framework
     * identifiers rather than this app's ids - and re-pointing them means re-deriving each
     * mapping by meaning, which no id transform can do. Where a framework is internally MIXED
     * (CRI, OWASP LLM, and the one NIST outlier - 9 references now that OSFI's 3 are fixed) the
     * odd ones out are simply wrong, since their siblings in the same list resolve.
     *
     * Not repaired: choosing the EU namespace and re-deriving those mappings is a design
     * decision, and guessing them would invent cross-framework claims that no source supports.
     * Five instances HAVE been repaired. Two in the 'guardrails' task below: 'AIR-P-001' and
     * 'AIR-P-002' belonged to neither namespace - not published FINOS ids (the published
     * families are AIR-OP/SEC/RC/PREV/DET) and not checklist ids - so they were unambiguous,
     * and FINOS AIR now resolves 14 of 14. Three are the OSFI E-23 ids above.
     *
     * Until then the 33 are reported, not hidden: they are excluded from every mapped-control
     * count in the program builder, and the counts that exclude them say so - per framework in
     * the comparison table's "Mapped Refs" column and the coverage cards, and per reference in
     * a task's expanded framework list.
     */
    controls: string[];
    section?: string;
  }[];
  phase: string;
  category: 'governance' | 'data' | 'model' | 'validation' | 'deployment' | 'monitoring' | 'security' | 'consumer';
}

const UNIFIED_CONTROL_MAPPINGS: FrameworkControlMapping[] = [
  // Governance & Charter
  {
    taskId: 'gov-charter',
    taskName: 'AI Governance Charter',
    description: 'Establish written AI governance program with purpose, scope, authority, and accountability.',
    deliverable: 'AI Governance Charter',
    template: true,
    phase: 'foundation',
    category: 'governance',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['GOVERN 1.1', 'GOVERN 1.4'], section: 'GOVERN' },
      { framework: 'SR 26-2', controls: ['GOV-2', 'GOV-3'], section: '§VI' },
      { framework: 'EU AI Act', controls: ['EU-QMS-1'], section: 'Art. 17' },
      // 'GV-1', 'GV-2' -> 'CRI-GV-1.4.1', 'CRI-GV-2.1.1'. GV-1 and GV-2 are real CRI
      // CATEGORY ids, not control objectives, so neither was citable and neither resolved.
      // GV-1.4.1 is "AI Risk Management Framework" — the written framework itself, which
      // "specif[ies] roles, responsibilities, and mechanisms for oversight and escalation";
      // GV-2.1.1 is "AI Risk Management Roles and Responsibilities", which establishes
      // "decision-making authority, escalation, and accountability". Between them they are
      // the charter's purpose/scope and its authority/accountability.
      { framework: 'CRI FS AI RMF', controls: ['CRI-GV-1.4.1', 'CRI-GV-2.1.1'], section: 'GV-1.4 Transparency & Documentation; GV-2.1 Roles & Responsibilities' },
      { framework: 'ISO 42001', controls: ['ISO-5.1', 'ISO-5.2'], section: 'Cl. 5' },
      { framework: 'NAIC', controls: ['NAIC-B1', 'NAIC-B2'], section: 'Exhibit B' },
      { framework: 'OSFI E-23', controls: ['E23-GOV-1'], section: 'Governance' },
      { framework: 'FINOS AIR', controls: ['AIR-RC-022'], section: 'Regulatory & Compliance' },
    ],
  },
  {
    taskId: 'gov-committee',
    taskName: 'AI Governance Committee',
    description: 'Form cross-functional committee: CRO, CDO, CISO, Legal, Business, Technology with defined roles.',
    deliverable: 'Committee Charter with Roles',
    template: true,
    phase: 'foundation',
    category: 'governance',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['GOVERN 1.4'], section: 'GOVERN' },
      { framework: 'SR 26-2', controls: ['GOV-2'], section: '§VI Roles and Responsibilities' },
      // 'GV-3' -> 'CRI-GV-2.3.3'. GV-3 is the CATEGORY "Building an AI Risk Management
      // Workforce" — not a control objective, and not this subject either. GV-2.3.3 is
      // "AI Governance Structure", published verbatim as "an AI governance structure, such
      // as a committee with senior leaders from business, technology, risk, and legal",
      // which is this task exactly.
      { framework: 'CRI FS AI RMF', controls: ['CRI-GV-2.3.3'], section: 'GV-2.3 Accountability of Executive Leadership' },
      { framework: 'ISO 42001', controls: ['ISO-5.1'], section: 'Cl. 5' },
      { framework: 'NAIC', controls: ['NAIC-B2'], section: 'Exhibit B' },
    ],
  },
  {
    taskId: 'risk-appetite',
    taskName: 'AI Risk Appetite Statement',
    description: 'Define organizational tolerance for AI risk including thresholds for performance, bias, and operational risk.',
    deliverable: 'AI Risk Appetite Statement',
    template: true,
    phase: 'foundation',
    category: 'governance',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['GOVERN 1.1'], section: 'GOVERN' },
      // 'GV-4' -> 'CRI-GV-2.3.2'. GV-4 is the CATEGORY "Bolstering a Risk-Aware Culture",
      // which is a different subject as well as the wrong level. GV-2.3.2 is "AI Risk
      // Appetite and Thresholds" — "establishing and approving the organization's risk
      // appetite and tolerance thresholds for AI systems" — i.e. this deliverable.
      { framework: 'CRI FS AI RMF', controls: ['CRI-GV-2.3.2'], section: 'GV-2.3 Accountability of Executive Leadership' },
      { framework: 'ISO 42001', controls: ['ISO-6.1'], section: 'Cl. 6' },
      { framework: 'OSFI E-23', controls: ['E23-GOV-2'], section: 'Governance' },
      { framework: 'NAIC', controls: ['NAIC-B13'], section: 'Exhibit B §3k' },
    ],
  },
  // Inventory & Registry
  {
    taskId: 'ai-inventory',
    taskName: 'AI Systems Inventory',
    description: 'Maintain comprehensive catalog of all AI/ML models, agents, and systems with metadata.',
    deliverable: 'AI Model Registry',
    platform: '/govern/models',
    phase: 'foundation',
    category: 'governance',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['GOVERN 5.1'], section: 'GOVERN' },
      { framework: 'SR 26-2', controls: ['GOV-1'], section: '§VI Model Inventory' },
      { framework: 'EU AI Act', controls: ['EU-REG-1'], section: 'Art. 49' },
      // 'GV-3' -> 'CRI-GV-1.6.1'. Same bad reference as the committee task above, pointing
      // at a category for a second unrelated subject. GV-1.6.1 is "AI Inventory
      // Management", published as "a regularly updated inventory of its AI systems,
      // including purpose, data sources, responsible personnel, risk ratings, criticality,
      // dependencies" — the metadata catalog this task delivers. Its category, GV-1.6, is
      // literally "Building the AI Inventory".
      { framework: 'CRI FS AI RMF', controls: ['CRI-GV-1.6.1'], section: 'GV-1.6 Building the AI Inventory' },
      { framework: 'ISO 42001', controls: ['ISO-8.3'], section: 'Cl. 8' },
      { framework: 'NAIC', controls: ['NAIC-A1', 'NAIC-A2', 'NAIC-A3', 'NAIC-C1'], section: 'Exhibit A & C' },
      { framework: 'OSFI E-23', controls: ['E23-INV-1'], section: 'Inventory' },
    ],
  },
  // Data Governance
  {
    taskId: 'data-governance',
    taskName: 'AI Data Governance Policy',
    description: 'Define data quality, lineage, classification, access controls, retention, and privacy requirements.',
    deliverable: 'AI Data Governance Policy',
    platform: '/govern/data',
    phase: 'policies',
    category: 'data',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['MAP 1.1'], section: 'MAP' },
      { framework: 'SR 26-2', controls: ['DEV-2'], section: '§IV Model Development' },
      { framework: 'EU AI Act', controls: ['EU-DATA-1', 'EU-DATA-2'], section: 'Art. 10' },
      // 'DG-1', 'DG-2' -> 'CRI-MS-2.10.1', 'CRI-MS-2.10.3'. There is no DG family in the
      // FS AI RMF; the four Functions are GV/MP/MS/MG (see ../criFsAiRmfProvenance.ts,
      // `CRI_FS_AI_RMF_FUNCTIONS`), and 'DG-1'/'DG-2' were defined nowhere in the repo
      // either, so they resolved to nothing and rendered no chip while still counting.
      //
      // CRI publishes NO dedicated data-governance category — checked against the Risk and
      // Control Matrix, not inferred — so the obligations are distributed, and this mapping
      // claims only the part CRI actually carries: MS-2.10.1 "Initial Privacy Risk
      // Assessment" (data collection, processing and retention risk) and MS-2.10.3 "Data
      // Consent and Management" (consent status, access requests, preventing use of
      // withdrawn or erased data in training and post-deployment). The data QUALITY and
      // LINEAGE halves of this task have no clean CRI control objective home: the nearest,
      // MP-1.6.2 "Data Interdependency and Provenance Documentation", is a requirements
      // control rather than a policy one. Under-claiming here is deliberate — the task
      // still satisfies the two cited objectives, and inventing a third reference to cover
      // quality and lineage would assert a CRI obligation that is not there.
      { framework: 'CRI FS AI RMF', controls: ['CRI-MS-2.10.1', 'CRI-MS-2.10.3'], section: 'MS-2.10 Measuring Privacy' },
      { framework: 'ISO 42001', controls: ['ISO-7.5'], section: 'Cl. 7' },
      { framework: 'NAIC', controls: ['NAIC-B6', 'NAIC-D1', 'NAIC-D3'], section: 'Exhibit B & D' },
      // 'E23-DATA-1' -> 'E23-DEV-2'. There is no DATA family in OSFI E-23; the six are
      // GOV/DEV/VAL/IMP/MON/INV, and nothing anywhere in the repo defines 'E23-DATA-1'.
      // This was one of the "internally MIXED" cases the doc comment above measured (OSFI
      // 3 of 7) — its siblings 'E23-GOV-1', 'E23-GOV-2', 'E23-INV-1' and 'E23-VAL-1' all
      // resolve, so the odd one out was simply wrong rather than a second namespace, which
      // is what makes it safe to re-point by meaning. 'E23-DEV-2' is "Data quality,
      // relevance, and representativeness assessed" — the data-quality obligation this
      // task actually delivers. `section` was 'Data', which names no E-23 heading either;
      // the guideline's structure is lettered A-D, so it now cites §D.2.
      { framework: 'OSFI E-23', controls: ['E23-DEV-2'], section: '§D.2 Development' },
      { framework: 'FINOS AIR', controls: ['AIR-OP-019', 'AIR-RC-001'], section: 'Operational & Regulatory' },
    ],
  },
  {
    taskId: 'data-privacy',
    taskName: 'Data Privacy & PII Protection',
    description: 'Implement PII detection, redaction, and consumer data protection measures.',
    deliverable: 'Privacy Controls',
    platform: '/secure/guardrails',
    phase: 'technology',
    category: 'data',
    satisfies: [
      { framework: 'EU AI Act', controls: ['EU-DATA-3'], section: 'Art. 10' },
      { framework: 'NAIC', controls: ['NAIC-B6', 'NAIC-D6', 'NAIC-D11'], section: 'Exhibit B & D' },
      { framework: 'OWASP LLM', controls: ['LLM06-1', 'LLM06-2'], section: 'LLM06' },
      { framework: 'MITRE ATLAS', controls: ['ATLAS-EXF-2'], section: 'Exfiltration' },
    ],
  },
  // Model Development & Validation
  {
    taskId: 'model-documentation',
    taskName: 'Model Documentation (Model Cards)',
    description: 'Document model design, objectives, methodology, assumptions, limitations, and intended use.',
    deliverable: 'Model Card Template',
    template: true,
    phase: 'processes',
    category: 'model',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['MAP 3.1'], section: 'MAP' },
      { framework: 'SR 26-2', controls: ['DEV-1', 'DEV-4'], section: '§IV Model Development' },
      { framework: 'EU AI Act', controls: ['EU-DOC-1', 'EU-DOC-2'], section: 'Art. 11' },
      // 'MD-1' -> 'CRI-MP-2.1.2'. No MD family exists in the FS AI RMF. Unlike 'DG-1' this
      // reference DID resolve — AVA's CRI checklist carries 44 rows under its own
      // MD/VT/DM/TP/CP families (274 - CRI's published 230), so the citation silently
      // presented an AVA-authored control id as a CRI one. MP-2.1.2 is "Assumptions and
      // Limitations Documentation": "documents the assumptions and limitations associated
      // with the AI system's existing and potential learning tasks", which is the model
      // card's content and is almost verbatim this task's own description.
      { framework: 'CRI FS AI RMF', controls: ['CRI-MP-2.1.2'], section: 'MP-2.1 AI System Task & Methodology' },
      { framework: 'NAIC', controls: ['NAIC-C5', 'NAIC-C6', 'NAIC-C11'], section: 'Exhibit C' },
      // 'E23-MOD-1' -> 'E23-DEV-1'. No MOD family exists in OSFI E-23 and 'E23-MOD-1' is
      // defined nowhere in the repo. 'E23-DEV-1' is "Model rationale, methodology, and
      // assumptions documented", which is precisely what a model card is. `section` was
      // 'Model' and now cites the guideline's real lettered heading, §D.2.
      { framework: 'OSFI E-23', controls: ['E23-DEV-1'], section: '§D.2 Development' },
    ],
  },
  {
    taskId: 'model-validation',
    taskName: 'Independent Model Validation',
    description: 'Perform independent validation by qualified personnel covering conceptual soundness and outcomes.',
    deliverable: 'Validation Procedures',
    platform: '/govern/models',
    phase: 'processes',
    category: 'validation',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['MEASURE 1.1'], section: 'MEASURE' },
      { framework: 'SR 26-2', controls: ['VAL-1', 'VAL-2', 'VAL-3', 'VAL-4'], section: '§V Components of Model Validation' },
      // 'VT-1', 'VT-2' -> 'CRI-MS-1.3.1', 'CRI-MS-2.5.1'. No VT family exists in the FS AI
      // RMF. MS-1.3.1 is "Independent Expert Evaluation and Stakeholder Consultation",
      // which involves "internal experts (external to front-line development) and
      // independent assessors, including robust testing functions" — the independence and
      // qualification half of this task. MS-2.5.1 is "Validation and Reliability Testing
      // Process", published "with oversight or input from the MRM program and independent
      // model validation functions" — the validation-scope half.
      { framework: 'CRI FS AI RMF', controls: ['CRI-MS-1.3.1', 'CRI-MS-2.5.1'], section: 'MS-1.3 External Assessment; MS-2.5 Validity & Reliability' },
      { framework: 'NAIC', controls: ['NAIC-C7', 'NAIC-C8'], section: 'Exhibit C §8' },
      { framework: 'OSFI E-23', controls: ['E23-VAL-1'], section: 'Validation' },
    ],
  },
  // Bias & Fairness
  {
    taskId: 'bias-testing',
    taskName: 'Bias Testing & Fairness Analysis',
    description: 'Conduct bias testing, protected class analysis, proxy variable detection, and adverse impact assessment.',
    deliverable: 'Fairness Testing Reports',
    platform: '/govern/models',
    phase: 'processes',
    category: 'validation',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['MEASURE 2.3'], section: 'MEASURE' },
      { framework: 'EU AI Act', controls: ['EU-BIAS-1', 'EU-BIAS-2'], section: 'Art. 10' },
      // 'CP-1' -> 'CRI-MS-2.11.1'. No CP family exists in the FS AI RMF. MS-2.11.1 is
      // "Context-Specific Fairness and Bias Evaluation" — the framework's ONE control
      // objective for this subject, under Sub-Category MS-2.11 "Measuring
      // Nondiscrimination" — and it is published as "examining potential sources of bias
      // throughout the AI lifecycle, including systemic bias, statistical and computational
      // bias, and human cognitive bias". That row was itself mislabelled until 2026-10-24
      // (it described a privacy subject), so this citation and that row were repaired in the
      // same pass; see mockData.ts at MS-2.11 and ../criFsAiRmfProvenance.ts.
      { framework: 'CRI FS AI RMF', controls: ['CRI-MS-2.11.1'], section: 'MS-2.11 Measuring Nondiscrimination' },
      { framework: 'NAIC', controls: ['NAIC-MB-1', 'NAIC-MB-2', 'NAIC-MB-3', 'NAIC-B3'], section: 'Model Bulletin' },
    ],
  },
  // Security & Adversarial
  {
    taskId: 'security-controls',
    taskName: 'AI Security Controls',
    description: 'Implement prompt injection defense, input validation, rate limiting, and adversarial attack prevention.',
    deliverable: 'Security Configuration',
    platform: '/secure/guardrails',
    phase: 'technology',
    category: 'security',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['MEASURE 2.7'], section: 'MEASURE' },
      { framework: 'OWASP LLM', controls: ['LLM01-1', 'LLM01-2', 'LLM04-1', 'LLM04-2'], section: 'LLM01 & LLM04' },
      { framework: 'MITRE ATLAS', controls: ['ATLAS-IA-2', 'ATLAS-STG-1', 'ATLAS-STG-2'], section: 'Initial Access & Staging' },
      { framework: 'EU AI Act', controls: ['EU-ROB-1'], section: 'Art. 15' },
      { framework: 'NAIC', controls: ['NAIC-B4'], section: 'Exhibit B §3b' },
    ],
  },
  // Monitoring & Observability
  {
    taskId: 'continuous-monitoring',
    taskName: 'Continuous Monitoring & Observability',
    description: 'Deploy monitoring for drift, accuracy, performance degradation with alerts and dashboards.',
    deliverable: 'Monitoring Stack',
    platform: '/observability',
    phase: 'technology',
    category: 'monitoring',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['MANAGE 3.1'], section: 'MANAGE' },
      { framework: 'SR 26-2', controls: ['USE-2'], section: '§IV Model Use' },
      { framework: 'EU AI Act', controls: ['EU-MON-1'], section: 'Art. 72' },
      // 'DM-1' -> 'CRI-MS-2.4.1'. No DM family exists in the FS AI RMF. MS-2.4.1 is "AI
      // Monitoring and Anomaly Detection", published as monitoring "the functionality,
      // reliability, and behavior of the AI system and its components in production ...
      // alerting stakeholders to any deviations or anomalies" — this task's drift,
      // degradation and alerting, under category MS-2.4 "Monitoring Deployed AI Systems".
      { framework: 'CRI FS AI RMF', controls: ['CRI-MS-2.4.1'], section: 'MS-2.4 Monitoring Deployed AI Systems' },
      { framework: 'ISO 42001', controls: ['ISO-9.1'], section: 'Cl. 9' },
      { framework: 'NAIC', controls: ['NAIC-C9'], section: 'Exhibit C §8' },
      { framework: 'MITRE ATLAS', controls: ['ATLAS-IMP-1'], section: 'Impact' },
    ],
  },
  // Incident Response
  {
    taskId: 'incident-response',
    taskName: 'AI Incident Response Plan',
    description: 'Define incident response procedures, escalation paths, and remediation processes for AI failures.',
    deliverable: 'IR Playbook',
    template: true,
    phase: 'operate',
    category: 'monitoring',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['MANAGE 1.1'], section: 'MANAGE' },
      { framework: 'EU AI Act', controls: ['EU-INC-1'], section: 'Art. 73' },
      { framework: 'ISO 42001', controls: ['ISO-10.1'], section: 'Cl. 10' },
      { framework: 'MITRE ATLAS', controls: ['ATLAS-IMP-3'], section: 'Impact' },
    ],
  },
  // Transparency & Explainability
  {
    taskId: 'transparency',
    taskName: 'Transparency & Explainability',
    description: 'Provide explanations for AI decisions, consumer disclosures, and regulatory reporting.',
    deliverable: 'Explainability API',
    platform: '/govern/models',
    phase: 'processes',
    category: 'consumer',
    satisfies: [
      { framework: 'EU AI Act', controls: ['EU-TRANS-1', 'EU-TRANS-2'], section: 'Art. 13-14' },
      { framework: 'NAIC', controls: ['NAIC-MB-6', 'NAIC-MB-7', 'NAIC-B16'], section: 'Exhibit B & Model Bulletin' },
      // 'CP-2' -> 'CRI-MS-2.9.1', 'CRI-MS-2.9.2'. No CP family exists in the FS AI RMF.
      // Sub-Category MS-2.9 "Measuring Interpretability and Explainability" carries exactly
      // the two halves this task names: MS-2.9.1 "Model Explainability and Validation"
      // ("clear and structured explanations of its AI models ... feature importance,
      // decision pathways") is the Explainability API deliverable, and MS-2.9.2
      // "Interpretability and Decision Context" ("decision rationales are structured to be
      // accessible to technical teams, end-users, and external stakeholders") is the
      // consumer-disclosure half. Two references where there was one, because the task
      // genuinely satisfies both and CRI separates them.
      { framework: 'CRI FS AI RMF', controls: ['CRI-MS-2.9.1', 'CRI-MS-2.9.2'], section: 'MS-2.9 Interpretability & Explainability' },
    ],
  },
  // Human Oversight
  {
    taskId: 'human-oversight',
    taskName: 'Human Oversight & HITL',
    description: 'Implement human-in-the-loop workflows, approval gates, and override capabilities.',
    deliverable: 'HITL Workflows',
    platform: '/secure',
    phase: 'processes',
    category: 'governance',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['MEASURE 3.2'], section: 'MEASURE' },
      { framework: 'EU AI Act', controls: ['EU-HO-1', 'EU-HO-2'], section: 'Art. 14' },
      { framework: 'OWASP LLM', controls: ['LLM08-2', 'LLM09-2'], section: 'LLM08-09' },
      { framework: 'NAIC', controls: ['NAIC-MB-4', 'NAIC-MB-5'], section: 'Model Bulletin' },
    ],
  },
  // Third-Party / Vendor Management
  {
    taskId: 'vendor-management',
    taskName: 'Third-Party AI Risk Management',
    description: 'Assess and monitor third-party AI vendors, data sources, and model providers.',
    deliverable: 'Vendor Assessment Policy',
    template: true,
    phase: 'policies',
    category: 'governance',
    satisfies: [
      // 'TP-1', 'TP-2' -> 'CRI-GV-6.1.1', 'CRI-MG-3.1.5'. No TP family exists in the FS AI
      // RMF. Third-party risk is the framework's best-covered subject — GV-6.1 alone has 11
      // control objectives, the largest Sub-Category in the instrument — so this needed no
      // under-claiming. GV-6.1.1 is "Third-Party AI Evaluation and Selection" ("evaluating
      // and selecting third-party AI technologies ... procurement planning, due diligence,
      // evaluation, and contracting"), which is the assessment policy; MG-3.1.5 is
      // "Third-Party AI Risk Monitoring" ("monitors AI risks and benefits associated with
      // third-party resources (e.g., data, models, consultants) throughout the AI
      // lifecycle"), which is the monitoring half and reaches the data sources and model
      // providers this task names.
      { framework: 'CRI FS AI RMF', controls: ['CRI-GV-6.1.1', 'CRI-MG-3.1.5'], section: 'GV-6.1 Third-Party Risk Processes; MG-3.1 Monitoring Third-Party Risks' },
      { framework: 'EU AI Act', controls: ['EU-SC-1'], section: 'Art. 25' },
      { framework: 'ISO 42001', controls: ['ISO-8.4'], section: 'Cl. 8' },
      { framework: 'NAIC', controls: ['NAIC-B14', 'NAIC-C3', 'NAIC-D5'], section: 'Exhibit B, C, D' },
      { framework: 'OWASP LLM', controls: ['LLM05-1'], section: 'LLM05' },
      // 'E23-TP-1' -> 'E23-DEV-4'. No TP family exists in OSFI E-23 and 'E23-TP-1' is
      // defined nowhere in the repo. E-23 has no standalone third-party control; the only
      // one that reaches vendor models is 'E23-DEV-4', "AI/ML-specific risks addressed
      // (explainability, drift, third-party models)". `section` was 'Third-Party', which
      // is not an E-23 heading; it now cites §D.2.
      { framework: 'OSFI E-23', controls: ['E23-DEV-4'], section: '§D.2 Development' },
    ],
  },
  // Training & Awareness
  {
    taskId: 'training',
    taskName: 'AI Training & Awareness Program',
    description: 'Train workforce on AI risks, responsible use, prohibited practices, and governance procedures.',
    deliverable: 'Training Program',
    template: true,
    phase: 'operate',
    category: 'governance',
    satisfies: [
      { framework: 'NIST AI RMF', controls: ['GOVERN 3.2'], section: 'GOVERN' },
      { framework: 'SR 26-2', controls: ['USE-4'], section: '§IV Model Use' },
      { framework: 'ISO 42001', controls: ['ISO-7.2', 'ISO-7.3'], section: 'Cl. 7' },
      { framework: 'NAIC', controls: ['NAIC-B12'], section: 'Exhibit B §3j' },
    ],
  },
  // Guardrails & Content Filters
  {
    taskId: 'guardrails',
    taskName: 'Deploy Bedrock Guardrails',
    description: 'Configure content filters, PII detection, denied topics, and contextual grounding checks.',
    deliverable: 'Guardrail Configuration',
    platform: '/secure/guardrails',
    phase: 'technology',
    category: 'security',
    satisfies: [
      { framework: 'OWASP LLM', controls: ['LLM01-1', 'LLM02-1', 'LLM06-1', 'LLM06-3'], section: 'Multiple' },
      { framework: 'EU AI Act', controls: ['EU-ROB-1'], section: 'Art. 15' },
      { framework: 'MITRE ATLAS', controls: ['ATLAS-IA-2', 'ATLAS-EXF-2'], section: 'Access & Exfil' },
      // AIR-PREV-003 / AIR-PREV-017 were written 'AIR-P-001' / 'AIR-P-002' — a prefix that
      // exists in no FINOS AIR taxonomy. Every other id in this file's `satisfies` lists is a
      // real control id, and `efficiencyStats` counts these strings as distinct obligations
      // (`${sat.framework}::${c}`), so two of the four FINOS obligations this task claimed to
      // satisfy pointed at nothing that exists.
      { framework: 'FINOS AIR', controls: ['AIR-SEC-010', 'AIR-OP-004', 'AIR-OP-020', 'AIR-PREV-003', 'AIR-PREV-017'], section: 'Security & Preventative' },
    ],
  },
  // Runtime Safety Controls (FINOS AIR agentic risks)
  {
    taskId: 'runtime-safety',
    taskName: 'Runtime Safety Controls',
    description: 'Configure forbidden targets (blocklist), alignment drift detection, and reliability metrics for agentic AI.',
    deliverable: 'Runtime Safety Configuration',
    platform: '/govern/safety/runtime',
    phase: 'technology',
    category: 'security',
    satisfies: [
      { framework: 'FINOS AIR', controls: ['AIR-OP-014', 'AIR-OP-028', 'AIR-SEC-024', 'AIR-SEC-025'], section: 'Operational & Security' },
      { framework: 'OWASP Agentic', controls: ['T2', 'T6', 'T7', 'T12', 'T13'], section: 'Agentic Threats' },
    ],
  },
  // MCP Server Security
  {
    taskId: 'mcp-security',
    taskName: 'MCP Server Supply Chain Security',
    description: 'Secure MCP server registry, validate tool provenance, prevent supply chain compromise.',
    deliverable: 'MCP Security Controls',
    platform: '/govern/agents?tab=attack-surface',
    phase: 'technology',
    category: 'security',
    satisfies: [
      { framework: 'FINOS AIR', controls: ['AIR-SEC-026', 'AIR-SEC-027'], section: 'Security' },
      { framework: 'OWASP Agentic', controls: ['T17'], section: 'Supply Chain' },
      { framework: 'OWASP LLM', controls: ['LLM03-1', 'LLM03-2'], section: 'LLM03:2025' },
    ],
  },
];

// Get all unique framework names from the mappings
const getFrameworksFromMappings = (): string[] => {
  const frameworks = new Set<string>();
  UNIFIED_CONTROL_MAPPINGS.forEach(m => m.satisfies.forEach(s => frameworks.add(s.framework)));
  return Array.from(frameworks).sort();
};

// ─────────────────────────── Export Utilities ───────────────────────────

function downloadFile(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * CSV export.
 *
 * Carries a `Status Basis` column and a `Basis Source` column, because this file leaves
 * the product as an audit artifact and a status column with no provenance is the same
 * defect as a page with one blended score: a reader cannot tell which rows anything
 * measured. The header block states the split up front, so the numbers are qualified even
 * if the spreadsheet is opened and sorted by someone who never saw the page.
 */
function exportComplianceCSV(framework: ComplianceFramework, controlStates: Record<string, { checked: boolean; notes: string }>) {
  const timestamp = new Date().toISOString().split('T')[0];
  // `Provenance` and `Illustrative Status` are SEPARATE COLUMNS FROM `Status`, and the
  // separation is the whole point of the file leaving the product this way. A spreadsheet
  // gets sorted, filtered and pasted into a deck by someone who never saw the page, so the
  // illustrative verdict must not be able to land in the same column as a measured one — no
  // sort can merge two columns. `Status` holds only what the backend said; a seeded literal
  // appears only under `Illustrative Status`, and a reader filtering `Status = Compliant`
  // gets measured passes and nothing else.
  // FOUR MORE SPLIT COLUMNS, for the same reason `Status` and `Illustrative Status` are
  // split. Owner / Due Date / Last Reviewed / Evidence used to carry the catalog's
  // hand-authored literal whenever the backend record had no value for the field, on rows
  // whose Provenance column said "Measured" — including in `Evidence`, which the header
  // block below calls out as the only evidence column. One sort can never merge two
  // columns, so a reader filtering Provenance=Measured and reading `Evidence` now gets
  // backend-supplied evidence and nothing else.
  const headers = ['Control ID', 'Section', 'Control Label', 'Status', 'Provenance', 'Illustrative Status', 'Status Basis', 'Basis Source', 'Owner', 'Due Date', 'Last Reviewed', 'Evidence', 'Illustrative Owner', 'Illustrative Due Date', 'Illustrative Last Reviewed', 'Illustrative Evidence', 'User Checked', 'User Notes'];

  const rows: string[][] = [];
  framework.categories.forEach(cat => {
    cat.controls.forEach(ctrl => {
      const state = controlStates[ctrl.id] || { checked: false, notes: '' };
      const bucket = bucketOf(ctrl);
      const df = controlDisplayFields(ctrl);
      const measuredOnly = (f: { value?: string; provenance: string }) =>
        f.provenance === 'measured' ? (f.value ?? '') : '';
      const illustrativeOnly = (f: { value?: string; provenance: string }) =>
        f.provenance === 'illustrative' ? (f.value ?? '') : '';
      rows.push([
        ctrl.id,
        ctrl.section || '',
        ctrl.label,
        STATUS_CONFIG[ctrl.status].label,
        CONTROL_BUCKET_META[bucket].label,
        // Only for rows actually DISPLAYING a literal, so the export agrees with the screen
        // row for row. A superseded literal is in the JSON export, which is a debugging
        // artifact; this file is the audit artifact and must not show a stale verdict.
        bucket === 'seeded' && ctrl.seededStatus != null ? CONTROL_STATUS_LABELS[ctrl.seededStatus] : '',
        ctrl.basisUnreadable ? 'no-verdict' : basisOf(ctrl),
        ctrl.basisSource || (ctrl.autoDetectSource ? `(not evaluated; declared source ${ctrl.autoDetectSource})` : ''),
        measuredOnly(df.owner),
        measuredOnly(df.dueDate),
        measuredOnly(df.lastReviewed),
        measuredOnly(df.evidence),
        illustrativeOnly(df.owner),
        illustrativeOnly(df.dueDate),
        illustrativeOnly(df.lastReviewed),
        illustrativeOnly(df.evidence),
        state.checked ? 'Yes' : 'No',
        state.notes,
      ]);
    });
  });

  const basis = tallyBasis([framework]);
  const buckets = tallyBuckets([framework]);
  const seeded = tallySeededChecklist([framework]);
  const escape = (val: string) => `"${String(val).replace(/"/g, '""')}"`;
  const csvContent = [
    `# ${framework.name} Compliance Export`,
    `# Generated: ${timestamp}`,
    `# THREE BUCKETS, accounting for every row: ${buckets.measured} measured + ${buckets.seeded} illustrative + ${buckets.unassessed} not assessed = ${buckets.total}.`,
    `# Of the measured rows, ${basis.measured} came from a live AWS evaluator verdict and ${basis.attested} from a stored backend attestation. ONLY THESE ARE EVIDENCE.`,
    `# The ${buckets.seeded} illustrative rows carry a status literal authored into the frontend framework catalog. ${SEEDED_CATALOG_PROVENANCE.disclosure}`,
    `# Their verdicts are in the "Illustrative Status" column and NEVER in "Status". Do not sum, average or chart the two columns together.`,
    ...(seeded.passPct === null
      ? []
      : [`# For reference: ${seeded.pass} of ${seeded.seeded} illustrative rows say Compliant (${seeded.passPct}%). That is a statement about how this catalog was written, not about the estate.`]),
    `# The ${buckets.unassessed} not-assessed rows have no verdict of any kind. "Not assessed" is NOT "not applicable": the obligation binds and nobody has looked.`,
    ...(basis.unreadable > 0
      ? [`# ${basis.unreadable} row(s) are marked no-verdict: an evaluator ran and returned no usable result, which is neither a pass nor a fail. Those rows show no illustrative literal either, deliberately — a hand-authored verdict beside a failed real read is misleading.`]
      : []),
    '',
    headers.map(escape).join(','),
    ...rows.map(row => row.map(escape).join(',')),
  ].join('\n');

  downloadFile(csvContent, `${framework.shortName}_Compliance_${timestamp}.csv`, 'text/csv');
}

function generateComplianceReport(framework: ComplianceFramework, controlStates: Record<string, { checked: boolean; notes: string }>) {
  const timestamp = new Date().toISOString().split('T')[0];
  const allControls = framework.categories.flatMap(c => c.controls);
  const stats = {
    total: allControls.length,
    pass: allControls.filter(c => c.status === 'pass').length,
    inProgress: allControls.filter(c => c.status === 'in-progress').length,
    fail: allControls.filter(c => c.status === 'fail').length,
    notStarted: allControls.filter(c => c.status === 'not-started').length,
  };
  const checklistPct = checklistCompletenessPct(stats.pass, stats.total, stats.notStarted);
  const basis = tallyBasis([framework]);
  const buckets = tallyBuckets([framework]);
  const seededTally = tallySeededChecklist([framework]);

  const reportData = {
    reportTitle: `${framework.name} Compliance Report`,
    framework: framework.shortName,
    generatedDate: timestamp,
    lastAudit: framework.lastAudit,
    nextAudit: framework.nextAudit,
    // Two summaries, never one. `checklistCompleteness` counts status literals and is
    // reference data; `measuredCoverage` counts rows the backend answered for and is the
    // only part of this file that is evidence. The key was renamed from
    // `compliancePercentage` because nothing here measured compliance.
    // THE PROVENANCE NOTE WAS INVERTED AND IS CORRECTED HERE. It said
    // "checklistCompleteness counts seeded status literals from the frontend framework
    // catalog and is illustrative reference data, not a measurement" — true until
    // 2026-10-26, and backwards since: `status` is measured-only now, and the seeded
    // literals moved to their own field. A consumer who trusted the old sentence would
    // have discarded the only measured figure in the file as mock data.
    provenanceNote:
      'buckets partitions every control row into exactly one of three: measured + ' +
      'illustrative + notAssessed === total. measuredCoverage and checklistCompleteness are ' +
      'both computed over the MEASURED rows only - `status` carries a verdict only when a ' +
      'stored attestation or a live AWS evaluator supplied one, because every status literal ' +
      'in the frontend framework catalog is "not-started". illustrativeCompleteness is ' +
      'computed over a DISJOINT set of rows: those displaying an authored catalog literal ' +
      'that nothing measured. The two percentages share no row and must never be averaged, ' +
      'summed or charted on one axis. Per-control, `status` is the measured value, ' +
      '`seededStatus` is the authored literal, and `bucket` says which of the two (if ' +
      'either) the UI is displaying. `basisUnreadable: true` means an evaluator ran and ' +
      'returned no usable verdict - neither a pass nor a fail - and such a row deliberately ' +
      'displays no illustrative literal either. Both `percentage` fields are null when their ' +
      'denominator is empty; neither is 0, because 0% would say every row in it failed.',
    buckets: {
      measured: buckets.measured,
      illustrative: buckets.seeded,
      notAssessed: buckets.unassessed,
      total: buckets.total,
    },
    measuredCoverage: {
      measured: basis.measured,
      attested: basis.attested,
      /** Rows whose status did NOT come from the backend. Not the same as the illustrative bucket. */
      notBacked: basis.seeded,
      noVerdict: basis.unreadable,
      backed: basis.backed,
      total: basis.total,
      backedPct: basis.backedPct,
    },
    checklistCompleteness: {
      percentage: checklistPct,
      ...stats,
    },
    illustrativeCompleteness: {
      percentage: seededTally.passPct,
      illustrativeRows: seededTally.seeded,
      pass: seededTally.pass,
      inProgress: seededTally.inProgress,
      fail: seededTally.fail,
      recoveredFromCommit: SEEDED_CATALOG_PROVENANCE.sourceCommit,
      disclosure: SEEDED_CATALOG_PROVENANCE.disclosure,
    },
    categories: framework.categories.map(cat => ({
      name: cat.name,
      controls: cat.controls.map(ctrl => {
        const state = controlStates[ctrl.id] || { checked: false, notes: '' };
        const df = controlDisplayFields(ctrl);
        return {
          id: ctrl.id,
          status: ctrl.status,
          /** Which of the three buckets this row is in. `'seeded'` iff the UI shows `seededStatus`. */
          bucket: bucketOf(ctrl),
          /**
           * The authored catalog literal. `null` when there is none. Emitted even when the
           * bucket is `measured` — unlike the CSV, which omits a superseded literal — so a
           * reader of this file can see WHAT a real verdict replaced. That is a debugging
           * and review affordance; `bucket` is what says whether it is being displayed.
           */
          seededStatus: ctrl.seededStatus ?? null,
          label: ctrl.label,
          basis: basisOf(ctrl),
          basisSource: ctrl.basisSource,
          basisAt: ctrl.basisAt,
          basisUnreadable: ctrl.basisUnreadable ?? false,
          /**
           * SPLIT, like `status` / `seededStatus` above. These three used to be the raw
           * catalog literal whenever the backend had no value, on rows whose `basis` field
           * in this same object said `measured` or `attested`.
           *
           * `owner` / `dueDate` / `evidence` now hold a backend value or null. The
           * `illustrative*` keys hold the catalog literal and are emitted whatever the
           * bucket (as `seededStatus` is) so a reviewer can see what a real value
           * replaced — `bucket` is what says whether it is on screen.
           */
          owner: df.owner.provenance === 'measured' ? df.owner.value ?? null : null,
          dueDate: df.dueDate.provenance === 'measured' ? df.dueDate.value ?? null : null,
          lastReviewed: df.lastReviewed.provenance === 'measured' ? df.lastReviewed.value ?? null : null,
          evidence: df.evidence.provenance === 'measured' ? df.evidence.value ?? null : null,
          illustrativeOwner: ctrl.seededOwner ?? null,
          illustrativeDueDate: ctrl.seededDueDate ?? null,
          illustrativeLastReviewed: ctrl.seededLastReviewed ?? null,
          illustrativeEvidence: ctrl.seededEvidence ?? null,
          userChecked: state.checked,
          userNotes: state.notes,
        };
      }),
    })),
    // Same split as the control rows above. A gap list is the part of this report someone
    // ACTS on, so an illustrative owner or due date in an un-suffixed field is the worst
    // place for one.
    gaps: allControls.filter(c => c.status === 'fail').map(c => {
      const gdf = controlDisplayFields(c);
      return {
        id: c.id,
        label: c.label,
        basis: basisOf(c),
        owner: gdf.owner.provenance === 'measured' ? gdf.owner.value ?? null : null,
        dueDate: gdf.dueDate.provenance === 'measured' ? gdf.dueDate.value ?? null : null,
        illustrativeOwner: c.seededOwner ?? null,
        illustrativeDueDate: c.seededDueDate ?? null,
      };
    }),
  };

  downloadFile(JSON.stringify(reportData, null, 2), `${framework.shortName}_Compliance_Report_${timestamp}.json`, 'application/json');
}

// ───────────────── AWS Config walk bounds (shared by two surfaces) ─────────────────

/**
 * Did the bounded AWS Config walk stop short of the real rule set?
 *
 * `AwsConfigRulesResponse` carries no `truncated` flag, so the only signal is the
 * server's own `note`. `_fetch_config_rules` builds it from
 * `core/aws_paging.PageResult.note`, which words both bounds as "… the count is a floor,
 * not a total", and adds "… the compliant/noncompliant counts are floors" when the
 * compliance join specifically ran short.
 *
 * The detector therefore matches that FLOOR WORDING, not the mere presence of a note:
 * `get_config_rules` also appends a staleness stamp to the same field, and the live
 * response on this estate today is a complete 710-rule walk with `note` = "Cached 30s
 * ago". Treating "a note exists" as "truncated" would stamp a floor badge on an exact
 * count every time the cache served it — the mirror image of the defect this fixes.
 *
 * Returns the item count the server named, so the badge can say where the walk stopped.
 * Mirrors `catalogueTruncation` in operations/RemediationPlaybooks.tsx, which infers the
 * same thing from the same kind of note for the same reason.
 */
function configRulesTruncation(note?: string | null): { truncated: boolean; scanned: number | null } {
  if (!note || !/\bfloors?\b/i.test(note)) return { truncated: false, scanned: null };
  // "… paging stopped at its time budget after 2400 items …" (timed out), or
  // "… returned more than the 2400-item bound applied here …" (item cap).
  const m = /\bafter\s+(\d[\d,]*)\s+items\b/i.exec(note)
    ?? /\bthan the\s+(\d[\d,]*)-item bound\b/i.exec(note);
  const parsed = m ? Number(m[1].replace(/,/g, '')) : NaN;
  return { truncated: true, scanned: Number.isFinite(parsed) ? parsed : null };
}

/**
 * Which bound this Config response is under, read from the response's OWN FIELDS.
 *
 * `AwsConfigRulesResponse` now carries `truncated` / `rules_truncated` /
 * `compliance_truncated` / `scanned` explicitly, so the prose detector above is no longer
 * the primary signal — it is the COMPATIBILITY ARM and nothing else. This frontend ships
 * independently of the backend container and can be the newer of the two, so a missing
 * `truncated` means "that backend does not report this", which must degrade to the old
 * note-parsing behaviour rather than to an assumption of completeness. Hence
 * `=== true` / `=== false` rather than a truthiness test: `false` is a disclosure, and
 * `undefined` is not.
 *
 * `insufficient` is the direction the INSUFFICIENT_DATA bucket is bounded in, and it is
 * not the same direction as the three real verdicts:
 *   'ceiling'       the compliance join ran short, so every unread verdict defaulted into
 *                   that bucket and inflated it — at MOST this many (`≤`).
 *   'floor'         the rule enumeration ran short but the verdicts read were complete,
 *                   so the bucket can only grow as more rules are seen (`≥`).
 *   'indeterminate' both walks ran short. The bucket is inflated by unread verdicts AND
 *                   understated by unseen rules, so neither direction is defensible and
 *                   the tile asserts neither.
 * The three real verdicts are FLOORS under every truncated arm, so they are not modelled
 * per-direction.
 */
function configRulesBound(d?: AwsConfigRulesResponse | null): {
  truncated: boolean;
  scanned: number | null;
  insufficient: 'ceiling' | 'floor' | 'indeterminate' | null;
} {
  if (!d) return { truncated: false, scanned: null, insufficient: null };

  if (d.truncated === true || d.truncated === false) {
    const rules = d.rules_truncated === true;
    const comp = d.compliance_truncated === true;
    return {
      truncated: d.truncated,
      scanned: typeof d.scanned === 'number' ? d.scanned : null,
      insufficient: !d.truncated ? null
        : rules && comp ? 'indeterminate'
        : comp ? 'ceiling'
        : rules ? 'floor'
        // `truncated` is set but neither sub-flag is — a backend that reports the union
        // and not the split. Fall back to the stronger historical claim (the compliance
        // join is the one that inflates this bucket) rather than inventing completeness.
        : 'ceiling',
    };
  }

  // Older backend: no explicit fields at all. Exactly the previous behaviour, including
  // mapping a detected truncation onto the INSUFFICIENT_DATA ceiling.
  const prose = configRulesTruncation(d.note);
  return {
    truncated: prose.truncated,
    scanned: prose.scanned,
    insufficient: prose.truncated ? 'ceiling' : null,
  };
}

// ─────────────────────────── Compliance Posture Strip ───────────────────────────

interface PostureTileProps {
  title: string;
  metric: string | number;
  sub: string;
  tone: 'success' | 'warning' | 'danger' | 'default';
  onClick?: () => void;
  /**
   * Per-tile provenance badge.
   *
   * Required in practice, because this strip mixes provenance tile by tile: one tile is a
   * live AWS Config read, one is a count of backend-backed controls, and three are
   * arithmetic over seeded literals. The strip used to carry a single LIVE/Demo pill in
   * its header that vouched for all of them at once, which meant the seeded "Avg Framework
   * Score" inherited a green LIVE pill as soon as any attestation existed anywhere.
   */
  badge?: React.ReactNode;
  /** Longer explanation surfaced on hover - what exactly this number counts. */
  titleAttr?: string;
  /**
   * The backend's own honest-degrade `note`, printed verbatim, WHATEVER `live` says.
   *
   * `live: true` does not mean complete. A live Govern response still discloses its
   * staleness ("Cached 30s ago") and its bounds ("the count is a floor, not a total")
   * here, so a note shown only on the not-live arm is a note that disappears exactly
   * when the number has a green badge next to it - which is how a disclosed partial gets
   * presented as a complete answer.
   *
   * Clamped to two lines with the full string on hover: a bounded-walk caveat runs to a
   * couple of sentences and this tile sits in a four-up KPI row. The clamp hides nothing
   * that the hover text does not carry.
   */
  noteText?: string | null;
}

function PostureTile({ title, metric, sub, tone, onClick, badge, titleAttr, noteText }: PostureTileProps) {
  const toneColors = {
    success: 'text-emerald-600',
    warning: 'text-amber-600',
    danger: 'text-rose-600',
    default: 'text-slate-900',
  };

  return (
    <button
      onClick={onClick}
      title={titleAttr}
      className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm text-left hover:shadow-md transition-all"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">{title}</div>
        {badge}
      </div>
      <div className={`text-2xl font-semibold mt-1 ${toneColors[tone]}`}>{metric}</div>
      <div className="text-[11px] text-slate-400 mt-0.5">{sub}</div>
      {noteText && (
        <div className="text-[10px] text-slate-500 mt-1 line-clamp-2" title={noteText}>
          {noteText}
        </div>
      )}
    </button>
  );
}

// ─────────────────────────── Maturity Readiness Card ───────────────────────────

const MATURITY_LEVELS: Record<number, { label: string; color: string; description: string }> = {
  1: { label: 'Initial', color: '#ef4444', description: 'Ad-hoc processes, limited governance' },
  2: { label: 'Developing', color: '#f97316', description: 'Basic processes, emerging standards' },
  3: { label: 'Defined', color: '#eab308', description: 'Documented standards, consistent practices' },
  4: { label: 'Managed', color: '#22c55e', description: 'Measured processes, proactive governance' },
  5: { label: 'Optimizing', color: '#10b981', description: 'Continuous improvement, industry-leading' },
};

function MaturityReadinessCard() {
  const [expanded, setExpanded] = useState(false);
  const [maturityData, setMaturityData] = useState<MaturityAssessment | null>(null);
  const [loading, setLoading] = useState(true);
  const [live, setLive] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const fetchMaturity = async () => {
      try {
        const assessments = await maturityApi.list();
        if (cancelled) return;
        // Get the most recent assessment that is Complete or In Progress
        const activeAssessment = assessments
          .filter(a => a.status === 'Complete' || a.status === 'In Progress')
          .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())[0];
        setMaturityData(activeAssessment || null);
        setLive(true);
      } catch {
        if (!cancelled) {
          setMaturityData(null);
          setLive(false);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    fetchMaturity();
    return () => { cancelled = true; };
  }, []);

  const computed = maturityData?.computed;
  /**
   * `computed` is `ComputedMaturity | null` on the wire — an assessment can exist and be
   * UNSCORED. `?? 0` turned that into L0, a 0.0 composite and 0% completion, and
   * `getComplianceReadiness(0)` then published a red "Low — foundational work needed
   * before compliance" verdict under the Plan API Live badge for an assessment nobody had
   * scored. `null` means not scored; a genuinely scored 0 still renders as 0.
   */
  const maturityLevel = computed?.maturity_level ?? null;
  const composite = computed?.composite ?? null;
  const governanceDimension = computed?.dimensions?.governance;
  const completion = computed?.completion ?? null;

  // Map maturity level to compliance readiness
  const getComplianceReadiness = (level: number): { label: string; color: string; description: string } => {
    if (level >= 4) return { label: 'High', color: '#10b981', description: 'Strong foundation for compliance automation' };
    if (level >= 3) return { label: 'Moderate', color: '#eab308', description: 'Ready for structured compliance programs' };
    if (level >= 2) return { label: 'Developing', color: '#f97316', description: 'Compliance gaps likely - prioritize governance' };
    return { label: 'Low', color: '#ef4444', description: 'Foundational work needed before compliance' };
  };

  const readiness = maturityLevel === null ? null : getComplianceReadiness(maturityLevel);
  // Fallback is for STYLING only — every place that prints a level or a readiness label
  // checks for null first, so an unscored assessment never borrows L1's wording.
  const levelInfo = (maturityLevel === null ? undefined : MATURITY_LEVELS[maturityLevel]) || MATURITY_LEVELS[1];

  if (loading) {
    return (
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 mb-6">
        <div className="flex items-center gap-2">
          <div className="w-4 h-4 border-2 border-slate-300 border-t-slate-600 rounded-full animate-spin" />
          <span className="text-sm text-slate-500">Loading maturity data...</span>
        </div>
      </div>
    );
  }

  return (
    <details
      className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm mb-6"
      open={expanded}
      onToggle={(e) => setExpanded((e.target as HTMLDetailsElement).open)}
    >
      <summary className="px-4 py-3 cursor-pointer hover:bg-slate-50/50 transition-colors flex items-center justify-between list-none">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-violet-100 flex items-center justify-center">
            <Icon name="academic-cap" className="w-4 h-4 text-violet-600" strokeWidth={2} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-slate-800">Maturity Readiness</span>
              {live && maturityData && <LiveDataBadge source="Plan API" />}
            </div>
            <span className="text-[10px] text-slate-500">
              {maturityData ? `${maturityData.name} - ${maturityData.organization}` : 'No assessment available'}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-4">
          {maturityData && (
            <>
              {/* Maturity Level Indicator */}
              <div className="flex items-center gap-2">
                <span className="text-[10px] text-slate-500">Level</span>
                {maturityLevel === null ? (
                  <div className="text-lg font-bold px-2 py-0.5 rounded text-slate-300" title="Not scored">—</div>
                ) : (
                  <div
                    className="text-lg font-bold px-2 py-0.5 rounded"
                    style={{ backgroundColor: `${levelInfo.color}20`, color: levelInfo.color }}
                  >
                    L{maturityLevel}
                  </div>
                )}
              </div>
              {/* Governance Score */}
              {governanceDimension && (
                <div className="flex items-center gap-2">
                  <span className="text-[10px] text-slate-500">Governance</span>
                  <div className="text-lg font-bold text-violet-600">
                    {governanceDimension.average.toFixed(1)}
                  </div>
                </div>
              )}
              {/* Compliance Readiness */}
              <div className="flex items-center gap-2">
                <span className="text-[10px] text-slate-500">Compliance Ready</span>
                {readiness === null ? (
                  <span className="text-xs font-semibold px-2 py-0.5 rounded text-slate-400" title="Not scored">
                    Not scored
                  </span>
                ) : (
                  <span
                    className="text-xs font-semibold px-2 py-0.5 rounded"
                    style={{ backgroundColor: `${readiness.color}20`, color: readiness.color }}
                  >
                    {readiness.label}
                  </span>
                )}
              </div>
            </>
          )}
          <Icon name="chevron-down" className={`w-4 h-4 text-slate-400 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        </div>
      </summary>

      <div className="px-4 pb-4 border-t border-slate-100">
        {!maturityData ? (
          <div className="py-6 text-center">
            <Icon name="clipboard-document-list" className="w-10 h-10 text-slate-300 mx-auto mb-2" strokeWidth={1.5} />
            <div className="text-sm text-slate-500 mb-3">No maturity assessment found</div>
            <Link
              to="/maturity"
              className="inline-flex items-center gap-2 px-4 py-2 bg-violet-600 text-white text-sm font-medium rounded-lg hover:bg-violet-700 transition-colors"
            >
              <Icon name="plus" className="w-4 h-4" />
              Create Assessment in Plan
            </Link>
          </div>
        ) : (
          <div className="pt-4 space-y-4">
            {/* Overall Status */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                <div className="text-[10px] text-slate-500 uppercase tracking-wide">Composite Score</div>
                <div className={`text-2xl font-bold ${composite === null ? 'text-slate-300' : 'text-slate-800'}`}>
                  {composite === null ? '—' : composite.toFixed(1)}
                </div>
                <div className="text-[10px] text-slate-400">{composite === null ? 'Not scored' : 'out of 5.0'}</div>
              </div>
              {maturityLevel === null ? (
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                  <div className="text-[10px] uppercase tracking-wide text-slate-500">Maturity Level</div>
                  <div className="text-2xl font-bold text-slate-300">—</div>
                  <div className="text-[10px] text-slate-400">Not scored</div>
                </div>
              ) : (
                <div className="p-3 rounded-lg border" style={{ backgroundColor: `${levelInfo.color}10`, borderColor: `${levelInfo.color}40` }}>
                  <div className="text-[10px] uppercase tracking-wide" style={{ color: levelInfo.color }}>Maturity Level</div>
                  <div className="text-2xl font-bold" style={{ color: levelInfo.color }}>L{maturityLevel}</div>
                  <div className="text-[10px]" style={{ color: levelInfo.color }}>{levelInfo.label}</div>
                </div>
              )}
              <div className="p-3 rounded-lg bg-violet-50 border border-violet-200">
                <div className="text-[10px] text-violet-600 uppercase tracking-wide">Governance Dimension</div>
                <div className="text-2xl font-bold text-violet-700">
                  {governanceDimension ? governanceDimension.average.toFixed(1) : '—'}
                </div>
                <div className="text-[10px] text-violet-500">
                  {governanceDimension ? `L${governanceDimension.maturity_level}` : 'Not scored'}
                </div>
              </div>
              {readiness === null ? (
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                  <div className="text-[10px] uppercase tracking-wide text-slate-500">Compliance Readiness</div>
                  <div className="text-2xl font-bold text-slate-300">—</div>
                  <div className="text-[10px] text-slate-400">
                    This assessment carries no computed score, so no readiness can be stated.
                  </div>
                </div>
              ) : (
                <div className="p-3 rounded-lg border" style={{ backgroundColor: `${readiness.color}10`, borderColor: `${readiness.color}40` }}>
                  <div className="text-[10px] uppercase tracking-wide" style={{ color: readiness.color }}>Compliance Readiness</div>
                  <div className="text-2xl font-bold" style={{ color: readiness.color }}>{readiness.label}</div>
                  <div className="text-[10px]" style={{ color: readiness.color }}>{readiness.description}</div>
                </div>
              )}
            </div>

            {/* Dimension Breakdown */}
            {computed?.dimensions && (
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                <div className="text-[10px] text-slate-500 uppercase tracking-wide mb-3">All 6 Dimensions</div>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
                  {Object.entries(computed.dimensions).map(([key, dim]) => {
                    const isGovernance = key === 'governance';
                    return (
                      <div
                        key={key}
                        className={`p-2 rounded-lg border ${isGovernance ? 'bg-violet-50 border-violet-200' : 'bg-white border-slate-200'}`}
                      >
                        <div className="flex items-center justify-between">
                          <span className={`text-xs font-medium capitalize ${isGovernance ? 'text-violet-700' : 'text-slate-700'}`}>
                            {dim.label}
                          </span>
                          <span className={`text-sm font-bold ${isGovernance ? 'text-violet-600' : 'text-slate-800'}`}>
                            {dim.average.toFixed(1)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 mt-1">
                          <div className="flex-1 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all"
                              style={{
                                width: `${(dim.average / 5) * 100}%`,
                                backgroundColor: isGovernance ? '#8b5cf6' : MATURITY_LEVELS[dim.maturity_level]?.color || '#64748b',
                              }}
                            />
                          </div>
                          <span className="text-[9px] text-slate-500">L{dim.maturity_level}</span>
                        </div>
                        <div className="text-[9px] text-slate-400 mt-0.5">
                          {dim.answered}/{dim.total} questions
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Compliance Readiness Explanation */}
            <div className="p-3 rounded-lg bg-blue-50 border border-blue-200">
              <div className="flex items-start gap-3">
                <Icon name="information-circle" className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="text-xs font-semibold text-blue-800 mb-1">How Maturity Relates to Compliance</div>
                  <div className="text-xs text-blue-700 space-y-1">
                    <p>
                      Your maturity level indicates organizational readiness for compliance programs. The <strong>Governance dimension</strong> specifically measures:
                    </p>
                    <ul className="list-disc list-inside ml-2 space-y-0.5">
                      <li>AI governance framework maturity</li>
                      <li>Policy and standards documentation</li>
                      <li>Oversight committee effectiveness</li>
                      <li>Risk management integration</li>
                    </ul>
                    <p className="pt-1">
                      {/* `null >= 3` is false in JS, so an unscored assessment used to be
                          told to "focus on governance foundations" — advice derived from a
                          score that was never computed. */}
                      {maturityLevel === null
                        ? 'This assessment has not been scored, so no readiness guidance can be derived from it yet.'
                        : maturityLevel >= 3
                          ? 'Your organization is ready for structured compliance frameworks like NIST AI RMF and SR 26-2.'
                          : 'Focus on improving governance foundations before scaling compliance programs.'}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Assessment Metadata & Link */}
            <div className="flex items-center justify-between pt-2 border-t border-slate-200">
              <div className="text-[10px] text-slate-500">
                <span>Assessment: </span>
                <span className="font-medium text-slate-700">{maturityData.name}</span>
                <span className="mx-2">|</span>
                <span>Status: </span>
                <span className={`font-medium ${maturityData.status === 'Complete' ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {maturityData.status}
                </span>
                <span className="mx-2">|</span>
                <span>Completion: </span>
                <span className="font-medium text-slate-700">
                  {completion === null ? 'not scored' : `${completion.toFixed(0)}%`}
                </span>
                <span className="mx-2">|</span>
                <span>Updated: </span>
                <span className="font-medium text-slate-700">
                  {new Date(maturityData.updated_at).toLocaleDateString()}
                </span>
              </div>
              <Link
                to="/maturity"
                className="text-xs font-medium text-violet-600 hover:text-violet-700 flex items-center gap-1"
              >
                View Full Assessment
                <Icon name="arrow-right" className="w-3 h-3" />
              </Link>
            </div>
          </div>
        )}
      </div>
    </details>
  );
}

/**
 * CompliancePostureStrip — two distinct numbers, never one blended score.
 *
 * What this used to be: a single "Avg Framework Score" tile reading 82%, computed as the
 * fraction of non-`not-started` controls whose status literal said `pass`, under a strip
 * header that flipped to a green LIVE pill whenever ANY attestation existed in the
 * backend. 680 of the 826 statuses in that fraction are seeded literals authored by hand
 * in mockData.ts. The number was therefore a measurement of the catalog's own authoring,
 * presented as a measurement of the estate.
 *
 * What replaced it is a deliberate split that must not be recombined, and which now
 * publishes all THREE buckets rather than two:
 *
 *   - MEASURED COVERAGE is the real posture signal. Numerator: controls whose status came
 *     from the backend (basis `measured` or `attested`). Denominator: every control in the
 *     frontend catalog being rendered. It carries a LiveDataBadge only when the numerator
 *     is non-zero, and it is a coverage figure - "did we look?" - not a pass rate.
 *   - ILLUSTRATIVE CATALOG is the seeded count: how many rows display an authored literal,
 *     over the catalog total, with the never-authored remainder named in its subtitle.
 *     `measured + illustrative + not assessed === total`, across these two tiles.
 *
 *     IT PUBLISHES A COUNT AND NOT A PERCENTAGE, deliberately. This slot was "FRAMEWORK
 *     CHECKLIST (illustrative)" and it is where the 82% / 680-of-826 figure lived; a
 *     MockDataBadge and the word "illustrative" in the title were both present and both
 *     lost to a 3xl number. A percentage is the one shape that cannot be made safe in a
 *     headline slot, because the shape itself reads as posture. The authored completeness
 *     fraction still exists — in this tile's tooltip, and per-framework on the framework
 *     header below — where it is read with its caveats rather than acquired at a glance.
 *
 * Of the three tiles below them: revalidation and framework attestation dates are
 * arithmetic over seeded `dueDate` / `lastAudit` literals and are MockDataBadged. CONTROL
 * GAPS is now MEASURED — `status === 'fail'` can only come from a backend verdict since
 * every catalog literal is `'not-started'` — so it carries a LiveDataBadge gated on
 * anything having been measured at all, and names the illustrative `fail` count separately
 * without adding it in. Only the AWS Config tile is a live read, and it gates on its own response
 * — on all three arms of it: pending, not-live, and live-but-bounded. That last arm is
 * the one that was missing. A live Config read whose walk hit a cap returns real counts
 * that are not the rule set, says so in `note`, and the tile printed the counts while
 * dropping the note, which is a partial answer wearing a complete one's badge.
 */
function CompliancePostureStrip({
  frameworks,
  basis,
  buckets,
  checklist,
  seeded,
  storedAttestationCount,
  unresolvedAttestationCount,
}: {
  frameworks: ComplianceFramework[];
  basis: BasisTally;
  /** The three-bucket partition. `measured + seeded + unassessed === total`. */
  buckets: BucketTally;
  checklist: ChecklistTally;
  /** Completeness of the illustrative catalog. Mock-badged, never shown as posture. */
  seeded: SeededChecklistTally;
  storedAttestationCount: number;
  /**
   * Stored attestations whose control id this catalog has no row for — `AIR-D-002` on the
   * live backend. Needed so no string here can imply `storedAttestationCount` is the same
   * number Measured Coverage counts; it is a superset, and the gap is this.
   */
  unresolvedAttestationCount: number;
}) {
  const revalidation = useMemo(() => {
    let overdue = 0, dueSoon = 0;
    frameworks.forEach(fw => {
      fw.categories.flatMap(c => c.controls).forEach(ctrl => {
        if (ctrl.dueDate) {
          const days = Math.round((new Date(ctrl.dueDate).getTime() - Date.now()) / 86400000);
          if (days < 0) overdue++;
          else if (days <= 30) dueSoon++;
        }
      });
    });
    return { overdue, dueSoon };
  }, [frameworks]);

  // Gaps, split by provenance. Two counts because they are two different claims: a MEASURED
  // fail is a finding about the estate; an illustrative one is a sentence somebody typed.
  //
  // `status === 'fail'` is now measured-only (every catalog literal is 'not-started'), so
  // this count became evidence on 2026-10-26 without the tile that renders it being told —
  // it still carried a MockDataBadge and a tooltip saying "almost all statuses in this
  // catalog are seeded". Under-claiming is the safer direction to be wrong in, but it is
  // still wrong: it buries the only real gap count on the page.
  const gaps = useMemo(() => {
    let measured = 0;
    let illustrative = 0;
    frameworks.forEach(fw => {
      fw.categories.flatMap(c => c.controls).forEach(c => {
        if (c.status === 'fail') measured += 1;
        else if (bucketOf(c) === 'seeded' && c.seededStatus === 'fail') illustrative += 1;
      });
    });
    return { measured, illustrative };
  }, [frameworks]);

  const attestations = useMemo(() => {
    const active = frameworks.filter(fw => fw.lastAudit).length;
    return { active, total: frameworks.length };
  }, [frameworks]);

  // Live AWS Config rule compliance. Sourced from the same endpoint as the AWS Config Rules
  // card further down this page (governControlsApi.configRules) so both surfaces report one
  // shared rule-set denominator instead of two. The percentage is over the rules AWS Config
  // returned a pass/fail verdict for; rules with no verdict yet (INSUFFICIENT_DATA /
  // NOT_APPLICABLE — e.g. Security Hub service-linked rules) are stated alongside it rather
  // than dropped silently from the denominator. evaluated + noVerdict === total.
  const [configRules, setConfigRules] = useState<AwsConfigRulesResponse | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    governControlsApi.configRules()
      .then(d => { if (!cancelled) setConfigRules(d); })
      .catch(() => { if (!cancelled) setConfigRules(null); })
      .finally(() => { if (!cancelled) setConfigLoading(false); });
    return () => { cancelled = true; };
  }, []);
  const configLive = !!configRules?.live;
  const configEvaluated = (configRules?.compliant ?? 0) + (configRules?.noncompliant ?? 0);
  const configNoVerdict = (configRules?.insufficient_data ?? 0) + (configRules?.not_applicable ?? 0);
  const configPct = configEvaluated > 0
    ? Math.round((configRules!.compliant / configEvaluated) * 1000) / 10
    : 0;

  // A LIVE read is not necessarily a COMPLETE one. When either Config walk hits its
  // wall-clock budget or its item cap, every rule whose verdict was not reached is tallied
  // INSUFFICIENT_DATA, so `compliant`, `noncompliant` and the evaluated denominator are all
  // floors and `total` is a floor too. This tile used to drop the server's note on the live
  // arm and print the partial counts as the rule set.
  //
  // Read from the response's own `truncated` field now, not from a regex over `note` — the
  // same field also carries the cache-age stamp, so note prose was never a sound signal.
  const configBound = configRulesBound(configRules);
  const configTruncated = configLive && configBound.truncated;
  const configFloor = configTruncated ? '≥' : '';

  /**
   * The server's own `note`, surfaced on EVERY arm that has one.
   *
   * It used to be read only inside `!live`, which meant the one state where the disclosure
   * matters most - a live read that was capped, or served stale from cache - showed no
   * disclosure at all, under a green Live badge. `null` on the live arm is the honest case
   * and the backend is deliberate about it: `PageResult.note` is None only when the walk
   * was genuinely complete, so an exact count never collects a reflexive caveat.
   *
   * Pending contributes nothing, because an in-flight read has no verdict to disclose.
   */
  const configNote = configLoading && !configRules
    ? null
    : (configRules?.note
       ?? (configLive ? null : 'AWS Config not enabled, or config:Describe* not granted.'));

  // Not graded while truncated: a pass rate taken over the slice of rules the walk got to
  // is not a verdict on the rule set, and painting it green or red asserts one. Same
  // reasoning as Measured Coverage below - an incomplete number is reported, not scored.
  const configTone: 'success' | 'warning' | 'danger' | 'default' = !configLive || configEvaluated === 0 || configTruncated ? 'default'
    : configPct >= 80 ? 'success'
    : configPct >= 50 ? 'warning' : 'danger';

  // Structural only - what the numbers are. WHY they are incomplete is `configNote`, which
  // is the server's wording and is printed verbatim rather than paraphrased here.
  const configSub = configLoading && !configRules
    // "unavailable" is a verdict and an in-flight read has none, so pending says pending.
    ? 'Reading AWS Config rules…'
    : !configLive
      ? 'Not measured — AWS Config did not answer'
      : configEvaluated > 0
        ? configTruncated
          // `configNoVerdict` is deliberately NOT restated on this arm: under a short walk
          // the INSUFFICIENT_DATA bucket is an upper bound swollen by every rule the walk
          // never reached, so "N of M awaiting a verdict" would read as a measured backlog.
          ? `${configFloor}${configRules!.compliant} of ${configFloor}${configEvaluated} evaluated rules passing — a floor, not the rule set`
          : `${configRules!.compliant}/${configEvaluated} evaluated rules passing · ${configNoVerdict} of ${configRules!.total} awaiting a verdict`
        : configRules!.total > 0
          ? `None of the ${configFloor}${configRules!.total} Config rules have a verdict yet`
          : 'AWS Config returned no rules for this account/region';

  const revalTone = revalidation.overdue > 0 ? 'danger' : revalidation.dueSoon > 0 ? 'warning' : 'success';
  // NOT GRADED WHEN NOTHING WAS MEASURED, and the `success` arm is why. `gaps.measured === 0`
  // over zero measured rows is an absence of evidence, and painting it green said "no gaps
  // identified" about an estate nobody had read — absence ranking as excellence, which is
  // the defect commit 65207461 is named for. The tile now shows a dash on that arm.
  const gapsGraded = basis.backed > 0;
  const gapTone = !gapsGraded ? 'default' : gaps.measured > 5 ? 'danger' : gaps.measured > 0 ? 'warning' : 'success';
  const attestTone = attestations.active === attestations.total ? 'success' : 'warning';

  // Coverage is reported neutrally, not graded. A low coverage number is an accurate
  // statement about how much of this catalog anything looks at - colouring it red would
  // read as "your compliance is failing", which is a different claim and not one this
  // number supports. It goes amber only to flag that nothing is backed at all.
  const coverageTone: 'success' | 'warning' | 'default' = basis.backed === 0 ? 'warning' : 'default';

  const coverageDetail =
    `${basis.backed} of the ${basis.total} controls in the frontend framework catalog have a status that came ` +
    `from the control-plane backend: ${basis.measured} measured by an AWS evaluator this session, ` +
    `${basis.attested} from a stored attestation.\n\n` +
    // The unmeasured remainder, split rather than lumped. It used to read "the other N are
    // seeded literals from mockData.ts" — true of all 826 before the flip, and now true of
    // only the 759 that carry a recovered verdict.
    `The other ${buckets.total - buckets.measured} are not measured, and they are not all the same: ` +
    `${buckets.seeded} display an ILLUSTRATIVE literal the catalog authored, and ${buckets.unassessed} carry ` +
    `NO verdict at all. Neither group is in the numerator or the denominator of this figure.\n\n` +
    `The measured figure covers only the framework currently on screen - control evaluation is not run for ` +
    `frameworks you have not opened - so this number rises as you browse. ${storedAttestationCount} ` +
    `attestations are stored in total, of which ${unresolvedAttestationCount} carry a control id this ` +
    `catalog has no row for and are therefore counted by nothing on this page.\n\n` +
    `${basis.total} is the frontend catalog's own count of the rows it is rendering. The backend keeps a ` +
    `smaller, differently-keyed control total; the two are not reconciled.`;

  return (
    <div className="mb-6">
      <div className="flex items-center gap-2 mb-3">
        <Icon name="chart-bar" className="w-4 h-4 text-blue-600" strokeWidth={2} />
        <span className="text-sm font-semibold text-slate-800">Compliance Posture</span>
        <span className="text-[10px] text-slate-400 ml-auto">across {frameworks.length} frameworks</span>
      </div>

      {/* The two headline numbers, side by side and separately badged, so neither can be
          read as the other and no arithmetic combines them. */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
        <PostureTile
          title="Measured Coverage"
          metric={`${basis.backed} / ${basis.total}`}
          sub={
            basis.backed === 0
              ? `${basis.backedPct}% — no control status on this page came from the backend`
              : `${basis.backedPct}% of catalog controls · ${basis.measured} measured, ${basis.attested} attested` +
                (basis.unreadable > 0 ? ` · ${basis.unreadable} no verdict` : '')
          }
          tone={coverageTone}
          titleAttr={coverageDetail}
          badge={
            <LiveDataBadge
              live={basis.backed > 0}
              source="Compliance Attestations API + AWS control evaluators"
              detail={coverageDetail}
            />
          }
        />
        {/* THIS TILE NO LONGER PUBLISHES A PERCENTAGE, AND THAT IS THE POINT.

            It was "Framework Checklist (illustrative)", and it is where the 86% came from:
            649 of 759 seeded literals saying `pass`, rendered at 3xl in a headline slot
            beside Measured Coverage. A MockDataBadge and the word "illustrative" in the
            title were both true and both lost to a big number — the same way the per-row
            "Illustrative" chip was lost to the word "Compliant" 649 times.

            A percentage is the one shape that cannot be made safe here, because the shape
            itself is the claim: two numbers from the same bucket divided into a score reads
            as posture no matter what is written around it. A COUNT cannot be misread the
            same way. "759 / 826 illustrative" is a statement about the catalog that happens
            to be its own disclaimer — the bigger it gets, the less the page is claiming.

            So this tile now publishes the third bucket as a count, and completes the
            partition that Measured Coverage beside it starts. The illustrative completeness
            FRACTION is not deleted — it is in the tooltip, labelled, where a reviewer who
            wants it can read it with its caveats attached and nobody acquires it by
            glancing. Per-framework, it is on the framework header below. */}
        <PostureTile
          title="Illustrative Catalog"
          metric={`${buckets.seeded} / ${buckets.total}`}
          sub={
            `control rows show an authored status literal · ${buckets.unassessed} carry no verdict at all` +
            (buckets.measured > 0 ? ` · ${buckets.measured} measured` : '')
          }
          tone="default"
          titleAttr={
            `THE THREE BUCKETS, and they account for every row: ${buckets.measured} measured + ` +
            `${buckets.seeded} illustrative + ${buckets.unassessed} not assessed = ${buckets.total}.\n\n` +
            `${SEEDED_CATALOG_PROVENANCE.disclosure}\n\n` +
            `These ${buckets.seeded} rows were hidden between 2026-10-26 and now: all ` +
            `${SEEDED_CATALOG_PROVENANCE.verdictCount} authored literals were flipped to 'not-started' in ` +
            `commit ${SEEDED_CATALOG_PROVENANCE.flippedByCommit} because they were feeding this tile's old ` +
            `86% headline. They are visible again, in a field no percentage reads.\n\n` +
            (seeded.passPct === null
              ? `No row is currently in the illustrative bucket, so there is no completeness figure for it.`
              : `For the reviewer who wants the authored completeness anyway: ${seeded.pass} of the ` +
                `${seeded.seeded} illustrative rows say "Compliant" (${seeded.passPct}%), ${seeded.inProgress} ` +
                `say "In Progress", ${seeded.fail} say "Gap". That is a measurement of how this catalog was ` +
                `WRITTEN and of nothing else. It is deliberately not the metric above: a percentage in a ` +
                `headline slot is read as posture whatever the label says, which is exactly how it did ` +
                `damage before. Use Measured Coverage for posture.`) +
            `\n\n` +
            (checklist.passPct === null
              ? `Separately: 0 of ${checklist.total} rows carry a BACKEND status, so there is no measured ` +
                `completeness figure either. 0% would claim every assessed control failed.`
              : `Separately, the MEASURED completeness — a different denominator and the only one that is ` +
                `evidence — is ${checklist.pass} of ${checklist.applicable} assessed (${checklist.passPct}%).`)
          }
          badge={
            <MockDataBadge
              integration={
                `Seeded framework catalog — ${buckets.seeded} illustrative status literals recovered from ` +
                `commit ${SEEDED_CATALOG_PROVENANCE.sourceCommit} (frontend seededControlStatuses.ts)`
              }
            />
          }
        />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <PostureTile
          title="Revalidation"
          metric={revalidation.overdue > 0 ? revalidation.overdue : revalidation.dueSoon}
          sub={revalidation.overdue > 0 ? 'controls overdue' : revalidation.dueSoon > 0 ? 'due within 30 days' : 'all on track'}
          tone={revalTone}
          titleAttr="Counted from the seeded dueDate literals in the framework catalog. No revalidation schedule is read from a backend."
          badge={<MockDataBadge integration="Seeded framework catalog (control dueDate literals)" />}
        />
        {/* MEASURED gaps, and badged as such — the inverse of the mistake this tile used to
            make. Before the flip its number was dominated by seeded `fail` literals and it
            correctly wore a MockDataBadge; afterwards `status === 'fail'` could only come
            from a backend verdict and the tile kept the Mock badge and a tooltip reading
            "almost all statuses in this catalog are seeded". It was hiding the page's only
            real gap count behind a disclaimer that had stopped being true.

            The two illustrative `fail` literals are reported in the subtitle, labelled, and
            are not added to the metric. The dash arm matters as much as the count: with
            nothing measured, `0` gaps is not a clean estate, it is an unread one. */}
        <PostureTile
          title="Control Gaps (measured)"
          metric={gapsGraded ? gaps.measured : NOT_MEASURED}
          sub={
            !gapsGraded
              ? `no control status on this page came from the backend` +
                (gaps.illustrative > 0 ? ` · ${gaps.illustrative} illustrative gap${gaps.illustrative === 1 ? '' : 's'} in the catalog` : '')
              : (gaps.measured > 0 ? 'require remediation' : 'no measured gaps') +
                (gaps.illustrative > 0 ? ` · ${gaps.illustrative} illustrative, not counted` : '')
          }
          tone={gapTone}
          titleAttr={
            `Controls whose MEASURED status reads 'fail' — a stored attestation or a live AWS evaluator ` +
            `said so. Every status literal in the framework catalog is 'not-started', so nothing seeded ` +
            `can reach this count.\n\n` +
            (gapsGraded
              ? `Counted over the ${basis.backed} rows the backend answered for, not over all ${basis.total}. ` +
                `A gap in a control nobody measured would not appear here and is not implied to be absent.`
              : `Nothing on this page has been measured, so there is no gap count to publish. A '0' here ` +
                `would read as a clean estate; the true statement is that nobody looked.`) +
            (gaps.illustrative > 0
              ? `\n\nThe catalog separately authors ${gaps.illustrative} illustrative 'Gap' literal(s). ` +
                `Those are shown on their own rows as dashed "Illustrative: Gap" pills and are excluded ` +
                `from this number — a typed gap is not a finding.`
              : '')
          }
          badge={
            <LiveDataBadge
              live={gapsGraded}
              source="Compliance Attestations API + AWS control evaluators"
              detail={
                `Measured 'fail' verdicts across the ${basis.backed} of ${basis.total} catalog rows the ` +
                `control-plane backend supplied a status for.`
              }
            />
          }
        />
        <PostureTile
          title="Framework Audit Dates"
          metric={`${attestations.active}/${attestations.total}`}
          sub={attestations.active === attestations.total ? 'all frameworks carry an audit date' : `${attestations.total - attestations.active} without one`}
          tone={attestTone}
          titleAttr={
            // "which is what Measured Coverage counts" was FALSE and is the item-5 defect:
            // `storedAttestationCount` counts every row the attestation store returned,
            // INCLUDING ids this catalog has no control for (`finos-air` / `AIR-D-002`,
            // written by the aws-config scanner). Measured Coverage counts catalog rows a
            // stored attestation resolved onto, so the two numbers differ by exactly
            // `unresolvedAttestationCount` and this tooltip asserted they were equal.
            //
            // EXCLUDED, not added to the catalog: the published FINOS AIR taxonomy is 46
            // controls and none means "configuration compliance monitoring", so a catalog
            // row to host it would be an invented regulatory obligation. The honest fix is
            // to name the excluded count, which is what this now does.
            'Frameworks carrying a lastAudit date in the catalog. These are seeded literals, not attestation ' +
            `records — the backend holds ${storedAttestationCount} stored attestations, of which ` +
            `${storedAttestationCount - unresolvedAttestationCount} resolve onto a control in this catalog and ` +
            `feed Measured Coverage; the remaining ${unresolvedAttestationCount} carry a control id this ` +
            'catalog has no row for (a real measurement with nowhere honest to display it) and are counted by ' +
            'neither tile. Renamed from "Attestations" because it never counted any.'
          }
          badge={<MockDataBadge integration="Seeded framework catalog (framework lastAudit literals)" />}
        />
        <PostureTile
          title="Config Rules (Evaluated)"
          // No `≥` on the percentage. The two counts it divides are floors, but a ratio
          // over a partial sample is not bounded in either direction - the full rule set's
          // pass rate could be higher or lower - so prefixing it would assert a direction
          // nothing measured. The floor marks go on the counts, in `configSub`.
          metric={configLive && configEvaluated > 0 ? `${configPct}%` : '—'}
          sub={configSub}
          noteText={configNote}
          tone={configTone}
          titleAttr={
            'Live AWS Config rule compliance, over the rules AWS returned a verdict for. ' +
            'Unrelated to the framework checklist above.' +
            (configTruncated
              ? ` The Config walk was bounded${configBound.scanned != null ? ` at ${configBound.scanned.toLocaleString()} items` : ''}, ` +
                'so the counts behind this percentage are floors and the percentage itself ' +
                'is taken over the rules the walk reached, not the rule set.'
              : '')
          }
          badge={
            <span className="inline-flex items-center gap-1">
              <ProvenanceBadge
                loading={configLoading && !configRules}
                live={configLive}
                source="AWS Config"
                integration="AWS Config (config:DescribeConfigRules)"
                detail={configRules?.source ? `Live AWS Config rule compliance (${configRules.source})` : 'Live AWS Config rule compliance'}
              />
              <FloorCountBadge truncated={configTruncated} scanned={configBound.scanned} noun="Config rules" />
            </span>
          }
        />
      </div>
    </div>
  );
}

// ─────────────────────────── Preventive Controls (SCPs) ───────────────────────────

/**
 * Preventive Controls (SCPs) — real AWS Organizations Service Control Policies.
 *
 * Backed by governScpApi.policies(). SCPs are org-level preventive guardrails that
 * cap what any account can do regardless of IAM. LiveDataBadge/MockDataBadge gated
 * on `.live`. When the backend account is not the org management / delegated-admin
 * account, Organizations returns AccessDenied — the card shows the honest note.
 * When the only policy is the AWS-managed default FullAWSAccess, it is shown with a
 * note that no custom restrictive SCPs are attached (no fabricated posture).
 */
function PreventiveControlsCard() {
  const [data, setData] = useState<AwsScpResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    governScpApi.policies()
      .then(d => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const isLive = !!data?.live;
  const policies = data?.policies ?? [];
  // `=== true`, not a truthiness test: `undefined` means this backend does not report the
  // field (a stale container), and that must degrade to the old behaviour rather than
  // either asserting a floor or asserting completeness.
  const scpTruncated = data?.truncated === true;
  // Same reasoning inverted — only an explicit `false` is a disclosure of an incomplete
  // attachment walk. `undefined` carries no claim either way.
  const scpTargetsIncomplete = data?.target_counts_complete === false;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Icon name="no-symbol" className="w-4 h-4 text-indigo-600" strokeWidth={2} />
          <span className="text-sm font-semibold text-slate-900">Preventive Controls (SCPs)</span>
          {isLive
            ? <LiveDataBadge source="Organizations" detail={data?.source ?? undefined} />
            : <MockDataBadge integration="AWS Organizations (management / delegated-admin access)" />}
          {/* Renders null on its own when not truncated, so the flag passes through
              unconditionally. `scanned` is the count that WAS returned, which is the floor. */}
          {isLive && <FloorCountBadge truncated={scpTruncated} scanned={data?.total} noun="SCPs" />}
        </div>
        <span className="text-[10px] text-slate-400">Org-level guardrails that cap account permissions</span>
      </div>

      {loading ? (
        <div className="p-4 flex items-center gap-2">
          <div className="w-4 h-4 border-2 border-slate-300 border-t-slate-600 rounded-full animate-spin" />
          <span className="text-sm text-slate-500">Loading Service Control Policies…</span>
        </div>
      ) : !isLive ? (
        <div className="p-4">
          <div className="flex items-start gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="information-circle" className="w-5 h-5 text-slate-400 flex-shrink-0 mt-0.5" strokeWidth={2} />
            <div className="text-xs text-slate-500">
              {data?.note ?? 'Requires AWS Organizations management or delegated-admin access to enumerate Service Control Policies.'}
            </div>
          </div>
        </div>
      ) : (
        <div className="p-4 space-y-3">
          {/* Stat tiles — all from the live response.
              `scpTruncated` comes from the response's own `truncated` field, not from
              reading the note prose. When it is set these three are floors, so they take a
              `≥` and the card header carries a FloorCountBadge. */}
          <div className="grid grid-cols-3 gap-3">
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-200">
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">Total SCPs</div>
              <div className="text-2xl font-bold text-slate-800 tabular-nums">{scpTruncated ? '≥ ' : ''}{data!.total}</div>
            </div>
            <div className="bg-indigo-50 rounded-lg p-3 border border-indigo-200">
              <div className="text-[10px] text-indigo-600 uppercase tracking-wide">Custom Restrictive</div>
              <div className="text-2xl font-bold text-indigo-700 tabular-nums">{scpTruncated ? '≥ ' : ''}{data!.custom_count}</div>
              <div className="text-[9px] text-indigo-500">non AWS-managed</div>
            </div>
            <div className="bg-slate-50 rounded-lg p-3 border border-slate-200">
              <div className="text-[10px] text-slate-500 uppercase tracking-wide">AWS-Managed</div>
              <div className="text-2xl font-bold text-slate-700 tabular-nums">{scpTruncated ? '≥ ' : ''}{data!.aws_managed_count}</div>
              <div className="text-[9px] text-slate-400">e.g. FullAWSAccess</div>
            </div>
          </div>

          {/* The server's note, on the live arm too.
              `data.custom_count === 0` used to gate this render, which happens to be the
              only condition under which `_load_scp_policies` sets a note TODAY - so the
              coupling was invisible and wrong at the same time. Any later note on this
              endpoint (a staleness stamp, or a disclosure that ListPolicies stopped at its
              MaxItems cap) would have been swallowed by a `custom_count` that had nothing
              to do with it. Liveness and completeness are separate questions, and so are
              "note exists" and "which number the note is about".
              Amber for the two things a reader must act on - the no-restrictive-SCPs
              posture finding, and a truncated walk that makes every count on this card a
              floor. Anything else the server says is informational. */}
          {data?.note && (
            <div className={`flex items-start gap-2 p-3 rounded-lg border ${
              data!.custom_count === 0 || scpTruncated ? 'bg-amber-50 border-amber-200' : 'bg-slate-50 border-slate-200'
            }`}>
              <Icon
                name={data!.custom_count === 0 || scpTruncated ? 'exclamation-triangle' : 'information-circle'}
                className={`w-4 h-4 flex-shrink-0 mt-0.5 ${data!.custom_count === 0 || scpTruncated ? 'text-amber-600' : 'text-slate-400'}`}
                strokeWidth={2}
              />
              <div className={`text-xs ${data!.custom_count === 0 || scpTruncated ? 'text-amber-700' : 'text-slate-500'}`}>{data.note}</div>
            </div>
          )}

          {/* Policy list */}
          {policies.length > 0 ? (
            <div className="rounded-lg border border-slate-200 divide-y divide-slate-100 overflow-hidden">
              {policies.map(p => (
                <div key={p.id} className="flex items-center gap-2 px-3 py-2">
                  <Icon
                    name={p.aws_managed ? 'lock-closed' : 'no-symbol'}
                    className={`w-3.5 h-3.5 flex-shrink-0 ${p.aws_managed ? 'text-slate-400' : 'text-indigo-500'}`}
                    strokeWidth={2}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium text-slate-700 truncate" title={p.description ?? p.name}>{p.name}</div>
                    {p.description && (
                      <div className="text-[10px] text-slate-400 truncate">{p.description}</div>
                    )}
                  </div>
                  <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium ${
                    p.aws_managed ? 'bg-slate-100 text-slate-600' : 'bg-indigo-100 text-indigo-700'
                  }`}>
                    {p.aws_managed ? 'AWS-managed' : 'Custom'}
                  </span>
                  {/* `typeof === 'number'` is deliberate and load-bearing: a measured 0
                      means an SCP attached to NOTHING, which is a finding, while null means
                      the attachment walk never reached this policy. `?? 0` here would
                      publish the second as the first. */}
                  {typeof p.attached_target_count === 'number' ? (
                    <span
                      className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600"
                      title="Targets this SCP is attached to (accounts / OUs / root)"
                    >
                      {p.attached_target_count} target{p.attached_target_count !== 1 ? 's' : ''}
                    </span>
                  ) : scpTargetsIncomplete ? (
                    // An absent chip read as "nothing to say". Now it says so: the row is
                    // unmeasured, not unattached.
                    <span
                      className="text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 cursor-help"
                      title="ListTargetsForPolicy did not reach this policy (budget or permissions). Its attachment count is unknown — not zero."
                    >
                      targets unknown
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-xs text-slate-500 p-3 rounded-lg bg-slate-50 border border-slate-200">
              No Service Control Policies returned.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────── AWS Config Rules ───────────────────────────

/**
 * AwsConfigRulesCard — real AWS Config rule compliance.
 *
 * Backed by governControlsApi.configRules() (config:DescribeConfigRules +
 * DescribeComplianceByConfigRule). AWS Config already powers internal control
 * evaluation in this platform; this surfaces the underlying rule set directly.
 * LiveDataBadge / MockDataBadge gated on `.live`; the honest note is shown on BOTH
 * arms, because a live response discloses its staleness and its bounds in that same
 * field. All numbers come straight from the live response — none are fabricated — and
 * when the server says the walk was bounded they are rendered as the bounds they are
 * (`≥` for the verdict counts, `≤` for the INSUFFICIENT_DATA bucket) rather than as
 * totals.
 */
const CONFIG_COMPLIANCE_CONFIG: Record<string, { label: string; badge: string; dot: string }> = {
  COMPLIANT: { label: 'Compliant', badge: 'bg-emerald-50 border-emerald-200 text-emerald-700', dot: 'bg-emerald-500' },
  NON_COMPLIANT: { label: 'Non-compliant', badge: 'bg-rose-50 border-rose-200 text-rose-700', dot: 'bg-rose-500' },
  NOT_APPLICABLE: { label: 'N/A', badge: 'bg-slate-100 border-slate-200 text-slate-500', dot: 'bg-slate-400' },
  INSUFFICIENT_DATA: { label: 'Insufficient data', badge: 'bg-amber-50 border-amber-200 text-amber-700', dot: 'bg-amber-500' },
};

function AwsConfigRulesCard() {
  const [data, setData] = useState<AwsConfigRulesResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    governControlsApi.configRules()
      .then(d => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const isLive = !!data?.live;
  const rules = data?.rules ?? [];

  // Same bound, same consequence as the posture-strip tile: a live response can be a
  // partial one. Read from the response's explicit `truncated` / `rules_truncated` /
  // `compliance_truncated` fields rather than from a regex over `note` — `note` also
  // carries the cache-age stamp, so "a note exists" was never "truncated".
  const bound = configRulesBound(data);
  const truncated = isLive && bound.truncated;

  /**
   * `prefix` is the direction of each tile's bound, and the four are NOT all the same.
   *
   * A short COMPLIANCE JOIN tallies every rule whose verdict it did not reach as
   * INSUFFICIENT_DATA, so that bucket is an UPPER bound (`≤`) inflated by the shortfall,
   * while the three real verdicts can only grow as more rules are read and are therefore
   * FLOORS (`≥`). Marking all four `≥` would be an easier lie to tell and would point at
   * the wrong number.
   *
   * A short RULE ENUMERATION is the other case and it flips that bucket: rules exist that
   * were never listed, so INSUFFICIENT_DATA is a floor like the rest. When BOTH walks ran
   * short the bucket is inflated by unread verdicts and understated by unseen rules at the
   * same time, and no direction is defensible — so it takes NO prefix and says why on
   * hover. The backend reports the two bounds separately precisely so this is decidable;
   * the old note regex could not tell them apart and always claimed the ceiling.
   */
  const insufficientPrefix = !truncated ? ''
    : bound.insufficient === 'ceiling' ? '≤'
    : bound.insufficient === 'floor' ? '≥'
    : '';

  const tiles = [
    { key: 'compliant', label: 'Compliant', value: data?.compliant ?? 0, prefix: truncated ? '≥' : '', bound: 'floor', cls: 'bg-emerald-50 border-emerald-200', text: 'text-emerald-700', sub: 'text-emerald-500' },
    { key: 'noncompliant', label: 'Non-compliant', value: data?.noncompliant ?? 0, prefix: truncated ? '≥' : '', bound: 'floor', cls: 'bg-rose-50 border-rose-200', text: 'text-rose-700', sub: 'text-rose-500' },
    { key: 'not_applicable', label: 'Not applicable', value: data?.not_applicable ?? 0, prefix: truncated ? '≥' : '', bound: 'floor', cls: 'bg-slate-50 border-slate-200', text: 'text-slate-700', sub: 'text-slate-400' },
    {
      key: 'insufficient_data',
      label: 'Insufficient data',
      value: data?.insufficient_data ?? 0,
      prefix: insufficientPrefix,
      bound: bound.insufficient === 'floor' ? 'floor'
        : bound.insufficient === 'indeterminate' ? 'indeterminate'
        : 'ceiling',
      cls: 'bg-amber-50 border-amber-200', text: 'text-amber-700', sub: 'text-amber-500',
    },
  ];

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Icon name="clipboard-document-check" className="w-4 h-4 text-emerald-600" strokeWidth={2} />
          <span className="text-sm font-semibold text-slate-900">AWS Config Rules</span>
          {isLive
            ? <LiveDataBadge source="AWS Config" detail={data?.source ?? undefined} />
            : <MockDataBadge integration="AWS Config (config:DescribeConfigRules)" />}
          <FloorCountBadge truncated={truncated} scanned={bound.scanned} noun="Config rules" />
        </div>
        <span className="text-[10px] text-slate-400">Resource compliance evaluated by AWS Config rules</span>
      </div>

      {loading ? (
        <div className="p-4 flex items-center gap-2">
          <div className="w-4 h-4 border-2 border-slate-300 border-t-slate-600 rounded-full animate-spin" />
          <span className="text-sm text-slate-500">Loading AWS Config rules…</span>
        </div>
      ) : !isLive ? (
        <div className="p-4">
          <div className="flex items-start gap-3 p-3 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="information-circle" className="w-5 h-5 text-slate-400 flex-shrink-0 mt-0.5" strokeWidth={2} />
            <div className="text-xs text-slate-500">
              {data?.note ?? 'AWS Config not enabled or config:Describe* not granted.'}
            </div>
          </div>
        </div>
      ) : (
        <div className="p-4 space-y-3">
          {/* Summary tiles — straight from the live response */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {tiles.map(t => (
              <div
                key={t.key}
                className={`rounded-lg p-3 border ${t.cls}`}
                title={
                  truncated
                    ? t.bound === 'floor'
                      ? `The Config walk stopped short, so this is a floor: at least ${t.value} rules are ${t.label.toLowerCase()}, and more may be beyond the bound.`
                      : t.bound === 'ceiling'
                        ? `The compliance join stopped short, and every rule whose verdict it did not reach is counted here, so this is an upper bound of at most ${t.value} — not a measurement.`
                        : `Both Config walks stopped short: this bucket is inflated by verdicts that were never read AND missing the rules that were never listed, so ${t.value} is neither a floor nor a ceiling.`
                    : undefined
                }
              >
                <div className={`text-[10px] uppercase tracking-wide ${t.sub}`}>{t.label}</div>
                <div className={`text-2xl font-bold tabular-nums ${t.text}`}>{t.prefix}{t.value}</div>
              </div>
            ))}
          </div>

          {/* Honest note (no rules configured, or cached-age stamp) */}
          {data?.note && (
            <div className="flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
              <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" strokeWidth={2} />
              <div className="text-xs text-slate-500">{data.note}</div>
            </div>
          )}

          {/* Per-rule list — non-compliant surfaced first */}
          {rules.length > 0 ? (
            <div className="rounded-lg border border-slate-200 divide-y divide-slate-100 overflow-hidden max-h-96 overflow-y-auto">
              {rules.map(rule => {
                const cfg = CONFIG_COMPLIANCE_CONFIG[rule.compliance] ?? CONFIG_COMPLIANCE_CONFIG.INSUFFICIENT_DATA;
                return (
                  <div key={rule.name} className="flex items-center gap-2 px-3 py-2">
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${cfg.dot}`} />
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-medium text-slate-700 truncate" title={rule.description ?? rule.name}>{rule.name}</div>
                      {rule.description && (
                        <div className="text-[10px] text-slate-400 truncate">{rule.description}</div>
                      )}
                    </div>
                    {rule.source && (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500" title="Config rule source owner">
                        {rule.source}
                      </span>
                    )}
                    {typeof rule.noncompliant_resources === 'number' && rule.noncompliant_resources > 0 && (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700" title="Non-compliant resources (capped count)">
                        {rule.noncompliant_resources} resource{rule.noncompliant_resources !== 1 ? 's' : ''}
                      </span>
                    )}
                    <span className={`text-[9px] px-1.5 py-0.5 rounded border font-medium ${cfg.badge}`}>
                      {cfg.label}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-xs text-slate-500 p-3 rounded-lg bg-slate-50 border border-slate-200">
              AWS Config returned no rules for this account/region.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────── Framework-Aware Governance Program Builder ───────────────────────────

const FRAMEWORK_COLORS: Record<string, string> = {
  'NIST AI RMF': '#3b82f6',
  'SR 26-2': '#8b5cf6',
  'EU AI Act': '#f59e0b',
  'CRI FS AI RMF': '#10b981',
  'ISO 42001': '#06b6d4',
  'NAIC': '#ea580c',
  'OSFI E-23': '#ec4899',
  'OWASP LLM': '#dc2626',
  'MITRE ATLAS': '#db2777',
};

const CATEGORY_LABELS: Record<string, { label: string; color: string }> = {
  governance: { label: 'Governance', color: '#8b5cf6' },
  data: { label: 'Data', color: '#3b82f6' },
  model: { label: 'Model', color: '#10b981' },
  validation: { label: 'Validation', color: '#f59e0b' },
  deployment: { label: 'Deployment', color: '#06b6d4' },
  monitoring: { label: 'Monitoring', color: '#ec4899' },
  security: { label: 'Security', color: '#dc2626' },
  consumer: { label: 'Consumer', color: '#ea580c' },
};

// Framework deep-dive navigation identifiers. These are distinct from TabId
// (the Compliance Center's own tab ids) — the main component translates them
// into framework ids via fwIdMap before switching tabs.
type FrameworkNavId =
  | 'nist'
  | 'eu-ai-act'
  | 'finos-air'
  | 'owasp-llm'
  | 'sr26'
  | 'cri-ai-rmf'
  | 'osfi-e23'
  | 'iso-42001'
  | 'mitre-atlas'
  | 'naic-ai';

// Map framework names to framework nav IDs for navigation
const FRAMEWORK_TAB_MAP: Record<string, FrameworkNavId> = {
  'NIST AI RMF': 'nist',
  'EU AI Act': 'eu-ai-act',
  'FINOS AIR': 'finos-air',
  'OWASP LLM Top 10': 'owasp-llm',
  'SR 26-2': 'sr26',
  'CRI FS AI RMF': 'cri-ai-rmf',
  'OSFI E-23': 'osfi-e23',
  'ISO 42001': 'iso-42001',
  'MITRE ATLAS': 'mitre-atlas',
  'NAIC AI': 'naic-ai',
};

interface ProgramBuilderProps {
  onNavigateToFramework?: (tabId: FrameworkNavId) => void;
}

// Implementation phases with timeline estimates
const IMPLEMENTATION_PHASES = [
  { id: 'foundation', label: 'Foundation', description: 'Governance charter, committee, risk appetite', weeks: '2-4', color: '#8b5cf6', icon: <Icon name="building-office" className="w-5 h-5" /> },
  { id: 'policies', label: 'Policies', description: 'Data governance, vendor management, documentation standards', weeks: '3-6', color: '#3b82f6', icon: <Icon name="clipboard-document-list" className="w-5 h-5" /> },
  { id: 'processes', label: 'Processes', description: 'Model validation, bias testing, HITL workflows', weeks: '4-8', color: '#10b981', icon: <Icon name="cog-6-tooth" className="w-5 h-5" /> },
  { id: 'technology', label: 'Technology', description: 'Guardrails, security controls, runtime safety', weeks: '4-8', color: '#f59e0b', icon: <Icon name="wrench" className="w-5 h-5" /> },
  { id: 'operate', label: 'Operate', description: 'Training, incident response, continuous improvement', weeks: 'Ongoing', color: '#ef4444', icon: <Icon name="rocket-launch" className="w-5 h-5" /> },
];

// Framework metadata for comparison — descriptive attributes only. Control counts are
// deliberately not here; see CHECKLIST_CONTROL_TOTALS below.
// `mandatoryNote` DISCLOSES a contradiction rather than resolving it, which is the
// established precedent in this codebase for a fact-check that would otherwise move scored
// output: OSFI E-23 is binding but not in force, CRI's regions are US-only, and APRA's PPGs
// create no enforceable requirements — all three are disclosed in a note and NONE had its
// flag flipped, because `gapSeverity()` reads that flag and `getFrameworkStats().mandatory
// === 5` is pinned by a test. SR 26-2 now follows the same route: it carries TWO
// contradictions with a bold rose "Yes" in the Mandatory column, and both are stated instead
// of reclassified.
const FRAMEWORK_METADATA: Record<string, { type: string; region: string; mandatory: boolean; mandatoryNote?: string }> = {
  'NIST AI RMF': { type: 'Standards', region: 'US', mandatory: false },
  'SR 26-2': {
    type: 'Regulatory',
    region: 'US (Banking)',
    mandatory: true,
    // Imported verbatim, never restated — paraphrasing footnote 3 has already produced a
    // wrong claim twice, in opposite directions. See ./sr26Provenance.
    mandatoryNote:
      SR26_GENERATIVE_AND_AGENTIC_AI_EXCLUDED
      + ' ' + SR26_NOT_ENFORCEABLE
      + ' So the "Yes" in this column overstates the instrument twice over: the guidance'
      + ' creates no enforceable standard, and the agentic systems AVA scores against it are'
      + ' expressly outside its scope. The flag is left set because gap severity and the'
      + ' framework statistics read it.',
  },
  'EU AI Act': { type: 'Regulatory', region: 'EU', mandatory: true },
  'CRI FS AI RMF': { type: 'Industry', region: 'Global (FSI)', mandatory: false },
  'ISO 42001': { type: 'Standards', region: 'Global', mandatory: false },
  'NAIC': { type: 'Regulatory', region: 'US (Insurance)', mandatory: true },
  'OSFI E-23': { type: 'Regulatory', region: 'Canada', mandatory: true },
  'FINOS AIR': { type: 'Industry', region: 'Global (FSI)', mandatory: false },
  'OWASP LLM': { type: 'Technical', region: 'Global', mandatory: false },
  'MITRE ATLAS': { type: 'Technical', region: 'Global', mandatory: false },
  // Supervisory guidance to all Authorized Institutions, so mandatory in the same sense as
  // SR 26-2 and OSFI E-23 — albeit applied proportionately to each use case's materiality
  // and risk. Annex C's agentic concepts are NOT mandatory and are segregated into their
  // own checklist category rather than being reflected here.
  'HKMA ART': { type: 'Regulatory', region: 'Hong Kong', mandatory: true },
};

// Controls per framework, COUNTED from COMPLIANCE_CENTER_FRAMEWORKS rather than transcribed.
//
// These were ten hardcoded `totalControls` literals on FRAMEWORK_METADATA above, and one had
// drifted: 'CRI FS AI RMF' read 230 while that checklist carries 274. Nine of the ten
// literals equalled the checklist roll-up exactly (NIST 62, SR 26-2 36, EU 65, ISO 61,
// NAIC 74, OSFI 26, FINOS 46, OWASP 22, ATLAS 74), and nine exact hits on numbers that
// arbitrary is what identifies the intended quantity: the size of *this repo's* checklist,
// not the published size of the framework. OWASP LLM settles it — 22 is the checklist's
// sub-control count, where the published framework has 10 entries. CRI's 230 was the one
// row copied from the wrong source (the framework's own description string in mockData.ts
// still says "230 control objectives") and then never re-copied as the checklist grew.
//
// Counting removes the class of defect, not just the instance: adding a control to any
// checklist now moves this number, and a framework the checklist does not carry resolves to
// undefined and renders '—' rather than a stale integer.
//
// Deliberately NOT read from GET /govern/compliance/posture. That endpoint's total_controls
// is a different quantity — 45 for cri-fs-ai-rmf against these 274 — and the backend
// annotates it "informational (the frontend is authoritative for displayed control counts)".
// Substituting it would trade a stale count of the right thing for a live count of the
// wrong thing.
const CHECKLIST_CONTROL_TOTALS: Record<string, number> = Object.fromEntries(
  COMPLIANCE_CENTER_FRAMEWORKS.map(fw => [
    fw.shortName,
    fw.categories.reduce((sum, cat) => sum + cat.controls.length, 0),
  ]),
);

// Resolution of UNIFIED_CONTROL_MAPPINGS' `satisfies[].controls` references onto real controls.
//
// Two consumers read those strings as checklist control ids: `crossFrameworkImpact` (the "Also
// satisfies N other frameworks" chip on a checklist row) and the obligation counts below.
// Neither used to check that a reference names anything, so a reference that named nothing both
// rendered no chip AND still counted toward a displayed total — silently understating the first
// and inflating the second. Everything below counts only what resolves, and reports the rest.
//
// The index is BUILT from COMPLIANCE_CENTER_FRAMEWORKS rather than being a transcribed list of
// known-bad strings, so adding a control to a checklist starts resolving references to it. Two
// keys per control:
//   - its `id`, the canonical form ('NIST-GV-1.1');
//   - its `section`, but ONLY where that section names exactly one control in that framework.
//     This is what admits the NIST references: they carry published AI RMF subcategory
//     identifiers ('GOVERN 1.1'), and each is verbatim the `section` of exactly one control in
//     this checklist ('NIST-GV-1.1' has `section: 'GOVERN 1.1'`), so the two strings are two
//     spellings of one obligation. Sections shared by several controls (SR 26-2 '§IV.A', OWASP
//     LLM 'LLM01:2025') stay ambiguous and resolve to nothing rather than to an arbitrary
//     sibling — a wrong target would be a fabricated cross-framework claim, an unresolved one
//     is merely an honest gap.
// An `id` always wins over a `section` alias, so a canonical reference cannot be diverted.
const CONTROL_REF_INDEX: Map<string, Map<string, string>> = (() => {
  const byFramework = new Map<string, Map<string, string>>();
  COMPLIANCE_CENTER_FRAMEWORKS.forEach(fw => {
    const refs = new Map<string, string>();
    const sectionOwners = new Map<string, string[]>();
    fw.categories.forEach(cat => cat.controls.forEach(ctrl => {
      refs.set(ctrl.id, ctrl.id);
      if (ctrl.section) {
        const owners = sectionOwners.get(ctrl.section);
        if (owners) owners.push(ctrl.id);
        else sectionOwners.set(ctrl.section, [ctrl.id]);
      }
    }));
    sectionOwners.forEach((owners, section) => {
      if (owners.length === 1 && !refs.has(section)) refs.set(section, owners[0]);
    });
    byFramework.set(fw.shortName, refs);
  });
  return byFramework;
})();

/**
 * Split one `satisfies` entry's control references into the checklist control ids they resolve
 * to and the references that match no control in the named framework. `resolved` is canonical
 * (checklist ids) and deduped, so two spellings of one control count once.
 */
function splitControlRefs(framework: string, refs: string[]): { resolved: string[]; unresolved: string[] } {
  const index = CONTROL_REF_INDEX.get(framework);
  const resolved: string[] = [];
  const unresolved: string[] = [];
  refs.forEach(ref => {
    const id = index?.get(ref);
    if (id === undefined) unresolved.push(ref);
    else if (!resolved.includes(id)) resolved.push(id);
  });
  return { resolved, unresolved };
}

// Per-framework reference resolution across the WHOLE mapping table, independent of which
// frameworks the user has selected. Raw reference counts (a control referenced by two tasks
// counts twice), which is the quantity the framework-comparison table reports.
//
// EXPORTED so the repaired families can be pinned by a test rather than by a doc comment.
// Every previous repair here (FINOS' two, OSFI's three, CRI's eleven) was recorded only as
// prose, which is exactly how 'GV-1' survived two fact-checking passes: nothing could fail
// when a reference stopped resolving. See test_cri_fs_ai_rmf_control_ids.
export const MAPPING_REF_RESOLUTION: Record<string, { referenced: number; resolved: number }> = (() => {
  const byFramework: Record<string, { referenced: number; resolved: number }> = {};
  UNIFIED_CONTROL_MAPPINGS.forEach(task => task.satisfies.forEach(sat => {
    const entry = byFramework[sat.framework] ?? { referenced: 0, resolved: 0 };
    const { resolved } = splitControlRefs(sat.framework, sat.controls);
    entry.referenced += sat.controls.length;
    entry.resolved += resolved.length;
    byFramework[sat.framework] = entry;
  }));
  return byFramework;
})();

function GovernanceProgramBuilder({ onNavigateToFramework }: ProgramBuilderProps) {
  const [selectedFrameworks, setSelectedFrameworks] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem('ava_selected_frameworks');
      return saved ? new Set(JSON.parse(saved)) : new Set(['NIST AI RMF', 'SR 26-2']);
    } catch {
      return new Set(['NIST AI RMF', 'SR 26-2']);
    }
  });
  const [completedTasks, setCompletedTasks] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem('ava_unified_program_progress') || '{}');
    } catch {
      return {};
    }
  });
  const [expandedTask, setExpandedTask] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'unified' | 'by-framework' | 'timeline'>('unified');
  const [showMatrix, setShowMatrix] = useState(false);

  const availableFrameworks = getFrameworksFromMappings();

  const toggleFramework = (fw: string) => {
    const updated = new Set(selectedFrameworks);
    if (updated.has(fw)) updated.delete(fw);
    else updated.add(fw);
    setSelectedFrameworks(updated);
    localStorage.setItem('ava_selected_frameworks', JSON.stringify(Array.from(updated)));
  };

  const toggleTask = (taskId: string) => {
    const updated = { ...completedTasks, [taskId]: !completedTasks[taskId] };
    setCompletedTasks(updated);
    localStorage.setItem('ava_unified_program_progress', JSON.stringify(updated));
  };

  // Filter tasks to only those relevant to selected frameworks
  const relevantTasks = useMemo(() => {
    if (selectedFrameworks.size === 0) return [];
    return UNIFIED_CONTROL_MAPPINGS.filter(task =>
      task.satisfies.some(s => selectedFrameworks.has(s.framework))
    );
  }, [selectedFrameworks]);

  // Calculate total controls satisfied across all selected frameworks. Only references that
  // resolve to a control in that framework's checklist reach `total` — the rest are carried
  // separately as `unresolved` and reported, rather than padding a coverage number with
  // references to controls this build does not carry.
  const controlsSatisfied = useMemo(() => {
    const byFramework: Record<string, { total: number; completed: number; unresolved: number }> = {};
    selectedFrameworks.forEach(fw => {
      byFramework[fw] = { total: 0, completed: 0, unresolved: 0 };
    });

    relevantTasks.forEach(task => {
      task.satisfies.forEach(s => {
        if (selectedFrameworks.has(s.framework)) {
          const { resolved, unresolved } = splitControlRefs(s.framework, s.controls);
          byFramework[s.framework].total += resolved.length;
          byFramework[s.framework].unresolved += unresolved.length;
          if (completedTasks[task.taskId]) {
            byFramework[s.framework].completed += resolved.length;
          }
        }
      });
    });

    return byFramework;
  }, [selectedFrameworks, relevantTasks, completedTasks]);

  // References the selected frameworks' mappings name but their checklists do not carry, so the
  // roll-ups below can say how much of the mapping table they could not account for.
  const unresolvedRefTotal = Object.values(controlsSatisfied).reduce((sum, s) => sum + s.unresolved, 0);

  const completedCount = relevantTasks.filter(t => completedTasks[t.taskId]).length;
  const overallProgress = relevantTasks.length > 0 ? Math.round((completedCount / relevantTasks.length) * 100) : 0;

  // Group tasks by category for unified view
  const tasksByCategory = useMemo(() => {
    const groups: Record<string, FrameworkControlMapping[]> = {};
    relevantTasks.forEach(task => {
      if (!groups[task.category]) groups[task.category] = [];
      groups[task.category].push(task);
    });
    return groups;
  }, [relevantTasks]);

  // Group tasks by phase for timeline view
  const tasksByPhase = useMemo(() => {
    const groups: Record<string, FrameworkControlMapping[]> = {};
    relevantTasks.forEach(task => {
      if (!groups[task.phase]) groups[task.phase] = [];
      groups[task.phase].push(task);
    });
    return groups;
  }, [relevantTasks]);

  // Mapping-overlap stats — every number below is counted from UNIFIED_CONTROL_MAPPINGS,
  // with no assumed effort model. `mappedControls` is the distinct (framework, control)
  // pairs the selected tasks actually satisfy, and `workItemReduction` is the measured
  // collapse of those obligations into shared tasks (1 - tasks / obligations). It is a
  // count of work items, not an estimate of implementation effort or cost.
  //
  // "Actually satisfy" is load-bearing: a control reference is counted only once it resolves to
  // a control in that framework's checklist (see CONTROL_REF_INDEX). Counting the raw strings
  // inflated `mappedControls` with obligations that point at nothing — and because
  // `workItemReduction` is 1 - tasks/obligations, every phantom obligation also pushed the
  // headline percentage up. `unresolvedControls` is the size of that excluded set and is
  // disclosed next to the totals, so the number shrinking is visible rather than silent.
  const efficiencyStats = useMemo(() => {
    if (selectedFrameworks.size <= 1) return null;
    // Named for what it is. This was `publishedControls`, and the sentence it feeds said
    // "controls published across the selected frameworks" — a claim the number does not
    // support, since it is the roll-up of this app's checklists (see
    // CHECKLIST_CONTROL_TOTALS). Frameworks with no checklist here contribute 0, so the
    // denominator never counts a framework it cannot enumerate.
    const checklistControls = Array.from(selectedFrameworks).reduce((sum, fw) => {
      return sum + (CHECKLIST_CONTROL_TOTALS[fw] ?? 0);
    }, 0);
    const unifiedTasks = relevantTasks.length;
    const mapped = new Set<string>();
    const unresolved = new Set<string>();
    relevantTasks.forEach(task => task.satisfies.forEach(sat => {
      if (selectedFrameworks.has(sat.framework)) {
        const split = splitControlRefs(sat.framework, sat.controls);
        split.resolved.forEach(id => mapped.add(`${sat.framework}::${id}`));
        split.unresolved.forEach(ref => unresolved.add(`${sat.framework}::${ref}`));
      }
    }));
    const mappedControls = mapped.size;
    const unresolvedControls = unresolved.size;
    const referencedControls = mappedControls + unresolvedControls;
    // Nothing referenced at all means nothing to report. Nothing *resolved* is a different
    // state and is reported (the caller branches on `mappedControls === 0`), because a callout
    // that vanished would hide the same fact the inflated count used to misstate.
    if (unifiedTasks === 0 || referencedControls === 0) return null;
    const controlsPerTask = mappedControls === 0 ? 0 : Math.round((mappedControls / unifiedTasks) * 10) / 10;
    const workItemReduction = mappedControls === 0 ? 0 : Math.max(Math.round((1 - unifiedTasks / mappedControls) * 100), 0);
    return { checklistControls, unifiedTasks, mappedControls, unresolvedControls, referencedControls, controlsPerTask, workItemReduction };
  }, [selectedFrameworks, relevantTasks]);

  return (
    <div className="space-y-4">
      {/* Header Card - Platform consistent styling */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-start justify-between">
          <div className="flex-1">
            <div className="flex items-center gap-3 mb-2">
              <div className="w-10 h-10 rounded-lg bg-slate-100 flex items-center justify-center">
                <Icon name="wrench-screwdriver" className="w-5 h-5 text-slate-600" strokeWidth={2} />
              </div>
              <div>
                <h2 className="text-lg font-semibold text-slate-900">AI Governance Program Builder</h2>
                <p className="text-slate-500 text-sm">Unified compliance across {availableFrameworks.length} frameworks</p>
              </div>
            </div>
            <p className="text-slate-500 text-sm mt-2 max-w-2xl">
              Build once, satisfy many. Our unified task mapping eliminates duplicate compliance work by identifying
              shared controls across regulatory and industry frameworks.
            </p>
          </div>
          <div className="hidden lg:flex items-center gap-2">
            <button
              onClick={() => setShowMatrix(!showMatrix)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all flex items-center gap-1.5 ${
                showMatrix ? 'bg-slate-200 text-slate-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              <Icon name="table-cells" className="w-3.5 h-3.5" />
              Compare Frameworks
            </button>
          </div>
        </div>

        {/* Quick Stats */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4 pt-4 border-t border-slate-100">
          <div className="text-center">
            <div className="text-2xl font-bold text-slate-800 tabular-nums">{selectedFrameworks.size}</div>
            <div className="text-xs text-slate-500">Selected Frameworks</div>
          </div>
          <div className="text-center">
            <div className="text-2xl font-bold text-slate-800 tabular-nums">{relevantTasks.length}</div>
            <div className="text-xs text-slate-500">Unified Tasks</div>
          </div>
          <div className="text-center">
            <div className="text-2xl font-bold text-slate-800 tabular-nums">
              {Object.values(controlsSatisfied).reduce((sum, s) => sum + s.total, 0)}
            </div>
            <div className="text-xs text-slate-500">Controls Covered</div>
          </div>
          <div className="text-center">
            <div className="flex items-center justify-center gap-2">
              <div className="w-16 h-2 bg-slate-200 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${overallProgress}%`, background: overallProgress >= 80 ? '#10b981' : overallProgress >= 40 ? '#3b82f6' : '#f59e0b' }}
                />
              </div>
              <span className="text-2xl font-bold text-slate-800 tabular-nums">{overallProgress}%</span>
            </div>
            <div className="text-xs text-slate-500">Complete</div>
          </div>
        </div>

        {/* Mapping-overlap callout (when multiple frameworks selected). Counted from the
            control mappings on this page — distinct obligations vs shared tasks — so the
            model behind the percentage is stated rather than assumed. The second branch is the
            case where the mappings for the selected frameworks reference controls but none of
            them resolve: there is no overlap figure to state, and saying so beats rendering
            nothing at all. */}
        {efficiencyStats && (efficiencyStats.mappedControls === 0 ? (
          <div className="mt-4 p-3 bg-amber-50/60 rounded-lg border border-amber-200">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-amber-100 flex items-center justify-center flex-shrink-0">
                <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600" strokeWidth={2} />
              </div>
              <div className="flex-1 text-xs text-amber-800">
                <span className="font-medium">No overlap to report:</span> none of the {efficiencyStats.referencedControls} control
                references these {efficiencyStats.unifiedTasks} tasks carry for the selected frameworks match a control id in this
                platform's checklists, so there is no obligation count to collapse.
                <span className="block text-[11px] text-amber-700/80 mt-0.5">
                  The mappings name published framework identifiers this build's checklists do not use. Expand a task's frameworks
                  to see which references are affected.
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="mt-4 p-3 bg-emerald-50/50 rounded-lg border border-emerald-100">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-emerald-100 flex items-center justify-center flex-shrink-0">
                <span className="text-sm font-bold text-emerald-600">{efficiencyStats.workItemReduction}%</span>
              </div>
              <div className="flex-1 text-xs text-emerald-700">
                <span className="font-medium">Fewer work items:</span> the {efficiencyStats.mappedControls} distinct framework
                controls these tasks map to are covered by {efficiencyStats.unifiedTasks} shared tasks
                (~{efficiencyStats.controlsPerTask} controls per task).
                <span className="block text-[11px] text-emerald-600/80 mt-0.5">
                  Counted from the mappings below: {efficiencyStats.mappedControls} of the {efficiencyStats.checklistControls} controls
                  in this platform's checklists for the selected frameworks are mapped here. Not an estimate of implementation effort or cost.
                </span>
                {efficiencyStats.unresolvedControls > 0 && (
                  <span className="block text-[11px] text-amber-700 mt-0.5">
                    {efficiencyStats.mappedControls} of the {efficiencyStats.referencedControls} control references in these mappings
                    resolve to a control in the AVA checklist. Excluded from every count above:{' '}
                    {efficiencyStats.unresolvedControls === 1
                      ? 'one reference naming a control'
                      : `${efficiencyStats.unresolvedControls} references naming controls`}{' '}
                    the checklist does not carry.
                  </span>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Framework Comparison Matrix (collapsible) */}
      {showMatrix && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Icon name="table-cells" className="w-4 h-4 text-slate-500" />
              <span className="text-sm font-medium text-slate-800">Framework Comparison</span>
            </div>
            <button onClick={() => setShowMatrix(false)} className="text-slate-400 hover:text-slate-600">
              <Icon name="x-mark" className="w-4 h-4" />
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200">
                  <th className="text-left px-3 py-2 font-semibold text-slate-600">Framework</th>
                  <th className="text-left px-3 py-2 font-semibold text-slate-600">Type</th>
                  <th className="text-left px-3 py-2 font-semibold text-slate-600">Region</th>
                  <th className="text-center px-3 py-2 font-semibold text-slate-600">Mandatory</th>
                  {/* "Controls" is the size of this platform's checklist for the framework,
                      counted at module load — not the published control count of the
                      framework itself. Labelled so a reader cannot take it for the latter. */}
                  <th className="text-center px-3 py-2 font-semibold text-slate-600">
                    Controls
                    <span className="block font-normal text-[10px] text-slate-400">in AVA checklist</span>
                  </th>
                  {/* How much of the mapping table below can actually be pointed at a control
                      in that framework's checklist. Reported rather than hidden: an unresolved
                      reference is a real data-quality fact about this build, and it is the
                      reason a framework's mapped-obligation count can be lower than the number
                      of references written for it. */}
                  <th className="text-center px-3 py-2 font-semibold text-slate-600">
                    Mapped Refs
                    <span className="block font-normal text-[10px] text-slate-400">resolved of written</span>
                  </th>
                  <th className="text-center px-3 py-2 font-semibold text-slate-600">Selected</th>
                </tr>
              </thead>
              <tbody>
                {availableFrameworks.map(fw => {
                  const meta = FRAMEWORK_METADATA[fw];
                  const isSelected = selectedFrameworks.has(fw);
                  const color = FRAMEWORK_COLORS[fw] || '#64748b';
                  const refs = MAPPING_REF_RESOLUTION[fw];
                  const refGap = refs ? refs.referenced - refs.resolved : 0;
                  return (
                    <tr key={fw} className={`border-b border-slate-100 ${isSelected ? 'bg-blue-50/50' : 'hover:bg-slate-50'}`}>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span className="w-2 h-2 rounded-full" style={{ background: color }} />
                          <span className="font-medium text-slate-800">{fw}</span>
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                          meta?.type === 'Regulatory' ? 'bg-rose-100 text-rose-700' :
                          meta?.type === 'Standards' ? 'bg-blue-100 text-blue-700' :
                          meta?.type === 'Industry' ? 'bg-violet-100 text-violet-700' :
                          'bg-slate-100 text-slate-700'
                        }`}>
                          {meta?.type || 'Unknown'}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-slate-600">{meta?.region || '—'}</td>
                      {/* A bold rose "Yes" is the strongest claim this table makes, so where
                          the instrument itself contradicts it the cell says so. The marker is
                          VISIBLE (a dagger), not tooltip-only: a disclosure a reader has to
                          hover to discover is a disclosure that reaches no one. Full text is
                          repeated under the table for the same reason. */}
                      <td className="px-3 py-2 text-center">
                        {meta?.mandatory ? (
                          <span
                            className="text-rose-600 font-semibold"
                            title={meta.mandatoryNote ?? undefined}
                          >
                            Yes
                            {meta.mandatoryNote ? (
                              <span className="text-amber-600 font-bold ml-0.5" aria-hidden="true">&dagger;</span>
                            ) : null}
                          </span>
                        ) : (
                          <span className="text-slate-400">No</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-center font-medium text-slate-700">{CHECKLIST_CONTROL_TOTALS[fw] ?? '—'}</td>
                      <td
                        className={`px-3 py-2 text-center font-medium ${refGap > 0 ? 'text-amber-700' : 'text-slate-700'}`}
                        title={
                          !refs
                            ? 'No control references are written for this framework.'
                            : refGap > 0
                              ? `${refGap} of the ${refs.referenced} control references written for ${fw} match no control id in this platform's checklist for it, so they are excluded from the mapped-obligation counts.`
                              : `All ${refs.referenced} control references written for ${fw} resolve to a control in this platform's checklist.`
                        }
                      >
                        {refs ? `${refs.resolved} of ${refs.referenced}` : '—'}
                      </td>
                      <td className="px-3 py-2 text-center">
                        <button
                          onClick={() => toggleFramework(fw)}
                          className={`w-6 h-6 rounded-full border-2 flex items-center justify-center transition-all ${
                            isSelected ? 'bg-blue-500 border-blue-500 text-white' : 'border-slate-300 hover:border-slate-400'
                          }`}
                        >
                          {isSelected && <Icon name="check" className="w-3 h-3" />}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {/* The dagger footnotes, rendered in full. Derived from FRAMEWORK_METADATA rather
                than transcribed, so a note added to the data cannot fail to reach the screen —
                which is the exact defect this block fixes: the SR 26-2 scope carve-out was
                exported from ./sr26Provenance and imported by nothing. */}
            {availableFrameworks.some(fw => FRAMEWORK_METADATA[fw]?.mandatoryNote) && (
              <div className="mt-3 pt-3 border-t border-slate-100 space-y-2">
                {availableFrameworks
                  .filter(fw => FRAMEWORK_METADATA[fw]?.mandatoryNote)
                  .map(fw => (
                    <p key={fw} className="text-[10px] text-slate-500 leading-relaxed">
                      <span className="text-amber-600 font-bold" aria-hidden="true">&dagger;</span>{' '}
                      <span className="font-semibold text-slate-700">{fw}</span>{' '}
                      {FRAMEWORK_METADATA[fw]!.mandatoryNote}
                    </p>
                  ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Implementation Timeline */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Icon name="calendar" className="w-4 h-4 text-slate-500" />
            <span className="text-sm font-medium text-slate-800">Implementation Timeline</span>
          </div>
          <span className="text-[10px] text-slate-500">Typical rollout: 12-20 weeks</span>
        </div>
        <div className="p-4">
          <div className="flex items-start gap-0">
            {IMPLEMENTATION_PHASES.map((phase, idx) => {
              const phaseTasks = tasksByPhase[phase.id] || [];
              const phaseCompleted = phaseTasks.filter(t => completedTasks[t.taskId]).length;
              const phaseProgress = phaseTasks.length > 0 ? Math.round((phaseCompleted / phaseTasks.length) * 100) : 0;
              const isActive = phaseProgress > 0 && phaseProgress < 100;
              const isComplete = phaseProgress === 100;

              return (
                <div key={phase.id} className="flex-1 relative">
                  {/* Connector line */}
                  {idx < IMPLEMENTATION_PHASES.length - 1 && (
                    <div className="absolute top-4 left-1/2 w-full h-0.5 bg-slate-200 z-0">
                      <div
                        className="h-full transition-all"
                        style={{ width: `${phaseProgress}%`, background: phase.color }}
                      />
                    </div>
                  )}
                  {/* Phase node */}
                  <div className="relative z-10 flex flex-col items-center">
                    <div
                      className={`w-8 h-8 rounded-full flex items-center justify-center text-lg transition-all ${
                        isComplete ? 'ring-2 ring-offset-2' : isActive ? 'ring-2 ring-offset-2 animate-pulse' : ''
                      }`}
                      style={{
                        background: isComplete || isActive ? phase.color : '#e2e8f0',
                        color: isComplete || isActive ? 'white' : '#94a3b8',
                        ['--tw-ring-color' as string]: phase.color,
                      }}
                    >
                      {isComplete ? <Icon name="check" className="w-5 h-5" /> : phase.icon}
                    </div>
                    <div className="mt-2 text-center">
                      <div className="text-xs font-semibold text-slate-800">{phase.label}</div>
                      <div className="text-[10px] text-slate-500 max-w-[100px] leading-tight hidden md:block">{phase.description}</div>
                      <div className="text-[10px] font-medium mt-1" style={{ color: phase.color }}>
                        {phaseTasks.length > 0 ? `${phaseCompleted}/${phaseTasks.length}` : '—'}
                      </div>
                      <div className="text-[9px] text-slate-400">{phase.weeks}</div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Framework Selector */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <Icon name="clipboard-document-check" className="w-4 h-4 text-slate-500" strokeWidth={2} />
            <span className="text-sm font-medium text-slate-800">Select Frameworks</span>
          </div>
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5 bg-slate-100 rounded-lg p-0.5">
              <button
                onClick={() => setViewMode('unified')}
                className={`px-2 py-1 text-[10px] font-medium rounded ${viewMode === 'unified' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500'}`}
              >
                Unified
              </button>
              <button
                onClick={() => setViewMode('by-framework')}
                className={`px-2 py-1 text-[10px] font-medium rounded ${viewMode === 'by-framework' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500'}`}
              >
                By Framework
              </button>
              <button
                onClick={() => setViewMode('timeline')}
                className={`px-2 py-1 text-[10px] font-medium rounded ${viewMode === 'timeline' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500'}`}
              >
                Timeline
              </button>
            </div>
            <div className="flex items-center gap-2">
              <div className="w-24 h-2 bg-slate-200 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${overallProgress}%`, background: overallProgress >= 80 ? '#10b981' : overallProgress >= 40 ? '#3b82f6' : '#f59e0b' }}
                />
              </div>
              <span className="text-xs font-semibold text-slate-600">{overallProgress}%</span>
            </div>
          </div>
        </div>

        <div className="mb-3">
          <div className="text-[10px] text-slate-500 uppercase tracking-wide mb-2">Click to toggle frameworks:</div>
          <div className="flex flex-wrap gap-2">
            {availableFrameworks.map(fw => {
              const isSelected = selectedFrameworks.has(fw);
              const color = FRAMEWORK_COLORS[fw] || '#64748b';
              const tabId = FRAMEWORK_TAB_MAP[fw];
              return (
                <div key={fw} className="flex items-center gap-1">
                  <button
                    onClick={() => toggleFramework(fw)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all border-2 ${
                      isSelected ? 'text-white shadow-sm' : 'bg-white/60 hover:bg-white'
                    }`}
                    style={{
                      background: isSelected ? color : undefined,
                      borderColor: color,
                      color: isSelected ? 'white' : color,
                    }}
                  >
                    {fw}
                    {isSelected && controlsSatisfied[fw] && (
                      <span className="ml-1.5 text-[9px] opacity-80">
                        {controlsSatisfied[fw].completed}/{controlsSatisfied[fw].total}
                      </span>
                    )}
                  </button>
                  {tabId && onNavigateToFramework && (
                    <button
                      onClick={() => onNavigateToFramework(tabId)}
                      className="text-[9px] text-blue-600 hover:text-blue-800 hover:underline"
                      title={`View ${fw} details`}
                    >
                      Details →
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Framework Coverage Summary */}
        {selectedFrameworks.size > 1 && (
          <div className="bg-white/60 rounded-xl p-3 border border-slate-200/60">
            <div className="text-[10px] text-slate-500 uppercase tracking-wide mb-2">Control Coverage by Framework</div>
            <div className="grid grid-cols-3 md:grid-cols-5 gap-2">
              {Array.from(selectedFrameworks).map(fw => {
                const stats = controlsSatisfied[fw];
                const pct = stats?.total > 0 ? Math.round((stats.completed / stats.total) * 100) : 0;
                const color = FRAMEWORK_COLORS[fw] || '#64748b';
                const tabId = FRAMEWORK_TAB_MAP[fw];
                return (
                  <div key={fw} className="text-center p-2 rounded-lg bg-slate-50 group">
                    <div className="text-[9px] font-medium truncate" style={{ color }}>{fw}</div>
                    <div className="text-lg font-bold text-slate-800">{pct}%</div>
                    <div className="text-[9px] text-slate-400">{stats?.completed || 0}/{stats?.total || 0} controls</div>
                    {/* Per-framework disclosure at the point of use: this framework's mappings
                        reference controls the checklist does not carry, and they are not in the
                        denominator above. */}
                    {stats?.unresolved ? (
                      <div
                        className="text-[9px] text-amber-600"
                        title={`${stats.unresolved} control reference(s) written for ${fw} match no control id in this platform's checklist for it, so they are not counted above.`}
                      >
                        +{stats.unresolved} not in AVA checklist
                      </div>
                    ) : null}
                    <div className="w-full h-1 bg-slate-200 rounded-full mt-1 overflow-hidden">
                      <div className="h-full rounded-full" style={{ width: `${pct}%`, background: color }} />
                    </div>
                    {tabId && onNavigateToFramework && (
                      <button
                        onClick={() => onNavigateToFramework(tabId)}
                        className="text-[9px] text-blue-600 hover:text-blue-800 hover:underline mt-1 opacity-0 group-hover:opacity-100 transition-opacity"
                      >
                        View Details →
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            {selectedFrameworks.size >= 2 && (
              <div className="mt-3 p-2 bg-emerald-50 rounded-lg border border-emerald-200">
                <div className="flex items-center gap-2">
                  <Icon name="check" className="w-4 h-4 text-emerald-600" strokeWidth={2} />
                  <span className="text-xs text-emerald-800">
                    <strong>{relevantTasks.length} unified tasks</strong> satisfy{' '}
                    <strong>{Object.values(controlsSatisfied).reduce((sum, s) => sum + s.total, 0)} total controls</strong>{' '}
                    across {selectedFrameworks.size} frameworks
                    {unresolvedRefTotal > 0 && (
                      <span className="block text-[11px] text-amber-700 mt-0.5">
                        Counted from references that resolve to a control in the AVA checklist. Not counted:{' '}
                        {unresolvedRefTotal === 1
                          ? 'one further reference naming a control'
                          : `${unresolvedRefTotal} further references naming controls`}{' '}
                        the checklist does not carry.
                      </span>
                    )}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Tasks Display */}
      {selectedFrameworks.size === 0 ? (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-6 text-center">
          <div className="text-amber-600 text-lg mb-2">Select at least one framework</div>
          <div className="text-sm text-amber-700">Choose the regulatory frameworks you need to comply with above.</div>
        </div>
      ) : viewMode === 'unified' ? (
        <div className="space-y-4">
          {Object.keys(tasksByCategory).length === 0 && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-8 text-center">
              <div className="text-slate-400 text-lg mb-2">No tasks found</div>
              <div className="text-sm text-slate-500">
                No governance tasks are mapped to your selected frameworks.
              </div>
            </div>
          )}
          {Object.entries(tasksByCategory).map(([category, tasks]) => {
            const catMeta = CATEGORY_LABELS[category] || { label: category, color: '#64748b' };
            const catCompleted = tasks.filter(t => completedTasks[t.taskId]).length;

            return (
              <div key={category} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 overflow-hidden">
                <div className="p-3 border-b border-slate-100 flex items-center justify-between" style={{ borderLeftWidth: '4px', borderLeftColor: catMeta.color }}>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold px-2 py-0.5 rounded text-white" style={{ background: catMeta.color }}>
                      {catMeta.label}
                    </span>
                    <span className="text-xs text-slate-500">{catCompleted}/{tasks.length} tasks</span>
                  </div>
                  <div className="w-20 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${tasks.length > 0 ? (catCompleted / tasks.length) * 100 : 0}%`, background: catMeta.color }} />
                  </div>
                </div>

                <div className="p-3 space-y-2">
                  {tasks.map(task => {
                    const done = completedTasks[task.taskId];
                    const isExpanded = expandedTask === task.taskId;
                    // Each entry carries its reference split, so the badge count and the
                    // expanded list agree on which of this task's references name a control
                    // that exists here.
                    const relevantSatisfies = task.satisfies
                      .filter(s => selectedFrameworks.has(s.framework))
                      .map(s => ({ ...s, ...splitControlRefs(s.framework, s.controls) }));

                    return (
                      <div
                        key={task.taskId}
                        className={`p-3 rounded-lg border transition-all ${done ? 'bg-emerald-50/50 border-emerald-200' : 'bg-slate-50/80 border-slate-200/60'}`}
                      >
                        <div className="flex items-start gap-3">
                          <button
                            onClick={() => toggleTask(task.taskId)}
                            className={`w-5 h-5 rounded border-2 flex items-center justify-center flex-shrink-0 mt-0.5 transition-all ${
                              done ? 'bg-emerald-500 border-emerald-500 text-white' : 'border-slate-300 hover:border-slate-400'
                            }`}
                          >
                            {done && <Icon name="check" className="w-3.5 h-3.5" strokeWidth={2.5} />}
                          </button>
                          <div className="flex-1">
                            <div className="flex items-start justify-between">
                              <div className={`text-sm font-medium ${done ? 'text-slate-400 line-through' : 'text-slate-900'}`}>
                                {task.taskName}
                              </div>
                              <button
                                onClick={() => setExpandedTask(isExpanded ? null : task.taskId)}
                                className="text-[10px] text-blue-600 hover:text-blue-700"
                              >
                                {isExpanded ? 'Hide' : 'Show'} frameworks
                              </button>
                            </div>
                            <div className="text-xs text-slate-500 mt-0.5">{task.description}</div>

                            {/* Framework badges showing what this task satisfies */}
                            <div className="flex flex-wrap gap-1.5 mt-2">
                              {relevantSatisfies.map(s => (
                                <span
                                  key={s.framework}
                                  className="text-[9px] px-1.5 py-0.5 rounded font-medium"
                                  style={{
                                    background: `${FRAMEWORK_COLORS[s.framework]}15`,
                                    color: FRAMEWORK_COLORS[s.framework],
                                    border: `1px solid ${FRAMEWORK_COLORS[s.framework]}40`,
                                  }}
                                  title={
                                    s.unresolved.length > 0
                                      ? `Satisfies ${s.resolved.length} control(s) in the AVA checklist: ${s.resolved.join(', ') || 'none'}. ${s.unresolved.length} further reference(s) match no control id here: ${s.unresolved.join(', ')}.`
                                      : `Satisfies ${s.resolved.length} controls: ${s.resolved.join(', ')}`
                                  }
                                >
                                  {s.framework} ({s.unresolved.length > 0 ? `${s.resolved.length} of ${s.controls.length}` : s.resolved.length})
                                </span>
                              ))}
                            </div>

                            {/* Expanded details */}
                            {isExpanded && (
                              <div className="mt-3 p-2 bg-white rounded-lg border border-slate-200 space-y-2">
                                {relevantSatisfies.map(s => (
                                  <div key={s.framework}>
                                    <div className="text-[10px] font-semibold" style={{ color: FRAMEWORK_COLORS[s.framework] }}>
                                      {s.framework} {s.section && `(${s.section})`}
                                    </div>
                                    <div className="text-[10px] text-slate-500">
                                      Controls: {s.resolved.join(', ') || 'none in AVA checklist'}
                                    </div>
                                    {/* The most precise place to disclose the gap: the exact
                                        reference strings this build cannot resolve, next to the
                                        ones it can. */}
                                    {s.unresolved.length > 0 && (
                                      <div className="text-[10px] text-amber-600">
                                        Not in AVA checklist: {s.unresolved.join(', ')}
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}

                            {/* Deliverable and links */}
                            <div className="flex items-center gap-2 mt-2">
                              <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700">{task.deliverable}</span>
                              {task.template && (
                                <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 cursor-pointer hover:bg-amber-200 inline-flex items-center gap-1">
                                  <Icon name="document-text" className="w-3 h-3" /> Template
                                </span>
                              )}
                              {task.platform && (
                                <Link to={task.platform} className="text-[9px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 hover:bg-violet-200">
                                  Open in Platform →
                                </Link>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : viewMode === 'by-framework' ? (
        /* By Framework View */
        <div className="space-y-4">
          {Array.from(selectedFrameworks).map(fw => {
            const color = FRAMEWORK_COLORS[fw] || '#64748b';
            const fwTasks = relevantTasks.filter(t => t.satisfies.some(s => s.framework === fw));
            const fwCompleted = fwTasks.filter(t => completedTasks[t.taskId]).length;

            return (
              <div key={fw} className="bg-white/80 backdrop-blur-sm rounded-xl border overflow-hidden" style={{ borderColor: `${color}40` }}>
                <div className="p-3 border-b" style={{ background: `${color}10`, borderColor: `${color}20` }}>
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold" style={{ color }}>{fw}</span>
                      <span className="text-xs text-slate-500">{fwCompleted}/{fwTasks.length} tasks · {controlsSatisfied[fw]?.completed || 0}/{controlsSatisfied[fw]?.total || 0} controls</span>
                    </div>
                    <div className="w-24 h-2 bg-slate-200 rounded-full overflow-hidden">
                      <div className="h-full rounded-full" style={{ width: `${fwTasks.length > 0 ? (fwCompleted / fwTasks.length) * 100 : 0}%`, background: color }} />
                    </div>
                  </div>
                </div>

                <div className="p-3 space-y-2">
                  {fwTasks.map(task => {
                    const done = completedTasks[task.taskId];
                    const fwSatisfy = task.satisfies.find(s => s.framework === fw);
                    const fwSplit = fwSatisfy ? splitControlRefs(fw, fwSatisfy.controls) : null;
                    const otherFrameworks = task.satisfies.filter(s => s.framework !== fw && selectedFrameworks.has(s.framework));

                    return (
                      <div key={task.taskId} className={`p-3 rounded-lg border ${done ? 'bg-emerald-50/50 border-emerald-200' : 'bg-slate-50/80 border-slate-200/60'}`}>
                        <div className="flex items-start gap-3">
                          <button
                            onClick={() => toggleTask(task.taskId)}
                            className={`w-5 h-5 rounded border-2 flex items-center justify-center flex-shrink-0 mt-0.5 transition-all ${
                              done ? 'bg-emerald-500 border-emerald-500 text-white' : 'border-slate-300 hover:border-slate-400'
                            }`}
                          >
                            {done && <Icon name="check" className="w-3.5 h-3.5" strokeWidth={2.5} />}
                          </button>
                          <div className="flex-1">
                            <div className={`text-sm font-medium ${done ? 'text-slate-400 line-through' : 'text-slate-900'}`}>
                              {task.taskName}
                            </div>
                            <div className="text-[10px] text-slate-500 mt-0.5">
                              {fwSatisfy?.section && <span className="font-medium">{fwSatisfy.section}:</span>} {fwSplit?.resolved.join(', ')}
                              {fwSplit && fwSplit.unresolved.length > 0 && (
                                <span className="text-amber-600">
                                  {fwSplit.resolved.length > 0 ? ' · ' : ' '}
                                  {fwSplit.unresolved.join(', ')} (not in AVA checklist)
                                </span>
                              )}
                            </div>
                            {otherFrameworks.length > 0 && (
                              <div className="flex items-center gap-1 mt-1.5">
                                <span className="text-[9px] text-emerald-600 font-medium">Also satisfies:</span>
                                {otherFrameworks.map(s => (
                                  <span key={s.framework} className="text-[9px] px-1 py-0.5 rounded" style={{ background: `${FRAMEWORK_COLORS[s.framework]}15`, color: FRAMEWORK_COLORS[s.framework] }}>
                                    {s.framework}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        /* Timeline View - Tasks grouped by implementation phase */
        <div className="space-y-4">
          {IMPLEMENTATION_PHASES.map(phase => {
            const phaseTasks = tasksByPhase[phase.id] || [];
            if (phaseTasks.length === 0) return null;
            const phaseCompleted = phaseTasks.filter(t => completedTasks[t.taskId]).length;
            const phaseProgress = Math.round((phaseCompleted / phaseTasks.length) * 100);

            return (
              <div key={phase.id} className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div
                  className="px-4 py-3 border-b flex items-center justify-between"
                  style={{ borderLeftWidth: '4px', borderLeftColor: phase.color, background: `${phase.color}08` }}
                >
                  <div className="flex items-center gap-3">
                    <span className="text-xl">{phase.icon}</span>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-bold" style={{ color: phase.color }}>{phase.label}</span>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">
                          {phase.weeks}
                        </span>
                      </div>
                      <div className="text-xs text-slate-500">{phase.description}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-xs font-medium text-slate-600">{phaseCompleted}/{phaseTasks.length}</span>
                    <div className="w-32 h-2 bg-slate-200 rounded-full overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{ width: `${phaseProgress}%`, background: phase.color }}
                      />
                    </div>
                    <span className="text-xs font-bold" style={{ color: phase.color }}>{phaseProgress}%</span>
                  </div>
                </div>

                <div className="p-3 grid gap-2 md:grid-cols-2">
                  {phaseTasks.map(task => {
                    const done = completedTasks[task.taskId];
                    const relevantSatisfies = task.satisfies.filter(s => selectedFrameworks.has(s.framework));
                    // Resolved references only, so this agrees with the roll-ups above rather
                    // than counting references to controls the checklists do not carry. The
                    // remainder is shown beside it, so a task reading '0 controls' says why.
                    const splits = relevantSatisfies.map(s => splitControlRefs(s.framework, s.controls));
                    const totalControls = splits.reduce((sum, s) => sum + s.resolved.length, 0);
                    const unresolvedControls = splits.reduce((sum, s) => sum + s.unresolved.length, 0);

                    return (
                      <div
                        key={task.taskId}
                        className={`p-3 rounded-lg border transition-all ${
                          done ? 'bg-emerald-50/50 border-emerald-200' : 'bg-slate-50/80 border-slate-200/60'
                        }`}
                      >
                        <div className="flex items-start gap-3">
                          <button
                            onClick={() => toggleTask(task.taskId)}
                            className={`w-5 h-5 rounded border-2 flex items-center justify-center flex-shrink-0 mt-0.5 transition-all ${
                              done ? 'bg-emerald-500 border-emerald-500 text-white' : 'border-slate-300 hover:border-slate-400'
                            }`}
                          >
                            {done && <Icon name="check" className="w-3.5 h-3.5" strokeWidth={2.5} />}
                          </button>
                          <div className="flex-1 min-w-0">
                            <div className={`text-sm font-medium truncate ${done ? 'text-slate-400 line-through' : 'text-slate-900'}`}>
                              {task.taskName}
                            </div>
                            <div className="flex items-center gap-2 mt-1">
                              <span className="text-[9px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700">{task.deliverable}</span>
                              <span className="text-[9px] text-slate-500">→ {totalControls} controls</span>
                              {unresolvedControls > 0 && (
                                <span
                                  className="text-[9px] text-amber-600"
                                  title={`${unresolvedControls} control reference(s) on this task match no control id in the selected frameworks' checklists here, so they are not counted.`}
                                >
                                  +{unresolvedControls} not in AVA checklist
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-1 mt-1.5">
                              {relevantSatisfies.slice(0, 4).map(s => (
                                <span
                                  key={s.framework}
                                  className="text-[8px] px-1 py-0.5 rounded"
                                  style={{ background: `${FRAMEWORK_COLORS[s.framework]}15`, color: FRAMEWORK_COLORS[s.framework] }}
                                >
                                  {s.framework}
                                </span>
                              ))}
                              {relevantSatisfies.length > 4 && (
                                <span className="text-[8px] text-slate-400">+{relevantSatisfies.length - 4}</span>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────── Main Component ───────────────────────────

/**
 * The tab ids, as a RUNTIME ARRAY with the type derived from it.
 *
 * WHY NOT A BARE UNION, WHICH IS WHAT THIS WAS. A `type TabId = 'a' | 'b' | …` exists only
 * at compile time, so nothing can validate a `?tab=` token against it — and until
 * 2026-11-20 nothing tried: the active tab was `useState` only and FIVE deep links into
 * this page were decorative (see `resolveTab`). An array gives the resolver a population
 * to check against, and deriving the type FROM the array means the two cannot drift: add a
 * tab and the url accepts it automatically, remove one and every `activeTab === '<id>'`
 * comparison for it stops compiling.
 *
 * `as const` is load-bearing. A `string[]` annotation would widen the members back to
 * `string` and `TabId` would stop constraining anything.
 */
const TAB_IDS = [
  'frameworks',
  'program',
  'conformance',
  'eu-conformity',
  'fria',
  'gap-guidance',
  'security-hub',
] as const;
type TabId = (typeof TAB_IDS)[number];

/** Opens on the framework grid. See the comment in `ComplianceCenter` for why. */
const TAB_DEFAULT: TabId = 'frameworks';

/**
 * Resolve `?tab=` against the real tab list.
 *
 * MEASURED 2026-11-20, and this page was the worst instance in the module: FIVE distinct
 * `?tab=` values are linked from eight files — `gap-guidance` (from `Iso42001View`,
 * `EuAiActView` and `NaicAiView`), `eu-conformity`, `conformance` and `fria` (from
 * `compliance/ComplianceGapGuidance`), and `frameworks` (from
 * `compliance/AISecurityControlsPanel`) — and every one of them quietly rendered the
 * default tab. All five are valid `TabId` members, so nothing was misspelled; the page
 * simply never looked at the url.
 *
 * A link that names a destination and does not go there is worse than no link: the reader
 * concludes the named surface is EMPTY rather than that they are on the wrong tab. On this
 * page that reading is especially costly, because "the EU conformity assessment isn't
 * there" is a claim about regulatory coverage.
 *
 * An unrecognised token falls back to the default rather than rendering nothing.
 */
function resolveTab(raw: string | null): TabId {
  if (!raw) return TAB_DEFAULT;
  return (TAB_IDS as readonly string[]).includes(raw) ? (raw as TabId) : TAB_DEFAULT;
}

/** The param value for a tab. The default carries `null`, i.e. no param at all, so
 *  `/govern/compliance` and `?tab=frameworks` are one address rather than two. */
function tabParam(id: TabId): string | null {
  return id === TAB_DEFAULT ? null : id;
}

/**
 * Resolve `?framework=` against the CATALOG, which is the only population that can answer.
 *
 * VALIDATING THIS IS NOT DEFENSIVE PROGRAMMING, IT IS THE WHOLE POINT. One of the two
 * `?framework=` links in the tree pointed at `euaiact`, and the catalog's id for the EU AI
 * Act is `eu-ai-act`. So that link carried a framework id THAT DOES NOT EXIST — a second,
 * independent defect stacked on top of the param never being read, and one that would have
 * survived the fix for the first. Validating against `COMPLIANCE_CENTER_FRAMEWORKS` means a
 * wrong id lands on the default rather than on a blank framework panel.
 *
 * This is the same failure already recorded a few lines below for `FRAMEWORK_DEEP_DIVES`:
 * three of its keys did not match a catalog id, and because a miss fell through to a
 * placeholder rather than failing loudly, three fully built views were unreachable.
 */
function resolveFrameworkId(raw: string | null): string {
  if (!raw) return COMPLIANCE_CENTER_FRAMEWORKS[0].id;
  return COMPLIANCE_CENTER_FRAMEWORKS.some((f) => f.id === raw)
    ? raw
    : COMPLIANCE_CENTER_FRAMEWORKS[0].id;
}

/** The param value for a framework. The catalog's first entry is the default and carries
 *  no param, matching `tabParam`. */
function frameworkParam(id: string): string | null {
  return id === COMPLIANCE_CENTER_FRAMEWORKS[0].id ? null : id;
}

type FrameworkViewMode = 'checklist' | 'deep-dive';

// Map framework IDs to their deep-dive view components.
//
// Keys MUST match COMPLIANCE_CENTER_FRAMEWORKS[].id exactly. Three of them did not, and
// because a miss falls through to the "Deep dive view not available" placeholder rather
// than failing loudly, three fully built deep-dive views were unreachable from their only
// entry point: 'sr-26-2' vs the real 'sr26-2', 'owasp-llm-top-10' vs 'owasp-llm-top10',
// and 'osfi-e-23' vs 'osfi-e23'. Verified against the ids in mockData.ts.
// Exported so a test can assert the round-trip: the reverse lookup used by the
// Governance Program Builder's navigation is DERIVED from this map by inversion, which
// is only lossless while the values stay distinct. A duplicate value would silently drop
// a framework from the reverse map and reinstate the no-op click this replaced.
export const FRAMEWORK_DEEP_DIVE_MAP: Record<string, string> = {
  'nist-ai-rmf': 'nist',
  'eu-ai-act': 'eu-ai-act',
  'finos-air': 'finos-air',
  'owasp-llm-top10': 'owasp-llm',
  'sr26-2': 'sr26',
  'cri-fs-ai-rmf': 'cri-ai-rmf',
  'osfi-e23': 'osfi-e23',
  'iso-42001': 'iso-42001',
  'mitre-atlas': 'mitre-atlas',
  'naic-ai': 'naic-ai',
};

/**
 * The frameworks that carry at least one ASSESSED control, with that count.
 *
 * Exported and pure ON PURPOSE. This began as an inline IIFE in the JSX, and this repo
 * has already paid for that shape once: a fleet denominator stayed wrong for weeks because
 * it was an inline ternary that nothing could assert on. A number that reaches a screen
 * needs a seam a test can reach.
 *
 * THE INVARIANT, which is the whole reason this is not a one-liner: the count is the
 * MEASURED bucket only. `status !== 'not-started'` is the measured-or-attested test;
 * seeded verdicts live in `seededControlStatuses.ts` and are deliberately held in a field
 * no aggregate reads, so they cannot reach this count. Were they to, this line would
 * silently become the "86% compliant" headline that was removed from this module - 735 of
 * 826 controls carry a seeded verdict, so including them would turn "6 carry measured
 * controls" into "15" and mean nothing.
 *
 * A framework with zero assessed controls is EXCLUDED rather than listed with a 0, because
 * the list answers "where is there something to look at" and a 0 is not an answer to it.
 */
export function frameworksWithMeasuredEvidence(
  frameworks: ComplianceFramework[]
): { fw: ComplianceFramework; assessed: number }[] {
  return frameworks
    .map(fw => ({
      fw,
      assessed: fw.categories
        .flatMap(c => c.controls)
        .filter(c => c.status !== 'not-started').length,
    }))
    .filter(x => x.assessed > 0);
}

export default function ComplianceCenter() {
  // Opens on the framework grid, not the Program Builder.
  //
  // Measured 2026-10-27, which is why this changed: a user reported HKMA ART "missing
  // from the frameworks section". It was not missing. All 15 tiles render and HKMA ART
  // shows 3/14 - the HIGHEST assessed ratio of any framework here, 14 of its 20 controls.
  // Three things stacked up to hide it: the grid sat behind a tab that was not the
  // default, HKMA is 15th of 15 in catalog order, and its bounding box measured y=982 on
  // a 1000px viewport. So the best-evidenced framework in the product was reachable only
  // by scrolling a tab you had to know to click.
  //
  // Catalog order is deliberately KEPT (the alternative, sorting by assessed count, was
  // considered and declined): the order is a property of the catalog, not of how much
  // evidence happens to exist this week, and a grid that reshuffles as attestations land
  // is worse to demo against than one that is merely long. The discoverability is fixed
  // instead - see the measured-evidence summary line above the grid, which NAMES the
  // frameworks carrying measured controls so a viewer knows what is below the fold.
  // THE URL IS THE ONLY COPY of the tab and the selected framework, so a link can land a
  // reader on either and a reload keeps them there. Both were `useState` until 2026-11-20,
  // which made ten deep links into this page decorative.
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = resolveTab(searchParams.get('tab'));
  const selectedFramework = resolveFrameworkId(searchParams.get('framework'));

  /** Write one param, preserving the others. `replace` so a tab strip does not fill the
   *  back button with one history entry per click. */
  const writeParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (value === null) next.delete(key);
    else next.set(key, value);
    setSearchParams(next, { replace: true });
  };
  const setActiveTab = (id: TabId) => writeParam('tab', tabParam(id));
  const setSelectedFramework = (id: string) => writeParam('framework', frameworkParam(id));
  const [frameworkViewMode, setFrameworkViewMode] = useState<FrameworkViewMode>('checklist');
  const [controlStates, setControlStates] = usePersistedState<Record<string, { checked: boolean; notes: string }>>('compliance_control_states', {});
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const [filterStatus, setFilterStatus] = useState<ControlStatus | 'all'>('all');
  const [filterControlType, setFilterControlType] = useState<ControlType | 'all'>('all');
  /**
   * Filter on PROVENANCE, independently of status.
   *
   * A third filter dimension rather than a fifth status tile, because provenance and status
   * are orthogonal questions and folding them into one control is how a seeded row ends up
   * filed under a status. The status filter now selects over backend verdicts only (every
   * catalog literal is `'not-started'`), so without this there would be no way to ask the
   * page "show me the 759 illustrative rows" at all.
   */
  const [filterBucket, setFilterBucket] = useState<ControlBucket | 'all'>('all');
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'info' | 'error' } | null>(null);
  const [isAutoDetecting, setIsAutoDetecting] = useState(false);
  const [showAuditHistory, setShowAuditHistory] = useState(false);
  const [showTimelineView, setShowTimelineView] = useState(false);

  // Live audit history from the Govern audit log (control-plane backend).
  //
  // FETCHED ON DEMAND, not on mount, and the reason is measured. This read is the slowest
  // on the page - the `audit-posture` source behind it took 27.4s - and it used to fire
  // unconditionally with `[]` deps for a panel that starts CLOSED. The Vite dev proxy is
  // HTTP/1.1, so it holds 6 connections per host, and this one request sat in front of the
  // per-framework attestation fan-out. Visible consequence: for the first 5-9 seconds the
  // page badge read `0 measured, 759 illustrative, 67 not assessed` before flipping to
  // `50 / 735 / 41`. Every number was correct at every instant; the page simply published
  // its unmeasured state first and looked wrong doing it.
  //
  // `auditEvents` / `auditState` are read ONLY inside the `showAuditHistory` panel below
  // (verified: no other consumer), so deferring changes nothing that is on screen while
  // the panel is shut.
  //
  // THREE STATES, not a boolean, because `auditLive === false` previously meant two
  // different things - "the log is empty or unreachable" and "nobody has asked yet" - and
  // the panel rendered illustrative rows for both. On first open that now says it is
  // reading, instead of presenting demo rows as the answer to a question still in flight.
  const [auditEvents, setAuditEvents] = useState<GovernAuditEvent[]>([]);
  const [auditState, setAuditState] = useState<'idle' | 'loading' | 'loaded' | 'failed'>('idle');
  const auditLive = auditState === 'loaded' && auditEvents.length > 0;
  useEffect(() => {
    if (!showAuditHistory || auditState !== 'idle') return;
    let cancelled = false;
    setAuditState('loading');
    governAuditApi.list()
      .then(events => {
        if (cancelled) return;
        setAuditEvents(events);
        setAuditState('loaded');
      })
      .catch(() => {
        if (cancelled) return;
        setAuditEvents([]);
        setAuditState('failed');
      });
    return () => { cancelled = true; };
  }, [showAuditHistory, auditState]);

  // Live compliance attestations from API
  const {
    frameworks: liveFrameworks,
    updateStatus,
    runAutoDetection,
    refresh: refreshAttestations,
    storedAttestationCount,
    unresolvedAttestationCount,
    // Already exposed by the hook and simply not consumed here. Without it the page had no
    // way to tell "measured nothing" from "has not read yet", so it printed the former.
    loading: attestationsLoading,
  } = useComplianceAttestations();

  const showToast = useCallback((message: string, type: 'success' | 'info' | 'error' = 'info') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  }, []);

  // ALWAYS the merged catalog from useComplianceAttestations, never the raw mockData export.
  //
  // This was `apiLive ? liveFrameworks : COMPLIANCE_CENTER_FRAMEWORKS`, and `apiLive` was
  // the hook's only remaining consumer. The ternary was a no-op on the data and a hazard on
  // the provenance. The hook's `frameworks` memo maps every framework unconditionally — when
  // the attestation store is empty or unreachable it returns the same 826 controls with an
  // explicit `basis: 'seeded'` — so the two arms differed only in carrying the provenance
  // stamps or not.
  //
  // Which matters now that `seededStatus` is stamped in the same pass: on the fallback arm
  // the 759 recovered illustrative verdicts would all have been undefined, every row would
  // have bucketed as `unassessed`, and the three-bucket counters would have read
  // `0 / 0 / 826`. A BACKEND OUTAGE WOULD HAVE SILENTLY EMPTIED THE SEEDED BUCKET — the
  // page would have looked like a consistent, fully-accounted "nothing is assessed", with
  // nothing on screen indicating the catalog had anything to show.
  const allFrameworks = liveFrameworks;
  const framework = allFrameworks.find(f => f.id === selectedFramework)!;

  // Extract all controls from the current framework for live evaluation
  const frameworkControls = useMemo(() =>
    framework.categories.flatMap(cat => cat.controls),
  [framework]);

  // Live control evaluation hook — evaluates controls with autoDetectSource against AWS
  const {
    evaluations: liveEvaluations,
    live: controlEvalsLive,
    sources: evalSources,
    refresh: refreshControlEvals,
    mergeControl,
  } = useControlEvaluation({
    controls: frameworkControls,
    skip: activeTab !== 'frameworks' || frameworkViewMode !== 'checklist', // Only fetch when viewing checklists
  });

  // THE single framework object every consumer must read.
  //
  // `mergeControl` overlays live AWS control evaluations onto the seeded framework.
  // It used to be applied to `filteredCategories` alone, so the row pills showed the
  // live status while `stats`, `typeStats`, `pct`, the critical-gaps banner and BOTH
  // exports read the raw seeded framework. Reproduced end to end: the checklist showed
  // AI-5 as "✓ Compliant" (live, evaluated pass) while the CSV download recorded it as
  // "Gap / Tool permission matrix incomplete", and the summary strip simultaneously
  // claimed 72% with AI-5 listed under "Gaps Requiring Attention". An audit artifact
  // that contradicts the screen it was exported from is worse than no artifact.
  //
  // NOTE: `frameworkControls` above deliberately stays on the RAW framework - it is the
  // input to the evaluation hook, so feeding it the merged result would be circular.
  const mergedFramework = useMemo(() => ({
    ...framework,
    categories: framework.categories.map(cat => ({
      ...cat,
      controls: cat.controls.map(c => mergeControl(c)),
    })),
  }), [framework, mergeControl]);

  // Page-wide provenance.
  //
  // Every framework here already carries attestation-derived basis, because the
  // attestation map in useComplianceAttestations is fetched for all 15 frameworks. Only
  // the SELECTED framework can carry measured basis, because useControlEvaluation is only
  // ever asked about the framework on screen (and only on the checklist view). Swapping
  // `mergedFramework` in for its raw twin is what keeps the page-level counter and the
  // checklist rows describing the same rows — otherwise the strip would under-report
  // exactly the controls the user is looking at.
  //
  // The measured overlay is NOT applied across all frameworks even though the evaluation
  // map would allow it: control ids are only unique within a framework (`Art.12`,
  // `DEV-6`, `LLM01-1` are framework-local), so a global id lookup would cross-apply one
  // framework's verdict onto another framework's row. A measurement attributed to the
  // wrong control is worse than a missing one.
  const frameworksWithProvenance = useMemo(
    () => allFrameworks.map(fw => (fw.id === mergedFramework.id ? mergedFramework : fw)),
    [allFrameworks, mergedFramework]
  );

  /** Measured coverage: controls the backend answered for. The real posture number. */
  const basisTally = useMemo(() => tallyBasis(frameworksWithProvenance), [frameworksWithProvenance]);
  /**
   * Checklist completeness over `status`. MEASURED-ONLY since the 2026-10-26 flip — every
   * catalog literal is `'not-started'`, so a row only reaches a verdict through a merge
   * point. See the corrected doc on `tallyChecklist`.
   */
  const checklistTally = useMemo(() => tallyChecklist(frameworksWithProvenance), [frameworksWithProvenance]);
  /**
   * THE THREE BUCKETS, for the whole page: `measured + seeded + unassessed === total`.
   *
   * The one place the partition is computed, so no surface below can publish two of the
   * three and let the reader infer the missing one. Pre-merge this is 0 / 759 / 67.
   */
  const bucketTally = useMemo(() => tallyBuckets(frameworksWithProvenance), [frameworksWithProvenance]);
  /** Completeness of the recovered illustrative catalog. Mock-badged everywhere, never posture. */
  const seededTally = useMemo(() => tallySeededChecklist(frameworksWithProvenance), [frameworksWithProvenance]);

  // This badge sits beside the <h1> in GovernPageLayout, above the tab strip, so it
  // vouches for everything below it — including twelve embedded framework views that
  // drop their own badge in `embedded` mode. It must therefore describe `allFrameworks`,
  // which is the page's dominant content.
  //
  // It used to render a green "Live attestations from the control-plane backend" pill
  // whenever `apiLive` — i.e. whenever the backend held ANY attestation at all. On the
  // live backend that is 24 stored attestations, 14 of which resolve onto a control, so
  // the pill was claiming live provenance for a page whose other ~812 rows are seeded
  // literals. Under this module's own rule ("remove the Live badge from any element whose
  // scope includes seeded rows") a page-level badge can never be Live, because the page
  // scope will always include the seeded remainder.
  //
  // So it is now a measured-vs-total counter plus a Demo badge: the counter states the
  // true coverage, the badge is honest about what dominates the page, and neither one
  // asserts anything about a row the reader has not hovered. The per-row BasisChip is
  // where a row-level claim belongs.
  //
  // ALL THREE BUCKETS, not two. The counter used to read "N of 826 controls measured" with
  // "the remaining ${basisTally.seeded} are seeded literals" in its tooltip, and
  // `BasisTally.seeded` means "basis is not measured or attested" — which is every
  // unmeasured row, whether or not the catalog ever authored a verdict for it. That framing
  // was accurate while all 826 carried a literal. It is not any more: 759 rows carry a
  // recovered illustrative verdict and 67 carry nothing at all, and a reader told "767 are
  // seeded literals" would reasonably conclude the whole remainder had something to show.
  const compliancePageBadge = (
    <>
      <span
        className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 cursor-help font-medium"
        title={
          `${bucketTally.total} controls in this page's framework catalog, in three buckets that ` +
          `account for all of them:\n\n` +
          `MEASURED ${bucketTally.measured} — the control-plane backend supplied the status ` +
          `(${basisTally.measured} from a live AWS evaluator this session, ${basisTally.attested} from a ` +
          `stored attestation). Only these feed a percentage or a Live badge anywhere on this page.\n\n` +
          `ILLUSTRATIVE ${bucketTally.seeded} — the framework catalog authored a status literal and ` +
          `nothing measured it. Each such row shows it as a dashed "Illustrative: …" pill inside a ` +
          `dashed card.\n\n` +
          `NOT ASSESSED ${bucketTally.unassessed} — no verdict of any kind.\n\n` +
          `Every control row carries a chip naming its own basis.`
        }
      >
        <Icon name="chart-bar" className="w-3 h-3" />
        {/* While the attestation fan-out is in flight the measured bucket is not zero, it is
          * UNKNOWN - so it must not be printed as `0 measured`.
          *
          * Measured 2026-10-27: the page issues 45 `/govern/*` requests on load, and the Vite
          * dev proxy is HTTP/1.1 (6 connections per host), so the per-framework attestations
          * resolve over ~12s. For that whole window this badge read
          * `0 measured · 759 illustrative · 67 not assessed` and then flipped to
          * `50 / 735 / 41`. Both were arithmetically correct; the first was an answer to a
          * question nobody had finished asking, and it is exactly the defect this module
          * exists to remove - an unread value rendered as a measured zero.
          *
          * I first tried to fix this by making the slowest read (audit history, 27.4s) lazy.
          * That was worth doing on its own merits and it did NOT fix the settle: 11.9s
          * before, 11.9s after. The cost is the fan-out, not any single request. So the
          * honest fix is not to make the page faster, it is to stop it publishing a figure
          * it does not have yet. */}
        {attestationsLoading
          ? <>reading attestations · {bucketTally.total} controls catalogued</>
          : <>{bucketTally.measured} measured · {bucketTally.seeded} illustrative · {bucketTally.unassessed} not assessed</>}
      </span>
      <MockDataBadge
        integration={
          `${bucketTally.seeded} of ${bucketTally.total} control rows display an illustrative status ` +
          `literal from the frontend framework catalog, recovered from commit ` +
          `${SEEDED_CATALOG_PROVENANCE.sourceCommit}. ${SEEDED_CATALOG_PROVENANCE.disclosure}`
        }
      />
    </>
  );

  // Handler to update control status via API
  const handleStatusChange = useCallback(async (controlId: string, newStatus: ControlStatus) => {
    try {
      await updateStatus(selectedFramework, controlId, newStatus as ApiControlStatus);
      showToast(`Control ${controlId} updated to ${newStatus}`, 'success');
    } catch {
      showToast('Failed to update status', 'error');
    }
  }, [selectedFramework, updateStatus, showToast]);

  // Handler to run auto-detection
  const handleAutoDetection = useCallback(async () => {
    setIsAutoDetecting(true);
    try {
      const results = await runAutoDetection();
      showToast(`Auto-detection complete: ${results.length} controls updated`, 'success');
    } catch {
      showToast('Auto-detection failed', 'error');
    } finally {
      setIsAutoDetecting(false);
    }
  }, [runAutoDetection, showToast]);

  const stats = useMemo(() => {
    const allControls = mergedFramework.categories.flatMap(c => c.controls);
    return {
      total: allControls.length,
      pass: allControls.filter(c => c.status === 'pass').length,
      inProgress: allControls.filter(c => c.status === 'in-progress').length,
      fail: allControls.filter(c => c.status === 'fail').length,
      notStarted: allControls.filter(c => c.status === 'not-started').length,
    };
  }, [mergedFramework]);

  // Stats by control type.
  //
  // `pct` IS NULLABLE HERE NOW, and this was a live instance of the defect the six framework
  // views were each corrected for. It read
  // `applicable.length > 0 ? Math.round(...) : 0`, and the three tiles that render it print
  // `{pct}%` beside a filled progress bar in blue / violet / amber. Since the 2026-10-26
  // flip `applicable` is zero for every control type on every framework with no stored
  // attestation — most of them — so the panel was publishing a confident coloured "0%" for
  // technical, policy and hybrid controls that nothing had looked at. Indistinguishable, in
  // the only place a reader looks, from "every one of these controls was assessed and every
  // one failed".
  //
  // `null`, never 0, and the renderer branches on `=== null` first: `null < 1` and
  // `null >= 0` are both TRUE in JavaScript, so a threshold test cannot tell them apart.
  const typeStats = useMemo(() => {
    const allControls = mergedFramework.categories.flatMap(c => c.controls);
    const byType = (type: ControlType) => {
      const controls = allControls.filter(c => c.controlType === type);
      const applicable = controls.filter(c => c.status !== 'not-started');
      const passing = controls.filter(c => c.status === 'pass');
      return {
        total: controls.length,
        applicable: applicable.length,
        passing: passing.length,
        failing: controls.filter(c => c.status === 'fail').length,
        // Shared helper, not local arithmetic — one definition of completeness, and it is
        // the same one the posture tiles and the framework headline use.
        pct: checklistCompletenessPct(passing.length, controls.length, controls.length - applicable.length),
        /** Rows of this type showing an illustrative literal. Reported, never scored. */
        illustrative: controls.filter(c => bucketOf(c) === 'seeded').length,
      };
    };
    return {
      technical: byType('technical'),
      'non-technical': byType('non-technical'),
      hybrid: byType('hybrid'),
      unclassified: {
        total: allControls.filter(c => !c.controlType).length,
        applicable: allControls.filter(c => !c.controlType && c.status !== 'not-started').length,
        passing: allControls.filter(c => !c.controlType && c.status === 'pass').length,
        failing: allControls.filter(c => !c.controlType && c.status === 'fail').length,
        // `null`, not `0`. The old literal `0` here was never rendered, but it is the same
        // wrong answer and would be the moment somebody renders this bucket.
        pct: null,
        illustrative: allControls.filter(c => !c.controlType && bucketOf(c) === 'seeded').length,
      },
    };
    // Depends on `mergedFramework`, which is what the body reads. The dep list said
    // `[framework]` — the RAW framework — so this memo never recomputed when evaluator
    // verdicts arrived, and the control-type stats panel kept reporting seeded statuses
    // while the rows beside it showed measured ones. Same class of bug as the one the
    // `mergedFramework` comment above describes fixing for `stats` and the exports.
  }, [mergedFramework]);

  // Upcoming due dates across all frameworks
  // DUE DATES CARRY THEIR PROVENANCE, because "12d overdue" asks someone to act.
  //
  // This read `ctrl.dueDate` raw. Every due date in the catalog is hand-authored, and both
  // merge points used to fall back to that literal with `||`, so an attested row showed a
  // catalog due date and this panel reddened on it. `controlDisplayFields` resolves the
  // measured value first and only then the catalog literal, and the `illustrative` flag
  // travels with the row so the chip below can say which it is. The dates are not dropped:
  // the shape of the obligation is worth reviewing, but not under an unqualified
  // "3d overdue".
  const upcomingDueDates = useMemo(() => {
    const now = new Date();
    const items: Array<{
      control: typeof framework.categories[0]['controls'][0];
      framework: string;
      daysUntil: number;
      dueDate: string;
      illustrative: boolean;
      ownerField: ReturnType<typeof controlDisplayFields>['owner'];
    }> = [];
    allFrameworks.forEach(fw => {
      fw.categories.flatMap(c => c.controls).forEach(ctrl => {
        const df = controlDisplayFields(ctrl);
        if (df.dueDate.value && ctrl.status !== 'pass') {
          const due = new Date(df.dueDate.value);
          const daysUntil = Math.ceil((due.getTime() - now.getTime()) / 86400000);
          if (Number.isFinite(daysUntil) && daysUntil >= -30 && daysUntil <= 90) {
            items.push({
              control: ctrl,
              framework: fw.shortName,
              daysUntil,
              dueDate: df.dueDate.value,
              illustrative: df.dueDate.provenance === 'illustrative',
              ownerField: df.owner,
            });
          }
        }
      });
    });
    return items.sort((a, b) => a.daysUntil - b.daysUntil);
  }, [allFrameworks]);

  /** True when NO item in the panel has a measured due date. Drives the card badge. */
  const upcomingDueDatesAllIllustrative = useMemo(
    () => upcomingDueDates.length > 0 && upcomingDueDates.every(i => i.illustrative),
    [upcomingDueDates],
  );

  // Cross-framework impact - which other frameworks does a control satisfy.
  //
  // Indexed by resolved checklist control id (see splitControlRefs), not by the raw reference
  // string. The read below is `crossFrameworkImpact[control.id]`, so a reference written in a
  // framework's published spelling used to key an entry no checklist row could ever look up —
  // the chip simply never rendered and nothing reported the miss. Resolving first restores the
  // chip for those rows without inventing a mapping: the framework list still comes only from
  // what UNIFIED_CONTROL_MAPPINGS already asserts. References that resolve to nothing are
  // skipped, since there is no row they could belong to.
  const crossFrameworkImpact = useMemo(() => {
    const impact: Record<string, string[]> = {};
    UNIFIED_CONTROL_MAPPINGS.forEach(mapping => {
      mapping.satisfies.forEach(s => {
        splitControlRefs(s.framework, s.controls).resolved.forEach(ctrlId => {
          if (!impact[ctrlId]) impact[ctrlId] = [];
          if (!impact[ctrlId].includes(s.framework)) {
            impact[ctrlId].push(s.framework);
          }
        });
      });
    });
    return impact;
  }, []);

  // Checklist completeness for the SELECTED framework. Seeded-dominant, so every surface
  // rendering it says so. NULLABLE: see checklistCompletenessPct. On a framework where
  // every control is `not-started` the old `|| 0` published a 0% headline, which on a
  // 3xl-font tile is indistinguishable from "assessed and failing".
  const pct = checklistCompletenessPct(stats.pass, stats.total, stats.notStarted);

  /** Provenance for the selected framework only, to sit beside `pct`. */
  const frameworkBasis = useMemo(() => tallyBasis([mergedFramework]), [mergedFramework]);
  /** The three buckets for the selected framework. Drives the bucket filter strip. */
  const frameworkBuckets = useMemo(() => tallyBuckets([mergedFramework]), [mergedFramework]);
  /**
   * Illustrative completeness for the selected framework.
   *
   * THIS is where the authored-checklist fraction belongs: next to the framework whose
   * catalog it describes, in small text, under a MockDataBadge, labelled "illustrative" —
   * and NOT in the 3xl headline slot above it, which `pct` owns and which only a measured
   * figure may fill. Same number the page-level tile used to publish as 86%; same data;
   * different authority, because the slot is what a reader reads it as.
   */
  const frameworkSeeded = useMemo(() => tallySeededChecklist([mergedFramework]), [mergedFramework]);

  const toggleCategory = (catName: string) => {
    setExpandedCategories(prev => {
      const next = new Set(prev);
      if (next.has(catName)) next.delete(catName);
      else next.add(catName);
      return next;
    });
  };

  const toggleControl = (controlId: string) => {
    setControlStates(prev => ({
      ...prev,
      [controlId]: { ...prev[controlId], checked: !prev[controlId]?.checked },
    }));
  };

  const updateNotes = (controlId: string, notes: string) => {
    setControlStates(prev => ({
      ...prev,
      [controlId]: { ...prev[controlId], notes },
    }));
  };

  const filteredCategories = useMemo(() => {
    // `mergedFramework` has already applied mergeControl to every control, so this only
    // filters. Re-merging here would be a redundant second pass over the same data.
    return mergedFramework.categories.map(cat => ({
      ...cat,
      controls: cat.controls.filter(c => {
        const statusMatch = filterStatus === 'all' || c.status === filterStatus;
        const typeMatch = filterControlType === 'all' || c.controlType === filterControlType;
        // `bucketOf`, not a hand-rolled test on `seededStatus`: the renderer, the tallies
        // and this filter must all agree about which rows are seeded, and they do that by
        // sharing one function rather than three equivalent-looking conditions.
        const bucketMatch = filterBucket === 'all' || bucketOf(c) === filterBucket;
        return statusMatch && typeMatch && bucketMatch;
      }),
    })).filter(cat => cat.controls.length > 0);
  }, [mergedFramework, filterStatus, filterControlType, filterBucket]);

  return (
    <GovernPageLayout
      title="Compliance Center"
      description="Prove compliance continuously — live posture across AI frameworks, evidence and attestations, and preventive-control tracking."
      badge={<><CoreBadge module="compliance" />{compliancePageBadge}</>}
      actions={
        <Link
          to="/govern/risk"
          className="text-xs text-blue-600 hover:text-blue-700 font-medium"
        >
          View Risk Controls →
        </Link>
      }
    >
        {/* How to Use & Make Live in AWS Guide */}
        <UnifiedGuide {...COMPLIANCE_GUIDE} />

        {/* Compliance Posture Strip */}
        <CompliancePostureStrip
          frameworks={allFrameworks}
          basis={basisTally}
          buckets={bucketTally}
          checklist={checklistTally}
          seeded={seededTally}
          storedAttestationCount={storedAttestationCount}
          unresolvedAttestationCount={unresolvedAttestationCount}
        />

        {/* Maturity Readiness Card - shows Plan maturity data in compliance context */}
        <MaturityReadinessCard />

        {/* Tab Switcher - Clean 3-tab design (Program Builder first) */}
        <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl mb-6 w-fit" role="tablist" aria-label="Compliance Center sections">
          <button
            id="tab-program"
            role="tab"
            aria-selected={activeTab === 'program'}
            aria-controls="tabpanel-program"
            onClick={() => setActiveTab('program')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
              activeTab === 'program'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
          >
            <Icon name="wrench-screwdriver" className="w-4 h-4" strokeWidth={2} />
            Program Builder
          </button>
          <button
            id="tab-frameworks"
            role="tab"
            aria-selected={activeTab === 'frameworks'}
            aria-controls="tabpanel-frameworks"
            onClick={() => setActiveTab('frameworks')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
              activeTab === 'frameworks'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
          >
            <Icon name="document-check" className="w-4 h-4" strokeWidth={2} />
            Framework Checklists
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-200 text-slate-600">{allFrameworks.length}</span>
          </button>
          <button
            id="tab-eu-conformity"
            role="tab"
            aria-selected={activeTab === 'eu-conformity'}
            aria-controls="tabpanel-eu-conformity"
            onClick={() => setActiveTab('eu-conformity')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
              activeTab === 'eu-conformity'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
            title="EU AI Act Article 43 Conformity Assessment Workflow"
          >
            <Icon name="clipboard-document-check" className="w-4 h-4" strokeWidth={2} />
            Conformity
            <span className="text-[9px] px-1 py-0.5 rounded bg-amber-100 text-amber-700">Art.43</span>
          </button>
          <button
            id="tab-conformance"
            role="tab"
            aria-selected={activeTab === 'conformance'}
            aria-controls="tabpanel-conformance"
            onClick={() => setActiveTab('conformance')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
              activeTab === 'conformance'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
            title="ISO 42001 AI Management System conformance record"
          >
            <Icon name="clipboard-document-list" className="w-4 h-4" strokeWidth={2} />
            ISO 42001 AIMS
          </button>
          <button
            id="tab-fria"
            role="tab"
            aria-selected={activeTab === 'fria'}
            aria-controls="tabpanel-fria"
            onClick={() => setActiveTab('fria')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
              activeTab === 'fria'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
            title="Fundamental Rights Impact Assessment - EU AI Act Article 27"
          >
            <Icon name="document-text" className="w-4 h-4" strokeWidth={2} />
            FRIA
            <span className="text-[9px] px-1 py-0.5 rounded bg-violet-100 text-violet-700">Art.27</span>
          </button>
          <button
            id="tab-gap-guidance"
            role="tab"
            aria-selected={activeTab === 'gap-guidance'}
            aria-controls="tabpanel-gap-guidance"
            onClick={() => setActiveTab('gap-guidance')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
              activeTab === 'gap-guidance'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
            title="Organizational actions required beyond platform automation"
          >
            <Icon name="clipboard-document-list" className="w-4 h-4" strokeWidth={2} />
            Gap Guidance
          </button>
          <button
            id="tab-security-hub"
            role="tab"
            aria-selected={activeTab === 'security-hub'}
            aria-controls="tabpanel-security-hub"
            onClick={() => setActiveTab('security-hub')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${
              activeTab === 'security-hub'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
            }`}
            title="AWS Security Hub AI-related compliance findings"
          >
            <Icon name="shield-check" className="w-4 h-4" strokeWidth={2} />
            Security Hub
            <span className="text-[9px] px-1 py-0.5 rounded bg-cyan-100 text-cyan-700">AI</span>
          </button>
        </div>

        {activeTab === 'security-hub' ? (
          <div id="tabpanel-security-hub" role="tabpanel" aria-labelledby="tab-security-hub" className="space-y-6">
            {/* AI Security Controls - Best Practices & Framework Mapping */}
            <AISecurityControlsPanel />

            {/* Preventive Controls - real AWS Organizations Service Control Policies */}
            <PreventiveControlsCard />

            {/* AWS Config Rules - real per-rule compliance from AWS Config */}
            <AwsConfigRulesCard />

            {/* Security Hub Findings Panel */}
            <div className="pt-2">
              <div className="flex items-center gap-2 mb-4">
                <div className="w-1 h-6 bg-cyan-500 rounded-full" />
                <h3 className="text-base font-semibold text-slate-900">Security Hub Findings</h3>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-cyan-100 text-cyan-700 font-medium">
                  All Findings
                </span>
              </div>
              <SecurityHubFindingsPanel aiOnly={false} />
            </div>
          </div>
        ) : activeTab === 'gap-guidance' ? (
          <div id="tabpanel-gap-guidance" role="tabpanel" aria-labelledby="tab-gap-guidance">
            <ComplianceGapGuidance />
          </div>
        ) : activeTab === 'fria' ? (
          <div id="tabpanel-fria" role="tabpanel" aria-labelledby="tab-fria">
            <FriaWizard embedded />
          </div>
        ) : activeTab === 'eu-conformity' ? (
          <div id="tabpanel-eu-conformity" role="tabpanel" aria-labelledby="tab-eu-conformity">
            <ConformityAssessmentWorkflow embedded />
          </div>
        ) : activeTab === 'conformance' ? (
          <div id="tabpanel-conformance" role="tabpanel" aria-labelledby="tab-conformance">
            <ConformanceView embedded />
          </div>
        ) : activeTab === 'program' ? (
          <div id="tabpanel-program" role="tabpanel" aria-labelledby="tab-program">
            <GovernanceProgramBuilder onNavigateToFramework={(fwTabId) => {
              // DERIVED by inverting FRAMEWORK_DEEP_DIVE_MAP, not hand-written.
              //
              // THE BUG THIS FIXES (live, and silent): this was a second hand-maintained
              // map meant to be that one's exact inverse, and it had drifted on THREE of
              // its ten entries — the same three the comment on FRAMEWORK_DEEP_DIVE_MAP
              // already documented and fixed there:
              //   'sr26'      -> 'sr-26-2'          but the real catalog id is 'sr26-2'
              //   'owasp-llm' -> 'owasp-llm-top-10' but the real id is 'owasp-llm-top10'
              //   'osfi-e23'  -> 'osfi-e-23'        but the real id is 'osfi-e23'
              // `allFrameworks.find(f => f.id === fwId)` then returned undefined and the
              // `if (fw)` guard below swallowed it, so clicking through to any of those
              // three frameworks from the Governance Program Builder did NOTHING. A
              // no-op is the worst failure mode available here: nothing is rendered, so
              // nothing looks wrong.
              //
              // Inverting the one map that is already verified against mockData.ts means
              // the two can no longer disagree, which is the actual defect — a second
              // copy of a mapping is a second thing to get wrong.
              const fwIdMap: Record<string, string> = Object.fromEntries(
                Object.entries(FRAMEWORK_DEEP_DIVE_MAP).map(([catalogId, tabId]) => [tabId, catalogId]),
              );
              const fwId = fwIdMap[fwTabId as string];
              if (fwId) {
                const fw = allFrameworks.find(f => f.id === fwId);
                if (fw) {
                  setSelectedFramework(fw.id);
                  setFrameworkViewMode('deep-dive');
                  setActiveTab('frameworks');
                }
              }
            }} />
          </div>
        ) : (
          <div id="tabpanel-frameworks" role="tabpanel" aria-labelledby="tab-frameworks" className="space-y-4">
            {/* Framework Selector - FIRST for easy access */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Icon name="document-check" className="w-4 h-4 text-blue-600" strokeWidth={2} />
                  <span className="text-sm font-semibold text-slate-800">Select Framework</span>
                  <span className="text-[10px] text-slate-500">({allFrameworks.length} available)</span>
                </div>
                <div className="flex items-center gap-2">
                  {/* This card carried a pulsing green LIVE pill gated on `apiLive` — true
                      as soon as the backend held any attestation at all — which vouched for
                      fifteen seeded progress bars. Same defect as the old posture-strip
                      header pill.

                      It stays a MockDataBadge, but the wording is corrected: the x/y figures
                      and the bars are MEASURED now (every catalog literal is 'not-started',
                      so a bar can only be filled by a merge point), and the seeded content
                      on this card is the "N illustrative" count under each tile. Badging the
                      mixed card as Mock understates the measured part, which is the safe
                      direction; claiming Live over the illustrative counts would not be. */}
                  <MockDataBadge integration={`Seeded framework catalog — the "illustrative" count on each tile. The x/y figures and bars count backend verdicts only. ${SEEDED_CATALOG_PROVENANCE.disclosure}`} />
                  <button
                    onClick={() => { refreshAttestations(); refreshControlEvals(); }}
                    className="text-[10px] px-2 py-1 rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200 transition-colors"
                  >
                    Refresh
                  </button>
                  <button
                    onClick={handleAutoDetection}
                    disabled={isAutoDetecting}
                    className="text-[10px] px-2 py-1 rounded-lg bg-violet-100 text-violet-700 hover:bg-violet-200 transition-colors disabled:opacity-50"
                  >
                    {isAutoDetecting ? 'Detecting...' : <span className="inline-flex items-center gap-1"><Icon name="bolt" className="w-3 h-3" />Auto-Detect</span>}
                  </button>
                </div>
              </div>

              {/* Measured-evidence summary.
                *
                * Exists because a framework with real evidence was invisible. The grid is
                * 15 tiles in catalog order over three rows, so the last row falls below the
                * fold on a 1000px viewport - and the framework with the HIGHEST assessed
                * ratio (HKMA ART, 14 of 20) is 15th. Rather than reorder the catalog, this
                * line NAMES the frameworks that carry measured controls, so a viewer knows
                * what is down there and can click straight to it.
                *
                * It counts the MEASURED bucket only - never the seeded one - so it cannot
                * become the "86% compliant" headline this module spent a day removing. A
                * framework with zero measured controls is simply absent from the list, and
                * when none has any the line says so rather than rendering an empty rail.
                */}
              {(() => {
                const withEvidence = frameworksWithMeasuredEvidence(allFrameworks);
                return (
                  <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="text-slate-500">
                      {allFrameworks.length} frameworks ·{' '}
                      {withEvidence.length === 0
                        ? 'none carry a measured control yet'
                        : `${withEvidence.length} carry measured controls:`}
                    </span>
                    {withEvidence.map(({ fw, assessed }) => (
                      <button
                        key={fw.id}
                        id={`framework-jump-${fw.id}`}
                        onClick={() => {
                          setSelectedFramework(fw.id);
                          document
                            .getElementById(`framework-tab-${fw.id}`)
                            ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                        }}
                        className="px-1.5 py-0.5 rounded-md border border-emerald-200/70 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition-colors"
                        title={`${assessed} assessed control${assessed === 1 ? '' : 's'} - jump to ${fw.name}`}
                      >
                        {fw.shortName} <span className="text-emerald-600/80">{assessed}</span>
                      </button>
                    ))}
                  </div>
                );
              })()}

              {/* Framework Grid */}
              <div
                className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2"
                role="tablist"
                aria-label="Compliance frameworks"
              >
                {allFrameworks.map(fw => {
                  const fwControls = fw.categories.flatMap(c => c.controls);
                  const fwPass = fwControls.filter(c => c.status === 'pass').length;
                  // ASSESSED, not applicable. `not-started` is an exclusion from the
                  // denominator because nobody looked, not because the obligation does not
                  // bind — see STATUS_CONFIG.
                  const fwAssessed = fwControls.filter(c => c.status !== 'not-started').length;
                  // null when this framework has no assessed control at all, so the tile
                  // renders a dash and a slate (empty) bar instead of a 0% bar that reads
                  // as a measured total failure.
                  const fwPct = checklistCompletenessPct(fwPass, fwControls.length, fwControls.length - fwAssessed);
                  // The three buckets for this tile. The ILLUSTRATIVE count is what makes
                  // fifteen identical "— / N" tiles distinguishable again: before this, every
                  // framework rendered the same dash and the same empty bar, so the selector
                  // conveyed nothing about where there was anything to look at. It is a
                  // COUNT, deliberately, and it never fills the bar — the bar is reserved
                  // for a measured figure, and an illustrative bar in the framework's own
                  // colour is precisely the thing that read as posture before.
                  const fwBuckets = tallyBuckets([fw]);
                  const isSelected = selectedFramework === fw.id;
                  return (
                    <button
                      key={fw.id}
                      id={`framework-tab-${fw.id}`}
                      role="tab"
                      aria-selected={isSelected}
                      aria-controls={`framework-panel-${fw.id}`}
                      onClick={() => setSelectedFramework(fw.id)}
                      className={`px-3 py-2.5 rounded-xl border-2 transition-all text-left ${
                        isSelected
                          ? 'border-current shadow-md bg-white ring-2 ring-offset-1'
                          : 'border-slate-200 hover:border-slate-300 bg-white/60'
                      }`}
                      style={{
                        borderColor: isSelected ? fw.color : undefined,
                        ['--tw-ring-color' as string]: isSelected ? `${fw.color}40` : undefined,
                      }}
                    >
                      <div className="flex items-center gap-1.5">
                        <div className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: fw.color }} />
                        <span className="text-xs font-semibold text-slate-900 truncate">{fw.shortName}</span>
                      </div>
                      <div
                        className="text-[10px] text-slate-500 mt-0.5"
                        title={
                          (fwPct === null
                            ? `None of this framework's ${fwControls.length} controls carries a BACKEND verdict, so ` +
                              `there is no completeness figure to show. Not the same as 0% — that would say every ` +
                              `assessed control failed.`
                            : `${fwPass} of ${fwAssessed} controls with a backend verdict are compliant ` +
                              `(${fwControls.length - fwAssessed} of ${fwControls.length} have none).`) +
                          `\n\nProvenance: ${fwBuckets.measured} measured, ${fwBuckets.seeded} illustrative, ` +
                          `${fwBuckets.unassessed} not assessed.` +
                          (fwBuckets.seeded > 0
                            ? ` The illustrative rows are authored catalog literals, excluded from the figure ` +
                              `above and from the bar below.`
                            : '')
                        }
                      >
                        {fwPct === null ? `${NOT_MEASURED} / ${fwControls.length}` : `${fwPass}/${fwAssessed}`}
                      </div>
                      {/* Illustrative count, in the same dashed-slate language as the rows.
                          Never a bar, never the framework's colour. */}
                      {fwBuckets.seeded > 0 && (
                        <div className="text-[9px] text-slate-400 mt-0.5 inline-flex items-center gap-1">
                          <Icon name="beaker" className="w-2.5 h-2.5" />
                          {fwBuckets.seeded} illustrative
                        </div>
                      )}
                      <div className="w-full h-1 bg-slate-100 rounded-full mt-1 overflow-hidden">
                        {/* No bar at all when nothing is assessed. A zero-width bar in the
                            framework's own colour still reads as a measured 0%; the empty
                            slate track reads as "no figure", which is the truth. */}
                        {fwPct !== null && (
                          <div className="h-full rounded-full" style={{ width: `${fwPct}%`, backgroundColor: fw.color }} />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* View Mode Toggle: Checklist vs Deep Dive */}
              <div className="flex items-center justify-between mt-4 pt-3 border-t border-slate-100">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-slate-500">View:</span>
                  <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg">
                    <button
                      onClick={() => setFrameworkViewMode('checklist')}
                      className={`px-3 py-1.5 rounded-md text-xs font-medium transition-all ${
                        frameworkViewMode === 'checklist'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      <span className="flex items-center gap-1.5">
                        <Icon name="clipboard-document-list" className="w-3.5 h-3.5" strokeWidth={2} />
                        Checklist
                      </span>
                    </button>
                    <button
                      onClick={() => setFrameworkViewMode('deep-dive')}
                      className={`px-3 py-1.5 rounded-md text-xs font-medium transition-all ${
                        frameworkViewMode === 'deep-dive'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      <span className="flex items-center gap-1.5">
                        <Icon name="magnifying-glass-plus" className="w-3.5 h-3.5" strokeWidth={2} />
                        Deep Dive
                      </span>
                    </button>
                  </div>
                </div>
                <span className="text-[10px] text-slate-400">
                  {frameworkViewMode === 'checklist' ? 'Control status with attestation' : 'Detailed framework analysis'}
                </span>
              </div>
            </div>

            {/* Render based on view mode */}
            {frameworkViewMode === 'deep-dive' ? (
              /* Deep Dive Views */
              <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
                {FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'nist' ? (
                  <NistAiRmfView embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'eu-ai-act' ? (
                  <EuAiActView embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'finos-air' ? (
                  <FinosAirView embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'owasp-llm' ? (
                  <OwaspLlmView embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'sr26' ? (
                  <Sr26MappingView embedded />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'cri-ai-rmf' ? (
                  <CriAiRmfView embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'osfi-e23' ? (
                  <OsfiE23View embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'iso-42001' ? (
                  <Iso42001View embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'mitre-atlas' ? (
                  <MitreAtlasView embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : FRAMEWORK_DEEP_DIVE_MAP[framework.id] === 'naic-ai' ? (
                  <NaicAiView embedded onNavigateToProgram={() => setActiveTab('program')} />
                ) : (
                  <div className="p-8 text-center text-slate-500">
                    <Icon name="document-magnifying-glass" className="w-12 h-12 mx-auto mb-3 text-slate-300" strokeWidth={1.5} />
                    <div className="text-sm font-medium">Deep dive view not available</div>
                    <div className="text-xs mt-1">Switch to Checklist view to see controls</div>
                  </div>
                )}
              </div>
            ) : (
              /* Checklist View - show existing checklist UI */
              <>
                {/* Live Source Latencies - compact inline */}
            {controlEvalsLive && Object.keys(evalSources).length > 0 && (
              <div className="flex items-center gap-2 px-2">
                <span className="text-[9px] text-emerald-600 font-medium">AWS Sources:</span>
                {Object.entries(evalSources).map(([source, info]) => (
                  <span key={source} className={`text-[9px] px-1.5 py-0.5 rounded ${info.live ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                    {source} {info.live && <span className="text-emerald-500">{info.latency_ms}ms</span>}
                  </span>
                ))}
              </div>
            )}

            {/* AWS Config & Guardrails - Collapsible */}
            <details className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm">
              <summary className="px-4 py-3 cursor-pointer hover:bg-slate-50/50 transition-colors flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Icon name="shield-check" className="w-4 h-4 text-violet-600" strokeWidth={2} />
                  <span className="text-sm font-semibold text-slate-800">AWS Config Rules & Bedrock Guardrails</span>
                </div>
                <span className="text-[10px] text-slate-400">Click to expand</span>
              </summary>
              <div className="px-4 pb-4">
                <ConfigGuardrailsSideBySide />
              </div>
            </details>

            {/* Cedar Policy Enforcement - Collapsible */}
            <details className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm">
              <summary className="px-4 py-3 cursor-pointer hover:bg-slate-50/50 transition-colors flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Icon name="document-check" className="w-4 h-4 text-blue-600" strokeWidth={2} />
                  <span className="text-sm font-semibold text-slate-800">Cedar Policy Enforcement</span>
                </div>
                <span className="text-[10px] text-slate-400">Click to expand</span>
              </summary>
              <div className="px-4 pb-4">
                <PolicyObservability compact hours={24} maxEvents={5} />
              </div>
            </details>

            {/* Control Type Stats & Filter - Collapsible */}
            <details className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm">
              <summary className="px-4 py-3 cursor-pointer hover:bg-slate-50/50 transition-colors flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Icon name="funnel" className="w-4 h-4 text-blue-600" strokeWidth={2} />
                  <span className="text-sm font-semibold text-slate-800">Control Type Filters & Stats</span>
                </div>
                <div className="flex items-center gap-2">
                  {/* "0/60 passing" over zero measurements reads as sixty assessed failures.
                      The denominator is now the MEASURED rows, and when there are none the
                      chip says so in words instead of printing a fraction. */}
                  <span
                    className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600 cursor-help"
                    title={
                      `${frameworkBuckets.measured} measured + ${frameworkBuckets.seeded} illustrative + ` +
                      `${frameworkBuckets.unassessed} not assessed = ${frameworkBuckets.total}.`
                    }
                  >
                    {stats.total - stats.notStarted === 0
                      ? `${frameworkBuckets.total} controls · none measured`
                      : `${stats.pass}/${stats.total - stats.notStarted} measured passing`}
                  </span>
                  <span className="text-[10px] text-slate-400">Click to expand</span>
                </div>
              </summary>
              <div className="px-4 pb-4">
                <div className="flex items-center justify-between mb-3">
                  <span className="text-xs font-semibold text-slate-700">Control Type Breakdown</span>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setShowTimelineView(!showTimelineView)}
                      className={`text-[10px] px-2 py-1 rounded-lg transition-colors ${showTimelineView ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
                    >
                      <span className="inline-flex items-center gap-1"><Icon name="calendar" className="w-3 h-3" />Timeline</span>
                    </button>
                    <button
                      onClick={() => setShowAuditHistory(!showAuditHistory)}
                      className={`text-[10px] px-2 py-1 rounded-lg transition-colors ${showAuditHistory ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
                    >
                      <span className="inline-flex items-center gap-1"><Icon name="document-text" className="w-3 h-3" />Audit Log</span>
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {/* All Types */}
                  <button
                    onClick={() => setFilterControlType('all')}
                    className={`p-3 rounded-lg border-2 transition-all text-left ${
                      filterControlType === 'all'
                        ? 'border-slate-400 bg-slate-50 ring-2 ring-slate-300'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="text-[10px] text-slate-500 uppercase tracking-wide">All Types</div>
                    <div className="text-xl font-bold text-slate-800">{stats.total}</div>
                    {/* "0 passing" is ambiguous between a measured zero and an unread
                        estate, so the unmeasured arm names the bucket instead. */}
                    <div className="text-[10px] text-slate-500">
                      {frameworkBuckets.measured === 0
                        ? `${frameworkBuckets.seeded} illustrative`
                        : `${stats.pass} measured passing`}
                    </div>
                  </button>
                  {/* Technical */}
                  <button
                    onClick={() => setFilterControlType(filterControlType === 'technical' ? 'all' : 'technical')}
                    className={`p-3 rounded-lg border-2 transition-all text-left ${
                      filterControlType === 'technical'
                        ? 'border-blue-400 bg-blue-50 ring-2 ring-blue-300'
                        : 'border-blue-200 bg-blue-50/50 hover:border-blue-300'
                    }`}
                  >
                    <div className="flex items-center gap-1">
                      <span className="text-[10px] text-blue-600 uppercase tracking-wide inline-flex items-center gap-1"><Icon name="bolt" className="w-3 h-3" />Technical</span>
                    </div>
                    <div className="text-xl font-bold text-blue-700">{typeStats.technical.passing}/{typeStats.technical.applicable}</div>
                    <ControlTypePct stats={typeStats.technical} barClass="bg-blue-500" trackClass="bg-blue-100" textClass="text-blue-600" />
                  </button>
                  {/* Policy (Non-technical) */}
                  <button
                    onClick={() => setFilterControlType(filterControlType === 'non-technical' ? 'all' : 'non-technical')}
                    className={`p-3 rounded-lg border-2 transition-all text-left ${
                      filterControlType === 'non-technical'
                        ? 'border-violet-400 bg-violet-50 ring-2 ring-violet-300'
                        : 'border-violet-200 bg-violet-50/50 hover:border-violet-300'
                    }`}
                  >
                    <div className="flex items-center gap-1">
                      <span className="text-[10px] text-violet-600 uppercase tracking-wide inline-flex items-center gap-1"><Icon name="clipboard-document-list" className="w-3 h-3" />Policy</span>
                    </div>
                    <div className="text-xl font-bold text-violet-700">{typeStats['non-technical'].passing}/{typeStats['non-technical'].applicable}</div>
                    <ControlTypePct stats={typeStats['non-technical']} barClass="bg-violet-500" trackClass="bg-violet-100" textClass="text-violet-600" />
                  </button>
                  {/* Hybrid */}
                  <button
                    onClick={() => setFilterControlType(filterControlType === 'hybrid' ? 'all' : 'hybrid')}
                    className={`p-3 rounded-lg border-2 transition-all text-left ${
                      filterControlType === 'hybrid'
                        ? 'border-amber-400 bg-amber-50 ring-2 ring-amber-300'
                        : 'border-amber-200 bg-amber-50/50 hover:border-amber-300'
                    }`}
                  >
                    <div className="flex items-center gap-1">
                      <span className="text-[10px] text-amber-600 uppercase tracking-wide inline-flex items-center gap-1"><Icon name="arrows-right-left" className="w-3 h-3" />Hybrid</span>
                    </div>
                    <div className="text-xl font-bold text-amber-700">{typeStats.hybrid.passing}/{typeStats.hybrid.applicable}</div>
                    <ControlTypePct stats={typeStats.hybrid} barClass="bg-amber-500" trackClass="bg-amber-100" textClass="text-amber-600" />
                  </button>
                </div>
                {filterControlType !== 'all' && (
                  <div className="mt-3 p-2 bg-slate-100 rounded-lg flex items-center justify-between">
                    <span className="text-xs text-slate-600">
                      Filtering by: <strong>{filterControlType === 'non-technical' ? 'Policy' : filterControlType}</strong> controls
                    </span>
                    <button
                      onClick={() => setFilterControlType('all')}
                      className="text-xs text-blue-600 hover:text-blue-700"
                    >
                      Clear filter
                    </button>
                  </div>
                )}
              </div>
            </details>

            {/* Timeline View - Due Dates */}
              {showTimelineView && (
                <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-semibold text-slate-700 inline-flex items-center gap-1"><Icon name="calendar" className="w-3.5 h-3.5" />Upcoming Due Dates</span>
                    <span className="text-[10px] text-slate-500">{upcomingDueDates.length} items</span>
                    {upcomingDueDatesAllIllustrative && (
                      <MockDataBadge integration="Control due dates — every date in this panel is a framework-catalog literal, not an attested commitment" />
                    )}
                  </div>
                  {upcomingDueDates.length === 0 ? (
                    <div className="text-center py-4 text-slate-400 text-sm">No upcoming due dates</div>
                  ) : (
                    <div className="space-y-2 max-h-64 overflow-y-auto">
                      {upcomingDueDates.slice(0, 10).map((item, i) => (
                        <div
                          key={`${item.framework}-${item.control.id}-${i}`}
                          className={`p-2 rounded-lg border ${
                            item.daysUntil < 0
                              ? 'bg-rose-50 border-rose-200'
                              : item.daysUntil <= 7
                                ? 'bg-amber-50 border-amber-200'
                                : 'bg-slate-50 border-slate-200'
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600 font-mono">{item.control.id}</span>
                              <span className="text-xs text-slate-700 truncate max-w-xs">{item.control.label}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">{item.framework}</span>
                              <span className={`text-xs font-semibold ${
                                item.daysUntil < 0 ? 'text-rose-600' : item.daysUntil <= 7 ? 'text-amber-600' : 'text-slate-600'
                              }`}>
                                {item.daysUntil < 0 ? `${Math.abs(item.daysUntil)}d overdue` : item.daysUntil === 0 ? 'Today' : `${item.daysUntil}d`}
                              </span>
                            </div>
                          </div>
                          {item.ownerField.value && (
                            <div className="text-[10px] text-slate-400 mt-1">
                              Owner: {item.ownerField.value}
                              {item.ownerField.provenance === 'illustrative' && <IllustrativeTag />}
                            </div>
                          )}
                          {item.illustrative && (
                            <div className="text-[9px] text-slate-400 mt-0.5">
                              Due date is illustrative — authored in the framework catalog, not attested
                              <IllustrativeTag />
                            </div>
                          )}
                        </div>
                      ))}
                      {upcomingDueDates.length > 10 && (
                        <div className="text-center text-[10px] text-slate-400 py-2">
                          + {upcomingDueDates.length - 10} more items
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Audit History */}
              {showAuditHistory && (
                <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-semibold text-slate-700 inline-flex items-center gap-1">
                      <Icon name="document-text" className="w-3.5 h-3.5" />Audit History
                      {/* `loading` gets its OWN badge. Before this it fell to the mock arm,
                        * so an in-flight read was indistinguishable from a measured-empty
                        * log, and illustrative rows rendered underneath as if answered. */}
                      {auditState === 'loading'
                        ? <PendingDataBadge api="/govern/audit" />
                        : auditLive
                          ? <LiveDataBadge source="Govern audit log" detail="Recent governance events from the control-plane audit log (guardrail / incident / approval / deployment / config / enforcement)" />
                          : <MockDataBadge integration="AWS Audit Manager change history" />}
                    </span>
                    <span className="text-[10px] text-slate-500">Recent changes</span>
                  </div>
                  <div className="space-y-2 max-h-48 overflow-y-auto">
                    {/* Live audit events when the Govern audit log has entries; illustrative demo rows otherwise. */}
                    {(auditLive
                      ? auditEvents.slice(0, 25).map(e => ({
                          action: e.action || e.category,
                          control: e.category,
                          from: '',
                          to: '',
                          detail: e.summary as string | undefined,
                          user: e.actor,
                          time: e.ts,
                          severity: e.severity as string | undefined,
                        }))
                      : [
                          // These rows are illustrative (MockDataBadge above), but they name
                          // controls in the `control` field, so they use the same ids a real
                          // attestation carries. 'GOVERN 1.1' and 'MEASURE 1.1' were the
                          // `section` strings of NIST-GV-1.1 / NIST-MS-1.1, not their ids —
                          // and the auto-detection row in particular showed an id the
                          // backend's cloudwatch probe does not write, while the two rows
                          // either side of it already used real ids.
                          { action: 'Status changed', control: 'NIST-GV-1.1', from: 'in-progress', to: 'pass', detail: undefined as string | undefined, user: 'greg.sorrels', time: '2 hours ago', severity: undefined as string | undefined },
                          { action: 'Evidence added', control: 'AIR-SEC-010', from: '', to: 'Guardrails config v2.1', detail: undefined as string | undefined, user: 'system', time: '5 hours ago', severity: undefined as string | undefined },
                          { action: 'Auto-detected', control: 'NIST-MS-1.1', from: 'not-started', to: 'pass', detail: undefined as string | undefined, user: 'aws-sync', time: '1 day ago', severity: undefined as string | undefined },
                          { action: 'Status changed', control: 'EU-TRANS-1', from: 'pass', to: 'in-progress', detail: undefined as string | undefined, user: 'compliance.team', time: '2 days ago', severity: undefined as string | undefined },
                        ]
                    ).map((entry, i) => (
                      <div key={i} className="flex items-center gap-3 p-2 rounded-lg bg-slate-50 border border-slate-100">
                        <div className={`w-2 h-2 rounded-full ${
                          entry.severity === 'critical' || entry.severity === 'high' ? 'bg-rose-500' :
                          entry.severity === 'medium' ? 'bg-amber-500' :
                          entry.severity === 'low' ? 'bg-emerald-500' :
                          entry.action === 'Auto-detected' ? 'bg-blue-500' :
                          entry.to === 'pass' ? 'bg-emerald-500' :
                          entry.to === 'fail' ? 'bg-rose-500' : 'bg-amber-500'
                        }`} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-slate-700">{entry.action}</span>
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600 font-mono">{entry.control}</span>
                          </div>
                          {entry.from ? (
                            <div className="text-[10px] text-slate-500">
                              {entry.from} → {entry.to}
                            </div>
                          ) : entry.detail ? (
                            <div className="text-[10px] text-slate-500 truncate">{entry.detail}</div>
                          ) : null}
                        </div>
                        <div className="text-right">
                          <div className="text-[10px] text-slate-500">{entry.user}</div>
                          <div className="text-[9px] text-slate-400">{entry.time}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

            {/* Framework Header & Checklist */}
            <div
              id={`framework-panel-${framework.id}`}
              role="tabpanel"
              aria-labelledby={`framework-tab-${framework.id}`}
              className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm"
            >
              <div className="flex items-start justify-between">
                <div>
                  <div className="flex items-center gap-3">
                    <div
                      className="w-3 h-3 rounded-full"
                      style={{ backgroundColor: framework.color }}
                    />
                    <h2 className="text-lg font-semibold text-slate-900">{framework.name}</h2>
                  </div>
                  <p className="text-sm text-slate-500 mt-1 max-w-2xl">{framework.description}</p>
                </div>
                {/* Per-framework headline. `pct` IS NOW A MEASURED FIGURE and the comment
                    that used to sit here said the opposite — "checklist completeness over
                    this framework's status literals" — which was true until all 759 literals
                    left the `status` field on 2026-10-26. `pct` divides `stats.pass` by the
                    assessed rows, and since no catalog row carries a verdict any more, both
                    sides of that fraction can only contain rows a stored attestation or a
                    live AWS evaluator supplied. The MockDataBadge under it was wrong for the
                    same reason and is now gated on whether anything was measured.

                    The illustrative fraction is rendered separately below, in small text,
                    under its own Mock badge, and the two are never added. */}
                <div className="text-right flex-shrink-0">
                  {/* `pct === null` means not one control in this framework has been
                      assessed, so there is no completeness figure. Rendered as the shared
                      unmeasured dash in slate — NOT as 0% in the framework's colour, which
                      is how `aws-rai-lens` came to publish a 0% headline over 35 controls
                      nobody had looked at. */}
                  {pct === null ? (
                    <>
                      <div className="text-3xl font-bold text-slate-400">{NOT_MEASURED}</div>
                      <div className="text-xs text-slate-500">not measured — no control in this framework has a backend verdict</div>
                    </>
                  ) : (
                    <>
                      <div className="text-3xl font-bold" style={{ color: framework.color }}>{pct}%</div>
                      <div className="text-xs text-slate-500">of {stats.total - stats.notStarted} measured controls compliant</div>
                    </>
                  )}
                  <div className="mt-1 flex items-center justify-end gap-1.5">
                    {/* A `LiveDataBadge` with `live={false}` renders AS a MockDataBadge, so
                        the unmeasured arm is still honestly badged — and the measured arm
                        stops being understated as seeded. */}
                    <LiveDataBadge
                      live={pct !== null}
                      source="Compliance Attestations API + AWS control evaluators"
                      detail={
                        `${frameworkBasis.backed} of this framework's ${frameworkBasis.total} controls have a ` +
                        `status from the control-plane backend. The percentage above is taken over those rows ` +
                        `only; it is a coverage-bounded pass rate, not a verdict on the framework.`
                      }
                    />
                  </div>
                  <div
                    className="text-[10px] text-slate-500 mt-1.5 cursor-help"
                    title={
                      `${frameworkBasis.backed} of this framework's ${frameworkBasis.total} controls have a status ` +
                      `from the backend: ${frameworkBasis.measured} measured by an AWS evaluator, ` +
                      `${frameworkBasis.attested} from a stored attestation` +
                      (frameworkBasis.unreadable > 0
                        ? `, and ${frameworkBasis.unreadable} that an evaluator ran for and could not answer`
                        : '') +
                      `.\n\nThe percentage above divides only those rows, so the ` +
                      `${frameworkBuckets.seeded} illustrative and ${frameworkBuckets.unassessed} unassessed rows ` +
                      `are outside BOTH sides of the fraction — excluded for want of a measurement, not counted ` +
                      `as failures and not marked inapplicable.`
                    }
                  >
                    <span className="font-semibold text-slate-700">{frameworkBasis.backed}</span>
                    {' of '}
                    <span className="font-semibold text-slate-700">{frameworkBuckets.total}</span>
                    {' measured here'}
                  </div>
                  {/* THE ILLUSTRATIVE FRACTION, in its proper slot: small, labelled, Mock
                      badged, and beneath the measured headline rather than competing with
                      it. `null` when this framework has no illustrative rows at all —
                      `aws-rai-lens` and `hkma-art` were corrected before the sweep and have
                      none, so they correctly show nothing here rather than a 0%. */}
                  {frameworkSeeded.passPct !== null && (
                    <div className="mt-1.5 pt-1.5 border-t border-dashed border-slate-200 flex items-center justify-end gap-1.5">
                      <span
                        className="text-[10px] text-slate-400 cursor-help"
                        title={
                          `${frameworkSeeded.pass} of this framework's ${frameworkSeeded.seeded} illustrative rows ` +
                          `carry an authored "Compliant" literal (${frameworkSeeded.passPct}%), ` +
                          `${frameworkSeeded.inProgress} "In Progress", ${frameworkSeeded.fail} "Gap".\n\n` +
                          `${SEEDED_CATALOG_PROVENANCE.disclosure}\n\n` +
                          `This describes how the catalog was WRITTEN. It shares no row with the measured ` +
                          `percentage above and the two are never added.`
                        }
                      >
                        illustrative: {frameworkSeeded.pass}/{frameworkSeeded.seeded} authored compliant
                      </span>
                      <MockDataBadge integration={`Seeded framework catalog — ${frameworkSeeded.seeded} authored status literals in this framework`} />
                    </div>
                  )}
                </div>
              </div>

              {/* Stats Row — STATUS, which is now measured-only.
                  Every catalog literal is 'not-started', so the Compliant / In Progress /
                  Gap tiles can only be populated by a merge point. The "Not Assessed" tile
                  is the one that spans two buckets (illustrative + unassessed), which is
                  exactly why the provenance strip below it is adjacent and not in a tooltip:
                  the decomposition has to be readable without hovering anything. */}
              <div className="grid grid-cols-5 gap-3 mt-4">
                <button
                  onClick={() => setFilterStatus('all')}
                  className={`p-3 rounded-lg border transition-all ${filterStatus === 'all' ? 'ring-2 ring-blue-500 bg-blue-50' : 'bg-slate-50 border-slate-200 hover:bg-slate-100'}`}
                >
                  <div className="text-xl font-bold text-slate-900">{stats.total}</div>
                  <div className="text-[10px] text-slate-500 uppercase">Total</div>
                </button>
                {(['pass', 'in-progress', 'fail', 'not-started'] as ControlStatus[]).map(status => (
                  <button
                    key={status}
                    onClick={() => setFilterStatus(filterStatus === status ? 'all' : status)}
                    className={`p-3 rounded-lg border transition-all ${filterStatus === status ? 'ring-2' : 'hover:bg-opacity-80'} ${STATUS_CONFIG[status].bgColor}`}
                    style={{ ['--tw-ring-color' as string]: STATUS_CONFIG[status].color }}
                    title={
                      status === 'not-started'
                        ? `Rows with no backend verdict: ${frameworkBuckets.seeded} of them display an ` +
                          `illustrative literal, ${frameworkBuckets.unassessed} carry no verdict at all. ` +
                          `Use the provenance filter below to separate them.`
                        : `Rows a stored attestation or a live AWS evaluator marked ` +
                          `"${STATUS_CONFIG[status].label}". No seeded literal can reach this count — every ` +
                          `status in the framework catalog is 'not-started'.`
                    }
                  >
                    <div className="text-xl font-bold">{stats[status === 'in-progress' ? 'inProgress' : status === 'not-started' ? 'notStarted' : status]}</div>
                    <div className="text-[10px] uppercase">{STATUS_CONFIG[status].label}</div>
                  </button>
                ))}
              </div>

              {/* THE THREE BUCKETS, AS A FILTER — `measured + illustrative + not assessed`
                  summing to this framework's total, published on the page rather than left
                  to be inferred.
                  Separate from the status row above because provenance and status are
                  orthogonal, and because this is the only control that can surface the
                  illustrative rows: the status filter selects over backend verdicts, so
                  "show me the authored catalog" is not expressible there. Monochrome by
                  design — see CONTROL_BUCKET_META; colour on this page means a backend
                  said so. */}
              <div className="mt-3 pt-3 border-t border-slate-100">
                <div className="flex items-center gap-2 mb-2">
                  <Icon name="funnel" className="w-3.5 h-3.5 text-slate-400" strokeWidth={2} />
                  <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Provenance</span>
                  <span
                    className="text-[10px] text-slate-400 cursor-help"
                    title={
                      `${frameworkBuckets.measured} measured + ${frameworkBuckets.seeded} illustrative + ` +
                      `${frameworkBuckets.unassessed} not assessed = ${frameworkBuckets.total}. Every row is in ` +
                      `exactly one bucket and no row is outside all three.`
                    }
                  >
                    {frameworkBuckets.measured} + {frameworkBuckets.seeded} + {frameworkBuckets.unassessed} ={' '}
                    {frameworkBuckets.total}
                  </span>
                  {filterBucket !== 'all' && (
                    <button
                      onClick={() => setFilterBucket('all')}
                      className="ml-auto text-[10px] text-blue-600 hover:text-blue-700"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <button
                    onClick={() => setFilterBucket('all')}
                    className={`px-3 py-2 rounded-lg border text-left transition-all ${
                      filterBucket === 'all'
                        ? 'ring-2 ring-blue-500 bg-blue-50 border-blue-200'
                        : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-base font-bold text-slate-900">{frameworkBuckets.total}</div>
                    <div className="text-[10px] text-slate-500 uppercase tracking-wide">All rows</div>
                  </button>
                  {(['measured', 'seeded', 'unassessed'] as ControlBucket[]).map(bucket => {
                    const meta = CONTROL_BUCKET_META[bucket];
                    return (
                      <button
                        key={bucket}
                        onClick={() => setFilterBucket(filterBucket === bucket ? 'all' : bucket)}
                        title={meta.title}
                        className={`px-3 py-2 rounded-lg border text-left transition-all cursor-help ${meta.className} ${
                          filterBucket === bucket ? 'ring-2 ring-slate-400' : 'hover:brightness-95'
                        }`}
                      >
                        <div className="text-base font-bold">{frameworkBuckets[bucket]}</div>
                        <div className="text-[10px] uppercase tracking-wide inline-flex items-center gap-1">
                          <Icon name={meta.icon} className="w-3 h-3" />
                          {meta.label}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Critical Gaps Alert */}
              {(() => {
                const criticalGaps = mergedFramework.categories
                  .flatMap(c => c.controls)
                  .filter(c => c.status === 'fail' && (c.criticality === 'critical' || c.criticality === 'high'));
                if (criticalGaps.length === 0) return null;
                return (
                  <div className="mt-4 p-3 bg-rose-50 border border-rose-200 rounded-lg">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-semibold text-rose-700 uppercase flex items-center gap-1">
                        <Icon name="exclamation-triangle" className="w-3.5 h-3.5" /> Critical/High Gaps Requiring Attention
                      </span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 font-semibold">
                        {criticalGaps.length} gap{criticalGaps.length !== 1 ? 's' : ''}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {criticalGaps.slice(0, 3).map(gap => (
                        <div key={gap.id} className="flex items-center gap-2 text-xs">
                          <span className={`px-1.5 py-0.5 rounded border text-[9px] font-semibold ${CRITICALITY_CONFIG[gap.criticality!].bgColor}`}>
                            {CRITICALITY_CONFIG[gap.criticality!].icon} {gap.criticality}
                          </span>
                          <span className="font-mono text-rose-600">{gap.id}</span>
                          <span className="text-rose-700 truncate">{gap.label}</span>
                        </div>
                      ))}
                      {criticalGaps.length > 3 && (
                        <div className="text-[10px] text-rose-500">+ {criticalGaps.length - 3} more critical gaps</div>
                      )}
                    </div>
                  </div>
                );
              })()}

              {framework.lastAudit && (
                <div className="flex gap-6 mt-4 pt-4 border-t border-slate-200 text-xs text-slate-500">
                  <div>Last audit: <span className="font-medium text-slate-700">{framework.lastAudit}</span></div>
                  {framework.nextAudit && <div>Next audit: <span className="font-medium text-slate-700">{framework.nextAudit}</span></div>}
                </div>
              )}
            </div>

            {/* Controls by Category */}
            <div className="space-y-4">
              {filteredCategories.length === 0 && (
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-8 text-center">
                  <div className="text-slate-400 text-lg mb-2">No controls match this filter</div>
                  <div className="text-sm text-slate-500">
                    Three filters are active at once — status, control type and provenance.
                    {filterStatus !== 'all' && <> Status: <strong>{CONTROL_STATUS_LABELS[filterStatus]}</strong>.</>}
                    {filterControlType !== 'all' && <> Type: <strong>{filterControlType === 'non-technical' ? 'Policy' : filterControlType}</strong>.</>}
                    {filterBucket !== 'all' && <> Provenance: <strong>{CONTROL_BUCKET_META[filterBucket].label}</strong>.</>}
                  </div>
                  {/* Clearing only the status filter left the page empty with no explanation
                      whenever the provenance or type filter was the one excluding everything.
                      Common combination: status "Compliant" + provenance "Illustrative" is
                      empty BY CONSTRUCTION, since an illustrative row's status is always
                      'not-started'. */}
                  <button
                    onClick={() => { setFilterStatus('all'); setFilterControlType('all'); setFilterBucket('all'); }}
                    className="mt-4 px-4 py-2 text-sm font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors"
                  >
                    Clear all filters
                  </button>
                </div>
              )}
              {filteredCategories.map(category => {
                // MEASURED pass over MEASURED rows, plus the illustrative count beside it.
                // `{catStats.pass}/{catStats.total}` rendered "0/0" on every category on
                // every framework after the flip — a fraction with no information in it,
                // over a category that in most cases had an authored checklist to show.
                const catStats = {
                  pass: category.controls.filter(c => c.status === 'pass').length,
                  total: category.controls.filter(c => c.status !== 'not-started').length,
                  illustrative: category.controls.filter(c => bucketOf(c) === 'seeded').length,
                  illustrativePass: category.controls.filter(
                    c => bucketOf(c) === 'seeded' && c.seededStatus === 'pass'
                  ).length,
                };
                const isExpanded = expandedCategories.has(category.name) || expandedCategories.size === 0;

                return (
                  <div key={category.name} className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
                    {/* Category Header */}
                    <button
                      onClick={() => toggleCategory(category.name)}
                      className="w-full flex items-center justify-between p-4 hover:bg-slate-50 transition-colors"
                    >
                      <div className="flex items-center gap-3">
                        <Icon
                          name="chevron-right"
                          className={`w-4 h-4 text-slate-400 transition-transform ${isExpanded ? 'rotate-90' : ''}`}
                          strokeWidth={2}
                        />
                        <span className="text-sm font-semibold text-slate-900">{category.name}</span>
                        <span className="text-xs text-slate-400">({category.controls.length} controls)</span>
                      </div>
                      <div className="flex items-center gap-2">
                        {/* Measured fraction only when there IS one. Illustrative count in
                            dashed-slate beside it, never inside the fraction and never in
                            the bar — the bar stays empty until something is measured. */}
                        {catStats.total > 0 ? (
                          <span
                            className="text-sm font-medium text-slate-700 cursor-help"
                            title={`${catStats.pass} of ${catStats.total} controls in this category with a backend verdict are compliant.`}
                          >
                            {catStats.pass}/{catStats.total} measured
                          </span>
                        ) : (
                          <span className="text-sm font-medium text-slate-400" title="No control in this category carries a backend verdict.">
                            {NOT_MEASURED}
                          </span>
                        )}
                        {catStats.illustrative > 0 && (
                          <span
                            className="text-[10px] text-slate-400 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-dashed border-slate-300 cursor-help"
                            title={
                              `${catStats.illustrativePass} of ${catStats.illustrative} illustrative rows in this ` +
                              `category carry an authored "Compliant" literal. ${SEEDED_CATALOG_PROVENANCE.disclosure}`
                            }
                          >
                            <Icon name="beaker" className="w-2.5 h-2.5" />
                            {catStats.illustrativePass}/{catStats.illustrative} illustrative
                          </span>
                        )}
                        <div className="w-24 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                          {catStats.total > 0 && (
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${(catStats.pass / catStats.total) * 100}%`,
                                backgroundColor: framework.color,
                              }}
                            />
                          )}
                        </div>
                      </div>
                    </button>

                    {/* Controls List - Card Grid Layout */}
                    {isExpanded && (
                      <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-3">
                        {category.controls.map(control => {
                          const state = controlStates[control.id] || { checked: false, notes: '' };
                          const statusConfig = STATUS_CONFIG[control.status];
                          // ROW-LEVEL PROVENANCE, IN THE CARD'S OWN BORDER.
                          //
                          // A chip answers "is this row backed?" once you look at the chip.
                          // The border answers it while you are scanning past, which is the
                          // requirement a page badge and a legend both fail. Three distinct
                          // treatments, one per bucket, and no fourth:
                          //
                          //   measured   — the status tint (emerald / rose / amber), solid.
                          //                Colour is reserved for a backend verdict.
                          //   seeded     — DASHED slate border. Same dashed-slate language
                          //                as the "Illustrative" chips inside it, so the
                          //                card, the basis chip and the verdict pill all
                          //                say the same thing three ways.
                          //   unassessed — solid slate, no tint. The current default.
                          //
                          // `control.status` is still what picks the tint, and since every
                          // catalog literal is `'not-started'` a tint can only come from a
                          // merge point. A seeded row therefore cannot acquire one.
                          const bucket = bucketOf(control);
                          return (
                            <div
                              key={control.id}
                              data-control-bucket={bucket}
                              className={`p-4 rounded-xl border-2 transition-all ${
                                state.checked
                                  ? 'bg-emerald-50/50 border-emerald-200'
                                  : control.status === 'pass'
                                    ? 'bg-emerald-50/30 border-emerald-200/60'
                                    : control.status === 'fail'
                                      ? 'bg-rose-50/30 border-rose-200/60'
                                      : control.status === 'in-progress'
                                        ? 'bg-amber-50/30 border-amber-200/60'
                                        : bucket === 'seeded'
                                          ? 'bg-slate-50/60 border-dashed border-slate-300'
                                          : 'bg-slate-50 border-slate-200'
                              }`}
                            >
                              {/* Header: Checkbox + ID + Criticality + Control Type + Status */}
                              <div className="flex items-center justify-between mb-2">
                                <div className="flex items-center gap-2">
                                  <button
                                    onClick={() => toggleControl(control.id)}
                                    className={`w-5 h-5 rounded border-2 flex items-center justify-center flex-shrink-0 transition-all ${
                                      state.checked
                                        ? 'bg-emerald-500 border-emerald-500 text-white'
                                        : 'border-slate-300 hover:border-slate-400'
                                    }`}
                                  >
                                    {state.checked && <Icon name="check" className="w-3.5 h-3.5" strokeWidth={2.5} />}
                                  </button>
                                  <span className="text-xs font-mono text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">{control.id}</span>
                                  {/* Provenance of the status pill on the right-hand side
                                      of this row. Placed first among the badges because it
                                      qualifies the status: without it a seeded 'Compliant'
                                      and an evaluator-confirmed one are the same pill. */}
                                  <BasisChip control={control} />
                                  {/* The recovered illustrative verdict, when this row has
                                      one and nothing has measured it. Immediately after the
                                      basis chip, so "Illustrative" is read twice before any
                                      status word — once as the provenance, once as the
                                      prefix on the value itself. */}
                                  <IllustrativeVerdictPill control={control} />
                                  {/* Criticality Badge */}
                                  {control.criticality && (
                                    <span
                                      className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${CRITICALITY_CONFIG[control.criticality].bgColor}`}
                                      title={`${CRITICALITY_CONFIG[control.criticality].label} priority control`}
                                    >
                                      {CRITICALITY_CONFIG[control.criticality].icon} {CRITICALITY_CONFIG[control.criticality].label}
                                    </span>
                                  )}
                                  {/* Control Type Badge */}
                                  {control.controlType && (
                                    <span
                                      className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border inline-flex items-center gap-1 ${CONTROL_TYPE_CONFIG[control.controlType].bgColor}`}
                                      title={CONTROL_TYPE_CONFIG[control.controlType].description}
                                    >
                                      {control.controlType === 'technical' && <Icon name="bolt" className="w-3 h-3" />}
                                      {control.controlType === 'non-technical' && <Icon name="clipboard-document-list" className="w-3 h-3" />}
                                      {control.controlType === 'hybrid' && <Icon name="arrows-right-left" className="w-3 h-3" />}
                                      {CONTROL_TYPE_CONFIG[control.controlType].label}
                                    </span>
                                  )}
                                </div>
                                {/* Editable status dropdown */}
                                <select
                                  value={control.status}
                                  onChange={(e) => handleStatusChange(control.id, e.target.value as ControlStatus)}
                                  className={`text-[10px] font-semibold px-2 py-1 rounded border cursor-pointer ${statusConfig.bgColor}`}
                                  title="Click to change status"
                                >
                                  <option value="pass">✓ Compliant</option>
                                  <option value="in-progress">◐ In Progress</option>
                                  <option value="fail">✗ Gap</option>
                                  {/* "Not Assessed", matching STATUS_CONFIG. An operator
                                      picking "N/A" here believed they were marking the
                                      control inapplicable; the status means the opposite. */}
                                  <option value="not-started">— Not Assessed</option>
                                </select>
                              </div>

                              {/* Control Label */}
                              <div className="text-sm text-slate-800 mb-3 leading-relaxed">{control.label}</div>

                              {/* Metadata Grid.
                                  Owner / Reviewed / Due Date / Evidence are resolved
                                  through `controlDisplayFields`, which displays a catalog
                                  literal IF AND ONLY IF the row is not measured, and
                                  labels it "Illustrative". They used to render
                                  `control.owner` etc. raw, and both merge points fell back
                                  to the catalog literal with `||`, so a row attested
                                  Compliant from the dropdown above (which sends only
                                  {status, notes}) showed a hand-authored owner and
                                  evidence inside this solid emerald card. */}
                              <div className="grid grid-cols-2 gap-2 text-[11px] mb-3">
                                {(() => { const df = controlDisplayFields(control); return (<>
                                {df.owner.value && (
                                  <div>
                                    <span className="text-slate-400">Owner</span>
                                    {df.owner.provenance === 'illustrative' && <IllustrativeTag />}
                                    <div className={`font-medium truncate ${df.owner.provenance === 'illustrative' ? 'text-slate-500 italic' : 'text-slate-700'}`}>{df.owner.value}</div>
                                  </div>
                                )}
                                {df.lastReviewed.value && (
                                  <div>
                                    <span className="text-slate-400">Reviewed</span>
                                    {df.lastReviewed.provenance === 'illustrative' && <IllustrativeTag />}
                                    <div className={df.lastReviewed.provenance === 'illustrative' ? 'text-slate-500 italic' : 'text-slate-700'}>{df.lastReviewed.value}</div>
                                  </div>
                                )}
                                {df.dueDate.value && (
                                  <div>
                                    <span className="text-amber-500">Due Date</span>
                                    {df.dueDate.provenance === 'illustrative' && <IllustrativeTag />}
                                    <div className={`font-medium ${df.dueDate.provenance === 'illustrative' ? 'text-slate-500 italic' : 'text-amber-700'}`}>{df.dueDate.value}</div>
                                  </div>
                                )}
                                {df.evidence.value && (
                                  <div className="col-span-2">
                                    <span className="text-slate-400">Evidence</span>
                                    {df.evidence.provenance === 'illustrative' && <IllustrativeTag />}
                                    {control.evidenceLink && df.evidence.provenance === 'measured' ? (
                                      <a href={control.evidenceLink} className="block text-blue-600 hover:underline truncate">{df.evidence.value}</a>
                                    ) : (
                                      <div className={`truncate ${df.evidence.provenance === 'illustrative' ? 'text-slate-500 italic' : 'text-slate-600'}`}>{df.evidence.value}</div>
                                    )}
                                  </div>
                                )}
                                </>); })()}
                                {/* Declaring an autoDetectSource is not the same as having
                                    been evaluated against it, and both the green LIVE pill
                                    and the confidence figure here used to gate on
                                    `liveEvaluations.has(control.id)` — true for an
                                    'unknown' or 'error' response as well. The three sources
                                    with no backend evaluator (api-gateway, cost-explorer,
                                    secrets-manager) therefore rendered a green LIVE pill
                                    reading "(0% confidence)". Both now gate on the derived
                                    basis, and a declared-but-unevaluated source says so. */}
                                {control.autoDetectSource && (() => {
                                  const measured = basisOf(control) === 'measured';
                                  const evaluation = liveEvaluations.get(control.id);
                                  return (
                                    <div>
                                      <span className="text-blue-500 flex items-center gap-1">
                                        Auto-Detect Source
                                        {measured && (
                                          <span className="text-[8px] px-1 py-0.5 rounded bg-emerald-100 text-emerald-700 font-semibold uppercase">
                                            Measured
                                          </span>
                                        )}
                                        {control.basisUnreadable && (
                                          <span
                                            className="text-[8px] px-1 py-0.5 rounded bg-amber-100 text-amber-700 font-semibold uppercase"
                                            title={control.basisNote || 'The evaluator returned no usable result.'}
                                          >
                                            No verdict
                                          </span>
                                        )}
                                      </span>
                                      <div className="text-blue-700 font-medium flex items-center gap-1.5">
                                        {control.autoDetectSource}
                                        {measured && evaluation ? (
                                          <span className="text-[9px] text-emerald-600">
                                            ({Math.round((evaluation.confidence || 0) * 100)}% confidence)
                                          </span>
                                        ) : !control.basisUnreadable ? (
                                          <span className="text-[9px] text-slate-400" title="Declared source. No evaluation has run for this control in this session, so its status is unmeasured.">
                                            (not evaluated)
                                          </span>
                                        ) : null}
                                      </div>
                                    </div>
                                  );
                                })()}
                                {/* Guidance, not status. `notes` carries the obligation's own
                                    detail as published (e.g. that a kill switch must prevent
                                    further actions, not merely revoke access) and
                                    `awsServices` the AWS building blocks for it. Neither
                                    asserts the control is met - that is what the attestation
                                    buttons and Auto-Detect Source above are for. Both fields
                                    were previously unrendered: `notes` was declared on
                                    ComplianceControl but populated by no framework, so this
                                    surfaces it rather than changing any existing checklist. */}
                                {control.notes && (
                                  <div className="col-span-2">
                                    <span className="text-slate-400">Requirement detail</span>
                                    <div className="text-slate-600 leading-relaxed">{control.notes}</div>
                                  </div>
                                )}
                                {control.awsServices && control.awsServices.length > 0 && (
                                  <div className="col-span-2">
                                    <span className="text-slate-400">AWS services that help satisfy this</span>
                                    <div className="flex flex-wrap gap-1 mt-0.5">
                                      {control.awsServices.map(svc => (
                                        <span
                                          key={svc.name}
                                          title={svc.role}
                                          className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200/60"
                                        >
                                          {svc.name}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>

                              {/* Cross-Framework Impact */}
                              {crossFrameworkImpact[control.id] && crossFrameworkImpact[control.id].length > 1 && (
                                <div className="mb-3 p-2 bg-emerald-50 rounded-lg border border-emerald-200">
                                  <div className="flex items-center gap-1 text-[10px] text-emerald-700 font-medium mb-1">
                                    <Icon name="check" className="w-3 h-3 flex-shrink-0" strokeWidth={2} />
                                    <span>Also satisfies {crossFrameworkImpact[control.id].length - 1} other framework{crossFrameworkImpact[control.id].length > 2 ? 's' : ''}:</span>
                                  </div>
                                  <div className="flex flex-wrap gap-1">
                                    {crossFrameworkImpact[control.id]
                                      .filter(fw => fw !== framework.shortName && fw !== framework.name)
                                      .slice(0, 4)
                                      .map(fw => (
                                        <span
                                          key={fw}
                                          className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 font-medium"
                                        >
                                          {fw}
                                        </span>
                                      ))}
                                    {crossFrameworkImpact[control.id].length > 5 && (
                                      <span className="text-[9px] text-emerald-600">+{crossFrameworkImpact[control.id].length - 5} more</span>
                                    )}
                                  </div>
                                </div>
                              )}

                              {/* Gap Remediation (for failed controls) */}
                              {control.status === 'fail' && (
                                <div className="mb-3 p-2 bg-rose-50 rounded-lg border border-rose-200">
                                  <div className="flex items-center justify-between mb-1">
                                    <span className="text-[10px] text-rose-700 font-semibold uppercase">Gap Remediation</span>
                                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-600">Action Required</span>
                                  </div>
                                  <div className="text-[10px] text-rose-600 mb-2">
                                    This control requires remediation before the next audit cycle.
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <button
                                      disabled
                                      title="Planned — not yet wired to a backend"
                                      className="text-[10px] px-2 py-1 bg-rose-600 text-white rounded opacity-50 cursor-not-allowed"
                                    >
                                      Create Remediation Task
                                    </button>
                                    <button
                                      disabled
                                      title="Planned — not yet wired to a backend"
                                      className="text-[10px] px-2 py-1 bg-white text-rose-600 border border-rose-300 rounded opacity-50 cursor-not-allowed"
                                    >
                                      Request Exception
                                    </button>
                                    <span className="text-[9px] text-slate-400 italic">(planned)</span>
                                  </div>
                                </div>
                              )}

                              {/* Notes Input */}
                              <textarea
                                placeholder="Add notes..."
                                value={state.notes}
                                onChange={(e) => updateNotes(control.id, e.target.value)}
                                className="w-full text-xs p-2 border border-slate-200 rounded-lg resize-none focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white/80"
                                rows={1}
                                onFocus={(e) => e.target.rows = 3}
                                onBlur={(e) => { if (!e.target.value) e.target.rows = 1; }}
                              />

                              {/* Evidence Upload */}
                              <div className="mt-2 flex items-center gap-2">
                                <button
                                  disabled
                                  title="Planned — not yet wired to a backend"
                                  className="text-[10px] px-2 py-1 bg-slate-100 text-slate-600 rounded opacity-50 cursor-not-allowed flex items-center gap-1"
                                >
                                  <Icon name="paper-clip" className="w-3 h-3" />
                                  Attach Evidence
                                </button>
                                <button
                                  disabled
                                  title="Planned — not yet wired to a backend"
                                  className="text-[10px] px-2 py-1 bg-slate-100 text-slate-600 rounded opacity-50 cursor-not-allowed flex items-center gap-1"
                                >
                                  <Icon name="link" className="w-3 h-3" />
                                  Link Evidence
                                </button>
                                <span className="text-[9px] text-slate-400 italic">(planned)</span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Export Actions */}
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-semibold text-slate-900">Export Compliance Status</div>
                  <div className="text-xs text-slate-500">Generate audit-ready documentation for {framework.shortName}</div>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => {
                      exportComplianceCSV(mergedFramework, controlStates);
                      showToast(`${framework.shortName} exported to CSV`, 'success');
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                  >
                    Export CSV
                  </button>
                  <button
                    onClick={() => {
                      generateComplianceReport(mergedFramework, controlStates);
                      showToast(`${framework.shortName} report generated`, 'success');
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors"
                  >
                    Generate Report
                  </button>
                </div>
              </div>
            </div>
              </>
            )}
          </div>
        )}

      {/* Toast Notification */}
      {toast && (
        <div className={`fixed bottom-6 right-6 px-4 py-3 rounded-lg shadow-lg text-sm font-medium z-50 transition-all ${
          toast.type === 'success' ? 'bg-emerald-500 text-white' :
          toast.type === 'error' ? 'bg-rose-500 text-white' :
          'bg-slate-800 text-white'
        }`}>
          {toast.message}
        </div>
      )}

      {/* Data Source Info Panel */}
      <DataSourceInfo
        pageId="compliance"
        pageTitle="Compliance Center"
        sources={getPageDataSources('compliance')}
      />
    </GovernPageLayout>
  );
}

/**
 * GovernanceAssessment - AI Governance Assessment UI Component
 *
 * A comprehensive assessment tool for evaluating organizational AI governance maturity
 * across 14 governance domains with regulatory framework mapping.
 *
 * Features:
 * - Multi-step assessment wizard (org info + 14 domain steps)
 * - Stakeholder view filtering (Board, Risk, Tech, Legal, Audit)
 * - Results dashboard with radar chart visualization
 * - Gap analysis table with filtering
 * - Prioritized recommendations panel
 */

import { useState, useMemo, useCallback, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { Icon, type IconName } from '../icons';
import {
  saveAssessmentResult,
  loadAssessmentResult,
  clearAssessmentResult,
  ASSESSMENT_PERSISTENCE_NOTICE,
} from './useAssessmentState';
import {
  type MaturityLevel,
  type AssessmentResponse,
  type AssessmentScoreBasis,
  type DomainAssessment,
  type DomainAnswerBasis,
  type AssessmentResult,
  type Gap,
  type Recommendation,
  type GovernanceDomain,
  type AssessmentQuestion,
  type FrameworkId,
  type OperatingRegion,
  type StakeholderRole,
  type PlanModuleContext,
  MATURITY_LEVELS,
  GOVERNANCE_DOMAINS,
  REGULATORY_FRAMEWORKS,
  STAKEHOLDER_VIEWS,
  calculateDomainMaturity,
  calculateComplianceScore,
  countDomainAnswers,
  blendDomainScores,
  sumAnswerBases,
  identifyGaps,
  generateRecommendations,
  filterByStakeholder,
  getQuestionsForStakeholder,
  DOMAIN_COUNT,
} from './governanceAssessmentFramework';
import {
  useAssessmentAutoPopulate,
  narrowSuggestedFrameworks,
  type AutoPopulateSignal,
  type AbsentSignal,
  type ModuleStatus,
} from './useAssessmentAutoPopulate';
import {
  FRAMEWORK_CONTROL_COVERAGE,
  FRAMEWORK_COVERAGE,
  frameworkControlCoverageNote,
  frameworkCoverageNote,
  frameworkReachNote,
} from './assessmentFrameworkCatalog';

// ============================================================================
// Types
// ============================================================================

type View = 'wizard' | 'results' | 'gaps' | 'recommendations';

// OperatingRegion moved to governanceAssessmentFramework.ts (imported above) so that
// AssessmentResult.assessmentScope can name it.

interface OrganizationInfo {
  name: string;
  industry: string;
  size: string;
  operatingRegions: OperatingRegion[];
  selectedFrameworks: FrameworkId[];
  stakeholderFilter?: StakeholderRole;
  planContext?: PlanModuleContext;
}

const OPERATING_REGIONS: { id: OperatingRegion; name: string; description: string }[] = [
  { id: 'north_america', name: 'North America', description: 'US, Mexico' },
  { id: 'canada', name: 'Canada', description: 'Canada' },
  { id: 'eu', name: 'Europe', description: 'EU, EEA, UK, Switzerland' },
  { id: 'apac', name: 'Asia-Pacific', description: 'Australia, Hong Kong, Japan, Singapore, etc.' },
  { id: 'latam', name: 'Latin America', description: 'Brazil, Argentina, Chile, etc.' },
  { id: 'mea', name: 'Middle East & Africa', description: 'UAE, Saudi Arabia, South Africa, etc.' },
];

// SR_11_7 is deliberately ABSENT from every arm of this map and of
// INDUSTRY_FRAMEWORK_MAP below. SR 26-2 supersedes and replaces SR 11-7 (and SR 21-8) in
// the agencies' own words, so suggesting both to a US banking profile recommended a
// letter and its own replacement as two concurrent obligations — a contradiction the
// wizard asserted on its first screen. `SR_11_7` remains in `REGULATORY_FRAMEWORKS` (as
// `mandatory: false`, named "superseded by SR 26-2") so a STORED assessment scoped to it
// still renders; it is simply never suggested for a new one. See ../sr26Provenance.
const REGION_FRAMEWORK_MAP: Record<OperatingRegion, FrameworkId[]> = {
  north_america: ['NIST_AI_RMF', 'SR_26_2', 'CRI_FS_AI_RMF'],
  canada: ['NIST_AI_RMF', 'ISO_42001', 'OSFI_E23'],
  eu: ['EU_AI_ACT', 'ISO_42001'],
  apac: ['ISO_42001', 'NIST_AI_RMF', 'MAS_FEAT', 'SG_AI_FRAMEWORK', 'APRA_CPG235', 'HKMA_ART'],
  latam: ['ISO_42001', 'NIST_AI_RMF'],
  mea: ['ISO_42001', 'NIST_AI_RMF'],
};

const INDUSTRY_FRAMEWORK_MAP: Record<string, FrameworkId[]> = {
  'Financial Services': ['SR_26_2', 'CRI_FS_AI_RMF'],
  'Banking': ['SR_26_2', 'CRI_FS_AI_RMF'],
  'Insurance': ['SR_26_2', 'NAIC_AI_BULLETIN', 'CRI_FS_AI_RMF'],
  'Healthcare': ['NIST_AI_RMF', 'ISO_42001'],
  'Government': ['NIST_AI_RMF'],
};

interface DraftState {
  organizationInfo: OrganizationInfo;
  responses: Record<string, AssessmentResponse>;
  currentStep: number;
}

// ============================================================================
// Constants
// ============================================================================

const INDUSTRIES = [
  'Financial Services',
  'Healthcare',
  'Insurance',
  'Retail',
  'Manufacturing',
  'Technology',
  'Government',
  'Energy & Utilities',
  'Telecommunications',
  'Other',
];

const COMPANY_SIZES = [
  '1-50 employees',
  '51-200 employees',
  '201-1000 employees',
  '1001-5000 employees',
  '5001-10000 employees',
  '10000+ employees',
];

const DOMAIN_ICONS: Record<string, IconName> = {
  'inventory-registry': 'rectangle-stack',
  'model-governance': 'cpu-chip',
  'risk-management': 'exclamation-triangle',
  'data-governance': 'circle-stack',
  'fairness-bias': 'scale',
  'transparency-explainability': 'eye',
  'security-safety': 'shield-check',
  'compliance-audit': 'clipboard-document-check',
  'finops-cost': 'currency-dollar',
  'human-oversight': 'user-group',
  'agentic-autonomy': 'cog-6-tooth',
  'multi-agent-governance': 'squares-plus',
  'incident-management': 'fire',
  'shadow-ai': 'eye-slash',
};

const SEVERITY_CONFIG: Record<Gap['severity'], { label: string; color: string; bgColor: string }> = {
  critical: { label: 'Critical', color: 'text-red-700', bgColor: 'bg-red-100' },
  high: { label: 'High', color: 'text-orange-700', bgColor: 'bg-orange-100' },
  medium: { label: 'Medium', color: 'text-amber-700', bgColor: 'bg-amber-100' },
  low: { label: 'Low', color: 'text-blue-700', bgColor: 'bg-blue-100' },
  // SLATE, deliberately. Not blue (which would read as a mild-but-graded `low`) and not
  // red (which would inflate a gap nobody graded into the most alarming band). Neutral is
  // the only honest colour for "not assessed" — the same choice ScorecardStrip makes for
  // its NOT ASSESSED verdict. `gapSeverity` explains when this value is produced.
  undetermined: { label: 'Undetermined', color: 'text-slate-600', bgColor: 'bg-slate-100' },
};

/** Hover text for the undetermined chip, so the chip is never a bare word. */
const UNDETERMINED_SEVERITY_TITLE =
  'Severity could not be derived: the question carries no usable weight, or it declares a '
  + 'framework this catalog cannot state a binding status for. Excluded from the '
  + 'critical/high/medium/low counts rather than defaulted into one of them.';

const EFFORT_CONFIG: Record<string, { label: string; color: string; bgColor: string }> = {
  low: { label: 'Low Effort', color: 'text-emerald-700', bgColor: 'bg-emerald-100' },
  medium: { label: 'Medium Effort', color: 'text-amber-700', bgColor: 'bg-amber-100' },
  high: { label: 'High Effort', color: 'text-red-700', bgColor: 'bg-red-100' },
  // REQUIRED, not optional: `Gap['effort']` includes `'undetermined'` and the gap row
  // dereferences `EFFORT_CONFIG[gap.effort].bgColor` directly. Without this entry that is
  // a runtime crash, and the only alternative — defaulting to 'Low Effort' — is the
  // reassuring fall-through the union exists to prevent.
  undetermined: { label: 'Effort Undetermined', color: 'text-slate-600', bgColor: 'bg-slate-100' },
};

const IMPACT_CONFIG: Record<string, { label: string; color: string; bgColor: string }> = {
  low: { label: 'Low Impact', color: 'text-blue-700', bgColor: 'bg-blue-100' },
  medium: { label: 'Medium Impact', color: 'text-amber-700', bgColor: 'bg-amber-100' },
  high: { label: 'High Impact', color: 'text-emerald-700', bgColor: 'bg-emerald-100' },
};

const STORAGE_KEY = 'governance-assessment-draft';

// ============================================================================
// Utility Functions
// ============================================================================

function getMaturityColor(level: MaturityLevel): string {
  const colors: Record<MaturityLevel, string> = {
    1: 'bg-rose-500',
    2: 'bg-orange-500',
    3: 'bg-amber-500',
    4: 'bg-blue-500',
    5: 'bg-emerald-500',
  };
  return colors[level];
}

function getMaturityBgColor(level: MaturityLevel): string {
  const colors: Record<MaturityLevel, string> = {
    1: 'bg-rose-100 text-rose-800',
    2: 'bg-orange-100 text-orange-800',
    3: 'bg-amber-100 text-amber-800',
    4: 'bg-blue-100 text-blue-800',
    5: 'bg-emerald-100 text-emerald-800',
  };
  return colors[level];
}

/**
 * True only if `value` carries every field the wizard dereferences without guarding.
 *
 * `JSON.parse` succeeding says nothing about shape, and this reader fed its result
 * straight into three `useState` initialisers. A draft written by an older build — or by
 * one of the repo's console seeders — can parse cleanly and still have `responses` as a
 * string or `organizationInfo.operatingRegions` absent, and the wizard reaches straight
 * in: `responses[q.id]`, `organizationInfo.selectedFrameworks.includes(...)`,
 * `organizationInfo.name.trim()`. Any of those throws inside the render tree, the
 * ErrorBoundary swallows the route, and its "Try again" re-reads the same bad
 * localStorage — the identical crash loop `useAssessmentState.isRenderableAssessmentResult`
 * was added to close for the RESULT key. Treating a malformed draft as absent degrades to
 * a fresh wizard instead.
 */
function isUsableDraft(value: unknown): value is DraftState {
  if (!value || typeof value !== 'object') return false;
  const d = value as Partial<DraftState>;
  const org = d.organizationInfo;
  if (!org || typeof org !== 'object') return false;
  if (typeof org.name !== 'string' || typeof org.industry !== 'string') return false;
  if (!Array.isArray(org.operatingRegions) || !Array.isArray(org.selectedFrameworks)) return false;
  if (!d.responses || typeof d.responses !== 'object' || Array.isArray(d.responses)) return false;
  if (typeof d.currentStep !== 'number' || !Number.isFinite(d.currentStep)) return false;
  // Every stored response must carry the fields the inputs read, or the control renders
  // against a value of the wrong kind.
  return Object.values(d.responses).every(
    (r) => r && typeof r === 'object' && typeof (r as AssessmentResponse).questionId === 'string',
  );
}

function loadDraft(): DraftState | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return null;
    const parsed: unknown = JSON.parse(saved);
    if (!isUsableDraft(parsed)) {
      console.warn('Discarding malformed assessment draft; starting a new assessment.');
      return null;
    }
    return parsed;
  } catch {
    // A parse failure is the same outcome as an absent draft: there is nothing usable to
    // resume. Returning null is the honest answer, not a defaulted empty draft that would
    // overwrite whatever is on disk on the next save.
  }
  return null;
}

function saveDraft(state: DraftState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage errors
  }
}

function clearDraft(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

// ============================================================================
// Result Computation (deterministic — derived from real responses / signals)
// ============================================================================

function filterDomainsByFramework(domains: GovernanceDomain[], selectedFrameworks: FrameworkId[]): GovernanceDomain[] {
  if (selectedFrameworks.length === 0) return domains;
  return domains.filter((domain) =>
    domain.regulatoryMappings.some((mapping) => selectedFrameworks.includes(mapping.framework))
  );
}

// ─────────────────────── Unmeasured-value presentation ───────────────────────
//
// One place that decides how "not assessed" looks, so no surface can style it green by
// accident. Slate and dashed for unmeasured (it is neither good news nor bad news), amber
// for a measured gap, and emerald reserved for a measured pass.

const NOT_ASSESSED_LABEL = 'Not assessed';
const NOT_ASSESSED_CHIP = 'bg-slate-50 text-slate-500 border border-dashed border-slate-300';
const NOT_ASSESSED_TEXT = 'text-slate-400';

/** Em dash, never `0` or `0%`, for a value that was never measured. */
const DASH = '—';

/**
 * Compact statement of what a score was computed from.
 *
 * Every score in this view is rendered with one of these beneath it, so "3.4" is never
 * shown without "9 of 14 domains". `governProgram`/`governanceSourceLiveness` established
 * the `ScoreBasis` shape; this is its one-line rendering.
 */
function basisLine(basis: AssessmentScoreBasis | undefined, unit: string): string {
  if (!basis) return `Basis not recorded for this stored result`;
  if (basis.fabricated) return `No ${unit} could be scored`;
  return `${basis.termsMeasured} of ${basis.termsTotal} ${unit} scored${
    basis.excluded.length > 0 ? `; ${basis.excluded.length} excluded as not assessed` : ''
  }`;
}

/**
 * Compute an assessment result deterministically from the user's recorded responses
 * (including any auto-populated signals). No Math.random — identical responses always
 * produce the identical score, so the value is stable across reloads.
 *
 * THE DEFECT THIS FIXES
 * ---------------------
 * The weighted average divided by `totalWeight`, the sum of EVERY in-scope domain's
 * weight, while the numerator summed `da.maturityScore * weight` over domains whose score
 * was a hard-coded `1` because nobody had answered them. So an unanswered domain was not
 * skipped, as the old comment claimed — it contributed a full-weight Level 1 to the
 * numerator and its full weight to the denominator.
 *
 * That is reachable in one click: the wizard's "View as" stakeholder filter runs
 * `filterByStakeholder`, which keeps only the domains that view prioritises, so a Board
 * run visits a subset of the fourteen and `canProceed` only ever demanded answers for
 * those. The other domains then arrived at the results dashboard graded "Level 1 —
 * ad-hoc, undocumented processes" in rose, with "0% compliant" on a rose bar and "0 gaps
 * identified" in emerald, all from zero answers.
 *
 * The house rule is that an unmeasured term is excluded from the numerator AND the
 * denominator. `blendDomainScores` does that and returns the basis, which is persisted
 * with the result so the shrinking denominator travels with the number.
 */
function computeAssessmentResult(
  organizationInfo: OrganizationInfo,
  responses: Record<string, AssessmentResponse>,
): AssessmentResult {
  const domainsToAssess = filterDomainsByFramework(GOVERNANCE_DOMAINS, organizationInfo.selectedFrameworks);

  const domainAssessments: DomainAssessment[] = domainsToAssess.map((domain) => {
    // Use ONLY the user's real answers / auto-populated signals for this domain.
    const domainResponses: AssessmentResponse[] = domain.questions
      .map((q) => responses[q.id])
      .filter((r): r is AssessmentResponse => r !== undefined);

    return {
      domainId: domain.id,
      responses: domainResponses,
      maturityScore: calculateDomainMaturity(domainResponses, domain),
      complianceScore: calculateComplianceScore(domainResponses, domain),
      gaps: identifyGaps(domainResponses, domain),
      answerBasis: countDomainAnswers(domainResponses, domain),
    };
  });

  const domainName = (i: number) => domainsToAssess[i]?.name ?? domainAssessments[i].domainId;

  const maturity = blendDomainScores(
    domainAssessments.map((da, i) => ({
      name: domainName(i),
      value: da.maturityScore,
      weight: domainsToAssess[i].weight,
    })),
  );
  const compliance = blendDomainScores(
    domainAssessments.map((da, i) => ({
      name: domainName(i),
      value: da.complianceScore,
      weight: domainsToAssess[i].weight,
    })),
  );

  const allGaps = domainAssessments.flatMap((da) => da.gaps);
  const now = new Date().toISOString();

  const result: AssessmentResult = {
    id: `assessment-${Date.now()}`,
    name: 'AI Governance Assessment',
    createdAt: now,
    updatedAt: now,
    assessor: 'current-user',
    organization: organizationInfo.name || 'Organization',
    domainAssessments,
    overallMaturity: maturity.score,
    // Rounded only when there is something to round. `Math.round(null)` is 0, which is
    // exactly the coercion this change exists to remove.
    overallCompliance: compliance.score === null ? null : Math.round(compliance.score),
    maturityBasis: maturity.basis,
    complianceBasis: compliance.basis,
    answerBasis: sumAnswerBases(
      domainAssessments.map((da) => da.answerBasis).filter((b): b is DomainAnswerBasis => b !== undefined),
    ),
    totalGaps: allGaps.length,
    criticalGaps: allGaps.filter((g) => g.severity === 'critical').length,
    // Carried BESIDE criticalGaps, not folded into it. With `gapSeverity` able to return
    // 'undetermined', `criticalGaps` became a floor rather than a total, and a renderer
    // printing "0 critical" over a register of ungraded gaps would read as an all-clear.
    undeterminedSeverityGaps: allGaps.filter((g) => g.severity === 'undetermined').length,
    recommendations: [],
  };

  // Recommendations read the finished scores (including the nulls), so they are generated
  // last rather than off a zeroed placeholder result.
  return { ...result, recommendations: generateRecommendations(result) };
}

// ============================================================================
// Sub-Components
// ============================================================================

interface ProgressBarProps {
  currentStep: number;
  totalSteps: number;
}

function ProgressBar({ currentStep, totalSteps }: ProgressBarProps) {
  // `0 / 0` is NaN, which reaches `width: NaN%` and renders no bar and "NaN% Complete".
  // Reachable whenever the framework selection maps to no domain — see the HKMA ART note
  // on `canProceed`. Zero steps is honestly 0% complete, not an unrepresentable number.
  const percentage = totalSteps > 0 ? Math.round((currentStep / totalSteps) * 100) : 0;

  return (
    <div className="mb-6">
      <div className="flex justify-between text-sm text-gray-600 mb-2">
        <span>
          Step {currentStep + 1} of {totalSteps + 1}
        </span>
        <span>{percentage}% Complete</span>
      </div>
      <div className="h-2 bg-gray-200 rounded-full overflow-hidden">
        <div
          className="h-full bg-blue-600 transition-all duration-300"
          style={{ width: `${percentage}%` }}
        />
      </div>
    </div>
  );
}

interface MaturityRadioProps {
  question: AssessmentQuestion;
  value: number | undefined;
  onChange: (value: number) => void;
}

function MaturityRadio({ question, value, onChange }: MaturityRadioProps) {
  return (
    <div className="space-y-2">
      {([1, 2, 3, 4, 5] as MaturityLevel[]).map((level) => {
        const maturityInfo = MATURITY_LEVELS[level];
        const description = question.maturityMapping?.[level] || maturityInfo.description;
        const isSelected = value === level;

        return (
          <label
            key={level}
            className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
              isSelected
                ? 'border-blue-500 bg-blue-50'
                : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
            }`}
          >
            <input
              type="radio"
              name={question.id}
              value={level}
              checked={isSelected}
              onChange={() => onChange(level)}
              className="mt-1 w-4 h-4 text-blue-600"
            />
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${getMaturityBgColor(
                    level
                  )}`}
                >
                  {level} - {maturityInfo.label}
                </span>
              </div>
              <p className="mt-1 text-sm text-gray-600">{description}</p>
            </div>
          </label>
        );
      })}
    </div>
  );
}

interface BooleanToggleProps {
  question: AssessmentQuestion;
  value: boolean | undefined;
  onChange: (value: boolean) => void;
}

function BooleanToggle({ question, value, onChange }: BooleanToggleProps) {
  return (
    <div className="flex gap-4">
      <label
        className={`flex-1 flex items-center justify-center gap-2 p-4 rounded-lg border cursor-pointer transition-colors ${
          value === true
            ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
            : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
        }`}
      >
        <input
          type="radio"
          name={question.id}
          checked={value === true}
          onChange={() => onChange(true)}
          className="sr-only"
        />
        <Icon name="check-circle" className="w-5 h-5" />
        <span className="font-medium">Yes</span>
      </label>
      <label
        className={`flex-1 flex items-center justify-center gap-2 p-4 rounded-lg border cursor-pointer transition-colors ${
          value === false
            ? 'border-rose-500 bg-rose-50 text-rose-800'
            : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
        }`}
      >
        <input
          type="radio"
          name={question.id}
          checked={value === false}
          onChange={() => onChange(false)}
          className="sr-only"
        />
        <Icon name="x-circle" className="w-5 h-5" />
        <span className="font-medium">No</span>
      </label>
    </div>
  );
}

interface MultiSelectInputProps {
  question: AssessmentQuestion;
  value: string[] | undefined;
  onChange: (value: string[]) => void;
}

function MultiSelectInput({ question, value = [], onChange }: MultiSelectInputProps) {
  const handleToggle = (option: string) => {
    if (value.includes(option)) {
      onChange(value.filter((v) => v !== option));
    } else {
      onChange([...value, option]);
    }
  };

  return (
    <div className="space-y-2">
      {question.options?.map((option) => {
        const isSelected = value.includes(option);
        return (
          <label
            key={option}
            className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
              isSelected
                ? 'border-blue-500 bg-blue-50'
                : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
            }`}
          >
            <input
              type="checkbox"
              checked={isSelected}
              onChange={() => handleToggle(option)}
              className="w-4 h-4 text-blue-600 rounded"
            />
            <span className="text-sm text-gray-900">{option}</span>
          </label>
        );
      })}
    </div>
  );
}

interface SingleSelectInputProps {
  question: AssessmentQuestion;
  value: string[] | undefined;
  onChange: (value: string[]) => void;
}

function SingleSelectInput({ question, value, onChange }: SingleSelectInputProps) {
  const selectedValue = value?.[0] || '';
  return (
    <div className="space-y-2">
      {question.options?.map((option) => {
        const isSelected = selectedValue === option;
        return (
          <label
            key={option}
            className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
              isSelected
                ? 'border-blue-500 bg-blue-50'
                : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
            }`}
          >
            <input
              type="radio"
              name={question.id}
              checked={isSelected}
              onChange={() => onChange([option])}
              className="w-4 h-4 text-blue-600"
            />
            <span className="text-sm text-gray-900">{option}</span>
          </label>
        );
      })}
    </div>
  );
}

interface RadarChartProps {
  /**
   * `score: null` means the domain was NOT ASSESSED.
   *
   * It is kept in the array rather than filtered out by the caller so the chart still
   * shows every in-scope domain on its axis — a missing axis would understate the scope
   * of the assessment. It is excluded from the polygon and gets no dot: a dot at radius 0
   * is indistinguishable from a measured Level 1, which is the whole defect in one pixel.
   */
  data: { domain: string; score: number | null }[];
}

function RadarChart({ data }: RadarChartProps) {
  const size = 300;
  const center = size / 2;
  const maxRadius = (size - 60) / 2;
  const levels = 5;

  // Calculate points for the radar
  const angleStep = (2 * Math.PI) / data.length;

  const getPoint = (index: number, value: number) => {
    const angle = angleStep * index - Math.PI / 2;
    const radius = (value / 5) * maxRadius;
    return {
      x: center + radius * Math.cos(angle),
      y: center + radius * Math.sin(angle),
    };
  };

  // Generate level circles
  const levelCircles = Array.from({ length: levels }, (_, i) => {
    const radius = ((i + 1) / levels) * maxRadius;
    return (
      <circle
        key={i}
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke="#e5e7eb"
        strokeWidth="1"
      />
    );
  });

  // Generate axis lines. A not-assessed axis is dashed and slate, so the shape of the
  // chart itself says which domains contributed.
  const axisLines = data.map((d, i) => {
    const point = getPoint(i, 5);
    return (
      <line
        key={i}
        x1={center}
        y1={center}
        x2={point.x}
        y2={point.y}
        stroke={d.score === null ? '#cbd5e1' : '#e5e7eb'}
        strokeWidth="1"
        strokeDasharray={d.score === null ? '3 3' : undefined}
      />
    );
  });

  // Generate data polygon over the MEASURED axes only.
  //
  // A null score used to reach `getPoint(i, null)`, where `(null / 5) * maxRadius` is 0,
  // so every unassessed domain pulled a polygon vertex to the centre — visually identical
  // to a domain measured below Level 1, which does not exist on this ladder.
  const measured = data
    .map((d, i) => ({ d, i }))
    .filter((e): e is { d: { domain: string; score: number }; i: number } => e.d.score !== null);
  const polygonPoints = measured
    .map(({ d, i }) => {
      const point = getPoint(i, d.score);
      return `${point.x},${point.y}`;
    })
    .join(' ');

  // Generate labels
  const labels = data.map((d, i) => {
    const point = getPoint(i, 5.8);
    const textAnchor =
      Math.abs(point.x - center) < 10
        ? 'middle'
        : point.x > center
        ? 'start'
        : 'end';
    return (
      <text
        key={i}
        x={point.x}
        y={point.y}
        textAnchor={textAnchor}
        dominantBaseline="middle"
        className={d.score === null ? 'text-xs fill-slate-400' : 'text-xs fill-gray-600'}
        style={{ fontSize: '10px' }}
      >
        {d.domain.length > 15 ? d.domain.slice(0, 15) + '...' : d.domain}
      </text>
    );
  });

  // Score dots for measured axes only.
  const scoreDots = measured.map(({ d, i }) => {
    const point = getPoint(i, d.score);
    return (
      <circle
        key={i}
        cx={point.x}
        cy={point.y}
        r={4}
        fill="#3b82f6"
        stroke="#ffffff"
        strokeWidth="2"
      />
    );
  });

  const unmeasuredCount = data.length - measured.length;

  return (
    <div className="flex flex-col items-center">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        {levelCircles}
        {axisLines}
        {/* A polygon needs three vertices. With fewer, the fill is meaningless and the
            dots alone are the honest rendering — two measured domains do not describe a
            shape. */}
        {measured.length >= 3 && (
          <polygon
            points={polygonPoints}
            fill="rgba(59, 130, 246, 0.2)"
            stroke="#3b82f6"
            strokeWidth="2"
          />
        )}
        {scoreDots}
        {labels}
      </svg>
      <p className="mt-1 text-xs text-slate-500">
        {measured.length} of {data.length} domains plotted
        {unmeasuredCount > 0 && (
          <span className={NOT_ASSESSED_TEXT}> · {unmeasuredCount} not assessed (dashed axes)</span>
        )}
      </p>
    </div>
  );
}

interface DomainCardProps {
  domain: GovernanceDomain;
  assessment: DomainAssessment;
}

function DomainCard({ domain, assessment }: DomainCardProps) {
  const maturity = assessment.maturityScore;
  const compliance = assessment.complianceScore;
  const basis = assessment.answerBasis;
  // A domain is "assessed" only if something was answered. The response array is the
  // authority rather than the score, so a domain with answers but no maturity question
  // still reports its compliance instead of being written off wholesale.
  const answered = assessment.responses.length;
  const notAssessed = answered === 0;

  return (
    <div
      className={`bg-white rounded-lg p-4 hover:shadow-md transition-shadow ${
        notAssessed ? 'border border-dashed border-slate-300' : 'border border-gray-200'
      }`}
    >
      <div className="flex items-start gap-3">
        <div className={`p-2 rounded-lg ${notAssessed ? 'bg-slate-50' : 'bg-gray-100'}`}>
          <Icon
            name={DOMAIN_ICONS[domain.id] || 'cube'}
            className={`w-5 h-5 ${notAssessed ? 'text-slate-400' : 'text-gray-700'}`}
          />
        </div>
        <div className="flex-1 min-w-0">
          <h4 className={`font-medium truncate ${notAssessed ? 'text-slate-500' : 'text-gray-900'}`}>
            {domain.name}
          </h4>
          <p className="text-sm text-gray-500 truncate">{domain.avaModule}</p>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {/* Maturity Badge. `MATURITY_LEVELS[null]` is undefined and the old code
            dereferenced `.label` off it, so the null arm is explicit and first. */}
        <div className="flex items-center justify-between">
          <span className="text-sm text-gray-600">Maturity</span>
          {maturity === null ? (
            <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${NOT_ASSESSED_CHIP}`}>
              {NOT_ASSESSED_LABEL}
            </span>
          ) : (
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${getMaturityBgColor(maturity)}`}
            >
              Level {maturity} - {MATURITY_LEVELS[maturity].label}
            </span>
          )}
        </div>

        {/* Compliance Score */}
        <div className="flex items-center justify-between">
          <span className="text-sm text-gray-600">Compliance</span>
          <span className={`text-sm font-medium ${compliance === null ? NOT_ASSESSED_TEXT : 'text-gray-900'}`}>
            {compliance === null ? DASH : `${compliance}%`}
          </span>
        </div>

        {/* Compliance Bar. An unmeasured score gets an empty slate track rather than a
            zero-width rose bar, which read as "measured 0%". */}
        <div className={`h-2 rounded-full overflow-hidden ${compliance === null ? 'bg-slate-100' : 'bg-gray-200'}`}>
          {compliance !== null && (
            <div
              className={`h-full transition-all ${
                compliance >= 80 ? 'bg-emerald-500' : compliance >= 60 ? 'bg-amber-500' : 'bg-rose-500'
              }`}
              style={{ width: `${compliance}%` }}
            />
          )}
        </div>

        {/* Gap Count.
            `gaps.length === 0` used to be emerald unconditionally, so a domain nobody
            opened printed "0 identified" in green — the reassuring arm of the chain was
            also its fall-through. Zero gaps is only good news when something was
            answered; otherwise it is slate and says so. */}
        <div className="flex items-center justify-between">
          <span className="text-sm text-gray-600">Gaps</span>
          <span
            className={`text-sm font-medium ${
              notAssessed
                ? NOT_ASSESSED_TEXT
                : assessment.gaps.length === 0
                  ? 'text-emerald-600'
                  : assessment.gaps.length <= 2
                    ? 'text-amber-600'
                    : 'text-rose-600'
            }`}
          >
            {notAssessed ? `${DASH} not assessed` : `${assessment.gaps.length} identified`}
          </span>
        </div>

        {/* The basis. Shown always, so "Level 4" is never read without knowing it came
            from two of eight questions. */}
        {basis && (
          <p className="text-xs text-slate-500 pt-1 border-t border-slate-100">
            {basis.questionsAnswered} of {basis.questionsTotal} questions answered
            {basis.answeredByAuto > 0 && ` · ${basis.answeredByAuto} pre-filled by AVA`}
          </p>
        )}
      </div>
    </div>
  );
}

interface GapRowProps {
  gap: Gap;
  domain: GovernanceDomain | undefined;
  question: AssessmentQuestion | undefined;
  isExpanded: boolean;
  onToggle: () => void;
}

function GapRow({ gap, domain, question, isExpanded, onToggle }: GapRowProps) {
  const severityConfig = SEVERITY_CONFIG[gap.severity];

  return (
    <>
      <tr
        className="hover:bg-gray-50 cursor-pointer"
        onClick={onToggle}
      >
        <td className="px-4 py-3">
          <div className="flex items-center gap-2">
            <Icon
              name={isExpanded ? 'chevron-down' : 'chevron-right'}
              className="w-4 h-4 text-gray-400"
            />
            <span className="text-sm text-gray-900">{domain?.name || gap.domainId}</span>
          </div>
        </td>
        <td className="px-4 py-3 text-sm text-gray-600 max-w-xs truncate">
          {question?.text || gap.questionId}
        </td>
        <td className="px-4 py-3 text-sm text-gray-600">{gap.currentState}</td>
        <td className="px-4 py-3 text-sm text-gray-600">{gap.targetState}</td>
        <td className="px-4 py-3">
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${severityConfig.bgColor} ${severityConfig.color}`}
            title={gap.severity === 'undetermined' ? UNDETERMINED_SEVERITY_TITLE : undefined}
          >
            {severityConfig.label}
          </span>
        </td>
        <td className="px-4 py-3 text-sm text-gray-600">{gap.timeline}</td>
      </tr>
      {isExpanded && (
        <tr className="bg-gray-50">
          <td colSpan={6} className="px-4 py-4">
            <div className="pl-6 space-y-3">
              <div>
                <h5 className="text-sm font-medium text-gray-900">Remediation</h5>
                <p className="mt-1 text-sm text-gray-600">{gap.remediation}</p>
              </div>
              {gap.regulatoryRisk && (
                <div>
                  <h5 className="text-sm font-medium text-gray-900">Regulatory Reference</h5>
                  <p className="mt-1 text-sm text-gray-600">{gap.regulatoryRisk}</p>
                </div>
              )}
              <div className="flex items-center gap-4">
                <span className="text-sm text-gray-500">Effort:</span>
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                    EFFORT_CONFIG[gap.effort].bgColor
                  } ${EFFORT_CONFIG[gap.effort].color}`}
                >
                  {EFFORT_CONFIG[gap.effort].label}
                </span>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

interface RecommendationCardProps {
  recommendation: Recommendation;
  isExpanded: boolean;
  onToggle: () => void;
}

function RecommendationCard({ recommendation, isExpanded, onToggle }: RecommendationCardProps) {
  const effortConfig = EFFORT_CONFIG[recommendation.effort];
  const impactConfig = IMPACT_CONFIG[recommendation.impact];

  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
      <button
        onClick={onToggle}
        className="w-full px-4 py-4 flex items-start gap-4 text-left hover:bg-gray-50 transition-colors"
      >
        <div
          className={`flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-white font-medium ${
            recommendation.priority === 1
              ? 'bg-rose-500'
              : recommendation.priority === 2
              ? 'bg-amber-500'
              : 'bg-blue-500'
          }`}
        >
          {recommendation.priority}
        </div>
        <div className="flex-1 min-w-0">
          <h4 className="font-medium text-gray-900">{recommendation.title}</h4>
          <p className="mt-1 text-sm text-gray-600">{recommendation.description}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${effortConfig.bgColor} ${effortConfig.color}`}
            >
              {effortConfig.label}
            </span>
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${impactConfig.bgColor} ${impactConfig.color}`}
            >
              {impactConfig.label}
            </span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-700">
              <Icon name="clock" className="w-3 h-3" />
              {recommendation.timeline}
            </span>
          </div>
        </div>
        <Icon
          name={isExpanded ? 'chevron-up' : 'chevron-down'}
          className="w-5 h-5 text-gray-400"
        />
      </button>
      {isExpanded && (
        <div className="px-4 pb-4 border-t border-gray-100 pt-4">
          <div className="pl-12 space-y-3">
            <div>
              <h5 className="text-sm font-medium text-gray-900">Affected Domains</h5>
              <div className="mt-1 flex flex-wrap gap-2">
                {recommendation.domains.map((domainId) => {
                  const domain = GOVERNANCE_DOMAINS.find((d) => d.id === domainId);
                  return (
                    <span
                      key={domainId}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded bg-gray-100 text-xs text-gray-700"
                    >
                      <Icon
                        name={DOMAIN_ICONS[domainId] || 'cube'}
                        className="w-3 h-3"
                      />
                      {domain?.name || domainId}
                    </span>
                  );
                })}
              </div>
            </div>
            {recommendation.regulatoryBenefit && recommendation.regulatoryBenefit.length > 0 && (
              <div>
                <h5 className="text-sm font-medium text-gray-900">Regulatory Benefits</h5>
                <ul className="mt-1 space-y-1">
                  {recommendation.regulatoryBenefit.map((benefit, i) => (
                    <li key={i} className="text-sm text-gray-600 flex items-start gap-2">
                      <Icon name="check" className="w-4 h-4 text-emerald-500 flex-shrink-0 mt-0.5" />
                      {benefit}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Main Views
// ============================================================================

interface WizardViewProps {
  organizationInfo: OrganizationInfo;
  responses: Record<string, AssessmentResponse>;
  currentStep: number;
  onOrganizationChange: (info: OrganizationInfo) => void;
  onResponseChange: (questionId: string, value: number | boolean | string[], notes?: string) => void;
  onStepChange: (step: number) => void;
  onComplete: () => void;
  onSaveDraft: () => void;
  autoPopulateSignals?: AutoPopulateSignal[];
  /** Questions an auto-populate rule covers but could not answer, with the reason. */
  absentSignals?: AbsentSignal[];
  moduleStatuses?: ModuleStatus[];
  /** Suggested frameworks, offered for the user to tick. Never applied automatically. */
  suggestedFromData?: FrameworkId[];
  onAutoPopulate?: () => void;
  isAutoPopulating?: boolean;
}

function WizardView({
  organizationInfo,
  responses,
  currentStep,
  onOrganizationChange,
  onResponseChange,
  onStepChange,
  onComplete,
  onSaveDraft,
  autoPopulateSignals,
  absentSignals,
  moduleStatuses,
  suggestedFromData,
  onAutoPopulate,
  isAutoPopulating,
}: WizardViewProps) {
  const [stakeholderFilter, setStakeholderFilter] = useState<StakeholderRole | 'all'>('all');

  const filteredDomains = useMemo(() => {
    let domains = filterDomainsByFramework(GOVERNANCE_DOMAINS, organizationInfo.selectedFrameworks);
    if (stakeholderFilter !== 'all') {
      domains = filterByStakeholder(domains, stakeholderFilter);
    }
    return domains;
  }, [organizationInfo.selectedFrameworks, stakeholderFilter]);

  const absentById = useMemo(() => {
    const map = new Map<string, AbsentSignal>();
    for (const a of absentSignals ?? []) if (!map.has(a.questionId)) map.set(a.questionId, a);
    return map;
  }, [absentSignals]);

  const getFilteredQuestions = useCallback((domain: GovernanceDomain) => {
    if (stakeholderFilter === 'all') return domain.questions;
    return getQuestionsForStakeholder(domain, stakeholderFilter);
  }, [stakeholderFilter]);

  const totalSteps = filteredDomains.length; // 0 = org info, 1-N = filtered domains
  const currentDomain = currentStep > 0 ? filteredDomains[currentStep - 1] : null;

  const canProceed = useMemo(() => {
    if (currentStep === 0) {
      // `totalSteps === 0` means the framework selection maps to no domain, so "Continue"
      // would have gone straight to onComplete and persisted an assessment scored over
      // nothing. Reachable today by selecting only HKMA ART. The org-info requirements
      // are unchanged.
      if (totalSteps === 0) return false;
      return organizationInfo.name.trim() !== '' && organizationInfo.industry !== '';
    }
    if (currentDomain) {
      const questions = getFilteredQuestions(currentDomain);
      return questions.every((q) => {
        const response = responses[q.id];
        if (response === undefined) return false;
        if (q.type === 'multi-select' || q.type === 'single-select') {
          return Array.isArray(response.value) && response.value.length > 0 && response.value[0] !== '';
        }
        return response.value !== undefined;
      });
    }
    return true;
  }, [currentStep, totalSteps, organizationInfo, currentDomain, responses, getFilteredQuestions]);

  const handleFrameworkToggle = (frameworkId: FrameworkId) => {
    const current = organizationInfo.selectedFrameworks;
    const updated = current.includes(frameworkId)
      ? current.filter((f) => f !== frameworkId)
      : [...current, frameworkId];
    onOrganizationChange({ ...organizationInfo, selectedFrameworks: updated });
  };

  const handleRegionToggle = (regionId: OperatingRegion) => {
    const current = organizationInfo.operatingRegions;
    const updated = current.includes(regionId)
      ? current.filter((r) => r !== regionId)
      : [...current, regionId];
    onOrganizationChange({ ...organizationInfo, operatingRegions: updated });
  };

  const suggestedFrameworks = useMemo(() => {
    const suggestions = new Set<FrameworkId>();

    // Add frameworks based on operating regions
    organizationInfo.operatingRegions.forEach((region) => {
      REGION_FRAMEWORK_MAP[region]?.forEach((fw) => suggestions.add(fw));
    });

    // Add frameworks based on industry
    const industryFrameworks = INDUSTRY_FRAMEWORK_MAP[organizationInfo.industry];
    if (industryFrameworks) {
      industryFrameworks.forEach((fw) => suggestions.add(fw));
    }

    // Frameworks the Plan-module profile suggests. These used to be MERGED STRAIGHT INTO
    // `selectedFrameworks` by handleAutoPopulate, so AVA silently chose the frameworks a
    // finished assessment then reported as its own scope. They are suggestions here, in
    // the amber panel that already exists for exactly this, and the user ticks them.
    (suggestedFromData ?? []).forEach((fw) => suggestions.add(fw));

    return Array.from(suggestions);
  }, [organizationInfo.operatingRegions, organizationInfo.industry, suggestedFromData]);

  const handleApplySuggestions = () => {
    const merged = new Set([...organizationInfo.selectedFrameworks, ...suggestedFrameworks]);
    onOrganizationChange({ ...organizationInfo, selectedFrameworks: Array.from(merged) });
  };

  const handleNext = () => {
    if (currentStep < totalSteps) {
      onStepChange(currentStep + 1);
    } else {
      onComplete();
    }
  };

  const handlePrevious = () => {
    if (currentStep > 0) {
      onStepChange(currentStep - 1);
    }
  };

  return (
    <div className="max-w-3xl mx-auto">
      <ProgressBar currentStep={currentStep} totalSteps={totalSteps} />

      {currentStep === 0 ? (
        // Organization Info Step
        <div className="bg-white border border-gray-200 rounded-lg p-6">
          <div className="flex items-center gap-3 mb-6">
            <div className="p-2 rounded-lg bg-blue-100">
              <Icon name="building-office" className="w-6 h-6 text-blue-700" />
            </div>
            <div>
              <h2 className="text-xl font-semibold text-gray-900">Organization Information</h2>
              <p className="text-sm text-gray-500">Tell us about your organization</p>
            </div>
          </div>

          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Organization Name <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={organizationInfo.name}
                onChange={(e) =>
                  onOrganizationChange({ ...organizationInfo, name: e.target.value })
                }
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                placeholder="Enter organization name"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Industry <span className="text-red-500">*</span>
              </label>
              <select
                value={organizationInfo.industry}
                onChange={(e) =>
                  onOrganizationChange({ ...organizationInfo, industry: e.target.value })
                }
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              >
                <option value="">Select industry</option>
                {INDUSTRIES.map((industry) => (
                  <option key={industry} value={industry}>
                    {industry}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Organization Size
              </label>
              <select
                value={organizationInfo.size}
                onChange={(e) =>
                  onOrganizationChange({ ...organizationInfo, size: e.target.value })
                }
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              >
                <option value="">Select size</option>
                {COMPANY_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </div>

            {/* Operating Regions */}
            <div className="pt-4 border-t border-gray-200">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Operating Regions
              </label>
              <p className="text-sm text-gray-500 mb-3">
                Select where your organization operates. This helps recommend applicable frameworks.
              </p>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
                {OPERATING_REGIONS.map((region) => {
                  const isSelected = organizationInfo.operatingRegions.includes(region.id);
                  return (
                    <label
                      key={region.id}
                      className={`flex items-center gap-2 p-2 rounded-lg border cursor-pointer transition-colors ${
                        isSelected
                          ? 'border-blue-500 bg-blue-50'
                          : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => handleRegionToggle(region.id)}
                        className="w-4 h-4 text-blue-600 rounded"
                      />
                      <div>
                        <span className="text-sm font-medium text-gray-900">{region.name}</span>
                        <p className="text-xs text-gray-500">{region.description}</p>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* Auto-Populate from AVA Modules */}
            <div className="pt-4 border-t border-gray-200">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Inherit Progress from AVA
              </label>
              <p className="text-sm text-gray-500 mb-3">
                Auto-populate assessment based on your existing work in Plan, Build, Secure, and Operate modules.
              </p>

              {/* Module Status Cards.
                  `connected: dataPoints > 0` could not distinguish a dead endpoint from a
                  healthy read of an empty estate — both rendered the same grey "Not
                  connected". The state is now a tri-state computed in
                  assessmentSignalDerive with no fall-through arm, and a failed read names
                  the endpoint and the error instead of disappearing into a `catch {}`. */}
              {moduleStatuses && moduleStatuses.length > 0 && (
                <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mb-4">
                  {moduleStatuses.map((status) => {
                    const style =
                      status.state === 'measured'
                        ? { box: 'border-emerald-200 bg-emerald-50', dot: 'bg-emerald-500' }
                        : status.state === 'failed'
                          ? { box: 'border-rose-200 bg-rose-50', dot: 'bg-rose-500' }
                          : status.state === 'seeded'
                            ? { box: 'border-amber-200 bg-amber-50', dot: 'bg-amber-500' }
                            : { box: 'border-dashed border-slate-300 bg-slate-50', dot: 'bg-slate-300' };
                    const detail =
                      status.state === 'failed'
                        ? `${status.readsAttempted - status.readsAnswered} of ${status.readsAttempted} reads failed`
                        : status.state === 'seeded'
                          ? 'answered, but not live'
                          : status.dataPoints === null
                            ? 'nothing measured'
                            : `${status.dataPoints.toLocaleString()} data points`;
                    return (
                      <div
                        key={status.module}
                        className={`p-2 rounded-lg border ${style.box}`}
                        title={status.failures.map((f) => `${f.label}: ${f.error}`).join('\n') || undefined}
                      >
                        <div className="flex items-center gap-1.5">
                          <div className={`w-2 h-2 rounded-full ${style.dot}`} />
                          <span className="text-xs font-medium text-gray-700">{status.module}</span>
                        </div>
                        <p className="text-xs text-gray-500 mt-0.5">{detail}</p>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Named read failures. A partial outage is specific rather than a grey dot. */}
              {moduleStatuses && moduleStatuses.some((m) => m.failures.length > 0) && (
                <div className="mb-4 p-3 bg-rose-50 border border-rose-200 rounded-lg">
                  <div className="flex items-start gap-2">
                    <Icon name="exclamation-triangle" className="w-5 h-5 text-rose-600 flex-shrink-0 mt-0.5" />
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-rose-800">
                        Some reads failed, so the questions they cover are left unanswered
                      </p>
                      <ul className="mt-1 space-y-0.5">
                        {moduleStatuses
                          .flatMap((m) => m.failures)
                          .map((f) => (
                            <li key={f.label} className="text-xs text-rose-700 break-words">
                              <span className="font-mono">{f.label}</span> — {f.error}
                            </li>
                          ))}
                      </ul>
                    </div>
                  </div>
                </div>
              )}

              {/* Auto-Populate Signals Summary.
                  Now states its own basis: how many questions were pre-filled out of how
                  many a rule covers, and how many were deliberately left blank. "12
                  questions can be pre-filled" on its own hid the fact that five more were
                  covered by a rule that declined to answer. */}
              {autoPopulateSignals && (autoPopulateSignals.length > 0 || absentById.size > 0) && (
                <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 rounded-lg">
                  <div className="flex items-start gap-2">
                    <Icon name="sparkles" className="w-5 h-5 text-emerald-600 flex-shrink-0 mt-0.5" />
                    <div className="flex-1">
                      <p className="text-sm font-medium text-emerald-800">
                        {autoPopulateSignals.length} of {autoPopulateSignals.length + absentById.size}{' '}
                        covered questions pre-filled from measured data
                      </p>
                      {autoPopulateSignals.length > 0 && (
                        <p className="text-sm text-emerald-700 mt-0.5">
                          Measured in{' '}
                          {[...new Set(autoPopulateSignals.map((s) => s.source.split(' > ')[0]))].join(', ')}
                        </p>
                      )}
                      {absentById.size > 0 && (
                        <p className="text-sm text-amber-700 mt-0.5">
                          {absentById.size} left blank on purpose — each says why on the question itself.
                          An unmeasured input is not pre-filled with a low or neutral answer.
                        </p>
                      )}
                      <div className="mt-2 flex flex-wrap gap-1">
                        {autoPopulateSignals.slice(0, 6).map((signal) => (
                          <span
                            key={signal.questionId}
                            title={signal.basis}
                            className={`inline-flex items-center px-2 py-0.5 rounded text-xs ${
                              signal.confidence === 'high'
                                ? 'bg-emerald-100 text-emerald-700'
                                : signal.confidence === 'medium'
                                  ? 'bg-amber-100 text-amber-700'
                                  : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {signal.source.split(' > ')[1] || signal.source}
                          </span>
                        ))}
                        {autoPopulateSignals.length > 6 && (
                          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs bg-gray-100 text-gray-600">
                            +{autoPopulateSignals.length - 6} more
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={onAutoPopulate}
                disabled={isAutoPopulating}
                className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg font-medium transition-colors ${
                  isAutoPopulating
                    ? 'bg-gray-100 text-gray-400 cursor-not-allowed'
                    : 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white hover:from-emerald-600 hover:to-teal-600'
                }`}
              >
                {isAutoPopulating ? (
                  <>
                    <Icon name="arrow-path" className="w-4 h-4 animate-spin" />
                    Scanning AVA modules...
                  </>
                ) : autoPopulateSignals && autoPopulateSignals.length > 0 ? (
                  <>
                    <Icon name="arrow-path" className="w-4 h-4" />
                    Refresh from AVA
                  </>
                ) : (
                  <>
                    <Icon name="sparkles" className="w-4 h-4" />
                    Auto-Populate from AVA Modules
                  </>
                )}
              </button>
            </div>

            {/* Framework Selection */}
            <div className="pt-4 border-t border-gray-200">
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Applicable Regulatory Frameworks
              </label>

              {/* Suggested Frameworks Banner */}
              {suggestedFrameworks.length > 0 && (
                <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                  <div className="flex items-start gap-2">
                    <Icon name="light-bulb" className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                    <div className="flex-1">
                      <p className="text-sm font-medium text-amber-800">Recommended Frameworks</p>
                      <p className="text-sm text-amber-700 mt-0.5">
                        Based on your region{organizationInfo.operatingRegions.length > 0 ? 's' : ''} and industry:
                      </p>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {suggestedFrameworks.map((fwId) => {
                          const fw = REGULATORY_FRAMEWORKS.find((f) => f.id === fwId);
                          const isAlreadySelected = organizationInfo.selectedFrameworks.includes(fwId);
                          return (
                            <span
                              key={fwId}
                              className={`inline-flex items-center px-2 py-0.5 rounded text-xs ${
                                isAlreadySelected
                                  ? 'bg-emerald-100 text-emerald-700'
                                  : 'bg-amber-100 text-amber-700'
                              }`}
                            >
                              {fw?.shortName || fwId.replace(/_/g, ' ')}
                              {isAlreadySelected && (
                                <Icon name="check" className="w-3 h-3 ml-1" />
                              )}
                            </span>
                          );
                        })}
                      </div>
                      {suggestedFrameworks.some((fw) => !organizationInfo.selectedFrameworks.includes(fw)) && (
                        <button
                          type="button"
                          onClick={handleApplySuggestions}
                          className="mt-2 text-sm text-amber-700 hover:text-amber-900 font-medium underline"
                        >
                          Apply all suggestions
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              <p className="text-sm text-gray-500 mb-4">
                Select the frameworks that apply to your organization. Questions will be filtered accordingly.
                Leave all unchecked to see all questions. Each row states how many questions this wizard
                actually asks for it and how many of the {DOMAIN_COUNT} governance domains it reaches, and
                whether the Compliance Center holds a control catalog it can be attested against. Coverage
                varies widely between frameworks — the numbers on each row, not the fact that a framework
                is offered, are what the assessment will be worth.
              </p>
              <div className="space-y-3">
                {REGULATORY_FRAMEWORKS.map((framework) => {
                  const isSelected = organizationInfo.selectedFrameworks.includes(framework.id);
                  const coverage = FRAMEWORK_COVERAGE[framework.id];
                  // `questionCounts[framework.id]` was `undefined` for any framework no
                  // question maps to, and React renders undefined as nothing — so
                  // HKMA ART's row read " questions" with no number. The count now comes
                  // from a record keyed by the whole union, so it is always an integer.
                  //
                  // REACHABLE, not declared. `coverage.questionCount` counts every
                  // question citing the framework anywhere in the wizard, but the wizard
                  // filters DOMAINS — so the chip promised 36 questions for ISO 42001
                  // while selecting it alone asks 16 of them. The chip now renders the
                  // number the selection delivers and `reachNote` reconciles the two.
                  const questionCount = coverage.questionsReachable;
                  const note = frameworkCoverageNote(coverage);
                  const reachNote = frameworkReachNote(coverage);
                  // Control-level coverage, where a control-by-control mapping has been
                  // done (HKMA ART only, today). `null` means NOT STATED, which is why
                  // this is a separate line from `note` rather than folded into it: the
                  // framework-level verdict goes 'assessable-and-attestable' on ONE scoped
                  // question and then discloses nothing, so for a framework whose 20
                  // controls are 6 fully evidenced and 14 partial, that arm alone would
                  // overstate what selecting it achieves.
                  const controlNote = frameworkControlCoverageNote(
                    FRAMEWORK_CONTROL_COVERAGE[framework.id],
                    coverage,
                  );

                  return (
                    <label
                      key={framework.id}
                      className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                        isSelected
                          ? 'border-blue-500 bg-blue-50'
                          : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => handleFrameworkToggle(framework.id)}
                        className="mt-1 w-4 h-4 text-blue-600 rounded"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-gray-900">{framework.shortName}</span>
                          <span
                            className={`text-xs px-2 py-0.5 rounded ${
                              questionCount === 0
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-gray-100 text-gray-500'
                            }`}
                          >
                            {questionCount} question{questionCount === 1 ? '' : 's'} asked here
                          </span>
                          {/* The denominator the question chip is otherwise read against.
                              Scoping is per DOMAIN, so "1 of 14 domains" is the honest
                              at-a-glance measure of how much of this framework a run
                              covers — and it is a fraction, not a severity label: which
                              depth is acceptable is not this surface's call. */}
                          <span
                            className={`text-xs px-2 py-0.5 rounded ${
                              coverage.domainCount === 0
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-gray-100 text-gray-500'
                            }`}
                          >
                            {coverage.domainCount} of {coverage.domainsTotal} domains
                          </span>
                          <span
                            className={`text-xs px-2 py-0.5 rounded ${
                              coverage.catalogControls === null
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-gray-100 text-gray-500'
                            }`}
                          >
                            {coverage.catalogControls === null
                              ? 'no control catalog'
                              : `${coverage.catalogControls} controls in Compliance Center`}
                          </span>
                        </div>
                        <p className="mt-0.5 text-sm text-gray-600">{framework.name}</p>
                        <p className="mt-1 text-xs text-gray-500">{framework.applicability}</p>
                        {/* Always rendered, for every framework. A disclosure that appears
                            only on the weak rows makes its own absence a pass. */}
                        <p
                          className={`mt-1 text-xs flex items-start gap-1 ${
                            coverage.questionsReachable === 0 ? 'text-amber-700' : 'text-slate-600'
                          }`}
                        >
                          <Icon
                            name={
                              coverage.questionsReachable === 0
                                ? 'exclamation-triangle'
                                : 'information-circle'
                            }
                            className="w-3.5 h-3.5 flex-shrink-0 mt-0.5"
                          />
                          <span>{reachNote}</span>
                        </p>
                        {note && (
                          <p className="mt-1 text-xs text-amber-700 flex items-start gap-1">
                            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                            <span>{note}</span>
                          </p>
                        )}
                        {controlNote && (
                          <p className="mt-1 text-xs text-slate-600 flex items-start gap-1">
                            <Icon name="information-circle" className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
                            <span>{controlNote}</span>
                          </p>
                        )}
                        <div className="mt-1 flex flex-wrap gap-1">
                          {framework.regions.map((region) => (
                            <span
                              key={region}
                              className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-gray-100 text-gray-600"
                            >
                              {region}
                            </span>
                          ))}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>

              {organizationInfo.selectedFrameworks.length > 0 && (
                <div
                  className={`mt-4 p-3 rounded-lg ${
                    filteredDomains.length === 0 ? 'bg-amber-50 border border-amber-200' : 'bg-blue-50'
                  }`}
                >
                  {/* A selection that maps to no domain is reachable today: HKMA ART is in
                      the FrameworkId union and in REGULATORY_FRAMEWORKS but in zero domain
                      mappings, so selecting only it filtered the wizard to no steps — and
                      with `totalSteps === 0`, the first "Continue" click ran onComplete and
                      persisted a result scored over nothing. */}
                  {filteredDomains.length === 0 ? (
                    <div className="flex items-start gap-2 text-sm text-amber-800">
                      <Icon name="exclamation-triangle" className="w-4 h-4 flex-shrink-0 mt-0.5" />
                      <span>
                        No assessment question is scoped to the framework(s) you selected, so there is
                        nothing for this wizard to score. Add a framework with questions, or clear the
                        selection to assess all {DOMAIN_COUNT} domains.
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-start gap-2 text-sm text-blue-800">
                      <Icon name="information-circle" className="w-4 h-4 flex-shrink-0 mt-0.5" />
                      <div>
                        <span>
                          {filteredDomains.reduce((sum, d) => sum + d.questions.length, 0)} questions across{' '}
                          {filteredDomains.length} domains will be included based on your selection.
                        </span>
                        {/* The filter is DOMAIN-level: a domain is in scope if any of its
                            regulatoryMappings cites a selected framework, and it then
                            contributes every one of its questions. Stated because the
                            count above is otherwise read as "questions about the
                            frameworks I picked", which it is not — selecting HKMA ART
                            alone brings in 92 questions, of which 89 are scoped to it. */}
                        <span className="block mt-1 text-xs text-blue-700">
                          {(() => {
                            const all = filteredDomains.flatMap((d) => d.questions);
                            const scoped = all.filter((q) =>
                              (q.frameworks ?? []).some((f) =>
                                organizationInfo.selectedFrameworks.includes(f),
                              ),
                            ).length;
                            return all.length === scoped
                              ? 'Every included question is scoped to a framework you selected.'
                              : `${scoped} of those ${all.length} are scoped to a framework you selected; the other ${
                                  all.length - scoped
                                } come in because scoping is per domain, not per question.`;
                          })()}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Defect 3 disclosure, at the point the user is about to invest effort. */}
              <div className="mt-4 p-3 bg-slate-50 border border-slate-200 rounded-lg flex items-start gap-2">
                <Icon name="information-circle" className="w-4 h-4 text-slate-500 flex-shrink-0 mt-0.5" />
                <p className="text-xs text-slate-600">{ASSESSMENT_PERSISTENCE_NOTICE}</p>
              </div>
            </div>
          </div>
        </div>
      ) : currentDomain ? (
        // Domain Question Step
        <div className="bg-white border border-gray-200 rounded-lg p-6">
          <div className="flex items-start justify-between gap-4 mb-6">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-gray-100">
                <Icon
                  name={DOMAIN_ICONS[currentDomain.id] || 'cube'}
                  className="w-6 h-6 text-gray-700"
                />
              </div>
              <div>
                <h2 className="text-xl font-semibold text-gray-900">{currentDomain.name}</h2>
                <p className="text-sm text-gray-500">{currentDomain.description}</p>
              </div>
            </div>

            {/* Stakeholder Filter */}
            <div className="flex items-center gap-2">
              <label className="text-sm text-gray-600">View as:</label>
              <select
                value={stakeholderFilter}
                onChange={(e) => setStakeholderFilter(e.target.value as StakeholderRole | 'all')}
                className="px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 bg-white"
              >
                <option value="all">All Stakeholders</option>
                {STAKEHOLDER_VIEWS.map((view) => (
                  <option key={view.role} value={view.role}>
                    {view.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Regulatory Mappings */}
          {currentDomain.regulatoryMappings.length > 0 && (
            <div className="mb-6 p-3 bg-blue-50 rounded-lg">
              <div className="flex items-center gap-2 text-sm font-medium text-blue-800 mb-2">
                <Icon name="document-check" className="w-4 h-4" />
                Regulatory Framework Mapping
              </div>
              <div className="flex flex-wrap gap-2">
                {currentDomain.regulatoryMappings.map((mapping, i) => (
                  <span
                    key={i}
                    className="inline-flex items-center px-2 py-1 rounded bg-blue-100 text-xs text-blue-700"
                  >
                    {mapping.framework.replace(/_/g, ' ')} - {mapping.section}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Questions */}
          <div className="space-y-8">
            {getFilteredQuestions(currentDomain).map((question, idx) => {
              const response = responses[question.id];
              // `origin` rather than sniffing `assessedBy`, with the old string kept as a
              // fallback so a draft saved by the previous build still shows its chip.
              const isAutoPopulated =
                response?.origin === 'auto' ||
                (response?.origin === undefined && response?.assessedBy === 'ava-auto-populate');
              const autoPopulateSignal = autoPopulateSignals?.find((s) => s.questionId === question.id);
              // Only shown while the question is STILL unanswered. Once a human answers
              // it, the reason a machine could not is noise.
              const absent = response === undefined ? absentById.get(question.id) : undefined;

              return (
                <div key={question.id} className="border-b border-gray-100 pb-6 last:border-0">
                  <div className="flex items-start gap-3 mb-4">
                    <span className={`flex-shrink-0 w-6 h-6 rounded-full flex items-center justify-center text-sm font-medium ${
                      isAutoPopulated ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-600'
                    }`}>
                      {idx + 1}
                    </span>
                    <div className="flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <p className="font-medium text-gray-900">{question.text}</p>
                        <div className="flex items-center gap-1 flex-shrink-0">
                          {isAutoPopulated && (
                            <span
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-emerald-100 text-emerald-700"
                              title={
                                [autoPopulateSignal?.reasoning, response?.signalBasis]
                                  .filter(Boolean)
                                  .join('\n\n') || undefined
                              }
                            >
                              <Icon name="sparkles" className="w-3 h-3" />
                              AVA suggested
                            </span>
                          )}
                          {absent && (
                            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs ${NOT_ASSESSED_CHIP}`}>
                              <Icon name="minus" className="w-3 h-3" />
                              No signal
                            </span>
                          )}
                          {question.planModuleLink && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-purple-100 text-purple-700">
                              <Icon name="link" className="w-3 h-3" />
                              Plan
                            </span>
                          )}
                        </div>
                      </div>

                      {/* The basis of an AVA-suggested answer, stated inline rather than
                          hidden in a tooltip. A suggestion a reviewer cannot check is a
                          suggestion they will simply click past. */}
                      {isAutoPopulated && response?.signalBasis && (
                        <p className="mt-1 text-xs text-emerald-700">
                          <span className="font-medium">AVA suggested this.</span> {response.signalBasis}{' '}
                          Change it if you disagree — your answer replaces the suggestion.
                        </p>
                      )}

                      {/* Why there is no suggestion. This is the whole point of the fix:
                          an unmeasured input leaves the question blank AND says why, so a
                          person answers it instead of confirming a number AVA invented. */}
                      {absent && (
                        <div className="mt-2 p-2 bg-slate-50 border border-dashed border-slate-300 rounded text-xs text-slate-600">
                          <p>
                            <span className="font-medium text-slate-700">
                              Not pre-filled ({absent.source}).
                            </span>{' '}
                            {absent.reason}
                          </p>
                          {absent.relatedEvidence && (
                            <p className="mt-1">
                              <span className="font-medium text-slate-700">Related, for context:</span>{' '}
                              {absent.relatedEvidence}
                            </p>
                          )}
                          {absent.wouldNeed && (
                            <p className="mt-1">
                              <span className="font-medium text-slate-700">Would need:</span>{' '}
                              {absent.wouldNeed}
                            </p>
                          )}
                        </div>
                      )}
                      {question.frameworks && question.frameworks.length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {question.frameworks.map((fwId) => {
                            const fw = REGULATORY_FRAMEWORKS.find((f) => f.id === fwId);
                            return (
                              <span
                                key={fwId}
                                className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-gray-100 text-gray-600"
                              >
                                {fw?.shortName || fwId.replace(/_/g, ' ')}
                              </span>
                            );
                          })}
                        </div>
                      )}
                      {question.regulatoryRef && (
                        <p className="mt-1 text-xs text-gray-500">
                          Regulatory Reference: {question.regulatoryRef}
                        </p>
                      )}
                      {question.category === 'evidence' && question.evidenceHint && (
                        <div className="mt-2 p-2 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800 flex items-start gap-2">
                          <Icon name="light-bulb" className="w-4 h-4 flex-shrink-0 mt-0.5" />
                          <span>{question.evidenceHint}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {question.type === 'scale' ? (
                    <MaturityRadio
                      question={question}
                      value={typeof response?.value === 'number' ? response.value : undefined}
                      onChange={(value) => onResponseChange(question.id, value)}
                    />
                  ) : question.type === 'boolean' ? (
                    <BooleanToggle
                      question={question}
                      value={typeof response?.value === 'boolean' ? response.value : undefined}
                      onChange={(value) => onResponseChange(question.id, value)}
                    />
                  ) : question.type === 'multi-select' ? (
                    <MultiSelectInput
                      question={question}
                      value={Array.isArray(response?.value) ? response.value as string[] : undefined}
                      onChange={(value) => onResponseChange(question.id, value)}
                    />
                  ) : question.type === 'single-select' ? (
                    <SingleSelectInput
                      question={question}
                      value={Array.isArray(response?.value) ? response.value as string[] : undefined}
                      onChange={(value) => onResponseChange(question.id, value)}
                    />
                  ) : null}

                  {/* Optional Notes */}
                  <div className="mt-4">
                    <label className="block text-sm text-gray-600 mb-1">
                      Notes (optional)
                    </label>
                    <textarea
                      value={response?.notes || ''}
                      onChange={(e) =>
                        onResponseChange(
                          question.id,
                          response?.value as number | boolean | string[],
                          e.target.value
                        )
                      }
                      rows={2}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                      placeholder="Add any relevant notes or context..."
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Navigation */}
      <div className="mt-6 flex items-center justify-between">
        <div className="flex items-center gap-3">
          {currentStep > 0 && (
            <button
              onClick={handlePrevious}
              className="px-4 py-2 text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors flex items-center gap-2"
            >
              <Icon name="arrow-left" className="w-4 h-4" />
              Previous
            </button>
          )}
          <button
            onClick={onSaveDraft}
            className="px-4 py-2 text-gray-600 hover:text-gray-800 transition-colors flex items-center gap-2"
          >
            <Icon name="document" className="w-4 h-4" />
            Save Draft
          </button>
        </div>
        <button
          onClick={handleNext}
          disabled={!canProceed}
          className={`px-6 py-2 rounded-lg font-medium transition-colors flex items-center gap-2 ${
            canProceed
              ? 'bg-blue-600 text-white hover:bg-blue-700'
              : 'bg-gray-200 text-gray-400 cursor-not-allowed'
          }`}
        >
          {currentStep === totalSteps ? (
            <>
              Complete Assessment
              <Icon name="check" className="w-4 h-4" />
            </>
          ) : (
            <>
              Continue
              <Icon name="arrow-right" className="w-4 h-4" />
            </>
          )}
        </button>
      </div>
    </div>
  );
}

interface ResultsDashboardProps {
  result: AssessmentResult;
  selectedFrameworks: FrameworkId[];
  operatingRegions: OperatingRegion[];
  onViewGaps: () => void;
  onViewRecommendations: () => void;
}

function ResultsDashboard({ result, selectedFrameworks, operatingRegions, onViewGaps, onViewRecommendations }: ResultsDashboardProps) {
  const filteredDomains = useMemo(() => {
    return filterDomainsByFramework(GOVERNANCE_DOMAINS, selectedFrameworks);
  }, [selectedFrameworks]);
  const radarData = useMemo(() => {
    return result.domainAssessments.map((da) => {
      const domain = GOVERNANCE_DOMAINS.find((d) => d.id === da.domainId);
      return {
        domain: domain?.name || da.domainId,
        score: da.maturityScore,
      };
    });
  }, [result]);

  // `null` when nothing was scored. `Math.max(1, Math.round(null))` was 1, so an
  // assessment over zero answered domains rendered "0.0 / Initial" with a rose icon
  // chip — a verdict derived from no answer at all.
  const overallMaturityLevel =
    result.overallMaturity === null
      ? null
      : (Math.min(5, Math.max(1, Math.round(result.overallMaturity))) as MaturityLevel);
  const maturityInfo = overallMaturityLevel === null ? null : MATURITY_LEVELS[overallMaturityLevel];

  // Framework coverage summary - only show selected frameworks (or all if none selected).
  //
  // `da.complianceScore >= 70` with a null score is FALSE in JavaScript, so an unassessed
  // domain used to count against the framework's coverage as if it had been measured and
  // failed. A null-scored domain is now excluded from both sides, and the surviving
  // denominator is reported next to the bar.
  const frameworkCoverage = useMemo(() => {
    const frameworks = new Map<string, { measured: number; compliant: number; excluded: number }>();
    const frameworksToShow = selectedFrameworks.length > 0 ? selectedFrameworks : null;

    result.domainAssessments.forEach((da) => {
      const domain = filteredDomains.find((d) => d.id === da.domainId);
      if (!domain) return;

      domain.regulatoryMappings.forEach((mapping) => {
        if (frameworksToShow && !frameworksToShow.includes(mapping.framework)) return;

        const key = mapping.framework.replace(/_/g, ' ');
        const current = frameworks.get(key) || { measured: 0, compliant: 0, excluded: 0 };
        if (da.complianceScore === null) {
          current.excluded += 1;
        } else {
          current.measured += 1;
          if (da.complianceScore >= 70) current.compliant += 1;
        }
        frameworks.set(key, current);
      });
    });

    return Array.from(frameworks.entries()).map(([framework, data]) => ({
      framework,
      // `0/0` is undefined, not 0 and not 100 — the `ratioTerm` rule.
      coverage: data.measured > 0 ? Math.round((data.compliant / data.measured) * 100) : null,
      measured: data.measured,
      total: data.measured + data.excluded,
    }));
  }, [result, selectedFrameworks, filteredDomains]);

  // Honest empty state: if no responses were recorded, the scores are placeholders,
  // not a measured result.
  const hasResponses = useMemo(
    () => result.domainAssessments.some((da) => da.responses.length > 0),
    [result],
  );

  const unassessedDomains = useMemo(
    () => result.domainAssessments.filter((da) => da.responses.length === 0).length,
    [result],
  );

  return (
    <div className="space-y-6">
      {!hasResponses && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 flex items-start gap-2">
          <Icon name="information-circle" className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
          <p className="text-sm text-amber-800">
            <strong>Assessment not completed.</strong> No responses were recorded, so every score below
            reads "{NOT_ASSESSED_LABEL}" rather than a number. Complete the wizard to generate a scored
            assessment.
          </p>
        </div>
      )}

      {/* A partially-answered assessment is the common case and used to be invisible: the
          banner above only fired when NOTHING was answered, so twelve answered domains
          and two unanswered ones looked identical to fourteen answered ones. */}
      {hasResponses && unassessedDomains > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 flex items-start gap-2">
          <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
          <p className="text-sm text-amber-800">
            <strong>
              {unassessedDomains} of {result.domainAssessments.length} domains were not assessed.
            </strong>{' '}
            They are excluded from the scores below rather than counted as weak, so the overall figures
            describe only the domains that were answered. {basisLine(result.maturityBasis, 'domains')}.
          </p>
        </div>
      )}

      {/* Defect 3: this result exists in this browser and nowhere else. */}
      <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 flex items-start gap-2">
        <Icon name="information-circle" className="w-4 h-4 text-slate-500 flex-shrink-0 mt-0.5" />
        <p className="text-xs text-slate-600">{ASSESSMENT_PERSISTENCE_NOTICE}</p>
      </div>

      {/* Selected Frameworks Banner */}
      {(selectedFrameworks.length > 0 || operatingRegions.length > 0) && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
          <div className="flex items-center gap-2 mb-2">
            <Icon name="document-check" className="w-5 h-5 text-blue-600" />
            <span className="font-medium text-blue-900">Assessment Scope</span>
          </div>
          {operatingRegions.length > 0 && (
            <div className="mb-2">
              <span className="text-sm text-blue-700 mr-2">Regions:</span>
              {operatingRegions.map((regionId) => {
                const region = OPERATING_REGIONS.find((r) => r.id === regionId);
                return (
                  <span
                    key={regionId}
                    className="inline-flex items-center px-2 py-0.5 rounded text-xs bg-blue-100 text-blue-700 mr-1"
                  >
                    {region?.name || regionId}
                  </span>
                );
              })}
            </div>
          )}
          {selectedFrameworks.length > 0 && (
            <div className="flex flex-wrap gap-2">
              <span className="text-sm text-blue-700 mr-1">Frameworks:</span>
              {selectedFrameworks.map((fwId) => {
                const fw = REGULATORY_FRAMEWORKS.find((f) => f.id === fwId);
                return (
                  <span
                    key={fwId}
                    className="inline-flex items-center px-2.5 py-1 rounded-full text-sm bg-blue-100 text-blue-800"
                  >
                    {fw?.shortName || fwId.replace(/_/g, ' ')}
                  </span>
                );
              })}
            </div>
          )}

          {/* ─────────── What this result is worth, per framework ───────────
              THE DEFECT THIS FIXES
              ---------------------
              The chips above were the whole disclosure. A user who selected APRA CPG 235
              — which reaches 1 of the 14 governance domains and asks 4 questions scoped to
              it — got a blue pill reading "APRA CPG 235" sitting above an overall maturity
              score, rendered identically to EU AI Act's pill at 13 of 14 domains and 63
              questions. Coverage was stated in the PICKER and then dropped on the way to
              the result, so the one surface a reader is most likely to export or screenshot
              was the one that asserted the most and disclosed the least.
              Every selected framework gets a row. No framework is exempted for being
              broad: an exemption would make a missing row the reassuring arm. */}
          {selectedFrameworks.length > 0 && (
            <div className="mt-3 pt-3 border-t border-blue-200 space-y-2">
              <p className="text-xs font-medium text-blue-900">
                What this assessment covers for each framework
              </p>
              {selectedFrameworks.map((fwId) => {
                const fw = REGULATORY_FRAMEWORKS.find((f) => f.id === fwId);
                const coverage = FRAMEWORK_COVERAGE[fwId];
                // A stored result can name a framework this build no longer offers. That
                // is UNKNOWN coverage, not full coverage — say so rather than skipping the
                // row, because a skipped row is indistinguishable from a covered one.
                if (!coverage) {
                  return (
                    <div key={fwId} className="text-xs text-amber-700 flex items-start gap-1">
                      <Icon
                        name="exclamation-triangle"
                        className="w-3.5 h-3.5 flex-shrink-0 mt-0.5"
                      />
                      <span>
                        <strong>{fwId.replace(/_/g, ' ')}</strong> — this result was scoped to a
                        framework this build no longer offers. Its coverage cannot be stated, so do
                        not read the scores above as an assessment of it.
                      </span>
                    </div>
                  );
                }
                const unassessable = coverage.questionsReachable === 0;
                const controlNote = frameworkControlCoverageNote(
                  FRAMEWORK_CONTROL_COVERAGE[fwId],
                  coverage,
                );
                const catalogNote = frameworkCoverageNote(coverage);
                return (
                  <div
                    key={fwId}
                    className={`text-xs flex items-start gap-1 ${
                      unassessable ? 'text-amber-800' : 'text-blue-800'
                    }`}
                  >
                    <Icon
                      name={unassessable ? 'exclamation-triangle' : 'information-circle'}
                      className="w-3.5 h-3.5 flex-shrink-0 mt-0.5"
                    />
                    <span>
                      <strong>{fw?.shortName || fwId.replace(/_/g, ' ')}</strong>
                      {unassessable && ' — NOT ASSESSED. '}
                      {!unassessable && ' — '}
                      {frameworkReachNote(coverage)}
                      {catalogNote && <span className="block mt-0.5">{catalogNote}</span>}
                      {controlNote && <span className="block mt-0.5">{controlNote}</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* The hard gate. A framework the wizard cannot put a single scoped question to
          must not sit under a completed assessment at all — the per-framework rows above
          disclose depth, but depth is a spectrum and ZERO is a different claim: the result
          is not an assessment of that framework in any degree. Filtered on the measured
          count, with no threshold, so it fires on exactly the condition that made the
          HKMA ART regression shippable and on nothing else. */}
      {(() => {
        const unassessable = selectedFrameworks.filter(
          (fwId) => FRAMEWORK_COVERAGE[fwId]?.questionsReachable === 0,
        );
        if (unassessable.length === 0) return null;
        return (
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 flex items-start gap-2">
            <Icon
              name="exclamation-triangle"
              className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5"
            />
            <p className="text-sm text-amber-800">
              <strong>
                This is not a completed assessment of{' '}
                {unassessable
                  .map(
                    (fwId) =>
                      REGULATORY_FRAMEWORKS.find((f) => f.id === fwId)?.shortName ||
                      fwId.replace(/_/g, ' '),
                  )
                  .join(', ')}
                .
              </strong>{' '}
              The wizard holds no question scoped to{' '}
              {unassessable.length === 1 ? 'it' : 'them'} that this selection reaches, so none of
              the scores below describes {unassessable.length === 1 ? 'it' : 'them'}. Treat the
              result as covering only the other frameworks in scope.
            </p>
          </div>
        );
      })()}

      {/* Header Stats */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="flex items-center gap-3">
            <div
              className={`p-2 rounded-lg ${
                overallMaturityLevel === null ? 'bg-slate-300' : getMaturityColor(overallMaturityLevel)
              }`}
            >
              <Icon name="chart-line" className="w-5 h-5 text-white" />
            </div>
            <div>
              <p className="text-sm text-gray-500">Overall Maturity</p>
              <p
                className={`text-2xl font-bold ${
                  result.overallMaturity === null ? NOT_ASSESSED_TEXT : 'text-gray-900'
                }`}
              >
                {result.overallMaturity === null ? DASH : result.overallMaturity.toFixed(1)}
              </p>
              <p className="text-xs text-gray-500">
                {maturityInfo ? maturityInfo.label : NOT_ASSESSED_LABEL}
              </p>
            </div>
          </div>
          <p className="mt-2 text-xs text-slate-500">{basisLine(result.maturityBasis, 'domains')}</p>
        </div>

        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="flex items-center gap-3">
            {/* The old chain had no unmeasured arm, so a null compliance fell through
                `>= 80` and `>= 60` to the ROSE "At Risk" verdict — an unanswered
                assessment was styled as a failing one. */}
            <div
              className={`p-2 rounded-lg ${
                result.overallCompliance === null
                  ? 'bg-slate-300'
                  : result.overallCompliance >= 80
                    ? 'bg-emerald-500'
                    : result.overallCompliance >= 60
                      ? 'bg-amber-500'
                      : 'bg-rose-500'
              }`}
            >
              <Icon name="document-check" className="w-5 h-5 text-white" />
            </div>
            <div>
              <p className="text-sm text-gray-500">Compliance Score</p>
              <p
                className={`text-2xl font-bold ${
                  result.overallCompliance === null ? NOT_ASSESSED_TEXT : 'text-gray-900'
                }`}
              >
                {result.overallCompliance === null ? DASH : `${result.overallCompliance}%`}
              </p>
              <p className="text-xs text-gray-500">
                {result.overallCompliance === null
                  ? NOT_ASSESSED_LABEL
                  : result.overallCompliance >= 80
                    ? 'On Track'
                    : result.overallCompliance >= 60
                      ? 'Needs Improvement'
                      : 'At Risk'}
              </p>
            </div>
          </div>
          <p className="mt-2 text-xs text-slate-500">{basisLine(result.complianceBasis, 'domains')}</p>
        </div>

        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="flex items-center gap-3">
            {/* Amber for a measured gap, slate when nothing was answered — a gap count of
                zero across an unassessed assessment is not an all-clear. */}
            <div className={`p-2 rounded-lg ${hasResponses ? 'bg-amber-500' : 'bg-slate-300'}`}>
              <Icon name="exclamation-triangle" className="w-5 h-5 text-white" />
            </div>
            <div>
              <p className="text-sm text-gray-500">Total Gaps</p>
              <p className={`text-2xl font-bold ${hasResponses ? 'text-gray-900' : NOT_ASSESSED_TEXT}`}>
                {hasResponses ? result.totalGaps : DASH}
              </p>
              {/* "N critical" is a FLOOR, not a total, whenever any gap's severity could
                  not be derived — so the undetermined count is rendered next to it rather
                  than left for the reader to infer from its absence. `undefined` (a result
                  persisted before severity derivation existed) is NOT printed as 0: it
                  says "cannot state", which is a different claim from "none". */}
              <p className="text-xs text-gray-500">
                {!hasResponses
                  ? NOT_ASSESSED_LABEL
                  : result.undeterminedSeverityGaps === undefined
                    ? `${result.criticalGaps} critical · undetermined count unavailable`
                    : result.undeterminedSeverityGaps > 0
                      ? `${result.criticalGaps} critical of ${result.totalGaps - result.undeterminedSeverityGaps} graded`
                      : `${result.criticalGaps} critical`}
              </p>
              {hasResponses && (result.undeterminedSeverityGaps ?? 0) > 0 && (
                <p className="text-xs text-slate-500" title={UNDETERMINED_SEVERITY_TITLE}>
                  {result.undeterminedSeverityGaps} severity undetermined
                </p>
              )}
            </div>
          </div>
          {result.answerBasis && (
            <p className="mt-2 text-xs text-slate-500">
              Over {result.answerBasis.questionsAnswered} of {result.answerBasis.questionsTotal} questions
              {result.answerBasis.answeredByAuto > 0 &&
                ` · ${result.answerBasis.answeredByHuman} answered by you, ${result.answerBasis.answeredByAuto} pre-filled by AVA`}
            </p>
          )}
        </div>

        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-blue-500">
              <Icon name="light-bulb" className="w-5 h-5 text-white" />
            </div>
            <div>
              <p className="text-sm text-gray-500">Recommendations</p>
              <p className="text-2xl font-bold text-gray-900">{result.recommendations.length}</p>
              <p className="text-xs text-gray-500">prioritized actions</p>
            </div>
          </div>
        </div>
      </div>

      {/* Main Content Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Radar Chart */}
        <div className="bg-white border border-gray-200 rounded-lg p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-4">Maturity by Domain</h3>
          <RadarChart data={radarData} />
          <div className="mt-4 flex justify-center">
            <div className="flex items-center gap-4 text-xs text-gray-500">
              <span>1 = Initial</span>
              <span>3 = Defined</span>
              <span>5 = Optimizing</span>
            </div>
          </div>
        </div>

        {/* Regulatory Framework Coverage */}
        <div className="bg-white border border-gray-200 rounded-lg p-6">
          <h3 className="text-lg font-semibold text-gray-900 mb-4">
            Regulatory Framework Coverage
          </h3>
          <div className="space-y-4">
            {frameworkCoverage.map((fw) => (
              <div key={fw.framework}>
                <div className="flex justify-between text-sm mb-1">
                  <span className="text-gray-700">{fw.framework}</span>
                  <span
                    className={`font-medium ${fw.coverage === null ? NOT_ASSESSED_TEXT : 'text-gray-900'}`}
                  >
                    {fw.coverage === null ? NOT_ASSESSED_LABEL : `${fw.coverage}%`}
                  </span>
                </div>
                <div
                  className={`h-2 rounded-full overflow-hidden ${
                    fw.coverage === null ? 'bg-slate-100' : 'bg-gray-200'
                  }`}
                >
                  {fw.coverage !== null && (
                    <div
                      className={`h-full transition-all ${
                        fw.coverage >= 80
                          ? 'bg-emerald-500'
                          : fw.coverage >= 60
                            ? 'bg-amber-500'
                            : 'bg-rose-500'
                      }`}
                      style={{ width: `${fw.coverage}%` }}
                    />
                  )}
                </div>
                <p className="mt-0.5 text-xs text-slate-500">
                  {fw.measured} of {fw.total} mapped domains scored
                  {fw.total > fw.measured && ` · ${fw.total - fw.measured} not assessed`}
                </p>
              </div>
            ))}
            {frameworkCoverage.length === 0 && (
              <p className={`text-sm ${NOT_ASSESSED_TEXT}`}>
                No framework is mapped to the domains in this assessment's scope.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Domain Cards */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-gray-900">Domain Breakdown</h3>
          <div className="flex gap-2">
            <button
              onClick={onViewGaps}
              className="px-3 py-1.5 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors flex items-center gap-2"
            >
              <Icon name="exclamation-triangle" className="w-4 h-4" />
              View All Gaps
            </button>
            <button
              onClick={onViewRecommendations}
              className="px-3 py-1.5 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors flex items-center gap-2"
            >
              <Icon name="light-bulb" className="w-4 h-4" />
              View Recommendations
            </button>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {result.domainAssessments.map((da) => {
            const domain = filteredDomains.find((d) => d.id === da.domainId);
            if (!domain) return null;
            return <DomainCard key={da.domainId} domain={domain} assessment={da} />;
          })}
        </div>
      </div>
    </div>
  );
}

interface GapAnalysisViewProps {
  result: AssessmentResult;
  onBack: () => void;
}

function GapAnalysisView({ result, onBack }: GapAnalysisViewProps) {
  const [severityFilter, setSeverityFilter] = useState<Gap['severity'] | 'all'>('all');
  const [domainFilter, setDomainFilter] = useState<string>('all');
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());

  const allGaps = useMemo(() => {
    return result.domainAssessments.flatMap((da) => da.gaps);
  }, [result]);

  const filteredGaps = useMemo(() => {
    return allGaps.filter((gap) => {
      if (severityFilter !== 'all' && gap.severity !== severityFilter) return false;
      if (domainFilter !== 'all' && gap.domainId !== domainFilter) return false;
      return true;
    });
  }, [allGaps, severityFilter, domainFilter]);

  const toggleRow = (gapId: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(gapId)) {
        next.delete(gapId);
      } else {
        next.add(gapId);
      }
      return next;
    });
  };

  const uniqueDomains = useMemo(() => {
    return [...new Set(allGaps.map((g) => g.domainId))];
  }, [allGaps]);

  // Rendered in the register header. `GAP_SEVERITY_RANK` puts these rows last, so the
  // count is what keeps them from vanishing below the fold — see the comment on that rank.
  const undeterminedCount = useMemo(
    () => allGaps.filter((g) => g.severity === 'undetermined').length,
    [allGaps],
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <button
            onClick={onBack}
            className="p-2 text-gray-500 hover:text-gray-700 transition-colors"
          >
            <Icon name="arrow-left" className="w-5 h-5" />
          </button>
          <div>
            <h2 className="text-xl font-semibold text-gray-900">Gap Analysis</h2>
            <p className="text-sm text-gray-500">
              {filteredGaps.length} gaps identified
              {severityFilter !== 'all' || domainFilter !== 'all' ? ' (filtered)' : ''}
              {undeterminedCount > 0 && (
                <span className="text-slate-500" title={UNDETERMINED_SEVERITY_TITLE}>
                  {' '}· {undeterminedCount} with severity undetermined
                </span>
              )}
            </p>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-4 p-4 bg-gray-50 rounded-lg">
        <div className="flex items-center gap-2">
          <Icon name="funnel" className="w-4 h-4 text-gray-500" />
          <span className="text-sm text-gray-600">Filter by:</span>
        </div>
        <select
          value={severityFilter}
          onChange={(e) => setSeverityFilter(e.target.value as Gap['severity'] | 'all')}
          className="px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
        >
          <option value="all">All Severities</option>
          <option value="critical">Critical</option>
          <option value="high">High</option>
          <option value="medium">Medium</option>
          <option value="low">Low</option>
          {/* `gapSeverity` sorts undetermined gaps to the END of the register, so without
              a filter of their own they are the rows most easily scrolled past. */}
          <option value="undetermined">Undetermined</option>
        </select>
        <select
          value={domainFilter}
          onChange={(e) => setDomainFilter(e.target.value)}
          className="px-3 py-1.5 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
        >
          <option value="all">All Domains</option>
          {uniqueDomains.map((domainId) => {
            const domain = GOVERNANCE_DOMAINS.find((d) => d.id === domainId);
            return (
              <option key={domainId} value={domainId}>
                {domain?.name || domainId}
              </option>
            );
          })}
        </select>
      </div>

      {/* Table */}
      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <table className="min-w-full divide-y divide-gray-200">
          <thead className="bg-gray-50">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Domain
              </th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Question
              </th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Current State
              </th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Target State
              </th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Severity
              </th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                Timeline
              </th>
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-gray-200">
            {filteredGaps.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-gray-500">
                  <Icon name="check-circle" className="w-8 h-8 mx-auto mb-2 text-emerald-500" />
                  <p>No gaps found matching the current filters.</p>
                </td>
              </tr>
            ) : (
              filteredGaps.map((gap) => {
                const domain = GOVERNANCE_DOMAINS.find((d) => d.id === gap.domainId);
                const question = domain?.questions.find((q) => q.id === gap.questionId);
                return (
                  <GapRow
                    key={gap.id}
                    gap={gap}
                    domain={domain}
                    question={question}
                    isExpanded={expandedRows.has(gap.id)}
                    onToggle={() => toggleRow(gap.id)}
                  />
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface RecommendationsViewProps {
  result: AssessmentResult;
  onBack: () => void;
}

function RecommendationsView({ result, onBack }: RecommendationsViewProps) {
  const [expandedCards, setExpandedCards] = useState<Set<string>>(new Set());

  const toggleCard = (recId: string) => {
    setExpandedCards((prev) => {
      const next = new Set(prev);
      if (next.has(recId)) {
        next.delete(recId);
      } else {
        next.add(recId);
      }
      return next;
    });
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <button
          onClick={onBack}
          className="p-2 text-gray-500 hover:text-gray-700 transition-colors"
        >
          <Icon name="arrow-left" className="w-5 h-5" />
        </button>
        <div>
          <h2 className="text-xl font-semibold text-gray-900">Recommendations</h2>
          <p className="text-sm text-gray-500">
            {result.recommendations.length} prioritized actions to improve governance maturity
          </p>
        </div>
      </div>

      {/* Recommendations List */}
      <div className="space-y-4">
        {result.recommendations.length === 0 ? (
          <div className="bg-white border border-gray-200 rounded-lg p-8 text-center">
            <Icon name="check-circle" className="w-12 h-12 mx-auto mb-4 text-emerald-500" />
            <h3 className="text-lg font-medium text-gray-900 mb-2">Excellent Work!</h3>
            <p className="text-gray-500">
              Your organization has no significant gaps requiring immediate attention.
            </p>
          </div>
        ) : (
          result.recommendations.map((rec) => (
            <RecommendationCard
              key={rec.id}
              recommendation={rec}
              isExpanded={expandedCards.has(rec.id)}
              onToggle={() => toggleCard(rec.id)}
            />
          ))
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Main Component
// ============================================================================

interface GovernanceAssessmentProps {
  initialResult?: AssessmentResult;
}

export default function GovernanceAssessment({ initialResult }: GovernanceAssessmentProps) {
  // Rehydrate a previously completed assessment.
  //
  // handleComplete persists the result via saveAssessmentResult, but the route renders
  // <GovernanceAssessment /> with no initialResult, so every reload dropped the finished
  // assessment and restarted the 15-step wizard at step 1 - the score was only ever
  // visible in the browser tab that computed it. An explicit initialResult prop still
  // wins, so an embedding caller can override what is on disk.
  //
  // GovernLanding's "Re-assess" navigates here with { startNew: true } to ask for the
  // wizard explicitly, since rehydration otherwise makes every entry point land on results.
  const location = useLocation();
  const startNewRequested = (location.state as { startNew?: boolean } | null)?.startNew === true;
  const [persistedResult] = useState<AssessmentResult | null>(
    () => (startNewRequested ? null : initialResult ?? loadAssessmentResult()),
  );
  const [view, setView] = useState<View>(persistedResult ? 'results' : 'wizard');
  const [result, setResult] = useState<AssessmentResult | null>(persistedResult);

  // Auto-populate hook
  const {
    isLoading: isAutoPopulating,
    result: autoPopulateResult,
    runAutoPopulate,
    applySignalsToResponses,
  } = useAssessmentAutoPopulate();

  // Wizard state
  const [organizationInfo, setOrganizationInfo] = useState<OrganizationInfo>(() => {
    const draft = loadDraft();
    return draft?.organizationInfo || { name: '', industry: '', size: '', operatingRegions: [], selectedFrameworks: [] };
  });
  const [responses, setResponses] = useState<Record<string, AssessmentResponse>>(() => {
    const draft = loadDraft();
    return draft?.responses || {};
  });
  const [currentStep, setCurrentStep] = useState(() => {
    const draft = loadDraft();
    return draft?.currentStep || 0;
  });

  const handleResponseChange = useCallback(
    (questionId: string, value: number | boolean | string[], notes?: string) => {
      setResponses((prev) => ({
        ...prev,
        [questionId]: {
          questionId,
          value,
          notes,
          assessedAt: new Date().toISOString(),
          assessedBy: 'current-user',
          // A person touched this control, so the answer is theirs. Writing `origin`
          // here and `'auto'` in applySignalsToResponses is what lets the score say how
          // many of its inputs a human actually stood behind — and it correctly flips a
          // pre-filled answer to human the moment someone edits it.
          origin: 'human',
        },
      }));
    },
    []
  );

  const handleAutoPopulate = useCallback(async () => {
    try {
      const result = await runAutoPopulate();
      if (result) {
        // Only MEASURED signals are written. `result.absent` is a separate array of a
        // separate type and nothing here can turn one into a response.
        const updatedResponses = applySignalsToResponses(result.signals, responses);
        setResponses(updatedResponses);

        // Plan context and the profile fields it can fill — but NOT the framework
        // selection.
        //
        // This used to merge `result.applicableFrameworks` into `selectedFrameworks`, and
        // because `getApplicableFrameworks` seeded NIST_AI_RMF and ISO_42001
        // unconditionally, every run silently ticked two frameworks the user never chose
        // and the finished assessment reported them as its scope. The suggestions now go
        // to the wizard's existing amber "Recommended frameworks" panel, which has an
        // explicit "Apply all suggestions" button.
        setOrganizationInfo((prev) => ({
          ...prev,
          planContext: result.planContext,
          name: prev.name || result.planContext.organizationProfile?.companyName || '',
          industry: prev.industry || result.planContext.organizationProfile?.industry || '',
        }));
      }
    } catch (err) {
      console.error('Auto-populate failed:', err);
    }
  }, [runAutoPopulate, applySignalsToResponses, responses]);

  // Narrowed once here rather than inside the memo, so an unknown id from the derivation
  // is dropped instead of being cast into the user's selection.
  const suggestedFromData = useMemo(
    () =>
      narrowSuggestedFrameworks(
        autoPopulateResult?.suggestedFrameworks ?? [],
        REGULATORY_FRAMEWORKS.map((f) => f.id),
      ),
    [autoPopulateResult],
  );

  // Auto-run on mount if no draft exists AND we are not showing a finished assessment.
  //
  // The persistedResult guard matters now that mount can land on the results view. Without
  // it this fired ~14 discovery calls (Bedrock, guardrail telemetry, cost) on every reload
  // of a completed assessment, and worse, its setOrganizationInfo merged
  // getApplicableFrameworks' unconditional NIST_AI_RMF / ISO_42001 seed into the selection
  // the results view reads - relabelling a finished assessment's scope about a second
  // after paint. Auto-populate exists to pre-fill the wizard; there is nothing to pre-fill
  // when the wizard is not what we are showing.
  useEffect(() => {
    if (persistedResult) return;
    const draft = loadDraft();
    if (!draft && !autoPopulateResult) {
      handleAutoPopulate();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Arriving via "Re-assess" drops the stored result, exactly as the in-component
  // "New Assessment" button does. Without this the wizard would open over a result still
  // on disk, and the next reload would rehydrate straight back to it - the same
  // silently-undone behaviour that made handleStartNew clear the result in the first place.
  useEffect(() => {
    if (startNewRequested) {
      clearAssessmentResult();
    }
  }, [startNewRequested]);

  const handleSaveDraft = useCallback(() => {
    saveDraft({
      organizationInfo,
      responses,
      currentStep,
    });
  }, [organizationInfo, responses, currentStep]);

  const handleComplete = useCallback(() => {
    // Deterministic scoring from the user's actual answers and auto-populated signals.
    // No Math.random — recomputing with the same responses always yields the same score,
    // so the value driving GovernLanding / ProgramProgress is stable across reloads.
    const computed = computeAssessmentResult(organizationInfo, responses);
    computed.planContext = organizationInfo.planContext;
    // Capture the scope before clearDraft() below removes the only other copy of it, so a
    // reloaded results view reports the frameworks and regions this run was scored against.
    computed.assessmentScope = {
      selectedFrameworks: organizationInfo.selectedFrameworks,
      operatingRegions: organizationInfo.operatingRegions,
    };
    setResult(computed);
    setView('results');
    clearDraft();
    // Save result for cross-module access (landing page, role cards, etc.)
    saveAssessmentResult(computed);
  }, [organizationInfo, responses]);

  const handleStartNew = useCallback(() => {
    setOrganizationInfo({ name: '', industry: '', size: '', operatingRegions: [], selectedFrameworks: [] });
    setResponses({});
    setCurrentStep(0);
    setResult(null);
    setView('wizard');
    clearDraft();
    // Also drop the persisted result, not just the draft. Now that mount rehydrates from
    // localStorage, leaving the old result behind would send the very next reload straight
    // back to the results view - "Start New Assessment" would look like it had worked, then
    // silently undo itself. This also clears the stale score out of the consumers that read
    // it (GovernLanding, ProgramProgress, role cards) the moment a new run starts.
    clearAssessmentResult();
  }, []);

  return (
    <div className="min-h-screen bg-gray-50 p-6">
      {/* Top Bar */}
      <div className="max-w-6xl mx-auto mb-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-blue-600">
              <Icon name="clipboard-document-check" className="w-6 h-6 text-white" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-gray-900">AI Governance Assessment</h1>
              <p className="text-sm text-gray-500">
                Benchmark your AI governance maturity across {DOMAIN_COUNT} domains — scored and evidence-backed, with prioritized gaps and next steps.
              </p>
            </div>
          </div>

          {view !== 'wizard' && (
            <div className="flex items-center gap-2">
              {view !== 'results' && (
                <button
                  onClick={() => setView('results')}
                  className="px-4 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
                >
                  Back to Dashboard
                </button>
              )}
              <button
                onClick={handleStartNew}
                className="px-4 py-2 text-sm text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors flex items-center gap-2"
              >
                <Icon name="plus" className="w-4 h-4" />
                New Assessment
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Main Content */}
      <div className="max-w-6xl mx-auto">
        {view === 'wizard' && (
          <WizardView
            organizationInfo={organizationInfo}
            responses={responses}
            currentStep={currentStep}
            onOrganizationChange={setOrganizationInfo}
            onResponseChange={handleResponseChange}
            onStepChange={setCurrentStep}
            onComplete={handleComplete}
            onSaveDraft={handleSaveDraft}
            autoPopulateSignals={autoPopulateResult?.signals}
            absentSignals={autoPopulateResult?.absent}
            moduleStatuses={autoPopulateResult?.moduleStatuses}
            suggestedFromData={suggestedFromData}
            onAutoPopulate={handleAutoPopulate}
            isAutoPopulating={isAutoPopulating}
          />
        )}

        {/* ResultsDashboard prefers the scope stored on the result. Reading wizard state
            was correct only in the tab that ran the wizard; after a reload the draft is
            gone and organizationInfo is empty, which silently widened the framework
            coverage panel to every mapped framework. Falls back to wizard state for
            results persisted before assessmentScope existed. */}
        {view === 'results' && result && (
          <ResultsDashboard
            result={result}
            selectedFrameworks={result.assessmentScope?.selectedFrameworks ?? organizationInfo.selectedFrameworks}
            operatingRegions={result.assessmentScope?.operatingRegions ?? organizationInfo.operatingRegions}
            onViewGaps={() => setView('gaps')}
            onViewRecommendations={() => setView('recommendations')}
          />
        )}

        {view === 'gaps' && result && (
          <GapAnalysisView result={result} onBack={() => setView('results')} />
        )}

        {view === 'recommendations' && result && (
          <RecommendationsView result={result} onBack={() => setView('results')} />
        )}
      </div>
    </div>
  );
}

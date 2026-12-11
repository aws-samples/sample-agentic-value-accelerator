/**
 * useAssessmentState — Shared hook for accessing assessment results across Govern module
 *
 * Provides:
 * - Assessment completion status
 * - Overall maturity score
 * - Gap counts by domain and role
 * - Last assessment date
 *
 * Used by GovernLanding, ProgramProgress, and role cards to show contextual prompts.
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import type {
  AssessmentResult,
  AssessmentScoreBasis,
  DomainAssessment,
} from './governanceAssessmentFramework';

const DRAFT_KEY = 'governance-assessment-draft';
const RESULT_KEY = 'governance-assessment-result';

/**
 * Where a completed assessment is actually kept.
 *
 * It is `localStorage`, and nothing else. There is no API call anywhere in this module,
 * so a completed governance assessment:
 *   - is lost when the browser profile is cleared or the user switches machine,
 *   - is invisible to every other user, including an auditor or an examiner,
 *   - cannot be evidence, because nothing server-side witnessed it.
 *
 * A backend home DOES exist and is deliberately not wired here — see the module comment
 * on `ASSESSMENT_PERSISTENCE_NOTICE`. Until it is, the UI must say so rather than let a
 * "Complete Assessment" button imply durability it does not have.
 */
export const ASSESSMENT_PERSISTENCE = 'browser-only' as const;

/**
 * The sentence the UI shows wherever it implies an assessment has been kept.
 *
 * Written once, here, next to the `localStorage` calls that make it true, so a future
 * change that adds a server write has one place to update and a grep for this constant
 * finds every surface that promised otherwise.
 *
 * Why it is not wired to the backend in this change: `/api/v1/maturity` (table
 * `fsi-control-plane-maturity`) is a full CRUD assessment store with list and read-back,
 * already exported from `client.ts` as `maturityApi`. But its `compute()` buckets scores
 * by AWS-V3.1 parameter-ID prefix, which silently drops 10 of this wizard's 14 domain ids
 * and misfiles 3 more, and `ComplianceCenter` plus `useGovernanceAggregator` already
 * render `computed.maturity_level` off whatever that table returns. Writing Govern
 * assessments into it unchanged would corrupt two live surfaces, so the wiring needs a
 * backend change (an explicit framework tag routing `compute()`) that is out of scope
 * here.
 */
export const ASSESSMENT_PERSISTENCE_NOTICE =
  'Saved in this browser only. This assessment is not stored on a server, so it is not visible to anyone else and cannot be used as audit evidence.';

export interface AssessmentState {
  /**
   * True only when a stored result carries a MEASURED overall maturity.
   *
   * A result whose `overallMaturity` is null was scored over no answered domain, so there
   * is no maturity to show. Gating on this rather than on mere presence is what keeps
   * consumers outside this module honest without changing their types: `GovernLanding`
   * reads `overallMaturity.toFixed(1)` and colours a chip from it, and it only does so
   * inside `if (assessmentState.hasAssessment)`.
   */
  hasAssessment: boolean;
  hasDraft: boolean;
  result: AssessmentResult | null;
  /**
   * Weighted maturity, or `0` when nothing was measured.
   *
   * The zero is a PLACEHOLDER, not a measurement, and is unreachable through
   * `hasAssessment`. The type stays `number` deliberately: making it nullable is a change
   * to `GovernLanding` and `ProgramProgress`, i.e. a consumer change, exactly as
   * `governProgram.programCompleteness` kept its return numeric and shipped
   * `programCompletenessBasis` alongside it. Read `maturityBasis.fabricated` to tell the
   * two apart.
   */
  overallMaturity: number;
  /** `undefined` for results persisted before the basis existed. Never assume complete. */
  maturityBasis?: AssessmentScoreBasis;
  totalGaps: number;
  criticalGaps: number;
  lastAssessedAt: string | null;
  gapsByRole: Record<string, number>;
  gapsByDomain: Record<string, number>;
  /** Always `'browser-only'` today. Surfaced so a consumer can disclose it. */
  persistence: typeof ASSESSMENT_PERSISTENCE;
}

const DOMAIN_TO_ROLE: Record<string, string[]> = {
  'inventory-registry': ['Executives', 'Risk Teams'],
  'model-governance': ['Risk Teams', 'Data Stewards'],
  'risk-management': ['Risk Teams', 'Compliance'],
  'human-oversight': ['Executives', 'Risk Teams'],
  'agentic-autonomy': ['Security', 'Risk Teams'],
  'multi-agent-governance': ['Security', 'Risk Teams'],
  'incident-management': ['Security', 'Risk Teams'],
  'shadow-ai': ['Security', 'Compliance'],
  'fairness-bias': ['Safety / RAI', 'Compliance'],
  'transparency-explainability': ['Safety / RAI', 'Compliance'],
  'data-governance': ['Data Stewards', 'Compliance'],
  'security-safety': ['Security'],
  'compliance-audit': ['Compliance'],
  'finops-cost': ['FinOps'],
};

function calculateGapsByRole(domainAssessments: DomainAssessment[]): Record<string, number> {
  const gapsByRole: Record<string, number> = {
    'Executives': 0,
    'Risk Teams': 0,
    'Compliance': 0,
    'Security': 0,
    'Data Stewards': 0,
    'Safety / RAI': 0,
    'FinOps': 0,
  };

  for (const domain of domainAssessments) {
    const roles = DOMAIN_TO_ROLE[domain.domainId] || [];
    const domainGaps = domain.gaps?.length || 0;

    for (const role of roles) {
      if (gapsByRole[role] !== undefined) {
        gapsByRole[role] += domainGaps;
      }
    }
  }

  return gapsByRole;
}

function calculateGapsByDomain(domainAssessments: DomainAssessment[]): Record<string, number> {
  const gapsByDomain: Record<string, number> = {};

  for (const domain of domainAssessments) {
    gapsByDomain[domain.domainId] = domain.gaps?.length || 0;
  }

  return gapsByDomain;
}

export function useAssessmentState(): AssessmentState {
  const [result, setResult] = useState<AssessmentResult | null>(null);
  const [hasDraft, setHasDraft] = useState(false);

  const loadState = useCallback(() => {
    try {
      // Shape-validated, same as the synchronous reader below. This used to JSON.parse
      // straight into state, so a stored result missing domainAssessments reached
      // calculateGapsByRole's for..of and crashed every consumer of this hook - /govern's
      // banner and ProgramProgress - not just the assessment route.
      setResult(loadAssessmentResult());

      const savedDraft = localStorage.getItem(DRAFT_KEY);
      setHasDraft(!!savedDraft);
    } catch {
      setResult(null);
      setHasDraft(false);
    }
  }, []);

  useEffect(() => {
    loadState();

    const handleStorage = (e: StorageEvent) => {
      if (e.key === RESULT_KEY || e.key === DRAFT_KEY) {
        loadState();
      }
    };

    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, [loadState]);

  const state = useMemo((): AssessmentState => {
    // One `hasAssessment` expression, evaluated once, so the flag and the number it gates
    // cannot disagree. `=== null` rather than falsy: a genuinely measured maturity of 0 is
    // impossible on a 1-5 ladder, but writing it as truthiness would make that a silent
    // assumption rather than a stated one.
    const measured = result !== null && result.overallMaturity !== null;

    if (!result || !measured) {
      return {
        hasAssessment: false,
        hasDraft,
        // The result is still handed back when it exists: a consumer may want to show
        // "assessment started, nothing scored yet" rather than nothing at all.
        result,
        overallMaturity: 0,
        maturityBasis: result?.maturityBasis,
        totalGaps: result?.totalGaps ?? 0,
        criticalGaps: result?.criticalGaps ?? 0,
        lastAssessedAt: result ? result.updatedAt || result.createdAt : null,
        gapsByRole: result ? calculateGapsByRole(result.domainAssessments) : {},
        gapsByDomain: result ? calculateGapsByDomain(result.domainAssessments) : {},
        persistence: ASSESSMENT_PERSISTENCE,
      };
    }

    return {
      hasAssessment: true,
      hasDraft,
      result,
      overallMaturity: result.overallMaturity as number,
      maturityBasis: result.maturityBasis,
      totalGaps: result.totalGaps,
      criticalGaps: result.criticalGaps,
      lastAssessedAt: result.updatedAt || result.createdAt,
      gapsByRole: calculateGapsByRole(result.domainAssessments),
      gapsByDomain: calculateGapsByDomain(result.domainAssessments),
      persistence: ASSESSMENT_PERSISTENCE,
    };
  }, [result, hasDraft]);

  return state;
}

/**
 * True only if `value` carries every field the results view dereferences without guarding.
 *
 * JSON.parse succeeding says nothing about shape. A stored result written by an older build
 * (or by one of the repo's console seeders) can parse cleanly and still be missing
 * domainAssessments, and the consumers reach straight into it: ResultsDashboard does
 * `result.domainAssessments.map(...)` and `result.overallMaturity.toFixed(1)`, and this
 * module's own calculateGapsBy* iterate the same array. That throws inside the render tree,
 * so the ErrorBoundary swallows the whole /govern/assessment route - and because its
 * "Try again" re-reads the very same localStorage, it crashes again immediately, leaving
 * no in-app way out. Treating a malformed result as absent degrades to the wizard instead.
 */
function isRenderableAssessmentResult(value: unknown): value is AssessmentResult {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<AssessmentResult>;
  // `number | null` on both scores now that an assessment scored over nothing reports
  // null rather than 0. Requiring `typeof === 'number'` here would have discarded every
  // new-format unscored result as malformed and silently restarted the wizard.
  const nullableNumber = (v: unknown) => v === null || typeof v === 'number';
  return (
    Array.isArray(r.domainAssessments) &&
    r.domainAssessments.every((d) => d && Array.isArray(d.responses) && Array.isArray(d.gaps)) &&
    Array.isArray(r.recommendations) &&
    nullableNumber(r.overallMaturity) &&
    nullableNumber(r.overallCompliance) &&
    typeof r.totalGaps === 'number' &&
    typeof r.criticalGaps === 'number'
  );
}

/**
 * Reads the persisted assessment result synchronously, or null if absent or unusable.
 *
 * The counterpart to saveAssessmentResult, for callers that need the stored result during
 * their first render rather than after an effect. useAssessmentState() sets it via an
 * effect, which is one render too late to choose an initial view.
 */
export function loadAssessmentResult(): AssessmentResult | null {
  try {
    const raw = localStorage.getItem(RESULT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRenderableAssessmentResult(parsed)) {
      console.warn('Discarding malformed persisted assessment result; starting a new assessment.');
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveAssessmentResult(result: AssessmentResult): void {
  try {
    localStorage.setItem(RESULT_KEY, JSON.stringify(result));
    window.dispatchEvent(new StorageEvent('storage', { key: RESULT_KEY }));
  } catch {
    console.error('Failed to save assessment result');
  }
}

export function clearAssessmentResult(): void {
  try {
    localStorage.removeItem(RESULT_KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: RESULT_KEY }));
  } catch {
    // Ignore
  }
}

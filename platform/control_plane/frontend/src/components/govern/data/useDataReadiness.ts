/**
 * useDataReadiness — Compute an AI Data Readiness DERIVED SCORECARD from live AWS signals
 *
 * IMPORTANT: The dimension scores below are heuristic step-ladders derived from live
 * AWS signals (guardrail counts, invocation totals, Config compliance, etc.). The
 * underlying signals are live, but the resulting 0-100 scores are DERIVED estimates,
 * not direct measurements — the UI must badge them as "Derived", never as "Live".
 *
 * EVERY dimension carries a `scored` gate. `scored: false` means "we did not measure
 * this", and such a dimension is EXCLUDED from `overallScore` and the radar rather than
 * contributing a number. This matters because the step-ladders have a non-zero bottom
 * rung (20): without the gate, a source that was never successfully read scored 20 and
 * pooled into the headline figure, and an unavailable AWS Config scored a hard 0 — which
 * reads as "every rule failed" rather than "nobody looked". `overallScore` is `null`, not
 * 0, when nothing was measured.
 *
 * Signal sources:
 * 1. Data Protection - Guardrails active count
 * 2. PII Coverage - Unique PII types protected. NOT SCORED: the count is measured but the
 *    coverage % divides it by PII_COVERAGE_TARGET, a constant in this module, so the
 *    percentage is not a measurement and must not enter the headline score.
 * 3. Audit Trail - Invocation logs and CloudTrail activity
 * 4. Compliance - AWS Config rule compliance (unscored when no rules are evaluated)
 * 5. Security - Security findings (GuardDuty, Macie, Inspector)
 * 6. Access Governance - Service approvals
 * 7. Data Quality - AWS Glue Data Quality rule pass-rate (governDataCatalogApi.quality()).
 *    When Glue DQ is integrated (live) the dimension is scored from the real pass-rate
 *    and contributes to the radar / overall score. When it is not integrated (live=false)
 *    it stays "not measured" — informational only, excluded from the scored score.
 *
 * No user deployment required - uses existing AWS data.
 *
 * This is the module's ONLY control-readiness ladder. Both the AI Data Readiness page
 * and the Data Governance landing dashboard read it, so there is one readiness number
 * on one 0-100 scale. `useDataGovernance` owns a separate ADOPTION MATURITY ladder
 * (0-5 levels, self-reported + inventory) which measures a different thing and must
 * never be rescaled into these units.
 */

import { useState, useEffect, useMemo } from 'react';
import { governDataCatalogApi } from '../../../api/client';
import { PII_COVERAGE_TARGET, pooledScore } from './dataReadinessEngine';

const API_BASE = import.meta.env.VITE_API_URL || '';

/**
 * Re-exported for backward compatibility: the canonical constant and the pooled scoring
 * math live in ONE shared engine (./dataReadinessEngine), which is where new callers
 * should import from. `useDataQuality` used to import it from here to size the "PII Types
 * Protected" denominator and no longer does — that denominator was removed, because it is
 * a module-defined target and not a measured population. The only remaining use in this
 * file is the deliberately UNSCORED `pii` dimension below.
 */
export { PII_COVERAGE_TARGET };

export interface ReadinessDimension {
  id: string;
  name: string;
  score: number;
  maxScore: number;
  target: number;
  status: 'met' | 'at-risk' | 'not-met';
  description: string;
  source: string;
  sourceDetail: string;
  findings: string[];
  actions: string[];
  /** Whether the underlying signal for this dimension was fetched live (drives the status dot). */
  live: boolean;
  /**
   * Whether this dimension contributes a real derived score to the radar / overall.
   * `false` marks a dimension as "not measured" (e.g. Data Quality without Glue DQ),
   * so it is shown as informational only and excluded from scored visualizations.
   * Defaults to scored when omitted.
   */
  scored?: boolean;
  /**
   * Plain-language provenance for the step-ladder that produced `score`, and for
   * `target`. These cut-offs are MODULE-DEFINED HEURISTICS chosen in this file — they
   * are not configured policy, not a vendor benchmark, and not negotiated with any
   * framework. The UI surfaces this so a reader cannot mistake "95 because 3+
   * guardrails exist" for a measured control-effectiveness percentage.
   */
  thresholdBasis?: string;
}

export interface DataReadinessResult {
  loading: boolean;
  error: string | null;
  /**
   * Pooled 0-100 readiness across SCORED dimensions, or `null` for "nothing was
   * measured" — no data yet, or every dimension gated out by its `scored` check.
   * `null` is NOT zero: a literal 0 here renders as a measured total failure of
   * governance, which is a far stronger claim than "we could not look". Callers must
   * render an em dash for `null`, never coerce it.
   */
  overallScore: number | null;
  overallTarget: number;
  dimensions: ReadinessDimension[];
  status: 'ai-ready' | 'partially-ready' | 'not-ready';
  liveSourcesCount: number;
  totalSourcesCount: number;
  refresh: () => void;
}

/** The seven parsed signals the readiness ladder is built from. */
export interface RawData {
  guardrails: { total: number; active: number; piiTypes: string[]; metrics: { blocked: number; allowed: number; total: number }; live: boolean };
  invocationLogs: { totalCalls: number; live: boolean };
  cloudTrail: { totalCallers: number; live: boolean };
  configCompliance: { totalRules: number; compliantRules: number; live: boolean };
  security: { totalFindings: number; critical: number; high: number; live: boolean };
  serviceApprovals: { total: number; completed: number; live: boolean };
  dataQuality: { live: boolean; passRate: number | null; totalRules: number; passing: number };
}

/**
 * A settled fetch of an untyped API payload. These govern routes have no generated
 * client types, so the parser below reads fields defensively — which is exactly why the
 * `live` default matters: nothing structural forces the field to be present.
 */
export type SettledPayload = PromiseSettledResult<any>;

/** The raw settled responses, in the order they are fetched. */
export interface ReadinessResponses {
  guardrails: SettledPayload;
  invocation: SettledPayload;
  trail: SettledPayload;
  config: SettledPayload;
  security: SettledPayload;
  approvals: SettledPayload;
  quality: SettledPayload;
}

/** Target the pooled readiness score is compared against. A module-chosen number. */
export const READINESS_OVERALL_TARGET = 85;

/**
 * Parse the settled API responses into the seven signals. Pure and exported so the
 * honesty rules below can be tested directly — this project's vitest setup has no jsdom
 * and no React Testing Library, so a hook body is untestable and the derivation is
 * extracted rather than left unverifiable.
 *
 * THE RULE: `live` defaults to `false`, never `true`. A response with no `live` field is
 * one that never claimed to be measured, so defaulting to `true` promoted "the backend
 * did not say" into a Live badge on a readiness figure — the one direction of error
 * nobody investigates. This feeds `liveSourcesCount` ("N/7 signals live") AND, via the
 * `scored` gates in `buildReadinessDimensions`, the headline score itself.
 */
export function parseReadinessSignals(res: ReadinessResponses): RawData {
  const { guardrails: guardrailsRes, invocation: invocationRes, trail: trailRes,
    config: configRes, security: securityRes, approvals: approvalsRes, quality: qualityRes } = res;

  // Parse guardrails
  const guardrails = (() => {
    const defaults = { total: 0, active: 0, piiTypes: [] as string[], metrics: { blocked: 0, allowed: 0, total: 0 }, live: false };
    if (guardrailsRes.status === 'fulfilled' && Array.isArray(guardrailsRes.value)) {
      const gList = guardrailsRes.value;
      const piiSet = new Set<string>();
      gList.forEach((g: any) => {
        (g.pii_entities || []).forEach((p: any) => piiSet.add(p.type));
      });
      return {
        ...defaults,
        total: gList.length,
        active: gList.filter((g: any) => g.status === 'active').length,
        piiTypes: Array.from(piiSet),
        live: true,
      };
    }
    return defaults;
  })();

  // Parse invocation logs
  const invocationLogs = invocationRes.status === 'fulfilled'
    ? { totalCalls: invocationRes.value.total_calls || 0, live: invocationRes.value.live ?? false }
    : { totalCalls: 0, live: false };

  // Parse CloudTrail
  const cloudTrail = trailRes.status === 'fulfilled'
    ? { totalCallers: trailRes.value.total_callers || 0, live: trailRes.value.live ?? false }
    : { totalCallers: 0, live: false };

  // Parse Config compliance
  const configCompliance = configRes.status === 'fulfilled'
    ? {
        totalRules: configRes.value.total_rules || 0,
        compliantRules: configRes.value.compliant || 0,
        live: configRes.value.live ?? false,
      }
    : { totalRules: 0, compliantRules: 0, live: false };

  // Parse Security
  const security = securityRes.status === 'fulfilled'
    ? {
        totalFindings: securityRes.value.total_findings || 0,
        critical: securityRes.value.critical || 0,
        high: securityRes.value.high || 0,
        live: securityRes.value.live ?? false,
      }
    : { totalFindings: 0, critical: 0, high: 0, live: false };

  // Parse Service Approvals. This route returns a bare array with no honest-degrade
  // triple, so a successful fetch IS the liveness signal — including an empty array,
  // which is a measured "no approval runs exist" rather than an absent feed.
  const serviceApprovals = (approvalsRes.status === 'fulfilled' && Array.isArray(approvalsRes.value))
    ? {
        total: approvalsRes.value.length,
        completed: approvalsRes.value.filter((a: any) => a.status === 'completed').length,
        live: true,
      }
    : { total: 0, completed: 0, live: false };

  // Parse Glue Data Quality — `live` is true only when the catalog is live AND
  // has quality rules (see govern_data_catalog route), so pass_rate is a real
  // Glue DQ measurement when present.
  const dataQuality = qualityRes.status === 'fulfilled'
    ? {
        live: !!qualityRes.value?.live,
        passRate: typeof qualityRes.value?.pass_rate === 'number' ? qualityRes.value.pass_rate : null,
        totalRules: qualityRes.value?.total_rules || 0,
        passing: qualityRes.value?.passing || 0,
      }
    : { live: false, passRate: null, totalRules: 0, passing: 0 };

  return { guardrails, invocationLogs, cloudTrail, configCompliance, security, serviceApprovals, dataQuality };
}

async function fetchJson(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function useDataReadiness(): DataReadinessResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [rawData, setRawData] = useState<RawData | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchAll = async () => {
      try {
        const [
          guardrailsRes,
          invocationRes,
          trailRes,
          configRes,
          securityRes,
          approvalsRes,
          qualityRes,
        ] = await Promise.allSettled([
          fetchJson(`${API_BASE}/api/v1/guardrails`),
          fetchJson(`${API_BASE}/api/v1/govern/invocation-safety/telemetry`),
          fetchJson(`${API_BASE}/api/v1/govern/trail/ai-callers`),
          fetchJson(`${API_BASE}/api/v1/govern/posture/config-compliance`),
          fetchJson(`${API_BASE}/api/v1/govern/security/posture`),
          fetchJson(`${API_BASE}/api/v1/service-approval/runs`),
          governDataCatalogApi.quality(),
        ]);

        if (!cancelled) {
          setRawData(parseReadinessSignals({
            guardrails: guardrailsRes,
            invocation: invocationRes,
            trail: trailRes,
            config: configRes,
            security: securityRes,
            approvals: approvalsRes,
            quality: qualityRes,
          }));
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load readiness data');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchAll();
    return () => { cancelled = true; };
  }, [refreshKey]);

  return {
    ...useReadinessResult(rawData, loading, error),
    refresh: () => setRefreshKey(k => k + 1),
  };
}

/**
 * Build the seven readiness dimensions from the parsed signals. Pure and exported for
 * the same reason as `parseReadinessSignals`: the `scored` gates are the honesty
 * invariant of this whole module and they need to be verifiable.
 */
export function buildReadinessDimensions(rawData: RawData): ReadinessDimension[] {
  const { guardrails, invocationLogs, cloudTrail, configCompliance, security, serviceApprovals, dataQuality } = rawData;
  const qualityMeasured = dataQuality.live && dataQuality.passRate != null;
  const qualityPct = qualityMeasured ? Math.round(dataQuality.passRate as number) : 0;

  // Build dimensions from live data
  return [
      {
        id: 'protection',
        name: 'Data Protection',
        // Gated on guardrails.live. The ladder's bottom rung is a non-zero 20, and
        // `defaults` above sets {active: 0, live: false} when the fetch fails — so an
        // UNREAD guardrail feed used to score 20 and pool into overallScore. A source
        // nobody could read is not a source that scored badly; it is excluded.
        score: guardrails.active >= 3 ? 95 : guardrails.active >= 1 ? 70 : 20,
        maxScore: 100,
        target: 80,
        status: guardrails.active >= 3 ? 'met' : guardrails.active >= 1 ? 'at-risk' : 'not-met',
        description: 'Bedrock Guardrails protecting AI inputs/outputs from sensitive data exposure.',
        source: 'Bedrock Guardrails',
        sourceDetail: `${guardrails.active} active guardrails`,
        findings: guardrails.active > 0
          ? [`${guardrails.active} guardrails actively protecting data`, `${guardrails.total} total configured`]
          : ['No active guardrails configured', 'AI inputs/outputs are unprotected'],
        actions: guardrails.active >= 3
          ? ['Maintain current coverage', 'Review guardrail metrics regularly']
          : ['Create Bedrock Guardrails for each agent', 'Configure PII/PHI filters'],
        live: guardrails.live,
        scored: guardrails.live,
        thresholdBasis:
          'Module heuristic (not configured policy): 3+ active guardrails → 95, 1-2 → 70, none → a 20 floor. '
          + 'The 20 is an arbitrary floor, not a measurement; target 80 is also set in this module.',
      },
      {
        id: 'pii',
        name: 'PII Coverage',
        // NOT SCORED. The numerator is measured (distinct PII entity types across the live
        // guardrail catalog) but the DENOMINATOR is PII_COVERAGE_TARGET — a hardcoded 20.
        // A percentage whose denominator is invented is not a measurement, so it must not
        // enter the pooled headline score or anchor the radar. DataGovernanceLanding
        // already badges this identical metric Mock for exactly this reason; this is the
        // same conclusion applied to the readiness ladder.
        //
        // The measured count survives in `sourceDetail` / `findings`, which is the honest
        // part of this signal. To make this dimension scored, the fix is NOT to raise the
        // constant: it is to supply a measured set of EXPECTED PII types for this estate
        // (e.g. from data-classification policy) and divide by that.
        score: Math.min(100, Math.round((guardrails.piiTypes.length / PII_COVERAGE_TARGET) * 100)),
        maxScore: 100,
        target: 80,
        status: guardrails.piiTypes.length >= 15 ? 'met' : guardrails.piiTypes.length >= 8 ? 'at-risk' : 'not-met',
        description: 'Coverage of personally identifiable information types in guardrail configurations.',
        source: 'Guardrail PII Entities',
        sourceDetail: `${guardrails.piiTypes.length} PII types protected (count is measured; coverage % is not)`,
        findings: guardrails.piiTypes.length > 0
          ? [`Protecting ${guardrails.piiTypes.length} PII types`, `Includes: ${guardrails.piiTypes.slice(0, 4).join(', ')}${guardrails.piiTypes.length > 4 ? '...' : ''}`]
          : ['No PII types configured', 'Sensitive data may be exposed'],
        actions: guardrails.piiTypes.length >= 15
          ? ['Review for missing PII types', 'Add domain-specific patterns']
          : ['Add common PII types (SSN, email, phone)', 'Configure PHI types for healthcare data'],
        live: guardrails.live,
        scored: false,
        thresholdBasis:
          `Not scored: the coverage % divides the measured PII-type count by PII_COVERAGE_TARGET (${PII_COVERAGE_TARGET}), `
          + 'a constant in this module rather than a measured set of expected PII types for this estate. '
          + 'The met/at-risk cut-offs (15 / 8 types) are module heuristics on the raw count, not configured policy.',
      },
      {
        id: 'audit',
        name: 'Audit Trail',
        // Gated on invocationLogs.live. Same 20-floor defect as Data Protection: a failed
        // telemetry fetch defaults to {totalCalls: 0} and used to score 20 on the strength
        // of nothing having been read.
        score: invocationLogs.totalCalls > 1000 ? 95 : invocationLogs.totalCalls > 100 ? 75 : invocationLogs.totalCalls > 0 ? 50 : 20,
        maxScore: 100,
        target: 80,
        status: invocationLogs.totalCalls > 1000 ? 'met' : invocationLogs.totalCalls > 100 ? 'at-risk' : 'not-met',
        description: 'Model invocation logging for compliance and audit requirements.',
        source: 'Bedrock Invocation Logs',
        sourceDetail: `${invocationLogs.totalCalls.toLocaleString()} invocations logged`,
        findings: invocationLogs.totalCalls > 0
          ? [`${invocationLogs.totalCalls.toLocaleString()} invocations tracked`, `CloudTrail tracking ${cloudTrail.totalCallers} AI callers`]
          : ['Invocation logging not enabled', 'No audit trail for AI usage'],
        actions: invocationLogs.totalCalls > 1000
          ? ['Set up log retention policies', 'Configure alerts for anomalies']
          : ['Enable Bedrock model invocation logging', 'Configure CloudTrail for Bedrock events'],
        live: invocationLogs.live,
        scored: invocationLogs.live,
        thresholdBasis:
          'Module heuristic (not configured policy): >1000 logged invocations → 95, >100 → 75, >0 → 50, none → a 20 floor. '
          + 'Invocation VOLUME is a proxy for "logging is on", not a measure of audit-trail completeness or retention.',
      },
      {
        id: 'compliance',
        name: 'Compliance Posture',
        // Gated: with no evaluated Config rules there is no denominator, so the `: 0`
        // branch meant "AWS Config is not enabled" — and it rendered into the headline
        // score as a measured 0/100, i.e. "every rule failed". Those are opposite claims.
        // This is the same fix the Security dimension below already documents; Compliance
        // was missed. Also requires `live`: a Config response that does not assert `live`
        // never claimed to be measured (see the `?? false` note above), and scoring it
        // would reintroduce the defect fix 1 closes.
        score: configCompliance.totalRules > 0
          ? Math.round((configCompliance.compliantRules / configCompliance.totalRules) * 100)
          : 0,
        maxScore: 100,
        target: 90,
        status: configCompliance.totalRules > 0 && (configCompliance.compliantRules / configCompliance.totalRules) >= 0.9
          ? 'met'
          : configCompliance.totalRules > 0 && (configCompliance.compliantRules / configCompliance.totalRules) >= 0.7
            ? 'at-risk'
            : 'not-met',
        description: 'AWS Config rule compliance for infrastructure governance.',
        source: 'AWS Config',
        sourceDetail: configCompliance.totalRules > 0
          ? `${configCompliance.compliantRules}/${configCompliance.totalRules} rules compliant`
          : 'Not measured (no AWS Config rules evaluated)',
        findings: configCompliance.totalRules > 0
          ? [`${configCompliance.compliantRules} of ${configCompliance.totalRules} rules compliant`, `${configCompliance.totalRules - configCompliance.compliantRules} rules non-compliant`]
          : ['AWS Config not configured', 'No compliance rules evaluated'],
        actions: configCompliance.compliantRules === configCompliance.totalRules
          ? ['Maintain compliance posture', 'Add AI-specific config rules']
          : ['Review non-compliant resources', 'Remediate configuration drift'],
        live: configCompliance.live,
        scored: configCompliance.live && configCompliance.totalRules > 0,
        thresholdBasis:
          'Score is the measured compliant/total ratio of evaluated AWS Config rules — the one dimension here '
          + 'that is a real percentage rather than a step-ladder. The met/at-risk cut-offs (90% / 70%) and the '
          + 'target 90 are module heuristics, not configured policy. With no evaluated rules this is not scored.',
      },
      {
        id: 'security',
        name: 'Security Posture',
        // Gated on security.live: a non-live/empty feed defaults to {totalFindings:0}
        // which would otherwise score a perfect 100 and inflate overallScore. When the
        // feed is not live we treat it as "not measured" (score 0, scored:false) so it
        // is excluded from the scored radar / overall — mirroring the Data Quality dimension.
        score: !security.live ? 0
          : security.totalFindings === 0 ? 100
          : security.critical > 0 ? 30
          : security.high > 5 ? 50
          : security.high > 0 ? 70
          : 85,
        maxScore: 100,
        target: 80,
        status: !security.live ? 'not-met'
          : security.critical === 0 && security.high <= 5 ? 'met'
          : security.critical === 0 ? 'at-risk'
          : 'not-met',
        description: 'Security findings from GuardDuty, Macie, and Inspector.',
        source: 'Security Hub',
        sourceDetail: `${security.totalFindings} findings (${security.critical} critical, ${security.high} high)`,
        findings: security.totalFindings > 0
          ? [`${security.totalFindings} total security findings`, `${security.critical} critical, ${security.high} high severity`]
          : ['No security findings detected', 'Security services may not be enabled'],
        actions: security.critical > 0
          ? ['Address critical findings immediately', 'Review high-severity findings']
          : ['Maintain security monitoring', 'Enable GuardDuty if not active'],
        live: security.live,
        scored: security.live,
        thresholdBasis:
          'Module heuristic (not configured policy): 0 findings → 100, any critical → 30, >5 high → 50, any high → 70, else 85. '
          + 'The finding COUNTS are measured; the mapping onto 0-100 is chosen here. Target 80 is also set in this module.',
      },
      {
        id: 'access',
        name: 'Access Governance',
        // Gated on serviceApprovals.live. Same 20-floor defect: a failed /service-approval/runs
        // fetch defaults to {total: 0, completed: 0} and used to score 20 unmeasured.
        // NOTE on the remaining honest-but-blunt case: an EMPTY array is a successful read,
        // so `live` is true and zero approvals still scores the 20 floor. That is a measured
        // zero scored against a module-chosen floor rather than a fabrication — it is called
        // out in `thresholdBasis` below so the floor is never read as evidence of governance.
        score: serviceApprovals.completed > 3 ? 90 : serviceApprovals.completed > 0 ? 70 : serviceApprovals.total > 0 ? 40 : 20,
        maxScore: 100,
        target: 75,
        status: serviceApprovals.completed > 3 ? 'met' : serviceApprovals.completed > 0 ? 'at-risk' : 'not-met',
        description: 'Service approval workflows for controlled access to AI resources.',
        source: 'Service Approvals',
        sourceDetail: `${serviceApprovals.completed} approvals completed`,
        findings: serviceApprovals.total > 0
          ? [`${serviceApprovals.completed} of ${serviceApprovals.total} approvals completed`, 'Access governance workflows in place']
          : ['No service approval workflows', 'Ad-hoc access to AI resources'],
        actions: serviceApprovals.completed > 3
          ? ['Review pending approvals', 'Audit completed approvals quarterly']
          : ['Implement service approval process', 'Define approval gates for AI access'],
        live: serviceApprovals.live,
        scored: serviceApprovals.live,
        thresholdBasis:
          'Module heuristic (not configured policy): >3 completed approvals → 90, 1-3 → 70, some pending → 40, none → a 20 floor. '
          + 'Approval COUNTS are a proxy for process existence; the 20 floor is arbitrary and is not evidence that any access control exists.',
      },
      {
        id: 'quality',
        name: 'Data Quality',
        // Scored from the REAL AWS Glue Data Quality pass-rate when Glue DQ is integrated
        // (dataQuality.live). Until then it stays "not measured" (score 0, scored:false) so
        // a placeholder can't inflate readiness — presence of a guardrail is NOT a
        // data-quality measurement.
        score: qualityPct,
        maxScore: 100,
        target: 80,
        status: qualityMeasured
          ? (qualityPct >= 90 ? 'met' : qualityPct >= 70 ? 'at-risk' : 'not-met')
          : 'not-met',
        description: qualityMeasured
          ? 'Dataset quality validation from AWS Glue Data Quality rule results.'
          : 'Dataset quality validation. Not measured here — requires AWS Glue Data Quality.',
        source: 'AWS Glue Data Quality',
        sourceDetail: qualityMeasured
          ? `${dataQuality.passing}/${dataQuality.totalRules} rules passing (${qualityPct}%)`
          : 'Not measured (Glue Data Quality not integrated)',
        findings: qualityMeasured
          ? [
              `${dataQuality.passing} of ${dataQuality.totalRules} Glue quality rules passing`,
              `${qualityPct}% pass rate across evaluated datasets`,
            ]
          : [
              'Data-quality is not measured from the current live signals',
              'A guardrail existing is not a measure of dataset quality',
              'Enable AWS Glue Data Quality for real dataset validation scores',
            ],
        actions: qualityMeasured
          ? (qualityPct >= 90
              ? ['Maintain quality rulesets', 'Add rules for new AI datasets']
              : ['Investigate failing quality rules', 'Remediate datasets below threshold'])
          : ['Enable AWS Glue Data Quality', 'Define quality rules for AI datasets'],
        live: dataQuality.live,
        scored: qualityMeasured,
        thresholdBasis:
          'Score is the measured AWS Glue Data Quality pass-rate when Glue DQ is integrated. '
          + 'The met/at-risk cut-offs (90% / 70%) and the target 80 are module heuristics, not configured policy.',
      },
  ];
}

export type ReadinessSummary = Pick<
  DataReadinessResult,
  'overallScore' | 'overallTarget' | 'status' | 'liveSourcesCount' | 'totalSourcesCount'
>;

/**
 * Pool the dimensions into the headline figure. Pure and exported.
 *
 * Only SCORED dimensions contribute, so a dimension that admits it was not measured is
 * excluded rather than contributing its step-ladder floor (20) or a hard 0.
 */
export function summarizeReadiness(dimensions: ReadinessDimension[]): ReadinessSummary {
  // pooledScore applies the ONE pooled Sum(score)/Sum(maxScore) denominator.
  const scoredDimensions = dimensions.filter(d => d.scored !== false);
  // `null` when EVERY dimension gated itself out. pooledScore returns 0 for an empty
  // set, which would publish "0/100 — Not Ready" off the back of zero measurements;
  // that state became reachable the moment these dimensions got honest `scored` gates.
  const overallScore = scoredDimensions.length > 0 ? pooledScore(scoredDimensions) : null;

  return {
    overallScore,
    overallTarget: READINESS_OVERALL_TARGET,
    // With no score there is no verdict. 'not-ready' is the safe fallback for the
    // status union, but consumers must branch on `overallScore == null` first and show
    // "not measured" rather than asserting the estate failed.
    status: overallScore == null ? 'not-ready'
      : overallScore >= READINESS_OVERALL_TARGET ? 'ai-ready'
      : overallScore >= 60 ? 'partially-ready'
      : 'not-ready',
    liveSourcesCount: dimensions.filter(d => d.live).length,
    totalSourcesCount: dimensions.length,
  };
}

/** Number of dimensions the ladder defines, used before any signal has been parsed. */
export const READINESS_DIMENSION_COUNT = 7;

function useReadinessResult(
  rawData: RawData | null,
  loading: boolean,
  error: string | null,
): Omit<DataReadinessResult, 'refresh'> {
  return useMemo<Omit<DataReadinessResult, 'refresh'>>(() => {
    if (!rawData) {
      return {
        loading,
        error,
        // `null`, not 0. Nothing has been fetched yet (or the fetch failed outright), so
        // there is no score — and a literal 0 claims a measured total failure. The
        // `loading` guards in the consumers happen to mask this today, but a render-order
        // change is all it takes for an invented 0/100 to reach a screen.
        overallScore: null,
        overallTarget: READINESS_OVERALL_TARGET,
        dimensions: [],
        status: 'not-ready',
        liveSourcesCount: 0,
        totalSourcesCount: READINESS_DIMENSION_COUNT,
      };
    }
    const dimensions = buildReadinessDimensions(rawData);
    return { loading, error, dimensions, ...summarizeReadiness(dimensions) };
  }, [rawData, loading, error]);
}

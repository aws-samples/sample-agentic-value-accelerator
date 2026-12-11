/**
 * useDataQuality — Compute data quality metrics from live AWS data
 *
 * Sources:
 * 1. Guardrail metrics (block/allow/anonymize rates)
 * 2. AWS Config compliance as infrastructure quality proxy
 * 3. Glue Data Quality (if available)
 *
 * No user deployment required for basic metrics.
 */

import { useState, useEffect, useMemo } from 'react';
import { pooledScore } from './dataReadinessEngine';
import type { SettledPayload } from './useDataReadiness';

const API_BASE = import.meta.env.VITE_API_URL || '';

export interface QualityRule {
  id: string;
  name: string;
  source: string;
  dimension: string;
  dataset: string;
  threshold: string;
  actual: string;
  status: 'pass' | 'fail';
  lastRun: string;
  live: boolean;
  /**
   * How many underlying checks this row stands in for, and how many of them
   * passed. Most rows are a single check (1 / 0-or-1), but the AWS Config row
   * summarises every evaluated Config rule, so it carries its own counts and is
   * pooled with that weight rather than counting as one rule.
   */
  checkCount: number;
  passedCheckCount: number;
}

export interface QualityMetric {
  label: string;
  value: number;
  /**
   * The MEASURED population `value` is out of, or `null` when no measured denominator
   * exists. `null` is not zero and not "unknown-so-assume-something": it means this
   * metric is a bare count, and the UI must render it without a denominator. A constant
   * target must never be passed here — rendering `value / <constant>` under a live badge
   * presents an invented denominator as a measured population.
   */
  total: number | null;
  unit: string;
  status: 'good' | 'warning' | 'critical';
  source: string;
  live: boolean;
  /** Provenance / caveat shown as the card's tooltip. Used to state heuristic cut-offs. */
  note?: string;
}

export interface DataQualityResult {
  loading: boolean;
  error: string | null;
  rules: QualityRule[];
  metrics: QualityMetric[];
  /**
   * Pooled Sum(passedChecks) / Sum(totalChecks) coverage, 0-100, or `null` when there
   * are no checks to pool. `null` is NOT 0%: a literal 0 claims every check failed,
   * which is the opposite of "no checks ran".
   */
  passRate: number | null;
  totalRules: number;
  passedRules: number;
  failedRules: number;
  /** Underlying checks behind `passRate` (rows weighted by their own counts). */
  totalChecks: number;
  passedChecks: number;
  liveSourcesCount: number;
  hasGlueQuality: boolean;
  refresh: () => void;
}

async function fetchJson(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The parsed signals the quality view is built from. */
export interface QualityRawData {
  guardrails: any[];
  configCompliance: { totalRules: number; compliantRules: number; live: boolean };
  glueQuality: { rules: any[]; live: boolean };
}

/** The settled API responses, in the order they are fetched. */
export interface QualityResponses {
  guardrails: SettledPayload;
  config: SettledPayload;
  glue: SettledPayload;
}

/**
 * Parse the settled API responses into the three signals. Pure and exported so the
 * `live ?? false` rule is testable — this project's vitest setup has no jsdom and no
 * React Testing Library, so a hook body cannot be rendered in a test.
 */
export function parseQualitySignals(res: QualityResponses): QualityRawData {
  const { guardrails: guardrailsRes, config: configRes, glue: glueRes } = res;

  let guardrails: any[] = [];
  if (guardrailsRes.status === 'fulfilled' && Array.isArray(guardrailsRes.value)) {
    guardrails = guardrailsRes.value;
  }

  let configCompliance = { totalRules: 0, compliantRules: 0, live: false };
  if (configRes.status === 'fulfilled') {
    configCompliance = {
      totalRules: configRes.value.total_rules || 0,
      compliantRules: configRes.value.compliant || 0,
      // `?? false`, matching its glueQuality sibling below. A response with no `live`
      // field is one that never claimed to be measured, so defaulting to `true`
      // promoted "the backend did not say" into a Live badge on a compliance figure -
      // the one direction of error nobody investigates.
      live: configRes.value.live ?? false,
    };
  }

  let glueQuality = { rules: [] as any[], live: false };
  if (glueRes.status === 'fulfilled') {
    glueQuality = {
      rules: glueRes.value.rules || [],
      live: glueRes.value.live ?? false,
    };
  }

  return { guardrails, configCompliance, glueQuality };
}

export function useDataQuality(): DataQualityResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [rawData, setRawData] = useState<QualityRawData | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const fetchAll = async () => {
      try {
        const [guardrailsRes, configRes, glueRes] = await Promise.allSettled([
          fetchJson(`${API_BASE}/api/v1/guardrails`),
          fetchJson(`${API_BASE}/api/v1/govern/posture/config-compliance`),
          fetchJson(`${API_BASE}/api/v1/govern/data-catalog/quality`).catch(() => ({ rules: [], live: false })),
        ]);

        if (!cancelled) {
          setRawData(parseQualitySignals({ guardrails: guardrailsRes, config: configRes, glue: glueRes }));
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load quality data');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchAll();
    return () => { cancelled = true; };
  }, [refreshKey]);

  const result = useMemo(() => {
    if (!rawData) return { loading, error, ...EMPTY_QUALITY };
    return { loading, error, ...deriveQuality(rawData) };
  }, [rawData, loading, error]);

  return {
    ...result,
    refresh: () => setRefreshKey(k => k + 1),
  };
}

/** Everything the quality view derives, with no loading/error/refresh plumbing. */
export type QualityDerived = Omit<DataQualityResult, 'loading' | 'error' | 'refresh'>;

/**
 * The "nothing fetched" shape. `passRate` is `null`, not 0 — see the field docs: a
 * literal 0 claims every check failed, which is the opposite of "no checks ran".
 */
export const EMPTY_QUALITY: QualityDerived = {
  rules: [],
  metrics: [],
  passRate: null,
  totalRules: 0,
  passedRules: 0,
  failedRules: 0,
  totalChecks: 0,
  passedChecks: 0,
  liveSourcesCount: 0,
  hasGlueQuality: false,
};

/** Derive the quality rows, metrics and pooled pass rate. Pure and exported for test. */
export function deriveQuality(rawData: QualityRawData): QualityDerived {
    const { guardrails, configCompliance, glueQuality } = rawData;
    const rules: QualityRule[] = [];
    const metrics: QualityMetric[] = [];
    let liveCount = 0;

    // Build quality rules from guardrails (as content quality proxy)
    guardrails.filter(g => g.status === 'active').forEach(g => {
      const piiCount = g.pii_entities?.length || 0;
      const filterCount = g.content_filters?.length || 0;

      if (piiCount > 0) {
        rules.push({
          id: `${g.template_id}-pii`,
          name: `PII Protection (${g.name})`,
          source: 'Bedrock Guardrails',
          dimension: 'Privacy',
          dataset: 'All AI inputs/outputs',
          threshold: '≥10 PII types',
          actual: `${piiCount} types`,
          status: piiCount >= 10 ? 'pass' : 'fail',
          lastRun: 'Real-time',
          live: true,
          checkCount: 1,
          passedCheckCount: piiCount >= 10 ? 1 : 0,
        });
      }

      if (filterCount > 0) {
        rules.push({
          id: `${g.template_id}-filter`,
          name: `Content Filters (${g.name})`,
          source: 'Bedrock Guardrails',
          dimension: 'Safety',
          dataset: 'All AI inputs/outputs',
          threshold: '≥3 filters',
          actual: `${filterCount} filters`,
          status: filterCount >= 3 ? 'pass' : 'fail',
          lastRun: 'Real-time',
          live: true,
          checkCount: 1,
          passedCheckCount: filterCount >= 3 ? 1 : 0,
        });
      }
    });

    // Add metrics from guardrails
    if (guardrails.length > 0) {
      liveCount++;
      const activeCount = guardrails.filter(g => g.status === 'active').length;
      metrics.push({
        label: 'Active Guardrails',
        value: activeCount,
        total: guardrails.length,
        unit: 'guardrails',
        status: activeCount >= 3 ? 'good' : activeCount >= 1 ? 'warning' : 'critical',
        source: 'Bedrock',
        live: true,
      });

      const totalPii = new Set(guardrails.flatMap(g => (g.pii_entities || []).map((p: any) => p.type))).size;
      metrics.push({
        label: 'PII Types Protected',
        value: totalPii,
        // `null`, NOT PII_COVERAGE_TARGET. The numerator is measured (distinct PII entity
        // types across the live guardrail catalog), but PII_COVERAGE_TARGET is a constant
        // (20) declared in dataReadinessEngine — a TARGET, not a measured population. It
        // was rendered as "24 / 20 types" beside a green live dot, under a Live badge:
        // an invented denominator presented as a measurement. (It also exceeded itself,
        // which is the giveaway that it was never a population.) There is no measured set
        // of expected PII types for this estate, so this metric is now a bare count with
        // no denominator — matching DataGovernanceLanding, which badges the identical
        // metric Mock for exactly this reason.
        total: null,
        unit: 'types',
        // Cut-offs are MODULE HEURISTICS on the raw count, not configured policy and not
        // a percentage of anything. With the invented denominator gone there is no longer
        // a 15/8-against-20 mismatch to reconcile: these grade an absolute type count.
        status: totalPii >= 15 ? 'good' : totalPii >= 8 ? 'warning' : 'critical',
        source: 'Guardrails',
        live: true,
        note: 'Measured count of distinct PII entity types across live Bedrock guardrails. '
          + 'No denominator: there is no measured set of expected PII types for this estate, and the '
          + 'PII_COVERAGE_TARGET constant is a target, not a population. The good/warning cut-offs '
          + '(15 / 8 types) are module heuristics, not configured policy.',
      });
    }

    // Add config compliance as infrastructure quality
    if (configCompliance.totalRules > 0) {
      liveCount++;
      const complianceRate = Math.round((configCompliance.compliantRules / configCompliance.totalRules) * 100);
      rules.push({
        id: 'config-compliance',
        name: 'Infrastructure Compliance',
        source: 'AWS Config',
        dimension: 'Compliance',
        dataset: 'AWS Resources',
        threshold: '≥90%',
        actual: `${complianceRate}%`,
        status: complianceRate >= 90 ? 'pass' : 'fail',
        lastRun: 'Continuous',
        live: configCompliance.live,
        // One row, but it summarises every evaluated AWS Config rule — carry the
        // real rule counts so pooling weights it accordingly.
        checkCount: configCompliance.totalRules,
        passedCheckCount: configCompliance.compliantRules,
      });

      metrics.push({
        label: 'Config Compliance',
        value: configCompliance.compliantRules,
        total: configCompliance.totalRules,
        unit: 'rules',
        status: complianceRate >= 90 ? 'good' : complianceRate >= 70 ? 'warning' : 'critical',
        source: 'AWS Config',
        live: configCompliance.live,
      });
    }

    // Add Glue Data Quality rules if available
    if (glueQuality.live && glueQuality.rules.length > 0) {
      liveCount++;
      glueQuality.rules.forEach((r: any) => {
        rules.push({
          id: `glue-${r.rule_name}`,
          name: r.rule_name,
          source: 'Glue Data Quality',
          dimension: r.dimension || 'Overall',
          dataset: r.dataset,
          threshold: '≥80%',
          // `!= null`, not truthiness. A real Glue DQ score of 0 is falsy, so a dataset
          // that scored 0% — a total, measured quality failure — rendered as '-', which
          // this table uses to mean "not measured". The inverse of the usual defect: a
          // genuine failure disappeared instead of a fabrication appearing.
          actual: r.score != null ? `${Math.round(r.score * 100)}%` : '-',
          status: r.status === 'pass' ? 'pass' : 'fail',
          lastRun: r.last_run || '-',
          live: true,
          checkCount: 1,
          passedCheckCount: r.status === 'pass' ? 1 : 0,
        });
      });
    }

    // Calculate totals. Row counts describe the table; the pass rate pools every
    // row's OWN check counts under ONE denominator — Sum(passed) / Sum(total) —
    // so the single AWS Config row is weighted by the Config rules it summarises
    // instead of counting as one rule beside the per-guardrail and Glue rows.
    const passedRules = rules.filter(r => r.status === 'pass').length;
    const failedRules = rules.filter(r => r.status === 'fail').length;
    const passedChecks = rules.reduce((sum, r) => sum + r.passedCheckCount, 0);
    const totalChecks = rules.reduce((sum, r) => sum + r.checkCount, 0);
    // `null` with no checks to pool. pooledScore returns 0 for an empty set, and a
    // headline "0%" pass rate for an account with no quality checks is a measured-failure
    // claim about something nobody evaluated.
    const passRate = totalChecks > 0
      ? pooledScore(rules.map(r => ({ score: r.passedCheckCount, maxScore: r.checkCount })))
      : null;

    return {
      rules,
      metrics,
      passRate,
      totalRules: rules.length,
      passedRules,
      failedRules,
      totalChecks,
      passedChecks,
      liveSourcesCount: liveCount,
      hasGlueQuality: glueQuality.live && glueQuality.rules.length > 0,
    };
}

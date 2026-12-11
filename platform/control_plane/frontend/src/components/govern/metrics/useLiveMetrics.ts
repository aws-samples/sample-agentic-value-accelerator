/**
 * useLiveMetrics — Wires live AWS data into the scorecard metrics.
 *
 * The metric contract (metricContract.ts) defines the SHAPE of metrics.
 * The per-module files (modelMetrics.ts, finopsMetrics.ts, etc.) define the
 * EXPECTED values and structure. This hook REPLACES the hardcoded actuals
 * with live data from governXxxApi calls.
 *
 * Strategy: fetch live data once, then patch the hardcoded actuals with real
 * values where available. Metrics without live data sources retain their
 * illustrative values (marked appropriately).
 */
import { useState, useEffect, useMemo } from 'react';
import {
  governModelsApi,
  governGuardrailsApi,
  governRiskPostureApi,
  governEvalsApi,
  governCostApi,
  governTrailApi,
  governPostureApi,
  governSageMakerApi,
  businessCasesApi,
  governAuditApi,
  type BusinessCase,
  type GovernAuditEvent,
} from '../../../api/client';
import { modelMetricRows } from './modelMetrics';
import { finopsRows } from './finopsMetrics';
import { auditMetricRows } from './auditMetrics';
import { dataQualityRows, dataQualityComposite } from './dataMetrics';
import { riskMetricRows, aggregateRiskMetric, residualPostureMetric } from './riskMetrics';
import { suppressUnmeasuredActuals } from '../finopsHonestyDerive';
import type { ScoreBasis } from '../governanceSourceLiveness';
import {
  type ComputedMetric,
  type MetricContribution,
  computeVariance,
  ragForVariance,
} from './metricContract';
import { COMMAND_CENTER_COST_MONTHS, deriveCostWindowDays } from '../useAwsCost';

interface LiveMetricsState {
  loading: boolean;
  error: string | null;
  contributions: MetricContribution[];
  /** Every real (non-illustrative) source backing the scorecard — AWS + platform. */
  liveDataSources: string[];
  /**
   * The AWS-telemetry subset of `liveDataSources`. Only these justify a
   * "Live AWS data" claim: each is populated exclusively when the upstream
   * response reported `live: true`. Platform REST sources (Plan business cases,
   * Govern audit log) are real data but are NOT AWS telemetry, so they are
   * deliberately excluded.
   */
  awsLiveDataSources: string[];
}

interface LiveData {
  modelRuntime?: { invocations: number; errors: number; latencyP50: number };
  /**
   * `groundingFailures` is `null` when contextual grounding cannot be observed in the
   * policy breakdown at all — in that case the grounding/hallucination rates are left
   * illustrative instead of asserting a fabricated 0%. See the honesty guard below.
   */
  guardrails?: { total: number; interventions: number; groundingFailures: number | null };
  securityHub?: { critical: number; high: number; total: number };
  configCompliance?: { passing: number; failing: number; pct: number };
  evalJobs?: { completed: number; total: number };
  // SageMaker Model Monitor drift — only populated when the monitor is configured
  // AND the response is live (no fabricated rate when there's no baseline).
  modelMonitor?: { driftDetectionRate: number; violationsCount: number; baselineFeatures: number };
  /**
   * Cost Explorer spend for `COMMAND_CENTER_COST_MONTHS`.
   *
   * `windowDays` is the span the response ITSELF reports, and is null when the period
   * could not be derived. Anything turning `total` into a rate must divide by this and
   * must skip the metric when it is null — a guessed span yields a fabricated rate.
   */
  cost?: { total: number; byModel: Record<string, number>; windowDays: number | null };
  aiCallers?: { recognized: number; unrecognized: number };
  businessCases?: {
    count: number;
    approved: number;
    totalNpv: number;
    totalBenefits: number;
    totalCosts: number;
    portfolioRoi: number;
    portfolioBcr: number;
  };
  auditEvents?: GovernAuditEvent[];
}

export function useLiveMetrics(): LiveMetricsState {
  const [liveData, setLiveData] = useState<LiveData>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    Promise.allSettled([
      governModelsApi.runtimeMetrics(7),
      governGuardrailsApi.telemetry(30),
      governRiskPostureApi.securityHub(200),
      governPostureApi.configCompliance(),
      governEvalsApi.jobs(100),
      // Was byModel(12). This hook feeds the ScorecardStrip that renders ON
      // /govern/command-center, beside tiles fed by GovernanceCommandCenter's own 3-month
      // cost call and by useLiveKPIs — three windows, one page, all badged Live. One
      // constant now, so the page cannot disagree with itself. See COMMAND_CENTER_COST_MONTHS.
      governCostApi.byModel(COMMAND_CENTER_COST_MONTHS),
      governTrailApi.aiCallers(168),
      businessCasesApi.list(),
      governAuditApi.list(),
      governSageMakerApi.modelMonitor(),
    ]).then(results => {
      if (cancelled) return;

      const data: LiveData = {};

      // Model runtime metrics
      const [runtimeResult] = results;
      if (runtimeResult.status === 'fulfilled' && runtimeResult.value.live) {
        const r = runtimeResult.value;
        // AwsModelMetricsResponse exposes fleet_error_rate_pct (not an absolute
        // total_errors); derive the count from the rate.
        data.modelRuntime = {
          invocations: r.total_invocations,
          errors: Math.round(r.total_invocations * (r.fleet_error_rate_pct || 0) / 100),
          latencyP50: r.avg_latency_ms,
        };
      }

      // Guardrails telemetry
      const [, guardrailsResult] = results;
      if (guardrailsResult.status === 'fulfilled' && guardrailsResult.value.live) {
        const g = guardrailsResult.value;
        // ── Why the denominator is ACCOUNT-WIDE (and why that is the correct pairing) ──
        // `groundingFailures` is the contextual-grounding (CG) intervention count from
        // `by_policy`. The backend builds `by_policy` from CloudWatch
        // `InvocationsIntervened` with dimensions GuardrailPolicyType + Operation=
        // ApplyGuardrail and NO GuardrailArn dimension (govern_guardrails_service.
        // _per_policy_metrics), so the CG numerator is inherently account-wide and
        // CANNOT be attributed to an individual guardrail. Per-guardrail invocations
        // come from a separate query keyed on GuardrailArn+Version
        // (_per_guardrail_metrics). Pairing this account-wide numerator with the
        // account-wide `total_invocations` denominator keeps both sides on the same
        // dimension; narrowing the denominator to a subset of guardrails would make the
        // ratio dimensionally MISMATCHED, not more precise. Do not "fix" it that way.
        //
        // ── Honesty guard ──
        // The ratio is only meaningful while contextual grounding is actually in force
        // across the guardrails producing those invocations. This telemetry payload
        // carries no policy configuration at all (AwsGuardrailSummary has no
        // contextual_grounding field, because /guardrails/telemetry only calls
        // bedrock:list_guardrails), so per-guardrail CG config cannot be verified here
        // without a second, slower round trip to /govern/guardrails/list (which does
        // expose it, at the cost of an extra get_guardrail call per guardrail on a page
        // -load path). Conservative stand-in using data already fetched: require that
        // contextual grounding appears in the policy breakdown at all. When it is
        // absent we cannot distinguish "CG enabled, never intervened" (a true 0%) from
        // "CG not configured anywhere" (no signal), so `groundingFailures` is left null
        // and the grounding/hallucination metrics keep their illustrative values rather
        // than publishing a fabricated 0% under a [LIVE] source label.
        // TRADEOFF: this does NOT catch a MIXED fleet (some guardrails with CG, some
        // without), which would understate the rate by inflating the denominator with
        // invocations that could never produce a CG intervention. Detecting that needs
        // the policy config from governGuardrailsApi.list(). Verified 2026-09-04:
        // 7/7 live guardrails report contextual_grounding.enabled === true, so the
        // numerator and denominator cover the same population today.
        const cgPolicies = g.by_policy.filter(p => p.policy_type === 'ContextualGroundingPolicy');
        const groundingFailures = cgPolicies.length > 0
          ? cgPolicies.reduce((s, p) => s + p.interventions, 0)
          : null;
        data.guardrails = {
          total: g.total_invocations,
          interventions: g.total_interventions,
          groundingFailures,
        };
      }

      // Security Hub findings
      const [,, securityResult] = results;
      if (securityResult.status === 'fulfilled' && securityResult.value.live) {
        const s = securityResult.value;
        data.securityHub = {
          critical: s.critical,
          high: s.high,
          total: s.total,
        };
      }

      // Config compliance
      const [,,, configResult] = results;
      if (configResult.status === 'fulfilled' && configResult.value.live) {
        const c = configResult.value;
        data.configCompliance = {
          passing: c.compliant,
          failing: c.non_compliant,
          pct: c.pct_compliant,
        };
      }

      // Eval jobs
      const [,,,, evalsResult] = results;
      if (evalsResult.status === 'fulfilled' && evalsResult.value.live) {
        const e = evalsResult.value;
        data.evalJobs = {
          completed: e.jobs.filter((j: { status: string }) => j.status === 'Completed').length,
          total: e.jobs.length,
        };
      }

      // Cost by model
      const [,,,,, costResult] = results;
      if (costResult.status === 'fulfilled' && costResult.value.live) {
        const c = costResult.value;
        // Cost API returns { by_model: [{ model, amount }], total }. The old code read
        // c.models / m.cost (wrong shape) which threw and was swallowed by the outer
        // .catch(), silently zeroing the live scorecard exactly when cost data WAS live.
        data.cost = {
          total: c.total,
          byModel: Object.fromEntries(c.by_model.map((m) => [m.model, m.amount])),
          // Carried from the response, not inferred from the months argument: the window
          // includes a partial current month, so the request parameter is not the span.
          windowDays: deriveCostWindowDays(c.period_start, c.period_end),
        };
      }

      // AI callers (shadow AI signal)
      const [,,,,,, callersResult] = results;
      if (callersResult.status === 'fulfilled' && callersResult.value.live) {
        const a = callersResult.value;
        // CORRECTED 2026-12-01: this derive REPRODUCED the backend's fabrication
        // independently, and the type change is what exposed it. `recognized` is tri-state
        // now (null = nobody classified this identity), and `!c.recognized` is true for
        // null - so the old filter counted every unclassified caller as "unrecognized" and
        // published a recognized/unrecognized split that was really total/zero.
        //
        // Only callers with a REAL verdict are counted, and when none has one the field is
        // left undefined rather than set to a zero split. A `{recognized: 0, unrecognized:
        // N}` shape is the same misleading finding the backend was publishing, just
        // computed one layer up.
        const classified = a.callers.filter(
          (c: { recognized?: boolean | null }) => c.recognized !== null && c.recognized !== undefined,
        );
        if (classified.length > 0) {
          data.aiCallers = {
            recognized: classified.filter((c: { recognized?: boolean | null }) => c.recognized === true).length,
            unrecognized: classified.filter((c: { recognized?: boolean | null }) => c.recognized === false).length,
          };
        }
      }

      // Business cases from Plan (ROI/NPV/BCR - the financial metrics).
      // NOTE: unlike the AWS calls above there is no `.live` flag to check — this
      // is the platform's own REST API, so "real" means "returned cases with
      // computed financials". It is therefore NOT counted as AWS telemetry when
      // the scorecard decides whether it may claim live AWS data.
      const [,,,,,,, bcResult] = results;
      if (bcResult.status === 'fulfilled') {
        const cases = bcResult.value as BusinessCase[];
        const withFin = cases.filter(bc => bc.computed?.financials);
        if (withFin.length > 0) {
          const totalNpv = withFin.reduce((s, bc) => s + (bc.computed!.financials.npv || 0), 0);
          const totalBenefits = withFin.reduce((s, bc) => s + (bc.computed!.financials.total_benefits || 0), 0);
          const totalCosts = withFin.reduce((s, bc) => s + (bc.computed!.financials.total_costs || 0), 0);
          const approved = cases.filter(bc => bc.status === 'Approved').length;
          data.businessCases = {
            count: withFin.length,
            approved,
            totalNpv,
            totalBenefits,
            totalCosts,
            portfolioRoi: totalCosts > 0 ? (totalBenefits - totalCosts) / totalCosts : 0,
            portfolioBcr: totalCosts > 0 ? totalBenefits / totalCosts : 0,
          };
        }
      }

      // SageMaker Model Monitor — data-quality drift (baseline constraints vs captured).
      // Only claim live when the monitor is configured AND the response is live; the
      // detection rate = share of monitored features passing constraint checks. Leave
      // undefined (illustrative fallback) when there's no baseline to measure against.
      const monitorResult = results[9];
      if (monitorResult.status === 'fulfilled' && monitorResult.value.live && monitorResult.value.monitor_configured) {
        const mm = monitorResult.value;
        let driftDetectionRate: number | null = null;
        if (mm.baseline_features > 0) {
          const clean = Math.max(0, mm.baseline_features - mm.violations_count);
          driftDetectionRate = clean / mm.baseline_features;
        } else if (mm.violations_count === 0) {
          driftDetectionRate = 1.0;
        }
        if (driftDetectionRate !== null) {
          data.modelMonitor = {
            driftDetectionRate,
            violationsCount: mm.violations_count,
            baselineFeatures: mm.baseline_features,
          };
        }
      }

      // Audit events from Govern audit API (platform REST, no `.live` flag —
      // same non-AWS classification as the business cases above).
      // Gate on the READ succeeding, not on the array being non-empty.
      //
      // `events.length > 0` treated a successful-but-empty log as an ABSENT read, so
      // data.auditEvents stayed undefined and the consumer fell back to the
      // INCIDENT_SUMMARY fixture - publishing a mock "3 open / 82.4% resolved" for an
      // account whose audit log is genuinely empty. The same defect was fixed in
      // metrics/auditMetrics.ts; this is its twin on the executive scorecard, which is
      // the more senior surface of the two.
      //
      // [] is a MEASURED ZERO. Only a rejected read should reach a fallback.
      const [,,,,,,,, auditResult] = results;
      if (auditResult.status === 'fulfilled') {
        data.auditEvents = auditResult.value as GovernAuditEvent[];
      }

      setLiveData(data);
      setLoading(false);
    }).catch(e => {
      if (!cancelled) {
        setError(e?.message || 'Failed to load live metrics');
        setLoading(false);
      }
    });

    return () => { cancelled = true; };
  }, []);

  const contributions = useMemo(() => {
    const now = new Date().toISOString();
    const sources: string[] = [];

    // Model metrics — patch with live data
    const modelRows = modelMetricRows().map(m => {
      if (m.id === 'model.grounding' && liveData.guardrails) {
        const { total, groundingFailures } = liveData.guardrails;
        // groundingFailures === null → contextual grounding is not observable in the
        // policy breakdown, so leave the illustrative value rather than claim 100%.
        const actual = total > 0 && groundingFailures !== null ? (total - groundingFailures) / total : null;
        if (actual !== null) {
          sources.push('Bedrock Guardrails');
          const { variance, variancePct } = computeVariance(m.expected, actual);
          return {
            ...m,
            actual,
            variance,
            variancePct,
            rag: ragForVariance(variancePct, m.polarity),
            source: `${m.source} [LIVE]`,
          };
        }
      }
      if (m.id === 'model.hallucination' && liveData.guardrails) {
        const { total, groundingFailures } = liveData.guardrails;
        // Account-wide CG interventions ÷ account-wide guardrail invocations — the
        // dimensionally matched pairing explained at the fetch site above. Suppressed
        // (illustrative fallback) when CG is not observable, so a missing signal never
        // renders as a 0% hallucination rate under [LIVE].
        const actual = total > 0 && groundingFailures !== null ? groundingFailures / total : null;
        if (actual !== null) {
          const { variance, variancePct } = computeVariance(m.expected, actual);
          return {
            ...m,
            actual,
            variance,
            variancePct,
            rag: ragForVariance(variancePct, m.polarity),
            source: `${m.source} [LIVE]`,
          };
        }
      }
      // Model drift — real SageMaker Model Monitor detection rate (replaces the
      // hardcoded illustrative 1.0). Only patched when the monitor is live/configured.
      if (m.id === 'model.drift' && liveData.modelMonitor) {
        const actual = liveData.modelMonitor.driftDetectionRate;
        sources.push('SageMaker Model Monitor');
        const { variance, variancePct } = computeVariance(m.expected, actual);
        return {
          ...m,
          actual,
          variance,
          variancePct,
          rag: ragForVariance(variancePct, m.polarity),
          source: `${m.source} [LIVE]`,
        };
      }
      return m;
    });

    // ── FinOps metrics ────────────────────────────────────────────────────────────────
    // Patch with live AWS cost AND Plan business case financials, then SUPPRESS every
    // row nothing patched (see below the map). All seven `actual`s in finopsMetrics.ts
    // are literals typed into a TS array; `actualMeasured: false` on every one of them
    // says so. Only a row this map actually wires to a source may claim a measurement,
    // and it says so by flipping that flag — which is the single gate the suppression and
    // the board verdict both read.
    const finRows = finopsRows().map(m => {
      // Cost-per-task from AWS Cost Explorer + CloudWatch
      if (m.id === 'finops.cost-per-task' && liveData.modelRuntime && liveData.cost) {
        const invocations = liveData.modelRuntime.invocations;
        const totalCost = liveData.cost.total;
        // ── The cost window is READ, no longer hardcoded ──
        // The normalisation itself was already right: cost and invocations come from
        // different windows, so both are reduced to a daily rate before dividing.
        // What was wrong is that the cost span was a literal `COST_WINDOW_DAYS = 365`
        // describing byModel(12). The moment this call site moved to the page's shared
        // window (3 months) that constant would have overstated the span by ~4x and
        // understated cost per task by the same factor — a fabricated rate under a [LIVE]
        // label, with nothing failing. The span now comes from the response's own period,
        // and when it cannot be derived the metric keeps its illustrative value instead of
        // publishing a guess.
        const costWindowDays = liveData.cost.windowDays;
        const RUNTIME_WINDOW_DAYS = 7;  // runtimeMetrics(7)
        if (invocations > 0 && totalCost > 0 && costWindowDays !== null && costWindowDays > 0) {
          const actual = (totalCost / costWindowDays) / (invocations / RUNTIME_WINDOW_DAYS);
          sources.push('Cost Explorer + CloudWatch');
          const { variance, variancePct } = computeVariance(m.expected, actual);
          return {
            ...m,
            actual,
            variance,
            variancePct,
            rag: ragForVariance(variancePct, m.polarity),
            // Wired to a source, so it is a measurement and may be scored.
            actualMeasured: true,
            // The source names BOTH windows, because this figure is the ratio of two
            // different ones. "Total cost / successful completions" alone invited the
            // reader to assume a single period that does not exist.
            source: `Cost Explorer ${costWindowDays}d ÷ CloudWatch ${RUNTIME_WINDOW_DAYS}d, each as a daily rate [LIVE]`,
          };
        }
      }
      // ── `finops.ai-roi` IS NOT MEASURED, and no longer claims to be ──────────────
      //
      // This row used to be patched from Plan's business cases
      // (`portfolioRoi = (total_benefits - total_costs) / total_costs`) and flipped to
      // `actualMeasured: true` with a `[LIVE]` tag. The previous comment admitted the
      // problem and then shipped it anyway: that figure is Plan's PROJECTED portfolio
      // return over SUBMITTED business cases — forward-looking numbers a human typed into
      // a business-case form — whereas this board row is "AI ROI ($ per $1)", a REALISED
      // return on this estate. finopsMetrics.ts's own audit says the realised figure needs
      // a pre-AI counterfactual, and nothing in this codebase computes one.
      //
      // "Wired to a real source" is not the test. The test is whether the source measures
      // THE QUANTITY THE ROW IS LABELLED WITH, and a projection of a different quantity
      // fails it. Two user-visible counters were inflated by the old behaviour, both in
      // ScorecardStrip: `basis.termsMeasured` ("N/M scored", from `rag !== 'na'` which
      // `suppressUnmeasuredActuals` drives off `actualMeasured`) and `liveCount`
      // ("N/M live", which counts the `[LIVE]` substring in `source`). So the strip
      // reported one more scored term and one more live tile than existed.
      //
      // Leaving it unpatched is the honest treatment, not a regression: the row keeps
      // `actualMeasured: false`, `suppressUnmeasuredActuals` nulls its actual/variance/rag
      // to `'na'`, and `computeGoNoGo` then EXCLUDES it — it is not scored, and critically
      // not zeroed. It surfaces by name in `basis.excluded`, which ScorecardStrip renders
      // in `basisTitle` as "Excluded as unmeasured (not scored, not zeroed)". Note also
      // that excluding it can only make the verdict MORE cautious, never less: GO requires
      // `unmeasured === 0`, so one more excluded term caps the board at 'review'.
      //
      // `sources.push('Plan Business Cases')` is gone from here too — this hook must not
      // name a live source on behalf of a row it did not measure. The projection is still
      // reported as a platform source at the `liveDataSources` site below, where it is
      // attributed to Plan rather than to this board row.
      //
      // To make this GENUINELY measured, wire a realised-return source (actual AI spend
      // from Cost Explorer against an attributed benefit stream with a pre-AI baseline)
      // and only then flip the flag. Do not re-point it at a projection.
      return m;
    });

    // ── Why the suppression is HERE and not only in FinopsMetricsPanel ────────────────
    // It was in that panel only, and deliberately so: finopsMetrics.ts documents that
    // nulling the contract at source would drop three RED board rows and flip
    // `computeGoNoGo` to "GO — all metrics within tolerance", a false all-clear computed
    // from no data. That reasoning was right about the risk and wrong about the fix
    // location, because the render layer is not where the verdict is computed:
    // `computeGoNoGo` and ScorecardStrip's own on-track / needs-attention counters read
    // these rows BEFORE any panel sees them. So the executive strip went on printing
    // "Cost Reduction 18%", "Revenue Uplift 4%" and "AI ROI 2.2x" as board tiles, and the
    // board verdict went on being NO GO because three of those literals band red.
    //
    // Suppressing here instead is safe now because `computeGoNoGo` EXCLUDES `rag: 'na'`
    // rows from the verdict and publishes the surviving denominator, and because
    // `unmeasured > 0` can only ever reach 'review'. The feared false GO is unreachable:
    // GO requires `unmeasured === 0`.
    //
    // Same helper the panel uses, so the two surfaces cannot drift apart on what
    // "unmeasured" strips: actual, variance, variancePct and rag all go together,
    // because a variance against an invented actual is an invented variance.
    const finRowsHonest = suppressUnmeasuredActuals(finRows);

    // Audit metrics — use live audit events when available
    // The GovernAuditEvent shape matches AuditEvent (auditMetrics handles the mapping)
    const auditRows = auditMetricRows(liveData.auditEvents as any);

    // Data metrics — currently no live API, keep as-is
    const dataRows = dataQualityRows();
    const dataComposite = dataQualityComposite(dataRows);

    // Risk metrics — governance process data (not AWS telemetry)
    // The risk register is human-curated; security findings are separate
    const riskRows = riskMetricRows();
    const aggregateRisk = aggregateRiskMetric();
    const residualRisk = residualPostureMetric();

    return [
      { owningModule: 'model' as const, generatedAt: now, metrics: modelRows },
      { owningModule: 'finops' as const, generatedAt: now, metrics: finRowsHonest },
      { owningModule: 'audit' as const, generatedAt: now, metrics: auditRows },
      { owningModule: 'data' as const, generatedAt: now, metrics: [dataComposite, ...dataRows] },
      { owningModule: 'risk' as const, generatedAt: now, metrics: [aggregateRisk, residualRisk, ...riskRows] },
    ];
  }, [liveData]);

  const { liveDataSources, awsLiveDataSources } = useMemo(() => {
    // AWS telemetry. Every block that populates these fields checks the
    // response's own `live` flag first, so presence here == real AWS data.
    const aws: string[] = [];
    if (liveData.modelRuntime) aws.push('CloudWatch AWS/Bedrock');
    if (liveData.guardrails) aws.push('Bedrock Guardrails');
    if (liveData.securityHub) aws.push('SecurityHub');
    if (liveData.configCompliance) aws.push('AWS Config');
    if (liveData.evalJobs) aws.push('Bedrock Evaluations');
    if (liveData.modelMonitor) aws.push('SageMaker Model Monitor');
    if (liveData.cost) aws.push('Cost Explorer');
    if (liveData.aiCallers) aws.push('CloudTrail');

    // Platform REST sources. These endpoints return plain arrays with no `live`
    // flag, so the only honest gate is "did they return records that actually
    // back a rendered metric" — they are listed only when they do, and never as
    // AWS telemetry (otherwise the scorecard could show "Live · 0/N live").
    const platform: string[] = [];
    if (liveData.businessCases && liveData.businessCases.portfolioRoi > 0) {
      platform.push('Plan Business Cases');
    }
    if (liveData.auditEvents && liveData.auditEvents.length > 0) {
      platform.push('Govern Audit API');
    }

    return { liveDataSources: [...aws, ...platform], awsLiveDataSources: aws };
  }, [liveData]);

  return { loading, error, contributions, liveDataSources, awsLiveDataSources };
}

/**
 * Aggregates all module contributions into board-tier metrics for the scorecard.
 */
export function aggregateBoardMetrics(contributions: MetricContribution[]): ComputedMetric[] {
  return contributions
    .flatMap(c => c.metrics)
    .filter(m => m.tier === 'board');
}

/**
 * Computes the Go/No-Go verdict based on risk score and red count.
 */
/** A board verdict plus the denominator it was computed over. */
export interface GoNoGoVerdict {
  verdict: 'go' | 'no-go' | 'review' | 'unknown';
  reason: string;
  /**
   * How many board terms the verdict actually scored, out of how many were attempted,
   * and which ones were dropped. The SAME shape as `governanceSourceLiveness.ScoreBasis`
   * on purpose: a verdict over 4 of 11 terms and one over 11 of 11 are indistinguishable
   * once they are both rendered as the word "CONDITIONAL", so the denominator has to
   * travel with the verdict rather than be recoverable only from the reason string.
   */
  basis: ScoreBasis;
}

/**
 * Board GO / NO-GO verdict.
 *
 * THREE INVERSE-INCENTIVE BUGS WERE FIXED HERE — read before changing it.
 *
 * (1) It counted only `rag === 'red'` and had no arm for `rag === 'na'`. So an estate
 * where NOTHING was measured scored `redCount === 0` and returned
 * `go / "All metrics within tolerance"`. The perverse consequence: as modules across this
 * codebase were corrected to stop publishing fabricated actuals, each one turned a red
 * into an `na` and made the board verdict MORE optimistic. Honest reporting was
 * literally rewarded with a GO.
 *
 * (2) `riskScore = riskMetric?.actual ?? 0` made an UNMEASURED aggregate risk read as
 * zero - the best possible score - so a missing risk measurement sailed past the `> 15`
 * gate. Absent is not safe.
 *
 * (3) The `na` exclusion was correct and had nothing to exclude, because the FinOps rows
 * reaching it still carried fabricated literal actuals with real-looking `rag` bands:
 * three of the four FinOps board rows band RED off numbers nobody measured, which is
 * `redCount > 2` and therefore a NO GO issued over no data at all. The exclusion is only
 * as good as the honesty of the `rag` it filters on, so the suppression now happens
 * upstream in `useLiveMetrics` (see the comment there) and this function's contract is
 * unchanged: `rag: 'na'` means EXCLUDED, never zero and never scored.
 *
 * INVARIANT, and the thing to re-check on any edit: neither GO nor NO GO is reachable
 * from zero measured terms. GO additionally requires `unmeasured === 0`, so a board with
 * any unread term can reach 'review' at best. `basis.fabricated` is the explicit flag for
 * the nothing-measured case; a renderer must map it to a neutral verdict, never a
 * reassuring one (ScorecardStrip maps 'unknown' to NOT ASSESSED in slate, because its
 * ternary otherwise fell through to NO GO — condemning an estate nobody looked at).
 */
export function computeGoNoGo(boardMetrics: ComputedMetric[]): GoNoGoVerdict {
  const measured = boardMetrics.filter(m => m.rag !== 'na');
  const unmeasured = boardMetrics.length - measured.length;
  const redCount = measured.filter(m => m.rag === 'red').length;

  const basis: ScoreBasis = {
    termsMeasured: measured.length,
    termsTotal: boardMetrics.length,
    terms: measured.map(m => m.label),
    excluded: boardMetrics.filter(m => m.rag === 'na').map(m => m.label),
    // True when the verdict rests on nothing. Only the 'unknown' arm below can be
    // reached in that state.
    fabricated: measured.length === 0,
  };

  const riskMetric = boardMetrics.find(m => m.id === 'risk.aggregate-score');
  // No `?? 0`: an unmeasured risk score must not be treated as a passing one.
  const riskScore = riskMetric?.rag !== 'na' ? riskMetric?.actual ?? null : null;

  // Nothing measured at all - a verdict here would be an assertion about an estate
  // nobody looked at, which is the defect this function used to have.
  if (measured.length === 0) {
    return {
      verdict: 'unknown',
      reason: boardMetrics.length
        ? `No board metric is measured (${boardMetrics.length} unmeasured) — no verdict`
        : 'No board metrics defined — no verdict',
      basis,
    };
  }

  if (redCount > 2) {
    return {
      verdict: 'no-go',
      reason: `${redCount} red metrics exceed threshold `
        + `(of ${measured.length} measured, ${unmeasured} not measured)`,
      basis,
    };
  }
  if (riskScore != null && riskScore > 15) {
    return { verdict: 'no-go', reason: `Aggregate risk ${riskScore} exceeds 15`, basis };
  }
  if (redCount > 0) {
    return {
      verdict: 'review',
      reason: `${redCount} metric(s) need attention `
        + `(of ${measured.length} measured, ${unmeasured} not measured)`,
      basis,
    };
  }

  // Clean on what was measured - but say what was NOT, so a thin denominator cannot
  // masquerade as a whole-estate clearance.
  //
  // "N of M metrics within tolerance" overstated it: this arm is reached with
  // `redCount === 0`, so the measured rows are green OR AMBER, and amber is "Attention".
  // The amber count is called out rather than folded into the clean number.
  if (unmeasured > 0) {
    const amberCount = measured.filter(m => m.rag === 'amber').length;
    return {
      verdict: 'review',
      reason: `No measured metric is off track (${measured.length} of `
        + `${boardMetrics.length} measured`
        + (amberCount > 0 ? `, ${amberCount} needing attention` : '')
        + `); ${unmeasured} not measured`,
      basis,
    };
  }
  if (riskScore == null) {
    return {
      verdict: 'review',
      reason: 'All measured metrics within tolerance; aggregate risk not measured',
      basis,
    };
  }
  return { verdict: 'go', reason: 'All metrics within tolerance', basis };
}

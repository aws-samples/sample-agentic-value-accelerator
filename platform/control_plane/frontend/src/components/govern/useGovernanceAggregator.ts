/**
 * useGovernanceAggregator — Centralizes governance data from across AVA platform
 *
 * "Centralize governance, federate innovation"
 * Teams deploy freely via Build/Operate; Govern has real-time visibility into everything.
 *
 * REAL DATA SOURCES (from AVA APIs):
 * - governGuardrailsApi.list(): LIVE Bedrock guardrails, as GuardrailTemplate records
 * - governGuardrailsApi.telemetry(): LIVE per-guardrail CloudWatch rollup (one call
 *   for the whole fleet, not one per guardrail)
 * - deploymentsApi: Deployments from Build (FSI Foundry, Frontier Agents)
 * - prioritizationApi: Use cases from Plan
 * - maturityApi: Maturity assessments from Plan (feeds trust baseline)
 * - businessCasesApi: Business cases from Plan
 * - frontierAgentsApi: AWS Frontier Agents catalog
 * - governCommandCenterApi.getData(): server-side LIVE aggregate — cost by model,
 *   budgets, cost anomalies, model runtime metrics (feeds cost + model counts)
 * - governCostApi.budgets(): LIVE AWS Budgets (DescribeBudgets) — primary source for
 *   monthlySpend & budgetUtilization (falls back to getData budgets, then Cost Explorer
 *   spend, then 0 — no BU-budget mock on the live path)
 * - complianceApi.getPosture(): LIVE framework coverage + control counts. Its assessment
 *   basis is re-exported as `complianceAssurance` — read ComplianceAssurance before
 *   rendering any compliance score from `summary`; the assessed controls are existence
 *   probes, not efficacy tests.
 * - governModelsApi.catalog(): LIVE Bedrock foundation model catalog (totalModels)
 *
 * ──────────────────────────────────────────────────────────────────────────────
 * PER-SOURCE OUTCOMES: read `sourceLiveness` BEFORE rendering any number here.
 * ──────────────────────────────────────────────────────────────────────────────
 * This hook fires NINETEEN independent API calls (eighteen through one
 * `Promise.allSettled`, plus guardrail telemetry afterwards). Each one settles on its
 * own, and the outcome of each is reported through `sourceLiveness` — see
 * `governanceSourceLiveness.ts` for the full defect write-up and the per-source audit
 * table. The rule every consumer must apply:
 *
 *   measured       the call answered — render the value, Live badge permitted
 *   measured-zero  the call answered and the value is genuinely 0 — render `0`
 *   unmeasured     the call did not answer — render an em dash, NEVER a zero
 *
 * `sourceLiveness.live` is a FLOOR ("at least one source answered"), not a completeness
 * claim. Render `sourceLiveness.census.measured` / `.census.total` beside anything
 * derived from it, the same way `ConnectorCensus` and
 * `AgentCorePostureResponse.categories_measured` do on the backend.
 *
 * The old claim that stood here — "GRACEFUL FALLBACK: every LIVE source falls back to
 * the corresponding mock value … so a single outage can never blank the ~25 surfaces
 * this hook feeds" — WAS THE DEFECT, stated as a feature. Never blanking a surface is
 * only a virtue if the surface says it is not measured; filling it with a mock literal
 * instead means an outage publishes invented numbers under whatever badge the consumer
 * chose. Those fallbacks are still in place (removing them is a per-consumer change, not
 * a hook change), but every one of them is now ENUMERATED and FLAGGED:
 * `sourceLiveness.fabricating` lists the sources that did not answer and whose fallback
 * is an invented non-zero value.
 *
 * MOCK / UNMEASURED DATA — re-verified line by line against the code 2026-10-23. Anything
 * listed here must not be rendered under a LiveDataBadge. KEEP THIS LIST HONEST IN BOTH
 * DIRECTIONS: it has twice been wrong about the validation fields, first by omitting them
 * and then by still listing fields that had been deleted, and a stale "this is mock" list
 * is how this module keeps regrowing the defect.
 * - guardrailValidation. `guardrailValidationApi.getSummary()` is
 *   `Promise.resolve(MOCK_VALIDATION_SUMMARY)` in api/client.ts — a hardcoded literal
 *   behind NO endpoint, which never leaves the browser and therefore can never reject.
 *   It still seeds: the `guardrailValidation` field returned by this hook, two
 *   `controlChecklist` rows (`validation-testing`, `validation-passing`, which read
 *   `implemented: true` off `totalSuites: 4` and `passRate24h: 97.7`), and two
 *   `activityFeed` entries from its `recentRuns`.
 *   NO LONGER TRUE as of 2026-10-23: there are no `summary.validation*` fields.
 *   `validationPassRate`/`validationFailedTests`/`validationCriticalFailures`/
 *   `validationLastRun` were deleted — see the tombstone on `GovernanceSummary`. Do not
 *   re-add them to this list, or to the interface, without a measured source.
 * - summary.costAnomalies falls back to `ANOMALY_ALERTS.length` (= 3 invented alerts).
 *   NO LONGER TRUE of `activityFeed` as of 2026-11-02: ANOMALY_ALERTS used to be pushed
 *   into the feed UNCONDITIONALLY, so three invented cost alerts ("Customer Service spend
 *   +38% in 2h") were the FIRST paint of the Command Center's Recent Activity card, which
 *   deliberately renders without a blocking spinner. That push is deleted. A fabricated
 *   ALARM is worse than a fabricated metric — it asks someone to act — which is the same
 *   reason these three were removed from the Budgets card. Do not re-add them; if a
 *   measured anomaly feed appears, push `commandCenter.anomalies` rows gated on `.live`.
 * - summary.totalModels and summary.modelsInProduction are UNMEASURED (`null`), not mock.
 *   CORRECTED 2026-11-12: this line read "summary.totalModels falls back to the literal 5;
 *   summary.modelsInProduction to 4", which was an accurate description of a defect rather
 *   than a design. Both now null at source — see their field docs.
 * - summary.trustScore's compliance term falls back to the literal 78. Its other two
 *   terms are now EXCLUDED when unmeasured rather than defaulted to 50 — see
 *   `trustScoreBasis`, which reports how many terms the score was actually blended from.
 * - summary.trustTrend is the literal 'improving'. Nothing computes a trend.
 * - summary.modelsPendingReview, savingsRealized, savingsTarget are UNMEASURED (`null`),
 *   not mock. They were the literals 1, 4810 and 7500 and no source feeds any of them.
 * - summary.totalAgents / bedrockAgents / agentcoreRuntimes are UNMEASURED (`null`), not
 *   0, when their reads do not answer. `totalAgents` is a FLOOR over four independent
 *   sources and ships `summary.totalAgentsBasis` with the measured/attempted count; a
 *   consumer rendering the number without the basis is understating the estate.
 * - pipeline.avgTimeToProduction is the literal 18 days. Nothing measures cycle time.
 * - trendData30d: only day 30 carries measured values. Days 1-29 are `trendNoise`
 *   simulation around the baseline, not history.
 * - complianceFrameworks (COMPLIANCE_FRAMEWORKS) and costByModel (COST_BY_MODEL) are
 *   returned as mock by name, and are the fallback for the compliance counts in
 *   `summary` when the posture read does not answer.
 * - openIncidents / criticalIncidents are UNMEASURED (`null`), not mock. This hook reads
 *   no incident source at all; the previous entry here still described the deleted
 *   INCIDENT_SUMMARY import and was stale. `null` is the correct value and must render
 *   as "not measured", never as "no incidents".
 * - Audit events: still no CloudTrail feed in this hook.
 */

import { useState, useEffect, useMemo } from 'react';
import {
  governGuardrailsApi,
  guardrailValidationApi,
  deploymentsApi,
  prioritizationApi,
  maturityApi,
  frontierAgentsApi,
  businessCasesApi,
  operatingModelApi,
  serviceApprovalApi,
  policiesApi,
  governAgentCoreApi,
  governCommandCenterApi,
  complianceApi,
  governModelsApi,
  governCostApi,
  type AwsDiscoveredAgentsResponse,
} from '../../api/client';
import { harnessApi, type HarnessSummary } from '../harness/api';
import type {
  UseCase,
  BusinessCase,
  OperatingModel,
  FrontierAgentCatalogEntry,
  PolicyRecord,
  CommandCenterData,
  CompliancePosture,
  FrameworkSummary,
  AwsFoundationModelCatalog,
  MaturityAssessment,
  AwsBudgetsResponse,
} from '../../api/client';
import type { GuardrailTemplate, Deployment, ServiceApprovalRun, GuardrailMetrics, GuardrailValidationSummary } from '../../types';
// INCIDENT_SUMMARY is deliberately NOT imported here any more. It was the sole source of
// `openIncidents` (3) and `criticalIncidents` (1), and the latter drove a standing red
// "1 Critical" alarm chip on the Command Center for an account whose incident store is
// empty. Both fields are now null (unmeasured). If an incident source is ever wired into
// this aggregator, read it — do not re-import the constant.
import {
  COMPLIANCE_FRAMEWORKS,
  COST_BY_MODEL,
  ANOMALY_ALERTS,
} from './mockData';
import { costInputStore, computeExpectedCost, isPricedModelId, PRICED_MODEL_LABELS } from './finops/expectedCost';
import { addMeasured, metricsByTemplateId } from './guardrailTelemetryMetrics';
import {
  readSource,
  skippedSource,
  reduceSourceLiveness,
  blendScoreTerms,
  ratioTerm,
  type GovernanceSourceOutcome,
  type GovernanceSourceLiveness,
  type ScoreBasis,
} from './governanceSourceLiveness';

/**
 * Window for the guardrail telemetry this hook reads: 1 day, i.e. 24 hours.
 *
 * Not the 30-day default. This hook feeds `guardrailEvents24h` and
 * `recentGuardrailBlocks`, whose names and rendered labels both claim 24 hours, so a
 * wider window would silently inflate them. useGuardrailMetrics uses 30 days for the
 * fleet view and reports its own `windowDays`; the two are deliberately different.
 */
const AGGREGATOR_WINDOW_DAYS = 1;

// Real risk categories from AVA's prioritization scoring framework
export const USE_CASE_RISK_CATEGORIES = [
  'Regulatory',
  'Data Privacy',
  'Ethical/Bias',
  'Model Reliability',
  'Autonomy Risk',
] as const;

export type UseCaseRiskCategory = typeof USE_CASE_RISK_CATEGORIES[number];

/** One independent inventory source's contribution to a count. */
export interface InventoryContribution {
  name: string;
  /** The source ANSWERED. A measured zero has `measured: true` and `count: 0`. */
  measured: boolean;
  /** Only meaningful when `measured`. Ignored otherwise — never added in as a 0. */
  count: number;
}

/**
 * Sum a count over INDEPENDENT sources, excluding the ones that did not answer.
 *
 * Extracted from the `summary.totalAgents` memo and exported so the contract is pinned by
 * a test rather than by inspection. Three buckets, not two: each contributor is measured
 * (its `count` is real, possibly a real 0) or unmeasured (it contributes NOTHING, not 0).
 * `basis.termsMeasured + basis.excluded.length === basis.termsTotal` always holds.
 *
 * `total` is `null` — never 0 — when nothing was measured, and is a FLOOR whenever
 * `termsMeasured < termsTotal`. The caller must render the basis alongside the number.
 *
 * The three array-backed agent sources are the reason this exists: a failed read leaves
 * `[]` behind, so `.length === 0` cannot distinguish "none exist" from "the endpoint is
 * down", and `(awsAgents?.total ?? 0) + three array lengths` presented the difference as
 * a confident total.
 */
export function deriveAgentInventory(
  contributions: InventoryContribution[],
): { total: number | null; basis: ScoreBasis } {
  const measured = contributions.filter(c => c.measured);
  return {
    total: measured.length === 0 ? null : measured.reduce((n, c) => n + c.count, 0),
    basis: {
      termsMeasured: measured.length,
      termsTotal: contributions.length,
      terms: measured.map(c => c.name),
      excluded: contributions.filter(c => !c.measured).map(c => c.name),
      fabricated: measured.length === 0,
    },
  };
}

/**
 * True assessed coverage for one framework: assessed controls over TOTAL controls.
 *
 * Exported so the contract below is pinned by a test. `null` means undeterminable — there
 * is no denominator — and is NOT the same as 0%.
 *
 * `assessed_count` and `assessed_pct` are both optional on `FrameworkSummary`, and the
 * previous `(f.assessed_count ?? 0)` turned a framework that merely did not publish them
 * into one measured at 0% assessed. That is below every coverage gate, so such a framework
 * dropped out of `frameworksCovered` and was named in `frameworksNeedingAttention` — an
 * older backend omitting one optional field raised an attention flag, by name, on an
 * executive surface.
 *
 * No fabrication is needed: `pass_count`, `in_progress_count` and `fail_count` are all
 * REQUIRED on the same payload, and the server's own definition of "assessed" is their sum
 * (everything not not-started). So the value is DERIVED from measured fields instead.
 */
export function assessedCoveragePct(f: FrameworkSummary): number | null {
  if (f.assessed_pct != null) return f.assessed_pct;
  if (f.total_controls <= 0) return null;
  const assessed = f.assessed_count ?? (f.pass_count + f.in_progress_count + f.fail_count);
  return (assessed / f.total_controls) * 100;
}

/**
 * May anything be DERIVED from this compliance-posture payload?
 *
 * THE DEFECT THIS CLOSES, measured 2026-11-20 by reading the route and this file together.
 * `/govern/compliance/posture` FAILS OPEN: when the attestation table is unreachable
 * `list_attestations` serves a class-level in-memory dict which is empty on a fresh
 * process, so `total_pass`, `total_assessed` and every per-framework count compute to 0
 * while `frameworks.length` stays 15 (the framework list comes from the static
 * FRAMEWORK_META, not from the store). The old predicate here was
 * `compliancePosture.frameworks.length > 0` — a ROW COUNT over a list that the outage
 * cannot shrink — so a total attestation-store outage satisfied it and three derived
 * quantities were published as measurements:
 *
 *   `controlsImplemented / controlsTotal`  rendered "0/826 controls · 0%" on the Command
 *                                          Center, i.e. a measured claim that nothing in
 *                                          the estate is compliant.
 *   `frameworksNeedingAttention`           named ALL FIFTEEN frameworks, because every
 *                                          `assessed_pct` was 0 and `0 < 80` — an
 *                                          executive attention flag manufactured by an
 *                                          outage. See the `null < 80` note below for the
 *                                          sibling trap in the same expression.
 *   `trustBaselineParts`                   pushed `passOverEstatePct === 0` into the trust
 *                                          score, so the outage DRAGGED THE SCORE DOWN as
 *                                          if compliance had been measured at zero.
 *
 * The backend already says not to do this, in words, on the wire: the store-unreachable
 * note ends "Do not render any percentage derived from these counts."
 * (`api/routes/govern_compliance.py::_STORE_UNREACHABLE_NOTE`). Nothing read it.
 *
 * `live !== false`, NOT `live === true`: the field is optional on `CompliancePosture`
 * because the bare shape is reused by callers that are not the posture route, and
 * `undefined` means "this payload made no claim" rather than a denial. An un-upgraded
 * backend therefore keeps the prior behaviour instead of blanking the card. This mirrors
 * `postureStoreLive` in `GovernanceCommandCenter.tsx`, which had independently grown the
 * same structural read for its OWN copy of this payload.
 *
 * Exported as a pure predicate so a gate drives the logic instead of scanning JSX. It is a
 * TYPE GUARD rather than a plain boolean so a call site cannot satisfy the compiler with a
 * `!` after calling it — the narrowing and the honesty check are the same step.
 */
export function compliancePostureIsMeasured<
  T extends Pick<CompliancePosture, 'frameworks'> & { live?: boolean },
>(p: T | null | undefined): p is T {
  if (p == null) return false;
  if (p.live === false) return false;
  return p.frameworks.length > 0;
}

/**
 * The compliance headline percentage, or `null` when there is no percentage to publish.
 *
 * ONE PLACE, because two surfaces render this ratio off the same payload and a divergence
 * between them is a contradiction a reader can see: `GovernanceCommandCenter` prints it on
 * the compliance card and `TrustStack3Layer` prints the assessed-coverage sibling.
 *
 * TWO INDEPENDENT REASONS TO WITHHOLD, and the old call site checked neither:
 *
 *   `countsLive`     did the aggregator's posture read answer? It was
 *                    `Math.round((summary.controlsImplemented / summary.controlsTotal) *
 *                    100)`, computed unconditionally, so a store-unreachable read rendered
 *                    a bold "0%" on the executive dashboard — the strongest claim the card
 *                    can make, from no measurement. `complianceLive` was computed with
 *                    care eight lines away and spent entirely on the badge.
 *   `total > 0`      is there a denominator? `Math.round(0 / 0 * 100)` is NaN, which
 *                    renders as the literal string "NaN%". Reachable because the seeded
 *                    fallback's `total` counts controls carrying an ASSESSED status and
 *                    every catalog status is now `'not-started'`.
 *
 * A MEASURED ZERO STILL PUBLISHES. `compliancePercentage(true, 0, 826)` is `0`, not null:
 * an estate that was read and has no passing attestation is a real finding, and
 * suppressing it would be the opposite error to the one this function fixes.
 */
export function compliancePercentage(
  countsLive: boolean,
  implemented: number,
  total: number,
): number | null {
  if (!countsLive) return null;
  if (total <= 0) return null;
  return Math.round((implemented / total) * 100);
}

// ─────────────────────────── Types ───────────────────────────

export interface GovernanceSummary {
  // Risk posture
  trustScore: number;
  trustTrend: 'improving' | 'declining' | 'stable';
  // null when UNMEASURED, which is the current state: this aggregator reads no incident
  // source at all. Both fields used to be served from the INCIDENT_SUMMARY mock constant
  // (open: 3, critical: 1), and `criticalIncidents` drove a permanent red "1 Critical"
  // alarm chip on the Command Center — an executive surface — while the real operations
  // incident store is empty. A fabricated alarm is worse than a fabricated metric: it
  // asks someone to act.
  //
  // Nullable rather than 0 because 0 asserts a measurement too. Consumers must render
  // nothing (or "not measured") for null, and must not treat null as "no incidents".
  openIncidents: number | null;
  criticalIncidents: number | null;
  guardrailEvents24h: number;
  policyViolations: number;

  // Inventory (REAL DATA)
  totalUseCases: number;
  deployedUseCases: number;
  catalogUseCases: number;
  /**
   * `number | null`. NULLED AT SOURCE 2026-11-12; these were the literals `5` and `4`.
   *
   * Both fell back to a fabricated count when their read failed, which this file's OWN
   * next paragraph forbids: "UNMEASURED TERMS ARE EXCLUDED, NOT DEFAULTED", written for
   * the trust score and not applied here. `governProgram.ts:495` called the `5` "THE
   * headline defect", and `governanceSourceLiveness.ts:387` recorded that it stood in
   * while "the live account reports 123" -- so the fabrication was known, documented in
   * two places, and still shipped, because nothing forced it.
   *
   * IT WAS LATENT RATHER THAN LIVE, and that is why it survived: measured 2026-11-12, NO
   * component renders `summary.totalModels` or `summary.modelsInProduction` (the two
   * `.totalModels` hits in `ModelRegistry.tsx` are `portfolioRisk.totalModels`, a
   * different object), and the one consumer that reads them -- `governProgram` -- already
   * wraps both in `measuredLiveValue`, which returns null unless `payloadLive === true`.
   * So the honesty property held by every consumer REMEMBERING to wrap, rather than by
   * construction. Nulling the source makes it structural: a future consumer that renders
   * these now has to handle the null the type declares, instead of silently publishing a
   * 5 for an account with 123 models.
   */
  totalModels: number | null;
  modelsInProduction: number | null;
  /**
   * `number | null`, and the null is the point: nothing in this hook reads a
   * model-review queue. This was the bare literal `1`.
   */
  modelsPendingReview: number | null;
  /**
   * Agents across FOUR INDEPENDENT inventory sources — AWS agent discovery, frontier
   * agents, AgentCore harnesses, and agent-shaped deployments.
   *
   * `number | null`, and the null is the point. Null when NOT ONE of the four answered;
   * a count when at least one did. Because the sources are independent, a count here is
   * a FLOOR, not a total — read `totalAgentsBasis` for how many of the four contributed
   * and which were excluded, and render the count as a floor whenever
   * `totalAgentsBasis.termsMeasured < totalAgentsBasis.termsTotal`.
   *
   * It was `(awsAgents?.total ?? 0) + ...three array lengths`, which collapsed two
   * different failures into a confident total: a dead AWS discovery read contributed 0,
   * and the three array sources are `[]` on failure, which is likewise indistinguishable
   * from a measured empty. The sum then rendered as if the whole estate had been counted.
   */
  totalAgents: number | null;
  /**
   * Which of the four agent-inventory sources `totalAgents` was actually summed over.
   *
   * Deliberately the existing `ScoreBasis` carrier rather than a new parallel shape:
   * `termsMeasured`/`termsTotal`/`terms`/`excluded`/`fabricated` already mean exactly
   * "how many of the attempted inputs contributed, and which did not" in this module.
   */
  totalAgentsBasis: ScoreBasis;
  /**
   * `number | null` each, and the null is the point: both come from the single AWS agent
   * discovery read, and `?? 0` on a dead read published "0 Bedrock agents / 0 AgentCore
   * runtimes" — a confident claim that the estate is empty, which on this account is
   * false (31 AgentCore runtimes exist). A measured zero still arrives as `0`.
   */
  bedrockAgents: number | null;
  agentcoreRuntimes: number | null;
  agentsWithPolicies: number;
  workloadIdentities: number;
  gateways: number;

  // Guardrails (REAL DATA)
  guardrailsActive: number;
  guardrailsDraft: number;
  guardrailsFailed: number;

  // Deployments (REAL DATA)
  deploymentsActive: number;
  deploymentsPending: number;
  deploymentsFailed: number;

  // Harnesses (REAL DATA — Bedrock AgentCore Harness)
  harnessCount: number;
  harnessesReady: number;

  // Compliance (LIVE — complianceApi.getPosture(), mock fallback)
  frameworksCovered: number;
  /**
   * Frameworks with no controls at all, so no assessed-coverage ratio exists for them.
   *
   * The third bucket: `frameworksCovered + frameworksNeedingAttention.length +
   * frameworksNotAssessable === frameworksTotal`. Without it the partition had only two
   * buckets and every framework that could not be assessed had to land in one of them —
   * which meant landing in "needs attention".
   */
  frameworksNotAssessable: number;
  frameworksTotal: number;
  controlsImplemented: number;
  controlsTotal: number;
  frameworksNeedingAttention: string[];

  // Cost (LIVE — governCommandCenterApi.getData(), mock fallback; savings* still mock)
  monthlySpend: number;
  budgetUtilization: number;
  costAnomalies: number;
  /**
   * `number | null` each, and the null is the point: these were the bare literals 4810
   * and 7500. No savings source is read anywhere in this hook, so there is no savings
   * figure to report. Do not restore a constant — wire a source or leave it null.
   */
  savingsRealized: number | null;
  savingsTarget: number | null;

  // Activity (last 24h)
  recentDeployments: number;
  recentApprovals: number;
  recentGuardrailBlocks: number;

  // Guardrail Validation — DELIBERATELY ABSENT. Do not re-add.
  //
  // `validationPassRate` (97.7), `validationFailedTests` (1),
  // `validationCriticalFailures` (0) and `validationLastRun` used to live here, read off
  // `guardrailValidationApi.getSummary()` — which is
  // `return Promise.resolve(MOCK_VALIDATION_SUMMARY)` in api/client.ts, a module-level
  // literal behind NO endpoint. It resolves with the whole backend down, so the four
  // fields were fabricated unconditionally, not just on failure, and `?? 0` could never
  // fire. Grepped 2026-10-23: no consumer outside this hook read any of them (FleetOverview
  // was switched off them the same day), so they were dead fabricated weight on an
  // executive summary object and are deleted rather than left for the next renderer to
  // find. Precedent: the stored `riskScore` field deleted the same day for the same
  // reason, after its six literals turned out to be RENDERED one tab away.
  //
  // The SOURCE is still read and still disclosed — `guardrailValidation` remains in
  // `GOVERNANCE_SOURCES` with `clientSeeded: true`, because `controlChecklist`'s
  // `validation-testing` / `validation-passing` rows are still built from it and
  // governProgram's CONTROL_ROW_SOURCES depends on that flag to EXCLUDE them from step 6's
  // grade. Deleting the descriptor would silently re-admit two fabricated controls into a
  // "% of measured controls evidenced" number.
  //
  // If guardrail validation is ever MEASURED (bedrock-runtime ApplyGuardrail against a
  // synthetic probe string is the only shape that could do it — never customer content),
  // add the fields back behind that source's own `measured` flag, not behind `?? 0`.
}

export interface PipelineHealth {
  stages: {
    name: string;
    count: number;
    color: string;
  }[];
  blockedItems: {
    id: string;
    name: string;
    stage: string;
    blockedReason: string;
    owner: string;
    daysBlocked: number;
  }[];
  avgTimeToProduction: number;
}

export interface ActivityFeedItem {
  id: string;
  ts: string;
  type: 'deployment' | 'guardrail' | 'incident' | 'approval' | 'cost' | 'config';
  severity: 'low' | 'medium' | 'high' | 'critical';
  module: 'plan' | 'build' | 'secure' | 'operate' | 'govern';
  title: string;
  description: string;
  actor?: string;
  link?: string;
  /**
   * True when this row came from a seeded/hardcoded source rather than a record someone
   * or something actually wrote. Set it at the push site, never inferred downstream — a
   * consumer cannot tell a mock row from a real one by looking at it, which is exactly
   * how three invented cost alerts rendered un-badged on the Command Center's first
   * paint. The only current producer is `guardrailValidation.recentRuns`, which comes
   * from `MOCK_VALIDATION_SUMMARY` in api/client.ts (no endpoint behind it).
   */
  seeded?: boolean;
}

/**
 * Sort an activity feed newest-first, sinking rows whose `ts` is not a parseable instant.
 *
 * Exported so the contract is pinned by a value assertion rather than by inspection.
 *
 * The previous comparator was `new Date(b.ts).getTime() - new Date(a.ts).getTime()`. When
 * either side is unparseable that subtraction is `NaN`, and a comparator returning NaN is
 * treated as 0 — "these two are equal" — by every engine. That does two things, and the
 * SECOND is the one that bites:
 *
 *   1. the unparseable row does not sink; it stays wherever insertion put it, which for
 *      an array built by appending meant the three relative-time cost alerts ("2h ago")
 *      sat at the END for a feed with real rows but at the TOP for a feed without; and
 *   2. it makes the ordering INTRANSITIVE, so the real, correctly-timestamped rows around
 *      it are reordered arbitrarily too. One bad `ts` corrupts the whole feed's ordering,
 *      not just its own position.
 *
 * So: partition first, sort only the parseable half, and append the rest in insertion
 * order. The comparator never sees a NaN.
 */
export function sortActivityFeed<T extends { ts: string }>(items: readonly T[]): T[] {
  const parseable: { item: T; at: number }[] = [];
  const unparseable: T[] = [];
  for (const item of items) {
    const at = Date.parse(item.ts);
    if (Number.isFinite(at)) parseable.push({ item, at });
    else unparseable.push(item);
  }
  parseable.sort((a, b) => b.at - a.at);
  return [...parseable.map(p => p.item), ...unparseable];
}

export interface GuardrailSummary {
  template_id: string;
  name: string;
  status: string;
  features: string[];
  guardrail_id?: string;
  created_at: string;
  metrics?: GuardrailMetrics;
}

export interface FrontierAgentSummary {
  id: string;
  name: string;
  description: string;
  status: string;
}

export interface PolicySummary {
  policy_id: string;
  name: string;
  description: string | null;
  resource_type: 'agent' | 'gateway' | 'tool';
  resource_id: string | null;
  status: 'draft' | 'active' | 'disabled';
  rules_count: number;
  blocking_rules: number;
  triggered_count: number;
  last_triggered: string | null;
  created_at: string;
}

export interface DeploymentSummary {
  deployment_id: string;
  deployment_name: string;
  status: string;
  template_name?: string;
  created_at: string;
  updated_at: string;
}

/**
 * Assurance basis for the compliance counts in `GovernanceSummary` — what was actually
 * looked at, and HOW it was looked at. Additive: nothing in `summary` changes shape.
 *
 * Every assessed control in this edition is set by an AUTOMATED EXISTENCE PROBE, not an
 * efficacy test. The probe asks whether the AWS resource a control depends on is present
 * and then marks the control `pass`: two CloudTrail trails existing is enough to pass
 * NIST AI RMF MANAGE 3.1, and nothing checks what those trails cover, whether they are
 * validated, or whether anyone reads them. So `controlsImplemented` means "the
 * prerequisite was found", never "this control was tested and works".
 *
 * Any surface that renders a compliance score, a control count, or a trust baseline
 * derived from these numbers must disclose that, or it claims controls were tested when
 * they were only found. This object exists so the basis of the claim travels with the
 * claim instead of living only in the docs.
 */
export interface ComplianceAssurance {
  /** Every control across every mapped framework (CompliancePosture.total_controls). */
  totalControls: number;
  /** Controls carrying a non not-started attestation — the only ones ever looked at. */
  assessedControls: number;
  /** Controls never looked at. NOT failures: not-assessed is not the same as failing. */
  notAssessedControls: number;
  /**
   * How many of `assessedControls` were set by an automated existence probe rather than a
   * human attestation. In the reference account this equals `assessedControls`.
   */
  autoDetectedControls: number;
  /**
   * `CompliancePosture.overall_coverage_pct` — the pooled pass rate over ASSESSED controls
   * only. Reads 100 in the reference account off 24 of 826 controls, which is why it must
   * never be rendered as coverage and why the trust baseline does not blend it. Only
   * render it with `assessedControls` beside it as the denominator.
   */
  passRateOverAssessedPct: number;
  /** True coverage: assessedControls / totalControls. The honest headline percentage. */
  assessedPct: number;
}

export interface GovernanceAggregatorResult {
  loading: boolean;
  error: string | null;
  summary: GovernanceSummary;
  pipeline: PipelineHealth;
  activityFeed: ActivityFeedItem[];

  // Real data from APIs
  guardrails: GuardrailSummary[];
  policies: PolicySummary[];
  deployments: DeploymentSummary[];
  useCases: UseCase[];
  businessCases: BusinessCase[];
  operatingModels: OperatingModel[];
  serviceApprovalRuns: ServiceApprovalRun[];
  frontierAgents: FrontierAgentSummary[];
  harnesses: HarnessSummary[];
  guardrailMetricsTotal: {
    totalInvocations: number;
    /** Refusals, or null when unmeasured — AWS publishes no InvocationsBlocked series. */
    blockedCount: number | null;
    /** Not the complement of blockedCount, and null whenever it is. */
    allowedCount: number | null;
    anonymizedCount: number;
    /** null when blockedCount is; a 0% rate from an absent metric is a claim. */
    blockRate: number | null;
  };
  policyMetricsTotal: {
    totalPolicies: number;
    activePolicies: number;
    draftPolicies: number;
    disabledPolicies: number;
    totalRules: number;
    blockingRules: number;
    totalTriggers: number;
  };

  // Real risk data from use cases
  useCaseRiskHeatmap: UseCaseRiskHeatmapRow[];
  useCaseRiskCategories: readonly string[];
  topRiskyUseCases: TopRiskyUseCase[];

  // Trend data (computed from real metrics where available)
  trendData30d: TrendDataPoint[];

  // Governance Control Checklist (real data)
  controlChecklist: GovernanceControl[];
  controlStats: {
    implemented: number;
    total: number;
    percentage: number;
  };

  // Guardrail Validation data
  guardrailValidation: GuardrailValidationSummary | null;

  /**
   * How the compliance counts in `summary` were arrived at. Null when no live posture
   * answered — which is itself the signal that controlsImplemented/controlsTotal are the
   * mock COMPLIANCE_FRAMEWORKS fallback and must not be qualified as if measured.
   */
  complianceAssurance: ComplianceAssurance | null;

  /**
   * ADDITIVE. The outcome of every one of this hook's nineteen API calls, keyed by a
   * stable source id — the root-cause fix for the whole family of "a failed read rendered
   * as a measured zero" defects this module keeps re-growing one surface at a time.
   *
   * Nothing above changed shape. Read this BEFORE rendering any number from `summary` or
   * any `.length` from the arrays:
   *
   *   sourceLiveness.sources.deployments.measured   → the call answered; `0` means zero
   *   sourceLiveness.sources.deployments.transport  → 'rejected' means NOBODY LOOKED
   *   sourceLiveness.sources.deployments.error      → the real axios message, verbatim
   *   sourceLiveness.sources.budgets.payloadLive    → THAT payload's own live flag, and
   *                                                   no other payload's
   *
   * `measuredCount(outcome, rows)` from `governanceSourceLiveness` collapses the first two
   * into the `number | null` a KPI tile wants, where `null` is an em dash and `0` is a
   * measurement.
   *
   * `sourceLiveness.live` is the FLOOR ("at least one of nineteen answered"), never a
   * completeness claim — pair it with `census.measured` / `census.total`.
   */
  sourceLiveness: GovernanceSourceLiveness;

  /**
   * ADDITIVE. What `summary.trustScore` was actually blended from.
   *
   * The score has three terms (active-guardrail ratio, deployed ratio, compliance +
   * maturity baseline) and each is now EXCLUDED when its source did not answer or its
   * denominator is zero, rather than defaulted to a plausible midpoint. The denominator
   * has to travel with the number: a score averaged over one measured term is not the
   * same claim as one averaged over three, and rounding hides the difference.
   *
   * `fabricated: true` means NOTHING was measured and `trustScore` is the legacy
   * placeholder. Never render it under a LiveDataBadge in that state.
   */
  trustScoreBasis: ScoreBasis;

  // Mock data (still needed for some views)
  complianceFrameworks: typeof COMPLIANCE_FRAMEWORKS;
  costByModel: typeof COST_BY_MODEL;

  // Expected-cost roll-up across use cases that have a cost model (real Plan→FinOps join).
  expectedCost: {
    totalMonthly: number;
    totalAnnual: number;
    useCasesWithEstimate: number;
    byModel: { modelId: string; modelName: string; monthly: number; useCases: number }[];
  };

  refresh: () => void;
}

export interface GovernanceControl {
  id: string;
  name: string;
  description: string;
  category: 'technical' | 'process' | 'governance' | 'security';
  implemented: boolean;
  details?: string;
  action?: string;
  link?: string;
}

export interface TrendDataPoint {
  day: number;
  date: string;
  trustScore: number;
  guardrailHits: number;
  violations: number;
}

export interface UseCaseRiskHeatmapRow {
  useCaseId: string;
  name: string;
  status: string;
  goNoGo: string;
  scores: number[];  // Maps to USE_CASE_RISK_CATEGORIES order
  compositeRisk: number;
}

export interface TopRiskyUseCase {
  useCaseId: string;
  name: string;
  riskScore: number;
  status: string;
  goNoGo: string;
  businessDomain: string;
}

// ─────────────────────────── Helper ───────────────────────────

// Deterministic [0,1) pseudo-noise from an integer seed — keeps simulated
// trend history stable across renders (no Math.random).
function trendNoise(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function featureSummary(t: GuardrailTemplate): string[] {
  const features: string[] = [];
  if (t.content_filters?.length > 0) features.push('Content');
  if (t.pii_entities?.length > 0) features.push('PII');
  if (t.denied_topics?.length > 0) features.push('Topics');
  if (t.word_filter?.enable_profanity || (t.word_filter?.blocked_words?.length ?? 0) > 0) features.push('Words');
  if (t.contextual_grounding?.enabled) features.push('Grounding');
  return features;
}

// ─────────────────────────── Hook ───────────────────────────

export function useGovernanceAggregator(): GovernanceAggregatorResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  // Real data from APIs
  const [guardrailTemplates, setGuardrailTemplates] = useState<GuardrailTemplate[]>([]);
  const [guardrailMetrics, setGuardrailMetrics] = useState<Map<string, GuardrailMetrics>>(new Map());
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [useCases, setUseCases] = useState<UseCase[]>([]);
  const [frontierAgentsList, setFrontierAgentsList] = useState<FrontierAgentCatalogEntry[]>([]);
  const [businessCases, setBusinessCases] = useState<BusinessCase[]>([]);
  const [operatingModels, setOperatingModels] = useState<OperatingModel[]>([]);
  const [serviceApprovalRuns, setServiceApprovalRuns] = useState<ServiceApprovalRun[]>([]);
  const [guardrailValidation, setGuardrailValidation] = useState<GuardrailValidationSummary | null>(null);
  const [policyRecords, setPolicyRecords] = useState<PolicyRecord[]>([]);
  const [awsAgents, setAwsAgents] = useState<AwsDiscoveredAgentsResponse | null>(null);
  const [harnesses, setHarnesses] = useState<HarnessSummary[]>([]);
  const [workloadIdentityCount, setWorkloadIdentityCount] = useState(0);
  const [gatewayCount, setGatewayCount] = useState(0);
  // LIVE aggregates that replace previously-hardcoded mock fields (with fallback).
  const [commandCenter, setCommandCenter] = useState<CommandCenterData | null>(null);
  const [compliancePosture, setCompliancePosture] = useState<CompliancePosture | null>(null);
  const [modelCatalog, setModelCatalog] = useState<AwsFoundationModelCatalog | null>(null);
  const [maturityAssessments, setMaturityAssessments] = useState<MaturityAssessment[]>([]);
  // LIVE AWS Budgets (DescribeBudgets) — primary source for spend/budget utilization.
  const [budgets, setBudgets] = useState<AwsBudgetsResponse | null>(null);

  /**
   * The outcome of every source. Initialised to all-pending, which is why no consumer
   * needs a separate `loading && !data` dance per source: `transport === 'pending'` IS
   * that gate, and because this is only ever replaced (never reset to a partial set) a
   * StrictMode double-invoke cannot strand a surface on a skeleton.
   *
   * Lazy initialiser so the nineteen pending records are built once, not on every render.
   */
  const [sourceLiveness, setSourceLiveness] = useState<GovernanceSourceLiveness>(() =>
    reduceSourceLiveness([]),
  );

  // Load all data from AVA APIs
  useEffect(() => {
    const loadData = async () => {
      setLoading(true);
      setError(null);

      try {
        // Fetch all data in parallel
        const [
          guardrailsRes,
          deploymentsRes,
          useCasesRes,
          maturityRes,
          frontierRes,
          businessCasesRes,
          operatingModelsRes,
          serviceApprovalRes,
          validationRes,
          policiesRes,
          awsAgentsRes,
          harnessesRes,
          awsIdentitiesRes,
          awsGatewaysRes,
          commandCenterRes,
          compliancePostureRes,
          modelCatalogRes,
          budgetsRes,
        ] = await Promise.allSettled([
          governGuardrailsApi.list(),
          deploymentsApi.list(),
          prioritizationApi.list(),
          maturityApi.list(),
          frontierAgentsApi.listCatalog(),
          businessCasesApi.list(),
          operatingModelApi.list(),
          serviceApprovalApi.list(),
          guardrailValidationApi.getSummary(),
          policiesApi.list(),
          governAgentCoreApi.agents(),
          harnessApi.list(),
          governAgentCoreApi.workloadIdentities(),
          governAgentCoreApi.gateways(),
          governCommandCenterApi.getData(),
          complianceApi.getPosture(),
          governModelsApi.catalog(),
          governCostApi.budgets(),
        ]);

        // ── Record WHAT EACH SOURCE DID, before anything is copied into state ──
        //
        // Built from the raw settled results so it cannot drift from them. Each
        // `readSource` call passes that source's OWN triple extractor, so there is no
        // path by which one payload's `live` flag reaches another payload's record — the
        // specific trap with eighteen independent sources, and the one this codebase has
        // now hit on the multi-cloud connectors, the AgentCore posture envelope and the
        // policy-drift offenders panel.
        //
        // Sources with no extractor carry no `live`/`source`/`note` triple at all (the
        // Plan/Build routes return bare JSON arrays). Their `payloadLive` is `null`,
        // which means "not applicable" — NOT a denial. An answered bare array is measured.
        const settledOutcomes: GovernanceSourceOutcome[] = [
          readSource('guardrails', guardrailsRes),
          readSource('deployments', deploymentsRes),
          readSource('useCases', useCasesRes),
          readSource('maturity', maturityRes),
          readSource('frontierAgents', frontierRes),
          readSource('businessCases', businessCasesRes),
          readSource('operatingModels', operatingModelsRes),
          readSource('serviceApprovals', serviceApprovalRes),
          // No extractor and no endpoint: `guardrailValidationApi.getSummary()` is a
          // hardcoded literal, so its promise ALWAYS fulfils. `GOVERNANCE_SOURCES` marks
          // it `clientSeeded`, which is what keeps a guaranteed fulfilment out of the
          // measured count. Without that flag this source would permanently inflate the
          // census by one and make a total backend outage read "1 of 19 measured".
          readSource('guardrailValidation', validationRes),
          readSource('policies', policiesRes),
          readSource('awsAgents', awsAgentsRes, p => p),
          readSource('harnesses', harnessesRes),
          readSource('workloadIdentities', awsIdentitiesRes, p => p),
          readSource('gateways', awsGatewaysRes, p => p),
          // The ENVELOPE's flag. Its twelve sub-payloads each carry their own triple and
          // the summary memo already gates on those individually (`budgets.live`,
          // `cost_by_model.live`, `anomalies.live`, `runtime_metrics.live`) — that is
          // correct and is deliberately not replaced here. The envelope flag is itself a
          // floor: the backend sets it from `live_sources >= 1`.
          readSource('commandCenter', commandCenterRes, p => p),
          // THE EXTRACTOR WAS MISSING AND THE COMMENT EXPLAINING WHY WENT STALE, which is
          // why this read reported `measured: true` through a total attestation-store
          // outage. It said: "CompliancePosture carries NO triple (see api/client.ts), so
          // liveness is inferred downstream from `frameworks.length > 0`." That was true
          // when written and became false on 2026-11-10, when `live` / `source` / `note`
          // were added to `CompliancePosture` in `api/client.ts` — the backend had been
          // sending all three since the route grew `_attestation_read_triple()`.
          //
          // CONSEQUENCE, because this is not cosmetic: with no extractor `readSource`
          // leaves `payloadLive` null, and `measured` is then `!deniedLiveness`, i.e. TRUE
          // on mere promise fulfilment. Every consumer gating on
          // `sources.compliancePosture.measured` — `complianceCountsLive` in
          // `GovernanceCommandCenter.tsx` and `compliancePostureMeasured` in
          // `TrustStack3Layer.tsx` — therefore passed on a failed read. `TrustStack3Layer`
          // already renders `payloadNote` as its withheld-figure reason and could never
          // have shown it, because it was always null.
          readSource('compliancePosture', compliancePostureRes, p => p),
          readSource('modelCatalog', modelCatalogRes, p => p),
          readSource('budgets', budgetsRes, p => p),
        ];
        // Published before the telemetry await below, so eighteen of nineteen surfaces
        // stop showing a skeleton as soon as they are known. Telemetry stays `pending`
        // until it settles, which is exactly what it is.
        setSourceLiveness(reduceSourceLiveness(settledOutcomes));

        // Process results (handle failures gracefully)
        let activeGuardrails: GuardrailTemplate[] = [];
        if (guardrailsRes.status === 'fulfilled') {
          activeGuardrails = guardrailsRes.value.filter(t => t.status !== 'deleted');
          setGuardrailTemplates(activeGuardrails);
        }
        if (deploymentsRes.status === 'fulfilled') {
          setDeployments(deploymentsRes.value);
        }
        if (useCasesRes.status === 'fulfilled') {
          setUseCases(useCasesRes.value);
        }
        if (frontierRes.status === 'fulfilled') {
          setFrontierAgentsList(frontierRes.value);
        }
        if (businessCasesRes.status === 'fulfilled') {
          setBusinessCases(businessCasesRes.value);
        }
        if (operatingModelsRes.status === 'fulfilled') {
          setOperatingModels(operatingModelsRes.value);
        }
        if (serviceApprovalRes.status === 'fulfilled') {
          setServiceApprovalRuns(serviceApprovalRes.value);
        }
        if (validationRes.status === 'fulfilled') {
          setGuardrailValidation(validationRes.value);
        }
        if (policiesRes.status === 'fulfilled') {
          setPolicyRecords(policiesRes.value);
        }
        if (awsAgentsRes.status === 'fulfilled') {
          setAwsAgents(awsAgentsRes.value);
        }
        if (harnessesRes.status === 'fulfilled') {
          setHarnesses(harnessesRes.value.harnesses || []);
        }
        if (awsIdentitiesRes.status === 'fulfilled') {
          setWorkloadIdentityCount(awsIdentitiesRes.value.total ?? awsIdentitiesRes.value.workload_identities?.length ?? 0);
        }
        if (awsGatewaysRes.status === 'fulfilled') {
          setGatewayCount(awsGatewaysRes.value.total ?? awsGatewaysRes.value.gateways?.length ?? 0);
        }
        // Maturity — previously fetched then discarded; now captured for the trust baseline.
        if (maturityRes.status === 'fulfilled') {
          setMaturityAssessments(maturityRes.value);
        }
        // LIVE Command Center aggregate — cost by model, budgets, anomalies, runtime metrics.
        if (commandCenterRes.status === 'fulfilled') {
          setCommandCenter(commandCenterRes.value);
        }
        // LIVE compliance posture — framework coverage + control counts.
        if (compliancePostureRes.status === 'fulfilled') {
          setCompliancePosture(compliancePostureRes.value);
        }
        // LIVE Bedrock foundation model catalog — total model count.
        if (modelCatalogRes.status === 'fulfilled') {
          setModelCatalog(modelCatalogRes.value);
        }
        // LIVE AWS Budgets (DescribeBudgets) — spend + budget utilization.
        if (budgetsRes.status === 'fulfilled') {
          setBudgets(budgetsRes.value);
        }

        // Per-guardrail metrics in ONE request. This was a loop over
        // guardrailsApi.getMetrics(template_id) — N requests per page load, each of
        // which 404s whenever the template store is unreadable. The telemetry endpoint
        // returns the same CloudWatch rollup for the whole fleet at once.
        //
        // The `.catch(() => null)` this replaces discarded the one fact three `summary`
        // fields depend on. `guardrailEvents24h`, `policyViolations` and
        // `recentGuardrailBlocks` all read `guardrailMetricsTotal`, which is `0` for an
        // empty metrics Map — so a dead telemetry endpoint published three confident
        // zeros, including a zero POLICY VIOLATION count, which is an affirmative
        // all-clear nobody measured.
        const activeWithBedrock = activeGuardrails.filter(g => g.status === 'active');
        let telemetryOutcome: GovernanceSourceOutcome;
        if (activeWithBedrock.length === 0) {
          // Not attempted. Whether that skip is SOUND depends entirely on the guardrail
          // list, so the reason records which case this is: an empty measured fleet has
          // no telemetry to read, but a REJECTED guardrail list also leaves
          // `activeGuardrails` empty — and then the skip is not evidence of anything.
          telemetryOutcome = skippedSource(
            'guardrailTelemetry',
            guardrailsRes.status === 'fulfilled'
              ? 'No active guardrail in the measured fleet, so there is no telemetry to read.'
              : 'The guardrail list did not answer, so the active-guardrail set is unknown. This skip is NOT evidence of an empty fleet, and the guardrail event counts derived from it are not measurements.',
          );
        } else {
          const [telemetryRes] = await Promise.allSettled([
            governGuardrailsApi.telemetry(AGGREGATOR_WINDOW_DAYS),
          ]);
          telemetryOutcome = readSource('guardrailTelemetry', telemetryRes, p => p);
          setGuardrailMetrics(
            metricsByTemplateId(
              activeWithBedrock,
              telemetryRes.status === 'fulfilled' ? telemetryRes.value : null,
            ),
          );
        }
        setSourceLiveness(reduceSourceLiveness([...settledOutcomes, telemetryOutcome]));

      } catch (err) {
        // DELIBERATELY NOT the channel for a per-source failure, and this is load-bearing:
        // GovernanceCommandCenter does `if (aggError) return <red box>`, REPLACING the
        // entire executive dashboard. Routing one rejected source out of nineteen through
        // `error` would blank eighteen healthy surfaces to report one outage — the exact
        // inversion of honest degradation.
        //
        // `Promise.allSettled` never rejects, so this block still only fires on a genuine
        // throw in the body above. Per-source failures travel through `sourceLiveness`,
        // which lets each surface degrade itself and only itself.
        console.error('Failed to load governance data:', err);
        setError('Some data sources unavailable — showing partial data');
      } finally {
        setLoading(false);
      }
    };

    loadData();
  }, [refreshKey]);

  // Transform guardrails for display (with metrics)
  const guardrails = useMemo<GuardrailSummary[]>(() => {
    return guardrailTemplates.map(t => ({
      template_id: t.template_id,
      name: t.name,
      status: t.status,
      features: featureSummary(t),
      guardrail_id: t.guardrail_id,
      created_at: t.created_at,
      metrics: guardrailMetrics.get(t.template_id),
    }));
  }, [guardrailTemplates, guardrailMetrics]);

  // Aggregate guardrail metrics
  const guardrailMetricsTotal = useMemo(() => {
    let totalInvocations = 0;
    // null until measured — see addMeasured. A 0 refusal total is not a finding here,
    // it is the absence of a metric AWS does not publish.
    let blockedCount: number | null = null;
    let allowedCount: number | null = null;
    let anonymizedCount = 0;
    guardrailMetrics.forEach(m => {
      totalInvocations += m.total_invocations;
      blockedCount = addMeasured(blockedCount, m.blocked_count);
      allowedCount = addMeasured(allowedCount, m.allowed_count);
      anonymizedCount += m.anonymized_count;
    });
    return {
      totalInvocations,
      blockedCount,
      allowedCount,
      anonymizedCount,
      // null, not 0, when refusals were never measured: a 0% block rate reads as a
      // measured all-clear. See addMeasured.
      blockRate: blockedCount === null || totalInvocations <= 0
        ? null
        : (blockedCount / totalInvocations) * 100,
    };
  }, [guardrailMetrics]);

  // Transform policies for display
  const policies = useMemo<PolicySummary[]>(() => {
    return policyRecords.map(p => ({
      policy_id: p.policy_id,
      name: p.name,
      description: p.description,
      resource_type: p.resource_type,
      resource_id: p.resource_id,
      status: p.status,
      rules_count: p.rules_count,
      blocking_rules: p.blocking_rules,
      triggered_count: p.triggered_count,
      last_triggered: p.last_triggered,
      created_at: p.created_at,
    }));
  }, [policyRecords]);

  // Aggregate policy metrics
  const policyMetricsTotal = useMemo(() => {
    const activePolicies = policyRecords.filter(p => p.status === 'active').length;
    const draftPolicies = policyRecords.filter(p => p.status === 'draft').length;
    const disabledPolicies = policyRecords.filter(p => p.status === 'disabled').length;
    const totalRules = policyRecords.reduce((sum, p) => sum + p.rules_count, 0);
    const blockingRules = policyRecords.reduce((sum, p) => sum + p.blocking_rules, 0);
    const totalTriggers = policyRecords.reduce((sum, p) => sum + p.triggered_count, 0);
    return {
      totalPolicies: policyRecords.length,
      activePolicies,
      draftPolicies,
      disabledPolicies,
      totalRules,
      blockingRules,
      totalTriggers,
    };
  }, [policyRecords]);

  // Transform frontier agents for display
  const frontierAgents = useMemo<FrontierAgentSummary[]>(() => {
    return frontierAgentsList.map(a => ({
      id: a.id,
      name: a.name,
      description: a.description,
      status: a.status,
    }));
  }, [frontierAgentsList]);

  // Transform deployments for display
  const deploymentSummaries = useMemo<DeploymentSummary[]>(() => {
    return deployments.map(d => ({
      deployment_id: d.deployment_id,
      deployment_name: d.deployment_name,
      status: d.status,
      template_name: d.template_id,
      created_at: d.created_at,
      updated_at: d.updated_at,
    }));
  }, [deployments]);

  // Compute governance summary from real + mock data.
  //
  // Returns `{ summary, trustScoreBasis }` rather than a bare `GovernanceSummary` so the
  // score's basis is computed from the SAME terms as the score, in one pass. A second memo
  // would have had to re-derive `posture`, `controlsImplemented` and `controlsTotal`, and
  // two copies of that logic is how a score and its disclosed denominator drift apart.
  // `GovernanceSummary` itself is unchanged — `summary` is destructured out below and the
  // returned field keeps its exact shape and name.
  const summaryWithBasis = useMemo<{ summary: GovernanceSummary; trustScoreBasis: ScoreBasis }>(() => {
    // Guardrail stats (REAL)
    const guardrailsActive = guardrailTemplates.filter(g => g.status === 'active').length;
    const guardrailsDraft = guardrailTemplates.filter(g => g.status === 'draft').length;
    const guardrailsFailed = guardrailTemplates.filter(g => g.status === 'failed').length;

    // Deployment stats (REAL)
    const deploymentsActive = deployments.filter(d => d.status === 'deployed' || d.status === 'delivered').length;
    const deploymentsPending = deployments.filter(d => d.status === 'pending' || d.status === 'deploying' || d.status === 'validating' || d.status === 'packaging').length;
    const deploymentsFailed = deployments.filter(d => d.status === 'failed' || d.status === 'rolled_back').length;

    // Use case stats (REAL)
    const productionUseCases = useCases.filter(uc => uc.status === 'Production').length;

    // Compliance aggregation — LIVE via complianceApi.getPosture(), mock fallback.
    // Mock fallbacks (COMPLIANCE_FRAMEWORKS): used when live posture is unavailable.
    const mockTotalControls = COMPLIANCE_FRAMEWORKS.reduce((sum, f) => sum + f.total, 0);
    const mockCoveredControls = COMPLIANCE_FRAMEWORKS.reduce((sum, f) => sum + f.covered, 0);
    const mockNeedsAttention = COMPLIANCE_FRAMEWORKS
      .filter(f => f.status === 'attention')
      .map(f => f.name);
    const mockFrameworksCovered = COMPLIANCE_FRAMEWORKS.filter(f => f.status === 'on-track').length;
    // The mock arm's THIRD bucket, and it must exist for the same reason the live arm's
    // `frameworksNotAssessable` does: covered + needing-attention + not-assessable has to
    // equal frameworksTotal on BOTH arms, or the fallback silently drops frameworks out of
    // the accounting. It used to be hardcoded `0` below, which was arithmetically true only
    // while the seeded catalog gave every framework some assessed control to score. Every
    // catalog status is now `'not-started'`, so all fifteen land here and `0` would have
    // meant covered(0) + attention(0) + notAssessable(0) !== 15.
    const mockFrameworksNotAssessable = COMPLIANCE_FRAMEWORKS.filter(
      f => f.status === 'not-assessed'
    ).length;
    const mockFrameworksTotal = COMPLIANCE_FRAMEWORKS.length;

    // GATED ON THE PAYLOAD'S OWN `live`, NOT ON `frameworks.length`.
    //
    // This used to read `compliancePosture && compliancePosture.frameworks.length > 0`.
    // The framework list is built from the static FRAMEWORK_META on the server, so an
    // attestation-store outage cannot shrink it: the row count stayed 15 while every
    // count under it was 0. See `compliancePostureIsMeasured` for the three measurements
    // that were published off that outage, including the trust-score term below.
    //
    // Falling to the mock arm is the DECLARED degrade for this source — see
    // `governanceSourceLiveness.ts`, whose descriptor for `compliancePosture` already
    // states that frameworksCovered/frameworksTotal/controlsImplemented/controlsTotal/
    // frameworksNeedingAttention fall back to COMPLIANCE_FRAMEWORKS "and these zeros are
    // an ABSENCE of measurement, not a measured zero". Until now that path was reachable
    // only on a REJECTED promise, never on a fulfilled-but-degraded one.
    //
    // The 80% threshold mirrors the mock's 'on-track' rule, and the Command Center's
    // framework bars, for parity.
    const posture = compliancePostureIsMeasured(compliancePosture) ? compliancePosture : null;
    // "Covered" / "needs attention" are selected on ASSESSED COVERAGE, not on
    // `coverage_pct`. `coverage_pct` is the pass rate over assessed controls only, so a
    // framework with 2 of 16 controls assessed and both passing reports 100 there — it
    // sailed past a `coverage_pct >= 80` gate and was counted as covered while 14 of its
    // controls had never been looked at. That read as honest because the field is named
    // "coverage"; it is not (client.ts FrameworkSummary.coverage_pct states the contract).
    // Selecting on assessed_pct makes this predicate measure the same quantity the
    // Command Center bars render, so "N need attention" and the bars can no longer
    // disagree, and a barely-assessed framework is correctly flagged.
    //
    // See `assessedCoveragePct` above for why this is derived rather than defaulted.
    // `null` from it means undeterminable — no controls, so no denominator. Those
    // frameworks are excluded from BOTH buckets rather than counted as failing, and
    // `frameworksNotAssessable` carries how many, so
    // covered + needing-attention + not-assessable == frameworksTotal.
    const assessedPctOf = assessedCoveragePct;
    const frameworksTotal = posture ? posture.frameworks.length : mockFrameworksTotal;
    const frameworksCovered = posture
      ? posture.frameworks.filter(f => {
          const pct = assessedPctOf(f);
          return pct !== null && pct >= 80;
        }).length
      : mockFrameworksCovered;
    const frameworksNotAssessable = posture
      ? posture.frameworks.filter(f => assessedPctOf(f) === null).length
      : mockFrameworksNotAssessable;
    const controlsImplemented = posture ? posture.total_pass : mockCoveredControls;
    const controlsTotal = posture ? posture.total_controls : mockTotalControls;
    // `assessedPctOf(f) < 80` on its own was a trap of the exact kind this sweep is about:
    // `null < 80` is TRUE in JS, so an undeterminable framework would have been named as
    // needing attention by the very expression meant to exclude it.
    const frameworksNeedingAttention = posture
      ? posture.frameworks
          .filter(f => {
            const pct = assessedPctOf(f);
            return pct !== null && pct < 80;
          })
          .map(f => f.framework_name)
      : mockNeedsAttention;

    // Cost aggregation — spend + budget utilization come from LIVE AWS Budgets
    // (governCostApi.budgets(), DescribeBudgets). Graceful fallback order, all real:
    // direct Budgets → Command Center aggregate budgets → Cost Explorer spend → 0.
    // No BU_BUDGETS mock on this path — numbers are real or honestly zero.
    // Only trust a payload that reports live=true with a real limit (never-blank guarantee).
    const budgetsUsable =
      budgets && budgets.live && budgets.total_limit > 0
        ? budgets
        : commandCenter?.budgets && commandCenter.budgets.live && commandCenter.budgets.total_limit > 0
          ? commandCenter.budgets
          : null;
    const costModelUsable = commandCenter?.cost_by_model && commandCenter.cost_by_model.live
      ? commandCenter.cost_by_model
      : null;
    const anomaliesUsable = commandCenter?.anomalies && commandCenter.anomalies.live
      ? commandCenter.anomalies
      : null;

    const monthlySpend = budgetsUsable
      ? budgetsUsable.total_actual
      : costModelUsable
        ? costModelUsable.total
        : 0;
    const budgetUtilization = budgetsUsable
      ? Math.round((budgetsUsable.total_actual / budgetsUsable.total_limit) * 100)
      : 0;
    const costAnomalies = anomaliesUsable ? anomaliesUsable.count : ANOMALY_ALERTS.length;

    // Model inventory — totalModels LIVE via governModelsApi.catalog(); modelsInProduction
    // LIVE via getData runtime metrics (models with CloudWatch invocation activity).
    //
    // BOTH NULL WHEN UNMEASURED, 2026-11-12. They were `: 5` and `: 4` — fabricated counts
    // published whenever the read failed, which is the exact thing the trust-score comment
    // immediately below this block forbids. A dead catalog read publishing `5` against an
    // account with 123 models is not a degraded reading, it is a wrong one, and `null`
    // forces a consumer to say "not measured" instead.
    const totalModels = modelCatalog && modelCatalog.live ? modelCatalog.total : null;
    const modelsInProduction = commandCenter?.runtime_metrics && commandCenter.runtime_metrics.live
      ? commandCenter.runtime_metrics.by_model.length
      : null;

    // Compute trust score — UNMEASURED TERMS ARE EXCLUDED, NOT DEFAULTED.
    //
    // Both of these read `length > 0 ? ratio : 50` before. That `50` fired in two very
    // different situations and was wrong in both:
    //
    //   * the source REJECTED, so `guardrailTemplates` / `deployments` is `[]` for
    //     transport reasons and nothing was measured at all; and
    //   * the source ANSWERED with an empty estate, making the ratio 0/0 — undefined,
    //     which is not 50 and not 0 either. A fleet of zero guardrails has no
    //     active-guardrail percentage.
    //
    // Either way a confident 50-out-of-100 was averaged into an executive trust score on
    // the strength of no evidence. MEASURED AS OF 2026-10-22: `/api/v1/deployments`
    // returns `[]` on this account, so `deploymentScore` was contributing exactly that
    // invented 50 to the live Command Center. `ratioTerm` returns `include: false` for
    // both cases and `blendScoreTerms` averages only what is left, so the score now moves
    // with the evidence and `trustScoreBasis` reports how much evidence there was.
    const guardrailTerm = ratioTerm(
      'Active guardrail ratio',
      guardrailsActive,
      guardrailTemplates.length,
      sourceLiveness.sources.guardrails.measured,
    );
    const deploymentTerm = ratioTerm(
      'Deployed ratio',
      deploymentsActive,
      deployments.length,
      sourceLiveness.sources.deployments.measured,
    );
    // Trust baseline — LIVE: blend the compliance signal (0-100) with org maturity
    // composite (0-5 scale, scaled ×20 → 0-100). Falls back to the prior hardcoded 78
    // when neither live signal is present, preserving current behavior on outage.
    //
    // The compliance term is PASSING CONTROLS OVER THE WHOLE ESTATE
    // (total_pass / total_controls), never `overall_coverage_pct`. `overall_coverage_pct`
    // is the pooled pass rate over ASSESSED controls only: it reads 100 in the reference
    // account off 24 of 826 controls, so blending it here lifted trustScore by ~30 points
    // on the strength of "everything we bothered to look for was found". The defect read
    // as honest because the field is named "coverage" and the value was genuinely
    // measured — it was the denominator that was wrong, and the denominator is invisible
    // once the number is averaged into a score (client.ts CompliancePosture states the
    // contract: use overall_assessed_pct for coverage).
    //
    // Why pass-over-estate rather than `overall_assessed_pct` itself: assessed_pct is
    // blind to outcome, so "we assessed 8.5% of the estate and every one failed" would
    // contribute the identical trust baseline as "8.5% assessed, all passing".
    // total_pass / total_controls moves with BOTH breadth of assessment and result, and
    // since total_pass <= total_assessed it can never exceed assessed_pct — it is the
    // conservative form of the same coverage figure, and it equals the compliance
    // percentage the Command Center already displays (controlsImplemented/controlsTotal),
    // so the score and the rendered percentage cannot drift apart. Note the passing
    // controls were FOUND, not TESTED — see ComplianceAssurance for that disclosure.
    const trustBaselineParts: number[] = [];
    if (posture) {
      const passOverEstatePct = controlsTotal > 0 ? (controlsImplemented / controlsTotal) * 100 : 0;
      trustBaselineParts.push(Math.max(0, Math.min(100, passOverEstatePct)));
    }
    const maturityComposites = maturityAssessments
      .map(a => a.computed?.composite)
      .filter((c): c is number => typeof c === 'number' && c > 0);
    if (maturityComposites.length > 0) {
      const avgComposite = maturityComposites.reduce((a, b) => a + b, 0) / maturityComposites.length;
      trustBaselineParts.push(Math.max(0, Math.min(100, avgComposite * 20)));
    }
    //
    // `measuredBaseline` is null, NOT 78, when neither signal answered. The legacy 78 is
    // still what `trustScore` falls back to if nothing at all was measured — removing it
    // would require making `trustScore` nullable, which is a shape change this hook's ~18
    // consumers cannot absorb silently. It is instead reported as what it is:
    // `trustScoreBasis.fabricated` is true in that state and no surface may badge it live.
    const measuredBaseline = trustBaselineParts.length > 0
      ? Math.round(trustBaselineParts.reduce((a, b) => a + b, 0) / trustBaselineParts.length)
      : null;
    const baselineTerm = {
      name: 'Compliance + maturity baseline',
      value: measuredBaseline ?? 0,
      include: measuredBaseline !== null,
    };
    const blended = blendScoreTerms([guardrailTerm, deploymentTerm, baselineTerm]);
    const trustScoreBasis = blended.basis;
    const trustScore = blended.score ?? 78;

    const agentInventory = deriveAgentInventory([
      {
        name: 'AWS agent discovery',
        measured: sourceLiveness.sources.awsAgents.measured && awsAgents !== null,
        count: awsAgents?.total ?? 0,
      },
      {
        name: 'Frontier agents',
        measured: sourceLiveness.sources.frontierAgents.measured,
        count: frontierAgentsList.length,
      },
      {
        name: 'AgentCore harnesses',
        measured: sourceLiveness.sources.harnesses.measured,
        count: harnesses.length,
      },
      {
        name: 'Agent-shaped deployments',
        measured: sourceLiveness.sources.deployments.measured,
        count: deployments.filter(d => d.template_id?.toLowerCase().includes('agent')).length,
      },
    ]);

    return { summary: {
      // Risk posture
      trustScore,
      trustTrend: 'improving',
      // Unmeasured: nothing in this aggregator reads an incident store. Previously
      // INCIDENT_SUMMARY.open (3) and .critical (1) — the latter rendering a standing red
      // "1 Critical" chip on the Command Center for an account whose incident table is
      // empty. If an incident source is wired later, set these from it; do not restore a
      // constant.
      openIncidents: null,
      criticalIncidents: null,
      guardrailEvents24h: guardrailMetricsTotal.totalInvocations || 0, // REAL from guardrail metrics
      policyViolations: guardrailMetricsTotal.blockedCount || 0, // REAL - blocked = policy violations

      // Inventory (MIX of real and mock)
      totalUseCases: useCases.length,
      deployedUseCases: productionUseCases,
      catalogUseCases: useCases.filter(uc => uc.status === 'Concept').length,
      totalModels, // LIVE — governModelsApi.catalog().total (fallback 5)
      modelsInProduction, // LIVE — getData runtime_metrics.by_model count (fallback 4)
      modelsPendingReview: null, // UNMEASURED — no review-queue source. Was the literal 1.
      totalAgents: agentInventory.total,
      totalAgentsBasis: agentInventory.basis,
      // From the single AWS discovery read. `null`, not 0, when it did not answer: the
      // Command Center's own note says this account runs 31 AgentCore runtimes, so the
      // old `?? 0` rendered a false empty estate. A measured 0 passes through as 0.
      bedrockAgents: awsAgents ? awsAgents.bedrock_agents : null,
      agentcoreRuntimes: awsAgents ? awsAgents.agentcore_runtimes : null,
      agentsWithPolicies: guardrailsActive,
      workloadIdentities: workloadIdentityCount,
      gateways: gatewayCount,

      // Guardrails (REAL)
      guardrailsActive,
      guardrailsDraft,
      guardrailsFailed,

      // Deployments (REAL)
      deploymentsActive,
      deploymentsPending,
      deploymentsFailed,

      // Harnesses (REAL — from list_harnesses)
      harnessCount: harnesses.length,
      harnessesReady: harnesses.filter((h) => h.status === 'READY').length,

      // Compliance (LIVE — complianceApi.getPosture(), mock fallback)
      frameworksCovered,
      frameworksNotAssessable,
      frameworksTotal,
      controlsImplemented,
      controlsTotal,
      frameworksNeedingAttention,

      // Cost (LIVE — governCommandCenterApi.getData(), mock fallback)
      monthlySpend,
      budgetUtilization,
      costAnomalies,
      savingsRealized: null, // UNMEASURED — no savings source. Was the literal 4810.
      savingsTarget: null, // UNMEASURED — no savings source. Was the literal 7500.

      // Activity
      recentDeployments: deployments.filter(d => {
        const created = new Date(d.created_at);
        const now = new Date();
        return (now.getTime() - created.getTime()) < 24 * 60 * 60 * 1000;
      }).length,
      recentApprovals: businessCases.filter(bc => bc.status === 'Approved').length + serviceApprovalRuns.filter(sa => sa.status === 'completed').length,
      recentGuardrailBlocks: guardrailMetricsTotal.blockedCount || 0, // REAL from metrics

      // NO `validation*` FIELDS HERE. See the tombstone on `GovernanceSummary`.
    }, trustScoreBasis };
    // `guardrailValidation` is NOT a dependency of this memo any more: nothing in the
    // summary reads it. It is still a dependency of `controlChecklist` and `activityFeed`,
    // which do.
  }, [guardrailTemplates, deployments, useCases, frontierAgentsList, businessCases, serviceApprovalRuns, guardrailMetricsTotal, awsAgents, harnesses, workloadIdentityCount, gatewayCount, commandCenter, compliancePosture, modelCatalog, maturityAssessments, budgets, sourceLiveness]);

  const summary = summaryWithBasis.summary;
  const trustScoreBasis = summaryWithBasis.trustScoreBasis;

  // Pipeline health from real use case data
  const pipeline = useMemo<PipelineHealth>(() => {
    const stages = [
      { name: 'Concept', count: useCases.filter(uc => uc.status === 'Concept').length, color: '#6366f1' },
      { name: 'Active', count: useCases.filter(uc => uc.status === 'Active').length, color: '#f59e0b' },
      { name: 'Pilot', count: useCases.filter(uc => uc.status === 'Pilot').length, color: '#3b82f6' },
      { name: 'Production', count: useCases.filter(uc => uc.status === 'Production').length, color: '#10b981' },
    ];

    // Find blocked items (use cases stuck in non-production status)
    const blockedItems = useCases
      .filter(uc => uc.status === 'Paused')
      .map(uc => ({
        id: uc.use_case_id,
        name: uc.name,
        stage: uc.status,
        blockedReason: 'Paused - awaiting review',
        owner: uc.business_owner || 'Unassigned',
        daysBlocked: Math.floor((Date.now() - new Date(uc.updated_at).getTime()) / (1000 * 60 * 60 * 24)),
      }));

    return {
      stages,
      blockedItems,
      avgTimeToProduction: 18,
    };
  }, [useCases]);

  // Activity feed from real deployments + guardrails
  const activityFeed = useMemo<ActivityFeedItem[]>(() => {
    const items: ActivityFeedItem[] = [];

    // Add recent deployments
    deployments.slice(0, 5).forEach(d => {
      items.push({
        id: `deploy-${d.deployment_id}`,
        ts: d.updated_at || d.created_at,
        type: 'deployment',
        severity: d.status === 'failed' ? 'high' : 'low',
        module: 'build',
        title: `${d.deployment_name} ${d.status}`,
        description: d.template_id || 'Deployment',
        actor: d.created_by,
      });
    });

    // Add guardrail changes
    guardrailTemplates.slice(0, 5).forEach(g => {
      items.push({
        id: `guardrail-${g.template_id}`,
        ts: g.created_at,
        type: 'guardrail',
        severity: g.status === 'active' ? 'low' : g.status === 'failed' ? 'high' : 'medium',
        module: 'secure',
        title: `Guardrail "${g.name}" ${g.status}`,
        description: `Features: ${featureSummary(g).join(', ') || 'None configured'}`,
        actor: g.created_by,
      });
    });

    // Add business case approvals
    businessCases.slice(0, 5).forEach(bc => {
      // `computed` is optional-and-nullable: a business case nobody has costed carries no
      // financials. `|| 0` rendered "ROI: 0% | NPV: $0k" for it — two invented financial
      // facts on the activity feed — and also discarded a genuinely measured zero of
      // either. Null survives to the em dash; a measured 0 still prints "0%" / "$0k".
      const roi = bc.computed?.financials?.roi ?? null;
      const npv = bc.computed?.financials?.npv ?? null;
      items.push({
        id: `bc-${bc.business_case_id}`,
        ts: bc.updated_at || bc.created_at,
        type: 'approval',
        severity: bc.status === 'Approved' ? 'low' : bc.status === 'Rejected' ? 'high' : 'medium',
        module: 'plan',
        title: `Business Case "${bc.name}" ${bc.status}`,
        description: `ROI: ${roi === null ? '—' : `${(roi * 100).toFixed(0)}%`} | NPV: ${npv === null ? '—' : `$${(npv / 1000).toFixed(0)}k`}`,
        actor: bc.created_by || undefined,
      });
    });

    // Add operating model changes
    operatingModels.slice(0, 3).forEach(om => {
      // The ladder is L1..L5, so the `|| 0` this replaces printed "Maturity: L0" — a rung
      // that does not exist — for an operating model whose assessment was never computed.
      const maturityLevel = om.computed?.maturity_level ?? null;
      items.push({
        id: `om-${om.operating_model_id}`,
        ts: om.updated_at || om.created_at,
        type: 'config',
        severity: 'low',
        module: 'plan',
        title: `Operating Model "${om.name}" updated`,
        description: `Pattern: ${om.pattern || 'Hub-and-Spoke'} | Maturity: ${maturityLevel === null ? 'not assessed' : `L${maturityLevel}`}`,
        actor: om.created_by || undefined,
      });
    });

    // Add service approval runs
    serviceApprovalRuns.slice(0, 5).forEach(sa => {
      const completedPhases = sa.phases?.filter(p => p.status === 'complete').length || 0;
      const totalPhases = sa.phases?.length || 8;
      items.push({
        id: `sa-${sa.slug}`,
        ts: sa.updated_at || sa.created_at,
        type: 'approval',
        severity: sa.status === 'failed' ? 'high' : sa.status === 'completed' ? 'low' : 'medium',
        module: 'secure',
        title: `Service Approval: ${sa.service} ${sa.status}`,
        description: `Framework: ${sa.framework?.toUpperCase() || 'CCMv4'} | Progress: ${completedPhases}/${totalPhases} phases`,
        actor: sa.created_by || undefined,
      });
    });

    // NO cost anomalies are pushed here. ANOMALY_ALERTS used to be appended
    // unconditionally, which meant the feed was NEVER empty while every real contributor
    // was, so the three invented alerts were the first paint of the Command Center. They
    // also carried relative-time STRINGS ("2h ago"), which `Date.parse` turns into NaN —
    // see `sortActivityFeed`. There is no measured anomaly feed to put here: the
    // `commandCenter.anomalies` payload publishes a COUNT, not rows.
    // Add guardrail validation test runs
    if (guardrailValidation?.recentRuns) {
      guardrailValidation.recentRuns.forEach(run => {
        items.push({
          id: `validation-${run.id}`,
          ts: run.timestamp,
          type: 'guardrail',
          severity: run.status === 'success' ? 'low' : run.status === 'partial' ? 'medium' : 'high',
          module: 'secure',
          title: `Validation: ${run.suiteName} ${run.status}`,
          description: `${run.passed}/${run.totalTests} tests passed • ${run.guardrailName}`,
          link: '/secure/guardrails/observability',
          // MOCK_VALIDATION_SUMMARY — a hardcoded literal behind no endpoint. See the
          // module docblock's mock list and `ActivityFeedItem.seeded`.
          seeded: true,
        });
      });
    }

    // Sort by timestamp (most recent first), sinking rows whose `ts` is not a parseable
    // instant. See `sortActivityFeed` for why a raw subtraction was not enough.
    return sortActivityFeed(items);
  }, [deployments, guardrailTemplates, businessCases, operatingModels, serviceApprovalRuns, guardrailValidation]);

  // Compute real risk heatmap from use case data
  const useCaseRiskHeatmap = useMemo<UseCaseRiskHeatmapRow[]>(() => {
    return useCases
      .filter(uc => uc.scores?.risk_governance) // Only include use cases with risk scores
      .map(uc => {
        const rg = uc.scores.risk_governance;
        // Convert 1-5 scores to 0-100 risk scale (higher = riskier)
        // Original scores: 1=high risk, 5=low risk, so we invert: (5 - score) * 25
        const scores = [
          Math.round((5 - rg.regulatory_compliance) * 25),
          Math.round((5 - rg.data_privacy_security) * 25),
          Math.round((5 - rg.ethical_bias_risk) * 25),
          Math.round((5 - rg.model_reliability) * 25),
          Math.round((5 - rg.autonomous_decision_risk) * 25),
        ];
        const compositeRisk = uc.computed?.risk_score ?? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
        return {
          useCaseId: uc.use_case_id,
          name: uc.name,
          status: uc.status,
          goNoGo: uc.computed?.go_no_go ?? 'N/A',
          scores,
          compositeRisk,
        };
      })
      .sort((a, b) => b.compositeRisk - a.compositeRisk); // Sort by risk, highest first
  }, [useCases]);

  // Top risky use cases for bar chart
  const topRiskyUseCases = useMemo<TopRiskyUseCase[]>(() => {
    return useCases
      .filter(uc => uc.computed?.risk_score != null)
      .map(uc => ({
        useCaseId: uc.use_case_id,
        name: uc.name,
        riskScore: uc.computed?.risk_score ?? 0,
        status: uc.status,
        goNoGo: uc.computed?.go_no_go ?? 'N/A',
        businessDomain: uc.business_domain,
      }))
      .sort((a, b) => b.riskScore - a.riskScore)
      .slice(0, 8); // Top 8 riskiest
  }, [useCases]);

  // Compute 30-day trend data (using real metrics where available, simulated history otherwise)
  const trendData30d = useMemo<TrendDataPoint[]>(() => {
    const today = new Date();
    const baselineTrust = summary.trustScore || 75;
    const dailyInvocations = guardrailMetricsTotal.totalInvocations / 1; // 24h data
    // `?? 0` is acceptable HERE and nowhere else in this change: every non-today point
    // in this series is already synthesised (Math.sin / trendNoise, see below), so it is
    // not a measured claim about refusals in either direction. The simulated 30-day
    // trend is its own honesty problem and is NOT fixed here - fixing it is a separate
    // work item, and widening this commit to cover it would bury the refusal fix.
    const dailyBlocks = (guardrailMetricsTotal.blockedCount ?? 0) / 1;

    return Array.from({ length: 30 }, (_, i) => {
      const date = new Date(today);
      date.setDate(date.getDate() - (29 - i));

      // If we have real data for today (day 30), use it. Otherwise, simulate based on baseline
      const isToday = i === 29;
      const dayVariance = Math.sin(i / 3) * 3;
      const trendImprovement = i * 0.15; // Slight improvement trend

      return {
        day: i + 1,
        date: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        // Clamped to the score's own domain [0, 100]. This used to floor at 50, a
        // plausibility bound picked when the trust baseline sat in the high 70s and the
        // floor never bound. Now that the compliance term is honest coverage rather than a
        // pass rate over assessed controls, the baseline is ~53 and a 50 floor clips the
        // early simulated days flat, which renders as a real "we were stuck, then
        // improved" story on the sparkline instead of the wobble it is.
        trustScore: isToday
          ? baselineTrust
          : Math.round(Math.max(0, Math.min(100, baselineTrust - 5 + dayVariance + trendImprovement))),
        guardrailHits: isToday
          ? dailyInvocations
          : Math.round(Math.max(0, dailyInvocations * (0.7 + trendNoise(i * 2 + 1) * 0.6))),
        violations: isToday
          ? dailyBlocks
          : Math.round(Math.max(0, dailyBlocks * (0.5 + trendNoise(i * 2 + 2) * 1.0))),
      };
    });
  }, [summary.trustScore, guardrailMetricsTotal]);

  // Compute Governance Control Checklist from real AVA data
  const controlChecklist = useMemo<GovernanceControl[]>(() => {
    const hasPII = guardrailTemplates.some(g => g.status === 'active' && g.pii_entities && g.pii_entities.length > 0);
    const hasContent = guardrailTemplates.some(g => g.status === 'active' && g.content_filters && g.content_filters.length > 0);
    const hasTopics = guardrailTemplates.some(g => g.status === 'active' && g.denied_topics && g.denied_topics.length > 0);
    const hasGrounding = guardrailTemplates.some(g => g.status === 'active' && g.contextual_grounding?.enabled);
    const hasWordFilter = guardrailTemplates.some(g => g.status === 'active' && (g.word_filter?.enable_profanity || (g.word_filter?.blocked_words?.length ?? 0) > 0));

    const activeGuardrails = guardrailTemplates.filter(g => g.status === 'active').length;
    const totalDeployments = deployments.length;
    const useCasesWithRisk = useCases.filter(uc => uc.computed?.risk_score != null).length;
    const productionUseCases = useCases.filter(uc => uc.status === 'Production').length;
    const approvedBusinessCases = businessCases.filter(bc => bc.status === 'Approved').length;
    const hasValidationTests = guardrailValidation && guardrailValidation.totalSuites > 0;
    // `passRate24h` is NULL when no suite ran. `null >= 95` is FALSE in JS, so the
    // old expression quietly reported an unmeasured control as NOT PASSING -- which
    // looks like a finding rather than an absence. Both states must be
    // distinguishable, so this is null-checked explicitly and callers get null.
    const validationPassing =
      guardrailValidation == null || guardrailValidation.passRate24h == null
        ? null
        : guardrailValidation.passRate24h >= 95;

    return [
      {
        id: 'pii-protection',
        name: 'PII Protection',
        description: 'Detect and redact personally identifiable information',
        category: 'technical',
        implemented: hasPII,
        details: hasPII ? `${guardrailTemplates.filter(g => g.pii_entities?.length).length} guardrail(s) with PII detection` : undefined,
        action: hasPII ? undefined : 'Add PII entities to a guardrail in Secure',
        link: '/secure/guardrails',
      },
      {
        id: 'content-filtering',
        name: 'Content Filtering',
        description: 'Filter harmful or inappropriate content',
        category: 'technical',
        implemented: hasContent,
        details: hasContent ? `Content filters active on ${guardrailTemplates.filter(g => g.content_filters?.length).length} guardrail(s)` : undefined,
        action: hasContent ? undefined : 'Enable content filters on a guardrail',
        link: '/secure/guardrails',
      },
      {
        id: 'topic-blocking',
        name: 'Topic Blocking',
        description: 'Block sensitive or off-limits topics',
        category: 'technical',
        implemented: hasTopics,
        details: hasTopics ? `${guardrailTemplates.filter(g => g.denied_topics?.length).length} guardrail(s) with denied topics` : undefined,
        action: hasTopics ? undefined : 'Configure denied topics in a guardrail',
        link: '/secure/guardrails',
      },
      {
        id: 'grounding',
        name: 'Contextual Grounding',
        description: 'Reduce hallucinations with source grounding',
        category: 'technical',
        implemented: hasGrounding,
        details: hasGrounding ? 'Grounding enabled with threshold checks' : undefined,
        action: hasGrounding ? undefined : 'Enable contextual grounding in a guardrail',
        link: '/secure/guardrails',
      },
      {
        id: 'word-filter',
        name: 'Word & Profanity Filter',
        description: 'Block specific words and profanity',
        category: 'technical',
        implemented: hasWordFilter,
        details: hasWordFilter ? 'Word filtering active' : undefined,
        action: hasWordFilter ? undefined : 'Enable profanity filter or add blocked words',
        link: '/secure/guardrails',
      },
      {
        id: 'guardrail-deployed',
        name: 'Guardrails Deployed',
        description: 'At least one active guardrail protecting workloads',
        category: 'security',
        implemented: activeGuardrails > 0,
        details: activeGuardrails > 0 ? `${activeGuardrails} active guardrail(s)` : undefined,
        action: activeGuardrails > 0 ? undefined : 'Create and publish a guardrail in Secure',
        link: '/secure/guardrails',
      },
      {
        id: 'risk-assessment',
        name: 'Risk Assessment Complete',
        description: 'Use cases have been risk-scored',
        category: 'governance',
        implemented: useCasesWithRisk > 0,
        details: useCasesWithRisk > 0 ? `${useCasesWithRisk}/${useCases.length} use cases scored` : undefined,
        action: useCasesWithRisk > 0 ? undefined : 'Score use cases in Plan → Prioritization',
        link: '/use-cases',
      },
      {
        id: 'business-case',
        name: 'Business Case Approved',
        description: 'Financial justification reviewed and approved',
        category: 'governance',
        implemented: approvedBusinessCases > 0,
        details: approvedBusinessCases > 0 ? `${approvedBusinessCases} business case(s) approved` : undefined,
        action: approvedBusinessCases > 0 ? undefined : 'Create and approve a business case in Plan',
        link: '/business-cases',
      },
      {
        id: 'production-deployment',
        name: 'Production Deployment',
        description: 'Use cases deployed to production',
        category: 'process',
        implemented: productionUseCases > 0 || totalDeployments > 0,
        details: productionUseCases > 0 || totalDeployments > 0
          ? `${productionUseCases} use case(s) in production, ${totalDeployments} deployment(s)`
          : undefined,
        action: productionUseCases > 0 || totalDeployments > 0 ? undefined : 'Deploy an agent or application in Build',
        link: '/deployments',
      },
      {
        id: 'validation-testing',
        name: 'Guardrail Validation Testing',
        description: 'Automated tests verify guardrails block/pass as expected',
        category: 'technical',
        implemented: hasValidationTests ?? false,
        details: hasValidationTests
          ? `${guardrailValidation?.totalSuites} test suite(s), ${guardrailValidation?.passRate24h}% pass rate`
          : undefined,
        action: hasValidationTests ? undefined : 'Create test suites in Guardrails → Validation',
        link: '/secure/guardrails/observability',
      },
      {
        id: 'validation-passing',
        name: 'Validation Tests Passing',
        description: 'All guardrail validation tests passing (≥95%)',
        category: 'security',
        // THREE STATES, NOT TWO. `validationPassing` is now `true | false | null`, and
        // the old two-armed ternary collapsed null into the FAILING arm -- it would have
        // rendered "null% pass rate - below 95% threshold", which asserts a failed
        // control about a suite that never ran, and attached a "Review failing tests"
        // action pointing at tests that do not exist.
        //
        // `implemented` stays false when unmeasured, because an unmeasured control is
        // certainly not demonstrated. The DETAILS are what must not lie about why.
        implemented: validationPassing ?? false,
        details:
          validationPassing === null
            ? (guardrailValidation?.note
               ?? 'No guardrail test-suite runner is implemented, so this is UNMEASURED rather than failing.')
            : validationPassing
              ? `${guardrailValidation?.passRate24h}% pass rate, ${guardrailValidation?.failedTests24h} failed in 24h`
              : `${guardrailValidation?.passRate24h}% pass rate - below 95% threshold`,
        action:
          validationPassing === null
            ? 'Run the measured probe: Govern → Controls → guardrail efficacy'
            : validationPassing
              ? undefined
              : 'Review failing tests in Guardrails → Validation',
        link: '/secure/guardrails/observability',
      },
    ];
  }, [guardrailTemplates, deployments, useCases, businessCases, guardrailValidation]);

  const controlStats = useMemo(() => {
    const implemented = controlChecklist.filter(c => c.implemented).length;
    const total = controlChecklist.length;
    return {
      implemented,
      total,
      percentage: total > 0 ? Math.round((implemented / total) * 100) : 0,
    };
  }, [controlChecklist]);

  // Expected-cost roll-up: join use cases to their client-side cost models and
  // price them via the shared MODEL_PRICING. AVA's first real use-case→cost join.
  const expectedCost = useMemo(() => {
    const byModel = new Map<string, { modelId: string; modelName: string; monthly: number; useCases: number }>();
    let totalMonthly = 0;
    let useCasesWithEstimate = 0;
    for (const uc of useCases) {
      const cm = costInputStore.get(uc.use_case_id);
      if (!cm || !isPricedModelId(cm.model_id)) continue;
      const monthly = computeExpectedCost(cm).monthlyCost;
      totalMonthly += monthly;
      useCasesWithEstimate++;
      const existing = byModel.get(cm.model_id);
      if (existing) { existing.monthly += monthly; existing.useCases++; }
      else byModel.set(cm.model_id, { modelId: cm.model_id, modelName: PRICED_MODEL_LABELS[cm.model_id], monthly, useCases: 1 });
    }
    return {
      totalMonthly,
      totalAnnual: totalMonthly * 12,
      useCasesWithEstimate,
      byModel: Array.from(byModel.values()).sort((a, b) => b.monthly - a.monthly),
    };
  }, [useCases]);

  // Assurance basis for the compliance counts in `summary`. Same payload the counts come
  // from, so a partial outage can never pair live counts with a stale qualifier (or the
  // reverse). Null when the mock COMPLIANCE_FRAMEWORKS fallback is in play — the mock has
  // no notion of "assessed", so there is nothing honest to say about it.
  const complianceAssurance = useMemo<ComplianceAssurance | null>(() => {
    // `compliancePostureIsMeasured`, not `frameworks.length === 0`. The old test let a
    // store-unreachable read through, and this object's `assessedPct` is the figure the
    // Command Center prints as "0 of 826 controls assessed (0%)" and TrustStack3Layer
    // prints as its coverage headline. Both are percentages derived from counts whose own
    // server note says "Do not render any percentage derived from these counts."
    //
    // Returning null is the already-handled state at every call site: the Command Center
    // omits the whole assurance line, and `TrustStack3Layer.compliancePostureMeasured`
    // (`!!agg.complianceAssurance && sources.compliancePosture.measured`) already guards
    // each of its nine non-null assertions on it.
    if (!compliancePostureIsMeasured(compliancePosture)) return null;
    const totalControls = compliancePosture.total_controls;
    const assessedControls = compliancePosture.total_assessed
      ?? compliancePosture.total_pass + compliancePosture.total_gaps;
    return {
      totalControls,
      assessedControls,
      notAssessedControls: compliancePosture.total_not_assessed
        ?? Math.max(0, totalControls - assessedControls),
      autoDetectedControls: compliancePosture.auto_detected_count,
      passRateOverAssessedPct: Math.round(compliancePosture.overall_coverage_pct),
      assessedPct: Math.round(
        compliancePosture.overall_assessed_pct
          ?? (totalControls > 0 ? (assessedControls / totalControls) * 100 : 0),
      ),
    };
  }, [compliancePosture]);

  const refresh = () => setRefreshKey(k => k + 1);

  return {
    loading,
    error,
    summary,
    pipeline,
    activityFeed,

    // Real data
    guardrails,
    policies,
    deployments: deploymentSummaries,
    useCases,
    businessCases,
    operatingModels,
    serviceApprovalRuns,
    frontierAgents,
    harnesses,
    guardrailMetricsTotal,
    policyMetricsTotal,

    // Real risk data from use cases
    useCaseRiskHeatmap,
    useCaseRiskCategories: USE_CASE_RISK_CATEGORIES,
    topRiskyUseCases,

    // Trend data
    trendData30d,

    // Governance Control Checklist
    controlChecklist,
    controlStats,

    // Guardrail Validation data
    guardrailValidation,

    // Assurance basis for summary.controlsImplemented / controlsTotal
    complianceAssurance,

    // ADDITIVE — per-source outcomes for all nineteen calls, and the trust score's basis.
    // Nothing above this line changed shape or name.
    sourceLiveness,
    trustScoreBasis,

    // Mock data (still needed for some views)
    complianceFrameworks: COMPLIANCE_FRAMEWORKS,
    costByModel: COST_BY_MODEL,

    // Expected-cost roll-up across use cases (Plan → FinOps join)
    expectedCost,

    refresh,
  };
}

export default useGovernanceAggregator;

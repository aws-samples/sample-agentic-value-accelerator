/**
 * TrustStack3Layer — 3-Layer Trust Stack view for AVA Platform
 *
 * Shows the ACTUAL governance posture of the estate across three layers, graded from
 * the same reads the rest of Govern uses.
 *
 * Status markers: 'done' (implemented), 'partial' (UI-only / coming soon), 'todo' (not started)
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE IS NOT ALLOWED TO HAVE ITS OWN SCORE
 * ─────────────────────────────────────────────────────────────────────────────
 * It used to. This view was a PARALLEL PRESENTATION LAYER: it consumed live hooks,
 * but every score was computed here and nowhere else, so it published figures that
 * contradicted the authoritative Govern numbers. Three defects, all fixed below:
 *
 *  1. An unmeasured layer was DEFAULTED to a baseline constant (L1_BASELINE=80,
 *     L2_BASELINE=85, L3_BASELINE=65) and then averaged unconditionally into an
 *     87% headline. That is the exact inverse of this codebase's rule — see
 *     data/useDataReadiness.ts `summarizeReadiness` and data/dataReadinessEngine.ts
 *     `measuredDimensions`: an unmeasured dimension is EXCLUDED from a score, never
 *     defaulted and never zeroed. The constants are gone; `score` is `number | null`
 *     and the headline renders an em dash with "N of 3 layers graded" when nothing
 *     was measured.
 *  2. The headline 87% sat beside the authoritative governance posture score of 86.5.
 *     The near-coincidence was the danger: they read as the same number while sharing
 *     zero inputs. The header now READS the real one from governPostureScoreApi — it
 *     is never transcribed — and labels the layer pooling as a separate metric.
 *  3. The Evidence tile counted an 11-entry array of AVA PLATFORM-CAPABILITY TOGGLES
 *     ("a business case is approved", "PII entities configured") and labelled the
 *     result "Controls evidenced across all layers" under a Live badge. The
 *     authoritative figure, from the same hook instance, is 24 of 826 framework
 *     controls assessed — two orders of magnitude apart. The tile now reads
 *     `agg.complianceAssurance` and the capability count is labelled as what it is.
 *
 * Rule for anything added here: a number rendered in this view is either read from a
 * payload that claims `live`, or it is marked declared. There is no third option, and
 * there is no fallback constant.
 */
import { useEffect, useMemo, useState } from 'react';
import { Icon, type IconName } from './icons';
import { downloadJSON, dateStamp } from './exportUtils';
import { AGENT_SCOPE_META, type AgentScopeLevel } from './autonomyLadder';
import useGovernanceAggregator, { type GovernanceAggregatorResult } from './useGovernanceAggregator';
import { MockDataBadge, LiveDataBadge } from './DataSourceIndicator';
import { useLiveKPIs } from './useLiveKPIs';
import { useGuardrailMetrics } from './useGuardrailMetrics';
// The posture headline gate, imported rather than reimplemented. GovernPostureScore.tsx
// owns the decision "is `overall_score` a finding or the response schema's placeholder?",
// and this file renders the same figure out of the same endpoint — a local copy of the
// predicate is exactly how the two would come to disagree.
import { overallScoreWasMeasured } from './GovernPostureScore';
import {
  governFleetApi,
  governResourceTagsApi,
  governAuditApi,
  governPostureScoreApi,
  governGuardrailsApi,
  type FleetSummary,
  type AwsGovernanceResourceTagsResponse,
  type PostureScoreResponse,
  type AwsGuardrailTelemetryResponse,
} from '../../api/client';

type Status = 'done' | 'partial' | 'todo';

interface Capability {
  status: Status;
  text: string;
}

function statusIcon(status: Status) {
  if (status === 'done') return <Icon name="check-circle" className="w-3.5 h-3.5 text-emerald-600" strokeWidth={2} />;
  if (status === 'partial') return <Icon name="circle-half" className="w-3.5 h-3.5 text-amber-500" strokeWidth={2} />;
  return <Icon name="circle" className="w-3.5 h-3.5 text-slate-400" strokeWidth={2} />;
}

// ─────────────────────────── Types ───────────────────────────
interface KPI {
  label: string;
  value: string | number;
  sub: string;
  color: string;
}

interface Module {
  label: string;
  icon: IconName;
  desc: string;
  route?: string;
}

interface KeyControl {
  id: string;
  name: string;
  status: 'Active' | 'Pending' | 'Review';
}

interface AwsServiceMapping {
  service: string;
  challenge: string;
  solves: string;
  features: string[];
}

interface LoDActivity {
  title: string;
  how: string;
}

interface LineOfDefense {
  role: string;
  subtitle: string;
  activities: LoDActivity[];
}

interface ThreeLoD {
  first: LineOfDefense;
  second: LineOfDefense;
  third: LineOfDefense;
}

interface FrontierAgent {
  agent: string;
  role: string;
  description: string;
  capabilities: string[];
  govRelevance: string;
  status: 'Available' | 'Coming Soon' | 'Preview';
}

interface Layer {
  id: number;
  label: string;
  name: string;
  question: string;
  color: string;
  bgGradient: string;
  // No `score` field. There was one, set to the layer's baseline constant, and it was
  // never read — rendering already came from computeLayerReadiness(). A dormant
  // declared score on the same object as a measured one is how the two get confused.
  kpis: KPI[];
  capabilities: Capability[];
  modules: Module[];
  keyControls: KeyControl[];
  awsServices: string[];
  awsServiceMap: AwsServiceMapping[];
  threeLoD: ThreeLoD;
  frontierAgents?: FrontierAgent[];
  oldLayers: string[];
  /** Build-side GenAI sourcing scopes this layer serves (3–5). */
  genaiScopes: number[];
  /** Agentic agency levels that operate at this layer (L1–L4, canonical AGENT_SCOPE_META). */
  agencyLevels: AgentScopeLevel[];
}

// ─────────────────────────── Why there is a fourth layer ───────────────────────────
//
// Added 2026-11-02. The stack was three layers — Secure Foundation, Path to Production,
// Observe and Scale — and every one of them is a POSTURE model. Its journey verbs are
// Decide -> Build -> Prove, and the Core pillars are See It / Govern It / Show It. Six
// verbs, not one of which is "change something about the running estate".
//
// That gap was not academic. It is why three real, ADMIN-gated acts in this product were
// reachable from NOTHING until 2026-11-02 (enable-tracing, enable-transaction-search,
// audit/check-guardrail — each had zero frontend call sites, measured by exact grep).
// They were not forgotten; there was no layer they belonged to, so each had to be bolted
// onto a read surface. It is also why `ai-ops` — which owns the operator persona and the
// four workspaces — is not a Core module, and why `/govern/reports` badged itself "Core"
// while absent from the registry.
//
// OPERATE is the layer where posture gets CHANGED rather than established or evidenced.
// Its rungs take AWS's own vocabulary for this, from the multi-tenant Bedrock/AgentCore
// observability guidance: TRACK it, CAP it, ALERT on it. Two of those three are acts.
//
// NAMED, NEVER NUMBERED, in anything rendered. `oldLayers` in this file already uses
// `L4 — Governance & Risk` for the superseded four-layer model, and agency levels are
// independently L1–L4 (`AGENT_SCOPE_META`: L4 = Full Agency). Three different things
// would answer to "L4". The layer `label` is therefore the word OPERATE, not "LAYER 4",
// and the same correction should follow for the other three when the concept rename
// lands — see the note on `label` below.

// ─────────────────────────── Readiness scores ───────────────────────────
//
// There are NO baseline constants here. There were three (L1_BASELINE=80,
// L2_BASELINE=85, L3_BASELINE=65) and they were what an unmeasured layer scored,
// which is how a layer with nothing behind it contributed a literal 85 to a
// published 87% headline. Deleting them is the point of this section, not a tidy-up:
// every number below either came from a read or is absent.

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const toPct = (ratio: number) => Math.round(clamp01(ratio) * 100);

/**
 * One graded input to a layer score.
 *
 * `ratio` is only ever read when `measured` is true. An unmeasured dimension keeps
 * whatever ratio the arithmetic produced (usually 0) so the shape stays simple, and is
 * then EXCLUDED by `gradeLayer` — exactly how `dataReadinessEngine.measuredDimensions`
 * and `useDataReadiness.summarizeReadiness` handle the same problem. Do not add a
 * caller that reads `ratio` without checking `measured`.
 */
export interface LayerDimension {
  id: string;
  label: string;
  /** 0..1. Meaningless unless `measured`. */
  ratio: number;
  /** True only when a payload that claims liveness produced a real numerator AND denominator. */
  measured: boolean;
  /** What produced the ratio, or why it could not be produced. Rendered in the tooltip. */
  basis: string;
}

/** Result of grading one layer over its MEASURED dimensions only. */
export interface LayerReadiness {
  /**
   * null when no dimension was measured. Never 0 and never a constant: "nobody looked"
   * and "everything failed" are opposite claims, and a 0% readiness bar asserts the second.
   */
  score: number | null;
  /** True exactly when at least one dimension was measured. Replaces the old baseline flag. */
  live: boolean;
  gradedCount: number;
  totalCount: number;
  dimensions: LayerDimension[];
  /** Human-readable "what fed this" note for the tooltip/caption. */
  basis: string;
}

/**
 * Average a layer over its measured dimensions, excluding the rest.
 *
 * Pure and exported so the exclusion arithmetic is testable — vitest here runs with no
 * jsdom, so the hook/component bodies cannot be rendered and the derivation has to live
 * outside them (the established pattern; see tests/test_data_readiness_scored.test.ts).
 */
export function gradeLayer(dimensions: LayerDimension[]): LayerReadiness {
  const graded = dimensions.filter(d => d.measured);
  const score = graded.length > 0
    ? toPct(graded.reduce((sum, d) => sum + clamp01(d.ratio), 0) / graded.length)
    : null;
  return {
    score,
    live: graded.length > 0,
    gradedCount: graded.length,
    totalCount: dimensions.length,
    dimensions,
    basis: graded.length > 0
      ? graded.map(d => d.basis).join(' · ')
      : `not graded — ${dimensions.length} dimension${dimensions.length === 1 ? '' : 's'} defined, none measured`,
  };
}

/** The pooled Trust Stack figure, over GRADED layers only. */
export interface TrustStackReadiness {
  /** null when no layer was graded. */
  score: number | null;
  gradedLayers: number[];
  ungradedLayers: number[];
  totalLayers: number;
}

/**
 * Pool the layer scores into the headline figure.
 *
 * The defect this replaces: `(readiness[1].score + readiness[2].score + readiness[3].score) / 3`
 * over three values that could not be null, because an unmeasured layer had already been
 * substituted with its baseline constant. An ungraded layer is now absent from both the
 * numerator and the denominator, and the headline itself can be null.
 */
export function poolLayerReadiness(byLayer: Record<number, LayerReadiness>): TrustStackReadiness {
  const ids = Object.keys(byLayer).map(Number).sort((a, b) => a - b);
  const graded = ids.filter(id => byLayer[id].score != null);
  return {
    score: graded.length > 0
      ? Math.round(graded.reduce((sum, id) => sum + byLayer[id].score!, 0) / graded.length)
      : null,
    gradedLayers: graded,
    ungradedLayers: ids.filter(id => byLayer[id].score == null),
    totalLayers: ids.length,
  };
}

/**
 * Everything the layer grader reads, flattened out of the hooks it comes from.
 *
 * A plain value object rather than the aggregator result, so the grading rules can be
 * tested against explicit inputs instead of a mocked hook. Each slice carries its OWN
 * liveness/loaded flag — borrowing a neighbouring payload's flag is the specific defect
 * that put a green dot over a fabricated zero elsewhere in this file.
 */
export interface TrustStackSignals {
  /**
   * DEPLOYED Bedrock guardrails. `live` is useGuardrailMetrics' `bedrockLive`, so this
   * is never the control-plane template rows: Layer 1 used to grade `active/(active+
   * draft+failed)` over DynamoDB templates, which with 0 drafts and 0 failures could
   * only ever read 100%.
   *
   * `ready` and `total` are NULL when the count was not measured - the hook withholds a
   * template-derived count whose store could not be read, rather than publishing zero.
   * The dimension below excludes itself in that case; it does not grade a null as 0.
   */
  bedrockGuardrails: { ready: number | null; total: number | null; live: boolean };
  /**
   * Per-agent guardrail ATTACHMENT across the fleet, in the backend's three buckets
   * (core/guardrail_coverage.py): `measured = total - policy_unmeasured` and
   * `protected = measured - unprotected`. An agent whose attachment could not be read
   * is in neither bucket — folding it into `unprotected` invents a finding, folding it
   * into `protected` is the defect that module exists to prevent.
   */
  guardrailCoverage: { total: number; measured: number; protected: number; live: boolean };
  /**
   * OPERATE / Track — measured log-and-trace delivery coverage across the AgentCore
   * fleet, from `GET /govern/agentcore/observability-setup`.
   *
   * `complete` counts runtimes with BOTH a logs and a traces delivery source AND every
   * source linked to an actual delivery. A source with no delivery emits nowhere, so
   * counting sources alone would grade a configured-looking runtime as wired — measured
   * 2026-11-02: 93 sources, 3 of them linked by nothing.
   *
   * `live` false means the delivery read did not answer, and the rung is then EXCLUDED
   * rather than graded 0 — nobody looked is not the same claim as nothing is wired.
   */
  operateDelivery: { complete: number; total: number; live: boolean };
  /**
   * AVA's own policy store. This measures RECORD STATE, not enforcement — the Cedar
   * layer sits on no request path today — so the basis string says so.
   */
  policies: { active: number; total: number };
  /** Use-case inventory. `loaded` false = the fetch produced nothing, which is not a zero. */
  useCases: { total: number; inProduction: number; riskScored: number; loaded: boolean };
  /** Deployment inventory. */
  deployments: { active: number; total: number; loaded: boolean };
  /**
   * The AUTHORITATIVE framework-control figure (aggregator `complianceAssurance`, from
   * complianceApi.getPosture()). null on the mock path, which has no notion of "assessed".
   * This replaces `controlStats`, an 11-entry array of AVA platform-capability toggles
   * that had been standing in for 826 framework controls.
   */
  compliance: { assessedControls: number; totalControls: number } | null;
  /** Service-approval gate runs. */
  approvals: { completed: number; total: number };
  /** Fleet governance posture (/govern/fleet/summary). `pctCompliant` is null when unmeasured. */
  fleetGovernance: { pctCompliant: number | null; live: boolean };
}

/**
 * Build each layer's dimension list from the signals.
 *
 * Deliberately NOT included, and why:
 * - Runtime-telemetry PRESENCE. Layer 3 used to push a literal `1` for "invocations > 0",
 *   a binary flag scoring a perfect 100 for one of its two graded dimensions and lifting
 *   the layer from 55% to 77% on the strength of telemetry merely existing. The
 *   intervention rate it could have been scored from is ~98%, and a HIGH intervention
 *   rate is a warning, not readiness — scoring it either way asserts a meaning the
 *   number does not carry. It is surfaced as a flagged signal in the UI instead.
 * - Model-registry counts. The aggregator hardcodes `totalModels` fallbacks.
 */
export function buildLayerDimensions(sig: TrustStackSignals): Record<number, LayerDimension[]> {
  const g = sig.bedrockGuardrails;
  const cov = sig.guardrailCoverage;
  const pol = sig.policies;
  const uc = sig.useCases;
  const dep = sig.deployments;
  const comp = sig.compliance;
  const ap = sig.approvals;
  const fleet = sig.fleetGovernance;

  return {
    // ── Layer 1 · Foundation — deployed guardrails, fleet attachment, policy store ──
    1: [
      {
        id: 'guardrail-deployment-health',
        label: 'Deployed guardrail health',
        // Both halves must be MEASURED, not merely present. A null `ready` over a
        // non-null `total` would read as "none of them are ready".
        ratio: g.ready !== null && g.total !== null && g.total > 0 ? g.ready / g.total : 0,
        measured: g.live && g.ready !== null && g.total !== null && g.total > 0,
        basis: g.live && g.ready !== null && g.total !== null && g.total > 0
          ? `${g.ready}/${g.total} deployed Bedrock guardrails READY`
          : 'deployed-guardrail state not read (Bedrock telemetry not live)',
      },
      {
        id: 'agent-guardrail-coverage',
        label: 'Fleet guardrail coverage',
        ratio: cov.measured > 0 ? cov.protected / cov.measured : 0,
        measured: cov.live && cov.measured > 0,
        basis: cov.live && cov.measured > 0
          ? `${cov.protected}/${cov.measured} agents with readable attachment are guardrail-protected`
            + (cov.total > cov.measured ? ` (${cov.total - cov.measured} unreadable, excluded)` : '')
          : 'no agent guardrail attachment could be read',
      },
      {
        id: 'policy-activation',
        label: 'Policy records active',
        ratio: pol.total > 0 ? pol.active / pol.total : 0,
        measured: pol.total > 0,
        basis: pol.total > 0
          ? `${pol.active}/${pol.total} policy records active (record state, not enforcement)`
          : 'policy store empty or unread',
      },
    ],

    // ── Layer 2 · Production — use-case lifecycle, risk scoring, deployments ──
    2: [
      {
        id: 'lifecycle-to-production',
        label: 'Lifecycle progress to production',
        ratio: uc.total > 0 ? uc.inProduction / uc.total : 0,
        measured: uc.loaded && uc.total > 0,
        basis: uc.loaded && uc.total > 0
          ? `${uc.inProduction}/${uc.total} use cases in production`
          : 'use-case inventory not read',
      },
      {
        id: 'risk-scored-coverage',
        label: 'Risk-scored coverage',
        ratio: uc.total > 0 ? uc.riskScored / uc.total : 0,
        measured: uc.loaded && uc.total > 0,
        basis: uc.loaded && uc.total > 0
          ? `${uc.riskScored}/${uc.total} use cases risk-scored`
          : 'use-case inventory not read',
      },
      {
        id: 'deployment-health',
        label: 'Deployment health',
        ratio: dep.total > 0 ? dep.active / dep.total : 0,
        measured: dep.loaded && dep.total > 0,
        basis: dep.loaded && dep.total > 0
          ? `${dep.active}/${dep.total} deployments active`
          : 'no deployments to grade',
      },
    ],

    // ── Layer 3 · Scale — framework controls, fleet governance, approval gates ──
    3: [
      {
        id: 'controls-assessed',
        label: 'Framework controls assessed',
        ratio: comp && comp.totalControls > 0 ? comp.assessedControls / comp.totalControls : 0,
        measured: !!comp && comp.totalControls > 0,
        basis: comp && comp.totalControls > 0
          ? `${comp.assessedControls}/${comp.totalControls} framework controls assessed`
          : 'compliance posture not live (mock framework path)',
      },
      {
        id: 'fleet-governance',
        label: 'Fleet governance compliance',
        ratio: (fleet.pctCompliant ?? 0) / 100,
        measured: fleet.live && fleet.pctCompliant != null,
        basis: fleet.live && fleet.pctCompliant != null
          ? `${fleet.pctCompliant}% of agents with determinable governance are compliant`
          : 'fleet governance posture not read',
      },
      {
        id: 'approval-completion',
        label: 'Service-approval completion',
        ratio: ap.total > 0 ? ap.completed / ap.total : 0,
        measured: ap.total > 0,
        basis: ap.total > 0
          ? `${ap.completed}/${ap.total} service-approval runs completed`
          : 'no service-approval runs to grade',
      },
    ],

    // ── Operate — TRACK it, CAP it, ALERT on it ──────────────────────────────────
    //
    // AWS's own vocabulary for running a multi-tenant Bedrock/AgentCore estate. Two of
    // the three are ACTS, which is the whole reason this layer exists: the other three
    // layers grade posture, and nothing graded whether the estate can be CHANGED.
    //
    // Only TRACK is gradeable today, and the other two say exactly what is missing
    // rather than scoring 0. `gradeLayer` excludes an unmeasured dimension, so this
    // layer currently reports "1 of 3 dimensions graded" — which is the honest headline
    // and the reason the layer does not flatter the estate on arrival.
    4: [
      {
        id: 'operate-track-delivery',
        label: 'Log & trace delivery wired',
        ratio: sig.operateDelivery.total > 0
          ? sig.operateDelivery.complete / sig.operateDelivery.total
          : 0,
        // Graded only when the delivery read answered AND there is a denominator. A
        // fleet of zero runtimes is not 100% wired.
        measured: sig.operateDelivery.live && sig.operateDelivery.total > 0,
        basis: sig.operateDelivery.live && sig.operateDelivery.total > 0
          ? `${sig.operateDelivery.complete}/${sig.operateDelivery.total} AgentCore runtimes have BOTH logs and traces delivery, `
            + 'with every source linked to an actual delivery (a source with no delivery emits nowhere)'
          : 'NOT ASSESSED — logs:DescribeDeliverySources/Deliveries did not answer, so delivery coverage is unknown rather than zero',
      },
      {
        id: 'operate-cap-ceilings',
        label: 'Spend and token caps configured',
        ratio: 0,
        // Deliberately never measured yet, and NOT a zero. AWS offers no native
        // per-tenant hard limit for Bedrock — quotas are per account/region/model and
        // budgets are coarse, not real-time token gating. AVA's ceiling and budget
        // planners are BUILT and deliberately HOLD: they return an empty plan until an
        // operator supplies a figure, because a control firing at an invented threshold
        // teaches people to ignore the channel. Grading this 0 would read as "no caps
        // exist", when the truth is "no cap has been chosen".
        measured: false,
        basis: 'NOT GRADED — no cap is configured, and no threshold is invented. The planners '
          + 'at /govern/agentcore/ceiling-alarms and /govern/cost/controls return an empty plan '
          + 'until an operator supplies a limit. AWS offers no native per-tenant hard cap.',
      },
      {
        id: 'operate-alert-coverage',
        label: 'AI-namespace alarms in place',
        ratio: 0,
        // Needs a describe_alarms read this component does not hold. The planner
        // publishes `existing_ai_alarms`; until that is plumbed through, this says so.
        measured: false,
        basis: 'NOT GRADED — alarm coverage needs a cloudwatch:DescribeAlarms read this view does '
          + 'not hold. /govern/agentcore/ceiling-alarms reports `existing_ai_alarms`; plumb that '
          + 'signal in to grade this rung.',
      },
    ],
  };
}

/** Grade all three layers. Pure; the component only supplies the signals. */
export function computeLayerReadiness(sig: TrustStackSignals): Record<number, LayerReadiness> {
  const dims = buildLayerDimensions(sig);
  // Derived from the dimension map's own keys, NOT a hardcoded { 1, 2, 3 }. It was that
  // literal, and when the Operate layer was added on 2026-11-02 its dimensions were built
  // and then silently dropped here — the layer existed, graded nothing, and never appeared
  // in the pooled score. Keying off the map means a layer is graded because it has
  // dimensions, not because someone remembered to widen a literal.
  return Object.fromEntries(
    Object.keys(dims)
      .map(Number)
      .sort((a, b) => a - b)
      .map(id => [id, gradeLayer(dims[id])]),
  );
}

/**
 * Grade the OPERATING-MODEL readiness (Step 3) from the operating models the
 * aggregator already fetches from Plan. Real signals: assessment completion,
 * maturity level (1–5), and whether a target pattern has been chosen.
 *
 * With no operating model this returns `score: null`, NOT the 40 it used to return.
 * `/api/v1/operating-models` is empty on the reference estate, so that 40% was rendered
 * with no provenance marker of any kind beside two genuinely measured tiles — an
 * invented figure in a KPI slot, which is the shape of defect this file exists to not have.
 */
function computeOperateReadiness(agg: GovernanceAggregatorResult): LayerReadiness & { maturityLevel: number | null; pattern: string | null } {
  const oms = agg.operatingModels;
  if (!oms.length) {
    return {
      score: null,
      live: false,
      gradedCount: 0,
      totalCount: 0,
      dimensions: [],
      basis: 'no operating model has been designed — nothing to grade (start one in Plan → Operating Model)',
      maturityLevel: null,
      pattern: null,
    };
  }
  // Use the most mature/complete operating model as the estate's posture.
  const best = oms.reduce((a, b) => ((b.computed?.composite ?? 0) > (a.computed?.composite ?? 0) ? b : a));
  const c = best.computed;
  const dims: LayerDimension[] = [];
  if (c) {
    dims.push({
      id: 'om-completion', label: 'Assessment answered', ratio: clamp01(c.completion), measured: true,
      basis: `${Math.round(clamp01(c.completion) * 100)}% of the assessment answered`,
    });
    dims.push({
      id: 'om-maturity', label: 'Maturity ladder', ratio: clamp01(c.maturity_level / 5), measured: true,
      basis: `maturity L${c.maturity_level} of 5`,
    });
  }
  dims.push({
    id: 'om-pattern', label: 'Target pattern chosen', ratio: best.pattern ? 1 : 0.5, measured: true,
    basis: best.pattern ? `target pattern: ${best.pattern}` : 'no target operating pattern chosen',
  });
  return {
    ...gradeLayer(dims),
    maturityLevel: c?.maturity_level ?? null,
    pattern: best.pattern || null,
  };
}

// ─────────────────────────── 3-Layer Data (AVA actual implementation status) ───────────────────────────
const LAYERS: Layer[] = [
  {
    id: 3,
    label: 'LAYER 3',
    name: 'Observe and Scale',
    question: 'How can we govern autonomous agents, prove AI safety, and roll up compliance?',
    color: '#3b82f6', // blue-500 — Layer 3 (Scale)
    bgGradient: 'from-blue-50 to-slate-50',
    kpis: [
      { label: 'AI Safety', value: '6', sub: 'safety surfaces', color: '#1e40af' },
      { label: 'RAI Coverage', value: '8-dim', sub: 'AWS RAI rubric', color: '#1e3a8a' },
      { label: 'Command Center', value: 'Live', sub: 'scorecard roll-up', color: '#1e40af' },
      { label: 'Fleet & FinOps', value: 'Live', sub: 'posture + TCO', color: '#1d4ed8' },
    ],
    capabilities: [
      { status: 'done',    text: 'AI Safety module — RAI coverage rubric, frontier capability thresholds, safety cases, red-team evals, incident management' },
      { status: 'done',    text: 'Threat Modeling — MAESTRO 7-layer + OWASP Agentic T1–T17, capability → control → residual' },
      { status: 'done',    text: 'Command Center — governance scorecard roll-up across risk, audit, data, FinOps, model (shared metric contract)' },
      { status: 'done',    text: 'Agentic Fleet — health, autonomy posture, kill-switch, cost & Collaboration-TCO (human↔agent spectrum)' },
      { status: 'done',    text: 'Frontier Agents — AWS DevOps and Security agents (Available); Kiro agentic IDE (Coming Soon)' },
      { status: 'partial', text: 'Live runtime telemetry — guardrail/CloudWatch signals feed the scorecard where wired; rest illustrative in this edition' },
      { status: 'partial', text: 'Model explainability — SHAP/LIME + bias/fairness surfaced in Model Management; adverse-action notices roadmap' },
    ],
    modules: [
      // Compliance Center was MISSING from every layer, which is why the Evidence tile
      // below had to invent its own denominator: this layer's question ends "…and roll
      // up compliance?" and the module that does the rolling up was unreachable from
      // here. It is listed first now, and the Evidence tile reads from it.
      { label: 'Compliance Center', icon: 'clipboard-document-check', desc: '826 controls, framework roll-up', route: '/govern/compliance' },
      { label: 'AI Safety',       icon: 'shield-check',    desc: '6 surfaces, RAI 8-dim',    route: '/govern/safety' },
      { label: 'Command Center',  icon: 'chart-bar',       desc: 'scorecard roll-up',        route: '/govern/command-center' },
      { label: 'Agentic Fleet',   icon: 'cpu-chip',        desc: 'posture + kill-switch',    route: '/govern/fleet' },
      { label: 'FinOps',          icon: 'currency-dollar', desc: 'cost + Collaboration TCO', route: '/govern/finops' },
      { label: 'Audit & Incidents', icon: 'clipboard-list', desc: 'trail + EU Art.73 clocks', route: '/govern/audit' },
    ],
    keyControls: [
      { id: 'OBS-001', name: 'AI Safety Module (RAI rubric + evals)', status: 'Active' },
      { id: 'OBS-002', name: 'MAESTRO Threat Modeling', status: 'Active' },
      { id: 'OBS-003', name: 'Governance Scorecard Roll-up', status: 'Active' },
      { id: 'OBS-004', name: 'Live Runtime Telemetry Integration', status: 'Pending' },
    ],
    awsServices: ['Bedrock AgentCore', 'CloudWatch', 'CloudTrail', 'Cost Explorer'],
    awsServiceMap: [
      { service: 'Amazon Bedrock AgentCore', challenge: 'How do we govern autonomous agents at scale?', solves: 'Agent runtime, memory, identity, and tool exposure via Gateway with full observability', features: ['Runtime', 'Memory', 'Identity', 'Gateway (MCP tools)', 'Observability'] },
      { service: 'Amazon CloudWatch', challenge: 'How do we know when AI systems degrade?', solves: 'Real-time metrics, alarms, dashboards for latency, errors, drift, and quality scores', features: ['Custom AI Metrics', 'Composite Alarms', 'Real-time Dashboards', 'Anomaly Detection', 'Logs Insights'] },
      { service: 'AWS CloudTrail', challenge: 'How do we prove every AI action was logged?', solves: 'Immutable audit trail for every Bedrock invocation — 7-year retention for regulators', features: ['Management Events', 'Data Events', 'CloudTrail Lake', 'Organization Trail', 'Log File Integrity Validation'] },
      { service: 'AWS Cost Explorer', challenge: 'How do we govern AI spend across business units?', solves: 'Per-model cost tracking, BU budgets, showback/chargeback, optimization recommendations', features: ['Cost Allocation Tags', 'Budget Alerts', 'Savings Plans', 'Forecasting', 'Anomaly Detection'] },
    ],
    threeLoD: {
      first: {
        role: '1st Line — Business & Development',
        subtitle: 'Model owners, AI/ML engineers, agent developers',
        activities: [
          { title: 'Day-to-day performance monitoring', how: 'Set CloudWatch alarms for drift >7%, latency p99 >5s, error rate >1%' },
          { title: 'Agent development & tool integration', how: 'Deploy via AgentCore, configure MCP tools, set up quality evaluators (accuracy, safety, latency)' },
          { title: 'Incident detection & first response', how: 'Use SSM runbook for auto-disable, SNS alerting within SLA' },
          { title: 'Cost tracking & optimization', how: 'Tag invocations with cost-center/BU, set AWS Budgets alerts per BU' },
        ],
      },
      second: {
        role: '2nd Line — Risk & Compliance',
        subtitle: 'CRO, CCO, MRM team, fair lending officer',
        activities: [
          { title: 'Fair lending & bias monitoring', how: 'Run paired tests (same app, different demographics), verify DI ratio >0.80' },
          { title: 'Agent policy governance', how: 'Review Cedar policies for completeness, test with Policy Simulator' },
          { title: 'Consumer protection oversight', how: 'Monitor complaint trends, verify 15/60-day SLA compliance' },
          { title: 'Regulatory exam preparation', how: 'Maintain evidence bundles, verify documentation is current' },
        ],
      },
      third: {
        role: '3rd Line — Internal Audit',
        subtitle: 'Internal audit, external auditors, regulators',
        activities: [
          { title: 'Audit trail integrity', how: 'Query CloudTrail in Athena, verify SHA-256 evidence hashes' },
          { title: 'Red team review', how: 'Review adversarial test results, verify HIGH/CRITICAL findings remediated' },
          { title: 'Trust Score validation', how: 'Re-run eval independently, compare against reported scores' },
          { title: 'Incident post-mortem', how: 'Review playbooks, verify tabletop results, check notification SLAs' },
        ],
      },
    },
    frontierAgents: [
      {
        agent: 'AWS DevOps Agent',
        role: 'Autonomous incident resolution',
        description: 'Always-available operations teammate that resolves and proactively prevents incidents across AWS, multicloud, and on-prem.',
        capabilities: ['Automatic incident triage', 'Root cause analysis', 'Correlated alarm grouping', 'Mitigation with rollback', 'Cross-agent handoff'],
        govRelevance: 'Reduces MTTR for AI system incidents. Provides audit trail of every investigation. Ensures AI infrastructure reliability meets SLAs.',
        status: 'Available',
      },
      {
        agent: 'AWS Security Agent',
        role: 'Continuous security validation',
        description: 'Proactively secures applications with context-aware penetration testing and automated security reviews.',
        capabilities: ['On-demand pen testing', 'Automated security reviews', 'Vulnerability discovery', 'OWASP LLM Top 10 validation', 'Accelerated security testing'],
        govRelevance: 'Validates AI application security continuously. Ensures guardrail bypass attempts are caught. Tests agent authorization boundaries.',
        status: 'Available',
      },
      {
        agent: 'Kiro',
        role: 'Governed AI-assisted development',
        description: 'Spec-driven development with governance hooks — requirements → design → implementation with compliance checks at every step.',
        capabilities: ['Spec-driven development', 'Pre-commit governance hooks', 'Steering files for standards', 'Multi-file refactoring', 'IaC generation'],
        govRelevance: 'Enforces coding standards during development. Hooks ensure every code change passes compliance checks before commit.',
        status: 'Coming Soon',
      },
    ],
    oldLayers: ['L5 — Explainability', 'L6 — AI Operations', 'L7 — Agentic Operations'],
    genaiScopes: [4, 5],
    agencyLevels: [3, 4],
  },
  {
    id: 2,
    label: 'LAYER 2',
    name: 'Build a Path to Production',
    question: 'How can we govern every AI system through a structured lifecycle?',
    color: '#1d4ed8', // blue-700 — Layer 2 (Production)
    bgGradient: 'from-blue-100/60 to-slate-50',
    kpis: [
      { label: 'Use Cases',       value: 34,      sub: 'deployable',   color: '#1e40af' },
      { label: 'Frameworks',      value: 4,       sub: 'agent SDKs',   color: '#1e3a8a' },
      { label: 'Deploy Patterns', value: 3,       sub: 'IaC ready',    color: '#1d4ed8' },
      { label: 'Custom Agents',   value: 'Soon',  sub: 'coming soon',  color: '#b45309' },
    ],
    capabilities: [
      { status: 'done',    text: 'FSI Foundry: 35 use cases across Banking, Payments, Risk & Compliance, Capital Markets, Insurance, Operations, Modernization' },
      { status: 'done',    text: 'Dual-framework: LangGraph/LangChain + Strands (CrewAI, LlamaIndex available)' },
      { status: 'done',    text: 'Deployment: EC2 + ALB, Step Functions + Lambda, Bedrock AgentCore' },
      { status: 'done',    text: 'IaC generation: CDK, CloudFormation, Terraform templates' },
      { status: 'done',    text: 'Model Management: registry, evaluations, monitoring, and a deploy gate with attestation' },
      { status: 'done',    text: 'Risk tiering & compliance mapping: use cases risk-scored and mapped to frameworks (SR 26-2, NIST, EU AI Act)' },
      { status: 'partial', text: 'Custom Agent Builder — UI ready, deployment orchestration coming soon' },
    ],
    modules: [
      { label: 'FSI Foundry',       icon: 'building-office',    desc: '35 use cases, deploy now', route: '/applications/fsi-foundry' },
      { label: 'Model Management',  icon: 'clipboard-list',     desc: 'registry + eval + gate',   route: '/govern/models' },
      { label: 'Risk & Compliance', icon: 'scale',              desc: 'tiering + framework map',  route: '/govern/risk' },
      { label: 'Custom Agents',     icon: 'wrench-screwdriver', desc: 'UI ready, deploy coming',  route: '/aaas/custom' },
    ],
    keyControls: [
      { id: 'PRD-001', name: 'FSI Foundry Catalog', status: 'Active' },
      { id: 'PRD-002', name: 'Model Registry + Evaluation Gate', status: 'Active' },
      { id: 'PRD-003', name: 'Risk Tiering & Framework Mapping', status: 'Active' },
      { id: 'PRD-004', name: 'Custom Agent Deployment', status: 'Pending' },
    ],
    awsServices: ['Bedrock AgentCore', 'Step Functions', 'Lambda', 'EC2', 'ALB', 'CDK'],
    awsServiceMap: [
      // "OSFI E-23 compliant" asserted a compliance verdict that no code here measures, for
      // a guideline that is not in force until 2027-05-01. Replaced with what the services
      // actually do against it: supply the Appendix 1 tracking fields. See osfiE23Provenance.ts.
      { service: 'SageMaker Model Registry + AgentCore Gateway', challenge: 'How do we inventory all AI assets?', solves: 'Complete AI inventory: models in SageMaker Model Registry, agents/tools/MCP servers via AgentCore Gateway — supplies the OSFI E-23 Appendix 1 model information tracking fields', features: ['Model Registry (SageMaker)', 'Agent inventory', 'Tools/MCP via Gateway', 'Version Tracking', 'Metadata & Tags'] },
      { service: 'Amazon Bedrock Evaluation', challenge: 'How do we validate models we didn\'t build?', solves: 'LLM-as-Judge scoring with FSI-specific metrics — independent validation', features: ['Automatic Evaluation', 'Human Evaluation', 'Custom Metrics', 'Model Comparison', 'CI/CD Integration'] },
      { service: 'Amazon Bedrock Guardrails', challenge: 'How do we enforce content policies at inference?', solves: 'Topic denial, content filters, PII redaction, prompt attack detection per use case', features: ['Content Filters', 'Denied Topics', 'PII Redaction', 'Prompt Attack Detection', 'Grounding Check'] },
      { service: 'AWS Step Functions', challenge: 'How do we enforce stage gates in governance?', solves: 'Orchestrated workflow — requirements must be met before advancement, no shortcuts', features: ['Visual Workflow', 'Choice States', 'Wait States', 'Error Handling', 'Full Audit Trail'] },
    ],
    threeLoD: {
      first: {
        role: '1st Line — Business & Development',
        subtitle: 'Model owners, AI/ML engineers, data scientists',
        activities: [
          { title: 'Use case lifecycle management', how: 'Submit via Registry, advance through staged pipeline (Concept → Pilot → Production) with evidence at each gate' },
          { title: 'Model selection & deployment', how: 'Run ListFoundationModels, pin version IDs, create evaluator jobs via Bedrock API' },
          { title: 'Guardrails configuration', how: 'Create guardrail with content filters, PII entities, denied topics per use case' },
          { title: 'Evaluation execution', how: 'Build FSI test cases, run Bedrock Evaluation with LLM-as-Judge metrics' },
        ],
      },
      second: {
        role: '2nd Line — Risk & Compliance',
        subtitle: 'CRO, CCO, MRM team, DPO',
        activities: [
          { title: 'Independent model validation', how: 'Run same eval suite against 2-3 challenger models, compare weighted scores' },
          { title: 'Framework compliance assessment', how: 'Map controls to frameworks in Compliance Center (SR 26-2, NIST AI RMF, EU AI Act, ISO 42001…), run gap analysis quarterly' },
          { title: 'Service approval gate reviews', how: 'Review at each gate: Risk, Security, Compliance, Architecture, Executive' },
          { title: 'Third-party risk management', how: 'Review DDQs for model providers, assess concentration risk, verify no-training terms' },
        ],
      },
      third: {
        role: '3rd Line — Internal Audit',
        subtitle: 'Internal audit, external auditors, board',
        activities: [
          { title: 'Evidence package verification', how: 'Check artifacts across all layers for completeness, currency, integrity' },
          { title: 'Control objective assessment', how: 'Independently assess CRI FS objectives, validate maturity scores' },
          { title: 'MRM framework review', how: 'Verify 3 lines operate independently, check for conflicts of interest' },
          { title: 'Concentration risk audit', how: 'Verify methodology, confirm fallback models tested within 90 days' },
        ],
      },
    },
    oldLayers: ['L3 — Model Assurance', 'L4 — Governance & Risk'],
    genaiScopes: [3, 4],
    agencyLevels: [2, 3],
  },
  {
    id: 1,
    label: 'LAYER 1',
    name: 'Establish a Secure Foundation',
    question: 'How do we establish a secure, responsible, and scalable foundation for AI?',
    color: '#1e3a8a', // blue-900 — Layer 1 (Foundation)
    bgGradient: 'from-slate-100/70 to-slate-50',
    kpis: [
      { label: 'Guardrail Builder', value: 'Live',  sub: '5 protection layers', color: '#1d4ed8' },
      { label: 'PII Detection',     value: 'Live',  sub: '21 entity types', color: '#1e3a8a' },
      { label: 'Agent Identity',    value: 'Live',  sub: 'registry + Cedar', color: '#1e40af' },
      { label: 'MCP Governance',    value: 'Live',  sub: 'tool/server registry', color: '#1d4ed8' },
    ],
    capabilities: [
      { status: 'done',    text: 'Guardrail Builder: content filters, PII detection, denied topics, word filters, grounding' },
      { status: 'done',    text: 'Guardrail Templates + live preview: create, test, deploy to Bedrock Guardrails' },
      { status: 'done',    text: 'Agent identity & registry: every agent/tool/MCP server inventoried with owner, scope, and Cedar policy binding' },
      { status: 'done',    text: 'MCP governance: server/tool registry with auth method, approval state, and permission boundaries' },
      { status: 'partial', text: 'Tools Factory: MCP Gateway, Code Exec, Browser, APIs (Coming Soon)' },
      { status: 'partial', text: 'Knowledge Bases: register and govern data sources for retrieval (Bedrock Knowledge Bases)' },
    ],
    modules: [
      { label: 'Guardrails',     icon: 'shield-check',       desc: 'Builder + templates + preview', route: '/secure/guardrails' },
      { label: 'Agent Registry', icon: 'clipboard-list',     desc: 'agents, tools, MCP + Cedar',    route: '/govern/agents' },
      { label: 'Policy',         icon: 'scale',              desc: 'Cedar deny-by-default',         route: '/secure/policy' },
      // `/govern/data` appeared in NO layer, despite this layer's 2nd-line activity
      // already being "Data protection compliance" and its 1st line "Data
      // classification & privacy". The hub carries 12 sub-route modules.
      { label: 'Data Governance', icon: 'circle-stack',      desc: 'classification, lineage, readiness', route: '/govern/data' },
      { label: 'Tools',          icon: 'wrench-screwdriver', desc: '6 tools coming soon',           route: '/capabilities/tools' },
    ],
    keyControls: [
      { id: 'FND-001', name: 'Guardrail Builder', status: 'Active' },
      { id: 'FND-002', name: 'PII Detection (21 entity types)', status: 'Active' },
      { id: 'FND-003', name: 'Agent Identity & MCP Registry', status: 'Active' },
      { id: 'FND-004', name: 'Cedar Policy Enforcement', status: 'Active' },
    ],
    awsServices: ['Bedrock Guardrails', 'IAM', 'Cognito', 'KMS', 'S3', 'Textract'],
    awsServiceMap: [
      { service: 'Amazon Bedrock Guardrails', challenge: 'How do we prevent harmful outputs?', solves: 'Content filters, topic denial, and PII redaction before model input — 21 PII entity types plus custom regex', features: ['Content Filters (6 categories)', 'Denied Topics', 'PII Filters (21 types)', 'Word Filters', 'Contextual Grounding'] },
      { service: 'AWS IAM', challenge: 'How do we enforce least-privilege access?', solves: 'Service-specific roles with resource policies — no wildcard, per-model access control', features: ['Service Roles', 'Resource Policies', 'Permission Boundaries', 'IAM Access Analyzer', 'SCPs'] },
      { service: 'AWS KMS', challenge: 'How do we encrypt AI data at rest and in transit?', solves: 'AES-256 at rest, TLS 1.3 in transit — customer-managed keys for all Bedrock data', features: ['Customer Managed Keys', 'Auto Key Rotation', 'Encryption Context', 'Multi-Region Keys', 'CloudTrail Logging'] },
      { service: 'AWS Security Hub', challenge: 'How do we assess security posture?', solves: 'Aggregated findings from 50+ services, compliance scoring, prioritized remediation', features: ['Security Best Practices', 'CIS Benchmarks', 'Automated Findings', 'Custom Actions', 'Compliance Score'] },
    ],
    threeLoD: {
      first: {
        role: '1st Line — Business & Development',
        subtitle: 'Platform engineers, data engineers, AI/ML engineers',
        activities: [
          { title: 'Guardrails configuration', how: 'Create Bedrock Guardrails with content filters, PII detection, denied topics per use case' },
          { title: 'Data classification & privacy', how: 'Configure Macie for S3 scanning, classify data types across sensitivity levels' },
          { title: 'IAM & network security', how: 'Create service roles with resource policies, configure VPC PrivateLink, enable KMS CMKs' },
          { title: 'Model inventory management', how: 'Register all models in Registry with owner, risk tier, version, provenance' },
        ],
      },
      second: {
        role: '2nd Line — Risk & Compliance',
        subtitle: 'CISO, DPO, compliance officers',
        activities: [
          { title: 'Data protection compliance', how: 'Validate HIPAA Safe Harbor (18 identifiers), assess PCI DSS Req 3.3, conduct DPIA' },
          { title: 'Guardrail coverage validation', how: 'Map guardrail policies to regulatory requirements, verify no gaps' },
          { title: 'Security posture review', how: 'Review Security Hub findings, map controls to frameworks, validate Config rules' },
          { title: 'Vendor concentration assessment', how: 'Review DDQs for providers, assess concentration risk (78% threshold), verify exit strategies' },
        ],
      },
      third: {
        role: '3rd Line — Internal Audit',
        subtitle: 'Internal audit, external auditors, regulators',
        activities: [
          { title: 'Penetration testing', how: 'Run adversarial prompt injection tests, verify guardrails cannot be circumvented' },
          { title: 'Encryption audit', how: 'Verify AES-256 at rest, TLS 1.3 in transit, audit KMS key rotation' },
          { title: 'IAM least-privilege verification', how: 'Run IAM Access Analyzer, verify no wildcard permissions, audit cross-account access' },
          { title: 'DR & incident response', how: 'Test failover procedures, verify RTO/RPO targets, audit playbook execution' },
        ],
      },
    },
    oldLayers: ['L1 — Infrastructure Security', 'L2 — Data Protection'],
    genaiScopes: [3],
    agencyLevels: [1, 2],
  },
];


// ─────────────────────────── Industry Implementation Patterns ───────────────────────────
interface ImplementationPattern {
  id: string;
  name: string;
  subtitle: string;
  description: string;
  bestFor: string;
  organizations: string[];
  layers: {
    foundation: 'centralized' | 'federated' | 'hybrid';
    production: 'centralized' | 'federated' | 'hybrid';
    scale: 'centralized' | 'federated' | 'hybrid';
  };
  awsServices: string[];
  pros: string[];
  cons: string[];
}

const IMPLEMENTATION_PATTERNS: ImplementationPattern[] = [
  {
    id: 'coe',
    name: 'Centralized CoE Pattern',
    subtitle: 'Single team, full control',
    description: 'A single AI governance team owns all 3 layers. Mandatory approval gates at each layer transition. All AI decisions flow through the Center of Excellence.',
    bestFor: 'Highly regulated, risk-averse organizations',
    organizations: ['Large Banks', 'Insurance Companies', 'Global Systemically Important Banks (G-SIBs)'],
    layers: { foundation: 'centralized', production: 'centralized', scale: 'centralized' },
    awsServices: ['Central Bedrock Account', 'Cross-account Guardrails', 'Shared Model Registry', 'Centralized CloudTrail'],
    pros: [
      'Maximum control and consistency',
      'Single source of truth for AI governance',
      'Simplified regulatory reporting',
      'Clear accountability chain',
    ],
    cons: [
      'Can become a bottleneck',
      'Slower time-to-market',
      'May not scale with rapid AI adoption',
      'Requires large central team',
    ],
  },
  {
    id: 'hub-spoke',
    name: 'Hub-and-Spoke Pattern',
    subtitle: 'Central standards, distributed execution',
    description: 'Central team sets standards and owns Foundation layer. Business units implement Application layer within guardrails. Shared risk appetite with local autonomy.',
    bestFor: 'Multi-BU organizations with shared risk appetite',
    organizations: ['Regional Banks', 'Asset Managers', 'Insurance Groups', 'Financial Holding Companies'],
    layers: { foundation: 'centralized', production: 'hybrid', scale: 'federated' },
    awsServices: ['Shared Guardrails', 'BU-specific Agents', 'Federated Model Registry', 'Cross-account Observability'],
    pros: [
      'Balances control with agility',
      'BUs can innovate within guardrails',
      'Scales with organizational growth',
      'Shared infrastructure costs',
    ],
    cons: [
      'Requires clear governance boundaries',
      'Coordination overhead between hub and spokes',
      'Risk of inconsistent implementation',
      'Complex IAM and cross-account setup',
    ],
  },
  {
    id: 'federated',
    name: 'Federated Pattern',
    subtitle: 'Teams own full stack with guardrails as code',
    description: 'Engineering teams own the full stack. Policy-as-code enforcement with Cedar policies. Self-service deployment with automated compliance gates.',
    bestFor: 'Fast-moving, engineering-led organizations',
    organizations: ['Fintechs', 'Startups', 'Digital-native Banks', 'Crypto/DeFi Companies'],
    layers: { foundation: 'federated', production: 'federated', scale: 'federated' },
    awsServices: ['GitOps Pipelines', 'Cedar Policies', 'Automated Gates', 'Decentralized Observability'],
    pros: [
      'Maximum development velocity',
      'Teams accountable end-to-end',
      'Policy changes via PR workflow',
      'Scales with team count',
    ],
    cons: [
      'Requires mature engineering culture',
      'Higher risk of inconsistency',
      'Harder to get org-wide view',
      'May not satisfy conservative regulators',
    ],
  },
  {
    id: 'regulated-ai',
    name: 'Regulated AI Pattern',
    subtitle: 'Human-in-the-loop mandatory',
    description: 'Human review required at Application layer for all high-stakes decisions. Full audit trail with explainability for every AI output. RETURN_CONTROL pattern for agent actions.',
    bestFor: 'High-stakes decisions, regulatory scrutiny',
    organizations: ['Healthcare', 'Government Agencies', 'Credit Decisioning', 'Insurance Underwriting'],
    layers: { foundation: 'centralized', production: 'centralized', scale: 'hybrid' },
    awsServices: ['A2I Workflows', 'Bedrock RETURN_CONTROL', 'Explainability APIs', 'Immutable Audit Trail'],
    pros: [
      'Maximum regulatory compliance',
      'Human oversight at critical points',
      'Explainability built-in',
      'Defensible decisions',
    ],
    cons: [
      'Slowest time-to-decision',
      'Higher operational cost (human reviewers)',
      'May not scale for high-volume use cases',
      'Requires trained human reviewers',
    ],
  },
];

// ─────────────────────────── Scoping Matrices ───────────────────────────
// Trust Stack was originally an LLM/Bedrock-first story (implicitly GenAI
// Scope 3 — pre-trained models via API). AVA is now in the agentic space, so
// the trust model has to classify along BOTH authoritative AWS matrices:
//   1. GenAI Security Scoping Matrix — sourcing scope 1–5 (buy → build)
//   2. Agentic AI Security Scoping Matrix — agency L1–L4 (canonical AGENT_SCOPE_META)
// Each scope routes to the Govern surface that carries its governance load, so
// this is a classifier that ROUTES, not just a diagram.

type ScopeSide = 'buy' | 'build';

interface GenAiScope {
  id: number;
  name: string;
  side: ScopeSide;
  blurb: string;
  /** Where the governance load sits at this scope. */
  focus: string;
  color: string;
  /** Cross-link to the Govern surface that serves this scope. */
  to: { label: string; href: string };
}

// AWS Generative AI Security Scoping Matrix — 5 scopes, least → most ownership.
const GENAI_SCOPES: GenAiScope[] = [
  {
    id: 1, name: 'Consumer app', side: 'buy',
    blurb: 'Employees use a public third-party AI service under the provider’s terms.',
    focus: 'Provider assessment · acceptable-use · shadow-AI detection',
    color: '#0891b2',
    to: { label: 'Shadow AI', href: '/govern/shadow-ai' },
  },
  {
    id: 2, name: 'Enterprise app', side: 'buy',
    blurb: 'A third-party enterprise app with embedded GenAI, under a vendor relationship.',
    focus: 'Vendor DDQ · TOS & licensing · data sovereignty',
    color: '#2563eb',
    to: { label: 'Third-Party Risk', href: '/govern/risk?tab=third-party' },
  },
  {
    id: 3, name: 'Pre-trained models', side: 'build',
    blurb: 'You build an app on an existing foundation model via API (e.g. Claude on Bedrock).',
    focus: 'Guardrails · prompt-injection threat modeling · evals',
    color: '#7c3aed',
    to: { label: 'AI Safety', href: '/govern/safety' },
  },
  {
    id: 4, name: 'Fine-tuned models', side: 'build',
    blurb: 'You refine a foundation model with your own data into a specialized model.',
    focus: 'Data classification · model attestation · lineage',
    color: '#c026d3',
    to: { label: 'Model Management', href: '/govern/models' },
  },
  {
    id: 5, name: 'Self-trained models', side: 'build',
    blurb: 'You train a model from scratch on data you own — you own every aspect.',
    focus: 'Full lifecycle · own legal terms · frontier thresholds',
    color: '#db2777',
    to: { label: 'Frontier Thresholds', href: '/govern/safety/capabilities' },
  },
];

const GENAI_SCOPE_BY_ID: Record<number, GenAiScope> = Object.fromEntries(GENAI_SCOPES.map(s => [s.id, s]));

// Agentic agency scope → the Govern surface that governs at that agency level.
const AGENCY_LINK: Record<number, { label: string; href: string }> = {
  1: { label: 'Agent Registry', href: '/govern/agents' },
  2: { label: 'Human Oversight', href: '/govern/agents?tab=human-oversight' },
  3: { label: 'AI Safety', href: '/govern/safety' },
  4: { label: 'Threat Modeling', href: '/govern/safety/threat-modeling' },
};

// ─────────────────────────── Score Colors ───────────────────────────
// Null-safe: an ungraded score is SLATE, never rose. Colouring "not measured" red is the
// same category error as scoring it 0 — it reads as a measured failure.
function scoreColor(score: number | null): string {
  if (score == null) return 'text-slate-300';
  if (score >= 80) return 'text-emerald-600';
  if (score >= 60) return 'text-amber-600';
  return 'text-rose-600';
}

function scoreBg(score: number | null): string {
  if (score == null) return 'bg-slate-100';
  if (score >= 80) return 'bg-emerald-100';
  if (score >= 60) return 'bg-amber-100';
  return 'bg-rose-100';
}

/** An em dash for an ungraded score. A score of 0 is a measurement and renders as "0%". */
function scoreText(score: number | null): string {
  return score == null ? '—' : `${score}%`;
}

/**
 * Per-tile provenance marker.
 *
 * Four of this view's KPI tiles had no badge, no dot and no gate of any kind, two of them
 * rendering a bare `0`, and one rendered a hardcoded 40%. Every tile now carries one of
 * these, so "measured", "declared in source" and "not read" are visually distinct at a
 * glance rather than all rendering as a confident black number.
 */
function ProvenanceDot({ kind }: { kind: 'live' | 'declared' | 'absent' }) {
  if (kind === 'live') {
    return <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Measured — read from a payload that reports live" />;
  }
  if (kind === 'declared') {
    return (
      <span
        className="w-1.5 h-1.5 rounded-full border border-amber-400"
        title="Declared in the application source — a platform fact, not a measurement of this estate"
      />
    );
  }
  return (
    <span
      className="w-1.5 h-1.5 rounded-full border border-slate-300"
      title="Not read — this source did not answer, so no value is claimed"
    />
  );
}

// Key-control status badge — reflect the real status, not always green.
const controlStatusBadge: Record<KeyControl['status'], string> = {
  Active: 'bg-emerald-100 text-emerald-700',
  Pending: 'bg-amber-100 text-amber-700',
  Review: 'bg-blue-100 text-blue-700',
};

// ─────────────────────────── Component ───────────────────────────
export default function TrustStack3Layer() {
  const [focusLayer, setFocusLayer] = useState<number | null>(null);
  const [showPatterns, setShowPatterns] = useState(false);
  const [expandedPattern, setExpandedPattern] = useState<string | null>(null);

  const agg = useGovernanceAggregator();

  // Live AWS data for KPIs
  const { kpis: liveKpis, liveFlags, liveSources } = useLiveKPIs(60_000);
  const {
    activeCount: guardrailsActive,
    totalCount: guardrailsTotal,
    // Whether the counts above describe DEPLOYED Bedrock guardrails or control-plane
    // TEMPLATE rows. useGuardrailMetrics documents in writing that callers MUST badge off
    // this and relabel the counts "templates" on the false path; this file destructured
    // the counts and not the flag, then badged them off useLiveKPIs' unrelated guardrail
    // payload. Two different facts rendering identically is the defect.
    bedrockLive,
    windowDays: guardrailWindowDays,
  } = useGuardrailMetrics();

  // ── Reads this view needs that no shared hook exposes ──
  //
  // Each is tracked as its own slice with its own outcome, because an `allSettled` that
  // collapses rejections into `[]`/0 makes a failed fetch indistinguishable from a
  // measured zero. `null` here means NOT READ throughout.
  const [fleet, setFleet] = useState<FleetSummary | null>(null);
  const [fleetLive, setFleetLive] = useState(false);
  const [resourceTags, setResourceTags] = useState<AwsGovernanceResourceTagsResponse | null>(null);
  const [posture, setPosture] = useState<PostureScoreResponse | null>(null);
  /**
   * Account-wide guardrail telemetry, read directly rather than through
   * useGuardrailMetrics' `metrics`. That field sums only the templates whose
   * `guardrail_id` joins to a live Bedrock guardrail, so it is a floor on the account
   * total and goes silently to 0 whenever the join misses. The intervention rate below
   * is reported to a tenth of a percent, so it reads the authoritative totals.
   */
  const [guardrailTelemetry, setGuardrailTelemetry] = useState<AwsGuardrailTelemetryResponse | null>(null);
  /** Events in the trailing 30 days, or null when the audit store could not be read. */
  const [auditEvents30d, setAuditEvents30d] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const [fleetRes, tagsRes, postureRes, telemetryRes, auditRes] = await Promise.allSettled([
        governFleetApi.summary(),
        governResourceTagsApi.coverage(),
        governPostureScoreApi.score(),
        governGuardrailsApi.telemetry(30),
        governAuditApi.list(undefined, 500),
      ]);
      if (cancelled) return;
      if (fleetRes.status === 'fulfilled') {
        setFleet(fleetRes.value.summary);
        setFleetLive(!!fleetRes.value.live);
      }
      if (tagsRes.status === 'fulfilled') setResourceTags(tagsRes.value);
      if (postureRes.status === 'fulfilled') setPosture(postureRes.value);
      if (telemetryRes.status === 'fulfilled') setGuardrailTelemetry(telemetryRes.value);
      if (auditRes.status === 'fulfilled') {
        // A fulfilled read of an empty store IS a measurement: there are no audit events.
        // A rejection leaves this null and the row renders an em dash.
        const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
        setAuditEvents30d(
          auditRes.value.filter(e => {
            const t = Date.parse(e.ts);
            return Number.isFinite(t) && t >= cutoff;
          }).length,
        );
      }
    };
    void load();
    return () => { cancelled = true; };
  }, []);

  /**
   * Whether the compliance posture read ACTUALLY ANSWERED.
   *
   * WHAT WAS WRONG, AND HOW IT WAS MEASURED. Every site in this file gated on
   * `agg.complianceAssurance` being non-null, and that is NOT a liveness test. The
   * aggregator builds it from `compliancePosture.frameworks.length > 0`
   * (`useGovernanceAggregator.ts:1829-1830`), and the frameworks list comes from the static
   * `FRAMEWORK_META` catalog in `backend/src/api/routes/govern_compliance.py:319-324` — it
   * is populated whether or not the attestation store answered. The route's own triple
   * (`_attestation_read_triple`, :296-303) returns
   * `live: False, source: "in-memory-fallback"` when DynamoDB is unreachable, and the
   * handler's docstring says so in writing: *"live=False means the attestation store could
   * not be read, so every count below is NOT ASSESSED rather than a measured zero."*
   *
   * So on a store failure this file rendered **0%** controls assessed, a `width: 0%`
   * emerald progress bar, and — at the Evidence tile — a green `LiveDataBadge` gated on
   * `live={!!agg.complianceAssurance}`, i.e. unconditionally true. A zero coverage figure
   * under a Live pill is the whole defect class: the badge was honest about the question it
   * was asked, and nobody asked it the right one.
   *
   * `sourceLiveness.sources.compliancePosture.measured` is the honest gate and the
   * aggregator already computes it for exactly this purpose: "the call answered AND the
   * payload did not deny liveness" (`governanceSourceLiveness.ts`). The derived
   * `ComplianceAssurance` object drops the triple, which is why the gate has to be read off
   * the liveness record rather than off the object carrying the numbers.
   *
   * DEFINED HERE, ABOVE THE `signals` MEMO, ON PURPOSE. The Layer Readiness score consumes
   * the same two counts through `signals.compliance`, so it had the same defect one step
   * removed — a degraded store handed it `0 of 826` and it graded a measured 0%. One
   * predicate above all three consumers is what stops them disagreeing.
   */
  const compliancePostureMeasured =
    !!agg.complianceAssurance && agg.sourceLiveness.sources.compliancePosture.measured;
  /** The payload's own reason, for the arms that withhold a figure. */
  const compliancePostureNote =
    agg.sourceLiveness.sources.compliancePosture.payloadNote
    ?? 'The compliance attestation store did not report a live read, so no assessment '
      + 'coverage is claimed. Every control is NOT ASSESSED rather than measured at zero.';

  // ── Layer grading ──
  //
  // The signals are assembled here and graded by the pure functions above. Note what each
  // `measured`/`loaded` flag is gated on: the payload that produced the NUMBER, never a
  // neighbouring one.
  const signals = useMemo<TrustStackSignals>(() => {
    // Backend three-bucket arithmetic, mirrored (core/guardrail_coverage.py).
    const fleetTotal = fleet?.total ?? 0;
    const policyUnmeasured = fleet?.policy_unmeasured ?? 0;
    const unprotected = fleet?.unprotected ?? null;
    // `unprotected == null` means no agent's attachment could be read at all. Forcing
    // `measured` to 0 keeps that out of the score; a 0 unprotected count would be the
    // opposite claim ("every readable agent is protected").
    const covMeasured = unprotected == null ? 0 : Math.max(0, fleetTotal - policyUnmeasured);
    return {
      bedrockGuardrails: { ready: guardrailsActive, total: guardrailsTotal, live: bedrockLive },
      guardrailCoverage: {
        total: fleetTotal,
        measured: covMeasured,
        protected: Math.max(0, covMeasured - (unprotected ?? 0)),
        live: fleetLive,
      },
      // OPERATE / Track. `live: false` until the delivery read is wired into this view,
      // which keeps the rung EXCLUDED from the layer score rather than grading it 0 —
      // this file's own rule, and the reason the Operate layer reports "1 of 3 graded"
      // honestly instead of inventing a number on arrival.
      // The read exists and is measured: GET /govern/agentcore/observability-setup
      // returned 22 of 31 runtimes fully wired on 2026-11-02. Plumbing it is a separate,
      // deliberate step — it adds a fetch to this component, and a measured rung that
      // MOVES the headline score is a decision to take explicitly, not a side effect of
      // adding a layer.
      operateDelivery: { complete: 0, total: 0, live: false },
      policies: {
        active: agg.policyMetricsTotal.activePolicies,
        total: agg.policyMetricsTotal.totalPolicies,
      },
      useCases: {
        total: agg.summary.totalUseCases,
        inProduction: agg.summary.deployedUseCases,
        riskScored: agg.useCaseRiskHeatmap.length,
        // The aggregator uses allSettled + `if (fulfilled)`, so a rejected read leaves the
        // list empty and there is no flag to tell the two apart. An empty list is therefore
        // treated as NOT READ, which is the safe direction: it declines to grade rather
        // than publishing a 0% lifecycle the estate may not have earned.
        loaded: agg.useCases.length > 0,
      },
      deployments: {
        active: agg.summary.deploymentsActive,
        total: agg.summary.deploymentsActive + agg.summary.deploymentsPending + agg.summary.deploymentsFailed,
        loaded: agg.deployments.length > 0,
      },
      // THE READINESS SCORE HAD THE SAME DEFECT ONE STEP REMOVED. This gated on the
      // object being non-null, which it is even when the attestation store failed, so a
      // degraded read fed `0 of 826` into the layer grade and `computeLayerReadiness`
      // graded a measured 0% coverage dimension. `null` routes it to the existing
      // "not read" path, which excludes the dimension from both sides of the mean instead.
      compliance: compliancePostureMeasured
        ? {
            assessedControls: agg.complianceAssurance!.assessedControls,
            totalControls: agg.complianceAssurance!.totalControls,
          }
        : null,
      approvals: {
        completed: agg.serviceApprovalRuns.filter(r => r.status === 'completed').length,
        total: agg.serviceApprovalRuns.length,
      },
      fleetGovernance: { pctCompliant: fleet?.pct_compliant ?? null, live: fleetLive },
    };
  }, [
    agg.policyMetricsTotal, agg.summary, agg.useCaseRiskHeatmap, agg.useCases,
    agg.deployments, agg.complianceAssurance, compliancePostureMeasured,
    agg.serviceApprovalRuns,
    guardrailsActive, guardrailsTotal, bedrockLive, fleet, fleetLive,
  ]);

  const readiness = useMemo(() => computeLayerReadiness(signals), [signals]);
  const operate = useMemo(() => computeOperateReadiness(agg), [agg]);
  const pooled = useMemo(() => poolLayerReadiness(readiness), [readiness]);

  /**
   * The guardrail intervention rate, surfaced rather than scored.
   *
   * Layer 3 used to push a literal `1` into its score for "runtime telemetry present".
   * The rate itself is the signal worth reading — and on the reference estate it is ~98%,
   * which is a finding, not a readiness credit. Rendered as a flag so it is visible
   * without being averaged into anything.
   */
  const interventionRate = useMemo(() => {
    const t = guardrailTelemetry;
    if (!t?.live || t.total_invocations <= 0) return null;
    return {
      // READ, not derived: the payload publishes the rate, and `total_interventions`
      // (which includes masking) is a different quantity from `total_blocked` (refusals
      // only). Recomputing it here is how the two get conflated.
      pct: t.intervention_rate_pct,
      invocations: t.total_invocations,
      interventions: t.total_interventions,
      blocked: t.total_blocked,
      windowDays: t.window_days,
    };
  }, [guardrailTelemetry]);

  // Compute live KPIs for each layer.
  //
  // NOT-LIVE RENDERS AS AN EM DASH, never as the word "Live".
  //
  // Six of these fallbacks used to be the literal string 'Live' — a fossil of the old
  // static LAYERS[].kpis arrays, where `value: 'Live'` meant "this capability has
  // shipped". Read as a KPI VALUE it says the opposite of the truth: a cold-start
  // Layer 1 card rendered "Live / Live / Live / Live" for four sources that had
  // measured nothing. The sub-line already names the source that would populate each
  // tile ('5 protection layers', 'AWS Config', 'Cost Explorer'), so the em dash loses
  // no information and stops the tile asserting a measurement it does not have.
  //
  // `*Dot` is the per-tile provenance marker, and it is gated on the SAME payload that
  // produced the value beside it. Three tiles previously borrowed a neighbour's flag.
  const NOT_MEASURED = '—';

  const liveLayerKpis = useMemo(() => ({
    // Layer 1: Foundation — guardrails, agents, compliance
    1: {
      // Value AND badge now both come from useGuardrailMetrics, and the sub-line says
      // "templates" when these are control-plane rows rather than deployed guardrails.
      //
      // THE GATE IS NULLNESS, NOT `> 0`, and this tile had it wrong in BOTH directions.
      // An unreadable template store and an empty one both produced `0`, so `> 0` printed
      // the honest `not read` for the unreadable case by accident — and printed the SAME
      // `—  / not read` for a store that answered and holds nothing, which is a real
      // finding this view was hiding. `null` is the only unread signal now, and a measured
      // zero prints as `0` and says so.
      guardrails: guardrailsActive !== null ? `${guardrailsActive}` : NOT_MEASURED,
      guardrailsSub: bedrockLive
        ? `${guardrailsTotal} deployed in Bedrock`
        : guardrailsTotal === null
          ? 'not read'
          : guardrailsTotal > 0
            ? `${guardrailsTotal} templates (not deployed state)`
            : 'no templates configured — the store answered and holds none',
      guardrailsDot: (bedrockLive
        ? 'live'
        : guardrailsTotal === null ? 'absent' : 'declared') as 'live' | 'declared' | 'absent',
      pii: liveFlags.guardrails ? `${liveKpis.guardrailInterventions}` : NOT_MEASURED,
      piiSub: liveFlags.guardrails ? `interventions / ${guardrailWindowDays}d` : '21 entity types',
      // ONE agent count in this view. The readiness tooltip used to report the
      // aggregator's composite `summary.totalAgents` (discovered agents + frontier-agent
      // catalog + harnesses + agent-ish deployments, 40+) directly beneath this tile's 38,
      // so the card and its own tooltip disagreed. The composite is no longer rendered
      // anywhere here: this is the discovered fleet, and it is the same denominator the
      // Layer 1 guardrail-coverage dimension grades against.
      agents: liveFlags.agents ? `${liveKpis.totalAgents}` : NOT_MEASURED,
      agentsSub: liveFlags.agents ? `${liveKpis.bedrockAgents} Bedrock` : 'registry + Cedar',
      agentsTitle: liveFlags.agents
        ? `${liveKpis.totalAgents} discovered agents (${liveKpis.bedrockAgents} classic Bedrock, `
          + `${liveKpis.agentcoreRuntimes} AgentCore runtimes). Same fleet the Layer 1 `
          + `guardrail-coverage dimension and the Layer 3 fleet tiles are measured over.`
        : 'Agent discovery did not answer, so no count is claimed.',
      compliance: liveFlags.config ? `${liveKpis.configCompliancePct}%` : NOT_MEASURED,
      complianceSub: liveFlags.config ? `${liveKpis.configTotalRules} rules` : 'AWS Config',
    },
    // Layer 2: Production — use cases, risk scoring, deployments, invocations
    //
    // All four tiles here had no badge, no dot and no gate, and two rendered a bare `0`
    // that was indistinguishable from a failed fetch. The "Frameworks: 4 / agent SDKs"
    // tile was a bare source literal in a KPI slot — that claim lives in this layer's
    // capability list, where declared facts belong, and the slot now carries the
    // risk-scored ratio that actually feeds the layer score.
    2: {
      useCases: signals.useCases.loaded ? `${signals.useCases.total}` : NOT_MEASURED,
      useCasesSub: signals.useCases.loaded ? `${signals.useCases.inProduction} in production` : 'inventory not read',
      useCasesDot: (signals.useCases.loaded ? 'live' : 'absent') as 'live' | 'absent',
      riskScored: signals.useCases.loaded ? `${signals.useCases.riskScored}` : NOT_MEASURED,
      riskScoredSub: signals.useCases.loaded ? `of ${signals.useCases.total} use cases` : 'inventory not read',
      riskScoredDot: (signals.useCases.loaded ? 'live' : 'absent') as 'live' | 'absent',
      deployments: signals.deployments.loaded ? `${signals.deployments.active}` : NOT_MEASURED,
      deploymentsSub: signals.deployments.loaded
        ? `${agg.summary.deploymentsPending} pending of ${signals.deployments.total}`
        : 'no deployments read',
      deploymentsDot: (signals.deployments.loaded ? 'live' : 'absent') as 'live' | 'absent',
      models: liveFlags.runtime && liveKpis.totalInvocations > 0
        ? `${Math.ceil(liveKpis.totalInvocations / 1000)}K`
        : NOT_MEASURED,
      modelsSub: liveFlags.runtime ? `invocations / ${liveKpis.runtimeWindowDays}d` : 'CloudWatch not read',
    },
    // Layer 3: Scale — controls, runtime, cost, governance tagging
    3: {
      // The authoritative assessed-control figure, same payload the Command Center renders.
      // Gated on `compliancePostureMeasured`, NOT on the object being non-null: the object
      // is built from a STATIC framework catalog and exists even when the attestation store
      // could not be read, so the old gate published `0%` as a measurement. See the
      // predicate's docblock for the route lines.
      controls: compliancePostureMeasured
        ? `${agg.complianceAssurance!.assessedPct}%`
        : NOT_MEASURED,
      controlsSub: compliancePostureMeasured
        ? `${agg.complianceAssurance!.assessedControls} of ${agg.complianceAssurance!.totalControls} assessed`
        : 'compliance posture not read',
      controlsDot: (compliancePostureMeasured ? 'live' : 'absent') as 'live' | 'absent',
      errorRate: liveFlags.runtime ? `${liveKpis.fleetErrorRatePct}%` : NOT_MEASURED,
      errorRateSub: liveFlags.runtime ? 'fleet errors' : 'CloudWatch not read',
      cost: liveFlags.cost ? `$${Math.round(liveKpis.totalCost).toLocaleString()}` : NOT_MEASURED,
      costSub: liveFlags.cost ? `${liveKpis.costWindowDays}d spend` : 'Cost Explorer not read',
      // Value comes from Resource Groups Tagging; it used to be badged off the AGENTS
      // payload, and useLiveKPIs leaves `governedPct` at its DEFAULT_KPIS 0 when the tag
      // source is not live — a fabricated zero under a green dot. Gated on the tag
      // payload's own `live` now, and read straight off it so the two cannot drift.
      governed: resourceTags?.live ? `${resourceTags.governed_pct}%` : NOT_MEASURED,
      governedSub: resourceTags?.live
        ? `${resourceTags.governance_tagged} of ${resourceTags.total_ai_resources} tagged`
        : 'resource tags not read',
      governedDot: (resourceTags?.live ? 'live' : 'absent') as 'live' | 'absent',
    },
  }), [
    liveKpis, liveFlags, agg.summary, agg.complianceAssurance, compliancePostureMeasured,
    guardrailsActive,
    guardrailsTotal, bedrockLive, guardrailWindowDays, signals, resourceTags,
  ]);

  const hasAnyLiveData = liveSources.length > 0;

  /**
   * Whether the governance posture headline in the header is a FINDING.
   *
   * WHAT WAS WRONG. The slot rendered `posture.overall_score` plus `posture.grade` through
   * `scoreColor()`, gated on `posture !== null` alone — and the only badge within reach was
   * the card's `hasAnyLiveData`, which is `liveSources.length > 0` from `useLiveKPIs`: an
   * OR across unrelated AWS sources. So ONE live source (agents, cost, anything) put a
   * green Live pill on the card while the posture slot beside it published a figure from a
   * read that may have measured nothing of its own. A badge driven by a different payload
   * is worse than no badge, because it looks like provenance.
   *
   * The posture endpoint's degrade is well-typed zeros: `overall_score: 0.0` with grade F
   * and `grade_label: "Critical"` (`govern_posture_score_service.py:347-351`, :375), which
   * `scoreColor(0)` paints `text-rose-600`. The slot therefore drew a red **0 F** that the
   * service's own note calls a placeholder "not a finding" (:399-404).
   *
   * Two separate things are fixed: the figure is gated on `overallScoreWasMeasured` (the
   * same predicate the full card uses), and the slot gets its OWN provenance dot off
   * `posture.live` rather than inheriting the header's OR.
   */
  const postureHeadlineMeasured = overallScoreWasMeasured(posture);
  const postureHeadlineReason = posture
    ? posture.note
      ?? 'No posture dimension produced a score from live data, so there is no overall '
        + 'score. The response still carries 0.0 and grade F because its schema requires them.'
    : 'The posture-score endpoint did not answer, so no governance score is shown.';

  // Drill into the trust map by focusing the foundation layer and scrolling up.
  const openTrustMap = () => {
    setFocusLayer(1);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  /**
   * Regulator-ready evidence summary.
   *
   * THIS FILE LEAVES THE APPLICATION, which makes it the one place where an
   * over-claim cannot be walked back. Two defects were fixed here:
   *
   * 1. The top-level basis read `anyLive ? 'computed from live signals' : ...`, and
   *    `anyLive` is TRUE UNCONDITIONALLY. Layer 3's live gate was
   *    `agg.controlStats.total > 0`, but `controlStats` is a hardcoded 11-element
   *    array in useGovernanceAggregator, so it is never 0. Layer 1's gate leaned on
   *    `s.totalAgents`, which a static frontier-agents JSON keeps above 0. So every
   *    package ever exported asserted "computed from live signals" — including on a
   *    fresh install with no AWS account attached. The basis is now a COUNT of
   *    layers actually graded live, never a boolean, so it cannot claim more than
   *    it measured. (Both of those gates are gone from the grader as well, so the
   *    count itself is now honest rather than merely better-phrased.)
   *
   * 2. `capabilities` and `keyControls` are SOURCE-CODE LITERALS carrying a
   *    `status` field, exported with no provenance marker alongside genuinely
   *    measured readiness scores. A reader — or an auditor — had no way to tell
   *    which half of the document was measured. Each now carries an explicit
   *    `provenance: 'declared'`, and the package states the split up front.
   *
   * Rule for anything added here later: a field whose value came from this
   * codebase rather than from an AWS or AVA read MUST say so in the payload.
   */
  const exportEvidencePackage = () => {
    const layerIds = LAYERS.map(l => l.id);
    const liveLayers = layerIds.filter(id => readiness[id].live);

    const pkg = {
      title: 'AVA Trust Stack — Evidence Package',
      generatedAt: new Date().toISOString(),

      // What in this document is measured, stated before any number is read.
      provenanceSummary: {
        readinessScores: `${liveLayers.length} of ${layerIds.length} layers graded from live signals`,
        layersGradedLive: liveLayers,
        // Renamed from layersOnIllustrativeBaseline: there is no baseline any more. An
        // ungraded layer exports `readiness: null`, not a constant.
        layersNotGraded: layerIds.filter(id => !readiness[id].live),
        capabilityAndControlStatuses:
          'DECLARED, not measured. Capability and key-control statuses in this package are ' +
          'maintained in the application source, not read from an AWS or AVA control plane. ' +
          'They describe intended posture and must not be cited as evidence that a control ' +
          'was verified.',
        caveat:
          'Readiness scores and capability/control statuses have DIFFERENT provenance. Read ' +
          'each layer\'s readinessLive and readinessBasis before citing its score, and treat ' +
          'every status marked provenance:"declared" as an assertion requiring separate ' +
          'verification.',
      },

      /**
       * The AUTHORITATIVE governance score, read from the backend rather than computed
       * here. Exported alongside the Trust Stack's own layer pooling and explicitly
       * distinguished from it, because the two used to be 87 and 86.5 — close enough to
       * read as the same figure while sharing no inputs at all.
       */
      governancePostureScore: posture
        ? {
            overallScore: posture.overall_score,
            grade: posture.grade,
            gradeLabel: posture.grade_label,
            measuredWeightPct: posture.measured_weight_pct,
            liveWeightPct: posture.live_weight_pct ?? null,
            unmeasuredDimensions: posture.unmeasured_dimensions,
            live: posture.live,
            partialLive: posture.partial_live,
            source: posture.source,
            note: posture.note ?? null,
          }
        : { unavailable: 'the posture-score endpoint did not answer; no governance score is asserted' },

      trustStackLayerReadiness: {
        score: pooled.score,
        isDifferentMetricFromGovernancePostureScore:
          'This is the mean of the Trust Stack LAYER scores over graded layers only. It is '
          + 'not the governance posture score above, shares none of its dimensions or weights, '
          + 'and must not be cited in its place.',
        gradedLayers: pooled.gradedLayers,
        ungradedLayers: pooled.ungradedLayers,
        basis:
          pooled.score == null
            ? 'not graded — no layer had a measured dimension'
            : `mean of ${pooled.gradedLayers.length} of ${pooled.totalLayers} layers; ungraded layers are excluded from both the numerator and the denominator`,
      },

      operatingModel: {
        // null, not 40. `/api/v1/operating-models` is empty on this estate.
        readiness: operate.score,
        live: operate.live,
        basis: operate.basis,
        pattern: operate.pattern,
        maturityLevel: operate.maturityLevel,
      },
      layers: LAYERS.map(l => ({
        layer: l.label,
        name: l.name,
        readiness: readiness[l.id].score,
        readinessLive: readiness[l.id].live,
        readinessBasis: readiness[l.id].basis,
        // Per-dimension detail, so a reader can see WHICH dimensions were excluded
        // rather than only how many. An excluded dimension exports no ratio at all.
        readinessDimensions: readiness[l.id].dimensions.map(d => ({
          id: d.id,
          label: d.label,
          measured: d.measured,
          scorePct: d.measured ? toPct(d.ratio) : null,
          basis: d.basis,
        })),
        // `provenance` is per item rather than per section so a future partially-measured
        // capability set cannot inherit a blanket "declared" and be quietly upgraded.
        capabilities: l.capabilities.map(c => ({
          status: c.status,
          item: c.text,
          provenance: 'declared' as const,
        })),
        keyControls: l.keyControls.map(k => ({
          id: k.id,
          name: k.name,
          status: k.status,
          provenance: 'declared' as const,
        })),
        awsServices: l.awsServices,
      })),
    };
    downloadJSON(pkg, `trust-stack-evidence-${dateStamp()}.json`);
  };

  return (
    <div className="space-y-4">
      {/* Header with overall score */}
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-slate-900">Trust Stack</h2>
            {hasAnyLiveData ? <LiveDataBadge source={`${liveSources.length} AWS sources`} /> : <MockDataBadge integration="Illustrative capability mapping" />}
          </div>
          <p className="text-xs text-slate-500"><span className="font-medium text-slate-600">Decide</span> (classify + operating model) → <span className="font-medium text-slate-600">Build</span> (3-layer journey) → <span className="font-medium text-slate-600">Prove</span> (evidence)</p>
        </div>
        <div className="flex items-center gap-4">
          <a href="/govern/command-center" className="text-xs text-blue-600 hover:text-blue-800 font-medium">
            ← Command Center
          </a>

          {/* The AUTHORITATIVE score, READ not computed.
              This slot used to hold the Trust Stack's own 87%, beside a governance posture
              score of 86.5 computed from entirely different inputs on a different page.
              Two near-identical numbers that mean different things is worse than one
              wrong number, because nothing prompts the reader to check which they have.
              This now shows the real one, with the coverage and provenance it discloses
              about itself, and links to where it is explained. */}
          <a
            href="/govern/reports?tab=trends"
            className="text-center px-3 py-1 rounded-lg hover:bg-slate-50 transition-colors"
            title={
              posture
                ? `Governance posture score — the authoritative Govern figure, read from `
                  + `/api/v1/govern/posture-score/score. Graded on ${posture.measured_weight_pct}% of the `
                  // `live_weight_pct` is optional on the response. `?? 0` claimed that NONE
                  // of the score came from live AWS reads whenever the field was simply
                  // absent — a provenance verdict nobody computed. `scoreText` keeps a
                  // measured 0 as "0%" and renders an absent one as an em dash, matching
                  // this file's own `liveWeightPct: ... ?? null` and ControlTrends' tile.
                  + `dimension weight; ${scoreText(posture.live_weight_pct ?? null)} of total weight came from live `
                  + `AWS reads. ${posture.note ?? ''}`
                : 'The posture-score endpoint did not answer, so no governance score is shown.'
            }
          >
            {/* FIGURE, GRADE AND COLOUR WITHHELD TOGETHER when the headline is not a
                finding — see `postureHeadlineMeasured`. `scoreColor(null)` already returns
                slate, so passing null is what makes the colour honest; passing `0.0` was
                what made it rose. */}
            <div
              className={`text-2xl font-bold ${
                scoreColor(postureHeadlineMeasured ? posture!.overall_score : null)
              }`}
              title={postureHeadlineMeasured ? undefined : postureHeadlineReason}
            >
              {postureHeadlineMeasured ? `${posture!.overall_score}` : '—'}
              {postureHeadlineMeasured && (
                <span className="text-sm font-semibold text-slate-400 ml-1">{posture!.grade}</span>
              )}
            </div>
            <div className="flex items-center justify-center gap-1">
              <div className="text-[9px] text-slate-400 uppercase tracking-wide">Governance Posture</div>
              {/* THIS SLOT'S OWN PROVENANCE, off `posture.live` and nothing else, and it
                  is the posture READ's badge rather than the figure's gate — the two are
                  different questions (see `postureHeadlineMeasured`). The header badge is
                  `liveSources.length > 0`, an OR across unrelated AWS sources, so one live
                  source used to badge this figure.

                  The two arms are spelled out instead of leaning on LiveDataBadge's
                  internal `live={false}` degrade, for a layout reason that matters:
                  LiveDataBadge RENDERS `source` in its visible text, and the posture
                  payload's `source` is a comma-joined summary of up to six dimension
                  sources — it would blow this 9px slot open. MockDataBadge uses
                  `integration` only in its title, so the degrade arm can carry the full
                  source list and the live arm cannot. */}
              {posture === null ? (
                <ProvenanceDot kind="absent" />
              ) : posture.live ? (
                <LiveDataBadge
                  live
                  detail={`Every posture dimension reported a live AWS read. Sources: ${posture.source}.`}
                />
              ) : (
                <MockDataBadge
                  integration={`at least one posture dimension did not read live AWS data. Sources: ${posture.source}. ${posture.note ?? ''}`}
                />
              )}
            </div>
            <div className="text-[8px] font-medium text-slate-500">
              {posture
                ? `${posture.measured_weight_pct}% graded · ${scoreText(posture.live_weight_pct ?? null)} live`
                : 'not read'}
            </div>
          </a>

          {/* The Trust Stack's OWN figure, kept but unambiguously named and gated.
              `anyLive` used to drive this chip and was unconditionally true; it is now a
              count of layers that actually produced a score, and the score itself is null
              when none did. */}
          <div
            className="text-center"
            title={
              `Mean of the Trust Stack LAYER scores, over GRADED layers only. A layer with no `
              + `measured dimension is excluded from the numerator AND the denominator — it is `
              + `never defaulted to a baseline constant (it used to be: 80 / 85 / 65). This is a `
              + `different metric from the governance posture score on the left and shares none of `
              + `its dimensions.\n\n`
              + LAYERS.map(l => `${l.label}: ${scoreText(readiness[l.id].score)} (${readiness[l.id].gradedCount} of ${readiness[l.id].totalCount} dimensions graded)`).join('\n')
            }
          >
            <div className={`text-2xl font-bold ${scoreColor(pooled.score)}`}>{scoreText(pooled.score)}</div>
            <div className="text-[9px] text-slate-400 uppercase tracking-wide">Layer Readiness</div>
            <div className="text-[8px] font-medium text-slate-500">
              {pooled.gradedLayers.length} of {pooled.totalLayers} layers graded
            </div>
          </div>
        </div>
      </div>

      {/* The intervention rate, surfaced instead of scored. Layer 3 used to award itself a
          perfect 100 on one of two dimensions for the mere PRESENCE of this telemetry. */}
      {interventionRate && interventionRate.pct >= 50 && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50/60 border border-amber-200/70">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-px" />
          <div className="flex-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-800">
                {interventionRate.pct}% of guardrail invocations were intervened on
              </span>
              <LiveDataBadge
                source="Bedrock guardrail telemetry"
                detail={`${interventionRate.interventions.toLocaleString()} interventions over ${interventionRate.invocations.toLocaleString()} invocations in the trailing ${interventionRate.windowDays} days`}
              />
            </div>
            <p className="text-[10px] text-slate-600 leading-snug mt-0.5">
              {interventionRate.interventions.toLocaleString()} of {interventionRate.invocations.toLocaleString()} invocations
              over {interventionRate.windowDays} days.{' '}
              {/* THE SENTENCE THAT WAS WRONG. It read "of which {blocked} were outright
                  refusals — the rest are masking and other policy actions", and `blocked`
                  was structurally 0 because AWS publishes no InvocationsBlocked metric.
                  So it asserted BOTH halves of a split it had no measurement for: zero
                  refusals, and a positive claim that every one of 9,500 interventions was
                  masking. The account's own by_policy breakdown contradicts it — 740
                  TopicPolicy + 517 ContentPolicy + 45 WordPolicy interventions come from
                  policies whose action is to refuse. The honest statement names the one
                  quantity that IS measured and declines the split. */}
              {interventionRate.blocked === null
                ? 'The refusal / masking split is NOT MEASURED: AWS publishes no InvocationsBlocked metric, so how many of these were outright refusals rather than PII masking cannot be read from CloudWatch.'
                : `${interventionRate.blocked.toLocaleString()} of them were outright refusals; the remainder are masking and other policy actions.`}{' '}
              This is reported, not scored:
              a high intervention rate is a signal to investigate — either traffic is genuinely being acted on
              at this rate, or the guardrail configuration is over-matching — and it is not evidence of
              readiness either way.
            </p>
          </div>
        </div>
      )}

      {/* ══════════════════════ SECTION 1: DECIDE ══════════════════════ */}
      {!focusLayer && (
        <div>
          <div className="flex items-center gap-2 mb-3">
            <span className="w-6 h-6 rounded-full bg-slate-900 text-white text-xs font-bold flex items-center justify-center">1</span>
            <h3 className="text-sm font-semibold text-slate-800">Decide</h3>
            <span className="text-[10px] text-slate-400">— classify your AI systems and choose your operating model</span>
          </div>
          <div className="grid grid-cols-3 gap-3">
            {/* Buy */}
          <a
            href="/govern/risk?tab=third-party"
            className="group p-4 rounded-xl border-2 border-cyan-200 bg-cyan-50/30 hover:bg-cyan-50 hover:border-cyan-300 hover:shadow-md transition-all"
          >
            <div className="flex items-center gap-2 mb-2">
              <Icon name="shopping-cart" className="w-5 h-5 text-cyan-600" />
              <span className="text-base font-semibold text-slate-800">Buy</span>
            </div>
            <p className="text-[11px] text-slate-600 mb-3">Provider owns the model — assess vendors, monitor shadow AI</p>
            <div className="space-y-1">
              {GENAI_SCOPES.filter(s => s.side === 'buy').map(sc => (
                <div key={sc.id} className="flex items-center gap-2 text-[10px]">
                  <span className="w-4 h-4 rounded flex items-center justify-center text-white text-[8px] font-bold" style={{ background: sc.color }}>S{sc.id}</span>
                  <span className="text-slate-600">{sc.name}</span>
                </div>
              ))}
            </div>
            <div className="mt-3 flex items-center gap-1 text-[10px] text-cyan-600 font-medium group-hover:underline">
              Third-Party Risk <Icon name="arrow-right" className="w-3 h-3" />
            </div>
          </a>

          {/* Build */}
          <a
            href="/govern/safety"
            className="group p-4 rounded-xl border-2 border-violet-200 bg-violet-50/30 hover:bg-violet-50 hover:border-violet-300 hover:shadow-md transition-all"
          >
            <div className="flex items-center gap-2 mb-2">
              <Icon name="wrench-screwdriver" className="w-5 h-5 text-violet-600" />
              <span className="text-base font-semibold text-slate-800">Build</span>
            </div>
            <p className="text-[11px] text-slate-600 mb-3">You own the stack — guardrails, evals, threat modeling</p>
            <div className="space-y-1">
              {GENAI_SCOPES.filter(s => s.side === 'build').map(sc => (
                <div key={sc.id} className="flex items-center gap-2 text-[10px]">
                  <span className="w-4 h-4 rounded flex items-center justify-center text-white text-[8px] font-bold" style={{ background: sc.color }}>S{sc.id}</span>
                  <span className="text-slate-600">{sc.name}</span>
                </div>
              ))}
            </div>
            <div className="mt-3 flex items-center gap-1 text-[10px] text-violet-600 font-medium group-hover:underline">
              AI Safety <Icon name="arrow-right" className="w-3 h-3" />
            </div>
          </a>

          {/* Operating Model */}
          <div className="p-4 rounded-xl border-2 border-indigo-200 bg-indigo-50/30">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2">
                <Icon name="building-office" className="w-5 h-5 text-indigo-600" />
                <span className="text-base font-semibold text-slate-800">Operate</span>
              </div>
              {/* Was a hardcoded 40% with no provenance marker of any kind, beside two
                  measured tiles. `/api/v1/operating-models` is empty on this estate, so
                  there is nothing to grade — and an em dash says that, where 40% invented
                  a maturity nobody assessed. */}
              <span className={`text-lg font-bold ${scoreColor(operate.score)}`} title={operate.basis}>
                {scoreText(operate.score)}
              </span>
            </div>
            <p className="text-[11px] text-slate-600 mb-3">How you run governance — centralized, federated, or hybrid</p>
            {operate.score == null && (
              <div className="flex items-start gap-1.5 mb-3 p-2 rounded-lg bg-white/70 border border-slate-200">
                <Icon name="information-circle" className="w-3.5 h-3.5 text-slate-400 flex-shrink-0 mt-px" />
                <span className="text-[10px] text-slate-600 leading-snug">
                  No operating model has been designed, so there is no maturity to report.
                  Start one in <a href="/operating-model" className="text-blue-600 hover:underline font-medium">Plan → Operating Model</a>.
                </span>
              </div>
            )}

            {/* Pattern Preview Grid */}
            <div className="grid grid-cols-2 gap-1.5 mb-2">
              {IMPLEMENTATION_PATTERNS.map((pattern) => {
                const isSelected = operate.pattern === pattern.name;
                return (
                  <button
                    key={pattern.id}
                    onClick={() => { setShowPatterns(true); setExpandedPattern(pattern.id); }}
                    className={`p-1.5 rounded-lg border text-left transition-all hover:shadow-sm ${
                      isSelected ? 'bg-indigo-100 border-indigo-300' : 'bg-white border-slate-200 hover:border-indigo-200'
                    }`}
                  >
                    <div className="text-[9px] font-semibold text-slate-700 mb-1 truncate">{pattern.name}</div>
                    <div className="flex items-center gap-0.5">
                      {(['foundation', 'production', 'scale'] as const).map((layer, i) => {
                        const status = pattern.layers[layer];
                        const colors = { centralized: 'bg-blue-500', federated: 'bg-emerald-500', hybrid: 'bg-amber-500' };
                        return (
                          <div key={layer} className="flex items-center">
                            <div className={`w-4 h-4 rounded ${colors[status]} flex items-center justify-center`}>
                              <span className="text-[6px] text-white font-bold">L{i + 1}</span>
                            </div>
                            {i < 2 && <div className="w-1 h-px bg-slate-300" />}
                          </div>
                        );
                      })}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Legend */}
            <div className="flex items-center justify-center gap-2 text-[8px] text-slate-500 mb-2">
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded bg-blue-500" />Central</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded bg-amber-500" />Hybrid</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded bg-emerald-500" />Federated</span>
            </div>

            <button
              onClick={() => setShowPatterns(!showPatterns)}
              className="w-full flex items-center justify-center gap-1 text-[10px] text-indigo-600 font-medium hover:underline"
            >
              {showPatterns ? 'Hide' : 'Expand'} details <Icon name={showPatterns ? 'chevron-up' : 'chevron-down'} className="w-3 h-3" />
            </button>
          </div>
          </div>
        </div>
      )}

      {/* Operating Model Patterns (expanded) */}
      {!focusLayer && showPatterns && (
        <div className="bg-white rounded-xl border border-indigo-200 shadow-sm overflow-hidden">
          {/* Header */}
          <div className="p-4 bg-gradient-to-r from-indigo-50 to-violet-50 border-b border-indigo-200">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-white border border-indigo-200 flex items-center justify-center">
                  <Icon name="building-office" className="w-5 h-5 text-indigo-600" strokeWidth={2} />
                </div>
                <div>
                  <h4 className="text-sm font-semibold text-slate-800">Operating Model Patterns</h4>
                  <p className="text-[10px] text-slate-500">How to centralize vs federate control across the 3 layers</p>
                </div>
              </div>
              <div className="flex items-center gap-4">
                {/* Legend */}
                <div className="flex items-center gap-3 text-[9px]">
                  <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded bg-blue-500" /> Centralized</span>
                  <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded bg-amber-500" /> Hybrid</span>
                  <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded bg-emerald-500" /> Federated</span>
                </div>
                <button onClick={() => setShowPatterns(false)} className="text-slate-400 hover:text-slate-600">
                  <Icon name="x-mark" className="w-5 h-5" />
                </button>
              </div>
            </div>
          </div>

          {/* Pattern Grid */}
          <div className="p-4">
            <div className="grid grid-cols-4 gap-3 mb-4">
              {IMPLEMENTATION_PATTERNS.map((pattern) => (
                <button
                  key={pattern.id}
                  onClick={() => setExpandedPattern(expandedPattern === pattern.id ? null : pattern.id)}
                  className={`p-3 rounded-lg border text-left transition-all ${
                    expandedPattern === pattern.id
                      ? 'bg-indigo-50 border-indigo-300 shadow-sm ring-2 ring-indigo-200'
                      : 'bg-white border-slate-200 hover:border-indigo-200 hover:shadow-sm'
                  }`}
                >
                  <div className="text-xs font-semibold text-slate-800 mb-1">{pattern.name}</div>
                  <div className="text-[10px] text-slate-500 mb-2">{pattern.subtitle}</div>
                  {/* Layer diagram */}
                  <div className="flex items-center gap-1 mb-2">
                    {(['foundation', 'production', 'scale'] as const).map((layer, i) => {
                      const status = pattern.layers[layer];
                      const colors = { centralized: 'bg-blue-500', federated: 'bg-emerald-500', hybrid: 'bg-amber-500' };
                      return (
                        <div key={layer} className="flex items-center">
                          <div className={`w-6 h-6 rounded ${colors[status]} flex items-center justify-center`}>
                            <span className="text-[8px] text-white font-bold">L{i + 1}</span>
                          </div>
                          {i < 2 && <div className="w-3 h-0.5 bg-slate-300" />}
                        </div>
                      );
                    })}
                  </div>
                  <div className="text-[9px] text-slate-400">{pattern.bestFor}</div>
                </button>
              ))}
            </div>

            {/* Expanded Pattern Details */}
            {expandedPattern && (() => {
              const pattern = IMPLEMENTATION_PATTERNS.find(p => p.id === expandedPattern);
              if (!pattern) return null;
              return (
                <div className="border-t border-slate-200 pt-4">
                  <div className="flex items-start justify-between mb-4">
                    <div>
                      <h5 className="text-base font-semibold text-slate-800">{pattern.name}</h5>
                      <p className="text-xs text-slate-600 mt-1">{pattern.description}</p>
                    </div>
                  </div>

                  {/* Visual Layer Diagram */}
                  <div className="mb-4 p-4 bg-gradient-to-r from-slate-50 to-indigo-50 rounded-lg border border-slate-200">
                    <div className="text-[10px] text-slate-500 font-semibold uppercase tracking-wide mb-3">Layer Ownership Model</div>
                    <div className="flex items-center justify-center gap-3">
                      {[
                        { layer: 'Layer 1', name: 'Foundation', key: 'foundation' as const },
                        { layer: 'Layer 2', name: 'Production', key: 'production' as const },
                        { layer: 'Layer 3', name: 'Scale', key: 'scale' as const },
                      ].map((l, i) => {
                        const status = pattern.layers[l.key];
                        const bgColors = { centralized: 'from-blue-100 to-blue-200 border-blue-300', federated: 'from-emerald-100 to-emerald-200 border-emerald-300', hybrid: 'from-amber-100 to-amber-200 border-amber-300' };
                        const textColors = { centralized: 'text-blue-700', federated: 'text-emerald-700', hybrid: 'text-amber-700' };
                        const icons = { centralized: 'building-office', federated: 'users', hybrid: 'arrows-right-left' } as const;
                        return (
                          <div key={l.key} className="flex items-center">
                            <div className={`w-28 p-3 rounded-lg bg-gradient-to-br ${bgColors[status]} border text-center`}>
                              <Icon name={icons[status]} className={`w-4 h-4 mx-auto mb-1 ${textColors[status]}`} strokeWidth={2} />
                              <div className="text-[10px] font-semibold text-slate-700">{l.layer}</div>
                              <div className="text-[9px] text-slate-500">{l.name}</div>
                              <div className={`text-[10px] font-bold mt-1 ${textColors[status]} uppercase`}>{status}</div>
                            </div>
                            {i < 2 && <Icon name="arrow-right" className="w-4 h-4 mx-2 text-slate-400" />}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Info Grid */}
                  <div className="grid grid-cols-4 gap-3">
                    {/* Best For */}
                    <div className="p-3 rounded-lg bg-indigo-50 border border-indigo-200">
                      <div className="text-[10px] text-indigo-600 font-semibold uppercase tracking-wide mb-1.5">Best For</div>
                      <div className="text-[10px] text-slate-700 font-medium mb-2">{pattern.bestFor}</div>
                      <div className="flex flex-wrap gap-1">
                        {pattern.organizations.slice(0, 3).map((org, i) => (
                          <span key={i} className="text-[8px] px-1.5 py-0.5 rounded bg-white border border-indigo-200 text-slate-600">{org}</span>
                        ))}
                      </div>
                    </div>
                    {/* AWS Services */}
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <div className="text-[10px] text-slate-600 font-semibold uppercase tracking-wide mb-1.5 flex items-center gap-1">
                        <Icon name="cloud" className="w-3 h-3" /> AWS Services
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {pattern.awsServices.slice(0, 4).map((svc, i) => (
                          <span key={i} className="text-[8px] px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-700">{svc}</span>
                        ))}
                      </div>
                    </div>
                    {/* Pros */}
                    <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200">
                      <div className="text-[10px] text-emerald-600 font-semibold uppercase tracking-wide mb-1.5 flex items-center gap-1">
                        <Icon name="check-circle" className="w-3 h-3" /> Advantages
                      </div>
                      {pattern.pros.slice(0, 3).map((pro, i) => (
                        <div key={i} className="text-[9px] text-slate-700 flex items-start gap-1 mb-0.5">
                          <span className="text-emerald-500">+</span> {pro}
                        </div>
                      ))}
                    </div>
                    {/* Cons */}
                    <div className="p-3 rounded-lg bg-rose-50 border border-rose-200">
                      <div className="text-[10px] text-rose-600 font-semibold uppercase tracking-wide mb-1.5 flex items-center gap-1">
                        <Icon name="exclamation-triangle" className="w-3 h-3" /> Considerations
                      </div>
                      {pattern.cons.slice(0, 3).map((con, i) => (
                        <div key={i} className="text-[9px] text-slate-700 flex items-start gap-1 mb-0.5">
                          <span className="text-rose-500">−</span> {con}
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Link to Plan */}
                  <div className="mt-4 pt-3 border-t border-slate-200 flex items-center justify-between">
                    <p className="text-[10px] text-slate-500">
                      Configure your operating model in <a href="/operating-model" className="text-blue-600 hover:underline font-medium">Plan → Operating Model</a> for RACI, maturity assessment, and pattern selection.
                    </p>
                    <a href="/operating-model" className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 transition-colors">
                      Configure <Icon name="arrow-right" className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* ══════════════════════ SECTION 2: BUILD (Trust Journey + Layers) ══════════════════════ */}
      {!focusLayer && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <span className="w-6 h-6 rounded-full bg-slate-900 text-white text-xs font-bold flex items-center justify-center">2</span>
              <div>
                <h3 className="text-sm font-semibold text-slate-800">Build</h3>
                <p className="text-[10px] text-slate-500">Your 3-layer trust journey — click any layer for full details</p>
              </div>
            </div>
            {hasAnyLiveData && (
              <div className="flex items-center gap-2 text-[10px] text-emerald-600">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                {liveSources.length} live sources
              </div>
            )}
          </div>

          {/* Rich Trust Journey: Layer Cards with Full KPIs */}
          <div className="flex items-stretch gap-3">
            {/* Layer 1: Foundation */}
            <button onClick={() => setFocusLayer(1)} className="flex-1 text-left group">
              <div className="h-full rounded-xl p-4 border-2 border-l-4 transition-all hover:shadow-lg hover:-translate-y-1" style={{ borderLeftColor: '#1e3a8a', borderColor: '#1e3a8a30', backgroundColor: '#1e3a8a08' }}>
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <span className="text-[10px] font-bold uppercase tracking-wider" style={{ color: '#1e3a8a' }}>Layer 1</span>
                    <div className="text-sm font-semibold text-slate-800">Foundation</div>
                  </div>
                  <div className="text-right" title={readiness[1].basis}>
                    <div className={`text-2xl font-bold ${scoreColor(readiness[1].score)}`}>{scoreText(readiness[1].score)}</div>
                    <div className="text-[8px] text-slate-500">
                      {readiness[1].gradedCount} of {readiness[1].totalCount} graded
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 mb-3">
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[1].guardrailsSub}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[1].guardrails}
                      <ProvenanceDot kind={liveLayerKpis[1].guardrailsDot} />
                    </div>
                    {/* Relabelled on the false path: a control-plane template row and a
                        deployed Bedrock guardrail are not the same fact. */}
                    <div className="text-[9px] text-slate-500">{bedrockLive ? 'Guardrails' : 'Templates'}</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[1].agentsTitle}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[1].agents}
                      <ProvenanceDot kind={liveFlags.agents ? 'live' : 'absent'} />
                    </div>
                    <div className="text-[9px] text-slate-500">Agents</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200">
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[1].pii}
                      <ProvenanceDot kind={liveFlags.guardrails ? 'live' : 'absent'} />
                    </div>
                    <div className="text-[9px] text-slate-500">Interventions</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200">
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[1].compliance}
                      <ProvenanceDot kind={liveFlags.config ? 'live' : 'absent'} />
                    </div>
                    <div className="text-[9px] text-slate-500">Config</div>
                  </div>
                </div>
                {/* No bar when there is no score — a 0-width bar reads as a measured zero. */}
                <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                  {readiness[1].score != null && (
                    <div className="h-full rounded-full transition-all" style={{ width: `${readiness[1].score}%`, backgroundColor: '#1e3a8a' }} />
                  )}
                </div>
                <div className="mt-2 text-[9px] text-slate-500 text-center group-hover:text-blue-600">Click for details →</div>
              </div>
            </button>

            <div className="flex items-center"><Icon name="arrow-right" className="w-5 h-5 text-slate-300" /></div>

            {/* Layer 2: Production */}
            <button onClick={() => setFocusLayer(2)} className="flex-1 text-left group">
              <div className="h-full rounded-xl p-4 border-2 border-l-4 transition-all hover:shadow-lg hover:-translate-y-1" style={{ borderLeftColor: '#1d4ed8', borderColor: '#1d4ed830', backgroundColor: '#1d4ed808' }}>
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <span className="text-[10px] font-bold uppercase tracking-wider" style={{ color: '#1d4ed8' }}>Layer 2</span>
                    <div className="text-sm font-semibold text-slate-800">Production</div>
                  </div>
                  <div className="text-right" title={readiness[2].basis}>
                    <div className={`text-2xl font-bold ${scoreColor(readiness[2].score)}`}>{scoreText(readiness[2].score)}</div>
                    <div className="text-[8px] text-slate-500">
                      {readiness[2].gradedCount} of {readiness[2].totalCount} graded
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 mb-3">
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[2].useCasesSub}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[2].useCases}
                      <ProvenanceDot kind={liveLayerKpis[2].useCasesDot} />
                    </div>
                    <div className="text-[9px] text-slate-500">Use Cases</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[2].deploymentsSub}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[2].deployments}
                      <ProvenanceDot kind={liveLayerKpis[2].deploymentsDot} />
                    </div>
                    <div className="text-[9px] text-slate-500">Deployments</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[2].riskScoredSub}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[2].riskScored}
                      <ProvenanceDot kind={liveLayerKpis[2].riskScoredDot} />
                    </div>
                    <div className="text-[9px] text-slate-500">Risk-scored</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[2].modelsSub}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[2].models}
                      <ProvenanceDot kind={liveFlags.runtime ? 'live' : 'absent'} />
                    </div>
                    <div className="text-[9px] text-slate-500">Invocations</div>
                  </div>
                </div>
                <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                  {readiness[2].score != null && (
                    <div className="h-full rounded-full transition-all" style={{ width: `${readiness[2].score}%`, backgroundColor: '#1d4ed8' }} />
                  )}
                </div>
                <div className="mt-2 text-[9px] text-slate-500 text-center group-hover:text-blue-600">Click for details →</div>
              </div>
            </button>

            <div className="flex items-center"><Icon name="arrow-right" className="w-5 h-5 text-slate-300" /></div>

            {/* Layer 3: Scale */}
            <button onClick={() => setFocusLayer(3)} className="flex-1 text-left group">
              <div className="h-full rounded-xl p-4 border-2 border-l-4 transition-all hover:shadow-lg hover:-translate-y-1" style={{ borderLeftColor: '#3b82f6', borderColor: '#3b82f630', backgroundColor: '#3b82f608' }}>
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <span className="text-[10px] font-bold uppercase tracking-wider" style={{ color: '#3b82f6' }}>Layer 3</span>
                    <div className="text-sm font-semibold text-slate-800">Scale</div>
                  </div>
                  <div className="text-right" title={readiness[3].basis}>
                    <div className={`text-2xl font-bold ${scoreColor(readiness[3].score)}`}>{scoreText(readiness[3].score)}</div>
                    <div className="text-[8px] text-slate-500">
                      {readiness[3].gradedCount} of {readiness[3].totalCount} graded
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 mb-3">
                  {/* Was a literal "6 / safety surfaces" — a count of modules in this
                      codebase, rendered in a KPI slot. Replaced with the authoritative
                      assessed-control figure, which is what this layer is graded on. */}
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[3].controlsSub}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[3].controls}
                      <ProvenanceDot kind={liveLayerKpis[3].controlsDot} />
                    </div>
                    <div className="text-[9px] text-slate-500">Controls assessed</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[3].errorRateSub}>
                    <div className="text-lg font-bold flex items-center justify-center gap-1" style={{ color: liveFlags.runtime && liveKpis.fleetErrorRatePct !== null && liveKpis.fleetErrorRatePct > 2 ? '#dc2626' : '#1e293b' }}>
                      {liveLayerKpis[3].errorRate}
                      <ProvenanceDot kind={liveFlags.runtime ? 'live' : 'absent'} />
                    </div>
                    <div className="text-[9px] text-slate-500">Error Rate</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[3].costSub}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[3].cost}
                      <ProvenanceDot kind={liveFlags.cost ? 'live' : 'absent'} />
                    </div>
                    <div className="text-[9px] text-slate-500">AI Spend</div>
                  </div>
                  <div className="text-center p-2 rounded-lg bg-white border border-slate-200" title={liveLayerKpis[3].governedSub}>
                    <div className="text-lg font-bold text-slate-800 flex items-center justify-center gap-1">
                      {liveLayerKpis[3].governed}
                      <ProvenanceDot kind={liveLayerKpis[3].governedDot} />
                    </div>
                    <div className="text-[9px] text-slate-500">Governed</div>
                  </div>
                </div>
                <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                  {readiness[3].score != null && (
                    <div className="h-full rounded-full transition-all" style={{ width: `${readiness[3].score}%`, backgroundColor: '#3b82f6' }} />
                  )}
                </div>
                <div className="mt-2 text-[9px] text-slate-500 text-center group-hover:text-blue-600">Click for details →</div>
              </div>
            </button>
          </div>

          {/* Live Data Sources */}
          {hasAnyLiveData && (
            <div className="mt-4 pt-3 border-t border-slate-200 flex items-center gap-2 flex-wrap">
              <span className="text-[9px] text-slate-400 uppercase tracking-wide">Live from:</span>
              {liveSources.map(src => (
                <span key={src} className="text-[9px] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                  {src}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Back button when focused */}
      {focusLayer && (
        <button
          onClick={() => setFocusLayer(null)}
          className="text-xs text-blue-600 hover:text-blue-800 flex items-center gap-1"
        >
          ← Back to Overview
        </button>
      )}

      {/* Full Layer Card — shown when a layer is focused */}
      {focusLayer && (
      <div className="space-y-3">
        {LAYERS.filter(layer => layer.id === focusLayer).map((layer) => (
          <div
            key={layer.id}
            onClick={() => !focusLayer && setFocusLayer(layer.id)}
            className={`bg-gradient-to-r ${layer.bgGradient} rounded-xl border shadow-sm overflow-hidden transition-all ${
              !focusLayer ? 'cursor-pointer hover:shadow-md hover:scale-[1.005]' : ''
            }`}
            style={{ borderColor: `${layer.color}40`, borderLeftWidth: '4px', borderLeftColor: layer.color }}
          >
            {/* Layer Header */}
            <div className="p-4">
              <div className="flex items-start justify-between">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <span
                      className="px-2 py-0.5 rounded text-[10px] font-bold text-white"
                      style={{ background: layer.color }}
                    >
                      {layer.label}
                    </span>
                    <span className="text-base font-semibold text-slate-900">{layer.name}</span>
                    {!focusLayer && <span className="text-slate-400">→</span>}
                  </div>
                  <p className="text-xs italic" style={{ color: layer.color }}>
                    "{layer.question}"
                  </p>

                  {/* Scope classification — which GenAI scopes + agency levels this layer serves */}
                  <div className="flex items-center gap-2 mt-2 flex-wrap" onClick={(e) => e.stopPropagation()}>
                    <span className="text-[8px] text-slate-400 uppercase tracking-wide">Scope</span>
                    {layer.genaiScopes.map(id => {
                      const sc = GENAI_SCOPE_BY_ID[id];
                      return (
                        <a key={`g${id}`} href={sc.to.href} title={`Scope ${id}: ${sc.name}`}
                          className="flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded font-medium hover:underline"
                          style={{ backgroundColor: `${sc.color}14`, color: sc.color }}>
                          S{id} {sc.name}
                        </a>
                      );
                    })}
                    <span className="w-px h-3 bg-slate-200" />
                    <span className="text-[8px] text-slate-400 uppercase tracking-wide">Agency</span>
                    {layer.agencyLevels.map(lvl => {
                      const meta = AGENT_SCOPE_META[lvl];
                      const link = AGENCY_LINK[lvl];
                      return (
                        <a key={`a${lvl}`} href={link.href} title={`${meta.name} — ${meta.description}`}
                          className="flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded font-medium hover:underline"
                          style={{ backgroundColor: `${meta.color}14`, color: meta.color }}>
                          L{lvl} {meta.name}
                        </a>
                      );
                    })}
                  </div>

                  {/* KPI Strip — same values, same gates and same provenance dots as the
                      journey cards above, read from the one `liveLayerKpis` memo so the
                      focused view and the overview can never disagree. */}
                  <div className="flex gap-4 mt-3">
                    {layer.id === 1 && (
                      <>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[1].guardrails}</div>
                            <ProvenanceDot kind={liveLayerKpis[1].guardrailsDot} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">{bedrockLive ? 'Guardrails' : 'Templates'}</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[1].guardrailsSub}</div>
                        </div>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[1].pii}</div>
                            <ProvenanceDot kind={liveFlags.guardrails ? 'live' : 'absent'} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Interventions</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[1].piiSub}</div>
                        </div>
                        <div className="text-center" title={liveLayerKpis[1].agentsTitle}>
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[1].agents}</div>
                            <ProvenanceDot kind={liveFlags.agents ? 'live' : 'absent'} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Agents</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[1].agentsSub}</div>
                        </div>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[1].compliance}</div>
                            <ProvenanceDot kind={liveFlags.config ? 'live' : 'absent'} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Config</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[1].complianceSub}</div>
                        </div>
                      </>
                    )}
                    {layer.id === 2 && (
                      <>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[2].useCases}</div>
                            <ProvenanceDot kind={liveLayerKpis[2].useCasesDot} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Use Cases</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[2].useCasesSub}</div>
                        </div>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[2].riskScored}</div>
                            <ProvenanceDot kind={liveLayerKpis[2].riskScoredDot} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Risk-scored</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[2].riskScoredSub}</div>
                        </div>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[2].deployments}</div>
                            <ProvenanceDot kind={liveLayerKpis[2].deploymentsDot} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Deployments</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[2].deploymentsSub}</div>
                        </div>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[2].models}</div>
                            <ProvenanceDot kind={liveFlags.runtime ? 'live' : 'absent'} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Invocations</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[2].modelsSub}</div>
                        </div>
                      </>
                    )}
                    {layer.id === 3 && (
                      <>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[3].controls}</div>
                            <ProvenanceDot kind={liveLayerKpis[3].controlsDot} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Controls assessed</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[3].controlsSub}</div>
                        </div>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: liveFlags.runtime && liveKpis.fleetErrorRatePct !== null && liveKpis.fleetErrorRatePct > 2 ? '#dc2626' : layer.color }}>{liveLayerKpis[3].errorRate}</div>
                            <ProvenanceDot kind={liveFlags.runtime ? 'live' : 'absent'} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Error Rate</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[3].errorRateSub}</div>
                        </div>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[3].cost}</div>
                            <ProvenanceDot kind={liveFlags.cost ? 'live' : 'absent'} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">AI Spend</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[3].costSub}</div>
                        </div>
                        <div className="text-center">
                          <div className="flex items-center justify-center gap-1">
                            <div className="text-lg font-bold" style={{ color: layer.color }}>{liveLayerKpis[3].governed}</div>
                            <ProvenanceDot kind={liveLayerKpis[3].governedDot} />
                          </div>
                          <div className="text-[9px] text-slate-500 uppercase">Governed</div>
                          <div className="text-[8px] text-slate-400">{liveLayerKpis[3].governedSub}</div>
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* Readiness Score — graded over MEASURED dimensions only. An em dash when
                    no dimension was measured; the per-dimension breakdown is in the title. */}
                <div
                  className="text-center ml-4"
                  title={
                    `${readiness[layer.id].gradedCount} of ${readiness[layer.id].totalCount} dimensions graded. `
                    + `Ungraded dimensions are excluded from the average, not defaulted.\n\n`
                    + readiness[layer.id].dimensions
                        .map(d => `${d.measured ? `${toPct(d.ratio)}%` : 'not graded'} — ${d.label}: ${d.basis}`)
                        .join('\n')
                  }
                >
                  <div className={`text-2xl font-bold ${scoreColor(readiness[layer.id].score)}`}>{scoreText(readiness[layer.id].score)}</div>
                  <div className="text-[9px] text-slate-400 uppercase">Readiness</div>
                  <div className={`mt-1 h-1.5 w-16 rounded-full ${scoreBg(readiness[layer.id].score)}`}>
                    {readiness[layer.id].score != null && (
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${readiness[layer.id].score}%`, background: layer.color }}
                      />
                    )}
                  </div>
                  {/* "baseline" is gone as a state. A layer is either graded over measured
                      dimensions or it has no score at all. */}
                  <div className="text-[8px] font-medium mt-0.5 text-slate-500">
                    {readiness[layer.id].gradedCount} of {readiness[layer.id].totalCount} graded
                  </div>
                </div>
              </div>

              {/* Layer-3 fleet exceptions — live in /govern/fleet/summary and surfaced
                  nowhere in this view before. The agent COUNT agreed with the tile above,
                  which is exactly why the gaps behind it went unnoticed. */}
              {layer.id === 3 && fleetLive && fleet && (
                <div className="mt-4 p-3 rounded-xl bg-white/80 backdrop-blur-sm border border-slate-200/60 shadow-sm">
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <Icon name="cpu-chip" className="w-4 h-4 text-slate-500" strokeWidth={2} />
                      <span className="text-xs font-semibold text-slate-800">Fleet exceptions</span>
                      <LiveDataBadge source="/govern/fleet/summary" detail="Governance posture of the discovered agent fleet" />
                    </div>
                    <a href="/govern/fleet" className="text-[10px] text-blue-600 hover:text-blue-800 font-medium" onClick={(e) => e.stopPropagation()}>
                      Agentic Fleet →
                    </a>
                  </div>
                  <div className="grid grid-cols-4 gap-2">
                    <div className="text-center p-2 rounded-lg bg-slate-50 border border-slate-200/60" title={`${fleet.needs_attention} of ${fleet.total} discovered agents have at least one governance finding`}>
                      <div className="text-lg font-bold text-rose-700">{fleet.needs_attention}</div>
                      <div className="text-[9px] text-slate-600">Need attention</div>
                      <div className="text-[8px] text-slate-400">of {fleet.total} agents</div>
                    </div>
                    <div className="text-center p-2 rounded-lg bg-slate-50 border border-slate-200/60" title="Agents carrying no ava:use-case-id tag — the shadow-AI count, detectable from AWS alone (HKMA Principle A.3)">
                      <div className="text-lg font-bold text-amber-700">{fleet.not_in_inventory}</div>
                      <div className="text-[9px] text-slate-600">Not in inventory</div>
                      <div className="text-[8px] text-slate-400">no use-case tag</div>
                    </div>
                    <div className="text-center p-2 rounded-lg bg-slate-50 border border-slate-200/60" title={fleet.open_incidents == null ? 'Incident counts could not be read' : 'Open incidents across the fleet'}>
                      <div className={`text-lg font-bold ${fleet.open_incidents == null ? 'text-slate-300' : 'text-amber-700'}`}>
                        {fleet.open_incidents ?? '—'}
                      </div>
                      <div className="text-[9px] text-slate-600">Open incidents</div>
                      <div className="text-[8px] text-slate-400">fleet-wide</div>
                    </div>
                    <div
                      className="text-center p-2 rounded-lg bg-slate-50 border border-slate-200/60"
                      title={
                        fleet.unprotected == null
                          ? 'No agent guardrail attachment could be read, so this is unknown — not zero.'
                          : `${fleet.unprotected} of the ${fleet.total - fleet.policy_unmeasured} agents whose attachment could be read have no guardrail. `
                            + `${fleet.policy_unmeasured} agents are unreadable (AgentCore publishes no guardrail field) and are in neither bucket.`
                      }
                    >
                      <div className={`text-lg font-bold ${fleet.unprotected == null ? 'text-slate-300' : 'text-rose-700'}`}>
                        {fleet.unprotected ?? '—'}
                      </div>
                      <div className="text-[9px] text-slate-600">Unprotected</div>
                      <div className="text-[8px] text-slate-400">
                        {fleet.policy_unmeasured > 0 ? `${fleet.policy_unmeasured} unreadable` : 'all readable'}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Modules Grid — always shown */}
              <div className="flex gap-2 mt-4 flex-wrap">
                {layer.modules.map((mod, i) => {
                  const Wrapper = mod.route ? 'a' : 'div';
                  return (
                    <Wrapper
                      key={i}
                      {...(mod.route ? { href: mod.route } : {})}
                      className="flex-1 min-w-[140px] p-2.5 rounded-lg bg-white/70 border border-slate-200/70 hover:border-blue-400 hover:shadow-sm transition-all"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex items-center gap-1.5 mb-1">
                        <span style={{ color: layer.color }} className="flex items-center">
                          <Icon name={mod.icon} className="w-3.5 h-3.5" strokeWidth={2} />
                        </span>
                        <span className="text-xs font-semibold text-slate-800">{mod.label}</span>
                      </div>
                      <div className="text-[10px] text-slate-500">{mod.desc}</div>
                    </Wrapper>
                  );
                })}
              </div>

              {/* AWS Services Strip */}
              <div className="flex items-center gap-1.5 mt-3 flex-wrap">
                <span className="text-[9px] text-slate-500 font-semibold uppercase tracking-wider flex items-center gap-1">
                  <Icon name="cloud" className="w-3 h-3 text-slate-400" strokeWidth={2} />
                  Powered by
                </span>
                {layer.awsServices.map((svc, i) => (
                  <span key={i} className="px-1.5 py-0.5 text-[9px] rounded bg-slate-100 text-slate-700 border border-slate-200">
                    {svc}
                  </span>
                ))}
              </div>
            </div>

            {/* Expanded Details — only when focused */}
            {focusLayer === layer.id && (
              <div className="border-t border-slate-200/60 p-4 bg-white/40">
                {/* Capabilities */}
                <div className="mb-4">
                  <h4 className="text-xs font-semibold text-slate-700 uppercase tracking-wide mb-2" style={{ color: layer.color }}>
                    Capabilities
                  </h4>
                  <div className="space-y-1.5">
                    {layer.capabilities.map((cap, i) => (
                      <div key={i} className="flex items-start gap-2 text-xs text-slate-600">
                        <span className="mt-0.5 flex-shrink-0">{statusIcon(cap.status)}</span>
                        <span>{cap.text}</span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* AWS Services — Challenge Mapping */}
                <div className="mb-4">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-xs font-semibold text-slate-700 uppercase tracking-wide">
                      AWS Services — How They Solve Each Challenge
                    </h4>
                    <span className="text-[10px] text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200">
                      {layer.awsServiceMap.length} services
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {layer.awsServiceMap.map((svc, i) => (
                      <div
                        key={i}
                        className="p-2.5 rounded-lg bg-white/85 border border-slate-200 border-l-[3px]"
                        style={{ borderLeftColor: layer.color }}
                      >
                        <div className="flex items-center gap-1.5 mb-1">
                          <Icon name="cloud" className="w-3.5 h-3.5 text-slate-500" strokeWidth={2} />
                          <span className="text-xs font-bold text-slate-800">{svc.service}</span>
                        </div>
                        <div className="text-[10px] italic mb-1" style={{ color: layer.color }}>{svc.challenge}</div>
                        <div className="text-[10px] text-slate-600 leading-snug mb-2">{svc.solves}</div>
                        <div className="border-t border-slate-200/60 pt-1.5">
                          <div className="text-[8px] text-slate-400 uppercase tracking-wide mb-1">Implement</div>
                          <div className="flex flex-wrap gap-1">
                            {svc.features.map((feat, fi) => (
                              <span
                                key={fi}
                                className="text-[8px] text-slate-700 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200"
                              >
                                {feat}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Key Controls */}
                <div className="mb-4">
                  <h4 className="text-xs font-semibold text-slate-700 uppercase tracking-wide mb-2">Key Controls</h4>
                  <div className="grid grid-cols-2 gap-2">
                    {layer.keyControls.map((ctrl, i) => (
                      <div key={i} className="flex items-center justify-between p-2 rounded bg-slate-50 border border-slate-200/60">
                        <div>
                          <span className="text-[10px] text-blue-600 font-mono">{ctrl.id}</span>
                          <span className="text-xs text-slate-700 ml-2">{ctrl.name}</span>
                        </div>
                        <span className={`text-[9px] px-1.5 py-0.5 rounded ${controlStatusBadge[ctrl.status]}`}>{ctrl.status}</span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Frontier Agents — only for layers that have them */}
                {layer.frontierAgents && layer.frontierAgents.length > 0 && (
                  <div className="mb-4">
                    <div className="flex items-center justify-between mb-2">
                      <h4 className="text-xs font-semibold text-violet-600 uppercase tracking-wide">
                        AWS Frontier Agents
                      </h4>
                      <span className="text-[10px] text-violet-500 bg-violet-50 px-1.5 py-0.5 rounded">
                        Autonomous AI Workers
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      {layer.frontierAgents.map((fa, i) => (
                        <div
                          key={i}
                          className="p-2.5 rounded-lg bg-white/80 border border-violet-200/60 border-t-2 border-t-violet-400"
                        >
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-xs font-bold text-slate-800">{fa.agent}</span>
                            <span className={`text-[8px] px-1.5 py-0.5 rounded ${
                              fa.status === 'Available'
                                ? 'bg-emerald-100 text-emerald-700'
                                : 'bg-amber-100 text-amber-700'
                            }`}>
                              {fa.status}
                            </span>
                          </div>
                          <div className="text-[9px] text-violet-600 font-medium mb-1">{fa.role}</div>
                          <div className="text-[9px] text-slate-500 leading-snug mb-2">{fa.description}</div>

                          <div className="text-[8px] text-slate-400 uppercase tracking-wide mb-1">Capabilities</div>
                          <div className="space-y-0.5 mb-2">
                            {fa.capabilities.slice(0, 4).map((cap, ci) => (
                              <div key={ci} className="text-[8px] text-slate-600 pl-2 border-l border-violet-200">
                                {cap}
                              </div>
                            ))}
                            {fa.capabilities.length > 4 && (
                              <div className="text-[8px] text-slate-400 pl-2">+{fa.capabilities.length - 4} more</div>
                            )}
                          </div>

                          <div className="p-1.5 rounded bg-violet-50 border border-violet-100">
                            <div className="text-[8px] text-violet-600 font-medium mb-0.5">Governance Relevance</div>
                            <div className="text-[8px] text-slate-600 leading-snug">{fa.govRelevance}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* 3 Lines of Defense */}
                <div className="mb-4">
                  <h4 className="text-xs font-semibold text-slate-700 uppercase tracking-wide mb-2">
                    3 Lines of Defense
                  </h4>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { lod: layer.threeLoD.first, color: '#3b82f6', borderColor: 'border-t-blue-400' },
                      { lod: layer.threeLoD.second, color: '#f59e0b', borderColor: 'border-t-amber-400' },
                      { lod: layer.threeLoD.third, color: '#ef4444', borderColor: 'border-t-rose-400' },
                    ].map(({ lod, color, borderColor }, i) => (
                      <div
                        key={i}
                        className={`p-2.5 rounded-lg bg-white/80 border border-slate-200/60 border-t-2 ${borderColor}`}
                      >
                        <div className="text-[10px] font-semibold mb-0.5" style={{ color }}>
                          {lod.role}
                        </div>
                        <div className="text-[8px] text-slate-400 mb-2">{lod.subtitle}</div>
                        <div className="space-y-2">
                          {lod.activities.map((act, j) => (
                            <div
                              key={j}
                              className="pl-2 border-l-2"
                              style={{ borderLeftColor: `${color}40` }}
                            >
                              <div className="text-[9px] font-medium text-slate-700">{act.title}</div>
                              <div className="text-[8px] text-slate-500 leading-snug">
                                <span className="text-blue-600 font-medium">How: </span>
                                {act.how}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Legacy Layer Mapping */}
                <div className="pt-3 border-t border-slate-200/60">
                  <span className="text-[10px] text-slate-400">Maps to original layers: </span>
                  {layer.oldLayers.map((ol, i) => (
                    <span key={i} className="text-[10px] text-blue-600 ml-1">{ol}{i < layer.oldLayers.length - 1 ? ',' : ''}</span>
                  ))}
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
      )}

      {/* ══════════════════════ SECTION 3: PROVE ══════════════════════ */}
      {!focusLayer && (
        <div>
          <div className="flex items-center gap-2 mb-3">
            <span className="w-6 h-6 rounded-full bg-slate-900 text-white text-xs font-bold flex items-center justify-center">3</span>
            <h3 className="text-sm font-semibold text-slate-800">Prove</h3>
            <span className="text-[10px] text-slate-400">— evidence for auditors across every layer</span>
          </div>
          <div className="grid grid-cols-3 gap-3">
            {/* ── Evidence Summary ──
                THE WORST DEFECT IN THIS FILE, and the one the rest followed from.

                This tile reported "Controls evidenced 6/11 — 55%", titled "Evidence
                collection across all layers", under an unconditional green Live pill.
                `agg.controlStats` counts an ELEVEN-ENTRY ARRAY OF AVA PLATFORM-CAPABILITY
                TOGGLES built in useGovernanceAggregator — "a business case is approved",
                "PII entities are configured on a guardrail". They are not framework
                controls, and 11 is not the size of anything in the compliance estate.

                The authoritative figure is 24 of 826 controls assessed (2.9%), and the
                SAME hook instance already carried it as `agg.complianceAssurance` — the
                Command Center renders it two files away. Off by two orders of magnitude,
                with the right number already in scope.

                Root cause, now also fixed: `/govern/compliance` appeared in NO layer's
                module list, so the Compliance Center was unreachable from this view and
                the tile had nothing to point at. It is Layer 3's first module now and this
                tile links to it. */}
            <a
              href="/govern/compliance"
              className="group p-4 rounded-xl border-2 border-emerald-200 bg-emerald-50/30 hover:bg-emerald-50 hover:border-emerald-300 hover:shadow-md transition-all"
            >
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <Icon name="clipboard-document-check" className="w-5 h-5 text-emerald-600" />
                  <span className="text-base font-semibold text-slate-800">Evidence</span>
                </div>
                {/* SAME CORRECTION AS LAYER 3's `controls` TILE, and the two use the one
                    predicate so they cannot drift. `!!agg.complianceAssurance` is not a
                    liveness test: the object is derived from a STATIC framework catalog and
                    is non-null even when the attestation store could not be read, so this
                    tile published an emerald **0%** — and, at the Source row below, a green
                    Live pill over it. See `compliancePostureMeasured`. */}
                <span
                  className={`text-lg font-bold ${compliancePostureMeasured ? 'text-emerald-600' : 'text-slate-300'}`}
                  title={compliancePostureMeasured ? undefined : compliancePostureNote}
                >
                  {compliancePostureMeasured ? `${agg.complianceAssurance!.assessedPct}%` : '—'}
                </span>
              </div>
              <p className="text-[11px] text-slate-600 mb-3">
                {compliancePostureMeasured
                  ? 'Framework controls assessed across the estate'
                  : 'Compliance posture not read — no assessment coverage is claimed'}
              </p>
              <div className="space-y-1.5 mb-3">
                <div
                  className="flex items-center justify-between text-[10px]"
                  title={
                    compliancePostureMeasured
                      ? `${agg.complianceAssurance!.notAssessedControls} of ${agg.complianceAssurance!.totalControls} controls have never been looked at, which is NOT the same as failing. `
                        + `The pass rate over assessed controls alone is ${agg.complianceAssurance!.passRateOverAssessedPct}% — read it against this denominator, not instead of it.`
                      : compliancePostureNote
                  }
                >
                  <span className="text-slate-600">Controls assessed</span>
                  <span className="font-medium text-slate-800">
                    {compliancePostureMeasured
                      ? `${agg.complianceAssurance!.assessedControls} of ${agg.complianceAssurance!.totalControls}`
                      : '—'}
                  </span>
                </div>
                <div
                  className="flex items-center justify-between text-[10px]"
                  title="Controls set by an existence probe rather than human attestation. An existence probe asks whether the AWS resource a control depends on is present, then marks the control pass — read a passing control as 'the prerequisite exists', never as 'this control was tested and works'."
                >
                  <span className="text-slate-600">Set automatically</span>
                  <span className="font-medium text-slate-800">
                    {compliancePostureMeasured ? agg.complianceAssurance!.autoDetectedControls : '—'}
                  </span>
                </div>
                <div
                  className="flex items-center justify-between text-[10px]"
                  title="AVA's own platform-capability checklist (useGovernanceAggregator controlChecklist) — e.g. 'a business case has been approved', 'PII entities are configured'. A measure of AVA setup, NOT of framework-control compliance. This row used to be labelled 'Controls evidenced' and stood in for the 826 above."
                >
                  <span className="text-slate-600">AVA platform capabilities</span>
                  <span className="font-medium text-slate-600">
                    {agg.controlStats.implemented} of {agg.controlStats.total}
                  </span>
                </div>
                <div
                  className="flex items-center justify-between text-[10px]"
                  title={
                    auditEvents30d == null
                      ? 'The audit event store could not be read, so no count is claimed. This row used to render activityFeed.length — deployments, guardrails, business cases and approvals assembled for a UI feed, over no time window at all — and label it "Audit events (30d)".'
                      : 'Events in the trailing 30 days, read from /api/v1/govern/audit/events. A fulfilled read of an empty store is a measured zero.'
                  }
                >
                  <span className="text-slate-600">Audit events (30d)</span>
                  <span className={`font-medium ${auditEvents30d == null ? 'text-slate-300' : 'text-slate-800'}`}>
                    {auditEvents30d ?? '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-slate-600">Source</span>
                  {/* Was `<LiveDataBadge />` with NO props — an unconditional green Live
                      pill (DataSourceIndicator only downgrades on an explicit live={false}),
                      sitting directly over the fabricated figure above.
                      Then it was `live={!!agg.complianceAssurance}`, which is ALSO
                      unconditionally true in practice: the object is built from a static
                      framework catalog, so the pill stayed green through an attestation
                      store failure. It reads the payload's own `live` now. */}
                  <LiveDataBadge
                    live={compliancePostureMeasured}
                    source="Compliance Center · getPosture()"
                    detail="Framework control posture; the same payload the Command Center renders"
                  />
                </div>
              </div>
              <div className="h-1.5 bg-emerald-100 rounded-full overflow-hidden">
                {/* The BAR is a colour claim too. `width: 0%` is invisible, so an
                    unmeasured posture used to render as a full-width empty emerald track —
                    which reads as "0% assessed", exactly the measurement nobody took. */}
                {compliancePostureMeasured && (
                  <div className="h-full bg-emerald-500 rounded-full" style={{ width: `${agg.complianceAssurance!.assessedPct}%` }} />
                )}
              </div>
              <div className="mt-3 flex items-center justify-center gap-1 text-[10px] text-emerald-600 font-medium group-hover:underline">
                Open Compliance Center <Icon name="arrow-right" className="w-3 h-3" />
              </div>
            </a>

            {/* Framework Reports.
                Was `/govern/audit?tab=reports`. AuditIncidents' AuditView union is
                'metrics' | 'trail' | 'evidence' and its whitelist rejects anything else, so
                this tile — titled "Reports", CTA "Generate Reports" — silently landed the
                user on the Audit Metrics tab. ReportsLanding honours `?tab=`, and
                'framework' is a real tab id in its TABS list. */}
            <a
              href="/govern/reports?tab=framework"
              className="group p-4 rounded-xl border-2 border-blue-200 bg-blue-50/30 hover:bg-blue-50 hover:border-blue-300 hover:shadow-md transition-all"
            >
              <div className="flex items-center gap-2 mb-2">
                <Icon name="document-text" className="w-5 h-5 text-blue-600" />
                <span className="text-base font-semibold text-slate-800">Reports</span>
              </div>
              <p className="text-[11px] text-slate-600 mb-3">Framework-specific compliance packages</p>
              <div className="space-y-1">
                {['SR 26-2', 'NIST AI RMF', 'EU AI Act', 'ISO 42001'].map(fw => (
                  <div key={fw} className="flex items-center justify-between p-1.5 rounded-lg bg-white border border-slate-200">
                    <span className="text-[10px] font-medium text-slate-700">{fw}</span>
                    <Icon name="document-arrow-down" className="w-3 h-3 text-slate-400" />
                  </div>
                ))}
              </div>
              <div className="mt-3 flex items-center justify-center gap-1 text-[10px] text-blue-600 font-medium group-hover:underline">
                Generate Reports <Icon name="arrow-right" className="w-3 h-3" />
              </div>
            </a>

            {/* Quick Export */}
            <div className="p-4 rounded-xl border-2 border-slate-200 bg-slate-50/30">
              <div className="flex items-center gap-2 mb-2">
                <Icon name="document-arrow-down" className="w-5 h-5 text-slate-600" />
                <span className="text-base font-semibold text-slate-800">Quick Export</span>
              </div>
              <p className="text-[11px] text-slate-600 mb-3">Download Trust Stack summary now</p>
              <div className="space-y-2">
                <button
                  onClick={exportEvidencePackage}
                  className="w-full flex items-center justify-between p-2 rounded-lg bg-white border border-slate-200 hover:border-blue-300 hover:shadow-sm transition-all text-left"
                >
                  <div>
                    <div className="text-[10px] font-medium text-slate-700">Trust Stack Package</div>
                    <div className="text-[9px] text-slate-500">Layers, controls, readiness</div>
                  </div>
                  <Icon name="arrow-down-tray" className="w-4 h-4 text-slate-400" />
                </button>
                <button
                  onClick={openTrustMap}
                  className="w-full flex items-center justify-between p-2 rounded-lg bg-white border border-slate-200 hover:border-blue-300 hover:shadow-sm transition-all text-left"
                >
                  <div>
                    <div className="text-[10px] font-medium text-slate-700">Trust Map</div>
                    <div className="text-[9px] text-slate-500">Trace systems across layers</div>
                  </div>
                  <Icon name="map" className="w-4 h-4 text-slate-400" />
                </button>
              </div>
              <a
                href="/govern/audit"
                className="mt-3 flex items-center justify-center gap-1 text-[10px] text-slate-600 font-medium hover:text-blue-600 hover:underline"
              >
                Full Audit & Evidence <Icon name="arrow-right" className="w-3 h-3" />
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

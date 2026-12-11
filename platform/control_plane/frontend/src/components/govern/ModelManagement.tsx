/**
 * ModelManagement — the model governance hub, in LIFECYCLE ORDER, on LITERAL SUB-ROUTES.
 *
 * Seven sections, one per stage of the control loop the module's own front door draws:
 *
 *     Schedule > Submit > Score > Gate > Approve > Operate > Enforce
 *     └──────────── overview ────────────┘                           (1)
 *                   inventory                                        (2)
 *                   evaluate   — submit, score, gate                 (3)
 *                   approve    — the decision                        (4)
 *                   operate    — availability, routing, monitoring   (5)
 *                   enforce    — the gap, named                      (6)
 *                   evidence   — explainability, governance records  (7)
 *
 * Until 2026-11-03 the order was an accretion — Pipeline, Dashboard, Registry,
 * Availability, Evaluations, Explainability, Compliance, Operations — with TWO landing
 * tabs competing for the front door and the approval surface buried as a panel inside
 * the Registry tab. The tab bar therefore contradicted the loop drawn on its own first
 * tab. See MODEL_TABS below for what moved and why, and TAB_ALIASES for the contract
 * that keeps every pre-rename link and bookmark working.
 *
 * ══════════════ 2026-11-04: ONE URL BECAME EIGHT, AND WHY IT HAD TO ══════════════
 *
 * MEASURED in the browser at 1440px by the operator, not inspected, on `?tab=overview`:
 *
 *   · **4,390px** of scroll, 2,086 words, **49 prose blocks of 12+ words = 1,249 words
 *     (60% of the page)**. The house median across the nine core modules is 9.5 prose
 *     blocks / 281 prose words per tab; `compliance` is 58% TALLER than this page with
 *     **2** prose blocks. Length is fine when the length is DATA. This page's was
 *     explanation.
 *   · **48 API requests on ONE arrival**, 36 unique, **12 redundant**, and only **10 of
 *     the 36 were model-related**. The slowest were `govern/model-dependencies` 13.8s,
 *     `govern/compliance/posture` 5.4s and `govern/command-center/data` 5.3s — and it
 *     also fetched `govern/data-sources/status`, which `components/govern/README.md`
 *     measured at 56.8s / 93.9s and explicitly BARRED from the audit executive workspace
 *     for being too slow to admit anywhere.
 *
 * The sanctioned fix is `README.md:645-662`: a cheap chooser parent plus LITERAL
 * sub-routes, already applied to `audit` and `operations`. The exemplar is
 * `OperationsLanding.tsx`. This module follows it with one difference worth naming: ops
 * splits by PERSONA (four workspaces, nineteen views), models splits by LIFECYCLE STAGE,
 * because the stages are already the IA and a persona split would be a second one.
 *
 * THE ROUTE TABLE. `MODEL_ROUTE_VIEWS` below is the single source for it; every path is
 * LITERAL in `App.tsx`, never `/govern/models/:view`, because a param route would shadow
 * any future standalone child (the reason `README.md` gives for audit and the reason
 * `App.tsx:237-240` states for the three AGENTSEC05 routes).
 *
 *   /govern/models             overview — the loop, its exceptions. ONE read of its own
 *                              (`models/onboarding`). The cheapest landing available.
 *   /govern/models/runtime     the 1,188px "LIVE · FROM YOUR AWS ACCOUNT" deck. Five
 *                              reads of its own PLUS the two platform hooks it is the
 *                              only consumer of — which is why it is a click away.
 *   /govern/models/inventory   the registry table
 *   /govern/models/evaluate    the evaluation studio (probe, drift, evals, gate)
 *   /govern/models/approve     the approval decision
 *   /govern/models/operate     availability, monitoring, dependencies, tools
 *   /govern/models/enforce     the gap. ZERO reads — it is a statement, not a dashboard
 *   /govern/models/evidence    explainability, bias, governance, lifecycle, change record
 *
 * THE BUG THAT HAD TO BE FIXED FIRST. The active tab was `useState<ModelTabId>(
 * resolution.tab)` plus a re-sync effect. `OperationsLanding.tsx:774-796` documents, with
 * a Playwright trace, that this pattern is SILENTLY BROKEN the moment sub-routes exist:
 * React reuses the component instance so the initializer never re-runs, and a redirect
 * that does not change `?tab=` never fires the effect either — so the page renders one
 * panel under a tab bar highlighting another, at a URL claiming a third. The active view
 * is now DERIVED, here and in all three sub-tab namespaces. There is no second copy of
 * the answer that can disagree with the URL.
 *
 * WHAT THE URL CONTRACT STILL GUARANTEES, unchanged: every `?tab=` alias resolves,
 * `?tab=evaluations&sub=gate` still opens the Deployment Gate, `?stage=` and `?model=`
 * still drill the overview three levels deep, and an unrecognised token still falls back
 * AND SAYS SO. What changed is only that a resolved non-overview tab is now REDIRECTED to
 * its literal path instead of switching a local state variable.
 */

import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { MODELS } from './mockData';
// EVERY ROUTE-LEVEL CHILD IS BEHIND `lazy()`, which is the other half of the split.
//
// Routes stop a panel MOUNTING; `lazy()` stops its code and its transitive imports
// (recharts, @xyflow, jspdf) from being parsed on arrival at the landing. The exemplar
// keeps 19 children lazy for exactly this reason (`OperationsLanding.tsx:147-192`), and
// the heaviest things in this module — the registry table, the five modal tools and the
// runtime deck — are all reachable in one click rather than needed on arrival.
const ModelRegistry = lazy(() => import('./ModelRegistry'));
const ModelEvaluations = lazy(() => import('./ModelEvaluations'));
// The redesigned three-level overview. All three levels read the same
// useModelControlLoop() hook, so their populations cannot diverge.
const ModelDossier = lazy(() => import('./dossier/ModelDossier'));
const ModelList = lazy(() => import('./dossier/ModelList'));
const ModelLoopView = lazy(() => import('./loop/ModelLoopView'));
const ModelApprovalPanel = lazy(() => import('./approvals/ModelApprovalPanel'));
const ModelDependencyPanel = lazy(() => import('./dependencies/ModelDependencyPanel'));
const ModelDriftPanel = lazy(() => import('./drift/ModelDriftPanel'));
const RunProbeAction = lazy(() => import('./evals/RunProbeAction'));
const ModelMonitoring = lazy(() => import('./ModelMonitoring'));
const ModelGovernance = lazy(() => import('./ModelGovernance'));
const ModelLifecycle = lazy(() => import('./ModelLifecycle'));
// ADDED 2026-11-12. `GET /govern/models/decommissions` had ZERO frontend callers while the
// WRITE it reports on has been wired since 2026-11-04 — so a retirement could be recorded
// and never seen. Lazy, and mounted behind the Lifecycle sub-tab, because the read is 73s
// cold and must not sit on an arrival path.
const ModelRetirementRegister = lazy(() => import('./writes/ModelRetirementRegister'));
const ModelOperations = lazy(() => import('./ModelOperations'));
const ModelExplainability = lazy(() => import('./ModelExplainability'));
// The change register, Evidence > Change record. Lazy like every other route-level child:
// it owns one read of its own and nothing else in the module consumes it.
const ModelChangeTimeline = lazy(() => import('./changes/ModelChangeTimeline'));
const BiasFairness = lazy(() => import('./BiasFairness'));
const RagEvaluations = lazy(() => import('./RagEvaluations'));
const DeploymentGate = lazy(() => import('./DeploymentGate'));
// Lazy like every other heavy child here: the stage-4 act is needed on one sub-tab only,
// and it fetches the policy on mount, so a static import would put that read on the
// arrival path of every other section in the module.
const GateThresholdArm = lazy(() => import('./evals/GateThresholdArm'));
const ModelComparison = lazy(() => import('./ModelComparison'));
const RiskScoringCalculator = lazy(() => import('./RiskScoringCalculator'));
const ModelDependencyGraph = lazy(() => import('./ModelDependencyGraph'));
const MRMFrameworkExplorer = lazy(() => import('./MRMFrameworkExplorer'));
const ModelLineageViewer = lazy(() => import('./ModelLineageViewer'));
const HallucinationDetection = lazy(() => import('./HallucinationDetection'));
const AIQualityMonitor = lazy(() => import('./AIQualityMonitor'));
const LlmMonitoringPatterns = lazy(() => import('./LlmMonitoringPatterns'));
const ModelDeprecationExposure = lazy(() => import('./ModelDeprecationExposure'));
// The deny plan, Enforce. Lazy for the same reason as every sibling: it owns one read of
// its own, nothing else consumes it, and that read is fetched on an explicit action rather
// than on mount, so neither its code nor its query is on the arrival path.
const ModelDenyPlanPanel = lazy(() => import('./enforce/ModelDenyPlanPanel'));
const ModelScpPanel = lazy(() => import('./enforce/ModelScpPanel'));
// The DIFFERENCE, as opposed to the two panels above, which plan over a UNION. Lazy and
// fetch-on-action for the same two reasons the deny plan is: its read pays a paginated
// `iam:GetAccountAuthorizationDetails` plus a Logs Insights query that bills per GB
// scanned, so neither its code nor its query belongs on the Enforce tab's arrival path.
const LatentInvokeCapabilityPanel = lazy(() => import('./enforce/LatentInvokeCapabilityPanel'));
// The runtime / cost / telemetry deck, moved OUT of this file on 2026-11-04. It owns
// `useGovernanceAggregator` and `useGuardrailMetrics` now, because it was always their
// only consumer here and the shell was paying ~19 reads to fill four tiles below the
// fold. See that file's docblock for the measurements.
const ModelRuntimeView = lazy(() => import('./models/ModelRuntimeView'));
// The shared section opener. NOT lazy: it is on the arrival path of all six sub-routes, so
// a separate chunk would add a round trip to every one of them for a header.
/* STATIC, not `lazy()`, and the reason is the opposite of the rule above: this one is on
   the landing's ALWAYS path. Every other child here is route-level, so deferring its code
   is a real saving; deferring the dashboard's own headline row would only add a Suspense
   flash to the first paint of the page that always shows it. */
import DashboardKpis from './models/DashboardKpis';
import SpendUnderGovernance from './models/SpendUnderGovernance';
import SectionOpener from './models/SectionOpener';
import { useModelOnboarding } from './models/useModelOnboarding';
import UnifiedGuide, { MODELS_GUIDE } from './UnifiedGuide';
import { LiveDataBadge } from './DataSourceIndicator';
import { RegionCoverageBadge } from './RegionCoverageBadge';
import {
  DataSourceInfo, getPageDataSources, type DataSourceDefinition,
} from './DataSourceInfo';
// The two CUMULATIVE spine counters, imported rather than re-derived.
//
// The findings panel's governance headline and the loop view's drop-off chart must publish
// the same two numbers, and the only structural guarantee of that is one function. A
// second local implementation would agree on the day it was written and is exactly how
// this module came to hold four different ideas of what a model is. If a rename breaks
// this import, that is a compile error rather than a silent divergence.
// ...and ENFORCE_GAP, the one statement of the enforcement gap. The Enforce tab renders it
// verbatim rather than restating it: that const is value-gated in test_model_loop_derive
// (its verdict must NOT match /enforced|closed|complete/), and a re-typed copy here would
// sit outside that gate — which is exactly how a false claim about SR 26-2 reached six
// rendered strings in this repo once already.
// ...and the sunset helpers, because the retirement queue is rendered HERE now. TWO AWS
// DATES AND ONLY ONE IS A DEADLINE: `eol_date` is `modelLifecycle.endOfLifeTime` (the model
// stops serving) and `legacy_at` is `modelLifecycle.legacyTime` (AWS marked it). Measured
// live 2026-11-03 over all 8 LEGACY pairs the gap is 181, 181, 181, 182, 184, 184, 184 and
// 185 days -- no fixed offset, and 183 is not among them, so neither date is derivable from
// the other and a countdown built on the wrong one reads OVERDUE where the truth is "22 days
// left". `sunsetDetail` is the tooltip that names the field each date came from, and
// `isoDay` shape-checks before slicing so a non-date degrades to null instead of printing
// the first ten characters of the word LEGACY.
import {
  INVERSION_CLASS, SUNSET_NOT_PUBLISHED, approvedCount, inProductionCount, isoDay,
  sunsetDetail, ENFORCE_GAP,
} from './loop/modelLoopDerive';
import {
  CANNOT_TELL, ROW_COUNT_MISMATCH, approvalCoversProduction, attentionItems, attentionTally,
  clearedNotInProduction, disclosures, degradedReads, formatInversion, gateCoverageLine,
  headlineAct, qualityPercent,
  type AttentionAct, type AttentionItem, type AttentionTarget,
} from './onboarding/modelOnboardingDerive';
import useGovernModels from './useGovernModels';
import GovernTabs, { type GovernTab } from './GovernTabs';
import {
  governModelsApi,
  // `governModelOnboardingApi` is deliberately NOT imported here. The model-list read
  // belongs to `models/useModelOnboarding.ts`, which de-duplicates it across the
  // dashboard's three consumers; an import sitting here unused is the next author's
  // shortcut back to three parallel copies of a 40-second call.
  // `test_model_sub_route_ia` counts the call sites in this file and requires zero.
  type AwsInferenceProfilesResponse, type AwsPromptRoutersResponse,
  // `AwsModelOnboardingResponse` dropped 2026-11-10: the findings card gets the response
  // through `useModelOnboarding`, which declares its own return type, so the shell no
  // longer names the shape. The ROW type is still used, for the derives' signatures.
  type AwsModelOnboardingRow,
} from '../../api/client';
import { Icon } from './icons';
import CoreBadge from './CoreBadge';
import { lifecycleBucket } from './modelLifecycleStatus';
import {
  EVAL_SUB_TAB_PARAM, evalSubTabParam, resolveEvalSubTab,
  type EvalSubTabId,
} from './deploymentGateData';

// ───────────────────────── THE TAB IA, IN LIFECYCLE ORDER ─────────────────────────
//
// What moved on 2026-11-03, and why each move was earned rather than tidy:
//
//   overview  = pipeline + dashboard. TWO tabs were competing to be the front door and
//               both drew the model spine, which is how the module came to publish the
//               same five rungs as two different sets of numbers (see the long note on
//               the overview panel). One front door, one spine.
//   inventory = registry, MINUS the approval panel that was sitting on top of it.
//   evaluate  = evaluations.
//   approve   = NEW TAB. The approval surface (`ModelApprovalPanel`) was a panel above
//               the Registry table, where nobody navigates for it — while the spine
//               reports that NO model in the estate carries an approval. See the
//               ApproveTab docblock for that claim's provenance, which is CONTESTED
//               between two dated readings; either reading is too important to be a
//               sub-heading of somebody else's table.
//   operate   = availability + operations. Availability & routing is where a model RUNS;
//               monitoring is how it is running. One stage, one tab.
//   enforce   = NEW TAB. Six stages observe. The seventh is the only one that would
//               PREVENT anything, and it is BUILT AND REFUSING (corrected 2026-11-11; this
//               line read "and it is not built", which the module's own ACT lens
//               contradicted by declaring iam:PutRolePolicy for the same stage).
//               `ENFORCE_GAP` states it once already, as the last panel of the loop view —
//               which reads as a footnote. It gets a tab so the gap is as navigable as the
//               things that do exist.
//   evidence  = explainability + compliance. Both are the record you show an auditor.
//
// RENAMING A TAB ID SILENTLY BREAKS EVERY LINK TO IT. None of these renames is naked:
// TAB_ALIASES below maps every old id forward, and `resolveModelTab` applies it when
// `?tab=` is read. Eleven files outside this module deep-link the old ids.

// SPLIT 2026-11-10, at the user's request: "i also think we need a dashboard in the
// module, and model pipline can be its own tab". `overview` was doing two jobs for two
// different readers - an executive summary ("what needs attention") and the seven-stage
// operational pipeline with a write on nearly every stage. Those are different questions,
// and merging them is what made the page hard to read.
//
// NEITHER NAME IS NEW TO THE URL CONTRACT. `pipeline` and `dashboard` were ALREADY
// aliases pointing at `overview`, so both links were live before this change; they are
// real ids now and `overview` became the alias, which keeps every existing deep link
// working in the direction the alias map was built for. Eleven files outside this module
// deep-link the old ids.
export const MODEL_TABS = [
  'dashboard', 'pipeline', 'inventory', 'evaluate', 'approve', 'operate', 'enforce',
  'evidence',
] as const;

export type ModelTabId = (typeof MODEL_TABS)[number];

/**
 * Served when `?tab=` is absent, and the fallback for a token that matches nothing.
 *
 * In a WRITTEN url the default is expressed as the ABSENCE of the param — the same
 * contract `?sub=` follows — so `changeTab` deletes `tab` rather than writing `overview`.
 */
export const TAB_DEFAULT: ModelTabId = 'dashboard';

// ── sub-tab registries. ONE `?sub=` param, three namespaces, one per owning tab ──
//
// The param name is imported rather than restated so a rename in the eval registry cannot
// leave this file writing a param nobody reads.
const SUB_PARAM = EVAL_SUB_TAB_PARAM;

// Aliased to the sub-tab registry so the two cannot drift: adding a sub-tab here without
// adding it to EVAL_SUB_TABS (which owns the URL contract) stops compiling.
type EvalSubTab = EvalSubTabId;

/**
 * `dependencies` was added 2026-11-04, and it is a COST decision rather than an IA one.
 *
 * `ModelDependencyPanel` used to mount UNCONDITIONALLY above this strip, so every arrival
 * at the Operate section paid `GET /govern/model-dependencies` — measured 13.8s on a warm
 * arrival and 213s cold (`loop/useModelControlLoop.ts:26`), the single most expensive read
 * in the module. The house rule for a sub-route is that its DEFAULT view is its cheapest
 * read; a panel that expensive cannot be on the arrival path of a section whose default is
 * monitoring. It is now addressable at `?tab=operate&sub=dependencies` and reached from the
 * strip, which costs one click and removes the read from six of the seven sub-tabs.
 */
export const OPS_SUB_TABS = [
  'availability', 'monitoring', 'dependencies', 'hallucination', 'quality', 'patterns',
  'operations', 'tools',
] as const;
export type OpsSubTab = (typeof OPS_SUB_TABS)[number];

/**
 * `monitoring`, NOT `availability`, and the reason is a deep link rather than a preference.
 *
 * Three files outside this module link to `?tab=operations` — GovernanceCommandCenter,
 * RagEvaluations and safetyData (twice) — and their link TEXT is "Hallucination Detection"
 * and "Model Monitoring (drift)". `operations` now aliases to `operate` carrying no `sub`,
 * so whatever this constant says is what those four links land on. Monitoring is what they
 * landed on before the merge, so monitoring is what they land on after it.
 */
export const OPS_SUB_TAB_DEFAULT: OpsSubTab = 'monitoring';

/**
 * `changes` was added 2026-11-04 and it belongs HERE rather than on its own tab.
 *
 * Evidence is defined above as "the record you show an auditor", and the module's own
 * guide already places the decommission register in this section — "including models
 * retired deliberately, which stay on the record rather than vanishing from the
 * population" (UnifiedGuide.tsx:549). A change register is that same artefact extended
 * through time, so it sits beside it instead of competing with the loop's seven stages for
 * a place in the top-level bar. It is LAST in the strip because the other four are
 * per-model or per-estate current state and this one is history.
 */
export const EVIDENCE_SUB_TABS = [
  'explainability', 'bias', 'governance', 'lifecycle', 'changes',
] as const;
export type EvidenceSubTab = (typeof EVIDENCE_SUB_TABS)[number];

/**
 * `explainability` for the same reason: four files link to `?tab=explainability`
 * (BiasFairness, safetyCaseData, safetyData twice) and that tab's own default sub-tab was
 * Explainability. The alias therefore carries no `sub` and this constant preserves the
 * landing.
 */
export const EVIDENCE_SUB_TAB_DEFAULT: EvidenceSubTab = 'explainability';

export function isOpsSubTabId(raw: string | null | undefined): raw is OpsSubTab {
  return typeof raw === 'string' && (OPS_SUB_TABS as readonly string[]).includes(raw);
}
export function resolveOpsSubTab(raw: string | null | undefined): OpsSubTab {
  return isOpsSubTabId(raw) ? raw : OPS_SUB_TAB_DEFAULT;
}
export function opsSubTabParam(id: OpsSubTab): string | null {
  return id === OPS_SUB_TAB_DEFAULT ? null : id;
}

export function isEvidenceSubTabId(raw: string | null | undefined): raw is EvidenceSubTab {
  return typeof raw === 'string' && (EVIDENCE_SUB_TABS as readonly string[]).includes(raw);
}
export function resolveEvidenceSubTab(raw: string | null | undefined): EvidenceSubTab {
  return isEvidenceSubTabId(raw) ? raw : EVIDENCE_SUB_TAB_DEFAULT;
}
export function evidenceSubTabParam(id: EvidenceSubTab): string | null {
  return id === EVIDENCE_SUB_TAB_DEFAULT ? null : id;
}

/**
 * Where an alias points. A DISCRIMINATED union, not `{ tab: ModelTabId; sub?: string }`,
 * so an alias cannot name a sub-tab its target tab does not own: `{ tab: 'operate', sub:
 * 'bias' }` is a compile error rather than a dead link that resolves to a default.
 */
export type TabTarget =
  | { tab: 'dashboard' }
  | { tab: 'pipeline' }
  | { tab: 'inventory' }
  | { tab: 'approve' }
  | { tab: 'enforce' }
  | { tab: 'evaluate'; sub?: EvalSubTab }
  | { tab: 'operate'; sub?: OpsSubTab }
  | { tab: 'evidence'; sub?: EvidenceSubTab };

/**
 * THE DEEP-LINK CONTRACT. Old id -> where it now lives.
 *
 * METHOD, because the count changed twice while this was being written: measured
 * 2026-11-03 with `grep -rE '/govern/models\?tab=([a-z-]+)(&sub=([a-z-]+))?'` over
 * `frontend/src` — by URL SHAPE, not by searching for the ids that had been reported. The
 * shape grep found five call sites a targeted one missed. SIXTEEN call sites in eleven
 * files, none of them edited; this map is the only thing pointing them anywhere:
 *
 *   ?tab=evaluations      AgentCoreEvaluations.tsx:191, HallucinationDetection.tsx:451,
 *                         UnifiedGuide.tsx:1137   (+ deploymentGateData.ts:78 documents
 *                         `?tab=evaluations&sub=gate` as THE addressable form)
 *   ?tab=explainability   BiasFairness.tsx:69, safetyCaseData.ts:209,
 *                         safetyData.ts:43, safetyData.ts:49
 *   ?tab=operations       GovernanceCommandCenter.tsx:744, RagEvaluations.tsx:255,
 *                         safetyData.ts:87, safetyData.ts:89
 *
 * ...and five that were ALREADY BROKEN before this change, which is what the sub-tab
 * section below repairs rather than preserves. Each had been silently landing on the old
 * `dashboard` default, under link text promising somewhere specific:
 *
 *   ?tab=bias             ModelExplainability.tsx:57 ("has its own tab →"),
 *                         ComplianceGapGuidance.tsx:285 ("Bias & Fairness")
 *   ?tab=monitoring       ModelExplainability.tsx:448 ("Monitoring"),
 *                         safetyCaseData.ts:167 ("Grounding / hallucination monitoring")
 *   ?tab=gate             FrontierThresholds.tsx:175 — the one `deploymentGateData.ts:77`
 *                         had already measured and written down as landing on the Dashboard
 *
 * `registry`, `dashboard`, `pipeline` and `availability` have no inbound link anywhere in
 * the tree. They are mapped anyway, because a bookmark is not grep-able.
 *
 * Keep the `as const satisfies` form. A `Record<string, TabTarget>` ANNOTATION widens the
 * keys to `string` and the `keyof typeof` lookup below stops being a gate — the same trap
 * documented on `CORE_MODULES` in CoreBadge.tsx. Duplicate keys are a compile error in an
 * object literal, which is how "an alias may not shadow a canonical tab id or another
 * alias" is enforced for free.
 */
export const TAB_ALIASES = {
  // ── renamed tabs. These are the ones with inbound links. ──
  // `overview` IS THE ALIAS NOW. It was the tab id until 2026-11-10 and is deep-linked
  // from eleven files outside this module, so it maps forward to the executive half -
  // which is what a reader following an old "overview" link is looking for.
  //
  // `pipeline` and `dashboard` are GONE FROM THIS MAP because they are real ids now.
  // Leaving them here would be an alias shadowing a tab of the same name, and
  // `resolveModelTab` checks MODEL_TABS first - so the entry would be dead code that
  // reads as the live contract.
  overview: { tab: 'dashboard' },
  registry: { tab: 'inventory' },
  evaluations: { tab: 'evaluate' },
  availability: { tab: 'operate', sub: 'availability' },
  operations: { tab: 'operate' },
  explainability: { tab: 'evidence' },
  compliance: { tab: 'evidence', sub: 'governance' },

  // ── sub-tab shortcuts, which fix FOUR already-dead buttons rather than preserving
  //    anything. `changeTab` dropped an id it did not recognise and returned silently, so
  //    `onNavigateTab('monitoring')` (ModelExplainability.tsx:447) and
  //    `onNavigateTab('gate')` (RagEvaluations.tsx:252) did nothing at all when clicked,
  //    and the comment on the gate test named `('lifecycle')`, `('governance')`, `('rag')`
  //    and `('bias')` as the same defect. They also repair the five inbound `?tab=` links
  //    listed above. Resolving a sub-tab id to its owning tab costs one line each and
  //    makes every one of them land.
  //
  //    A SIXTH dead button is fixed not by this map but by `changeTab` writing `sub`:
  //    DeploymentGate.tsx:534's "Model Evaluations →" calls `onNavigateTab('evaluations')`
  //    FROM the gate sub-tab, and the old `changeTab` touched only `tab` — so `?sub=gate`
  //    survived, the sync effect put the sub-tab straight back, and the button was a no-op.
  //
  //    `operations` is deliberately absent here: it is a renamed TAB above AND an ops
  //    sub-tab id, and the inbound-link contract wins the collision. ──
  'model-evals': { tab: 'evaluate' },
  rag: { tab: 'evaluate', sub: 'rag' },
  gate: { tab: 'evaluate', sub: 'gate' },
  bias: { tab: 'evidence', sub: 'bias' },
  governance: { tab: 'evidence', sub: 'governance' },
  lifecycle: { tab: 'evidence', sub: 'lifecycle' },
  monitoring: { tab: 'operate', sub: 'monitoring' },
  hallucination: { tab: 'operate', sub: 'hallucination' },
  quality: { tab: 'operate', sub: 'quality' },
  patterns: { tab: 'operate', sub: 'patterns' },
  tools: { tab: 'operate', sub: 'tools' },
} as const satisfies Record<string, TabTarget>;

export type TabAliasId = keyof typeof TAB_ALIASES;

/** Every id `?tab=` accepts: the seven canonical ones plus every alias. */
export const ROUTABLE_TAB_IDS: readonly string[] = [
  ...MODEL_TABS, ...Object.keys(TAB_ALIASES),
];

export interface TabResolution {
  /** The tab that will render. Never null: an unknown token falls back to the default. */
  tab: ModelTabId;
  /** The `?sub=` the url should carry. `null` means "the owning tab's default". */
  sub: string | null;
  /** The old id this arrived as, when it arrived as one. */
  aliasedFrom: string | null;
  /**
   * The token that matched nothing, verbatim and with its original casing.
   *
   * Non-null means the reader MUST be told. The precedent is one layer down in
   * `dossier/modelListDerive.ts` `presetForStage` / `StagePreset.unrecognizedStage`:
   * `?stage=gated` rendered all 134 rows captioned "All models" under a url still
   * claiming a filter. Falling back is right; falling back quietly is the defect.
   */
  unrecognized: string | null;
  /** True when the address bar does not already say what is being rendered. */
  rewrite: boolean;
}

/**
 * Resolve `?tab=` (and the `?sub=` beside it) to the tab actually rendered.
 *
 * REWRITE POLICY, and the two halves differ on purpose:
 *
 *   an ALIAS is REWRITTEN. `?tab=evaluations` becomes `?tab=evaluate`. The old and new ids
 *   are synonyms, so nothing is lost by canonicalising, the address bar stops disagreeing
 *   with the tab label the reader is looking at, and a copied url propagates the new id —
 *   so this map's job shrinks instead of growing. Written with `replace: true`, so Back
 *   still goes where the reader came from rather than to the pre-rewrite url.
 *
 *   an UNRECOGNISED token is SERVED AS IS and announced on screen. Rewriting it would
 *   delete the evidence from the one place the reader can inspect it, and `presetForStage`
 *   set the precedent one layer down: keep the token, say the filter was not applied.
 *
 * `sub` from the URL BEATS the alias's own `sub`, which is what keeps
 * `?tab=evaluations&sub=gate` landing on the Deployment Gate — the form
 * `deploymentGateData.ts:78` publishes as the addressable one.
 */
export function resolveModelTab(
  raw: string | null | undefined,
  subFromUrl: string | null | undefined,
): TabResolution {
  const sub = typeof subFromUrl === 'string' && subFromUrl.length > 0 ? subFromUrl : null;
  if (raw === null || raw === undefined || raw.trim() === '') {
    return { tab: TAB_DEFAULT, sub, aliasedFrom: null, unrecognized: null, rewrite: false };
  }
  const key = raw.trim().toLowerCase();
  if ((MODEL_TABS as readonly string[]).includes(key)) {
    // A padded or differently-cased spelling of a real id is still canonicalised, so
    // `?tab=Evaluate` does not sit in the bar looking like a different contract.
    return {
      tab: key as ModelTabId, sub, aliasedFrom: null, unrecognized: null, rewrite: key !== raw,
    };
  }
  if (Object.prototype.hasOwnProperty.call(TAB_ALIASES, key)) {
    const target: TabTarget = TAB_ALIASES[key as TabAliasId];
    const aliasSub = 'sub' in target ? target.sub ?? null : null;
    return {
      tab: target.tab, sub: sub ?? aliasSub, aliasedFrom: raw, unrecognized: null, rewrite: true,
    };
  }
  return { tab: TAB_DEFAULT, sub, aliasedFrom: null, unrecognized: raw, rewrite: false };
}

/*
 * `setTabParam` WAS HERE AND IS DELETED, 2026-11-10, with its docblock quoted because the
 * contract it stated still matters:
 *
 *   "Write `tab`, expressing the default as the ABSENCE of the param. One function so the
 *    'default means absent' contract is stated once. Three call sites each re-deriving it
 *    is how `?tab=dashboard` and `` (no param) came to be two spellings of the same tab
 *    with no single place saying so."
 *
 * All three call sites were the landing's drill handlers, and the drill is a cross-ROUTE
 * navigation now rather than a param write — the path carries the destination, so there is
 * no `?tab=` to get right. `tabHop` still owns the "default means absent" contract for the
 * one direction that still writes a url, and `resolveModelTab` owns it for reads.
 *
 * Deleted rather than left unused: an unused writer of the param this module spent a week
 * making single-source is the next author's shortcut back to two spellings.
 */

/** Write `sub`, where `null` means "the owning tab's default" and is therefore absence. */
function setSubParam(params: URLSearchParams, sub: string | null): void {
  if (sub === null) params.delete(SUB_PARAM);
  else params.set(SUB_PARAM, sub);
}

const TABS: (GovernTab & { id: ModelTabId })[] = [
  // "plus live inventory and KPIs" until 2026-11-04, which stopped being true the moment
  // the runtime deck moved to its own route. The overview is the loop and its exceptions;
  // the deck is the strip's second view.
  { id: 'dashboard', label: 'Dashboard', description: 'How model governance is doing: the findings that need attention, each with the act that answers it', icon: <Icon name="chart-bar" /> },
  { id: 'pipeline', label: 'Pipeline', description: 'The seven stages end to end, what each one measured, and the act on each. Runtime and cost are one click on from here', icon: <Icon name="arrow-path" /> },
  { id: 'inventory', label: 'Inventory', description: 'Every model, its risk tier and its owner', icon: <Icon name="cube" /> },
  { id: 'evaluate', label: 'Evaluate', description: 'Submit, score and gate: model & RAG evals, deployment gate', icon: <Icon name="beaker" /> },
  { id: 'approve', label: 'Approve', description: 'The approval decision: policy, queue and coverage', icon: <Icon name="check-badge" /> },
  { id: 'operate', label: 'Operate', description: 'Availability & routing, monitoring, dependencies, tools', icon: <Icon name="bolt" /> },
  // "built, refusing, nothing attached" until 2026-11-12. Two of those three words were
  // false by then: `iam:PutRolePolicy` reached nine roles on 2026-11-11 and was reverted,
  // so the arm does not refuse and the policy was certainly built. Only "nothing attached"
  // survived, and it is live state rather than a property of the tab.
  //
  // The replacement asserts no state at all, which is the rule `APPLY_ARM_CLAIM` already
  // states in modelDenyPlanDerive.ts: "A constant asserting 'it is refusing now' would be a
  // hardcoded claim about a value that can change." A tab description is the most static
  // string in the module and the least able to keep such a claim true.
  { id: 'enforce', label: 'Enforce', description: 'Preventing an unapproved model from being invoked: the IAM Deny plan, its blast radius, and the control that attaches it', icon: <Icon name="shield-exclamation" /> },
  { id: 'evidence', label: 'Evidence', description: 'Explainability, bias, governance and lifecycle records', icon: <Icon name="document-check" /> },
];

/** Tabs that render the shared model pill. */
const MODEL_CONTEXT_TABS: ModelTabId[] = ['evaluate', 'evidence'];

// ═══════════════ THE ROUTE TABLE, and the only copy of it anywhere ═══════════════

/**
 * Every literal path segment under `/govern/models`, mapped to the TAB it highlights.
 *
 * One source for three things, which is the point: the `<Route>` list in `App.tsx`, the
 * tab the bar marks `aria-current` on each sub-route, and `modelHref`. A second
 * hand-written copy of any of them is how a restructure strands a link — the failure this
 * module's `TAB_ALIASES` already exists to prevent one layer up.
 *
 * SEVEN of the eight keys ARE tab ids. The eighth is `runtime`, which maps to `pipeline`
 * rather than being a ninth section:
 *
 *   · runtime telemetry is what you look at AFTER the governance question, which is the
 *     argument its own code made before it moved out of this file;
 *   · and it belongs to the PIPELINE half rather than the dashboard half. Re-pointed from
 *     `overview` to `pipeline` on 2026-11-10 when the two split: the dashboard answers
 *     "how is model governance doing", and a 1,188px runtime deck is not that.
 *
 * `dashboard` is the DEFAULT tab, so it has no path segment here - `pathOfTab` renders the
 * default as the bare `/govern/models`, the same contract `?sub=` follows for its own
 * default. A `dashboard:` key here would create a second URL for one page.
 *
 * Keep the `as const satisfies` form. A `Record<string, ModelTabId>` ANNOTATION widens the
 * keys to `string` and every `keyof typeof` lookup below stops being a gate — the trap
 * documented on `CORE_MODULES` in CoreBadge.tsx and on `TAB_ALIASES` above.
 */
export const MODEL_ROUTE_VIEWS = {
  pipeline: 'pipeline',
  inventory: 'inventory',
  evaluate: 'evaluate',
  approve: 'approve',
  operate: 'operate',
  enforce: 'enforce',
  evidence: 'evidence',
  runtime: 'pipeline',
} as const satisfies Record<string, ModelTabId>;

/** A literal path segment under `/govern/models`. */
export type ModelRouteView = keyof typeof MODEL_ROUTE_VIEWS;

/** The path for a section. `overview` is the bare landing, never `/overview`. */
function pathOfTab(tab: ModelTabId): string {
  return tab === TAB_DEFAULT ? '/govern/models' : `/govern/models/${tab}`;
}

/**
 * THE CANONICAL URL for any view in this module.
 *
 * Every redirect, tab click and in-module link goes through here, for the reason
 * `OperationsLanding.hubHref` gives: moving a view cannot silently strand a link if there
 * is no second place where the view -> path mapping is written down.
 */
export function modelHref(
  view: ModelTabId | ModelRouteView,
  sub: string | null = null,
): string {
  const path = view === 'runtime' ? '/govern/models/runtime' : pathOfTab(view as ModelTabId);
  return sub === null || sub === '' ? path : `${path}?${SUB_PARAM}=${encodeURIComponent(sub)}`;
}

/**
 * Where a `?tab=` on the WRONG url should go, with every other param carried along.
 *
 * Built FROM the current params rather than from scratch, which is what keeps `&stage=`,
 * `&model=` and anything a future caller adds intact across the hop — the same guarantee
 * the canonicalising effect used to provide when `?tab=` was the only addressing scheme.
 *
 * DROPPING `tab` IS WHAT MAKES THE HOP TERMINATE, and that is why this function is
 * exported: it is the one piece of the redirect that can loop, and a loop here is an
 * unresponsive page rather than a wrong number. `test_model_sub_route_ia` asserts the
 * output carries no `tab=` and that a second pass over the result wants no further hop.
 */
export function tabHop(params: URLSearchParams, target: TabResolution): string {
  const next = new URLSearchParams(params);
  next.delete('tab');
  setSubParam(next, target.sub);
  const query = next.toString();
  const path = pathOfTab(target.tab);
  return query === '' ? path : `${path}?${query}`;
}

/**
 * The one way to change section, from the tab bar or from any child's `onNavigateTab`.
 *
 * A real NAVIGATION, not a state flip: the previous section unmounts, so only the active
 * section's reads ever fire. `OperationsLanding.tsx:849-854` records why that is
 * load-bearing rather than stylistic — rendering every section and hiding all but one with
 * CSS would make every reader pay every read, and one slow read poisons every later click
 * in the module through threadpool saturation.
 *
 * An id that matches neither a tab nor an alias is still DROPPED for a programmatic
 * caller: there is no reader to tell, and navigating somewhere arbitrary is worse than not
 * moving. The `?tab=` path is the one that announces itself, via UnrecognizedTabNotice.
 *
 * `sub` IS FORWARDED, ADDED 2026-11-04 AND LOAD-BEARING RATHER THAN DECORATIVE. The
 * attention card's acts name a DESTINATION (`AttentionTarget`) and one arm of that type is
 * `{ to: 'section', section, sub }`. Before this it read `resolveModelTab(tabId, null)`,
 * which would have accepted a sub-tab from a caller and thrown it on the floor — a silent
 * drop, which is the failure mode this module spends most of its gates preventing. Every
 * existing caller passes one argument and gets `null`, i.e. the previous behaviour exactly.
 */
function useChangeTab(): (tabId: string, sub?: string | null, scope?: string | null) => void {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  return (tabId: string, sub?: string | null, scope?: string | null) => {
    const target = resolveModelTab(tabId, sub ?? null);
    if (target.unrecognized !== null) return;
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    // SCOPE IS SET OR CLEARED ON EVERY HOP, never merely preserved. A scope names rows of
    // ONE finding; carrying one section scope onto another would hand that section a
    // would hand that section a filter for a question it is not answering, and the reader
    // would see a short list with no idea why. An unscoped tab click therefore DELETES it,
    // which is the same reasoning the `sub` line below already applies to its own param.
    if (scope === null || scope === undefined || scope === '') next.delete('scope');
    else next.set('scope', scope);
    // `sub` is CLEARED unless the alias named one. The param is shared by three
    // namespaces, so carrying `sub=gate` from Evaluate onto Operate would hand that tab a
    // token it cannot read; clearing it means each section opens on its own default.
    setSubParam(next, target.sub);
    // A deliberate move to the overview lands on the FRONT DOOR, level 1. The drill
    // levels are entered by `selectStage` / `selectPipelineModel`, which write these
    // params directly, or by a deep link — neither comes through here.
    if (target.tab === TAB_DEFAULT) {
      next.delete('stage');
      next.delete('model');
    }
    const query = next.toString();
    const path = pathOfTab(target.tab);
    navigate(query === '' ? path : `${path}?${query}`);
  };
}

// ─────────────────────────── Shared page chrome ───────────────────────────

/**
 * Header, badges and the seven-wide tab bar — written once and rendered by both the
 * landing and every sub-route, so the two cannot drift into two different headers.
 *
 * `section` is null on the landing and the section's label on a sub-route, where it reads
 * `Model Management / Evaluate` with a back arrow, matching the hub header the AI Ops
 * workspaces use.
 */
function ModelPageHeader({
  activeTab, section, onTabChange,
}: {
  activeTab: ModelTabId;
  section: string | null;
  onTabChange: (tabId: string) => void;
}) {
  return (
    <>
      <Link
        to={section === null ? '/govern' : modelHref(TAB_DEFAULT)}
        className="text-sm text-slate-400 hover:text-slate-600 transition-colors font-medium"
      >
        {section === null ? '← Govern' : '← Model Management'}
      </Link>

      <div className="flex items-end justify-between mt-3 mb-6">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-3xl font-semibold text-slate-900 tracking-tight">
              Model Management
              {section !== null && (
                <>
                  <span className="text-slate-300 font-normal mx-2">/</span>
                  <span className="text-slate-500 font-normal">{section}</span>
                </>
              )}
            </h1>
            <CoreBadge module="models" />
            {/* No module-level data badge, deliberately — same treatment as the AI Ops
              * and FinOps hub headers.
              *
              * This was an UNCONDITIONAL MockDataBadge naming the very APIs that are
              * live: Bedrock ListFoundationModels backs the catalog, and two headers on
              * this same screen read "LIVE · FROM YOUR AWS ACCOUNT". So the page's
              * top-level pill flatly contradicted the surfaces below it, and did so
              * permanently — there was no state in which it cleared.
              *
              * Flipping it to Live would be the same error inverted: these sections read
              * the Bedrock catalog, model evaluations, CloudWatch runtime metrics and
              * seeded explainability records, which are independently live or seeded.
              * Each section badges its own sources, so liveness is stated where it can be
              * stated accurately rather than aggregated into one untrue pill. */}
            <span
              className="text-[10px] text-slate-500 px-2 py-1 rounded-full bg-slate-100 border border-slate-200"
              title="Data provenance is reported per section, because these surfaces read different sources — the Bedrock foundation-model catalog, Bedrock evaluations, CloudWatch runtime metrics and the control-plane metadata store — and are independently live or seeded. A single badge here would over-claim or under-claim most of them."
            >
              Source varies by section
            </span>
          </div>
          {/* SIX WORDS. The page's own description used to be a 20-word paragraph
              restating the tab bar immediately beneath it ("registry and approvals, live
              evaluations, monitoring, and explainability across the model lifecycle"), and
              every one of those nouns is a tab label on the next line. A description that
              repeats the navigation is not orientation. */}
          <p className="text-slate-500 mt-1 text-sm">
            Every model, from onboarding to enforcement.
          </p>
        </div>
      </div>

      {/* The section bar, in lifecycle order. See MODEL_TABS.
          Each button NAVIGATES (see useChangeTab) — these are routes, not hidden panels. */}
      <GovernTabs
        tabs={TABS}
        activeTab={activeTab}
        onTabChange={onTabChange}
        ariaLabel="Model Management sections"
        enableKeyboardNav
      />
    </>
  );
}

/** The two views of the overview, as links. The default is by construction the cheapest. */
function OverviewViewStrip({ active }: { active: 'loop' | 'runtime' }) {
  return (
    <div
      role="tablist"
      aria-label="Overview views"
      className="flex gap-1 p-1 bg-slate-100/60 rounded-lg w-fit"
    >
      {([
        {
          id: 'loop' as const,
          label: 'Pipeline',
          to: modelHref(TAB_DEFAULT),
          hint: 'The seven stages and their exceptions. One read: GET /govern/models/onboarding.',
        },
        {
          id: 'runtime' as const,
          label: 'Runtime & cost',
          to: modelHref('runtime'),
          hint: 'Invocations, error rate, interventions, model cost, anomalies and deployed inventory. Five AWS reads plus the platform aggregator, which is why it is a click away rather than stacked under the pipeline.',
        },
      ]).map((v) => (
        <Link
          key={v.id}
          to={v.to}
          role="tab"
          aria-selected={v.id === active}
          aria-current={v.id === active ? 'page' : undefined}
          title={v.hint}
          className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${
            v.id === active
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-500 hover:text-slate-700 hover:bg-white/50'
          }`}
        >
          {v.label}
        </Link>
      ))}
    </div>
  );
}

/** Skeleton for a lazy section, so a route change is not a blank page. */
function ViewSkeleton() {
  return (
    <div className="animate-pulse space-y-4">
      <div className="h-8 w-64 bg-slate-200/70 rounded-lg" />
      <div className="h-48 bg-slate-200/60 rounded-xl" />
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="h-32 bg-slate-200/50 rounded-xl" />
        <div className="h-32 bg-slate-200/50 rounded-xl lg:col-span-2" />
      </div>
    </div>
  );
}

// ─────────────────── `/govern/models` — the overview landing ───────────────────

/**
 * THE FRONT DOOR. The loop, then its exceptions, then how the numbers were collected.
 *
 * It opens on THREE cards and one read of its own. What used to be stacked below them —
 * the 1,188px runtime deck, the four Deployed Inventory tiles, the analysis-tool strip and
 * the two platform hooks that filled them — is one click away at `/govern/models/runtime`.
 *
 * The three drill levels survive intact and are still URL-addressable: `?stage=` lists one
 * rung's models, `?model=` opens one model's dossier, and they render INSTEAD of level 1
 * rather than beside it. Precedence is MODEL > STAGE > LEVEL 1, deliberately: a `?model=`
 * link shared with someone must open that model regardless of whatever `?stage=` happens
 * to be in the url, so the deepest level wins. `selectStage` clears `?model=` for exactly
 * that reason.
 *
 * `pipelineModelId` is deliberately SEPARATE from the model pill's `selectedModelId` on
 * the sub-routes, and this is not duplication. That one validates against `MODELS`, the
 * illustrative list, so a canonical id off the spine (`anthropic.claude-sonnet-5`) fails
 * `MODELS.some(...)` and silently falls back to MODELS[0] — a deep link to a real model
 * would have opened the dossier for a different, fake one. The overview's population is
 * the spine's rows, which this component does not hold, so the id is passed through
 * UNVALIDATED and the dossier itself reports an id it cannot find.
 *
 * DO NOT RE-ADD A FUNNEL HERE. `ModelLoopView` draws the five rungs CUMULATIVELY (how many
 * models ever reached each one); `funnel.by_stage` is DISJOINT (each model counted once, at
 * its furthest rung). Both readings are correct and they are different numbers under
 * identical labels — measured at 12:40 on 2026-11-03 from `GET
 * /api/v1/govern/models/onboarding`, 134 / 25 / 20 / 0 / 9 against 106 / 2 / 17 / 0 / 9,
 * three of five rungs contradicting each other on one screen.
 */
export default function ModelManagement() {
  /**
   * `searchParams` is READ-ONLY here, which is the shape of this component now.
   *
   * It destructured the setter too, for the three drill handlers that wrote `?stage=` and
   * `?model=`. Those moved to the pipeline route with the levels they addressed, so this
   * component writes no params at all: it resolves the url, redirects if it must, and
   * renders. `navigate` is for the two cross-ROUTE drills, which change the path.
   */
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const changeTab = useChangeTab();

  const tabFromUrl = searchParams.get('tab');
  const subFromUrl = searchParams.get(SUB_PARAM);

  // One resolution, consumed by the hop below and by the notice, so the two cannot
  // disagree about which section the url asked for.
  const resolution = useMemo(
    () => resolveModelTab(tabFromUrl, subFromUrl),
    [tabFromUrl, subFromUrl],
  );

  const stageFromUrl = searchParams.get('stage');
  const pipelineModelId = searchParams.get('model');

  /* ── THE LANDING STILL FETCHES NOTHING, AND THAT SURVIVED THE DASHBOARD REBUILD ────────
     The dashboard gained two more consumers of the model list on 2026-11-10, and my first
     attempt lifted the fetch to here so there would be one read instead of three. Two
     assertions in `test_model_sub_route_ia` rejected it — no `useState`, no `useEffect` and
     no `govern*Api` in this block — and they were right: the landing fetching on behalf of
     its children means a card can render a number whose provenance it never saw.

     `models/useModelOnboarding.ts` gives both properties instead. Each card calls it and
     badges its own `live`/`source`/`note`; the hook de-duplicates the request while it is
     in flight, so three mounts in one commit issue ONE call. See its docblock. */

  /**
   * ══════════════════════════════════════════════════════════════════════════════════════
   * THE DRILL-DOWN LEVELS MOVED TO `/govern/models/pipeline` ON 2026-11-10. ONE READER NOW.
   * ══════════════════════════════════════════════════════════════════════════════════════
   *
   * This landing used to be the ONLY place `?stage=` and `?model=` were read, which made
   * the Dashboard/Pipeline split leave the module with a genuine wart: clicking stage 4 on
   * the Pipeline rail threw the reader onto the DASHBOARD's url to see that stage's models.
   *
   * The two wrong fixes, both tried and both recorded here so the third person does not try
   * them again:
   *   · Re-point `stageHref` at `/govern/models/pipeline` and change nothing else. The
   *     param then arrives at a route with no reader, so the list silently does not filter
   *     — "All models" under a url still claiming a stage, which is exactly the `?stage=
   *     gated` defect this module already fixed once. An IA gate caught it by measuring
   *     that `searchParams.get('stage')` occurred exactly once in the file.
   *   · Read the param in BOTH places. Two readers of one param is how they drift, and the
   *     reader that is wrong is the one nobody is looking at.
   *
   * So the levels moved, and this is now a REDIRECT rather than a reader. `?stage=` or
   * `?model=` on the dashboard url is forwarded to the pipeline route with every param
   * carried, `replace` so Back goes where the reader came from rather than bouncing off
   * the redirect. Sixteen inbound links and every bookmark still land.
   *
   * IT CANNOT LOOP, which is the one failure here that would be an unresponsive page
   * rather than a wrong number: the target path is `/govern/models/pipeline`, served by
   * `ModelWorkspace` and not by this component, so the redirect fires at most once. Pinned
   * in `test_model_sub_route_ia`.
   */
  const drilling = stageFromUrl !== null || pipelineModelId !== null;

  /**
   * The dashboard's two drill acts, now CROSS-ROUTE navigations rather than param writes.
   *
   * They used to be `setSearchParams` calls, which was right while this route held the
   * drill levels. Now they must change the PATH, and that is the same distinction this
   * file already records for `stageHref`: a param write from a route that does not read
   * the param changes the address bar and nothing else, which is worse than a dead button
   * because it looks like it worked.
   *
   * Built through `modelHref('pipeline')` rather than a literal path, so the one place
   * that knows a tab's url stays the one place. Both are plain reads — A URL MAY
   * PRESELECT, A URL MAY NEVER ACT.
   */
  const drillToStage = (stage: string) => {
    navigate(`${modelHref('pipeline')}?stage=${encodeURIComponent(stage)}`);
  };
  const drillToModel = (modelId: string) => {
    navigate(`${modelHref('pipeline')}?model=${encodeURIComponent(modelId)}`);
  };

  /**
   * THE LEGACY DEEP-LINK HOP — sixteen inbound `?tab=` links in eleven files, none of
   * which was edited, all of which still land.
   *
   * A `?tab=` that resolves to a section becomes that section's LITERAL PATH. An alias
   * resolving to the overview (`pipeline`, `dashboard`, a mis-cased `Overview`) is
   * canonicalised in place by dropping the param. Both cases are `replace`, so Back goes
   * where the reader came from rather than to the pre-hop url.
   *
   * This cannot loop: after the hop there is no `?tab=`, so `rewrite` is false on the next
   * pass and `resolution.tab` is the default. An UNRECOGNISED token hops NOWHERE — it is
   * served as-is and announced on screen, because rewriting it would delete the one copy
   * of it the reader can inspect. That asymmetry is the rewrite policy on
   * `resolveModelTab`, and it is pinned in test_model_tab_ia.
   */
  if (
    resolution.unrecognized === null
    && (resolution.tab !== TAB_DEFAULT || resolution.rewrite)
  ) {
    return <Navigate to={tabHop(searchParams, resolution)} replace />;
  }

  /**
   * THE DRILL REDIRECT, AFTER the `?tab=` hop and not before.
   *
   * Order matters and only one of the two is right. A url carrying BOTH (`?tab=approve&
   * stage=score`, which eleven files' worth of legacy links can produce) must resolve its
   * section first: `tabHop` carries `&stage=` along, so the section wins and the stage
   * param travels with it. Redirecting on the stage first would send the reader to the
   * pipeline and silently discard the section they asked for.
   */
  if (drilling) {
    return <Navigate to={`${modelHref('pipeline')}?${searchParams.toString()}`} replace />;
  }

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <ModelPageHeader activeTab={TAB_DEFAULT} section={null} onTabChange={changeTab} />

        {/* AN UNRECOGNISED `?tab=` IS ANNOUNCED, NOT SWALLOWED.
            Before this the read path was `TAB_IDS.includes(...) ? ... : 'dashboard'`, so
            `?tab=approvals` rendered the default tab with nothing on screen saying the
            request had been refused — the same defect fixed one layer down for `?stage=`,
            where `?stage=gated` captioned all 134 models "All models" under a url still
            claiming a filter. The token is kept in the address bar deliberately (see the
            rewrite policy on `resolveModelTab`) so the two agree. */}
        {resolution.unrecognized !== null && (
          <UnrecognizedTabNotice token={resolution.unrecognized} rendered={TAB_DEFAULT} />
        )}

        <Suspense fallback={<ViewSkeleton />}>
          {(
            /* ── THE DASHBOARD, AND NOW THE ONLY THING THIS ROUTE RENDERS. ──
               SPLIT FROM THE PIPELINE ON 2026-11-10. This landing used to render the
               findings card AND the seven-stage board, which is two readers' questions on
               one page: "how is model governance doing" and "where is each model and what
               do I do next". The board is its own tab now.

               WHAT THAT COST AND WHY IT IS STILL RIGHT: the per-stage acts moved one click
               away. They were on the front door, which is a real loss. But the findings
               card carries the SAME acts for the same findings - it is the one that owns
               `AttentionTarget` - so nothing became unreachable, and the dashboard reads as
               one question instead of two.

               THE TWO DRILL LEVELS THAT USED TO BE HERE are on the pipeline route, which
               is where the stage rail that drills into them lives. See the redirect above
               for why they moved and for the two wrong fixes tried first. */
            <div className="space-y-4">
              {/* ── THE HEADLINE NUMBERS, ADDED 2026-11-10 ──────────────────────────────
                  The user, on the dashboard this split produced: "the dashboard needs a
                  lot of work". Measured on the rendered page they were right and it was
                  worse than thin — the split left the findings card ALONE, so the front
                  door published two findings, no totals, no cost, and ~400px of dead
                  space. It said less than the page it replaced.

                  It takes the spine as a prop. See the fetch above for why there is only
                  one, and `DashboardKpis` for why there is no per-model cost tile. */}
              <DashboardKpis />

              {/* ── SPEND × GOVERNANCE, the dashboard's centrepiece ─────────────────────
                  Both halves were already on the wire and had never been joined. Measured
                  live 2026-11-10 over 2026-06-01 to 2026-12-01: $26,786.97 of model spend,
                  100% of it on
                  models with no recorded approval and 67.8% on models never evaluated at
                  all — the largest single line being a model sitting at stage `candidate`.
                  That is the question a FinOps/GRC dashboard exists to answer, and until
                  now this module answered each half on a different screen. */}
              <SpendUnderGovernance
                onSeeSection={(section, sub, scope) => changeTab(section, sub, scope)}
                onSelectModel={drillToModel}
              />

              <ModelGovernanceFindings
                /* THREE NAVIGATORS, and every act on that card resolves to one of them.
                   A URL may PRESELECT, a URL may never ACT: all three are reads, and the
                   write controls they lead to open from local state on a click and plan
                   before they confirm. `drillToStage` and `drillToModel` are the two the
                   spend card above uses as well, so no card can invent a fourth way to
                   address a model. */
                onSeeSection={(section, sub, scope) => changeTab(section, sub, scope)}
                onSeeStage={drillToStage}
                onSelectModel={drillToModel}
              />
            </div>
          )}
        </Suspense>

        {/* ── THE HOW-TO, MOVED BELOW THE FINDINGS on 2026-11-05 ──────────────────────────
            It used to be the FIRST thing under the tab bar, so the module's front door
            opened with setup instructions — "Populate the model registry and evaluations
            from Bedrock + a metadata store" — above the measured exposure. An operator
            arriving to govern an estate that already exists was shown how to create one.

            Nothing else changed: still landing-only, still collapsed by default
            (`UnifiedGuide.tsx:49`), so it costs one header bar and no fetch, and its seven
            step titles are still gated against `MODEL_TABS` so a guide can never name a
            section that does not exist. It now sits with `DataSourceInfo` below, which is
            the other piece of module-level reference material — reference after work, which
            is the order the rest of the module now reads in. */}
        <UnifiedGuide {...MODELS_GUIDE} />

        {/* How every number above was collected: the APIs, the IAM actions behind them and
            what to check when one is missing. Collapsed by default, zero fetches, and
            mounted HERE rather than on each sub-route for the reason AuditIncidents gives
            at its own chooser — module-level reference material above section-level work,
            repeated eight times, is noise. Several of these entries were prose paragraphs
            on this page before 2026-11-04. */}
        <DataSourceInfo
          pageId="models"
          pageTitle="Model Management"
          sources={MODEL_DATA_SOURCES}
        />
      </div>
    </div>
  );
}

// ─────────── `/govern/models/<view>` — one shell, parameterised by section ───────────

/**
 * ModelWorkspace — the sub-route shell.
 *
 * One component for all seven literal child paths rather than seven near-identical ones,
 * which is the shape `OpsWorkspace` uses for the same reason: the chrome, the URL contract
 * and the cross-section guard are written once.
 *
 * THE ACTIVE SECTION IS THE ROUTE, AND EVERY SUB-TAB IS DERIVED FROM `?sub=`. Nothing here
 * is state. The three `useState` + re-sync-effect pairs this replaces were the documented
 * silent failure: React reuses this instance across a redirect between two sub-routes, so
 * an initializer never re-runs, and a `?sub=` that did not change never fires an effect
 * either. See `OperationsLanding.tsx:774-796` for the Playwright trace of the same bug.
 */
export function ModelWorkspace({ view }: { view: ModelRouteView }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const changeTab = useChangeTab();

  const tabFromUrl = searchParams.get('tab');
  const subFromUrl = searchParams.get(SUB_PARAM);
  const resolution = useMemo(
    () => resolveModelTab(tabFromUrl, subFromUrl),
    [tabFromUrl, subFromUrl],
  );

  // Tool modals. The ONLY state in this shell, and it is state because a modal is not
  // addressable: nothing links to an open dialog and a reload should not reopen one.
  const [openTool, setOpenTool] = useState<ToolId | null>(null);

  /** The section this path renders. Derived from the route, never stored. */
  const tab = MODEL_ROUTE_VIEWS[view];

  // A `?tab=` naming a DIFFERENT section is sent there rather than silently rendering
  // this one. Without this, `/govern/models/evaluate?tab=approve` would quietly render
  // Evaluate — a wrong panel under a URL that asked for a specific one. It also makes
  // every legacy `?tab=` url self-correcting from any path in the module.
  if (tabFromUrl !== null && resolution.unrecognized === null && resolution.tab !== tab) {
    return <Navigate to={tabHop(searchParams, resolution)} replace />;
  }

  // ── the three sub-tab namespaces, each DERIVED from the one shared `?sub=` ──
  //
  // A token belonging to another namespace fails that namespace's own `is…SubTabId` guard
  // inside its resolver and falls back to that section's default, which is why one param
  // can serve three sections without them fighting over it.
  const evalSubTab: EvalSubTab = resolveEvalSubTab(subFromUrl);
  const opsSubTab: OpsSubTab = resolveOpsSubTab(subFromUrl);
  const evidenceSubTab: EvidenceSubTab = resolveEvidenceSubTab(subFromUrl);

  /** Write a sub-tab to the url. The url is the only copy, so this is the only setter. */
  const writeSub = (sub: string | null) => {
    const next = new URLSearchParams(searchParams);
    setSubParam(next, sub);
    setSearchParams(next, { replace: true });
  };
  const changeEvalSubTab = (subTabId: EvalSubTab) => writeSub(evalSubTabParam(subTabId));
  const changeOpsSubTab = (subTabId: OpsSubTab) => writeSub(opsSubTabParam(subTabId));
  const changeEvidenceSubTab = (subTabId: EvidenceSubTab) =>
    writeSub(evidenceSubTabParam(subTabId));

  // The shared model pill, also derived: `?model=` is the only copy. It validates against
  // `MODELS` because that is the population this pill selects from, and falls back to the
  // first entry rather than rendering an empty select.
  const modelFromUrl = searchParams.get('model');
  const selectedModelId =
    modelFromUrl !== null && MODELS.some((m) => m.id === modelFromUrl)
      ? modelFromUrl
      : MODELS[0].id;
  /**
   * TRUE when the URL names a model the PILL'S OWN LIST does not hold, and it is said on
   * screen rather than coerced away.
   *
   * `?model=` legitimately carries two populations in this module — the landing's level 3
   * writes a CANONICAL catalog id, the pill writes a `MODELS` id — and that is documented on
   * the landing. What was not handled is the hop between them: arriving here from a dossier
   * or from the Approve chooser with a canonical id silently rendered `MODELS[0]`, so the
   * pill read "Claude Sonnet 4.5" under a URL naming something else, which is the exact
   * defect the landing's own note says it avoids by NOT validating. Falling back is right;
   * falling back quietly is the defect — the same asymmetry `resolveModelTab` applies to an
   * unrecognised `?tab=`.
   */
  const modelParamUnlisted =
    modelFromUrl !== null && modelFromUrl !== '' && modelFromUrl !== selectedModelId;
  /**
   * `?scope=` VERBATIM, passed down unparsed.
   *
   * The shell does NOT resolve it, because resolving needs the model list and the sections
   * that consume a scope have already read it — parsing here would either add a request or
   * make the shell hold a second copy of the population. `resolveScope` is called by the
   * consumer, which also means an unrecognised token is reported by the surface that would
   * have filtered on it rather than swallowed one level up.
   */
  const scopeFromUrl = searchParams.get('scope');
  /** Drop the filter, keep everything else — notably the selected model. */
  const clearScope = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('scope');
    setSearchParams(next, { replace: true });
  };
  const changeModel = (modelId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('model', modelId);
    setSearchParams(next, { replace: true });
  };

  /**
   * Drill into one rung's models FROM a sub-route — a cross-route navigation, not a param
   * write, and that distinction was a live bug in this file for the length of one edit.
   *
   * `?stage=` is read by the LANDING and by nothing else. Writing it with
   * `setSearchParams` from here would have produced `/govern/models/approve?stage=approve`
   * — a url whose path renders the approval panel and whose param nothing reads, so the
   * Approve section's "List the models at this stage" button would have appeared to work
   * (the address bar changes) and then rendered nothing new. It has to be a navigation to
   * the landing. (That button read "...at this rung" until 2026-11-04, when the jargon half
   * of the prose gate was widened to cover this file and caught it.)
   */
  /**
   * Drill into one stage's models. POINTS AT THE PIPELINE, which now READS the param.
   *
   * ── THE HISTORY, BECAUSE BOTH WRONG ANSWERS WERE TRIED ────────────────────────────────
   * It first navigated to `modelHref(TAB_DEFAULT)?stage=`, correct while the board lived on
   * the landing — same page, one param. The Dashboard/Pipeline split made that a CROSS-TAB
   * JUMP: clicking stage 4 on the Pipeline rail threw the reader onto the Dashboard.
   *
   * Re-pointing it at the pipeline was then REVERTED, because at that moment the pipeline
   * route had no reader: an IA gate measured `searchParams.get('stage')` occurring exactly
   * once in this file, in the landing. Sending the param to a route that ignores it gives
   * "All models" under a url still claiming a stage — the `?stage=gated` defect.
   *
   * THE PROPER FIX IS NOW DONE. Levels 2 and 3 live on this route (see `ViewBody`'s
   * `pipeline` arm), the landing redirects, and there is ONE reader. So this points at the
   * pipeline because that is where the reader is — the condition the earlier revert was
   * waiting on, not a reinstatement of the regression.
   */
  const stageHref = (stage: string) => {
    navigate(`${modelHref('pipeline')}?stage=${encodeURIComponent(stage)}`);
  };

  /**
   * The drill levels this route now owns, read off the url.
   *
   * `?model=` ALREADY HAD A MEANING HERE and the two do not collide, which is the thing to
   * check before reusing a param: on `evaluate` and `evidence` it names the model those
   * sections are inspecting, coerced through `MODELS` for the selector pill. The pill is
   * gated on `MODEL_CONTEXT_TABS`, which is `['evaluate', 'evidence']` — `pipeline` is not
   * in it, so no screen reads the param both ways. The dossier gets `modelFromUrl`
   * VERBATIM rather than the coerced `selectedModelId`, because coercing a canonical
   * catalog id against the illustrative list would open the dossier for a different model.
   */
  const drillStage = view === 'pipeline' ? searchParams.get('stage') : null;

  /** Drill one level deeper: a stage's list -> one model's dossier. */
  const drillToModel = (modelId: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('model', modelId);
    // `replace: false`, UNLIKE `changeModel` above, and the difference is deliberate:
    // changing which model a section inspects should not stack history, but a drill-down
    // must, or Back skips the list the reader came from.
    setSearchParams(next, { replace: false });
  };

  /** Back up one level: dossier -> stage list -> the board. */
  const drillBack = () => {
    const next = new URLSearchParams(searchParams);
    if (searchParams.get('model') !== null) next.delete('model');
    else next.delete('stage');
    setSearchParams(next, { replace: false });
  };

  const showModelPill = MODEL_CONTEXT_TABS.includes(tab);
  const sectionLabel = view === 'runtime'
    ? 'Runtime & cost'
    : TABS.find((t) => t.id === tab)?.label ?? tab;

  return (
    <div className="min-h-[calc(100vh-4rem)] relative">
      <div className="relative max-w-7xl mx-auto px-6 py-10">
        <ModelPageHeader activeTab={tab} section={sectionLabel} onTabChange={changeTab} />

        {resolution.unrecognized !== null && (
          <UnrecognizedTabNotice token={resolution.unrecognized} rendered={tab} />
        )}

        {/* Model context pill for the Evaluate and Evidence sections */}
        {showModelPill && (
          <div className="flex items-center gap-2 mb-4">
            <span className="text-[11px] text-slate-500">Inspecting model</span>
            <select
              value={selectedModelId}
              onChange={(e) => changeModel(e.target.value)}
              className="px-3 py-1.5 border border-slate-200 rounded-lg text-sm font-medium text-slate-800 bg-white focus:outline-none focus:border-blue-500"
            >
              {MODELS.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            {modelParamUnlisted && (
              <span
                className="text-[10px] px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200/70 cursor-help"
                title={`The address bar names ${modelFromUrl}, which this selector's list does not hold — these sections draw from the illustrative model list, and a canonical catalog id comes from the Overview or the Approve section. The selector is showing its first entry instead, and nothing on screen is about the model the URL named.`}
              >
                URL names a model not in this list
              </span>
            )}
          </div>
        )}

        {view === 'runtime' && (
          <div className="mb-4">
            <OverviewViewStrip active="runtime" />
          </div>
        )}

        <Suspense fallback={<ViewSkeleton />}>
          <ViewBody
            view={view}
            modelId={selectedModelId}
            modelParam={modelFromUrl}
            evalSubTab={evalSubTab}
            opsSubTab={opsSubTab}
            evidenceSubTab={evidenceSubTab}
            changeEvalSubTab={changeEvalSubTab}
            changeOpsSubTab={changeOpsSubTab}
            changeEvidenceSubTab={changeEvidenceSubTab}
            scope={scopeFromUrl}
            onClearScope={clearScope}
            onNavigateTab={changeTab}
            onNavigateSection={changeTab}
            onSelectModel={changeModel}
            onSelectStage={stageHref}
            onOpenTool={setOpenTool}
            drillStage={drillStage}
            /* VERBATIM, not `selectedModelId`. See the prop's docblock — the coerced id
               would open the dossier for a model the url never named. */
            drillModelId={view === 'pipeline' ? modelFromUrl : null}
            onDrillModel={drillToModel}
            onDrillBack={drillBack}
          />
        </Suspense>

        {/* THE ONE ONWARD STEP FOR THIS SECTION. Mounted HERE rather than inside each
            section body for the reason the header is: one component, one table, so a
            section cannot acquire a second next step or lose the one it has. See
            NEXT_STEPS. */}
        <NextStepLink view={view} />
      </div>

      {/* Modal tools. Behind their own Suspense boundary because each is `lazy()` and a
          lazy component rendered outside one throws rather than suspending. */}
      <Suspense fallback={null}>
        {openTool === 'compare' && <ModelComparison isOpen onClose={() => setOpenTool(null)} />}
        {openTool === 'risk' && <RiskScoringCalculator isOpen onClose={() => setOpenTool(null)} />}
        {openTool === 'dependency' && <ModelDependencyGraph isOpen onClose={() => setOpenTool(null)} />}
        {openTool === 'frameworks' && <MRMFrameworkExplorer isOpen onClose={() => setOpenTool(null)} />}
        {openTool === 'lineage' && <ModelLineageViewer isOpen onClose={() => setOpenTool(null)} />}
      </Suspense>
    </div>
  );
}

/** The five modal analysis tools, as one addressable id instead of five booleans. */
export type ToolId = 'compare' | 'risk' | 'dependency' | 'frameworks' | 'lineage';

interface ViewBodyProps {
  view: ModelRouteView;
  modelId: string;
  /**
   * `?model=` VERBATIM, beside the coerced `modelId` and NOT a duplicate of it.
   *
   * `modelId` is validated against `MODELS` — right for the pill, which selects from that
   * list. The Approve section records a decision against a CANONICAL catalog id, so it needs
   * the token the URL actually carries: coercing it would scope the approval controls to an
   * illustrative model under a URL naming a real one. Same two populations the landing's
   * `pipelineModelId` note already describes, now visible on one route.
   */
  modelParam: string | null;
  /**
   * `?scope=` VERBATIM — the `AttentionKey` of the finding that sent the reader here.
   *
   * UNPARSED BY DESIGN, like `modelParam` beside it. Resolving a scope needs the model
   * list, and the sections that consume one have already read it; the shell parsing it
   * would add a request or hold a second copy of the population. It also means an
   * unrecognised token is reported by the surface that would have filtered on it.
   */
  scope: string | null;
  onClearScope: () => void;
  evalSubTab: EvalSubTab;
  opsSubTab: OpsSubTab;
  evidenceSubTab: EvidenceSubTab;
  /**
   * The three sub-tab writers, named for what they are rather than as `on*Change`.
   *
   * Deliberate: each one WRITES `?sub=` and nothing else, and `test_deployment_gate_
   * repoint.test.ts` pins `onSubTabChange={changeEvalSubTab}` as the binding — because the
   * defect it caught was a surface passing React's raw `setEvalSubTab` straight through, so
   * the sub-tab changed on screen and never reached the url and no deep link could land on
   * the Deployment Gate. Keeping the names means the gate reads the real wiring.
   */
  changeEvalSubTab: (sub: EvalSubTab) => void;
  changeOpsSubTab: (sub: OpsSubTab) => void;
  changeEvidenceSubTab: (sub: EvidenceSubTab) => void;
  onNavigateTab: (tabId: string) => void;
  /**
   * Section + sub-tab + scope, for a finding that travels with its filter.
   *
   * SEPARATE from `onNavigateTab` deliberately. Eleven children call that with a single
   * id; widening the shared prop would let any of them pass a scope the named tab does not
   * own, which is the class of defect `resolveModelTab`'s alias checking exists to prevent
   * one layer up. Only the pipeline board needs all three.
   */
  onNavigateSection: (section: string, sub?: string | null, scope?: string | null) => void;
  onSelectModel: (modelId: string) => void;
  onSelectStage: (stage: string) => void;
  onOpenTool: (tool: ToolId) => void;

  /* ── THE PIPELINE ROUTE'S THREE DRILL LEVELS, moved here from the landing 2026-11-10 ──
     Only the `pipeline` arm reads these. They are not optional: a `?: string` would let a
     future arm forget to pass them and silently render level 1 forever, which is the
     failure the move was made to end. */

  /** `?stage=` on the pipeline route, else null. Null means the board, not "no stage". */
  drillStage: string | null;
  /**
   * `?model=` VERBATIM — never the coerced `modelId`.
   *
   * `modelId` is validated against `MODELS`, the illustrative list, so a canonical catalog
   * id falls back to `MODELS[0]`. Opening the dossier through that would show a DIFFERENT,
   * fake model under a url naming a real one. The dossier reports an id it cannot find
   * instead, which is the honest degrade.
   */
  drillModelId: string | null;
  /** Level 2 -> 3. Stacks history, unlike `onSelectModel`. */
  onDrillModel: (modelId: string) => void;
  /** Up exactly ONE level, so a reader three deep does not lose the list. */
  onDrillBack: () => void;
}

/**
 * ONE SECTION ID RENDERS EXACTLY ONE BODY.
 *
 * A `switch` over the route union, so one route can render exactly one body and the
 * exclusivity the request-count measurement depends on is structural rather than a
 * convention. The exemplar's `ViewBody` is the same shape for the same stated reason.
 *
 * THE `default` ARM IS AN EXHAUSTIVENESS CHECK, AND IT IS THERE BECAUSE THE CLAIM IT
 * REPLACES WAS FALSE. This docblock used to say "no `default`, so adding a path to
 * `MODEL_ROUTE_VIEWS` without rendering it is a COMPILE error". Mutation-tested on
 * 2026-11-04 and it was not: a `switch` that misses a case simply widens the return type
 * to `Element | undefined`, which React accepts without complaint, and widening the
 * registry to a `Record<string, ModelTabId>` annotation ALSO compiled cleanly. Assigning
 * `view` to `never` is what actually makes both of those a compile error — verified by
 * re-running the same two mutations after adding it.
 */
function ViewBody({
  view, modelId, modelParam, scope, onClearScope, evalSubTab, opsSubTab, evidenceSubTab,
  changeEvalSubTab, changeOpsSubTab, changeEvidenceSubTab,
  onNavigateTab, onNavigateSection, onSelectModel, onSelectStage, onOpenTool,
  drillStage, drillModelId, onDrillModel, onDrillBack,
}: ViewBodyProps) {
  switch (view) {
    // ═══════════ the overview's second view — runtime, cost and telemetry ═══════════
    case 'pipeline':
      /**
       * ── THREE LEVELS ON ONE ROUTE, PRECEDENCE DOSSIER > LIST > BOARD ─────────────────
       *
       * Moved here from the landing on 2026-11-10 so the module has ONE reader of
       * `?stage=` and `?model=`. The stage rail that drills into these levels is on this
       * route, so a drill no longer throws the reader onto the Dashboard's url.
       *
       * The dossier wins over the list, which is why `drillToStage` clears `?model=`: a
       * stale model param would otherwise open a dossier when the reader asked for a
       * stage's list. The back link is the only way up, and it steps ONE level rather
       * than returning to the board, so a reader three deep does not lose the list.
       */
      if (drillModelId !== null) {
        return (
          <div>
            <button
              onClick={onDrillBack}
              className="text-[11px] text-blue-600 hover:text-blue-700 font-medium mb-3 flex items-center gap-1"
            >
              <Icon name="arrow-left" className="w-3 h-3" />
              {/* Names the level it returns TO, which is not always the board. */}
              {drillStage === null ? 'Back to the pipeline' : `Back to ${drillStage}`}
            </button>
            <ModelDossier modelId={drillModelId} />
          </div>
        );
      }
      if (drillStage !== null) {
        return (
          <div>
            <button
              onClick={onDrillBack}
              className="text-[11px] text-blue-600 hover:text-blue-700 font-medium mb-3 flex items-center gap-1"
            >
              <Icon name="arrow-left" className="w-3 h-3" />
              Back to the pipeline
            </button>
            <ModelList stage={drillStage} onSelectModel={onDrillModel} />
          </div>
        );
      }
      return (
        <>
          {/* The strip stays on THIS tab rather than the dashboard: runtime telemetry is
              the pipeline's second view, which is the argument its own code already made.
              `MODEL_ROUTE_VIEWS` re-points `runtime` to `pipeline` for the same reason. */}
          <div className="mb-4">
            <OverviewViewStrip active="loop" />
          </div>
              {/* `onAct` is the SAME resolver the findings card uses, lifted here so the
              board's per-stage acts resolve through the one place that owns the three
              navigators. The board never constructs a target: it hands back the
              derive's own `AttentionTarget` and this closure turns it into a read.
              A URL may PRESELECT, a URL may never ACT — unchanged, and still gated. */}
          <ModelLoopView
            onSelectStage={onSelectStage}
            onAct={(target) => {
              switch (target.to) {
                case 'section': onNavigateSection(target.section, target.sub, target.scope); return;
                case 'stage': onSelectStage(target.stage); return;
                case 'model': onSelectModel(target.modelId); return;
                default: {
                  const unhandled: never = target;
                  return unhandled;
                }
              }
            }}
          />
        </>
      );

    case 'runtime':
      return (
        <ModelRuntimeView
          onShowComparison={() => onOpenTool('compare')}
          onShowRiskCalculator={() => onOpenTool('risk')}
          onShowDependencyGraph={() => onOpenTool('dependency')}
          onShowFrameworkExplorer={() => onOpenTool('frameworks')}
          onShowLineageViewer={() => onOpenTool('lineage')}
          /* Through the ALIAS, so the sub-tab travels in the url instead of only in
             local state. The old form was `changeTab('operations'); setOpsSubTab(
             'hallucination')` — two writes, and the second never reached `?sub=`, so
             the destination was unshareable. */
          onNavigateToHallucination={() => onNavigateTab('hallucination')}
        />
      );

    // ═══════════ 2. INVENTORY — what we have ═══════════
    // The approval panel that used to sit on top of this table has its own section now.
    // It was never an inventory question: the registry lists models, approval decides
    // about them, and stacking the decision above the list made the module's worst
    // finding — that no model carries an approval — a sub-heading of a table.
    case 'inventory':
      return (
        <>
          {/* NO VERDICT LINE, and that is the honest choice rather than a gap. The counts
              that would belong here — the population and its gate coverage — are read by
              `ModelRegistry` itself, below, and it publishes them with their denominators
              where it measures them. Passing a verdict from here would mean either a second
              `/govern/models/onboarding` request or this shell holding a second copy of the
              population, which is the four-populations defect in miniature. `null` makes no
              claim; it is not the `measured: false` arm, which would imply a failed read. */}
          {/* `stage={null}`, AND IT USED TO SAY `stage={2}`. Stage 2 is `submit` — "an
              evaluation job is created against a model and a dataset". Inventory does
              nothing of the kind: it is the POPULATION the loop runs over. Submitting
              happens on Evaluate, one tab across, which is where stage 2 now lives. The
              mislabel survived because the prop was a bare number and any integer
              compiles; it is a stage NAME now, so repeating this means typing
              `stage="submit"` directly beneath the word Inventory. */}
          <SectionOpener
            stage={null}
            notStage="Not a stage of the pipeline - it is the full list of models every later stage is counted against. That is why it is one list and one table rather than a stage of its own."
            title="Inventory"
            what="Every model this account has, from the canonical onboarding read, with what is known about each: owner, risk tier, evaluation score, usage, the recorded approval decision, and the two acts that write one. One list and one table - runtime behaviour is the Runtime & cost view, which is a different question."
            action={(
              <button
                onClick={() => onNavigateTab('evaluate')}
                className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 text-slate-700 text-xs font-medium rounded-lg hover:bg-slate-50 transition-colors"
              >
                Score one of these
                <Icon name="arrow-right" className="w-3.5 h-3.5" />
              </button>
            )}
          />
          <div className="bg-white/60 rounded-xl border border-slate-200/60 p-1 mt-4">
            <ModelRegistry embedded />
          </div>
        </>
      );

    // ═══════════ 3. EVALUATE — submit, score, gate ═══════════
    case 'evaluate':
      return (
        <>
          {/* A SPAN, because this section genuinely covers three stages — and the comment
              four lines up has said so ("submit, score, gate") since it was written, while
              the prop said `3`. `RunProbeAction` submits, the leaderboard scores, and
              `?sub=gate` is the deployment gate, so a reader who clicked to the Gate
              sub-tab read "Stage 3 of 7" over the stage-4 surface. */}
          <SectionOpener
            stage={['submit', 'gate']}
            title="Evaluate"
            what="Submit a Bedrock evaluation job and compare what came back. This is the only section in the module that spends money: every firing bills inference per dataset record per model, plus the judge once per metric, and Bedrock has no dry run - so the control below states its cost first and then asks for a confirmation. Arriving here submits nothing."
            action={(
              <button
                onClick={() => onNavigateTab('approve')}
                className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 text-slate-700 text-xs font-medium rounded-lg hover:bg-slate-50 transition-colors"
              >
                Decide on a scored model
                <Icon name="arrow-right" className="w-3.5 h-3.5" />
              </button>
            )}
          />
          {/* SUBMIT, above the evidence it produces. RunProbeAction is the only control in
              this module that spends money, so it is plan-then-confirm and never a single
              billing click. It stays on the arrival path because it IS the act of this
              section.

              `ModelDriftPanel` MOVED OFF THIS PATH on 2026-11-09, onto its own `drift`
              sub-tab. It was rendered here unconditionally and is 2,617px of what was a
              9,426px section — and it answers "has this score moved between two runs",
              which nobody arriving to SUBMIT an evaluation has asked yet. Same reasoning
              that put `dependencies` on its own sub-tab under Operate, and the same shape
              of fix as the runtime deck leaving Inventory. On this account it also reports
              almost entirely UNKNOWN, because drift needs two runs of one dataset and
              nearly every model has one — so most arrivals were paying full height for a
              panel with no data to show. */}
          <div className="mb-4">
            <RunProbeAction scope={scope} onClearScope={onClearScope} />
          </div>
          <EvaluationsTab
            modelId={modelId}
            subTab={evalSubTab}
            onSubTabChange={changeEvalSubTab}
            onNavigateTab={onNavigateTab}
            onSelectModel={onSelectModel}
          />
        </>
      );

    // ═══════════ 4. APPROVE — the decision ═══════════
    case 'approve':
      return (
        <ApproveTab
          modelParam={modelParam}
          scope={scope}
          onClearScope={onClearScope}
          onSelectModel={onSelectModel}
          onSeeApprovalStage={() => onSelectStage('approve')}
        />
      );

    // ═══════════ 5. OPERATE — availability, routing, monitoring ═══════════
    case 'operate':
      return (
        <OperateTab
          subTab={opsSubTab}
          onSubTabChange={changeOpsSubTab}
          onOpenTool={onOpenTool}
        />
      );

    // ═══════════ 6. ENFORCE — the gap, first-class ═══════════
    case 'enforce':
      return <EnforceTab onSeePipeline={() => onNavigateTab('pipeline')} />;

    // ═══════════ 7. EVIDENCE — the record you show an auditor ═══════════
    case 'evidence':
      return (
        <EvidenceTab
          modelId={modelId}
          subTab={evidenceSubTab}
          onSubTabChange={changeEvidenceSubTab}
          onNavigateTab={onNavigateTab}
        />
      );

    default: {
      // `view` is `never` here only if every member of `ModelRouteView` has a case above.
      // Add a route to the registry and forget to render it, or widen the registry's type
      // so its keys become `string`, and this assignment stops compiling.
      const unhandled: never = view;
      return unhandled;
    }
  }
}

// ──────────────────────── How this page's data is collected ────────────────────────

/**
 * The LANDING's own reads, which the shared `DATA_SOURCE_REGISTRY` does not carry.
 *
 * `getPageDataSources('models')` describes the catalog, runtime-metrics, cost and
 * guardrail reads — all of which are on the sub-routes. The overview reads none of them:
 * it reads the onboarding spine and the two enrichments the loop hook adds. Those five
 * entries are written here, each with the AWS calls actually made, read out of the
 * backend services on 2026-11-04 rather than inferred from the endpoint name:
 *
 *   `services/govern_model_onboarding_service.py:114`  list_foundation_models
 *   `services/govern_evals_service.py:188,247,270,290` list_evaluation_jobs,
 *                                                      get_evaluation_job,
 *                                                      s3 list_objects_v2 + get_object
 *   `services/govern_invocations_service.py:1317,1373,1396` describe_log_groups,
 *                                                      start_query, get_query_results
 *   `services/govern_model_dependencies_service.py:515,530,705,721` list_agents,
 *                                                      get_agent, logs start_query
 *   the decision store: ONE DynamoDB read, region-resolved by
 *   `table_region("APPROVAL_REQUESTS")`, which also carries the retirement tombstones —
 *   `approvals_measured` and `decommissions_measured` are the same fact for that reason.
 */
const MODEL_LANDING_SOURCES: DataSourceDefinition[] = [
  {
    name: 'Model Onboarding Spine',
    service: 'Bedrock',
    apiActions: [
      'bedrock:ListFoundationModels',
      'bedrock:ListEvaluationJobs',
      'bedrock:GetEvaluationJob',
      's3:ListObjectsV2',
      's3:GetObject',
    ],
    iamPermissions: [
      'bedrock:ListFoundationModels',
      'bedrock:ListEvaluationJobs',
      'bedrock:GetEvaluationJob',
      's3:ListBucket',
      's3:GetObject',
    ],
    description:
      'GET /govern/models/onboarding — the ONE population the whole module counts. The '
      + 'catalog is joined to Bedrock evaluation jobs and their S3 result objects, so a '
      + 'model can appear here without being in the catalog (evaluated then delisted) and '
      + 'that is reported rather than dropped.',
    refreshInterval: '5m',
    troubleshooting: [
      'A failed read makes the population UNKNOWN, not empty — the panel says so instead of rendering zero rows',
      'Evaluation scores live in S3 under the job output prefix; without s3:GetObject the rows exist with no quality value',
    ],
  },
  {
    name: 'In-Production Predicate',
    service: 'CloudWatch Logs',
    apiActions: ['logs:DescribeLogGroups', 'logs:StartQuery', 'logs:GetQueryResults'],
    iamPermissions: ['logs:DescribeLogGroups', 'logs:StartQuery', 'logs:GetQueryResults'],
    description:
      'A Logs Insights query over /aws/bedrock/model-invocations decides which models are '
      + 'in production, by the modelId field over a 30-day window. NOT a CloudWatch metric '
      + 'dimension: a model last called before that window reads as not in production, and '
      + 'invocations carrying no modelId are attributed to no model, which makes per-model '
      + 'usage a FLOOR rather than a total.',
    refreshInterval: '5m',
    troubleshooting: [
      'Bedrock model-invocation logging must be enabled for the log group to exist',
      'The query is region-scoped; a wrong region returns a plausible, self-consistent and completely wrong number rather than an empty result',
    ],
  },
  {
    name: 'Approval & Retirement Decisions',
    service: 'DynamoDB',
    apiActions: ['dynamodb:Scan', 'dynamodb:Query'],
    iamPermissions: ['dynamodb:Scan', 'dynamodb:Query', 'dynamodb:DescribeTable'],
    description:
      'One read of the approval-request store supplies BOTH the approval state and the '
      + 'retirement tombstones, which is why the response publishes two flags for one '
      + 'fact. When it does not answer, approval state is null — "we cannot tell" — and '
      + 'never false, because "nobody approved anything" and "we did not look" are '
      + 'different findings and only one belongs in front of a customer.',
    refreshInterval: '5m',
    troubleshooting: [
      'The table region is resolved by table_region("APPROVAL_REQUESTS") and is not necessarily AWS_REGION',
      'An unprovisioned table degrades to approvals_measured: false, which greys every approval number rather than zeroing it',
    ],
  },
  {
    name: 'Evaluation Drift',
    service: 'Bedrock',
    apiActions: ['bedrock:ListEvaluationJobs', 's3:GetObject'],
    iamPermissions: ['bedrock:ListEvaluationJobs', 's3:GetObject'],
    description:
      'GET /govern/model-drift — keyed by (model_id, metric_set_key), NOT by model, so one '
      + 'model owns a list of series. Drift needs two runs of the SAME dataset, so on an '
      + 'account where most models have one run it reports UNKNOWN rather than stable.',
    refreshInterval: '5m',
    troubleshooting: [
      'Two completed jobs over the same dataset are the minimum for a delta to exist',
      'An empty series means no comparable pair, which is not the same as no drift',
    ],
  },
  {
    name: 'Model Dependencies',
    service: 'Bedrock Agents',
    apiActions: [
      'bedrock-agent:ListAgents',
      'bedrock-agent:GetAgent',
      'logs:StartQuery',
      'logs:GetQueryResults',
    ],
    iamPermissions: [
      'bedrock-agent:ListAgents',
      'bedrock-agent:GetAgent',
      'logs:StartQuery',
      'logs:GetQueryResults',
    ],
    description:
      'GET /govern/model-dependencies — what breaks if a model is retired. It distinguishes '
      + 'ABSENT (no runtime declares a model anywhere) from "no dependents": the first is '
      + 'unsafe to act on, the second is a retire signal. Measured 213s cold and 0.02s warm, '
      + 'which is why the loop hook loads it as a non-blocking enrichment and the panel '
      + 'itself sits behind the Operate section rather than on arrival.',
    refreshInterval: '15m',
    troubleshooting: [
      'A cold read can exceed a browser fetch timeout; the panel reports "could not be read" rather than "no dependencies"',
      'Agents built outside bedrock-agent (AgentCore runtimes) declare no model in their config, so an absent edge is not evidence of no usage',
    ],
  },
];

/** The landing's own reads first, then the sub-routes', from the shared registry. */
const MODEL_DATA_SOURCES: DataSourceDefinition[] = [
  ...MODEL_LANDING_SOURCES,
  ...getPageDataSources('models'),
];

// ─────────────────────── Unrecognised `?tab=` ───────────────────────

/**
 * "You asked for a section that does not exist, here is the one you got."
 *
 * The rule this implements is the same one `presetForStage` implements one layer down for
 * `?stage=`, and it was earned the same way: falling back is right, falling back QUIETLY
 * is the defect. `?stage=gated` rendered all 134 models captioned "All models" under a url
 * that still claimed a filter, and the reader had no way to tell a mistyped token from a
 * genuinely unfiltered population.
 *
 * Three things on screen, and each is load-bearing:
 *   · the token VERBATIM, with its original casing, because the reader needs to recognise
 *     what they typed or bookmarked;
 *   · which tab is rendered instead, so the fallback is not mistaken for a match;
 *   · the ids that DO work, including the old ones, so a stale bookmark can be repaired
 *     rather than merely mourned. The alias list is derived from TAB_ALIASES, so a rename
 *     cannot leave this help text describing a map that no longer exists.
 *
 * MOUNTED IN TWO PLACES since the route split, which is why `rendered` is passed in rather
 * than assumed: on the landing it is the overview, and on a sub-route it is that route's
 * own section. The sentence used to say "the default", which would have been false on
 * seven of the eight urls that can now show this notice.
 */
function UnrecognizedTabNotice({ token, rendered }: { token: string; rendered: ModelTabId }) {
  const renderedLabel = TABS.find((t) => t.id === rendered)?.label ?? rendered;
  return (
    <div
      role="status"
      className="mb-4 rounded-xl border border-amber-200/70 bg-amber-50 p-3"
    >
      <div className="flex items-start gap-2">
        <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
        <div className="min-w-0">
          <p className="text-xs font-semibold text-amber-900">
            <code className="font-mono bg-amber-100 px-1 rounded">?tab={token}</code>
            {' '}is not a section of this module, so no tab filter was applied.
          </p>
          <p className="text-[11px] text-amber-800 mt-1 leading-snug">
            You are looking at <strong>{renderedLabel}</strong>, the section this URL&rsquo;s
            own path names — not a match for what the <code className="font-mono">?tab=</code>
            asked for. The address bar is left as you sent it so the two agree.
          </p>
          <p className="text-[10px] text-amber-800/90 mt-1.5 leading-snug">
            <span className="font-medium">Sections:</span>{' '}
            <span className="font-mono">{MODEL_TABS.join(' · ')}</span>
          </p>
          <p className="text-[10px] text-amber-800/90 mt-0.5 leading-snug">
            <span className="font-medium">Also accepted (pre-2026-11-03 ids, mapped
            forward):</span>{' '}
            <span className="font-mono">{Object.keys(TAB_ALIASES).join(' · ')}</span>
          </p>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Sub-Tab Components ───────────────────────────

function SubTabList({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="tablist" aria-label={label} className="flex gap-1 p-1 bg-slate-100/60 rounded-lg w-fit">
      {children}
    </div>
  );
}

function SubTabButton({
  active,
  onClick,
  children,
  controls,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  controls?: string;
}) {
  return (
    <button
      role="tab"
      aria-selected={active}
      aria-controls={controls}
      tabIndex={active ? 0 : -1}
      onClick={onClick}
      className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${
        active
          ? 'bg-white text-slate-900 shadow-sm'
          : 'text-slate-500 hover:text-slate-700 hover:bg-white/50'
      }`}
    >
      {children}
    </button>
  );
}

// ──────────────── Overview level 1: the governance findings panel ────────────────

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/**
 * How many models an attention row names inline before it hands off to the filtered list.
 *
 * TRUNCATE, NEVER SCROLL. There is no "show more" anywhere in Govern and no inner
 * scrollbar on a tall panel: a row shows the first few and then links to level 2, where
 * the whole set is a real, URL-addressable list. 4 because a row is one line of chips on a
 * laptop at this type size, and a row that wraps to three lines stops reading as a row.
 */
const EVIDENCE_CAP = 4;

/**
 * The `Disclosure.key` of the gate-thresholds row, written by
 * `onboarding/modelOnboardingDerive.ts:273`.
 *
 * A literal because the derive publishes it as one and that file is not ours to change.
 * Matching on the KEY rather than on the text is the point: the text is
 * `thresholds.describe` straight off the backend and moves whenever the policy does.
 */
const THRESHOLDS_DISCLOSURE_KEY = 'thresholds';

/**
 * ModelGovernanceFindings — THE FIRST CARD ON `/govern/models`: the verdict, then the rows
 * that earn it, then an act beside each one.
 *
 * ════════════════════ WHAT THIS REPLACED, MEASURED IN A BROWSER ════════════════════════
 *
 * On 2026-11-04 the overview was **3,068px over six cards** in this order: a funnel (356px),
 * a seven-step explainer (678px), "What needs attention" (521px), the schedule (320px),
 * "Model governance findings" (621px) and two collapsed reference panels. Two structural
 * faults, and neither was about the content:
 *
 *   · IT TAUGHT BEFORE IT TOLD YOU ANYTHING. The 678px explainer was the second thing on
 *     the page on every visit.
 *   · **1,142px — cards 3 and 5 — answered ONE question from TWO code paths.** `inversions()`
 *     in `loop/modelLoopDerive.ts` drew three exception tiles in `ModelLoopView`; this panel
 *     drew a fourth plus two row tables. A reader needed one of them, not both.
 *   · and nothing said what to DO. Every card reported. The write path had landed that same
 *     day and the landing linked to none of it.
 *
 * So: ONE list. `attentionItems` in `onboarding/modelOnboardingDerive.ts` assembles it from
 * the derives that already own each number — `inversions()` for three of the counts,
 * `legacySunsets()` for the retirement queue, `funnel.in_use_failing` read once — and this
 * component lays it out and does nothing else. The loop diagram and the schedule are
 * COLLAPSED one card down, with their findings on their summary lines.
 *
 * ── THE ORDER IS A VERDICT, NOT A PREFERENCE ────────────────────────────────────────────
 * Rows sort worst-first by severity, with an unanswered read ABOVE a measured zero: not
 * knowing whether something ungoverned is serving traffic is worse than knowing it is not.
 * `in_use_failing` is a measured **0** on the reference account and KEEPS ITS ROW — in
 * emerald, with its denominator and an explicit "measured" arm — because a zero that was
 * measured is a finding and the reassuring answer and the blind answer must never be
 * pixel-identical.
 *
 * ── RISK AND COST ARE NOT ONE LIST ──────────────────────────────────────────────────────
 * `evaluated_unused` is 19, the largest number on this card and the least urgent one. It
 * renders BELOW the exposure rows under its own label, with the cleared-but-idle rows as its
 * evidence. Sorting by magnitude would have put waste above ungoverned production use.
 *
 * ── A URL MAY PRESELECT, A URL MAY NEVER ACT ────────────────────────────────────────────
 * Every act here is an `AttentionTarget` from the derive, dispatched by `actOn` below, and
 * all three of its arms are NAVIGATIONS: a section, a filtered list, or one model's dossier.
 * Nothing in this file calls a write endpoint, there is no `apply` in it, and no act is
 * reachable from a query parameter. The two write drawers this card routes to
 * (`writes/ModelDecommissionDrawer` on the dossier, `ModelApprovalPanel` on the Approve
 * section) each open from local state on a click and plan before they confirm.
 *
 * Reads `GET /api/v1/govern/models/onboarding` — the same endpoint the loop view's hook
 * reads, so the two cannot disagree on a value, and independently, so one failing read
 * cannot blank both cards.
 */
function ModelGovernanceFindings({
  onSeeSection, onSeeStage, onSelectModel,
}: {
  /**
   * To a sibling section of this module, where its write controls live.
   *
   * `scope` is the finding's own `AttentionKey`, carried so the section can show the rows
   * the row counted rather than its whole catalog. Null for a section act with no row set.
   */
  onSeeSection: (section: string, sub: string | null, scope: string | null) => void;
  /** To level 2 of this tab — `?stage=`, resolved by `presetForStage`. */
  onSeeStage: (stage: string) => void;
  /** To level 3 — `?model=`, one model's dossier. PRESELECTS it; never acts on it. */
  onSelectModel: (modelId: string) => void;
}) {
  /**
   * STILL THIS CARD'S OWN READ, and it still badges its own source.
   *
   * It moved from a bare `useEffect` to the shared hook on 2026-11-10, when the dashboard
   * gained two more consumers of the same model list. The hook de-duplicates the request
   * while it is in flight, so three cards mounting in one commit issue ONE call rather
   * than three of the module's most expensive read. Nothing about this card's provenance
   * changed: `live`/`source`/`note` still arrive here and are still rendered here.
   */
  const { data, loading, failed } = useModelOnboarding();

  // ONE instant for every sunset countdown on this card, captured at mount. Reading
  // `Date.now()` per chip would let two chips disagree by a day if a render straddled
  // midnight UTC, and would make the derive impure and therefore ungateable.
  const [nowMs] = useState(() => Date.now());

  if (loading) {
    return (
      <div className={`${CARD} p-5`}>
        <div className="h-4 w-64 bg-slate-100 rounded animate-pulse" />
        <div className="h-24 mt-3 bg-slate-50 rounded animate-pulse" />
      </div>
    );
  }

  if (failed || !data || !data.live) {
    return (
      <div className={`${CARD} p-5`}>
        {/* The SAME title as the live arm. Two spellings of one card's name is how a
            reader concludes a failed read is a different surface. */}
        <div className="flex items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-slate-900">Model ops</h3>
          <LiveDataBadge live={false} />
        </div>
        <p className="text-xs text-slate-500">
          {data?.note || 'Could not read the model list, so model governance state is unknown rather than clean.'}
        </p>
      </div>
    );
  }

  const inProd = inProductionCount(data);
  const approved = approvedCount(data);
  const items = attentionItems(data, nowMs);
  const tally = attentionTally(items);
  const risk = items.filter((i) => i.kind === 'risk');
  const cost = items.filter((i) => i.kind === 'cost');
  const ready = clearedNotInProduction(data.rows);
  const degraded = degradedReads(data);
  const notes = disclosures(data);
  // The one disclosure that moves behind an expander. Found by KEY, never by matching its
  // prose: the text comes from the backend's own `thresholds.describe` and changes with
  // the policy. `test_model_sub_route_ia` asserts a live payload still yields this key, so
  // a rename in `onboarding/modelOnboardingDerive.ts:273` goes red here rather than
  // silently putting all four rows back inline.
  const thresholdNote = notes.find((n) => n.key === THRESHOLDS_DISCLOSURE_KEY);

  /**
   * WHERE A DESTINATION BECOMES A NAVIGATION — the only place, and it writes nothing.
   *
   * The derive names a destination; this turns it into one of three navigations the parent
   * already owns. Three arms, exhaustively switched, so a fourth kind of target added to
   * `AttentionTarget` stops compiling here rather than silently rendering a dead button.
   * There is no arm that calls an endpoint: see the note on `AttentionTarget`.
   */
  const actOn = (target: AttentionTarget): void => {
    switch (target.to) {
      case 'section': onSeeSection(target.section, target.sub, target.scope); return;
      case 'stage': onSeeStage(target.stage); return;
      case 'model': onSelectModel(target.modelId); return;
      default: {
        const unhandled: never = target;
        return unhandled;
      }
    }
  };

  return (
    <div className={`${CARD} p-5 space-y-4`}>
      {/* ══════════════════════════════════════════════════════════════════════════════
          "MODEL OPS", RENAMED 2026-11-10 — the user's words: *"these are kind of model
          ops"*, asked alongside *"can we also improve the layout of the what needs
          attention section"*.

          THE OLD TITLE HAD STOPPED BEING TRUE, which is the better argument for the
          rename than the wording. "What needs attention" promises the list of everything
          wrong, and four of the five findings were re-parented onto the stages that
          produce them a day earlier. A reader arriving here was told this was the
          attention list and shown one cost finding.

          "Model ops" describes what is actually left: the standing operational state of
          the estate — the verdict, the one finding that belongs to no stage, and the
          evidence a promote-or-retire decision is taken on.

          NOT "Operations", deliberately: this module already has an `operate` tab and a
          `ModelOperations.tsx`, and two surfaces called the same thing is how the four
          disjoint populations happened. The tab bar says Operate; this card says Model
          ops; the tooltip distinguishes them.
          ══════════════════════════════════════════════════════════════════════════════ */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3
              className="text-sm font-semibold text-slate-900 cursor-help"
              title="The standing operational state of the model estate: the verdict, the one finding that belongs to no single stage, and the evidence behind a promote-or-retire decision. NOT the Operate tab, which is about what is being invoked right now. Every exposure check this module makes is published exactly once with its denominator - the four that are about a stage of the pipeline are on the stage that produced it, on the Pipeline tab."
            >
              Model ops
            </h3>
            <LiveDataBadge source={data.source} detail={data.note ?? undefined} />
            {tally.sentence !== null && (
              <span
                className={`text-[11px] px-2 py-1 rounded border shrink-0 tabular-nums ${
                  tally.needing > 0
                    ? 'border-rose-200/70 bg-rose-50 text-rose-700 font-medium'
                    : tally.unmeasured > 0
                      ? 'border-slate-200/60 bg-slate-50 text-slate-600'
                      : 'border-emerald-200/70 bg-emerald-50 text-emerald-700'
                }`}
              >
                {tally.sentence}
              </span>
            )}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">{gateCoverageLine(data.funnel)}</div>
        </div>

        {/* ── THE CROSS-REFERENCE, NOW VISIBLE RATHER THAN HOVER-ONLY ────────────────
            The tooltip above said the other four findings are "in the board below". That
            was true when the board was 500px down this page and became FALSE the moment
            the Dashboard/Pipeline split moved it to another tab — a stale rendered string
            that no gate caught, in the same sentence whose job is to say where every
            finding lives.

            So it is corrected AND promoted: the pill says where they went and goes there.
            A reader of this card could not otherwise discover that four fifths of the
            findings are one tab away without hovering a heading. */}
        <button
          type="button"
          onClick={() => onSeeSection('pipeline', null, null)}
          title="The four findings that are about one stage of the pipeline are rendered on that stage, with the same count, the same denominator and the same act. They are not duplicated here."
          className="shrink-0 inline-flex items-center gap-1 text-[10px] text-blue-600 hover:text-blue-700 font-medium"
        >
          Stage findings on the Pipeline
          <Icon name="arrow-right" className="w-3 h-3" />
        </button>
      </div>

      {/* ---- the headline. A measured 0 is the finding, so it is rendered LOUDLY. ----
          IT CARRIES THE ACT FOR THE GAP IT NAMES, added 2026-11-05. It was the loudest card
          on the module's front door and the ONLY one with nothing to do about what it said:
          every row beneath it has an act, and the card above them named the worst finding
          and then stopped. The act is the approval row's OWN act, taken from the derive
          through `headlineAct` - so there is no second path to the Approve section and no
          second definition of which models are the problem, and this file never names an
          exception key. Offered ONLY on the `inverted` arm: there is nothing to
          record when approvals already cover production, and nothing honest to offer when
          one of the two reads did not answer. */}
      <SpineHeadline
        inProd={inProd}
        approved={approved}
        total={data.funnel.total}
        /* THE APPROVAL ROW'S OWN ACT, not a target constructed here.
           My first version hardcoded the exception key in this file and
           `test_model_dashboard_tab` caught it: that gate asserts the exception keys are
           read in ONE place and rendered on ONE surface, and a second literal here is
           exactly the second place it exists to forbid. Reusing the item's act is also the
           better design — one definition of where this finding goes, so the headline and
           the row beneath it cannot diverge. `null` when the row has no act, which is the
           measured-clear case, and the button then does not render. */
        recordApprovals={headlineAct(items)}
        onAct={actOn}
      />

      {/* ══════════════════════════════════════════════════════════════════════════════
          THE MERGED LIST MOVED ONTO THE STAGES IT IS ABOUT, 2026-11-09.

          The user, shown this page: *"i dont like the overview page we need to enhance
          this and show all modules in the lifecyle in a better format"*. Measured by
          driving the build, this card was 623px of six near-identical pink rows, and the
          seven-stage control loop — the thing that explains what this module IS — was a
          collapsed "click to expand" strip BELOW it.

          So the rows are not deleted; they are RE-PARENTED. `modelLifecycleBoard.ts`
          joins each finding to the stage whose job did not get done, and the board renders
          it there with the same count, the same denominator, the same `title=` hint and
          the same act from the same derive. One structure instead of two, and a reader
          sees the finding next to the stage that produced it.

          WHAT STAYS HERE, and why this card did not simply go away: the VERDICT (two
          counts and the sentence they make), the headline inversion with its act, and the
          two collapsed evidence blocks. Those are statements about the whole module rather
          than about one stage, so they have no stage to move to.

          `risk` is still computed above and is still what `attentionTally` counts for the
          pill on this card's own header — the pill is a statement about the findings as a
          set ("3 of 4 exposure checks need attention"), which is this card's job, not a
          stage's. `AttentionRow` is still used, by the cost block below.
          ══════════════════════════════════════════════════════════════════════════════ */}
      {risk.length === 0 && (
        <div className="text-xs text-slate-500 italic">
          The model list answered with no check at all, so nothing here is an all-clear.
        </div>
      )}

      {/* ══════════════ COST, SEPARATELY — see the docblock ══════════════
          THE ROW ITSELF MOVED TO THE BOARD'S COST SLOT; what stays here is the EVIDENCE
          collapse below it, which is the table a promote-or-retire decision is actually
          taken on. It stays on this card rather than following its row onto the board for
          one reason: it is a 17-row table, and the board's value is that six stages fit on
          one screen. The summary keeps the count, so nothing is hidden. */}
      {cost.length > 0 && (
        <div className="pt-3 border-t border-slate-200/60">
          <div
            className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1.5 cursor-help"
            title="Paid-for inference that no workload reads. Not a stage of the loop, which is why this row did not move onto the board with the other four: these models were scored and cleared, and then nothing invoked them. On this account it is the biggest number here and the least urgent."
          >
            Cost, not exposure
          </div>
          <ul className="space-y-2">
            {cost.map((item) => (
              <AttentionRow
                key={item.key}
                item={item}
                nowMs={nowMs}
                onAct={actOn}
                onSelectModel={onSelectModel}
              />
            ))}
          </ul>
          {/* The rows a promote-or-retire decision is actually taken on. Collapsed, with
              the count on the summary, because this is evidence for the row above rather
              than a finding of its own -- and the two are NOT the same predicate, which
              the summary's tooltip says. `clearedNotInProduction` is unchanged and still
              sorts best quality first; the METHOD for each column stays in its `title=`. */}
          <details className="mt-2 rounded-lg border border-slate-200/60 bg-slate-50/60">
            <summary className="px-2.5 py-1.5 cursor-pointer flex items-center justify-between gap-2">
              <span
                className="text-[11px] font-medium text-slate-600 cursor-help"
                title="A PASSING evaluation and no measured traffic. Not the same set as the row above, which is every evaluated model nothing invokes: these have cleared the policy thresholds, so each one is either ready to promote or evaluation spend nothing consumes."
              >
                Cleared the gate, not in production
                <span className="font-normal text-slate-400 tabular-nums"> · {ready.length}</span>
              </span>
              <span className="text-[10px] text-slate-400">click to expand</span>
            </summary>
            <div className="px-2.5 pb-2.5 pt-1 border-t border-slate-200/60">
              {ready.length === 0 ? (
                <div className="text-[11px] text-slate-500">
                  Measured: no model holds a passing evaluation while carrying no traffic.
                </div>
              ) : (
                <>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500 border-b border-slate-200/60">
                        <th className="py-1 pr-2 font-medium">Model</th>
                        <th
                          className="py-1 pr-2 font-medium text-right cursor-help"
                          title="Quality is the best job's mean over its metric set. An off-scale metric set — one whose scores are not in 0-1, such as the 14-20 Robustness scale — is not shown as a percentage of anything; the raw mean is printed and labelled off-scale instead."
                        >
                          Quality
                        </th>
                        <th
                          className="py-1 font-medium text-right cursor-help"
                          title="Records the best evaluation job actually scored, read from the job's S3 output. A model with a passing verdict over very few records has passed a thin test, which is why the count is published beside the score rather than folded into it."
                        >
                          Records scored
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {ready.slice(0, 6).map((r) => <ReadyRow key={r.model_id} row={r} />)}
                    </tbody>
                  </table>
                  {ready.length > 6 && (
                    <button
                      type="button"
                      onClick={() => onSeeStage('gate')}
                      className="text-[10px] text-blue-600 hover:text-blue-700 font-medium mt-1"
                    >
                      +{ready.length - 6} more — list every model with a verdict →
                    </button>
                  )}
                </>
              )}
            </div>
          </details>
        </div>
      )}

      {/* ---- degraded reads, so a blind panel cannot look healthy ---- */}
      {degraded.length > 0 && (
        <div className="rounded-lg border border-amber-200/70 bg-amber-50 p-3">
          <div className="flex items-center gap-1.5 mb-1">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600" />
            <span className="text-[11px] font-semibold text-amber-800">
              {degraded.length} read{degraded.length > 1 ? 's' : ''} did not answer
            </span>
          </div>
          <ul className="space-y-0.5">
            {degraded.map((d) => (
              <li key={d} className="text-[10px] text-amber-800 leading-snug">· {d}</li>
            ))}
          </ul>
        </div>
      )}

      {/* ---- the disclosures, COLLAPSED AS A SET since 2026-11-04 ----
             Each one is load-bearing honesty: the approval clause is the only thing that
             says "0 approved" is a measurement rather than a failed read. The INNER
             structure is untouched — one row per disclosure, the duplicate heading
             suppressed, the thresholds row behind its own expander — and all ten
             assertions in test_model_dashboard_tab section 8 still hold on it. What
             changed is that the whole set now sits behind one summary carrying its COUNT,
             so a card whose job is "what is wrong and what to do" opens with the problems
             rather than with four qualifications of them.

             `disclosures()` still returns all four. Shrink what you RENDER, never what the
             derive RETURNS. ---- */}
      <details className="pt-3 border-t border-slate-200/60">
        <summary className="cursor-pointer flex items-center justify-between gap-2">
          <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide">
            What these numbers do and do not claim
          </span>
          <span className="text-[10px] text-slate-400 tabular-nums">
            {notes.length} · click to expand
          </span>
        </summary>
        <div className="mt-1.5">
          {/* A repeated <dt> is valid in a definition list and reads as a mistake, so the
              label is drawn once per run of same-labelled rows. The backend's `note` yields
              several clauses under one heading, and each clause still gets its own row —
              nothing is merged, only the duplicate heading is suppressed. */}
          <dl className="space-y-1.5">
            {notes.map((n, i) => (
              n.key === THRESHOLDS_DISCLOSURE_KEY ? null : (
                <div key={n.key} className="grid grid-cols-1 sm:grid-cols-[11rem_1fr] gap-x-3">
                  <dt className="text-[11px] font-medium text-slate-600">
                    {i > 0 && notes[i - 1].label === n.label ? '' : n.label}
                  </dt>
                  <dd className="text-[11px] text-slate-500 leading-snug">{n.text}</dd>
                </div>
              )
            ))}
          </dl>
          {thresholdNote !== undefined && (
            <details className="mt-2 rounded-lg border border-slate-200/60 bg-slate-50/60">
              <summary className="px-2.5 py-1.5 cursor-pointer flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-slate-600">
                  {thresholdNote.label}
                </span>
                <span className="text-[10px] text-slate-400">Click to expand</span>
              </summary>
              <div className="px-2.5 pb-2.5 pt-1 border-t border-slate-200/60">
                <p className="text-[11px] text-slate-500 leading-snug">{thresholdNote.text}</p>
              </div>
            </details>
          )}
        </div>
      </details>
    </div>
  );
}

/**
 * One row of the merged list: the count, what it means, the evidence, and the act.
 *
 * THE FOUR ARMS OF A ROW, kept apart because three of them look alike and mean opposite
 * things:
 *
 *   present   a measured count above zero. Rose. Carries the act.
 *   unknown   the read did not answer. Slate, italic, the count rendered as WORDS by
 *             `formatInversion` so it cannot be mistaken for a quantity. No act — there is
 *             nothing to do about a model nobody could look at, and offering one would
 *             imply the list below it is the whole set.
 *   none      a measured ZERO. Emerald, and it keeps its ink: a zero that was measured is
 *             a finding, and greying it out makes a finding look like the absence of one.
 *   cost      the same shape, in the second list. See the panel docblock.
 *
 * EVIDENCE IS TRUNCATED, NEVER SCROLLED, and `rows === null` is not an empty list: it means
 * this surface cannot NAME the models behind the count (the approval predicate is the
 * backend's and is not restated here), so the row says so and the onward link goes to the
 * filtered list whose own gated derive computes them.
 */
function AttentionRow({
  item, nowMs, onAct, onSelectModel,
}: {
  item: AttentionItem;
  nowMs: number;
  onAct: (target: AttentionTarget) => void;
  onSelectModel: (modelId: string) => void;
}) {
  // The retirement queue wins when it has entries, because it carries both AWS dates and
  // a plain model id does not. Only ONE evidence set renders, so `hidden` is counted
  // against whichever one that is -- counting it against the other produced a "+0 more".
  const usingSunsets = item.sunsets.length > 0;
  const shownSunsets = item.sunsets.slice(0, EVIDENCE_CAP);
  const shownRows = usingSunsets || item.rows === null ? [] : item.rows.slice(0, EVIDENCE_CAP);
  const hidden = usingSunsets
    ? item.sunsets.length - shownSunsets.length
    : item.rows === null ? 0 : item.rows.length - shownRows.length;
  // `rows === null` is NOT an empty list: this surface cannot name the models behind that
  // count. With a real count above zero the onward link is the only way to see them.
  const unnamed = item.rows === null && item.severity === 'present';

  return (
    <li className={`rounded-lg border p-2.5 ${INVERSION_CLASS[item.severity]}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span
            className={`tabular-nums shrink-0 leading-none ${
              item.severity === 'unknown'
                ? 'text-[13px] italic'
                : 'text-2xl font-semibold'
            }`}
          >
            {formatInversion(item.value)}
          </span>
          <div className="min-w-0">
            <div
              className="text-[12px] font-medium text-slate-800 cursor-help"
              title={item.hint}
            >
              {item.label}
              {item.value !== null && item.denominator !== null && (
                <span className="font-normal text-slate-400 tabular-nums">
                  {' '}of {item.denominator}
                </span>
              )}
            </div>
            {item.severity === 'unknown' && (
              <div className="text-[10px] text-slate-500 mt-0.5 italic leading-snug">
                A read did not answer, so this is not zero — and on a count like this one,
                zero is the most flattering value available.
              </div>
            )}
            {item.severity === 'none' && (
              <div className="text-[10px] text-emerald-700 mt-0.5 leading-snug">
                Measured, and genuinely none.
              </div>
            )}
            {item.rowsMatchCount === false && (
              <div className="text-[10px] text-amber-700 mt-0.5 leading-snug">
                {ROW_COUNT_MISMATCH}
              </div>
            )}

            {/* ---- the retirement queue: both AWS dates, each labelled ---- */}
            {shownSunsets.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-1.5">
                {shownSunsets.map((s) => (
                  <button
                    key={s.modelId}
                    type="button"
                    onClick={() => onSelectModel(s.modelId)}
                    title={s.detail}
                    className="text-[10px] px-1.5 py-0.5 rounded bg-white/70 border border-amber-200/60 text-amber-800 tabular-nums hover:border-amber-300"
                  >
                    {s.modelId} · sunsets {s.eolDay ?? SUNSET_NOT_PUBLISHED} · {s.daysLeftText}
                  </button>
                ))}
              </div>
            )}

            {/* ---- the models behind a count this screen CAN name ---- */}
            {shownSunsets.length === 0 && shownRows.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-1.5">
                {shownRows.map((r) => (
                  <button
                    key={r.model_id}
                    type="button"
                    onClick={() => onSelectModel(r.model_id)}
                    className="text-[10px] px-1.5 py-0.5 rounded bg-white/70 border border-slate-200/60 text-slate-700 hover:border-slate-300"
                  >
                    {r.model_id}
                    {r.lifecycle === 'LEGACY' && (
                      // The short form cannot say WHICH lifecycle date this is, and before
                      // 2026-11-03 it was the wrong one, so the word is "sunsets" (the date
                      // it STOPS SERVING) and the tooltip carries both dates with the AWS
                      // field each came from. A model that is in production, unevaluated
                      // AND past its mark is the worst row on this card, so the badge
                      // travels with the chip rather than living on another screen.
                      <span
                        className="ml-1 text-[10px] text-amber-700 bg-amber-50 border border-amber-200/60 rounded px-1 cursor-help"
                        title={sunsetDetail(r, nowMs)}
                      >
                        LEGACY{isoDay(r.eol_date) ? ` · sunsets ${isoDay(r.eol_date)}` : ''}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}

            {/* ---- the onward list: only when the evidence is short of the count ---- */}
            {item.list !== null && (hidden > 0 || unnamed) && (
              <button
                type="button"
                onClick={() => onAct(item.list!.target)}
                title={item.list.why}
                className="text-[10px] text-blue-600 hover:text-blue-700 font-medium mt-1"
              >
                {hidden > 0 ? `+${hidden} more — ` : ''}{item.list.label} →
              </button>
            )}
          </div>
        </div>

        {/* ---- THE ACT. A navigation, with what it lets you do in its tooltip. ---- */}
        {item.act !== null ? (
          <button
            type="button"
            onClick={() => onAct(item.act!.target)}
            title={item.act.why}
            className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 bg-white/80 border border-slate-300 text-slate-800 text-[11px] font-medium rounded-lg hover:bg-white hover:border-slate-400 transition-colors"
          >
            {item.act.label}
            <Icon name="arrow-right" className="w-3 h-3" />
          </button>
        ) : (
          <span
            className="shrink-0 text-[10px] text-slate-500 cursor-help"
            title={
              item.severity === 'none'
                ? 'Nothing to do: this was measured and it is zero. The row stays because a measured zero is a finding, and because the day it stops being zero this is where it will say so.'
                : 'No act is offered, because the read that would say whether there is anything to act on did not answer. Fixing the read comes first; the sources and the IAM actions behind them are in the collected-data panel at the foot of this page.'
            }
          >
            {item.severity === 'none' ? 'nothing to do' : 'cannot tell yet'}
          </span>
        )}
      </div>
    </li>
  );
}

/**
 * "N in production, M ever approved" — the module's one headline finding.
 *
 * A measured 0 is rendered as LOUDLY as a measured 9. Both counts are `number | null` and
 * a null is the read failing, which must not resolve into either an alarm or an all-clear:
 * with the approval count unknown, "more in production than approved" is a guess in the
 * flattering direction and is not made.
 */
function SpineHeadline({
  inProd, approved, total, recordApprovals, onAct,
}: {
  inProd: { count: number | null; unknown: number };
  approved: { count: number | null; unknown: number };
  total: number;
  /**
   * The approval row's OWN act, passed in rather than rebuilt here. Null when that row has
   * no act, which is the measured-clear case.
   *
   * Rendered ONLY on the `inverted` arm: there is nothing to record when approvals already
   * cover production, and nothing honest to offer when one of the two reads did not answer
   * — a button there would invite an operator to close a gap the card has just said it
   * cannot measure.
   */
  recordApprovals: AttentionAct | null;
  onAct: (target: AttentionTarget) => void;
}) {
  // One pure function owns this branch, so the "more in production than approved" verdict
  // is value-assertable rather than trapped in a ternary no test can reach.
  const verdict = approvalCoversProduction(inProd.count, approved.count);
  const comparable = verdict !== 'unknown';
  const inverted = verdict === 'inverted';

  return (
    <div
      className={`rounded-lg border p-3 ${
        !comparable
          ? 'border-slate-200/60 bg-slate-50'
          : inverted
            ? 'border-rose-300 bg-rose-50'
            : 'border-emerald-200/70 bg-emerald-50'
      }`}
    >
      <div className="flex items-start gap-3">
        <Icon
          name={!comparable ? 'information-circle' : inverted ? 'exclamation-triangle' : 'check-circle'}
          className={`w-4 h-4 mt-0.5 shrink-0 ${
            !comparable ? 'text-slate-400' : inverted ? 'text-rose-600' : 'text-emerald-600'
          }`}
        />
        <div className="min-w-0">
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className={`text-2xl font-semibold tabular-nums ${inverted ? 'text-rose-700' : 'text-slate-900'}`}>
              {inProd.count === null ? CANNOT_TELL : inProd.count}
            </span>
            <span className="text-[12px] text-slate-600">in production</span>
            <span className="text-slate-300">·</span>
            <span className={`text-2xl font-semibold tabular-nums ${inverted ? 'text-rose-700' : 'text-slate-900'}`}>
              {approved.count === null ? CANNOT_TELL : approved.count}
            </span>
            <span className="text-[12px] text-slate-600">ever approved</span>
            <span className="text-[11px] text-slate-400 tabular-nums">of {total} models</span>
          </div>
          {/* ── THE SENTENCE SAYS WHAT IT MEANS, AND THE PROVENANCE IS A TOOLTIP ──────────
              It used to read "More models are being invoked than have ever been approved.
              Both counts are measured, so this is a finding and not a gap in the data."
              The second clause is about DATA QUALITY, on the loudest card of the module's
              front door — a reader arriving to govern models was told, first, how to
              interpret the epistemology of two integers. It is a true and necessary
              statement, so it moved into the `title=` rather than being deleted; what
              replaces it on screen is the consequence. Same rule the rest of the module
              now follows: the method must be available, not permanently visible. */}
          <p
            className={`text-[12px] leading-snug mt-1 cursor-help ${
              !comparable ? 'text-slate-600' : inverted ? 'text-rose-800' : 'text-emerald-800'
            }`}
            title={
              !comparable
                ? 'One of the two reads did not answer, so no claim is made in either direction. Reading an unanswered approval store as "approvals cover production" would be the flattering half of that guess.'
                : inverted
                  ? 'Both counts are measured, so this is a finding and not a gap in the data. "In production" is the invocation log over the window this card discloses; "ever approved" is the approval store, which is append-only — so the gap is a real difference between what runs and what was decided, not a reporting lag.'
                  : 'Both counts are measured. "Ever approved" reads the append-only approval store, so this cannot be an artefact of a decision that was recorded and then lost.'
            }
          >
            {!comparable
              ? 'One of the two reads did not answer, so no claim is made in either direction.'
              : inverted
                ? 'More models are being invoked than have ever been approved — so models are '
                  + 'serving traffic that no one has signed off.'
                : 'Every model in production carries a recorded approval.'}
          </p>
          {(inProd.unknown > 0 || approved.unknown > 0) && (
            <div className="text-[10px] text-slate-500 mt-1 leading-snug">
              {inProd.unknown > 0 && `${inProd.unknown} model(s) have an unknown production state. `}
              {approved.unknown > 0 && `${approved.unknown} have an unknown approval state. `}
              Counted in neither number — these are floors, not totals.
            </div>
          )}
        </div>
        {inverted && recordApprovals !== null && (
          <button
            type="button"
            onClick={() => onAct(recordApprovals.target)}
            className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-rose-600 text-white text-xs font-medium rounded-lg hover:bg-rose-700 transition-colors"
            /* The ROW's own `why`, so the two cannot describe the same destination
               differently. It already states that arriving records nothing. */
            title={recordApprovals.why}
          >
            {recordApprovals.label}
            <Icon name="arrow-right" className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}

/** One cleared-but-idle model. `qualityPercent` returns null for unmeasured AND off-scale. */
function ReadyRow({ row }: { row: AwsModelOnboardingRow }) {
  const pct = qualityPercent(row);
  return (
    <tr className="border-b border-slate-100 last:border-0">
      <td className="py-1 pr-2">
        <span className="text-slate-800">{row.model_id}</span>
        {row.lifecycle === 'LEGACY' && (
          <span className="ml-1 text-[10px] text-amber-700 bg-amber-50 border border-amber-200/60 rounded px-1">
            LEGACY
          </span>
        )}
      </td>
      <td className="py-1 pr-2 text-right tabular-nums text-slate-600">
        {pct !== null
          ? `${pct.toFixed(1)}%`
          : row.quality_mean !== null && row.quality_mean !== undefined
            ? <span className="text-slate-500" title="This metric set is not scored 0-1, so it is not a percentage of anything.">{row.quality_mean.toFixed(4)} (off-scale)</span>
            : <span className="text-slate-400 italic text-[11px]">not measured</span>}
      </td>
      <td className="py-1 text-right tabular-nums text-slate-600">
        {row.records_scored === null || row.records_scored === undefined
          ? <span className="text-slate-400 italic text-[11px]">not measured</span>
          : row.records_scored.toLocaleString()}
      </td>
    </tr>
  );
}

// ─────────────────────── Availability & Routing Tab ───────────────────────

function statusTone(status: string): string {
  const s = (status || '').toUpperCase();
  if (s === 'ACTIVE' || s === 'AVAILABLE') return 'bg-emerald-100 text-emerald-700';
  if (s === 'CREATING' || s === 'UPDATING') return 'bg-blue-100 text-blue-700';
  if (s === 'FAILED' || s === 'DELETING') return 'bg-rose-100 text-rose-700';
  return 'bg-slate-100 text-slate-600';
}

function lifecycleTone(status: string): string {
  const s = (status || '').toUpperCase();
  if (s === 'ACTIVE') return 'bg-emerald-100 text-emerald-700';
  if (s === 'LEGACY') return 'bg-amber-100 text-amber-700';
  return 'bg-slate-100 text-slate-600';
}

/**
 * The governed regions whose list call actually returned this row, and a flag when that set
 * is smaller than the set any row came back from.
 *
 * Partial listing is a real constraint, not a rendering quirk: the resource exists in the
 * account, but it is not reachable from every region under governance, so an invoke routed
 * to one of the others fails at call time. That is invisible in a per-account row count.
 *
 * `denom` is derived from the rows themselves (distinct regions across all of them) rather
 * than from the fan-out provenance on purpose. Provenance says which regions ANSWERED; a
 * region can answer and legitimately not offer the resource. Using `queried` as the
 * denominator would flag every row whenever one region was unreachable, which is a coverage
 * problem the RegionCoverageBadge already reports in the header — not a per-row constraint.
 */
function ListedInCell({ regions, denom, subject }: { regions: string[]; denom: number; subject: string }) {
  if (regions.length === 0) return <span className="text-[10px] text-slate-400">—</span>;
  const partial = denom > 1 && regions.length < denom;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {regions.map(r => (
        <span
          key={r}
          className={`text-[10px] px-1.5 py-0.5 rounded font-mono border ${
            partial ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-slate-100 text-slate-600 border-slate-200'
          }`}
        >
          {r}
        </span>
      ))}
      {partial && (
        <span
          className="inline-flex text-amber-600"
          title={`${subject} was returned by ${regions.length} of the ${denom} governed regions that answered, so it cannot be invoked from the rest.`}
        >
          <Icon name="exclamation-triangle" className="w-3 h-3 shrink-0" />
        </span>
      )}
    </div>
  );
}

function AvailabilityRoutingTab() {
  // Foundation-model catalog comes from the shared hook — the same source the rest
  // of the page uses — so we reuse it rather than adding a second catalog fetch.
  const { catalog, catalogLive, loading: catalogLoading } = useGovernModels();

  const [profiles, setProfiles] = useState<AwsInferenceProfilesResponse | null>(null);
  const [routers, setRouters] = useState<AwsPromptRoutersResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.allSettled([
      governModelsApi.inferenceProfiles(),
      governModelsApi.promptRouters(),
    ]).then(([p, r]) => {
      if (cancelled) return;
      if (p.status === 'fulfilled') setProfiles(p.value);
      if (r.status === 'fulfilled') setRouters(r.value);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const byProvider = useMemo(() => {
    const m = new Map<string, number>();
    (catalog?.models ?? []).forEach(mod => m.set(mod.provider || 'Unknown', (m.get(mod.provider || 'Unknown') || 0) + 1));
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]);
  }, [catalog]);

  const byModality = useMemo(() => {
    const m = new Map<string, number>();
    (catalog?.models ?? []).forEach(mod => (mod.input_modalities || []).forEach(mo => m.set(mo, (m.get(mo) || 0) + 1)));
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]);
  }, [catalog]);

  const byLifecycle = useMemo(() => {
    const m = new Map<string, number>();
    // Through `lifecycleBucket`, never `|| 'ACTIVE'`. A null lifecycle means AWS published
    // no status, and bucketing it as ACTIVE inflates the healthy count with models nobody
    // measured. UNREPORTED is its own bucket so the three sum to the catalog total.
    (catalog?.models ?? []).forEach(mod => {
      const bucket = lifecycleBucket(mod.lifecycle);
      m.set(bucket, (m.get(bucket) ?? 0) + 1);
    });
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]);
  }, [catalog]);

  // Per-region model counts, derived from each model's own `available_regions`. This is a
  // different question from the RegionCoverageBadge in the header: the badge says which
  // regions answered, this says which regions actually list each model. The headline
  // "Models" tile is the UNION across regions, so it is larger than any single region's
  // catalog — that gap is what this strip exists to make visible.
  const byRegion = useMemo(() => {
    const m = new Map<string, number>();
    (catalog?.models ?? []).forEach(mod => (mod.available_regions ?? []).forEach(r => m.set(r, (m.get(r) || 0) + 1)));
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]);
  }, [catalog]);

  // Models listed in only some of the regions that returned a catalog. Calling one of these
  // from a region that does not list it fails at invoke time, which is much later and more
  // expensive than noticing it here.
  const partialModels = useMemo(() => {
    const answered = byRegion.length;
    if (answered < 2) return [];
    return (catalog?.models ?? []).filter(
      mod => (mod.available_regions ?? []).length > 0 && mod.available_regions.length < answered,
    );
  }, [catalog, byRegion]);

  // Denominators for the "Listed In" columns, taken from the rows rather than provenance —
  // see ListedInCell for why. Profiles and routers are separate list calls, so they get
  // separate denominators; borrowing one for the other would mislabel rows as partial.
  const profileRegionDenom = useMemo(
    () => new Set((profiles?.profiles ?? []).flatMap(p => p.available_regions ?? [])).size,
    [profiles],
  );
  const routerRegionDenom = useMemo(
    () => new Set((routers?.routers ?? []).flatMap(r => r.available_regions ?? [])).size,
    [routers],
  );

  return (
    <div className="space-y-6">
      {/* Section A — Foundation Model Availability (reuses the shared catalog) */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-center gap-2 mb-4">
          <Icon name="cube" className="w-4 h-4 text-slate-500" />
          <span className="text-sm font-semibold text-slate-900">Foundation Model Availability</span>
          {catalogLive
            ? <LiveDataBadge source="Bedrock ListFoundationModels" detail="Live foundation-model catalog from your AWS account" />
            : <span className="text-[10px] text-slate-400">{catalogLoading ? 'loading...' : 'catalog unavailable'}</span>}
          {/* Model availability genuinely differs by region, so an unreachable region does not
              just shrink a count — it hides models that only exist there. */}
          {catalogLive && <RegionCoverageBadge regions={catalog?.regions} noun="Model availability" />}
          <span className="ml-auto text-[10px] text-slate-400">What models this account can invoke</span>
        </div>

        {catalogLoading && !catalog ? (
          <div className="h-24 flex items-center justify-center text-sm text-slate-400">Loading model catalog...</div>
        ) : !catalog || catalog.total === 0 ? (
          <div className="h-24 flex flex-col items-center justify-center text-sm text-slate-400">
            <span>No foundation models available</span>
            <span className="text-[11px] text-slate-400 mt-1">{catalog?.note || 'Bedrock catalog not reachable'}</span>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
              <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
                <div className="text-[10px] text-slate-400 uppercase tracking-wide">Models</div>
                <div className="text-xl font-semibold text-slate-900 tabular-nums">{catalog.total}</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
                <div className="text-[10px] text-slate-400 uppercase tracking-wide">Active</div>
                <div className="text-xl font-semibold text-emerald-600 tabular-nums">{catalog.active}</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
                <div className="text-[10px] text-slate-400 uppercase tracking-wide">Providers</div>
                <div className="text-xl font-semibold text-slate-900 tabular-nums">{catalog.providers.length}</div>
              </div>
              <div className="bg-slate-50 rounded-lg p-3 border border-slate-100">
                <div className="text-[10px] text-slate-400 uppercase tracking-wide">Modalities</div>
                <div className="text-xl font-semibold text-slate-900 tabular-nums">{byModality.length}</div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide mb-2">By Provider</div>
                <div className="flex flex-wrap gap-1.5">
                  {byProvider.map(([name, count]) => (
                    <span key={name} className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                      {name}<span className="text-slate-400 tabular-nums">{count}</span>
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide mb-2">By Modality (input)</div>
                <div className="flex flex-wrap gap-1.5">
                  {byModality.map(([name, count]) => (
                    <span key={name} className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-violet-50 text-violet-700 border border-violet-100">
                      {name}<span className="text-violet-400 tabular-nums">{count}</span>
                    </span>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide mb-2">By Lifecycle</div>
                <div className="flex flex-wrap gap-1.5">
                  {byLifecycle.map(([name, count]) => (
                    <span key={name} className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full ${lifecycleTone(name)}`}>
                      {name}<span className="opacity-60 tabular-nums">{count}</span>
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* Only worth showing once more than one region returned a catalog — with a single
                region every model is trivially available in "all" of them and the strip would
                just restate the Models tile. */}
            {byRegion.length > 1 && (
              <div className="mt-4 pt-4 border-t border-slate-100">
                <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wide mb-2">
                  By Region (models each region lists)
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {byRegion.map(([region, count]) => (
                    <span
                      key={region}
                      className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 border border-sky-100 font-mono"
                      title={`${region} lists ${count} of the ${catalog.total} models shown above. The Models tile is the union across regions, so it is larger than what any one region can invoke.`}
                    >
                      {region}<span className="text-sky-400 tabular-nums">{count}</span>
                    </span>
                  ))}
                </div>
                {partialModels.length > 0 && (
                  <div
                    className="flex items-start gap-1.5 mt-2 text-[10px] text-amber-700"
                    title={`Not listed in all ${byRegion.length} regions: ${partialModels.slice(0, 12).map(m => `${m.model_id} (${m.available_regions.join(', ')})`).join('; ')}${partialModels.length > 12 ? `; and ${partialModels.length - 12} more` : ''}`}
                  >
                    <Icon name="exclamation-triangle" className="w-3 h-3 shrink-0 mt-px" />
                    <span>
                      <strong className="tabular-nums">{partialModels.length}</strong> of {catalog.total} models are not
                      listed in every region. Routing one to a region that does not list it fails at invoke time, not at
                      deploy time.
                    </span>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Section A2 — MOVED OUT OF THIS TAB on 2026-11-05, to the Operate section root.
          It used to sit here, immediately after the catalog breakdown, because the "By
          Lifecycle" strip above reports how many models AWS has deprecated and that number
          has no operational meaning on its own.

          WHY IT MOVED. Measured by driving the deployed build: arriving at Operate showed
          ZERO acts, because this card — which carries the only act on the whole section —
          lived on the `availability` sub-tab while the DEFAULT sub-tab is `monitoring`. The
          act existed and was one click off the arrival path. It is now mounted once at the
          Operate root, above the sub-tab strip, so every Operate sub-tab shows the finding
          and its act. Mounted ONCE, not copied: two copies would each own a read and would
          disagree the moment one of them went stale. */}

      {/* Section B — Inference Profiles */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-center gap-2 mb-4">
          <Icon name="globe-alt" className="w-4 h-4 text-slate-500" />
          <span className="text-sm font-semibold text-slate-900">Inference Profiles</span>
          {profiles?.live
            ? <LiveDataBadge source="Bedrock ListInferenceProfiles" detail="Live inference profiles from your AWS account" />
            : <span className="text-[10px] text-slate-400">{loading ? 'loading...' : 'unavailable'}</span>}
          {/* Three region facts on this card, and they are distinct. This badge: how much of
              the fan-out succeeded. "Routes To": where a profile sends traffic. "Listed In":
              which governed regions returned that profile at all. A profile that routes to
              five regions can still have been listed from one. */}
          {profiles?.live && <RegionCoverageBadge regions={profiles.regions} noun="Profile counts" />}
          {profiles?.live && (
            <span className="ml-auto text-[10px] text-slate-400">
              {profiles.total} total · {profiles.system_defined} system · {profiles.application_defined} application
            </span>
          )}
        </div>

        {loading && !profiles ? (
          <div className="h-24 flex items-center justify-center text-sm text-slate-400">Loading inference profiles...</div>
        ) : !profiles?.profiles || profiles.profiles.length === 0 ? (
          <div className="h-24 flex flex-col items-center justify-center text-sm text-slate-400">
            <span>No inference profiles found</span>
            <span className="text-[11px] text-slate-400 mt-1">{profiles?.note || 'Cross-region and application-defined profiles will appear here'}</span>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-slate-400 border-b border-slate-200/60">
                  <th className="py-2 pr-3 font-medium">Name</th>
                  <th className="py-2 pr-3 font-medium">Type</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3 font-medium text-right">Models</th>
                  {/* Renamed from the ambiguous "Regions". These two columns answer different
                      questions and used to be indistinguishable in the header. */}
                  <th className="py-2 pr-3 font-medium" title="Regions this profile routes inference traffic TO.">Routes To</th>
                  <th className="py-2 pr-3 font-medium" title="Governed regions whose ListInferenceProfiles call returned this profile. A profile can route to five regions and still be listed from only one.">Listed In</th>
                </tr>
              </thead>
              <tbody>
                {profiles.profiles.map((p) => (
                  <tr key={p.id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50/60">
                    <td className="py-2 pr-3">
                      <div className="font-medium text-slate-800">{p.name}</div>
                      <div className="text-[10px] text-slate-400 font-mono truncate max-w-[280px]" title={p.id}>{p.id}</div>
                    </td>
                    <td className="py-2 pr-3">
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                        {p.type === 'SYSTEM_DEFINED' ? 'System' : p.type === 'APPLICATION_DEFINED' ? 'Application' : (p.type || '—')}
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${statusTone(p.status)}`}>{p.status || '—'}</span>
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-700">{p.model_count}</td>
                    <td className="py-2 pr-3">
                      <div className="flex flex-wrap gap-1">
                        {p.regions.length > 0
                          ? p.regions.map(r => <span key={r} className="text-[10px] px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-100 font-mono">{r}</span>)
                          : <span className="text-[10px] text-slate-400">—</span>}
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      <ListedInCell
                        regions={p.available_regions ?? []}
                        denom={profileRegionDenom}
                        subject={`Profile "${p.name}"`}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Section C — Prompt Routers */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
        <div className="flex items-center gap-2 mb-4">
          <Icon name="arrows-right-left" className="w-4 h-4 text-slate-500" />
          <span className="text-sm font-semibold text-slate-900">Prompt Routers</span>
          {routers?.live
            ? <LiveDataBadge source="Bedrock ListPromptRouters" detail="Live intelligent prompt routers from your AWS account" />
            : <span className="text-[10px] text-slate-400">{loading ? 'loading...' : 'unavailable'}</span>}
          {routers?.live && <RegionCoverageBadge regions={routers.regions} noun="Router counts" />}
          {routers?.live && <span className="ml-auto text-[10px] text-slate-400">{routers.total} total</span>}
        </div>

        {loading && !routers ? (
          <div className="h-24 flex items-center justify-center text-sm text-slate-400">Loading prompt routers...</div>
        ) : !routers?.routers || routers.routers.length === 0 ? (
          <div className="h-24 flex flex-col items-center justify-center text-sm text-slate-400">
            <span>No prompt routers found</span>
            <span className="text-[11px] text-slate-400 mt-1">{routers?.note || 'Intelligent routers that select a model per request will appear here'}</span>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-slate-400 border-b border-slate-200/60">
                  <th className="py-2 pr-3 font-medium">Name</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3 font-medium text-right">Models</th>
                  <th className="py-2 pr-3 font-medium">Fallback Model</th>
                  {/* AWS default routers carry the same name in every region, so the backend
                      dedupes by name. A router listed in fewer regions than its peers is
                      therefore a genuine per-region gap, not a duplicate-collapse artifact. */}
                  <th className="py-2 pr-3 font-medium" title="Governed regions whose ListPromptRouters call returned this router.">Listed In</th>
                </tr>
              </thead>
              <tbody>
                {routers.routers.map((r) => (
                  <tr key={r.name} className="border-b border-slate-100 last:border-0 hover:bg-slate-50/60">
                    <td className="py-2 pr-3">
                      <div className="font-medium text-slate-800">{r.name}</div>
                      {r.description && <div className="text-[10px] text-slate-400 truncate max-w-[280px]" title={r.description}>{r.description}</div>}
                    </td>
                    <td className="py-2 pr-3">
                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${statusTone(r.status)}`}>{r.status || '—'}</span>
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-700">{r.model_count}</td>
                    <td className="py-2 pr-3">
                      {r.fallback_model
                        ? <span className="text-[11px] font-mono text-slate-600 truncate max-w-[260px] inline-block align-bottom" title={r.fallback_model}>{r.fallback_model}</span>
                        : <span className="text-[10px] text-slate-400">—</span>}
                    </td>
                    <td className="py-2 pr-3">
                      <ListedInCell
                        regions={r.available_regions ?? []}
                        denom={routerRegionDenom}
                        subject={`Router "${r.name}"`}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ─────────────────────────── Evaluations Tab ───────────────────────────

interface EvaluationsTabProps {
  modelId: string;
  subTab: EvalSubTab;
  onSubTabChange: (tab: EvalSubTab) => void;
  onNavigateTab: (tab: string) => void;
  onSelectModel: (modelId: string) => void;
}

function EvaluationsTab({ modelId, subTab, onSubTabChange, onNavigateTab, onSelectModel }: EvaluationsTabProps) {
  return (
    <div className="space-y-4">
      {/* Sub-tab navigation */}
      <SubTabList label="Evaluation types">
        <SubTabButton active={subTab === 'model-evals'} onClick={() => onSubTabChange('model-evals')} controls="panel-model-evals">
          Model Evaluations
        </SubTabButton>
        <SubTabButton active={subTab === 'rag'} onClick={() => onSubTabChange('rag')} controls="panel-rag">
          RAG Evaluation
        </SubTabButton>
        <SubTabButton active={subTab === 'drift'} onClick={() => onSubTabChange('drift')} controls="panel-drift">
          Drift
        </SubTabButton>
        <SubTabButton active={subTab === 'gate'} onClick={() => onSubTabChange('gate')} controls="panel-gate">
          Deployment Gate
        </SubTabButton>
      </SubTabList>

      {/* Sub-tab content */}
      {subTab === 'model-evals' && <div id="panel-model-evals" role="tabpanel"><ModelEvaluations modelId={modelId} /></div>}
      {subTab === 'rag' && <div id="panel-rag" role="tabpanel"><RagEvaluations modelId={modelId} onNavigateTab={onNavigateTab} /></div>}
      {/* Drift on its own panel since 2026-11-09 — see the note on EVAL_SUB_TABS. It owns
          its own read, so mounting it here means that read happens when a reader asks for
          it rather than on every arrival at the section. */}
      {subTab === 'drift' && <div id="panel-drift" role="tabpanel"><ModelDriftPanel /></div>}
      {subTab === 'gate' && (
        <div id="panel-gate" role="tabpanel" className="space-y-3">
          {/* THE ACT FOR STAGE 4, added 2026-11-10. The gate could only REPORT its
              verdicts: the thresholds came from environment config, so changing the policy
              meant a redeploy. It is a stored policy with provenance now, and this is
              where it is set - ABOVE the verdicts it produces, because a reader who
              disagrees with a verdict is looking for the policy that caused it. */}
          <GateThresholdArm />
          <DeploymentGate
            modelId={modelId}
            onSelectModel={onSelectModel}
            onNavigateTab={onNavigateTab}
          />
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════ 4. Approve Tab ═══════════════════════════

/**
 * ApproveTab — the approval decision, promoted out of the Registry tab.
 *
 * `ModelApprovalPanel` mounts with no props and reads four real surfaces; nothing about it
 * changed. What changed is where it lives. It used to render ABOVE the Registry table,
 * which made the module's worst finding a sub-heading of an inventory list. A reader
 * navigating to "Registry" is asking what we have, not what we have decided.
 *
 * PROVENANCE OF THAT FINDING, AND IT IS CONTESTED. Do not restate either number as
 * measured fact without re-reading `GET /api/v1/govern/models/onboarding` yourself:
 *
 *   · RELAYED to me 2026-11-03 in the brief for this change, NOT independently verified:
 *     the spine reports 0 of 134 models approved with `approvals_measured: true` — i.e. a
 *     MEASURED zero.
 *   · MEASURED 2026-11-02 and written down in the docblock of
 *     `src/tests/test_deployment_gate_repoint.test.ts`: `approved === null` on ALL 134
 *     rows BECAUSE THE APPROVAL STORE IS UNPROVISIONED — i.e. `approvals_measured: false`
 *     and a failed read.
 *
 * Those are different findings. "Nobody has approved anything" is an indictment; "we
 * cannot tell" is a blind spot, and only the first belongs in front of a customer. The
 * backend makes them genuinely distinguishable —
 * `govern_model_onboarding_service.py:410` is
 * `approved = approvals.get(cid, False) if approvals_measured else None` — and that
 * service was itself being edited on 2026-11-03, so the two readings may both have been
 * true on their own day. The panel does not care either way: it derives from the response
 * and renders unknown as unknown.
 *
 * The drill-through goes to LEVEL 2 of the overview for the `approve` stage, because the
 * panel reports posture and that list holds the rows behind it.
 *
 * ═══════════ 2026-11-04: THE TAB COULD NOT APPROVE, AND NOW IT CAN ═══════════
 *
 * MEASURED IN THE BROWSER by the operator, who tried to approve a model through the UI,
 * could not, and had to use the API: this tab mounted `<ModelApprovalPanel />` with NO
 * PROPS. The panel scopes every verdict and every control to a canonical model id, so with
 * no model in scope `canonicalId` was null and the create / approve / deny controls all took
 * their null arms — **zero buttons matching /open deploy approval/ on `/govern/models/
 * approve`**. The whole create path existed in that file, gated behind a two-step confirm,
 * and was reachable from no screen in the product. The module's headline finding is "no
 * model carries an approval", and until that day nothing had ever been approved through it.
 *
 * WHAT IT GETS NOW, and the mechanism is REUSED rather than new: `?model=`, the same URL
 * param the Evaluate and Evidence sections' "Inspecting model" pill writes, read here off
 * the URL and handed to the panel. The panel renders the chooser itself, over the rows it
 * ALREADY reads — so this costs no extra request — and preselects the model serving the most
 * traffic with no approval on record. `onSelectModel` is `changeModel`, the same writer the
 * pill uses: A URL MAY PRESELECT, A URL MAY NEVER ACT. The param only changes which model
 * the panel is about; every write still opens from local state on a click and asks for a
 * second confirmation.
 */
function ApproveTab({
  modelParam, scope, onClearScope, onSelectModel, onSeeApprovalStage,
}: {
  /**
   * `?model=` VERBATIM, never the pill's coerced value.
   *
   * The pill validates against `MODELS` and falls back to `MODELS[0]`, which is right for a
   * selector drawn from that list and wrong here: a decision is recorded against a canonical
   * catalog id, so a coerced value would scope the approval controls to an illustrative
   * model while the address bar named a real one.
   */
  modelParam: string | null;
  /** `?scope=` verbatim; the panel resolves it against the rows it already reads. */
  scope: string | null;
  onClearScope: () => void;
  onSelectModel: (modelId: string) => void;
  onSeeApprovalStage: () => void;
}) {
  return (
    <div className="space-y-4">
      {/* THE SHARED OPENER. This section and Enforce already carried "Stage N of the loop";
          the pattern is now one component so the other five cannot each invent their own
          and these two cannot drift apart. The four-line paragraph that used to sit here
          moved into the heading's `title=` verbatim — the house rule is that a method must
          be available, not permanently visible, and this file is capped at 12 paragraphs.

          `what` CORRECTED 2026-11-12. It ended "...where the control is built and is
          refusing to attach". The refusal ended on 2026-11-11 when `d538cb32` narrowed two
          unsatisfiable guards and drove `iam:PutRolePolicy` on nine roles, then reverted it.
          Corrected here as well as on the Enforce section itself, because this sentence
          sends a reader THERE — and a cross-reference that describes its destination
          wrongly is worse than no cross-reference at all. */}
      <SectionOpener
        stage="approve"
        title="Approve"
        what="A recorded decision that a model may be used, and by whom. Approving a model RECORDS a decision; it does not restrict anything. The stage that would PREVENT an unapproved model from being invoked is on the Enforce section, where the control is built and proven — it has been applied to nine roles and reverted — with nothing attached today."
        action={(
          <button
            onClick={onSeeApprovalStage}
            className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 text-slate-700 text-xs font-medium rounded-lg hover:bg-slate-50 transition-colors"
          >
            List the models at this stage
            <Icon name="arrow-right" className="w-3.5 h-3.5" />
          </button>
        )}
      />
      <ModelApprovalPanel
        modelId={modelParam}
        scope={scope}
        onClearScope={onClearScope}
        onSelectModel={onSelectModel}
      />
    </div>
  );
}

// ═══════════════════════════ 6. Enforce Tab ═══════════════════════════

/**
 * EnforceTab — the seventh stage, which does not exist, given a tab.
 *
 * WHY A TAB AND NOT A PANEL. Six stages of this module's loop observe. The seventh is the
 * only one that would PREVENT anything, and nothing implements it. That was already stated
 * — once, correctly, in `ENFORCE_GAP` — and rendered as the LAST panel of the loop view,
 * below the six stage cards and a dashed "the loop does not close" divider. A reader who
 * stops scrolling sees six working stages. A tab bar in lifecycle order cannot hide it.
 *
 * EVERY SENTENCE HERE COMES FROM `ENFORCE_GAP`, imported, never restated. That const is
 * the single source for this claim precisely so no rendered string can drift from it — and
 * it is value-gated in `test_model_loop_derive.test.ts`, including an assertion that its
 * verdict does NOT match /enforced|closed|complete/. Re-typing any of this here would move
 * the claim outside that gate. If you need to change what AVA says about enforcement,
 * change the const.
 *
 * NO BADGE, DELIBERATELY. There is no read behind this surface, so a `LiveDataBadge` would
 * be false and a `MockDataBadge` would be worse — it would frame a measured absence as
 * seeded demo content. What this surface has instead is `ENFORCE_GAP.method`, the
 * predicate: a traversal of the invocation path finding no file under `backend/src` that
 * both reads an approval decision and calls bedrock-runtime `invoke_model`. The method
 * line is the provenance.
 *
 * ──────────────────────────────── SEAM ────────────────────────────────
 * A PLAN-ONLY READ IS BEING SPECIFIED SEPARATELY and is NOT wired here. When it lands it
 * belongs in this component, below the gap statement, and it must stay a READ: enumerate
 * the principals that hold `bedrock:InvokeModel` and report what a Deny would cover. It
 * must NOT create, attach, or simulate-then-apply a policy from this surface. Nothing in
 * this file performs a write today and this tab must not be the first.
 * ──────────────────────────────────────────────────────────────────────
 */
function EnforceTab({ onSeePipeline }: { onSeePipeline: () => void }) {
  return (
    <div className="space-y-4">
      {/* THE SHARED OPENER, so this section announces itself the same way the other six do.
          The rose card below KEEPS its own weight on purpose: this is the one stage whose
          control is not currently attached, and flattening that into a neutral header would
          make the module's biggest gap the quietest thing on the screen. The opener states
          the position; the card states the finding.

          CORRECTED 2026-11-12: this comment said "this is the one stage with no mechanism
          behind it". There IS a mechanism and it has been exercised — `d538cb32` applied
          `iam:PutRolePolicy` to nine roles on 2026-11-11 and reverted it, verified by
          reading each policy back. The gap is that nothing is attached, which is a choice,
          not an absence. Kept the card's visual weight anyway: "built, proven, and switched
          off" is still the module's biggest gap and still the thing a reviewer must see. */}
      <SectionOpener
        stage="enforce"
        title="Enforce"
        what={`${ENFORCE_GAP.what} ${ENFORCE_GAP.why}`}
        verdict={{ text: ENFORCE_GAP.verdict, measured: true }}
      />
      <div className="rounded-xl border-2 border-dashed border-rose-300 bg-rose-50/60 p-5">
        <div className="flex items-start gap-3">
          <Icon name="shield-exclamation" className="w-6 h-6 text-rose-600 mt-0.5 shrink-0" />
          <div className="min-w-0">
            {/* ── THE CHIP AND THE HEADING BOTH ASSERTED A LIVE STATE, 2026-11-14 ──────
                The chip read "nothing attached" and the heading "What would be prevented,
                and is not". Both were true until a canary attach landed on 2026-11-13, and
                both are the last survivors of the sweep that corrected `ENFORCE_GAP` — a
                hardcoded chip is the easiest thing to miss, because it carries no field
                reference to grep for.

                Like the verdict above it, this renders at MOUNT, before the click-gated
                deny plan is fetched, so it cannot know what is attached. It therefore
                states the QUESTION rather than an answer, and the panel below — which
                measures `attached` per in-plan role via `iam:GetRolePolicy` — supplies the
                answer with the roles named. */}
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-base font-semibold text-rose-800">
                What this stage prevents, and what it does not reach
              </h3>
              <span
                className="text-[10px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-medium"
                title="Whether the Deny is attached right now is measured by the plan below, per in-plan role. This card renders before that read runs, so it does not assert either answer."
              >
                attachment measured below
              </span>
            </div>
            <p className="text-xs text-rose-800 mt-2 leading-snug font-medium">
              {ENFORCE_GAP.what}
            </p>

            {/* ── THE MECHANISM, FIRST AND ON ITS OWN ────────────────────────────────────
                An operator read this card and asked whether an IAM policy could be used,
                when an IAM policy IS the control. It was buried mid-paragraph behind the
                SCP material. It leads now, and it is the only thing at body weight. */}
            <p className="text-[11px] text-slate-700 mt-3 leading-snug max-w-3xl">
              {ENFORCE_GAP.mechanism}
            </p>

            {/* ── THE LIMITS, AS A LIST ──────────────────────────────────────────────────
                Three clauses that were a semicolon run-on inside `why`. They are the honest
                cost of choosing IAM over an SCP and the thing a reviewer must weigh, so they
                are scannable rather than buried. Rendered from `ENFORCE_GAP.limits`, so the
                composed `why` sentence and this list cannot disagree. */}
            {/* ── EACH LIMIT WITH HOW IT SCALES OUT ─────────────────────────────────────
                Operator direction: "if we control role and principal creation then we can
                control this at scale, but the SCP is the scaling way." That is an
                architectural claim and it is right — a per-principal control scales exactly
                as far as you control principal creation.

                THE HONESTY CONSTRAINT IS THE WHOLE DESIGN HERE. A mitigation is a PATH, not
                a STATE, and none of these is implemented. So every row renders the limit at
                body weight, the mitigation in muted text explicitly labelled "To scale
                this", and a `not in place` chip driven by `limit.inPlace` rather than by a
                hardcoded string. Listing mitigations without that chip would read as
                "handled" — reassuring and wrong, which is worse than the bare limits this
                replaced. When one is genuinely implemented, flipping `inPlace` in the
                derive is the change; no prose on this card moves. */}
            <div className="mt-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                What this control cannot reach, and how it scales out
              </div>
              <ul className="mt-1.5 space-y-2">
                {ENFORCE_GAP.limits.map((limit) => (
                  <li key={limit.limit} className="flex items-start gap-1.5">
                    <Icon
                      name="exclamation-triangle"
                      className={`w-3 h-3 mt-0.5 shrink-0 ${limit.inPlace ? 'text-emerald-500' : 'text-amber-500'}`}
                    />
                    <div className="min-w-0">
                      <div className="text-[11px] text-slate-700 leading-snug">
                        {limit.limit.charAt(0).toUpperCase() + limit.limit.slice(1)}.
                      </div>
                      <div className="text-[10px] text-slate-500 leading-snug mt-0.5">
                        <span className="font-medium text-slate-600">To scale this: </span>
                        {limit.mitigation}
                        <span
                          className={`ml-1 text-[9px] px-1 py-0.5 rounded font-medium align-middle ${
                            limit.inPlace
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-slate-200 text-slate-600'
                          }`}
                          title={limit.inPlace
                            ? 'This mitigation is implemented in this deployment.'
                            : 'This is the path to closing the limit, NOT something this deployment does today. Nothing here claims it is handled.'}
                        >
                          {limit.inPlace ? 'in place' : 'not in place'}
                        </span>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </div>

            {/* ── THE METHOD, BEHIND A DISCLOSURE ───────────────────────────────────────
                ~250 words of measurement detail that rendered IN FULL here, which is most
                of why this tab read as a document rather than a surface. Every other panel
                in this module puts its method behind a `<details>`; this one did not.

                THE SUMMARY ANNOUNCES WHAT IS INSIDE, which is the convention's actual point
                (`drift/ModelDriftPanel.tsx`: "a collapsed card must not be able to hide
                that a note arrived at all"). So the two findings a reader most needs — that
                the Deny is proven, and that applying the current plan would still prevent
                nothing — are named on the summary line, collapsed or not. */}
            {/* ── THE SCALING PATH, ON THE CARD ─────────────────────────────────────────
                Operator: "the SCP is the scaling way." It belongs here rather than behind
                the disclosure, because it is the DESTINATION of the three rows above — an
                SCP is account-wide regardless of principal, covers principals that do not
                exist yet, and cannot be removed from inside the account, so it answers all
                three at once instead of one at a time.

                It was behind the disclosure until the prose ceiling was resolved honestly.
                `ModelManagement.tsx` sits at 10 rendered paragraphs and promoting this made
                11. The slot came from the `<details>` below: its body was a `<p>`, and the
                prose gate's own docblock states that moving a string "behind `<details>`"
                reduces the count — which is only true if the body is not itself a
                paragraph. `drift/ModelDriftPanel.tsx` already uses a `<div>` there; this
                file was the odd one out. So the method note became a `<div>` inside its
                disclosure, which is the sanctioned shape, and the freed slot went to the
                sentence a customer actually needs to see. */}
            <p className="text-[10px] text-slate-600 mt-2.5 leading-snug max-w-3xl border-l-2 border-slate-300 pl-2">
              {ENFORCE_GAP.scp}
            </p>

            <details className="mt-3 pt-2 border-t border-rose-200/70">
              <summary className="text-[10px] text-slate-500 cursor-pointer select-none">
                <span className="font-medium text-slate-600">Method</span>
                {' '}· the Deny is proven to prevent, and applying today&apos;s plan would
                {' '}still stop nothing
                <span className="text-slate-400"> · click to expand</span>
              </summary>
              <div className="text-[10px] text-slate-500 mt-1.5 leading-snug max-w-3xl">
                {ENFORCE_GAP.method}
              </div>
            </details>
            {/* The one sentence that keeps the panel below from reading as a control. It is
                `ENFORCE_GAP.plan`, not a local string: the claim "a plan exists, a control
                does not" is now made on two surfaces and must not drift between them. */}
            <div className="text-[11px] text-rose-900 mt-3 leading-snug max-w-3xl font-medium">
              {ENFORCE_GAP.plan}
            </div>
          </div>
        </div>
      </div>

      {/* THE PLAN. Wired 2026-11-05; before that this endpoint had zero consumers in
          frontend/src and the section held only the statement above. It fetches on an
          explicit action, never on mount - the read re-runs a billable Logs Insights query
          every time. */}
      <ModelDenyPlanPanel />

      {/* THE SCALING ARM, beneath the IAM one and in that order on purpose. The IAM Deny is
          the control that WORKS here and is proven to prevent; the SCP is the one that
          scales but cannot take effect in this organization (one account, and it is the
          management account). Putting the scaling story first would lead with the thing a
          reader cannot use today.

          Lazy, matching the panel above, so the Enforce tab's arrival cost is unchanged.
          Unlike the deny plan this panel DOES fetch on mount — it reads Organizations
          metadata and the onboarding spine rather than a billable Logs Insights query. */}
      <Suspense fallback={<div className={`${CARD} p-4 h-24 animate-pulse`} />}>
        <ModelScpPanel />
      </Suspense>

      {/* THE OTHER DIRECTION, and the reason it is a third panel rather than a section of
          the first: the two panels above plan over a UNION of principals, which is a FLOOR,
          and this one publishes a DIFFERENCE, which is a CEILING. Both are counts of IAM
          roles that could invoke, erring in opposite directions — so they are rendered as
          separate surfaces each carrying its own bound rather than as neighbouring numbers
          a reader would naturally compare.

          It answers the half of "do agents act only within their permissions?" that nothing
          else here answers: AVA reads who DID invoke well and never published who COULD and
          did not. There is deliberately NO act on it — the evidence is a ceiling, so a
          revoke control would invite breaking an agent that last invoked the day before the
          window opened. */}
      <Suspense fallback={<div className={`${CARD} p-4 h-24 animate-pulse`} />}>
        <LatentInvokeCapabilityPanel />
      </Suspense>

      {/* The way back to the six stages that DO exist. A real cross-tab navigation, and the
          one place this module exercises its own alias map from the inside: `'pipeline'` is
          no longer a tab id, so this call only lands because `resolveModelTab` maps it to
          `overview` — the same path the external deep links travel. */}
      <div className={`${CARD} p-4`}>
        <div className="flex items-start justify-between gap-3">
          <div>
            {/* The claim moved from a four-sentence paragraph into this heading's
                `title=` on 2026-11-04 — verbatim, not summarised. It is reference text
                sitting beside a button that goes to the thing it describes, which is the
                definition of what `title=` is for in this house (`AgentRegistry.tsx` has
                28 of them and zero paragraph tags in 2,845 lines).

                Do NOT write a paragraph tag inside a comment in this file:
                `test_model_prose_density.test.ts` counts `/<p[ >]/g` over the RAW source
                with no comment stripping, so a comment ABOUT a paragraph counts as one.
                Measured — this very comment pushed the file from 16 to 17 and failed that
                ratchet until it was reworded.

                Deliberately NOT "all six are measured". Several are not: the Schedule
                rung reports `off_by_design` when the re-evaluation cadence is disabled,
                and `broken` or `unknown` when its read fails — `scheduleStage` in
                loop/modelLoopDerive.ts:522 branches four ways. Each card publishes its
                own state, which is the honest claim; "measured" would be a sixfold
                assertion this surface has not read.

                CORRECTED 2026-11-05. This tooltip used to end "...which is why this
                section holds a statement rather than a dashboard". That was true when the
                section held four sentences and nothing else, and it stopped being true in
                the same change that mounted `ModelDenyPlanPanel` below: there IS now a
                dashboard here. What there is still none of is a MECHANISM, and the
                replacement says exactly that and no more. The old wording is the shape of
                defect this repo keeps paying for - an explanation written as the
                justification for a previous decision, left in place past the change that
                invalidated it, and then restated by the next author as though it were
                measured. */}
            <h4
              className="text-sm font-semibold text-slate-900 cursor-help"
              title="Schedule, Submit, Score, Gate, Approve and Operate each have a surface on the Overview section, and each publishes its own state and its own gaps. Enforcement is the only one whose control is not currently attached — it is built and proven, applied to nine roles on 2026-11-11 and reverted. The plan below is a read, not a control: it says what a deny would cover and attaches nothing."
            >
              The six stages that do observe
            </h4>
          </div>
          <button
            onClick={onSeePipeline}
            className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 text-slate-700 text-xs font-medium rounded-lg hover:bg-slate-50 transition-colors shrink-0"
          >
            See the control loop
            <Icon name="arrow-right" className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════ 7. Evidence Tab ═══════════════════════════

interface EvidenceTabProps {
  modelId: string;
  subTab: EvidenceSubTab;
  onSubTabChange: (tab: EvidenceSubTab) => void;
  onNavigateTab: (tab: string) => void;
}

/**
 * EvidenceTab — the merge of the old Explainability and Compliance tabs.
 *
 * Four sub-tabs where there used to be two tabs of two, plus the change record added
 * 2026-11-04. They belong together because they answer one question — what can you SHOW
 * someone about this model — and splitting that across two top-level tabs meant an
 * auditor's single task spanned two sections of the bar.
 *
 * Sub-tab order is per-model first (explainability, bias), then per-estate current state
 * (governance, lifecycle), then HISTORY (changes). `explainability` is the default because
 * four files outside this module link to `?tab=explainability` and that is what they used
 * to land on; see EVIDENCE_SUB_TAB_DEFAULT.
 */
function EvidenceTab({ modelId, subTab, onSubTabChange, onNavigateTab }: EvidenceTabProps) {
  return (
    <div className="space-y-4">
      {/* `stage={null}`, DELIBERATELY. Evidence is not a stage of the control loop — it is
          what can be SHOWN about the loop afterwards. Numbering it 8 would imply a sequence
          position it does not have, and numbering it inside 1-7 would displace a stage that
          does. The opener renders "Not a loop stage" rather than leaving the slot blank, so
          the absence is stated instead of looking like an oversight. */}
      <SectionOpener
        stage={null}
        notStage="Not a stage of the pipeline - it is what can be SHOWN about the pipeline afterwards. Numbering it 8 would imply a sequence position it does not have, and numbering it inside 1-7 would displace a stage that does."
        title="Evidence"
        what="What can be shown to someone else about a model: how it explains itself, its bias and fairness readings, the governance and lifecycle state, and the append-only record of every change to its governed state. One question - what can you SHOW - which is why these four used to be two separate top-level tabs and are now one."
      />
      <SubTabList label="Evidence sections">
        <SubTabButton active={subTab === 'explainability'} onClick={() => onSubTabChange('explainability')} controls="panel-explainability">
          Explainability
        </SubTabButton>
        <SubTabButton active={subTab === 'bias'} onClick={() => onSubTabChange('bias')} controls="panel-bias">
          Bias & Fairness
        </SubTabButton>
        <SubTabButton active={subTab === 'governance'} onClick={() => onSubTabChange('governance')} controls="panel-governance">
          Governance
        </SubTabButton>
        <SubTabButton active={subTab === 'lifecycle'} onClick={() => onSubTabChange('lifecycle')} controls="panel-lifecycle">
          Lifecycle
        </SubTabButton>
        <SubTabButton active={subTab === 'changes'} onClick={() => onSubTabChange('changes')} controls="panel-changes">
          Change record
        </SubTabButton>
      </SubTabList>

      {subTab === 'explainability' && <div id="panel-explainability" role="tabpanel"><ModelExplainability modelId={modelId} onNavigateTab={onNavigateTab} /></div>}
      {subTab === 'bias' && <div id="panel-bias" role="tabpanel"><BiasFairness modelId={modelId} /></div>}
      {subTab === 'governance' && <div id="panel-governance" role="tabpanel"><ModelGovernance /></div>}
      {/* The retirement register sits WITH the lifecycle view, not on its own sub-tab: a
          retirement decision is a lifecycle record, and giving it a tab would imply a
          separate subject. It reads nothing until asked — 73s cold. */}
      {subTab === 'lifecycle' && (
        <div id="panel-lifecycle" role="tabpanel" className="space-y-4">
          <ModelLifecycle />
          <ModelRetirementRegister />
        </div>
      )}
      {/* `scopeModelId`, not a scoped READ. The pill selects from `MODELS` (the mock
          registry) while `model_id` on the change wire is a canonical backend id, so
          scoping the request to the pill would silently empty the register on a population
          mismatch. It offers an extra filter chip and only when a row actually matches. */}
      {subTab === 'changes' && <div id="panel-changes" role="tabpanel"><ModelChangeTimeline scopeModelId={modelId} /></div>}
    </div>
  );
}

// ═══════════════════════════ 5. Operate Tab ═══════════════════════════

interface OperateTabProps {
  subTab: OpsSubTab;
  onSubTabChange: (tab: OpsSubTab) => void;
  onOpenTool: (tool: ToolId) => void;
}

/**
 * OperateTab — the merge of the old Availability & Routing and Operations tabs.
 *
 * Availability & routing is WHERE a model runs (which regions list it, which inference
 * profile or prompt router carries its traffic); monitoring is HOW it is running. One loop
 * stage, one tab. As two top-level tabs they were adjacent and nothing explained why the
 * split was there.
 *
 * `availability` is FIRST in the strip but `monitoring` is the DEFAULT, and the asymmetry
 * is deliberate — see OPS_SUB_TAB_DEFAULT: four inbound links point at `?tab=operations`
 * and must keep landing where they landed.
 *
 * `dependencies` joined the strip on 2026-11-04 because its panel was mounting on every
 * arrival here for a 13.8s read. See the note on OPS_SUB_TABS.
 *
 * THE DEPRECATED-MODEL CARD SITS ABOVE THE SUB-TAB STRIP, added 2026-11-05. Measured by
 * driving the deployed build: this section showed ZERO acts on arrival. Its only act — plan
 * and create the end-of-life alarms — lived inside the `availability` sub-tab while the
 * DEFAULT sub-tab is `monitoring`, so the act was one click off the arrival path and a
 * reader had no reason to suspect it existed. Above the strip it belongs to the section
 * rather than to one of its views, which is also the honest placement: "a deprecated model
 * is still being called" is a fact about operating the estate, not about availability
 * specifically.
 *
 * It costs ONE read on arrival (`/govern/models/lifecycle-exposure`). The alarm planner
 * behind it still fetches only on an explicit action, so arriving here bills nothing.
 */
function OperateTab({
  subTab,
  onSubTabChange,
  onOpenTool,
}: OperateTabProps) {
  return (
    <div className="space-y-4">
      <SectionOpener
        stage="operate"
        title="Operate"
        what="Where a model runs and how it is running: which regions list it, which inference profile or prompt router carries its traffic, and what the runtime looks like. A recorded approval restricts nothing, so what a model is actually doing in production is a separate question from whether anyone signed it off."
      />
      <ModelDeprecationExposure />
      <SubTabList label="Operate sections">
        <SubTabButton active={subTab === 'availability'} onClick={() => onSubTabChange('availability')} controls="panel-availability">
          Availability & Routing
        </SubTabButton>
        <SubTabButton active={subTab === 'monitoring'} onClick={() => onSubTabChange('monitoring')} controls="panel-monitoring">
          Monitoring
        </SubTabButton>
        <SubTabButton active={subTab === 'dependencies'} onClick={() => onSubTabChange('dependencies')} controls="panel-dependencies">
          Dependencies
        </SubTabButton>
        <SubTabButton active={subTab === 'hallucination'} onClick={() => onSubTabChange('hallucination')} controls="panel-hallucination">
          Hallucination
        </SubTabButton>
        <SubTabButton active={subTab === 'quality'} onClick={() => onSubTabChange('quality')} controls="panel-quality">
          Quality
        </SubTabButton>
        <SubTabButton active={subTab === 'patterns'} onClick={() => onSubTabChange('patterns')} controls="panel-patterns">
          LLM Patterns
        </SubTabButton>
        <SubTabButton active={subTab === 'operations'} onClick={() => onSubTabChange('operations')} controls="panel-operations">
          Operations
        </SubTabButton>
        <SubTabButton active={subTab === 'tools'} onClick={() => onSubTabChange('tools')} controls="panel-tools">
          Analysis Tools
        </SubTabButton>
      </SubTabList>

      {subTab === 'availability' && <div id="panel-availability" role="tabpanel"><AvailabilityRoutingTab /></div>}
      {subTab === 'monitoring' && <div id="panel-monitoring" role="tabpanel"><ModelMonitoring /></div>}
      {/* The real dependency graph, answering "what breaks if I retire this model" — which
          is why it distinguishes `absent` (no AgentCore runtime declares a model anywhere)
          from "no dependents": the first is unsafe to act on, the second is a retire
          signal. On its own sub-tab since 2026-11-04 so its 13.8s read is not on the
          arrival path of every other Operate view. */}
      {subTab === 'dependencies' && <div id="panel-dependencies" role="tabpanel"><ModelDependencyPanel /></div>}
      {subTab === 'hallucination' && <div id="panel-hallucination" role="tabpanel"><HallucinationDetection /></div>}
      {subTab === 'quality' && <div id="panel-quality" role="tabpanel"><AIQualityMonitor /></div>}
      {subTab === 'patterns' && <div id="panel-patterns" role="tabpanel"><LlmMonitoringPatterns /></div>}
      {subTab === 'operations' && <div id="panel-operations" role="tabpanel"><ModelOperations embedded /></div>}
      {subTab === 'tools' && (
        <div id="panel-tools" role="tabpanel">
          <ToolsPanel onOpenTool={onOpenTool} />
        </div>
      )}
    </div>
  );
}

// ─────────────────────────── Tools Panel ───────────────────────────

interface ToolsPanelProps {
  onOpenTool: (tool: ToolId) => void;
}

/**
 * The five modal tools, keyed by `ToolId`.
 *
 * `id` is typed as `ToolId` rather than `string`, so a tool whose id no shell state can
 * open is a COMPILE error instead of a dead button — the shape of defect the module
 * already shipped once, when four `onNavigateTab` calls named ids `changeTab` silently
 * dropped.
 */
function ToolsPanel({ onOpenTool }: ToolsPanelProps) {
  const tools: { id: ToolId; label: string; description: string; color: string }[] = [
    {
      id: 'compare',
      label: 'Compare Models',
      description: 'Side-by-side analysis of model capabilities, risk, and cost',
      color: 'indigo',
    },
    {
      id: 'risk',
      label: 'Risk Calculator',
      description: 'Score new models against your risk framework',
      color: 'amber',
    },
    {
      id: 'dependency',
      label: 'Dependency Graph',
      description: 'Visualize model relationships and downstream impact',
      color: 'violet',
    },
    {
      id: 'frameworks',
      label: 'MRM Frameworks',
      description: 'Explore regulatory frameworks and control mappings',
      color: 'emerald',
    },
    {
      id: 'lineage',
      label: 'Model Lineage',
      description: 'Visualize model provenance and supply chain for governance',
      color: 'purple',
    },
  ];

  const colorClasses: Record<string, { bg: string; border: string; text: string; hover: string }> = {
    indigo: { bg: 'bg-indigo-50', border: 'border-indigo-200', text: 'text-indigo-700', hover: 'hover:bg-indigo-100' },
    amber: { bg: 'bg-amber-50', border: 'border-amber-200', text: 'text-amber-700', hover: 'hover:bg-amber-100' },
    violet: { bg: 'bg-violet-50', border: 'border-violet-200', text: 'text-violet-700', hover: 'hover:bg-violet-100' },
    emerald: { bg: 'bg-emerald-50', border: 'border-emerald-200', text: 'text-emerald-700', hover: 'hover:bg-emerald-100' },
    purple: { bg: 'bg-purple-50', border: 'border-purple-200', text: 'text-purple-700', hover: 'hover:bg-purple-100' },
  };

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {tools.map(tool => {
        const colors = colorClasses[tool.color];
        return (
          <button
            key={tool.id}
            onClick={() => onOpenTool(tool.id)}
            className={`${colors.bg} ${colors.border} border rounded-xl p-5 text-left ${colors.hover} transition-colors`}
          >
            <div className={`text-sm font-semibold ${colors.text} mb-1`}>{tool.label}</div>
            <div className="text-xs text-slate-600">{tool.description}</div>
          </button>
        );
      })}
    </div>
  );
}

// ═══════════════════ THE ONE ONWARD STEP, PER SECTION ═══════════════════════════════

/**
 * ONE next move per section — because six of the seven sections had NONE.
 *
 * MEASURED 2026-11-04 by the operator, in the running app and then by grep over this file
 * for `tabHop` / `hubHref` / `to="/govern/models`: `evaluate` had one onward link and the
 * other six sections had zero. You arrived at a section, read it, and the only way on was
 * the tab bar — which is navigation chrome, not a journey. Two sections did already carry a
 * cross-section button (`ApproveTab`'s "List the models at this stage" and `EnforceTab`'s
 * "See the control loop"), and both are SIDEWAYS or BACKWARDS: one drills into a filtered
 * list, the other returns to the front door. Neither is the next stage.
 *
 * ── WHY A TABLE AND NOT A BUTTON PER SECTION ────────────────────────────────────────────
 * `Record<ModelRouteView, NextStep | null>` is exhaustive: add a route to
 * `MODEL_ROUTE_VIEWS` and this object stops compiling until it names the step. That is the
 * same gate `ViewBody`'s `never` arm applies to the bodies, for the same reason — six
 * near-identical hand-rolled footers would drift, and the drift would be invisible.
 *
 * ── ONE AFFORDANCE, NOT A LINK FARM ─────────────────────────────────────────────────────
 * `NextStepLink` is mounted ONCE, in `ModelWorkspace`, below the section body. A section
 * cannot acquire a second next step without a second mount, which is asserted against.
 *
 * ── THE ORDER IS THE LOOP, AND THE LAST ONE CLOSES IT ───────────────────────────────────
 * inventory -> evaluate -> approve -> operate -> enforce -> evidence -> overview. The last
 * hop is deliberate rather than a dead end dressed up: the Overview is the only surface in
 * the module that leads with the verdict and carries an act beside each problem row, so
 * "what needs attention now" is a genuine next move rather than a back button.
 *
 * `runtime` is the ONE null, and it is not an omission: that route already carries
 * `OverviewViewStrip`, a two-way switch between the control loop and the runtime deck. A
 * second onward link beside it would compete with the one that is already there.
 *
 * ── EVERY TARGET IS A NAVIGATION ────────────────────────────────────────────────────────
 * `TabTarget` is the same discriminated union the alias map uses, so a sub-tab its tab does
 * not own is a COMPILE error rather than a link that silently lands on a default. The href
 * comes from `modelHref`, this module's one URL builder — nothing here writes a path by
 * hand, and nothing here writes anything at all: the destinations hold the controls, and
 * arriving at one records nothing.
 *
 * ── AND IT CARRIES NO MODEL, DELIBERATELY ───────────────────────────────────────────────
 * `modelHref` emits the path and at most `?sub=`, so a next step DROPS `?model=` where the
 * tab bar (`useChangeTab`, which copies the existing params) keeps it. That asymmetry is the
 * point: `?model=` carries TWO populations in this module — a canonical catalog id from the
 * Overview and the Approve chooser, a `MODELS` id from the Evaluate and Evidence pill — and
 * three of these six hops cross between them. A step is a move to the next STAGE, not a way
 * to smuggle one population's id into the other's selector; the pill now says so out loud
 * when it is handed an id it cannot show, and this link simply does not hand it one.
 */
export interface NextStep {
  /** The move, phrased as the reader's own next question. */
  label: string;
  /** What is there, and what arriving does NOT do. Rendered in a `title=`. */
  why: string;
  /** The button text: where it goes. */
  cta: string;
  /** Where it goes. A `TabTarget`, so the sub-tab is checked against its owning tab. */
  target: TabTarget;
}

export const NEXT_STEPS = {
  inventory: {
    label: 'Score one of these against the policy thresholds',
    why: 'Evaluate submits a Bedrock evaluation job. It states the cost first and then asks '
      + 'for a confirmation, because every firing bills inference per dataset record per '
      + 'model plus the judge once per metric and Bedrock offers no dry run. Arriving there '
      + 'submits nothing.',
    cta: 'Evaluate',
    target: { tab: 'evaluate' },
  },
  evaluate: {
    label: 'Record the decision on a model that cleared the gate',
    why: 'A passing score is not a permission. Approve holds the policy that governs a '
      + 'deploy decision, the live request queue, and the approve and deny controls — '
      + 'opening a request and deciding it are two separate clicks, each with its own '
      + 'confirmation step.',
    cta: 'Approve',
    target: { tab: 'approve' },
  },
  approve: {
    label: 'See how the models you decided about are actually running',
    why: 'Availability and routing, monitoring, dependencies and the analysis tools. A '
      + 'recorded decision restricts nothing, so what a model is doing in production is a '
      + 'separate question from whether anyone signed it off.',
    cta: 'Operate',
    target: { tab: 'operate' },
  },
  operate: {
    label: 'Find out what none of these controls prevents',
    why: 'The last stage of the loop is the only one that would stop a model being used '
      + 'against the decision on record. That section publishes its own state and the '
      + 'mechanism it would need; it reads nothing and writes nothing.',
    cta: 'Enforce',
    target: { tab: 'enforce' },
  },
  enforce: {
    label: 'Show what changed, when, and on whose decision',
    why: 'With no preventive control on the path, the record of every model change is the '
      + 'compensating evidence, and it is the artefact an auditor asks for. The register '
      + 'reads the change store; recording a change there is a separate, confirmed act.',
    cta: 'Change record',
    target: { tab: 'evidence', sub: 'changes' },
  },
  evidence: {
    label: 'Back to what needs attention',
    why: 'The pipeline closes on the verdict. The Dashboard lists every exposure this '
      + 'module measures, worst first, each with its denominator and one act beside it - '
      + 'and it is the cheapest surface here, with one read of its own.',
    cta: 'Dashboard',
    target: { tab: 'dashboard' },
  },
  // NOT AN OMISSION. See the docblock: this route already carries `OverviewViewStrip`.
  // The pipeline's onward step is the section where the first act lives. It is the same
  // destination the dashboard's own finding offers, deliberately: two surfaces naming one
  // finding must not send a reader to two different places.
  pipeline: {
    label: 'Submit an evaluation for a model in production without one',
    why: 'The pipeline shows where models stall. Scoring is the first stage with a write, '
      + 'and it is the one that unblocks the gate and the approval behind it.',
    cta: 'Evaluate',
    target: { tab: 'evaluate' },
  },
  runtime: null,
} as const satisfies Record<ModelRouteView, NextStep | null>;

/** The href for a step, through the module's one URL builder. */
export function nextStepHref(step: NextStep): string {
  return modelHref(step.target.tab, 'sub' in step.target ? step.target.sub ?? null : null);
}

/**
 * The footer card. One link, the move as its heading, the method in a `title=`.
 *
 * Returns null for a section with no next step rather than rendering an empty card, so the
 * `runtime` route is unchanged by this component existing.
 */
/**
 * STICKY TO THE VIEWPORT BOTTOM, added 2026-11-05.
 *
 * It was always the LAST element on the tab, which is correct — you read the next step after
 * the thing you came for, not before it. The problem was measured rather than felt: the
 * Evaluate section is 9,443px and the Inventory section was 12,543px, so "last" meant a
 * reader had to scroll past nine thousand pixels of tables and charts to find out where the
 * journey went next. On the five short sections (1,011-1,706px) nothing changes visually,
 * because there is nothing to scroll.
 *
 * `sticky`, not `fixed`: it stays inside the tab's own flow, so it cannot float over another
 * route, and it stops at the natural end of the content rather than hovering forever.
 * `bottom-0` with a `-mx` bleed is deliberately NOT used — the card keeps its own width so
 * it reads as part of the section rather than as a system chrome bar.
 */
function NextStepLink({ view }: { view: ModelRouteView }) {
  const step: NextStep | null = NEXT_STEPS[view];
  if (step === null) return null;
  return (
    <div className={`${CARD} p-4 mt-4 sticky bottom-4 z-20 shadow-md`}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide">
            Next step
          </div>
          <div className="text-sm font-medium text-slate-900 cursor-help" title={step.why}>
            {step.label}
          </div>
        </div>
        <Link
          to={nextStepHref(step)}
          className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 text-slate-700 text-xs font-medium rounded-lg hover:bg-slate-50 transition-colors shrink-0"
        >
          {step.cta}
          <Icon name="arrow-right" className="w-3.5 h-3.5" />
        </Link>
      </div>
    </div>
  );
}

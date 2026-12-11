/**
 * governProgram — the AI-governance program spine and its live grader.
 *
 * The Govern landing has long carried a passive "Discover → Report" journey in
 * the getting-started guide. This turns that journey into a *stateful program
 * tracker*: the same six causal steps, but each graded from the signals the
 * platform already computes (via useGovernanceAggregator — the Command Center's
 * data source), so the module can tell a user where they are and what to do next
 * rather than just listing where they could go.
 *
 * ──────────────────────────────────────────────────────────────────────────────
 * THE DEFECT THIS GRADER WAS BUILT ON
 * ──────────────────────────────────────────────────────────────────────────────
 * Every step read a bare number off `agg.summary` and compared it to zero:
 *
 *     const known = s.totalAgents + s.totalModels;
 *     const score = known > 0 ? 1 : 0;        // → status 'complete', green check
 *
 * `summary.totalModels` is `modelCatalog.live ? modelCatalog.total : 5` — a
 * HARDCODED 5 whenever the Bedrock catalog read does not answer. So a dead
 * `GET /api/v1/govern/models/catalog` graded step 1 **complete, with a green check,
 * on the strength of "5 assets in view"** — no badge, no loading gate, and nothing
 * anywhere saying the number was invented. The live account reports 123 models, so
 * the 5 was not even a plausible stale value; it was fiction, and "complete" is a
 * verdict a human acts on.
 *
 * The same shape ran through all six steps: `totalAgents` sums four independent
 * sources and reads 0 when any of them rejects, `frameworksCovered`/`frameworksTotal`
 * fall back to the whole `COMPLIANCE_FRAMEWORKS` mock checklist, `monthlySpend` is the
 * shared `0` fallback of three different cost paths, and `controlStats` counts two rows
 * (`validation-testing`, `validation-passing`) that come from
 * `Promise.resolve(MOCK_VALIDATION_SUMMARY)` in api/client.ts — a client-side literal
 * that never leaves the browser and can therefore never fail. MEASURED 2026-10-23
 * against the live local backend: that literal is what let step 6 read
 * **"100% controls evidenced", complete, in green**, off 9 measured rows and 2 seeded
 * ones. A 100% is the one number on this panel nobody re-checks.
 *
 * ──────────────────────────────────────────────────────────────────────────────
 * THE RULE
 * ──────────────────────────────────────────────────────────────────────────────
 * An unmeasured input is EXCLUDED, never zeroed, never defaulted, never substituted
 * with a literal. Concretely:
 *
 *   - Every signal is read through `measuredCount` / `measuredValue` /
 *     `measuredLiveValue`, which return `number | null`. A measured zero and an
 *     unread source are DIFFERENT VALUES, not the same falsy one.
 *   - Each step's dimensions become `ScoreTerm`s and are blended with
 *     `blendScoreTerms`, so an unread dimension is dropped from the average and the
 *     surviving denominator is reported in `basis` (the `trustScoreBasis` precedent).
 *   - **`complete` requires that NOTHING was excluded.** All dimensions measured and
 *     all satisfied. Anything less can be `partial` at best, because completeness is a
 *     claim about every dimension, including the ones nobody read.
 *   - A step with no measured dimension at all is `grade: 'not-assessed'` and always
 *     carries an `action` naming the source that did not answer and its verbatim axios
 *     error.
 *
 * `status` (the legacy three-value field the landing page renders) is deliberately
 * `'empty'` — the NEUTRAL slate arm — for a not-assessed step, never `'complete'`.
 * `ProgramProgress`'s `STATUS_META` is an exhaustive `Record<StepStatus, …>`, so adding
 * a fourth value to `StepStatus` is a change to that consumer rather than to this
 * module; the explicit state therefore ships additively as `grade`, exactly the way
 * `useGovernanceAggregator` shipped `sourceLiveness` additively. Precedent for why the
 * neutral arm matters at all: `metrics/ScorecardStrip.tsx` had to route its `'unknown'`
 * verdict to `NOT ASSESSED` in slate because the renderer's ternary otherwise fell
 * through to `NO GO` — swapping one false assertion for its opposite. The analogous trap
 * here is `nextBestAction` returning `null`, which makes the landing page render
 * "Program complete across all six steps" in emerald; that is why a not-assessed step is
 * guaranteed to carry an action.
 *
 * Design rules (unchanged):
 * - Reads existing aggregator signals; computes nothing new about the estate.
 * - Steps are causal: you can't Assess what you haven't Inventoried, can't
 *   Report what you haven't Monitored. So next-best-action is the EARLIEST
 *   incomplete step, not the lowest-scoring one.
 * - Maturity is an OUTPUT (computed from completeness), not a self-declared input.
 *
 * Pure functions, no React: vitest here runs with no jsdom, so this is the layer the
 * rules are actually verifiable at — the established pattern in this module
 * (`policyDriftDerive`, `governanceSourceLiveness`, `dataGovernanceDerive`). See
 * `src/tests/test_govern_program_grading.test.ts`.
 */
import type {
  ComplianceAssurance,
  GovernanceAggregatorResult,
  GovernanceControl,
  GovernanceSummary,
} from './useGovernanceAggregator';
import {
  blendScoreTerms,
  measuredCount,
  measuredValue,
  ratioTerm,
  type GovernanceSourceId,
  type GovernanceSourceLiveness,
  type GovernanceSourceOutcome,
  type ScoreBasis,
  type ScoreTerm,
} from './governanceSourceLiveness';

/**
 * The legacy three-value status. UNCHANGED on purpose — `ProgramProgress` maps it with
 * an exhaustive `Record<StepStatus, …>`. Read `GradedStep.grade` for the honest state.
 */
export type StepStatus = 'complete' | 'partial' | 'empty';

/**
 * The honest grade. `'not-assessed'` is the state `StepStatus` cannot express: no
 * dimension of the step was measured, so no verdict exists in either direction.
 */
export type StepGrade = StepStatus | 'not-assessed';

export interface ProgramStepDef {
  id: string;
  step: number;
  title: string;
  /** One-line intent of the step. */
  desc: string;
  color: string;
  /** Modules that live at this step (label + landing nav slug). */
  modules: { label: string; nav: string }[];
}

export interface GradedStep extends ProgramStepDef {
  /**
   * The three-value status the landing page renders. Never `'complete'` unless every
   * dimension was measured and satisfied; `'empty'` (neutral slate) for not-assessed.
   */
  status: StepStatus;
  /**
   * The explicit four-value grade. `'not-assessed'` means nothing was measured — do not
   * collapse it onto `'empty'`, which is a measured claim that the estate is empty.
   */
  grade: StepGrade;
  /** False when `grade === 'not-assessed'`. */
  assessed: boolean;
  /**
   * 0..1 completeness over the dimensions that were MEASURED. Not over all of them:
   * read `basis.termsMeasured` / `basis.termsTotal` for the denominator, which is the
   * whole point of carrying a basis. `0` when nothing was measured — and in that case
   * `assessed` is false, so the zero is not a verdict.
   */
  score: number;
  /** What the score was actually computed from, and what was left out. */
  basis: ScoreBasis;
  /** The sources this step needed that produced no measurement, with their real errors. */
  unmeasured: GovernanceSourceOutcome[];
  /** Short live metric shown on the chip, e.g. "2 / 11 frameworks". */
  metric: string;
  /**
   * The single next action for this step when it isn't complete. ALWAYS present for a
   * not-assessed step — see the header note on the `nextBestAction` → "Program complete"
   * fall-through.
   */
  action?: string;
  /** Landing nav slug the action deep-links to. */
  actionNav?: string;
}

export interface MaturityStage {
  key: 'ad-hoc' | 'defined' | 'managed' | 'optimized';
  label: string;
  blurb: string;
  color: string;
}

/** "Start by role" entry points — each persona routes into the spine. */
export interface Persona {
  role: string;
  color: string;
  description: string;
  startWith: string;
  nav: string;
}

export const PERSONAS: Persona[] = [
  { role: 'Executives', color: '#4338ca', description: '30-second governance snapshot', startWith: 'Command Center', nav: 'command-center' },
  { role: 'Risk Teams', color: '#8b5cf6', description: 'Heatmaps, controls, issue tracking', startWith: 'Risk Management', nav: 'risk' },
  { role: 'Compliance', color: '#a21caf', description: 'Frameworks: SR 26-2, NIST, EU AI Act', startWith: 'Compliance Center', nav: 'compliance' },
  { role: 'Security', color: '#e11d48', description: 'Guardrails, policies, access control', startWith: 'Fleet Overview', nav: 'fleet' },
  { role: 'Data Stewards', color: '#0891b2', description: 'Lineage, quality, AI readiness', startWith: 'Data Governance', nav: 'data' },
  { role: 'Safety / RAI', color: '#6366f1', description: 'RAI coverage, frontier thresholds, incidents', startWith: 'AI Safety', nav: 'safety' },
  { role: 'FinOps', color: '#ec4899', description: 'Budgets, anomalies, cost optimization', startWith: 'Cost & FinOps', nav: 'finops' },
];

export const MATURITY_STAGES: MaturityStage[] = [
  { key: 'ad-hoc', label: 'Ad-hoc', blurb: 'No formal AI governance', color: '#ef4444' },
  { key: 'defined', label: 'Defined', blurb: 'Policies exist, partial coverage', color: '#f59e0b' },
  { key: 'managed', label: 'Managed', blurb: 'Full coverage, regular reviews', color: '#3b82f6' },
  { key: 'optimized', label: 'Optimized', blurb: 'Automated, proactive, integrated', color: '#10b981' },
];

/**
 * Slate-500. The colour a step is rendered in when its grade could not be assessed —
 * `ProgramProgress` uses `GradedStep.color` for both the step badge and the metric text,
 * so overriding it here is what makes "nobody looked" visually distinct from a graded
 * step without touching the renderer. Slate for unmeasured; never emerald.
 */
const NOT_ASSESSED_COLOR = '#64748b';

/**
 * The canonical program spine. Every Govern module maps to exactly one step —
 * AI Safety sits in Govern as the capability-safety counterpart to Trust Stack.
 */
export const PROGRAM_STEPS: ProgramStepDef[] = [
  {
    id: 'discover', step: 1, title: 'Discover', color: '#e11d48',
    desc: 'Find ungoverned AI before it becomes an incident.',
    modules: [{ label: 'Shadow AI', nav: 'shadow-ai' }],
  },
  {
    id: 'inventory', step: 2, title: 'Inventory', color: '#7c3aed',
    desc: 'Build the system of record — agents, models, data, tools.',
    modules: [
      { label: 'Agent Registry', nav: 'agents' },
      { label: 'Model Management', nav: 'models' },
      { label: 'Data Governance', nav: 'data' },
      { label: 'Agentic Coding', nav: 'dev-tools' },
    ],
  },
  {
    id: 'assess', step: 3, title: 'Assess', color: '#a21caf',
    desc: 'Score risk and map assets to your compliance frameworks.',
    modules: [
      { label: 'Risk Management', nav: 'risk' },
      { label: 'Compliance Center', nav: 'compliance' },
    ],
  },
  {
    id: 'govern', step: 4, title: 'Govern', color: '#4338ca',
    desc: 'Set autonomy, guardrails, safety cases, and the trust model.',
    modules: [
      { label: 'Playbook', nav: 'playbook' },
      { label: 'Trust Stack', nav: 'trust-stack' },
      { label: 'AI Safety', nav: 'safety' },
    ],
  },
  {
    id: 'monitor', step: 5, title: 'Monitor', color: '#2563eb',
    desc: 'Track fleet health, cost, and posture continuously.',
    modules: [
      { label: 'Agentic Fleet', nav: 'fleet' },
      { label: 'Cost & FinOps', nav: 'finops' },
    ],
  },
  {
    id: 'report', step: 6, title: 'Report', color: '#0891b2',
    desc: 'Roll everything up for executives and auditors.',
    modules: [
      { label: 'Command Center', nav: 'command-center' },
      { label: 'Audit & Incidents', nav: 'audit' },
    ],
  },
];

// ─────────────────────────── Inputs ───────────────────────────

/**
 * Exactly the aggregator fields this grader reads.
 *
 * `GovernanceAggregatorResult` satisfies it structurally, so `gradeProgram(agg)` is
 * unchanged at the call site. Narrowing the parameter is what makes the grader testable
 * without constructing all ~45 `GovernanceSummary` fields, and it also documents the
 * dependency surface: anything not listed here cannot influence a grade.
 */
export interface ProgramSignals {
  summary: Pick<
    GovernanceSummary,
    | 'bedrockAgents'
    | 'agentcoreRuntimes'
    | 'totalModels'
    | 'frameworksCovered'
    | 'frameworksTotal'
    | 'frameworksNeedingAttention'
    | 'guardrailsActive'
    | 'monthlySpend'
  >;
  useCases: readonly unknown[];
  deployments: readonly unknown[];
  frontierAgents: readonly unknown[];
  harnesses: readonly unknown[];
  useCaseRiskHeatmap: readonly unknown[];
  policyMetricsTotal: Pick<GovernanceAggregatorResult['policyMetricsTotal'], 'activePolicies'>;
  guardrailMetricsTotal: Pick<GovernanceAggregatorResult['guardrailMetricsTotal'], 'totalInvocations'>;
  controlChecklist: readonly Pick<GovernanceControl, 'id' | 'implemented'>[];
  complianceAssurance: ComplianceAssurance | null;
  sourceLiveness: GovernanceSourceLiveness;
}

// ─────────────────────────── Three-state reads ───────────────────────────

/** Presence of something, in three states. `null` is "nobody looked". */
type Presence = boolean | null;

/** One source's contribution to a step, as `number | null`, with the id kept alongside. */
interface SourceRead {
  id: GovernanceSourceId;
  /** `null` = this source produced no measurement. A measured zero is `0`. */
  value: number | null;
}

/**
 * `measuredValue`, additionally requiring the payload's OWN `live` flag to be true.
 *
 * For the sources whose aggregator fallback is keyed on `payload.live` — `modelCatalog`
 * is `modelCatalog.live ? total : 5` — `measured` alone is not enough. A payload that
 * answered without setting `live` is `measured` (it answered honestly) yet the hook still
 * substitutes its mock literal, so reading the field would read the literal. Note this
 * reads THIS payload's flag and no other: borrowing a sibling's `live` across nineteen
 * independent sources is the specific trap `governanceSourceLiveness` exists to prevent.
 */
function measuredLiveValue(
  outcome: GovernanceSourceOutcome | undefined,
  value: number | null | undefined,
): number | null {
  if (!outcome || outcome.payloadLive !== true) return null;
  return measuredValue(outcome, value);
}

/**
 * A monotone existence test across several independent sources.
 *
 * A POSITIVE from one measured source settles the question: the unread sources could only
 * ADD assets, never remove them, so "something is in view" cannot be falsified by a read
 * that never happened. A ZERO is the opposite — it is only a measurement once EVERY source
 * has answered, because any one of them could hold the thing we would be claiming is
 * absent. This asymmetry is the only reason a step can legitimately read `complete` while
 * a source is unread, and it applies to existence tests ONLY — never to a ratio.
 */
function anyPresent(reads: SourceRead[]): Presence {
  const answered = reads.filter(r => r.value !== null);
  if (answered.some(r => (r.value as number) > 0)) return true;
  if (answered.length < reads.length) return null;
  return answered.length > 0 ? false : null;
}

/** A 0/100 dimension term. `include: false` means EXCLUDED, which is not zero. */
function presenceTerm(name: string, present: Presence): ScoreTerm {
  return { name, value: present === true ? 100 : 0, include: present !== null };
}

/** The sources behind a set of reads that produced no measurement. */
function unreadSources(
  liveness: GovernanceSourceLiveness,
  reads: SourceRead[],
): GovernanceSourceOutcome[] {
  return reads.filter(r => r.value === null).map(r => liveness.sources[r.id]);
}

/** Why a source produced no measurement, in the words of whatever actually happened. */
function unreadReason(outcome: GovernanceSourceOutcome): string {
  if (outcome.error) return outcome.error;
  if (outcome.skipReason) return outcome.skipReason;
  if (outcome.transport === 'pending') return 'still reading';
  if (outcome.seeded) return 'seeded, not measured';
  return 'not measured';
}

/** De-duplicate by source id, preserving order. */
function uniqueSources(outcomes: GovernanceSourceOutcome[]): GovernanceSourceOutcome[] {
  const seen = new Set<GovernanceSourceId>();
  const out: GovernanceSourceOutcome[] = [];
  for (const o of outcomes) {
    if (seen.has(o.id)) continue;
    seen.add(o.id);
    out.push(o);
  }
  return out;
}

/** De-duplicate source ids, preserving order. */
function uniqueIds(ids: GovernanceSourceId[]): GovernanceSourceId[] {
  return Array.from(new Set(ids));
}

/** Map a raw 0..1 score to a discrete status with consistent thresholds. */
function statusFor(score: number): StepStatus {
  if (score >= 0.99) return 'complete';
  if (score > 0) return 'partial';
  return 'empty';
}

/**
 * The grade, from the score and its basis.
 *
 * Two rules, both load-bearing:
 *   - nothing measured → `'not-assessed'`. Not `'empty'`: "we read nothing" is not
 *     "there is nothing".
 *   - something excluded → never `'complete'`, however good the measured part looks.
 *     Completeness is a claim about every dimension of the step.
 */
function gradeFor(score: number | null, basis: ScoreBasis): StepGrade {
  if (score === null || basis.fabricated) return 'not-assessed';
  const fraction = score / 100;
  if (basis.excluded.length > 0) return fraction > 0 ? 'partial' : 'empty';
  return statusFor(fraction);
}

/** `grade` → the legacy three-value field. Not-assessed takes the NEUTRAL arm. */
function statusForGrade(grade: StepGrade): StepStatus {
  return grade === 'not-assessed' ? 'empty' : grade;
}

/** "not measured — Deployments unread" / "not measured — 4 of 5 sources unread". */
function notAssessedMetric(unmeasured: GovernanceSourceOutcome[], total: number): string {
  if (unmeasured.length === 1) return `not measured — ${unmeasured[0].label} unread`;
  return `not measured — ${unmeasured.length} of ${total} sources unread`;
}

/** The action for a not-assessed step. Never undefined — see the header note. */
function notAssessedAction(unmeasured: GovernanceSourceOutcome[]): string {
  const first = unmeasured[0];
  if (!first) return 'Restore the governance reads this step depends on';
  const head = `Restore ${first.label} — ${unreadReason(first)}`;
  return unmeasured.length > 1 ? `${head} (+${unmeasured.length - 1} more unread)` : head;
}

/** " · 2 sources unread", appended to a partial metric so the gap is on the chip. */
function unreadSuffix(unmeasured: GovernanceSourceOutcome[]): string {
  if (unmeasured.length === 0) return '';
  return ` · ${unmeasured.length} source${unmeasured.length === 1 ? '' : 's'} unread`;
}

/**
 * Which aggregator source each governance-control row is measured from.
 *
 * `controlChecklist` is built inside the hook from five different sources, and a row whose
 * source rejected is `implemented: false` — indistinguishable from a control that was
 * looked for and genuinely absent. Worse, the two `validation-*` rows come from
 * `guardrailValidationApi.getSummary()`, which is `Promise.resolve(MOCK_VALIDATION_SUMMARY)`
 * in api/client.ts: a client-side literal that ALWAYS resolves and is marked
 * `clientSeeded` in `GOVERNANCE_SOURCES`, so it can never be measured. Those two rows are
 * therefore permanently excluded, which is why step 6 can no longer read `complete` —
 * correctly: two of its eleven controls are a hardcoded constant.
 *
 * A row not listed here is treated as UNMEASURED rather than silently counted, so adding
 * a checklist row without wiring its provenance degrades the step honestly instead of
 * quietly inflating it.
 */
const CONTROL_ROW_SOURCES: Record<string, readonly GovernanceSourceId[]> = {
  'pii-protection': ['guardrails'],
  'content-filtering': ['guardrails'],
  'topic-blocking': ['guardrails'],
  grounding: ['guardrails'],
  'word-filter': ['guardrails'],
  'guardrail-deployed': ['guardrails'],
  'risk-assessment': ['useCases'],
  'business-case': ['businessCases'],
  // `implemented: productionUseCases > 0 || totalDeployments > 0` — an OR over two
  // sources, so a false needs BOTH to have answered.
  'production-deployment': ['useCases', 'deployments'],
  'validation-testing': ['guardrailValidation'],
  'validation-passing': ['guardrailValidation'],
};

// ─────────────────────────── Grader ───────────────────────────

/**
 * Grade every step from live aggregator signals. Pure: same input → same output.
 */
export function gradeProgram(agg: ProgramSignals): GradedStep[] {
  const s = agg.summary;
  const liveness = agg.sourceLiveness;
  const src = liveness.sources;

  // ── Per-source three-state reads. Each is tied to exactly ONE payload. ──

  /**
   * `summary.totalAgents` is deliberately NOT used: it is a SUM over four independent
   * sources (`awsAgents.total`, frontier agents, harnesses, agent-ish deployments). It is
   * now nullable and ships `summary.totalAgentsBasis` with a measured/attempted count, so
   * it no longer reads as a confident total — but it is still a single collapsed floor,
   * and the four are read separately here so a partial outage is visible as a partial
   * outage and attributable to the source that caused it.
   */
  const agentReads: SourceRead[] = [
    // Both fields come from the awsAgents payload, so this is that payload's own number.
    //
    // Null-propagating, deliberately, and NOT `?? 0` on either operand: `null + null` is
    // `0` in JS and `5 + null` is `5`, so coalescing here would have turned a dead
    // discovery read into a measured zero and a half-read into a silent undercount —
    // inside the one function whose entire contract is keeping those apart.
    {
      id: 'awsAgents',
      value: measuredValue(
        src.awsAgents,
        s.bedrockAgents === null || s.agentcoreRuntimes === null
          ? null
          : s.bedrockAgents + s.agentcoreRuntimes,
      ),
    },
    { id: 'frontierAgents', value: measuredCount(src.frontierAgents, agg.frontierAgents) },
    { id: 'harnesses', value: measuredCount(src.harnesses, agg.harnesses) },
    { id: 'deployments', value: measuredCount(src.deployments, agg.deployments) },
  ];
  // THE headline defect: `summary.totalModels` is the literal 5 when this read fails.
  const modelRead: SourceRead = {
    id: 'modelCatalog',
    value: measuredLiveValue(src.modelCatalog, s.totalModels),
  };
  const useCaseRead: SourceRead = {
    id: 'useCases',
    value: measuredCount(src.useCases, agg.useCases),
  };

  const agentsPresent = anyPresent(agentReads);
  const modelsPresent = anyPresent([modelRead]);
  const useCasesPresent = anyPresent([useCaseRead]);

  const riskScored = agg.useCaseRiskHeatmap.length;
  const activePolicies = agg.policyMetricsTotal.activePolicies;
  const runtimeSignals = agg.guardrailMetricsTotal.totalInvocations;

  const graded: GradedStep[] = PROGRAM_STEPS.map(def => {
    switch (def.id) {
      case 'discover': {
        // Visibility into the estate: has discovery surfaced ANY asset? A monotone
        // existence test, so one measured positive settles it (see `anyPresent`) — but
        // a zero is only a finding once all five sources have answered.
        const reads = [...agentReads, modelRead];
        const present = anyPresent(reads);
        const known = reads.reduce((n, r) => n + (r.value ?? 0), 0);
        const unmeasured = unreadSources(liveness, reads);
        // ONE term, not five: `anyPresent` has already collapsed the five sources under
        // the monotonicity rule, so when the answer is `true` nothing is excluded — all
        // an unread source could have added is MORE assets — and `gradeFor` may return
        // `complete`. When the answer is `null` the single term is excluded, the basis is
        // `fabricated`, and the grade is `not-assessed`.
        const blended = blendScoreTerms([presenceTerm('Assets in view', present)]);
        const grade = gradeFor(blended.score, blended.basis);
        return finish(def, grade, blended, unmeasured, reads.length, {
          metric: present === true
            ? `${known.toLocaleString()} assets in view${unreadSuffix(unmeasured)}`
            : present === false
              ? 'no estate scan yet'
              : notAssessedMetric(unmeasured, reads.length),
          action: present === false
            ? 'Run Shadow AI detection to surface ungoverned assets'
            : undefined,
          actionNav: 'shadow-ai',
        });
      }
      case 'inventory': {
        // System of record across agents + models + use cases. Each dimension is read
        // from its own source, and an unread dimension is excluded rather than counted
        // as missing — "we have no models registered" and "the catalog did not answer"
        // are opposite findings.
        const reads = [...agentReads, modelRead, useCaseRead];
        const terms = [
          presenceTerm('Agents registered', agentsPresent),
          presenceTerm('Models registered', modelsPresent),
          presenceTerm('Use cases registered', useCasesPresent),
        ];
        const blended = blendScoreTerms(terms);
        const unmeasured = unreadSources(liveness, reads);
        const grade = gradeFor(blended.score, blended.basis);
        const missing = agentsPresent === false ? 'agents'
          : modelsPresent === false ? 'models'
            : useCasesPresent === false ? 'use cases'
              : null;
        const agentCount = agentReads.reduce((n, r) => n + (r.value ?? 0), 0);
        return finish(def, grade, blended, unmeasured, reads.length, {
          metric: grade === 'not-assessed'
            ? notAssessedMetric(unmeasured, reads.length)
            : `${agentsPresent === null ? '—' : agentCount.toLocaleString()} agents · ` +
              `${modelsPresent === null ? '—' : (modelRead.value ?? 0).toLocaleString()} models` +
              unreadSuffix(unmeasured),
          action: missing
            ? `Register your ${missing} to complete the system of record`
            : undefined,
          actionNav: agentsPresent === false ? 'agents' : modelsPresent === false ? 'models' : 'agents',
        });
      }
      case 'assess': {
        // Two halves: risk-scored use cases, and frameworks whose controls have actually
        // been assessed. `frameworksCovered` counts frameworks at >=80% ASSESSED coverage.
        //
        // Both halves are RATIOS, so `ratioTerm` is used rather than a bare division: it
        // excludes a term whose denominator is zero as well as one whose source did not
        // answer. `0/0` is undefined — not 0, and not the 50 the trust score used to
        // default it to.
        //
        // The compliance half additionally requires `complianceAssurance !== null`, which
        // is the hook's own signal that the posture payload had frameworks in it. Without
        // that check a posture read that answered with an EMPTY framework list reports
        // `measured: true` while `frameworksCovered`/`frameworksTotal` are the
        // COMPLIANCE_FRAMEWORKS mock — measured transport, invented numbers.
        const postureMeasured = src.compliancePosture.measured && agg.complianceAssurance !== null;
        const riskTerm = ratioTerm(
          'Risk-scored use cases',
          riskScored,
          useCaseRead.value ?? 0,
          useCaseRead.value !== null,
        );
        const compTerm = ratioTerm(
          'Frameworks assessed',
          s.frameworksCovered,
          s.frameworksTotal,
          postureMeasured,
        );
        const blended = blendScoreTerms([riskTerm, compTerm]);
        const unmeasured = uniqueSources([
          ...unreadSources(liveness, [useCaseRead]),
          ...(postureMeasured ? [] : [src.compliancePosture]),
        ]);
        const grade = gradeFor(blended.score, blended.basis);
        // The action may only point at a MEASURED shortfall. An excluded term has no
        // value to be "weakest" with, so the old `compScore < riskScore` comparison would
        // have sent the reader to score use cases that are already all scored whenever
        // the posture read was the thing that failed — and would have quoted
        // `frameworksNeedingAttention`, which is the mock COMPLIANCE_FRAMEWORKS list in
        // exactly that state. When neither measured term is short, `finish` names the
        // unread source instead.
        const riskShort = riskTerm.include && riskTerm.value < 99;
        const compShort = compTerm.include && compTerm.value < 99;
        const complianceIsWeakest = compShort && (!riskShort || compTerm.value < riskTerm.value);
        return finish(def, grade, blended, unmeasured, 2, {
          metric: grade === 'not-assessed'
            ? notAssessedMetric(unmeasured, 2)
            : `${postureMeasured ? `${s.frameworksCovered}/${s.frameworksTotal}` : '—'} frameworks assessed · ` +
              `${useCaseRead.value === null ? '—' : riskScored} risk-scored` +
              unreadSuffix(unmeasured),
          action: complianceIsWeakest
            ? `Assess controls — ${s.frameworksNeedingAttention[0] ?? 'SR 26-2'} needs attention`
            : riskShort
              ? 'Score remaining use cases for risk'
              : undefined,
          actionNav: complianceIsWeakest ? 'compliance' : 'risk',
        });
      }
      case 'govern': {
        // Enforcement posture: active guardrails + active policies present. Both counts
        // are `.filter(...).length` over an array that is `[]` on a rejected read, so
        // without the per-source gate a dead guardrail endpoint reports "0 guardrails" —
        // an affirmative claim that nothing is enforcing anything.
        const guardrailRead: SourceRead = {
          id: 'guardrails',
          value: measuredValue(src.guardrails, s.guardrailsActive),
        };
        const policyRead: SourceRead = {
          id: 'policies',
          value: measuredValue(src.policies, activePolicies),
        };
        const reads = [guardrailRead, policyRead];
        const guardrailsPresent = anyPresent([guardrailRead]);
        const policiesPresent = anyPresent([policyRead]);
        const blended = blendScoreTerms([
          presenceTerm('Active guardrails', guardrailsPresent),
          presenceTerm('Active policies', policiesPresent),
        ]);
        const unmeasured = unreadSources(liveness, reads);
        const grade = gradeFor(blended.score, blended.basis);
        return finish(def, grade, blended, unmeasured, reads.length, {
          metric: grade === 'not-assessed'
            ? notAssessedMetric(unmeasured, reads.length)
            : `${guardrailRead.value ?? '—'} guardrails · ${policyRead.value ?? '—'} policies active` +
              unreadSuffix(unmeasured),
          action: guardrailsPresent === false
            ? 'Publish a guardrail to enforce content safety'
            : policiesPresent === false
              ? 'Activate a Cedar policy for tool/agent access'
              : undefined,
          actionNav: 'safety',
        });
      }
      case 'monitor': {
        // Continuous signals: runtime guardrail telemetry + cost tracking.
        //
        // Telemetry is `skipped` (not failed, and still not measured) when the guardrail
        // fleet holds no active template, so `totalInvocations` is 0 for a reason that is
        // not a measurement. `sourceLiveness` records the skip WITH its reason, which is
        // what lets this read `—` instead of "no runtime telemetry".
        const telemetryRead: SourceRead = {
          id: 'guardrailTelemetry',
          value: measuredValue(src.guardrailTelemetry, runtimeSignals),
        };
        // `monthlySpend > 0` is self-proving: every path in the hook that can produce a
        // positive requires a cost payload that said `live: true`. A `0` is the SHARED
        // fallback of three different failure paths (budgets not live, command-center
        // budgets not live, cost_by_model not live) as well as of a genuinely zero-spend
        // account, so it is only a measurement when the Budgets read itself answered live.
        const spendPresent: Presence = s.monthlySpend > 0
          ? true
          : src.budgets.payloadLive === true ? false : null;
        const telemetryPresent = anyPresent([telemetryRead]);
        const blended = blendScoreTerms([
          presenceTerm('Runtime telemetry', telemetryPresent),
          presenceTerm('Cost tracking', spendPresent),
        ]);
        const unmeasured = uniqueSources([
          ...unreadSources(liveness, [telemetryRead]),
          ...(spendPresent === null ? [src.budgets] : []),
        ]);
        const grade = gradeFor(blended.score, blended.basis);
        return finish(def, grade, blended, unmeasured, 2, {
          metric: grade === 'not-assessed'
            ? notAssessedMetric(unmeasured, 2)
            : telemetryPresent === null
              ? `runtime telemetry unread${unreadSuffix(unmeasured.filter(o => o.id !== 'guardrailTelemetry'))}`
              : `${(telemetryRead.value ?? 0).toLocaleString()} runtime events${unreadSuffix(unmeasured)}`,
          action: telemetryPresent === false
            ? 'Wire runtime guardrail telemetry from the fleet'
            : spendPresent === false
              ? 'Enable cost tracking in FinOps'
              : undefined,
          actionNav: telemetryPresent === false ? 'fleet' : 'finops',
        });
      }
      case 'report': {
        // Capstone: governance-control evidence completeness, row by row.
        //
        // `agg.controlStats.percentage` is NOT used. It counts all eleven checklist rows
        // including the two fed by a client-side literal, and counts a row whose source
        // rejected as not-implemented. Grading per row against `CONTROL_ROW_SOURCES`
        // excludes the rows nobody measured instead, and reports how many that was.
        const rows = agg.controlChecklist;
        const terms: ScoreTerm[] = rows.map(row => {
          const ids = CONTROL_ROW_SOURCES[row.id];
          const measured = ids !== undefined && ids.every(id => src[id].measured);
          return { name: row.id, value: row.implemented ? 100 : 0, include: measured };
        });
        const blended = blendScoreTerms(terms);
        // The DISTINCT sources behind the checklist, so a not-assessed metric counts
        // sources against sources rather than against the eleven rows they feed.
        const rowSourceIds = uniqueIds(rows.flatMap(row => [...(CONTROL_ROW_SOURCES[row.id] ?? [])]));
        const unmeasured = uniqueSources(
          rowSourceIds.filter(id => !src[id].measured).map(id => src[id]),
        );
        const grade = gradeFor(blended.score, blended.basis);
        const pct = blended.score ?? 0;
        const unmeasuredRows = blended.basis.termsTotal - blended.basis.termsMeasured;
        return finish(def, grade, blended, unmeasured, rowSourceIds.length, {
          metric: grade === 'not-assessed'
            ? notAssessedMetric(unmeasured, rowSourceIds.length)
            : `${pct}% of ${blended.basis.termsMeasured} measured controls evidenced` +
              (unmeasuredRows > 0 ? ` · ${unmeasuredRows} unmeasured` : ''),
          action: grade !== 'complete'
            ? (blended.basis.excluded.length > 0 && pct >= 99
                ? `Close the evidence gap — ${blended.basis.excluded.length} control(s) have no measured source`
                : 'Close remaining governance controls, then roll up for auditors')
            : undefined,
          actionNav: 'command-center',
        });
      }
      default:
        return {
          ...def,
          status: 'empty',
          grade: 'not-assessed',
          assessed: false,
          score: 0,
          basis: { termsMeasured: 0, termsTotal: 0, terms: [], excluded: [], fabricated: true },
          unmeasured: [],
          metric: 'not graded',
          action: 'This step has no grader wired',
          color: NOT_ASSESSED_COLOR,
        };
    }
  });

  return graded;
}

/**
 * Assemble a `GradedStep`, applying the two invariants in ONE place rather than at six
 * call sites: a not-assessed step always carries an action, and it is never rendered in
 * its step colour.
 */
function finish(
  def: ProgramStepDef,
  grade: StepGrade,
  blended: { score: number | null; basis: ScoreBasis },
  unmeasured: GovernanceSourceOutcome[],
  sourceCount: number,
  parts: { metric: string; action?: string; actionNav?: string },
): GradedStep {
  const notAssessed = grade === 'not-assessed';
  return {
    ...def,
    color: notAssessed ? NOT_ASSESSED_COLOR : def.color,
    status: statusForGrade(grade),
    grade,
    assessed: !notAssessed,
    score: notAssessed ? 0 : (blended.score ?? 0) / 100,
    basis: blended.basis,
    unmeasured,
    metric: parts.metric || notAssessedMetric(unmeasured, sourceCount),
    // THE GUARANTEED ACTION, and the reason it is enforced here rather than trusted to
    // six call sites.
    //
    // `nextBestAction` is `graded.find(g => g.grade !== 'complete' && g.action)`, and
    // `ProgramProgress` renders an emerald "Program complete across all six steps" banner
    // when it returns null. So ANY step that is not complete and carries no action is
    // invisible to the search — and a page full of ungraded steps would congratulate the
    // reader. That is the same renderer trap as `ScorecardStrip`'s ternary falling through
    // to NO GO, and the first version of this file reopened it: a step whose only shortfall
    // was an UNREAD dimension produced `missing === null` (nothing measured is missing) and
    // therefore `action: undefined`, while grading `partial`.
    //
    // The invariant is: `grade !== 'complete'` ⇒ `action` is set. The step's own wording
    // wins when it has one; otherwise the unread source is named; otherwise a generic
    // prompt, so the invariant cannot be broken by a future step that forgets.
    action: notAssessed
      ? notAssessedAction(unmeasured)
      : grade === 'complete'
        ? parts.action
        : parts.action
          ?? (unmeasured.length > 0
            ? notAssessedAction(unmeasured)
            : `Complete the remaining ${def.title} work`),
    actionNav: parts.actionNav,
  };
}

/**
 * Overall program completeness over the steps that could be GRADED, plus the basis.
 *
 * A not-assessed step is excluded, not counted as 0%. Both behaviours are imperfect under
 * a renderer that labels the number "completeness across the six-step program", but
 * exclusion is the one the house rule mandates, and the shrinking denominator travels with
 * the number in `basis` — `termsMeasured` of `termsTotal` — instead of being invisible.
 */
export function programCompletenessBasis(
  graded: GradedStep[],
): { completeness: number | null; basis: ScoreBasis } {
  const blended = blendScoreTerms(
    graded.map(g => ({ name: g.title, value: g.score * 100, include: g.assessed })),
  );
  return { completeness: blended.score, basis: blended.basis };
}

/**
 * Overall program completeness (0..100), evenly weighted across the steps that could be
 * graded.
 *
 * Returns `0` when NOTHING could be graded. That zero is a placeholder, not a
 * measurement — read `programCompletenessBasis(...).basis.fabricated` to tell them apart,
 * and never render a `fabricated` completeness (or the maturity stage derived from it)
 * under a Live badge. Keeping the return type `number` is deliberate: making it nullable
 * is a change to `ProgramProgress`'s ring, maturity ladder and collapsed summary bar, i.e.
 * a consumer change, exactly as `useGovernanceAggregator` kept `trustScore` numeric and
 * shipped `trustScoreBasis` alongside it.
 */
export function programCompleteness(graded: GradedStep[]): number {
  return programCompletenessBasis(graded).completeness ?? 0;
}

/** Maturity stage is derived from completeness — an output, never self-declared. */
export function maturityFor(completeness: number): MaturityStage {
  if (completeness >= 90) return MATURITY_STAGES[3];
  if (completeness >= 60) return MATURITY_STAGES[2];
  if (completeness >= 25) return MATURITY_STAGES[1];
  return MATURITY_STAGES[0];
}

/**
 * Next-best-action = the earliest incomplete step (causal ordering). Returns the
 * step plus its action; null when the whole program is complete.
 *
 * A not-assessed step qualifies — restoring the read IS the next action, and it is the
 * earliest step whose state is unknown, so the causal ordering still holds. Returning
 * null here is what makes the landing page declare the program complete, so this must
 * never be reachable while any step is ungraded; `finish` guarantees the action exists.
 */
export function nextBestAction(graded: GradedStep[]): GradedStep | null {
  return graded.find(g => g.grade !== 'complete' && g.action) ?? null;
}

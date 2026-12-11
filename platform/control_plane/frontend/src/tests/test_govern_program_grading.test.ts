/**
 * THE PROGRAM SPINE: a step graded "complete" off a number nobody measured.
 *
 * `gradeProgram` read bare numbers off `agg.summary` and compared them to zero:
 *
 *     const known = s.totalAgents + s.totalModels;
 *     const score = known > 0 ? 1 : 0;        // → status 'complete', green check
 *
 * `summary.totalModels` is `modelCatalog.live ? modelCatalog.total : 5` inside
 * `useGovernanceAggregator` — a HARDCODED 5 whenever the Bedrock catalog read does not
 * answer. So a dead `GET /api/v1/govern/models/catalog` graded step 1 complete, with a
 * green check, on "5 assets in view". No badge, no loading gate, nothing saying the
 * number was invented. "Complete" is a verdict a human acts on, which makes this the
 * worst arm of the family: it does not merely show a wrong number, it closes a task.
 *
 * MEASURED against the running local backend on 2026-10-23:
 *   GET /api/v1/govern/models/catalog -> live: true, total: 123,
 *       source: "bedrock-list-foundation-models (1 region(s))"
 *   GET /api/v1/govern/agentcore/agents -> live: true, total: 38,
 *       bedrock_agents: 7, agentcore_runtimes: 31
 *   GET /api/v1/deployments            -> [] (a GENUINE measured zero)
 *   GET /api/v1/prioritization         -> 10 use cases, all 10 risk-scored
 *   GET /api/v1/govern/guardrails/list -> 7, all active
 *   GET /api/v1/policies               -> 2, both active
 *   GET /api/v1/govern/guardrails/telemetry?days=1 -> live: true, 315 invocations
 *   GET /api/v1/govern/cost/budgets    -> live: true, total_actual: 4665.23
 *   GET /api/v1/govern/compliance/posture -> 15 frameworks, 826 controls,
 *       total_assessed: 24, 0 frameworks at >=80% assessed  (NO live/source/note triple)
 * The fallback 5 is not even a stale 123 — it is fiction.
 *
 * The rejection strings below are REAL, captured 2026-10-23 by driving the actual
 * `api/client.ts` axios instance and its response interceptor
 * (`error.response?.data?.detail || error.message`, rejected as a real `Error`):
 * a bogus path on 127.0.0.1:8000 yields `Not Found`, port 59999 yields
 * `connect ECONNREFUSED 127.0.0.1:59999`, and a 1ms timeout yields
 * `timeout of 1ms exceeded`. They are pinned rather than paraphrased because the error
 * is the only thing that tells an operator which of those three happened.
 *
 * Every assertion pins one rule from the house doctrine:
 *   - a measured zero and an unmeasured source produce DIFFERENT grades;
 *   - a step is never `complete` from an unmeasured input, and never from a dimension
 *     nobody read, however good the measured part looks;
 *   - an unmeasured input is EXCLUDED from the score, not zeroed;
 *   - a not-assessed step always carries an action, because `nextBestAction` returning
 *     null makes the landing page render "Program complete across all six steps";
 *   - no payload's liveness flag is borrowed for another payload.
 *
 * vitest here runs with no jsdom, so `ProgramProgress` cannot be rendered. The grading
 * logic lives in `governProgram.ts` precisely so these rules are verifiable — the
 * established pattern in this module (`policyDriftDerive`, `governanceSourceLiveness`).
 */

import { describe, it, expect } from 'vitest';
import {
  gradeProgram,
  programCompleteness,
  programCompletenessBasis,
  nextBestAction,
  maturityFor,
  PROGRAM_STEPS,
  type GradedStep,
  type ProgramSignals,
} from '../components/govern/governProgram';
import {
  GOVERNANCE_SOURCE_IDS,
  GOVERNANCE_SOURCES,
  readSource,
  pendingSource,
  skippedSource,
  reduceSourceLiveness,
  type GovernanceSourceId,
  type GovernanceSourceOutcome,
  type GovernanceSourceLiveness,
} from '../components/govern/governanceSourceLiveness';

// ─────────────────────── Real axios rejection texts ───────────────────────

const NOT_FOUND = 'Not Found';
const ECONNREFUSED = 'connect ECONNREFUSED 127.0.0.1:59999';
const TIMEOUT_1MS = 'timeout of 1ms exceeded';

// ─────────────────────────── Source fixtures ───────────────────────────

/** A source that answered. Its own triple is attached only if the payload carries one. */
function answered(id: GovernanceSourceId, live = true): GovernanceSourceOutcome {
  const hasTriple = GOVERNANCE_SOURCES[id].hasLivenessTriple;
  return readSource(
    id,
    { status: 'fulfilled', value: { live, source: 'test', note: null } },
    hasTriple ? p => p : undefined,
  );
}

function rejected(id: GovernanceSourceId, message: string): GovernanceSourceOutcome {
  return readSource(id, { status: 'rejected', reason: new Error(message) });
}

/** All nineteen sources answered, unless overridden. */
function liveness(
  overrides: Partial<Record<GovernanceSourceId, GovernanceSourceOutcome>> = {},
): GovernanceSourceLiveness {
  return reduceSourceLiveness(GOVERNANCE_SOURCE_IDS.map(id => overrides[id] ?? answered(id)));
}

/** Every source rejected — the "backend is down" state. */
function totalOutage(message = ECONNREFUSED): GovernanceSourceLiveness {
  return reduceSourceLiveness(GOVERNANCE_SOURCE_IDS.map(id => rejected(id, message)));
}

// ─────────────────────────── Signal fixtures ───────────────────────────

const rows = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ i }));

/** The twelve governance-control rows the aggregator builds, all implemented. */
const CONTROL_ROWS = [
  'pii-protection',
  'content-filtering',
  'topic-blocking',
  'grounding',
  'word-filter',
  'guardrail-deployed',
  'risk-assessment',
  'business-case',
  'production-deployment',
  'validation-testing',
  'validation-passing',
].map(id => ({ id, implemented: true }));

/**
 * The LIVE local account, verbatim from the curls in the header. Every source measured.
 * `deployments` and `harnesses` are genuinely empty here, which is the measured-zero
 * baseline the unmeasured cases below are compared against.
 */
function signals(over: Partial<ProgramSignals> = {}): ProgramSignals {
  return {
    summary: {
      bedrockAgents: 7,
      agentcoreRuntimes: 31,
      totalModels: 123,
      frameworksCovered: 0,
      frameworksTotal: 15,
      frameworksNeedingAttention: ['SR 26-2', 'NIST AI RMF', 'EU AI Act'],
      guardrailsActive: 7,
      monthlySpend: 4665.23,
      ...over.summary,
    },
    useCases: over.useCases ?? rows(10),
    deployments: over.deployments ?? rows(0),
    frontierAgents: over.frontierAgents ?? rows(2),
    harnesses: over.harnesses ?? rows(0),
    useCaseRiskHeatmap: over.useCaseRiskHeatmap ?? rows(10),
    policyMetricsTotal: over.policyMetricsTotal ?? { activePolicies: 2 },
    guardrailMetricsTotal: over.guardrailMetricsTotal ?? { totalInvocations: 315 },
    controlChecklist: over.controlChecklist ?? CONTROL_ROWS,
    // `in` rather than `??`: `complianceAssurance: null` is a MEANINGFUL override (it is
    // the hook's own signal that the posture payload had no frameworks), and `??` would
    // silently replace it with the default — which is the same class of bug as the one
    // under test.
    complianceAssurance: 'complianceAssurance' in over
      ? over.complianceAssurance ?? null
      : {
          totalControls: 826,
          assessedControls: 24,
          notAssessedControls: 802,
          autoDetectedControls: 34,
          passRateOverAssessedPct: 13,
          assessedPct: 3,
        },
    sourceLiveness: over.sourceLiveness ?? liveness(),
  };
}

/**
 * The signal set the hook ACTUALLY holds when every source rejects, which is not the same
 * as the live set with a different liveness attached. Every array stays `[]`, every count
 * stays `0` — and the three mock-literal fallbacks stay exactly as the hook leaves them:
 *
 *   - `totalModels` = the literal 5 (the defect in this file's header);
 *   - `frameworksCovered` / `frameworksTotal` = the COMPLIANCE_FRAMEWORKS mock checklist
 *     (the exact derived numbers live in mockData.ts; what matters is that nothing
 *     measured them), with `complianceAssurance: null` as the hook's own signal;
 *   - the two `validation-*` control rows stay `implemented: true`, because
 *     `guardrailValidationApi.getSummary()` is a client-side literal that resolves even
 *     when the entire backend is unreachable.
 *
 * The old grader turned this state into "5 assets in view · complete" and
 * "18% controls evidenced", both off data that had never left the browser.
 */
function outageSignals(message = ECONNREFUSED): ProgramSignals {
  return {
    summary: {
      bedrockAgents: 0,
      agentcoreRuntimes: 0,
      totalModels: 5,
      frameworksCovered: 2,
      frameworksTotal: 6,
      frameworksNeedingAttention: ['SR 26-2'],
      guardrailsActive: 0,
      monthlySpend: 0,
    },
    useCases: rows(0),
    deployments: rows(0),
    frontierAgents: rows(0),
    harnesses: rows(0),
    useCaseRiskHeatmap: rows(0),
    policyMetricsTotal: { activePolicies: 0 },
    guardrailMetricsTotal: { totalInvocations: 0 },
    controlChecklist: CONTROL_ROWS.map(r => ({
      ...r,
      implemented: r.id === 'validation-testing' || r.id === 'validation-passing',
    })),
    complianceAssurance: null,
    sourceLiveness: totalOutage(message),
  };
}

const byId = (graded: GradedStep[], id: string): GradedStep => {
  const step = graded.find(g => g.id === id);
  if (!step) throw new Error(`no step ${id}`);
  return step;
};

/** The five sources whose non-answer used to leave `discover` reading the literal 5. */
const ASSET_SOURCES: GovernanceSourceId[] = [
  'awsAgents',
  'frontierAgents',
  'harnesses',
  'deployments',
  'modelCatalog',
];

const allAssetSourcesRejected = (message: string) =>
  liveness(Object.fromEntries(ASSET_SOURCES.map(id => [id, rejected(id, message)])));

// ─────────────────────────── The baseline ───────────────────────────

describe('gradeProgram — the measured local account', () => {
  const graded = gradeProgram(signals());

  it('grades all six steps and nothing else', () => {
    expect(graded.map(g => g.id)).toEqual(PROGRAM_STEPS.map(d => d.id));
  });

  it('Discover is complete on 163 measured assets (38 agents + 2 + 0 + 0, 123 models)', () => {
    const step = byId(graded, 'discover');
    expect(step.grade).toBe('complete');
    expect(step.metric).toBe('163 assets in view');
    expect(step.unmeasured).toEqual([]);
    expect(step.basis.excluded).toEqual([]);
  });

  it('Inventory is complete; Govern and Monitor read their real counts', () => {
    expect(byId(graded, 'inventory').grade).toBe('complete');
    expect(byId(graded, 'inventory').metric).toBe('40 agents · 123 models');
    expect(byId(graded, 'govern').grade).toBe('complete');
    expect(byId(graded, 'govern').metric).toBe('7 guardrails · 2 policies active');
    expect(byId(graded, 'monitor').grade).toBe('complete');
    expect(byId(graded, 'monitor').metric).toBe('315 runtime events');
  });

  it('Assess is partial: 10/10 risk-scored but 0 of 15 frameworks at >=80% assessed', () => {
    const step = byId(graded, 'assess');
    expect(step.grade).toBe('partial');
    expect(step.metric).toBe('0/15 frameworks assessed · 10 risk-scored');
    expect(step.basis.termsMeasured).toBe(2);
  });

  /**
   * The second instance of the same defect, live in the healthy account: two of the
   * twelve checklist rows come from `guardrailValidationApi.getSummary()`, which is
   * `Promise.resolve(MOCK_VALIDATION_SUMMARY)` in api/client.ts. They always resolve, so
   * step 6 used to read "100% controls evidenced" and grade COMPLETE off 10 measured
   * rows and 2 hardcoded ones.
   */
  it('Report can never be complete while two controls come from a client-side literal', () => {
    const step = byId(graded, 'report');
    expect(step.grade).toBe('partial');
    expect(step.basis.termsMeasured).toBe(9);
    expect(step.basis.excluded).toEqual(
      expect.arrayContaining(['validation-testing', 'validation-passing']),
    );
    expect(step.metric).toContain('unmeasured');
    expect(step.metric).not.toBe('100% controls evidenced');
  });

  it('the seeded validation source is reported as seeded, not as measured', () => {
    const outcome = signals().sourceLiveness.sources.guardrailValidation;
    expect(outcome.answered).toBe(true);
    expect(outcome.measured).toBe(false);
    expect(outcome.seeded).toBe(true);
  });
});

// ───────────────── The headline defect: the literal 5 ─────────────────

describe('a step is NOT graded complete from an unmeasured input', () => {
  it('a dead model catalog no longer publishes "5 assets in view" as complete', () => {
    // `summary.totalModels` is left at the hook's literal 5 exactly as it would be.
    const graded = gradeProgram(
      signals({
        summary: { ...signals().summary, totalModels: 5, bedrockAgents: 0, agentcoreRuntimes: 0 },
        sourceLiveness: allAssetSourcesRejected(NOT_FOUND),
      }),
    );
    const step = byId(graded, 'discover');

    expect(step.grade).toBe('not-assessed');
    expect(step.assessed).toBe(false);
    expect(step.metric).not.toContain('5 assets in view');
    expect(step.metric).toContain('not measured');
    expect(step.score).toBe(0);
    expect(step.basis.fabricated).toBe(true);
    expect(step.basis.termsMeasured).toBe(0);
  });

  it('the legacy three-value status takes the NEUTRAL arm, never complete', () => {
    const graded = gradeProgram(outageSignals());
    for (const step of graded) {
      expect(step.grade).toBe('not-assessed');
      // 'empty' renders as the slate dot in ProgramProgress's STATUS_META. Never the
      // emerald check, which is what 'complete' renders as.
      expect(step.status).toBe('empty');
      expect(step.status).not.toBe('complete');
    }
  });

  it('an ungraded step is rendered in slate, not in its step colour', () => {
    const graded = gradeProgram(outageSignals());
    const discover = byId(graded, 'discover');
    const def = PROGRAM_STEPS.find(d => d.id === 'discover')!;
    expect(def.color).toBe('#e11d48');
    expect(discover.color).toBe('#64748b');
  });

  it('names the source and surfaces the VERBATIM axios error in the action', () => {
    for (const message of [NOT_FOUND, ECONNREFUSED, TIMEOUT_1MS]) {
      const graded = gradeProgram(signals({ sourceLiveness: allAssetSourcesRejected(message) }));
      const step = byId(graded, 'discover');
      expect(step.action).toBeDefined();
      expect(step.action).toContain(message);
      expect(step.unmeasured.map(o => o.id).sort()).toEqual([...ASSET_SOURCES].sort());
      expect(step.unmeasured.every(o => o.error === message)).toBe(true);
    }
  });

  it('a seeded payload (live: false) is excluded too — answering is not measuring', () => {
    const graded = gradeProgram(
      signals({
        summary: { ...signals().summary, totalModels: 5, bedrockAgents: 0, agentcoreRuntimes: 0 },
        frontierAgents: rows(0),
        sourceLiveness: liveness({
          modelCatalog: answered('modelCatalog', false),
          awsAgents: answered('awsAgents', false),
        }),
      }),
    );
    const step = byId(graded, 'discover');
    expect(step.grade).toBe('not-assessed');
    expect(step.metric).not.toContain('5 assets');
    expect(step.unmeasured.map(o => o.id)).toEqual(
      expect.arrayContaining(['modelCatalog', 'awsAgents']),
    );
  });
});

// ───────────── measured zero vs unmeasured: different grades ─────────────

describe('a measured zero and an unmeasured source produce different grades', () => {
  const zeroEstate = signals({
    summary: { ...signals().summary, totalModels: 0, bedrockAgents: 0, agentcoreRuntimes: 0 },
    frontierAgents: rows(0),
    harnesses: rows(0),
    deployments: rows(0),
    useCases: rows(0),
    useCaseRiskHeatmap: rows(0),
    sourceLiveness: liveness(),
  });

  it('a measured empty estate grades empty and asks the user to scan', () => {
    const step = byId(gradeProgram(zeroEstate), 'discover');
    expect(step.grade).toBe('empty');
    expect(step.assessed).toBe(true);
    expect(step.metric).toBe('no estate scan yet');
    expect(step.action).toBe('Run Shadow AI detection to surface ungoverned assets');
    expect(step.basis.excluded).toEqual([]);
  });

  it('an unread estate grades not-assessed and asks the operator to fix the read', () => {
    const step = byId(
      gradeProgram({ ...zeroEstate, sourceLiveness: allAssetSourcesRejected(ECONNREFUSED) }),
      'discover',
    );
    expect(step.grade).toBe('not-assessed');
    expect(step.assessed).toBe(false);
    expect(step.metric).not.toBe('no estate scan yet');
    expect(step.action).toContain(ECONNREFUSED);
  });

  it('the two states differ in grade, metric AND action — not just internally', () => {
    const measured = byId(gradeProgram(zeroEstate), 'discover');
    const unmeasured = byId(
      gradeProgram({ ...zeroEstate, sourceLiveness: allAssetSourcesRejected(NOT_FOUND) }),
      'discover',
    );
    expect(measured.grade).not.toBe(unmeasured.grade);
    expect(measured.metric).not.toBe(unmeasured.metric);
    expect(measured.action).not.toBe(unmeasured.action);
    expect(measured.color).not.toBe(unmeasured.color);
  });

  it('a measured zero still counts toward the program score; an unread one is excluded', () => {
    const measured = gradeProgram(zeroEstate);
    const unread = gradeProgram({
      ...zeroEstate,
      sourceLiveness: allAssetSourcesRejected(NOT_FOUND),
    });
    expect(programCompletenessBasis(measured).basis.excluded).not.toContain('Discover');
    expect(programCompletenessBasis(unread).basis.excluded).toContain('Discover');
  });

  it('a skipped telemetry read is unmeasured, not "0 runtime events"', () => {
    const skipped = gradeProgram(
      signals({
        guardrailMetricsTotal: { totalInvocations: 0 },
        sourceLiveness: liveness({
          guardrailTelemetry: skippedSource(
            'guardrailTelemetry',
            'The guardrail list did not answer, so the active-guardrail set is unknown.',
          ),
        }),
      }),
    );
    const step = byId(skipped, 'monitor');
    expect(step.metric).toContain('runtime telemetry unread');
    expect(step.metric).not.toContain('0 runtime events');
    expect(step.grade).not.toBe('complete');
  });

  it('a pending read is neither a zero nor a failure', () => {
    const inflight = gradeProgram(
      signals({
        summary: { ...signals().summary, totalModels: 5, bedrockAgents: 0, agentcoreRuntimes: 0 },
        frontierAgents: rows(0),
        sourceLiveness: reduceSourceLiveness(
          GOVERNANCE_SOURCE_IDS.map(id =>
            ASSET_SOURCES.includes(id) ? pendingSource(id) : answered(id),
          ),
        ),
      }),
    );
    const step = byId(inflight, 'discover');
    expect(step.grade).toBe('not-assessed');
    expect(step.action).toContain('still reading');
  });
});

// ───────────── complete requires that nothing was excluded ─────────────

describe('complete is a claim about EVERY dimension', () => {
  it('Inventory is partial, not complete, when one dimension was never read', () => {
    const graded = gradeProgram(
      signals({
        summary: { ...signals().summary, totalModels: 5 },
        sourceLiveness: liveness({ modelCatalog: rejected('modelCatalog', TIMEOUT_1MS) }),
      }),
    );
    const step = byId(graded, 'inventory');
    expect(step.grade).toBe('partial');
    expect(step.basis.excluded).toEqual(['Models registered']);
    // The measured dimensions both passed, so the score over MEASURED terms is 100 —
    // which is exactly why the grade cannot be read off the score alone.
    expect(step.score).toBe(1);
    expect(step.metric).toContain('— models');
    expect(step.metric).toContain('1 source unread');
  });

  it('Discover stays complete on a partial read, because the test is monotone', () => {
    // 38 agents were MEASURED. An unread catalog could only add models, never remove
    // the agents, so "something is in view" cannot be falsified by it.
    const graded = gradeProgram(
      signals({
        summary: { ...signals().summary, totalModels: 5 },
        sourceLiveness: liveness({ modelCatalog: rejected('modelCatalog', NOT_FOUND) }),
      }),
    );
    const step = byId(graded, 'discover');
    expect(step.grade).toBe('complete');
    // 40 measured assets, NOT 45 — the fabricated 5 is excluded from the count.
    expect(step.metric).toBe('40 assets in view · 1 source unread');
  });

  it('Govern is not complete when the policy read failed, and does not claim 0 policies', () => {
    const graded = gradeProgram(
      signals({
        policyMetricsTotal: { activePolicies: 0 },
        sourceLiveness: liveness({ policies: rejected('policies', ECONNREFUSED) }),
      }),
    );
    const step = byId(graded, 'govern');
    expect(step.grade).toBe('partial');
    expect(step.metric).toBe('7 guardrails · — policies active · 1 source unread');
    expect(step.metric).not.toContain('0 policies');
  });

  it('a posture read that answered with NO frameworks does not grade off the mock', () => {
    // `compliancePosture` carries no live/source/note triple, so its transport settling
    // reports `measured: true` while `frameworksCovered`/`frameworksTotal` are still the
    // COMPLIANCE_FRAMEWORKS mock. `complianceAssurance === null` is the hook's own signal
    // for that state and is what keeps the term excluded.
    const graded = gradeProgram(
      signals({ complianceAssurance: null, summary: { ...signals().summary, frameworksCovered: 4, frameworksTotal: 6 } }),
    );
    const step = byId(graded, 'assess');
    expect(step.grade).toBe('partial');
    expect(step.basis.excluded).toEqual(['Frameworks assessed']);
    expect(step.metric).toContain('— frameworks assessed');
    expect(step.metric).not.toContain('4/6');
  });

  it('0/0 is excluded, not scored as 0 — a fleet of zero has no ratio', () => {
    const graded = gradeProgram(
      signals({ useCases: rows(0), useCaseRiskHeatmap: rows(0) }),
    );
    const step = byId(graded, 'assess');
    expect(step.basis.excluded).toContain('Risk-scored use cases');
    expect(step.basis.termsMeasured).toBe(1);
  });

  it('a measured-live cost read of zero is a finding; an unread one is not', () => {
    const measuredZeroSpend = gradeProgram(
      signals({
        summary: { ...signals().summary, monthlySpend: 0 },
        sourceLiveness: liveness(),
      }),
    );
    const unreadSpend = gradeProgram(
      signals({
        summary: { ...signals().summary, monthlySpend: 0 },
        sourceLiveness: liveness({ budgets: rejected('budgets', ECONNREFUSED) }),
      }),
    );
    expect(byId(measuredZeroSpend, 'monitor').action).toBe('Enable cost tracking in FinOps');
    expect(byId(measuredZeroSpend, 'monitor').basis.excluded).toEqual([]);
    expect(byId(unreadSpend, 'monitor').basis.excluded).toEqual(['Cost tracking']);
    expect(byId(unreadSpend, 'monitor').grade).toBe('partial');
  });
});

// ───────────────── the "Program complete" fall-through ─────────────────

describe('the renderer fall-through traps', () => {
  /**
   * `ProgramProgress` renders an emerald "Program complete across all six steps" banner
   * when `nextBestAction` returns null — the same shape as `ScorecardStrip`'s ternary
   * falling through to NO GO. A not-assessed step with no action would turn a total
   * backend outage into a congratulation.
   */
  it('nextBestAction is never null while any step is ungraded', () => {
    const graded = gradeProgram(outageSignals());
    expect(graded.every(g => g.grade === 'not-assessed')).toBe(true);
    const next = nextBestAction(graded);
    expect(next).not.toBeNull();
    expect(next!.id).toBe('discover');
    expect(next!.action).toContain(ECONNREFUSED);
  });

  it('every not-assessed step carries an action, at every step of the spine', () => {
    for (const id of PROGRAM_STEPS.map(d => d.id)) {
      const graded = gradeProgram(outageSignals(NOT_FOUND));
      const step = byId(graded, id);
      expect(step.grade).toBe('not-assessed');
      expect(step.action, `${id} has no action`).toBeTruthy();
    }
  });

  /**
   * The invariant, stated directly: `grade !== 'complete'` ⇒ `action` is set. The first
   * version of this grader broke it on the PARTIAL arm, not the not-assessed one — a step
   * whose only shortfall was an unread dimension produced `missing === null` ("nothing
   * measured is missing") and so carried no action while grading `partial`. It was
   * therefore invisible to `nextBestAction`, which is one step away from the page
   * declaring the program complete.
   */
  it('every step that is not complete carries an action, in every partial-outage shape', () => {
    const shapes: [string, ProgramSignals][] = [
      ['model catalog unread', signals({
        summary: { ...signals().summary, totalModels: 5 },
        sourceLiveness: liveness({ modelCatalog: rejected('modelCatalog', NOT_FOUND) }),
      })],
      ['policies unread', signals({
        policyMetricsTotal: { activePolicies: 0 },
        sourceLiveness: liveness({ policies: rejected('policies', TIMEOUT_1MS) }),
      })],
      ['telemetry unread', signals({
        guardrailMetricsTotal: { totalInvocations: 0 },
        sourceLiveness: liveness({ guardrailTelemetry: rejected('guardrailTelemetry', ECONNREFUSED) }),
      })],
      ['budgets unread', signals({
        summary: { ...signals().summary, monthlySpend: 0 },
        sourceLiveness: liveness({ budgets: rejected('budgets', NOT_FOUND) }),
      })],
      ['posture answered with no frameworks', signals({ complianceAssurance: null })],
      ['business cases unread', signals({
        sourceLiveness: liveness({ businessCases: rejected('businessCases', NOT_FOUND) }),
      })],
      ['total outage', outageSignals()],
    ];
    for (const [label, input] of shapes) {
      const graded = gradeProgram(input);
      for (const step of graded) {
        if (step.grade === 'complete') continue;
        expect(step.action, `${label}: step ${step.id} is ${step.grade} with no action`).toBeTruthy();
      }
      expect(nextBestAction(graded), `${label}: nextBestAction went null`).not.toBeNull();
    }
  });

  it('a partial step whose measured side is satisfied points at the UNREAD source', () => {
    const graded = gradeProgram(
      signals({
        summary: { ...signals().summary, totalModels: 5 },
        sourceLiveness: liveness({ modelCatalog: rejected('modelCatalog', NOT_FOUND) }),
      }),
    );
    const inventory = byId(graded, 'inventory');
    expect(inventory.grade).toBe('partial');
    // NOT "Register your models" — the models dimension is unknown, not empty.
    expect(inventory.action).toContain('Bedrock foundation model catalog');
    expect(inventory.action).toContain(NOT_FOUND);
  });

  it('an unread posture does not send the reader to score already-scored use cases', () => {
    const graded = gradeProgram(signals({ complianceAssurance: null }));
    const assess = byId(graded, 'assess');
    expect(assess.grade).toBe('partial');
    // All 10 of 10 use cases ARE scored, so this would be a false instruction...
    expect(assess.action).not.toBe('Score remaining use cases for risk');
    // ...and `frameworksNeedingAttention` is the mock list in this state, so it must not
    // be quoted either.
    expect(assess.action).not.toContain('needs attention');
    expect(assess.action).toContain('Compliance posture');
  });

  it('nextBestAction still returns null when every step is genuinely complete', () => {
    const complete = gradeProgram(
      signals({
        summary: { ...signals().summary, frameworksCovered: 15 },
        controlChecklist: CONTROL_ROWS.filter(
          r => r.id !== 'validation-testing' && r.id !== 'validation-passing',
        ),
      }),
    );
    expect(complete.every(g => g.grade === 'complete')).toBe(true);
    expect(nextBestAction(complete)).toBeNull();
  });
});

// ───────────────────── program roll-up and its basis ─────────────────────

describe('programCompleteness excludes ungraded steps instead of zeroing them', () => {
  it('reports the shrinking denominator in the basis', () => {
    const graded = gradeProgram(
      signals({ sourceLiveness: allAssetSourcesRejected(ECONNREFUSED) }),
    );
    const { completeness, basis } = programCompletenessBasis(graded);
    expect(basis.termsTotal).toBe(6);
    expect(basis.termsMeasured).toBeLessThan(6);
    expect(basis.excluded).toContain('Discover');
    expect(basis.fabricated).toBe(false);
    expect(completeness).not.toBeNull();
  });

  it('a total outage is fabricated, not 0% complete', () => {
    const graded = gradeProgram(outageSignals());
    const { completeness, basis } = programCompletenessBasis(graded);
    expect(completeness).toBeNull();
    expect(basis.fabricated).toBe(true);
    expect(basis.termsMeasured).toBe(0);
    // The legacy numeric accessor still has to return a number for the ring; the basis
    // is the only honest reading of it, and `maturityFor` must not be trusted here.
    expect(programCompleteness(graded)).toBe(0);
    expect(maturityFor(programCompleteness(graded)).key).toBe('ad-hoc');
  });

  it('the measured account rolls up to 92% over six graded steps', () => {
    const graded = gradeProgram(signals());
    const { completeness, basis } = programCompletenessBasis(graded);
    expect(basis.termsMeasured).toBe(6);
    expect(basis.fabricated).toBe(false);
    expect(completeness).toBe(92);
    expect(programCompleteness(graded)).toBe(92);
  });
});

// ───────────────────── no borrowing between payloads ─────────────────────

describe('no payload lends its liveness flag to another', () => {
  it('a live budgets read does not make a dead catalog read measured', () => {
    const l = liveness({ modelCatalog: rejected('modelCatalog', NOT_FOUND) });
    expect(l.sources.budgets.payloadLive).toBe(true);
    expect(l.sources.budgets.measured).toBe(true);
    expect(l.sources.modelCatalog.measured).toBe(false);
    expect(l.sources.modelCatalog.payloadLive).toBeNull();

    const graded = gradeProgram(
      signals({ summary: { ...signals().summary, totalModels: 5 }, sourceLiveness: l }),
    );
    expect(byId(graded, 'inventory').basis.excluded).toEqual(['Models registered']);
  });

  it('the census counts sources rather than ORing them', () => {
    const l = allAssetSourcesRejected(TIMEOUT_1MS);
    expect(l.live).toBe(true); // the floor: other sources answered
    expect(l.census.unmeasured).toBe(5);
    expect(l.census.measured).toBe(l.census.total - 5 - l.census.seeded);
  });
});

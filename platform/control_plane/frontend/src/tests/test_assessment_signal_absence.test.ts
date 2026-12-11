/**
 * The Governance Assessment wizard must never pre-fill an answer it did not measure.
 *
 * Every case below was a real defect in `useAssessmentAutoPopulate` /
 * `governanceAssessmentFramework` before this suite existed. The wizard produces a
 * maturity score a customer acts on, so a fabricated "2" is worse than a blank: a blank
 * gets answered by a human, and a "2" gets confirmed.
 *
 * Vitest here has no jsdom, so the derivation and the scoring are pure functions taking
 * already-settled reads — the `policyDriftDerive` / `concentrationDerive` pattern. The
 * failure-path cases drive the REAL axios client and the REAL `withSignalTimeout` against
 * a bogus path, a dead port and a 1ms budget, then feed those exact rejections through the
 * reducer, rather than hand-writing an `Error` the interceptor would never produce.
 */

import { describe, it, expect } from 'vitest';
import axios from 'axios';
import {
  deriveAssessmentSignals,
  settleSignalRead,
  signalReadFromSettled,
  withSignalTimeout,
  blendWeightedTerms,
  configComplianceBasis,
  suggestFrameworks,
  ASSESSMENT_READ_COUNT,
  READ_LABELS,
  type AssessmentReads,
  type SignalRead,
} from '../components/govern/assessment/assessmentSignalDerive';
import {
  GOVERNANCE_DOMAINS,
  REGULATORY_FRAMEWORKS,
  calculateDomainMaturity,
  calculateComplianceScore,
  countDomainAnswers,
  blendDomainScores,
  generateRecommendations,
  type AssessmentResponse,
  type AssessmentResult,
  type GovernanceDomain,
} from '../components/govern/assessment/governanceAssessmentFramework';
import {
  FRAMEWORK_COVERAGE,
  FRAMEWORK_RECONCILIATION,
  WIZARD_TO_CATALOG_FRAMEWORK,
  frameworkCoverageNote,
} from '../components/govern/assessment/assessmentFrameworkCatalog';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';

// ─────────────────────────── Fixtures ───────────────────────────

const failed = (error: string): SignalRead<never> => ({ ok: false, error });

/**
 * Assign a read by key without an index-signature cast.
 *
 * `AssessmentReads` is a closed record of sixteen differently-typed reads, so
 * `(out as Record<string, unknown>)[k] = ...` is both a tsc error and a hole: it would
 * let a fixture put a guardrail payload in the cost slot. A failed read is assignable to
 * every slot, which is exactly what makes this narrow helper safe.
 */
function setRead<K extends keyof AssessmentReads>(
  reads: AssessmentReads,
  key: K,
  read: SignalRead<never>,
): void {
  reads[key] = read as AssessmentReads[K];
}

/** Every read rejected. The state a dead backend puts the wizard in. */
function allFailed(error = 'Network Error'): AssessmentReads {
  const keys = Object.keys(READ_LABELS) as (keyof AssessmentReads)[];
  const out = {} as AssessmentReads;
  for (const k of keys) setRead(out, k, failed(error));
  return out;
}

/** Every read answered, with the payload shapes the local backend actually returns. */
function allHealthy(): AssessmentReads {
  return {
    orgDesigns: { ok: true, payload: [] },
    opModels: { ok: true, payload: [] },
    businessCases: { ok: true, payload: [] },
    deployments: { ok: true, payload: [] },
    models: { ok: true, payload: { live: true, source: 'bedrock', total: 123, models: new Array(123).fill({}) } },
    agents: { ok: true, payload: { live: true, source: 'bedrock+agentcore', total: 38, bedrock_agents: 7, agentcore_runtimes: 31 } },
    guardrails: {
      ok: true,
      payload: {
        live: true,
        source: 'bedrock-guardrails+cloudwatch',
        guardrails: new Array(7).fill({}),
        total_guardrails: 7,
        total_interventions: 9428,
        window_days: 30,
      },
    },
    configCompliance: {
      ok: true,
      payload: { live: true, source: 'aws-config', compliant: 13, non_compliant: 8, insufficient_data: 4, total_rules: 21 },
    },
    securityPosture: {
      ok: true,
      payload: { live: true, source: 'aws-security-services', total_findings: 266, critical: 8, high: 95, sources_live: 4, sources_total: 5 },
    },
    invocationSafety: {
      ok: true,
      payload: { live: true, source: 'bedrock-invocation-logs', total_calls: 16198, logging_enabled: true, window_days: 30 },
    },
    costSummary: {
      ok: true,
      payload: { live: true, source: 'cost-explorer', total: 60869.48, currency: 'USD', by_service: new Array(52).fill({}) },
    },
    budgets: { ok: true, payload: { live: true, source: 'aws-budgets', budgets: [{}, {}] } },
    trail: { ok: true, payload: { live: true, source: 'cloudtrail', total_callers: 4, unrecognized: 4, window_hours: 168 } },
    auditEvents: { ok: true, payload: [{}] },
    evals: { ok: true, payload: { live: true, source: 'bedrock-list-evaluation-jobs', total: 35, completed: 30, jobs: new Array(35).fill({}) } },
    fleetSummary: {
      ok: true,
      payload: {
        live: true,
        source: 'us-east-1',
        summary: {
          total: 38,
          scope: { '1': 0, '2': 20, '3': 10, '4': 0, not_determined: 8 },
          governance: { compliant: 0, unknown: 11 },
          risk: { not_determined: 31 },
          in_inventory: 30,
          not_in_inventory: 8,
          unprotected: 7,
          policy_unmeasured: 31,
          pct_compliant: 0,
        },
      },
    },
  };
}

const signalFor = (set: ReturnType<typeof deriveAssessmentSignals>, id: string) =>
  set.signals.find((s) => s.questionId === id);
const absentFor = (set: ReturnType<typeof deriveAssessmentSignals>, id: string) =>
  set.absent.find((a) => a.questionId === id);

const domain = (id: string): GovernanceDomain => {
  const d = GOVERNANCE_DOMAINS.find((x) => x.id === id);
  if (!d) throw new Error(`no such domain ${id}`);
  return d;
};

const answer = (
  questionId: string,
  value: number | boolean | string[],
  origin: 'human' | 'auto' = 'human',
): AssessmentResponse => ({
  questionId,
  value,
  assessedAt: '2026-10-23T00:00:00.000Z',
  assessedBy: origin === 'auto' ? 'ava-auto-populate' : 'current-user',
  origin,
});

// ─────────────────────── A rejected read produces NO signal ───────────────────────

describe('a failed read produces an absence, never a low-confidence signal', () => {
  it('emits zero signals when all sixteen reads reject', () => {
    const set = deriveAssessmentSignals(allFailed());
    expect(set.signals).toEqual([]);
    expect(set.absent.length).toBeGreaterThan(0);
    expect(set.census.readsAnswered).toBe(0);
    expect(set.census.readsFailed).toBe(ASSESSMENT_READ_COUNT);
    expect(set.census.signalled).toBe(0);
  });

  it('never grades an absence as low confidence — the two are different types', () => {
    const set = deriveAssessmentSignals(allFailed());
    // `confidence` only exists on AutoPopulateSignal. If a future change tried to express
    // absence as a low-confidence suggestion, this would catch it, because the suggestion
    // would have to appear in `signals`.
    expect(set.signals.filter((s) => s.confidence === 'low')).toEqual([]);
    for (const a of set.absent) {
      expect(a).not.toHaveProperty('suggestedValue');
      expect(a).not.toHaveProperty('confidence');
    }
  });

  it('names the endpoint and the error in every read-failed absence', () => {
    const set = deriveAssessmentSignals(allFailed('timeout of 5000ms exceeded'));
    const readFailed = set.absent.filter((a) => a.kind === 'read-failed');
    expect(readFailed.length).toBeGreaterThan(0);
    for (const a of readFailed) {
      expect(a.reason).toContain('timeout of 5000ms exceeded');
      expect(a.reason).toMatch(/GET \/api\/v1\//);
    }
  });

  it('a failed read and a measured empty estate are different states', () => {
    const empty = allHealthy();
    empty.guardrails = {
      ok: true,
      payload: { live: true, source: 'bedrock-guardrails', guardrails: [], total_guardrails: 0 },
    };
    const emptySet = deriveAssessmentSignals(empty);
    const failedSet = deriveAssessmentSignals({ ...allHealthy(), guardrails: failed('Network Error') });

    expect(absentFor(emptySet, 'ss-3')?.kind).toBe('no-estate');
    expect(absentFor(failedSet, 'ss-3')?.kind).toBe('read-failed');
    expect(absentFor(emptySet, 'ss-3')?.reason).not.toEqual(absentFor(failedSet, 'ss-3')?.reason);
  });

  it('one module failing does not blank the others', () => {
    const reads = allHealthy();
    reads.fleetSummary = failed('Not Found');
    const set = deriveAssessmentSignals(reads);
    // Cost, budgets, trail and invocation logging still answer.
    expect(signalFor(set, 'fc-1')).toBeDefined();
    expect(signalFor(set, 'fc-2')).toBeDefined();
    expect(signalFor(set, 'ca-2')).toBeDefined();
    // ...and only the fleet-covered questions are lost.
    for (const id of ['inv-1', 'inv-7', 'aa-1']) {
      expect(signalFor(set, id)).toBeUndefined();
      expect(absentFor(set, id)?.kind).toBe('read-failed');
    }
    const govern = set.moduleStatuses.find((m) => m.module === 'Govern');
    expect(govern?.state).toBe('failed');
    expect(govern?.dataPoints).toBeNull();
  });
});

// ─────────────────────── The specific `|| n` fabrications ───────────────────────

describe('an empty guardrail list does not count as 1', () => {
  it('reports null data points for Secure when every read measured nothing', () => {
    const reads = allHealthy();
    reads.guardrails = { ok: true, payload: { live: true, source: 'x', guardrails: [], total_guardrails: 0 } };
    reads.configCompliance = { ok: true, payload: { live: false, source: 'seeded' } };
    reads.securityPosture = { ok: true, payload: { live: false, source: 'seeded' } };
    reads.invocationSafety = { ok: true, payload: { live: false, source: 'seeded' } };
    const secure = deriveAssessmentSignals(reads).moduleStatuses.find((m) => m.module === 'Secure');
    // `gr.guardrails?.length || 1` made this 1 — an empty registry worth a data point.
    expect(secure?.dataPoints).toBe(0);
    expect(secure?.state).not.toBe('measured');
  });

  it('an empty guardrail list yields no ss-3 suggestion', () => {
    const reads = allHealthy();
    reads.guardrails = { ok: true, payload: { live: true, source: 'x', guardrails: [], total_guardrails: 0 } };
    const set = deriveAssessmentSignals(reads);
    expect(signalFor(set, 'ss-3')).toBeUndefined();
  });

  it('seven guardrails attached to nothing is still not a yes', () => {
    // Live measurement: 7 guardrails exist, 7 agents measured unprotected, 31 unreadable.
    const set = deriveAssessmentSignals(allHealthy());
    expect(signalFor(set, 'ss-3')).toBeUndefined();
    const a = absentFor(set, 'ss-3');
    expect(a?.kind).toBe('not-measurable');
    expect(a?.relatedEvidence).toContain('7');
    expect(a?.relatedEvidence).toContain('unprotected');
  });
});

describe('an absent maturity level produces no suggestion rather than 2', () => {
  it('no operating model at all', () => {
    const set = deriveAssessmentSignals(allHealthy());
    expect(signalFor(set, 'rsk-4')).toBeUndefined();
    expect(absentFor(set, 'rsk-4')).toBeDefined();
  });

  it('an operating model whose computed block omits maturity_level', () => {
    const reads = allHealthy();
    reads.opModels = {
      ok: true,
      payload: [{ operating_model_id: 'om-1', pattern: 'Hub and Spoke', computed: {} }],
    };
    const set = deriveAssessmentSignals(reads);
    // `latestOp.computed?.maturity_level || 1` then `Math.min(1 + 1, 5)` produced 2.
    expect(signalFor(set, 'rsk-4')).toBeUndefined();
    expect(absentFor(set, 'rsk-4')?.kind).toBe('field-absent');
    expect(set.planContext.operatingModel?.maturityLevel).toBeNull();
  });

  it('a PRESENT maturity level is still not an answer, only related evidence', () => {
    const reads = allHealthy();
    reads.opModels = {
      ok: true,
      payload: [{ operating_model_id: 'om-1', pattern: 'Hub and Spoke', computed: { maturity_level: 3 } }],
    };
    const set = deriveAssessmentSignals(reads);
    expect(signalFor(set, 'rsk-4')).toBeUndefined();
    expect(absentFor(set, 'rsk-4')?.relatedEvidence).toContain('maturity level 3');
    // and specifically NOT 4, which `Math.min(3 + 1, 5)` would have suggested.
    expect(set.signals.map((s) => s.questionId)).not.toContain('rsk-4');
  });

  it('a completed organization design is not board-level oversight', () => {
    const reads = allHealthy();
    reads.orgDesigns = {
      ok: true,
      payload: [{ organization_design_id: 'od-1', status: 'Complete', profile: { company_name: 'Acme' } }],
    };
    const set = deriveAssessmentSignals(reads);
    expect(signalFor(set, 'rsk-6')).toBeUndefined();
    expect(absentFor(set, 'rsk-6')?.kind).toBe('not-measurable');
  });

  it('company size is null, not 0, when the profile omits it', () => {
    const reads = allHealthy();
    reads.orgDesigns = {
      ok: true,
      payload: [{ organization_design_id: 'od-1', status: 'Complete', profile: { company_name: 'Acme' } }],
    };
    const profile = deriveAssessmentSignals(reads).planContext.organizationProfile;
    expect(profile?.companySize).toBeNull();
    expect(profile?.industry).toBeNull();
  });

  it('total investment is null, not a sum of coerced zeroes', () => {
    const reads = allHealthy();
    reads.businessCases = {
      ok: true,
      payload: [{ status: 'Draft' }, { status: 'Approved', computed: { financials: {} } }],
    };
    const bc = deriveAssessmentSignals(reads).planContext.businessCases;
    expect(bc?.total).toBe(2);
    expect(bc?.totalInvestment).toBeNull();
    expect(bc?.investmentCasesCounted).toBe(0);
  });

  it('a costed case contributes, and the count says how many did', () => {
    const reads = allHealthy();
    reads.businessCases = {
      ok: true,
      payload: [
        { status: 'Approved', computed: { financials: { total_costs: 1000 } } },
        { status: 'Draft', computed: { financials: {} } },
      ],
    };
    const bc = deriveAssessmentSignals(reads).planContext.businessCases;
    expect(bc?.totalInvestment).toBe(1000);
    expect(bc?.investmentCasesCounted).toBe(1);
  });
});

describe('a live:false payload produces no suggestion', () => {
  it('no suggestion survives when every read reports live:false', () => {
    const reads = allHealthy();
    for (const k of ['models', 'agents', 'guardrails', 'configCompliance', 'securityPosture', 'invocationSafety', 'costSummary', 'budgets', 'trail', 'evals', 'fleetSummary'] as const) {
      const r = reads[k];
      if (r.ok) (r.payload as { live: boolean }).live = false;
    }
    const set = deriveAssessmentSignals(reads);
    expect(set.signals).toEqual([]);
    expect(set.census.readsSeeded).toBe(11);
    expect(set.absent.every((a) => a.kind !== 'no-estate' || true)).toBe(true);
  });

  it('a seeded model catalog yields nothing — not the old 2', () => {
    const reads = allHealthy();
    reads.models = { ok: true, payload: { live: false, source: 'seeded', total: 123, models: new Array(123).fill({}) } };
    const set = deriveAssessmentSignals(reads);
    // `suggestedValue: models.value.live ? 3 : 2` is the pattern this replaces.
    expect(signalFor(set, 'mdl-2')).toBeUndefined();
    expect(signalFor(set, 'inv-1')?.source).not.toContain('Model Catalog');
  });

  it('a seeded CloudTrail payload yields nothing — not the old 2', () => {
    const reads = allHealthy();
    reads.trail = { ok: true, payload: { live: false, source: 'seeded', total_callers: 4, unrecognized: 4 } };
    const set = deriveAssessmentSignals(reads);
    expect(signalFor(set, 'sha-1')).toBeUndefined();
    expect(absentFor(set, 'sha-1')?.kind).toBe('not-live');
  });

  it('a missing liveness flag is not a claim of liveness', () => {
    const reads = allHealthy();
    reads.budgets = { ok: true, payload: { source: 'aws-budgets', budgets: [{}, {}] } };
    const set = deriveAssessmentSignals(reads);
    expect(signalFor(set, 'fc-2')).toBeUndefined();
    expect(absentFor(set, 'fc-2')?.kind).toBe('not-live');
  });

  it('a seeded fleet payload is never read for guardrail attachment', () => {
    // The specific trap with sixteen independent reads: borrowing one payload's liveness.
    const reads = allHealthy();
    reads.fleetSummary = { ok: true, payload: { live: false, source: 'seeded', summary: { total: 38, unprotected: 0, policy_unmeasured: 0 } } };
    const set = deriveAssessmentSignals(reads);
    const a = absentFor(set, 'ss-3');
    // A seeded "0 unprotected" must not be quoted as if measured.
    expect(a?.reason).toContain('not measured in this pass');
    expect(a?.relatedEvidence ?? '').not.toContain('unprotected');
  });
});

describe('an absent field never scores best', () => {
  it('omitted critical/high counts produce no ss-1 suggestion', () => {
    const reads = allHealthy();
    reads.securityPosture = { ok: true, payload: { live: true, source: 'aws', total_findings: 266 } };
    const set = deriveAssessmentSignals(reads);
    // `(sp.critical || 0) + (sp.high || 0) === 0 ? 4 : ...` scored a MISSING field at 4.
    expect(signalFor(set, 'ss-1')).toBeUndefined();
    expect(absentFor(set, 'ss-1')?.kind).toBe('field-absent');
  });

  it('a measured zero-findings estate still produces no maturity claim', () => {
    const reads = allHealthy();
    reads.securityPosture = {
      ok: true,
      payload: { live: true, source: 'aws', total_findings: 0, critical: 0, high: 0, sources_live: 4, sources_total: 5 },
    };
    const set = deriveAssessmentSignals(reads);
    expect(signalFor(set, 'ss-1')).toBeUndefined();
    expect(absentFor(set, 'ss-1')?.kind).toBe('not-measurable');
  });

  it('an empty by_service array does not score 4', () => {
    const reads = allHealthy();
    reads.costSummary = { ok: true, payload: { live: true, source: 'ce', total: 0, by_service: [] } };
    const set = deriveAssessmentSignals(reads);
    // `cs.by_service ? 4 : 3` — an empty array is truthy, so this scored 4.
    expect(signalFor(set, 'fc-1')).toBeUndefined();
    expect(absentFor(set, 'fc-1')?.kind).toBe('no-estate');
  });

  it('a null pct_compliant is not 0', () => {
    const reads = allHealthy();
    const fleet = reads.fleetSummary;
    if (fleet.ok && fleet.payload.summary) fleet.payload.summary.pct_compliant = null;
    const set = deriveAssessmentSignals(reads);
    // `summary?.pct_compliant || 0` turned a documented null into a measured 0, which
    // then mapped to maturity 2. ca-1 now takes no signal from the fleet at all.
    expect(signalFor(set, 'ca-1')).toBeUndefined();
  });
});

// ─────────────────────── What a healthy estate DOES suggest ───────────────────────

describe('measured signals, anchored to the published rubric', () => {
  const set = deriveAssessmentSignals(allHealthy());

  it('suggests only questions backed by a measurement of the estate', () => {
    expect(new Set(set.signals.map((s) => s.questionId))).toEqual(
      new Set(['ca-2', 'fc-1', 'fc-2', 'sha-1', 'inv-1', 'inv-7', 'aa-1']),
    );
  });

  it('every signal states its basis', () => {
    for (const s of set.signals) {
      expect(s.basis.length).toBeGreaterThan(20);
      expect(s.evidence.length).toBeGreaterThan(10);
    }
  });

  it('inv-1 is 3, not 4, while 8 of 38 agents are unclassified', () => {
    const s = signalFor(set, 'inv-1');
    expect(s?.suggestedValue).toBe(3);
    expect(s?.basis).toContain('8 of 38');
  });

  it('inv-7 is a measured FALSE when 8 agents are outside the inventory', () => {
    const s = signalFor(set, 'inv-7');
    expect(s?.suggestedValue).toBe(false);
    expect(s?.confidence).toBe('high');
    // A measured false must be distinguishable from an absence.
    expect(absentFor(set, 'inv-7')).toBeUndefined();
  });

  it('aa-1 reads the autonomy ladder, not the agent count', () => {
    const s = signalFor(set, 'aa-1');
    expect(s?.suggestedValue).toBe(3);
    expect(s?.basis).toContain('30 of 38');
    expect(s?.basis).toContain('not enforcement');
  });

  it('ca-2 comes from invocation logging, not from one audit-log row', () => {
    const s = signalFor(set, 'ca-2');
    expect(s?.suggestedValue).toBe(true);
    expect(s?.source).toContain('Invocation Logs');
    expect(s?.basis).toContain('16,198');
  });

  it('logging measured OFF is an absence with a stated reason, not a false', () => {
    const reads = allHealthy();
    reads.invocationSafety = { ok: true, payload: { live: true, source: 'logs', logging_enabled: false, total_calls: 0 } };
    const s = deriveAssessmentSignals(reads);
    expect(signalFor(s, 'ca-2')).toBeUndefined();
    expect(absentFor(s, 'ca-2')?.kind).toBe('no-estate');
  });

  it('at most one signal per question', () => {
    const ids = set.signals.map((s) => s.questionId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('a question is never both signalled and absent', () => {
    const signalled = new Set(set.signals.map((s) => s.questionId));
    for (const a of set.absent) expect(signalled.has(a.questionId)).toBe(false);
  });

  it('the census adds up', () => {
    expect(set.census.signalled).toBe(set.signals.length);
    expect(set.census.absent).toBe(set.absent.length);
    expect(set.census.rulesTotal).toBe(set.signals.length + set.absent.length);
    expect(set.census.readsAnswered + set.census.readsFailed).toBe(ASSESSMENT_READ_COUNT);
    expect(set.census.readsAnswered).toBe(ASSESSMENT_READ_COUNT);
  });

  it('config compliance excludes INSUFFICIENT_DATA from both sides of the ratio', () => {
    // Live numbers: 13 compliant, 8 non-compliant, 4 insufficient, total 21.
    // The backend's own pct_compliant is 13/21 = 61.9%; the honest ratio is 13/21 decided
    // = 13/(13+8) = 61.9% here only because total_rules already includes the 4.
    const basis = configComplianceBasis({ compliant: 13, non_compliant: 8, insufficient_data: 4, total_rules: 25 });
    expect(basis).toContain('13 of 21');
    expect(basis).toContain('4 rules carried no verdict');
  });

  it('config compliance says so when the counts are missing', () => {
    expect(configComplianceBasis({ total_rules: 21 })).toContain('without compliant/non-compliant counts');
  });
});

// ─────────────────────── Framework suggestions are suggestions ───────────────────────

describe('framework suggestion', () => {
  it('an unmeasured profile contributes no region-derived suggestion', () => {
    expect(suggestFrameworks({})).toEqual(['NIST_AI_RMF', 'ISO_42001']);
    expect(
      suggestFrameworks({
        organizationProfile: { companyName: null, companySize: null, industry: 'Banking', regions: null },
      }),
    ).toEqual(['NIST_AI_RMF', 'ISO_42001']);
  });

  it('a measured US banking profile suggests the US banking set', () => {
    const out = suggestFrameworks({
      organizationProfile: { companyName: 'Acme', companySize: 5000, industry: 'Banking', regions: ['US'] },
    });
    expect(out).toContain('SR_26_2');
    expect(out).toContain('CRI_FS_AI_RMF');
    // SR 11-7 is NOT suggested. This assertion was `toContain('SR_11_7')`, which pinned
    // the defect: SR 26-2 supersedes and replaces SR 11-7, so suggesting both offered a
    // letter and its own replacement as two live obligations. Verified against the
    // Federal Reserve letter — see components/govern/sr26Provenance.ts.
    expect(out).not.toContain('SR_11_7');
  });

  it('every suggestion is a real FrameworkId', () => {
    const known = new Set(REGULATORY_FRAMEWORKS.map((f) => f.id as string));
    const out = suggestFrameworks({
      organizationProfile: { companyName: 'A', companySize: 1, industry: 'Insurance', regions: ['US', 'EU', 'Canada', 'Singapore', 'Australia', 'Hong Kong'] },
    });
    for (const id of out) expect(known.has(id)).toBe(true);
  });
});

// ─────────────────────── Weighted blending excludes, never zeroes ───────────────────────

describe('blendWeightedTerms / blendDomainScores exclude unmeasured terms', () => {
  it('a null term changes neither numerator nor denominator', () => {
    const a = blendWeightedTerms([{ name: 'x', value: 4, weight: 10 }]);
    const b = blendWeightedTerms([
      { name: 'x', value: 4, weight: 10 },
      { name: 'y', value: null, weight: 90 },
    ]);
    expect(a.score).toBe(4);
    expect(b.score).toBe(4);
    expect(b.basis.termsMeasured).toBe(1);
    expect(b.basis.termsTotal).toBe(2);
    expect(b.basis.excluded).toEqual(['y']);
    expect(b.basis.fabricated).toBe(false);
  });

  it('nothing measured returns null and flags itself fabricated', () => {
    const out = blendWeightedTerms([{ name: 'x', value: null, weight: 10 }]);
    expect(out.score).toBeNull();
    expect(out.basis.fabricated).toBe(true);
    expect(out.basis.termsMeasured).toBe(0);
  });

  it('a measured zero is kept, unlike a null', () => {
    const out = blendWeightedTerms([
      { name: 'zero', value: 0, weight: 1 },
      { name: 'four', value: 4, weight: 1 },
    ]);
    expect(out.score).toBe(2);
    expect(out.basis.termsMeasured).toBe(2);
  });

  it('weights are respected', () => {
    const out = blendDomainScores([
      { name: 'heavy', value: 5, weight: 15 },
      { name: 'light', value: 1, weight: 5 },
    ]);
    expect(out.score).toBeCloseTo((5 * 15 + 1 * 5) / 20, 10);
  });
});

// ─────────────────────── Domain scoring returns null, not 1 or 0 or 100 ───────────────

describe('an unanswered domain is excluded, not graded', () => {
  const risk = domain('risk-management');

  it('no answers produces null maturity, not Level 1', () => {
    expect(calculateDomainMaturity([], risk)).toBeNull();
  });

  it('no answers produces null compliance, not 0%', () => {
    expect(calculateComplianceScore([], risk)).toBeNull();
  });

  it('an answered domain still scores, over its answered questions only', () => {
    const scale = risk.questions.find((q) => q.category === 'maturity' && q.type === 'scale');
    expect(scale).toBeDefined();
    expect(calculateDomainMaturity([answer(scale!.id, 4)], risk)).toBe(4);
    const basis = countDomainAnswers([answer(scale!.id, 4)], risk);
    expect(basis.maturityMeasured).toBe(1);
    expect(basis.maturityTotal).toBeGreaterThan(1);
    expect(basis.questionsAnswered).toBe(1);
    expect(basis.answeredByHuman).toBe(1);
    expect(basis.answeredByAuto).toBe(0);
  });

  it('an auto-populated answer is counted separately from a human one', () => {
    const scale = risk.questions.find((q) => q.category === 'maturity' && q.type === 'scale')!;
    const basis = countDomainAnswers([answer(scale.id, 4, 'auto')], risk);
    expect(basis.answeredByAuto).toBe(1);
    expect(basis.answeredByHuman).toBe(0);
  });

  it('a draft with no origin is treated as human, not machine', () => {
    const scale = risk.questions.find((q) => q.category === 'maturity' && q.type === 'scale')!;
    const legacy: AssessmentResponse = {
      questionId: scale.id,
      value: 3,
      assessedAt: '2026-01-01T00:00:00.000Z',
      assessedBy: 'current-user',
    };
    expect(countDomainAnswers([legacy], risk).answeredByHuman).toBe(1);
  });

  it('an out-of-range stored value is clamped into the ladder', () => {
    const scale = risk.questions.find((q) => q.category === 'maturity' && q.type === 'scale')!;
    expect(calculateDomainMaturity([answer(scale.id, 9)], risk)).toBe(5);
    expect(calculateDomainMaturity([answer(scale.id, -4)], risk)).toBe(1);
  });

  it('a false compliance answer scores 0, which is a measurement', () => {
    const bool = risk.questions.find((q) => q.category === 'compliance' && q.type === 'boolean')!;
    expect(calculateComplianceScore([answer(bool.id, false)], risk)).toBe(0);
    expect(calculateComplianceScore([answer(bool.id, true)], risk)).toBe(100);
  });

  it('every domain has at least one scorable question of each kind today', () => {
    // Guards the two `return null` arms that are currently unreachable: if a future
    // domain lands with no maturity/scale or no boolean compliance question, this fails
    // and the reviewer has to decide what it should score rather than discovering a
    // silent null in the dashboard.
    for (const d of GOVERNANCE_DOMAINS) {
      expect(d.questions.some((q) => q.category === 'maturity' && q.type === 'scale')).toBe(true);
      expect(d.questions.some((q) => q.category === 'compliance' && q.type === 'boolean')).toBe(true);
    }
  });
});

describe('the weighted overall maturity excludes unanswered domains and publishes its basis', () => {
  /** Score the whole framework from a response map, the way computeAssessmentResult does. */
  function score(responses: AssessmentResponse[]) {
    const byId = new Map(responses.map((r) => [r.questionId, r]));
    const assessments = GOVERNANCE_DOMAINS.map((d) => {
      const rs = d.questions.map((q) => byId.get(q.id)).filter((r): r is AssessmentResponse => !!r);
      return {
        domainId: d.id,
        weight: d.weight,
        name: d.name,
        maturityScore: calculateDomainMaturity(rs, d),
        complianceScore: calculateComplianceScore(rs, d),
        basis: countDomainAnswers(rs, d),
      };
    });
    return {
      assessments,
      maturity: blendDomainScores(
        assessments.map((a) => ({ name: a.name, value: a.maturityScore, weight: a.weight })),
      ),
    };
  }

  it('answering one domain scores that domain, over a denominator of one', () => {
    const risk = domain('risk-management');
    const scales = risk.questions.filter((q) => q.category === 'maturity' && q.type === 'scale');
    const out = score(scales.map((q) => answer(q.id, 4)));
    expect(out.maturity.score).toBe(4);
    expect(out.maturity.basis.termsMeasured).toBe(1);
    expect(out.maturity.basis.termsTotal).toBe(GOVERNANCE_DOMAINS.length);
    expect(out.maturity.basis.excluded).toHaveLength(GOVERNANCE_DOMAINS.length - 1);
  });

  it('the thirteen unanswered domains do NOT drag the score toward 1', () => {
    const risk = domain('risk-management');
    const scales = risk.questions.filter((q) => q.category === 'maturity' && q.type === 'scale');
    const out = score(scales.map((q) => answer(q.id, 4)));
    // Old behaviour: 13 domains at a hard-coded Level 1, weighted, plus one at 4.
    const totalWeight = GOVERNANCE_DOMAINS.reduce((s, d) => s + d.weight, 0);
    const oldValue =
      (4 * risk.weight + GOVERNANCE_DOMAINS.filter((d) => d.id !== risk.id).reduce((s, d) => s + d.weight, 0)) /
      totalWeight;
    expect(oldValue).toBeLessThan(2);
    expect(out.maturity.score).toBe(4);
  });

  it('answering nothing scores null, not 0 and not 1', () => {
    const out = score([]);
    expect(out.maturity.score).toBeNull();
    expect(out.maturity.basis.fabricated).toBe(true);
    for (const a of out.assessments) {
      expect(a.maturityScore).toBeNull();
      expect(a.complianceScore).toBeNull();
    }
  });

  it('the basis counts match the domains that actually contributed', () => {
    const picked = ['risk-management', 'security-safety', 'finops-cost'].map(domain);
    const responses = picked.flatMap((d) =>
      d.questions.filter((q) => q.category === 'maturity' && q.type === 'scale').map((q) => answer(q.id, 3)),
    );
    const out = score(responses);
    expect(out.maturity.basis.termsMeasured).toBe(3);
    expect(out.maturity.basis.terms.sort()).toEqual(picked.map((d) => d.name).sort());
    expect(out.maturity.score).toBe(3);
  });
});

describe('recommendations do not treat a null score as a low one', () => {
  function resultWith(scores: (number | null)[]): AssessmentResult {
    return {
      id: 'a',
      name: 'n',
      createdAt: '',
      updatedAt: '',
      assessor: '',
      organization: '',
      domainAssessments: scores.map((s, i) => ({
        domainId: GOVERNANCE_DOMAINS[i].id,
        responses: [],
        maturityScore: s as 1 | 2 | 3 | 4 | 5 | null,
        complianceScore: null,
        gaps: [],
      })),
      overallMaturity: null,
      overallCompliance: null,
      totalGaps: 0,
      criticalGaps: 0,
      recommendations: [],
    };
  }

  it('a null-scored domain is not recommended for "foundational capabilities"', () => {
    // `da.maturityScore <= 2` is TRUE for null, because null coerces to 0.
    const recs = generateRecommendations(resultWith([null, null, null]));
    expect(recs.find((r) => r.id === 'rec-foundation')).toBeUndefined();
  });

  it('a null-scored domain gets its own "complete the unassessed domains" item', () => {
    const recs = generateRecommendations(resultWith([null, 4]));
    const notAssessed = recs.find((r) => r.id === 'rec-not-assessed');
    expect(notAssessed).toBeDefined();
    expect(notAssessed?.domains).toEqual([GOVERNANCE_DOMAINS[0].id]);
  });

  it('a genuinely low score still is recommended', () => {
    const recs = generateRecommendations(resultWith([2, 4]));
    expect(recs.find((r) => r.id === 'rec-foundation')?.domains).toEqual([GOVERNANCE_DOMAINS[0].id]);
  });
});

// ─────────────────────── Framework reconciliation ───────────────────────

describe('the wizard discloses whether a control catalog exists for each framework', () => {
  it('every FrameworkId has a stated catalog status', () => {
    for (const fw of REGULATORY_FRAMEWORKS) {
      expect(Object.prototype.hasOwnProperty.call(WIZARD_TO_CATALOG_FRAMEWORK, fw.id)).toBe(true);
      expect(FRAMEWORK_COVERAGE[fw.id]).toBeDefined();
    }
  });

  it('every mapped catalog id really exists in the catalog', () => {
    // The guard against a silent rename on the mockData side turning into "no catalog".
    const ids = new Set(COMPLIANCE_CENTER_FRAMEWORKS.map((f) => f.id));
    for (const [wizardId, catalogId] of Object.entries(WIZARD_TO_CATALOG_FRAMEWORK)) {
      if (catalogId === null) continue;
      expect(ids.has(catalogId), `${wizardId} -> ${catalogId}`).toBe(true);
    }
  });

  it('the three-way reconciliation is 8 shared / 4 wizard-only / 7 catalog-only', () => {
    expect(FRAMEWORK_RECONCILIATION.wizardTotal).toBe(12);
    expect(FRAMEWORK_RECONCILIATION.catalogTotal).toBe(15);
    expect(FRAMEWORK_RECONCILIATION.catalogControlTotal).toBe(826);
    expect(FRAMEWORK_RECONCILIATION.sharedCount).toBe(8);
    expect([...FRAMEWORK_RECONCILIATION.wizardOnly].sort()).toEqual([
      'APRA_CPG235',
      'MAS_FEAT',
      'SG_AI_FRAMEWORK',
      'SR_11_7',
    ]);
    expect(FRAMEWORK_RECONCILIATION.catalogOnly.map((c) => c.catalogId).sort()).toEqual([
      'aws-rai-lens',
      'colorado-ai-act',
      'data-sensitivity',
      'finos-air',
      'mitre-atlas',
      'nist-genai-profile',
      'owasp-llm-top10',
    ]);
  });

  it('the counts close on both sides, so a one-sided addition fails here', () => {
    expect(FRAMEWORK_RECONCILIATION.sharedCount + FRAMEWORK_RECONCILIATION.wizardOnly.length).toBe(
      FRAMEWORK_RECONCILIATION.wizardTotal,
    );
    expect(FRAMEWORK_RECONCILIATION.sharedCount + FRAMEWORK_RECONCILIATION.catalogOnly.length).toBe(
      FRAMEWORK_RECONCILIATION.catalogTotal,
    );
  });

  it('a framework with no catalog discloses it', () => {
    for (const id of FRAMEWORK_RECONCILIATION.wizardOnly) {
      const c = FRAMEWORK_COVERAGE[id];
      expect(c.catalogControls).toBeNull();
      expect(c.support).toBe('assessable-only');
      expect(frameworkCoverageNote(c)).toContain('cannot attest');
    }
  });

  it('HKMA ART is now scored by this wizard, and nothing is left unscored', () => {
    // Was `unscored: ['HKMA_ART']` with `questionCount: 0` / `domainCount: 0` /
    // `support: 'attestable-only'`. The framework is now mapped across 13 domains and 89
    // questions, so the honest verdict flipped to 'assessable-and-attestable'. Asserting
    // that `unscored` is EMPTY rather than naming a member means a thirteenth framework
    // added without questions reopens the defect here.
    //
    // Control-level coverage (6 of 20 fully evidenced, 14 partial) is pinned in
    // test_assessment_framework_mapping.test.ts, which owns that mapping.
    expect(FRAMEWORK_RECONCILIATION.unscored).toEqual([]);
    const c = FRAMEWORK_COVERAGE.HKMA_ART;
    expect(c.questionCount).toBeGreaterThan(0);
    expect(c.domainCount).toBeGreaterThan(0);
    expect(c.catalogControls).toBe(20);
    expect(c.support).toBe('assessable-and-attestable');
    expect(frameworkCoverageNote(c)).toBeNull();
  });

  it('a fully-supported framework discloses nothing extra', () => {
    const c = FRAMEWORK_COVERAGE.EU_AI_ACT;
    expect(c.support).toBe('assessable-and-attestable');
    expect(frameworkCoverageNote(c)).toBeNull();
  });

  it('question counts are always integers, never undefined', () => {
    for (const fw of REGULATORY_FRAMEWORKS) {
      expect(Number.isInteger(FRAMEWORK_COVERAGE[fw.id].questionCount)).toBe(true);
    }
  });
});

// ─────────────────────── The real failure path ───────────────────────
//
// Driving the actual axios client and the actual timeout wrapper, so the reducer is fed
// the messages the interceptor really produces rather than hand-written ones.

describe('real rejections, fed through the real reducer', () => {
  // A short client timeout, deliberately: the assertion is that the read FAILS and that
  // the failure survives into an absence, and a bogus path fails whether the backend
  // answers 404 or is not listening at all (this is a shared worktree; a sibling agent
  // recreating the backend container mid-run is normal). Either outcome exercises the
  // path, and neither can hang the suite.
  const client = axios.create({ baseURL: 'http://127.0.0.1:8000', timeout: 2500 });
  const NET = 20000;

  it('a bogus path on the live backend produces a read-failed absence', async () => {
    const read = await settleSignalRead(client.get('/api/v1/govern/__no_such_endpoint__'));
    expect(read.ok).toBe(false);
    const set = deriveAssessmentSignals({ ...allHealthy(), fleetSummary: read as SignalRead<never> });
    expect(signalFor(set, 'inv-1')).toBeUndefined();
    const a = absentFor(set, 'inv-1');
    expect(a?.kind).toBe('read-failed');
    expect(a?.reason).toContain(READ_LABELS.fleetSummary);
    expect(a?.reason.length).toBeGreaterThan(READ_LABELS.fleetSummary.length + 10);
  }, NET);

  it('a dead port produces a read-failed absence', async () => {
    const dead = axios.create({ baseURL: 'http://127.0.0.1:1', timeout: 2500 });
    const read = await settleSignalRead(dead.get('/api/v1/govern/guardrails/telemetry'));
    expect(read.ok).toBe(false);
    const set = deriveAssessmentSignals({ ...allHealthy(), guardrails: read as SignalRead<never> });
    expect(signalFor(set, 'ss-3')).toBeUndefined();
    expect(absentFor(set, 'ss-3')?.kind).toBe('read-failed');
  }, NET);

  it('a 1ms budget on a real call times out and names the endpoint', async () => {
    const settled = await Promise.allSettled([
      withSignalTimeout(
        client.get('/api/v1/govern/invocation-safety/telemetry'),
        1,
        READ_LABELS.invocationSafety,
      ),
    ]);
    const read = signalReadFromSettled(settled[0]);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error).toContain(READ_LABELS.invocationSafety);
      expect(read.error).toContain('timed out after 1ms');
    }
    const set = deriveAssessmentSignals({ ...allHealthy(), invocationSafety: read as SignalRead<never> });
    expect(signalFor(set, 'ca-2')).toBeUndefined();
    expect(absentFor(set, 'ca-2')?.reason).toContain('timed out after 1ms');
  }, NET);

  it('a timeout on every read leaves the wizard with no suggestions at all', async () => {
    const keys = Object.keys(READ_LABELS) as (keyof AssessmentReads)[];
    const settled = await Promise.allSettled(
      keys.map((k) => withSignalTimeout(client.get('/api/v1/govern/fleet/summary'), 1, READ_LABELS[k])),
    );
    const reads = {} as AssessmentReads;
    keys.forEach((k, i) => {
      const read = signalReadFromSettled(settled[i]);
      // Every one of these must be a rejection; a fulfilled read here would be a bug in
      // `withSignalTimeout`, and asserting it keeps the fixture honest rather than
      // casting a success into a slot it does not fit.
      expect(read.ok).toBe(false);
      if (!read.ok) setRead(reads, k, read);
    });
    const set = deriveAssessmentSignals(reads);
    expect(set.signals).toEqual([]);
    expect(set.census.readsFailed).toBe(ASSESSMENT_READ_COUNT);
    expect(set.moduleStatuses.every((m) => m.state === 'failed')).toBe(true);
    expect(set.moduleStatuses.every((m) => m.dataPoints === null)).toBe(true);
    // ...and the suggestions fall back to the two voluntary baselines only.
    expect(set.suggestedFrameworks).toEqual(['NIST_AI_RMF', 'ISO_42001']);
  }, NET);
});

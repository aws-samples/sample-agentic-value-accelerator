/**
 * THE DENY PLAN MUST NEVER READ AS SAFER THAN IT IS.
 *
 * This surface exists to answer one question before a human authorises a preventive
 * control: what would it deny, whose roles would it reach, and what would it cost in live
 * traffic. Every way of getting that wrong makes the plan look SAFER, which is the
 * direction that gets something applied:
 *
 *   1. `models_in_use_denied` is nullable. `?? 0` turns "we could not tell whether this
 *      stops production traffic" into "this stops no production traffic". On an inverted
 *      metric a fabricated zero is the most flattering available value, and it is produced
 *      at the exact moment the read went blind. Mutation: `plan.models_in_use_denied ?? 0`.
 *   2. `affected_principals` is null — never `[]` — for a failed discovery. An empty list
 *      renders as "nothing would be affected", i.e. safe to apply. Mutation:
 *      `plan.affected_principals ?? []`, which routes the null case into `none_found`.
 *   3. `idempotency_key` must be withheld while `plan_complete` is false. A payload
 *      carrying both is a broken contract; rendering the key anyway passes the breakage to
 *      whoever acts on it. Mutation: drop the contradiction arm.
 *   4. `enforced` / `attached` are literal constants on the backend. A `true` means the
 *      response is not from the plan path, and printing the reassuring statement over it
 *      would be a lie printed on top of the evidence that it is one.
 *   5. `principal_completeness` is always `floor`. A floor can prove a breach but never
 *      compliance, so an unrecognised value must not quietly upgrade to a complete list.
 *
 * FIXTURES ARE THE LIVE SHAPE, measured 2026-11-05 by driving
 * `GET /api/v1/govern/enforcement/model-deny-plan` against the running backend (HTTP 200,
 * 24,337 bytes for the default rule):
 *
 *     rule                     denied   total   in use   principals (in plan / excluded)
 *     gate_verdict_fail             2     134        0    35 (10 / 25)
 *     no_recorded_approval        133     134        7    35 (10 / 25)
 *
 * Both runs reported `plan_complete: false` with 2 reasons and `idempotency_key: null`,
 * `principal_completeness: "floor"`, `retirements_measured: true`, and 5 `never_block`
 * entries. Exclusion reasons measured: 21 `outside_write_grant`, 3 `never_deny`, 1
 * `default_service_role`. 24 of 35 roles were OUTSIDE the write grant, which on this
 * account is every role the grant does not name — the grant is not deployed at all.
 *
 * EVERY FIXTURE BELOW CROSSES THE BRANCH IT TESTS. The unknown-traffic fixture sets
 * `models_in_use_denied: null` while keeping a non-empty `models_denied`, so the three arms
 * of `productionBlastRadius` are genuinely distinguishable; a fixture with no denied models
 * would make `unknown` and `stops_nothing` agree by construction and the gate would pass
 * under the `?? 0` mutation.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  AwsAffectedPrincipal,
  AwsDeniedModel,
  AwsModelDenyPlanResponse,
} from '../api/client';
import { ENFORCE_GAP } from '../components/govern/loop/modelLoopDerive';
import {
  NOT_MEASURED,
  APPLY_ARM_CLAIM,
  RULE_IDS,
  RULE_OPTIONS,
  applyReadiness,
  attachmentClaim,
  attributionClaim,
  completenessClaim,
  disclosures,
  documentSummary,
  exclusionGroups,
  exclusionLabel,
  modelFacts,
  principalPartition,
  productionBlastRadius,
  undecidableFact,
  unreachableCount,
} from '../components/govern/enforce/modelDenyPlanDerive';
import { codeOnly } from './sourceText';

const GOVERN = resolve(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => readFileSync(resolve(GOVERN, ...p), 'utf8');

function deniedModel(over: Partial<AwsDeniedModel> = {}): AwsDeniedModel {
  return {
    model_id: 'anthropic.claude-3-5-sonnet-20240620-v1:0',
    reason: "gate verdict is 'fail'",
    selected_by: 'rule',
    retirement_status_unknown: false,
    decommissioned_at: null,
    gate_verdict: 'fail',
    approved: false,
    in_use: false,
    invocations: null,
    stage: 'evaluated',
    resource_arn: 'arn:aws:bedrock:*::foundation-model/anthropic.claude-3-5-sonnet-20240620-v1:0',
    denied_in_production: false,
    ...over,
  };
}

function principal(over: Partial<AwsAffectedPrincipal> = {}): AwsAffectedPrincipal {
  return {
    role: 'AmazonBedrockAgentCoreSDKRuntime-us-east-1-24806bd652',
    role_class: 'dedicated',
    in_plan: true,
    exclusion_reason: null,
    exclusion_detail: null,
    within_write_grant: true,
    discovered_via: 'invocation-log identity.arn + fleet execution-role enumeration',
    models: [],
    ...over,
  };
}

/** The default-rule shape as measured, minus the row counts the tests vary. */
function plan(over: Partial<AwsModelDenyPlanResponse> = {}): AwsModelDenyPlanResponse {
  return {
    enforced: false,
    attached: false,
    statement: 'NOTHING IS ATTACHED AND NOTHING IS ENFORCED. This is a plan.',
    rule: 'gate_verdict_fail',
    rule_describe: "Deny a model whose evaluation gate verdict is an explicit 'fail'.",
    selection_describe: 'The deny set is the UNION of two arms.',
    models_denied: [deniedModel(), deniedModel({ model_id: 'anthropic.claude-opus-5' })],
    models_undecidable: [],
    models_denied_by_rule: 2,
    models_denied_retired_in_use: 0,
    models_retired_excluded: [],
    retirements_measured: true,
    models_total: 134,
    models_in_use_denied: 0,
    models_measured: true,
    undenyable: [],
    affected_principals: [
      principal(),
      principal({
        role: 'AVAGovernModelEvalRole',
        in_plan: false,
        exclusion_reason: 'never_deny',
        exclusion_detail: 'The evaluation probe role.',
        within_write_grant: false,
        discovered_via: 'invocation-log identity.arn',
      }),
      principal({
        role: 'AgentCore-agenticdetectiv-ApplicationAgentTelemetry-9HbUCvLZLpka',
        in_plan: false,
        exclusion_reason: 'outside_write_grant',
        exclusion_detail: 'This role matches none of the resource patterns.',
        within_write_grant: false,
        discovered_via: 'fleet execution-role enumeration',
      }),
      principal({
        role: 'AWSServiceRoleForBedrock',
        in_plan: false,
        exclusion_reason: 'default_service_role',
        exclusion_detail: 'An AWS default service role.',
        within_write_grant: false,
        discovered_via: 'fleet execution-role enumeration',
      }),
    ],
    principals_measured: true,
    principals_unknown_reason: null,
    principals_in_plan: 1,
    principals_excluded: 3,
    principal_completeness: 'floor',
    principal_discovery_method: 'UNION of two reads over a 720h window in us-east-1.',
    policy_name: 'AvaModelGovernanceDeny',
    policy_document: {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'AvaModelGovernanceDenyUnapprovedModelInvocation',
          Effect: 'Deny',
          Action: ['bedrock:InvokeModel', 'bedrock:Converse'],
          Resource: [
            'arn:aws:bedrock:*::foundation-model/anthropic.claude-3-5-sonnet-20240620-v1:0',
            'arn:aws:bedrock:*::foundation-model/anthropic.claude-opus-5',
          ],
        },
      ],
    },
    policy_document_note: 'The exact inline policy that WOULD be written.',
    scope_note: 'THE DOCUMENT REACHES FURTHER THAN THE EVIDENCE, DELIBERATELY.',
    plan_complete: false,
    /**
     * RE-FIXTURED 2026-11-11. This list held the two COVERAGE sentences ("NON-ROLE
     * principal", "not IAM roles"), which is what the backend used to put here and is
     * why the apply arm could never be reached. Those moved to `coverage_gaps`; a
     * genuine unanswered read lives here instead, so the fixture now CROSSES the
     * boundary the code branches on rather than sitting on one side of it.
     */
    plan_incomplete_reasons: [
      'Principal discovery did not answer, so the affected-principal list is UNKNOWN.',
    ],
    coverage_gaps: [
      'This backend runs as a NON-ROLE principal.',
      '7 invocation caller(s) are not IAM roles.',
    ],
    idempotency_key: null,
    never_block: ['AVAGovern*: AVA\'s own role family.'],
    live: true,
    source: 'onboarding-spine + cloudwatch-logs-insights',
    note: 'This plan is INCOMPLETE.',
    method: 'Models: the onboarding read, filtered by the stated rule.',
    ...over,
  };
}

describe('the live-traffic blast radius has three arms, and null is one of them', () => {
  it('a measured 0 says applying this stops nothing', () => {
    const r = productionBlastRadius(plan({ models_in_use_denied: 0 }));
    expect(r.kind).toBe('stops_nothing');
    expect(r.tone).toBe('ok');
    expect(r.value).toBe('0');
    expect(r.headline).toContain('None of the selected models');
  });

  it('a measured 7 says they are being called right now', () => {
    const r = productionBlastRadius(plan({ models_in_use_denied: 7 }));
    expect(r.kind).toBe('stops_traffic');
    expect(r.tone).toBe('critical');
    expect(r.value).toBe('7');
    expect(r.headline).toContain('7 of the selected models are being called');
    expect(r.detail).toContain('stop live traffic');
  });

  it('THE MUTATION THAT MATTERS: a null is unknown, never 0 and never reassuring', () => {
    // `models_in_use_denied ?? 0` makes this fixture return `stops_nothing` — the same
    // answer as a clean estate. The denied list is deliberately NON-EMPTY here, so the two
    // states are genuinely different and the gate can tell them apart.
    const r = productionBlastRadius(plan({ models_in_use_denied: null }));
    expect(r.kind).toBe('unknown');
    expect(r.tone).toBe('unknown');
    expect(r.value).toBe(NOT_MEASURED);
    expect(r.value).not.toBe('0');
    expect(r.headline).toContain('unknown');
    expect(r.detail).toContain('NOT zero');
    // And the reassuring sentence must not appear anywhere in the unknown arm.
    expect(r.headline).not.toContain('None of the selected');
    expect(r.detail).not.toContain('would stop nothing');
  });
});

describe('who this would affect: unknown is not none', () => {
  it('a null principal list is unknown and carries the backend reason', () => {
    const p = principalPartition(plan({
      affected_principals: null,
      principals_measured: false,
      principals_unknown_reason: 'The fleet enumeration did not answer.',
      principals_in_plan: null,
      principals_excluded: null,
    }));
    expect(p.kind).toBe('unknown');
    expect(p.tone).toBe('unknown');
    expect(p.headline).toContain('unknown');
    expect(p.detail).toBe('The fleet enumeration did not answer.');
    expect(p.inPlan).toEqual([]);
    // `?? []` would land this on `none_found`, whose headline reads as a completed read.
    expect(p.kind).not.toBe('none_found');
    expect(p.headline).not.toContain('found no principal');
  });

  it('an EMPTY list that answered is a different finding from a null one', () => {
    const p = principalPartition(plan({ affected_principals: [], principals_in_plan: 0, principals_excluded: 0 }));
    expect(p.kind).toBe('none_found');
    expect(p.headline).toContain('Discovery ran and found no principal');
    expect(p.detail).toContain('not a clean estate');
  });

  it('a populated list partitions into in-plan and excluded, and reports both', () => {
    const p = principalPartition(plan());
    expect(p.kind).toBe('partitioned');
    expect(p.inPlan).toHaveLength(1);
    expect(p.excluded).toHaveLength(3);
    expect(p.headline).toBe('1 of 4 discovered roles would be written to');
  });

  it('every exclusion reason gets a plain-English label, and none shares another\'s', () => {
    const labels = ['never_deny', 'default_service_role', 'outside_write_grant'].map(exclusionLabel);
    expect(new Set(labels).size).toBe(3);
    expect(labels[0]).toContain('Protected');
    expect(labels[1]).toContain('default role');
    expect(labels[2]).toContain('Out of reach');
    // An unknown reason must not silently borrow one of the three above.
    const unknown = exclusionLabel(null);
    expect(unknown).toContain('unrecognised');
    expect(labels).not.toContain(unknown);
  });

  it('exclusion reasons are grouped with counts, commonest first', () => {
    const groups = exclusionGroups(plan({
      affected_principals: [
        principal({ in_plan: false, exclusion_reason: 'outside_write_grant', role: 'a' }),
        principal({ in_plan: false, exclusion_reason: 'outside_write_grant', role: 'b' }),
        principal({ in_plan: false, exclusion_reason: 'never_deny', role: 'c' }),
        principal({ in_plan: true, role: 'd' }),
      ],
    }));
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ reason: 'outside_write_grant', count: 2 });
    expect(groups[1]).toMatchObject({ reason: 'never_deny', count: 1 });
  });

  it('the unreachable count is null when discovery failed, and a real count otherwise', () => {
    expect(unreachableCount(plan({ affected_principals: null }))).toBeNull();
    // 3 of the 4 fixture roles are outside the grant.
    expect(unreachableCount(plan())).toBe(3);
    expect(unreachableCount(plan({ affected_principals: [principal({ within_write_grant: true })] }))).toBe(0);
  });

  it('completeness is a floor, and an unfamiliar value does not become a complete list', () => {
    const floor = completenessClaim(plan());
    expect(floor.kind).toBe('floor');
    expect(floor.headline).toContain('a floor');
    expect(floor.headline).toContain('passed to a service');

    const other = completenessClaim(plan({ principal_completeness: 'complete' }));
    expect(other.kind).toBe('unrecognised');
    expect(other.tone).toBe('unknown');
    expect(other.headline).toContain('read the list as a floor');
  });
});

describe('the model side keeps its denominator and its unmeasured arms', () => {
  it('the denied count carries the total it is out of', () => {
    const f = modelFacts(plan());
    expect(f[0].value).toBe('2 of 134');
  });

  it('a null total renders as not measured, never as a bare count', () => {
    const f = modelFacts(plan({ models_total: null }));
    expect(f[0].value).toBe(`2 of ${NOT_MEASURED}`);
    expect(f[0].value).not.toBe('2 of 0');
    expect(f[0].value).toContain('2 of');
  });

  it('a null retired-and-still-called count is not 0', () => {
    const f = modelFacts(plan({ models_denied_retired_in_use: null }));
    const row = f.find(x => x.label === 'Retired and still called')!;
    expect(row.value).toBe(NOT_MEASURED);
    expect(row.value).not.toBe('0');
    // ...and a real one is critical, because it is a retirement nobody enforced.
    const hit = modelFacts(plan({ models_denied_retired_in_use: 2 }));
    const hitRow = hit.find(x => x.label === 'Retired and still called')!;
    expect(hitRow.value).toBe('2');
    expect(hitRow.tone).toBe('critical');
  });

  it('a null rule count is not 0 either', () => {
    const f = modelFacts(plan({ models_denied_by_rule: null }));
    const row = f.find(x => x.label === 'Selected by the rule')!;
    expect(row.value).toBe(NOT_MEASURED);
    expect(row.value).not.toBe('0');
  });

  it('a zero denial count is only trustworthy when everything was judged', () => {
    const clean = undecidableFact(plan({ models_undecidable: [] }));
    expect(clean.kind).toBe('all_judged');
    expect(clean.tone).toBe('ok');
    expect(clean.headline).toContain('Every model was judged');

    const partial = undecidableFact(plan({
      models_undecidable: [{ model_id: 'x', reason: 'approval read did not answer' }],
    }));
    expect(partial.kind).toBe('some_unjudged');
    expect(partial.headline).toContain('1 model could not be judged');
    expect(partial.headline).toContain('floor');

    const several = undecidableFact(plan({
      models_undecidable: [
        { model_id: 'x', reason: 'approval read did not answer' },
        { model_id: 'y', reason: 'approval read did not answer' },
      ],
    }));
    expect(several.headline).toContain('2 models could not be judged');

    const blind = undecidableFact(plan({ models_measured: false }));
    expect(blind.kind).toBe('nothing_measured');
    expect(blind.tone).toBe('unknown');
    expect(blind.headline).toContain('unknown');
    // A failed model read must not report as a clean judgement.
    expect(blind.headline).not.toContain('Every model was judged');
  });

  it('an unanswered decision store makes the REASON on each row untrustworthy', () => {
    const ok = attributionClaim(plan({ retirements_measured: true }));
    expect(ok.trustworthy).toBe(true);
    expect(ok.headline).toContain('the reason that actually selected it');

    const bad = attributionClaim(plan({ retirements_measured: false }));
    expect(bad.trustworthy).toBe(false);
    expect(bad.tone).toBe('warn');
    expect(bad.headline).toContain('may be the wrong one');
  });
});

describe('the headline cannot be made reassuring by a broken payload', () => {
  it('the normal case renders the backend statement verbatim', () => {
    const a = attachmentClaim(plan());
    expect(a.kind).toBe('nothing_attached');
    expect(a.headline).toBe('Nothing is attached and nothing is enforced');
    expect(a.detail).toBe(plan().statement);
  });

  it('an enforced=true response is a conflict, not a reassurance', () => {
    const a = attachmentClaim(plan({ enforced: true }));
    expect(a.kind).toBe('contract_conflict');
    expect(a.tone).toBe('critical');
    expect(a.headline).toContain('contradicts itself');
    expect(a.detail).toContain('enforced=true');
    expect(a.headline).not.toContain('Nothing is attached');
  });

  it('an attached=true response is a conflict too', () => {
    const a = attachmentClaim(plan({ attached: true }));
    expect(a.kind).toBe('contract_conflict');
    expect(a.detail).toContain('attached=true');
  });
});

describe('apply readiness, and the contradiction it refuses to pass through', () => {
  it('an incomplete plan reports its reasons and issues no handle', () => {
    const r = applyReadiness(plan());
    expect(r.kind).toBe('incomplete');
    expect(r.keyIssued).toBe(false);
    // ONE reason now, and it is a genuine unanswered read. The fixture used to hold the
    // two COVERAGE sentences here; those moved to `coverage_gaps` 2026-11-11 because they
    // are measured limits on reach, not missing inputs, and gating on them made the
    // apply arm permanently unreachable.
    expect(r.reasons).toHaveLength(1);
    expect(r.reasons[0]).toContain('did not answer');
    expect(r.headline).toContain('not a reviewable blast radius');
  });

  it('a COMPLETE plan still renders its coverage gaps — complete is not total', () => {
    /**
     * THE RISK THIS CHANGE CREATED, pinned. Coverage gaps no longer refuse an apply, and
     * the `complete` arm used to return `reasons: []` — so without this the sentences
     * saying what the Deny CANNOT reach would simply vanish the moment the plan became
     * complete. That would trade a permanently-refusing control for a silently
     * over-claiming one, which is worse.
     */
    const r = applyReadiness(plan({
      plan_complete: true,
      plan_incomplete_reasons: [],
      idempotency_key: 'abc123',
    }));
    expect(r.kind).toBe('complete');
    expect(r.tone).toBe('ok');
    expect(r.keyIssued).toBe(true);
    // The two coverage sentences from the fixture must still be here.
    expect(r.reasons).toHaveLength(2);
    expect(r.reasons.join(' ')).toContain('NON-ROLE principal');
    expect(r.reasons.join(' ')).toContain('not IAM roles');
    // And the headline must admit the limits rather than reading as an all-clear.
    expect(r.headline).toContain('with limits on what it reaches');
  });

  it('a complete plan with NO coverage gaps keeps the plain headline', () => {
    // The other side of the boundary: the qualified headline must be CAUSED by the gaps,
    // not pasted on unconditionally. Without this the previous test passes over a
    // hardcoded string.
    const r = applyReadiness(plan({
      plan_complete: true,
      plan_incomplete_reasons: [],
      coverage_gaps: [],
      idempotency_key: 'abc123',
    }));
    expect(r.kind).toBe('complete');
    expect(r.reasons).toEqual([]);
    expect(r.headline).toBe('Every input answered, so this is reviewable as written');
    expect(r.headline).not.toContain('limits on what it reaches');
  });

  it('incomplete AND carrying a handle is reported as a contradiction', () => {
    const r = applyReadiness(plan({ plan_complete: false, idempotency_key: 'abc123' }));
    expect(r.kind).toBe('contradiction');
    expect(r.tone).toBe('critical');
    expect(r.headline).toContain('do not use the handle');
    // The ordinary incomplete headline would hide that the contract broke.
    expect(r.headline).not.toBe('Incomplete — not a reviewable blast radius yet');
  });
});

describe('the document is counted before it is shown', () => {
  it('a present document reports its ARN count and its byte length', () => {
    const d = documentSummary(plan());
    expect(d.present).toBe(true);
    expect(d.resourceCount).toBe(2);
    expect(d.bytes).toBeGreaterThan(100);
    expect(d.json).toContain('AvaModelGovernanceDenyUnapprovedModelInvocation');
    expect(d.headline).toContain('2 model ARNs');
    expect(d.headline).toContain('the exact bytes');
  });

  it('a 133-ARN document counts every one, so a reader knows the size before opening it', () => {
    const resources = Array.from({ length: 133 }, (_, i) => `arn:aws:bedrock:*::foundation-model/m-${i}`);
    const d = documentSummary(plan({
      policy_document: { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Resource: resources }] },
    }));
    expect(d.resourceCount).toBe(133);
    expect(d.headline).toContain('133 model ARNs');
  });

  it('a single-string Resource counts as one, not as its character length', () => {
    const d = documentSummary(plan({
      policy_document: { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Resource: 'arn:aws:bedrock:*::foundation-model/m' }] },
    }));
    expect(d.resourceCount).toBe(1);
  });

  it('no document means nothing was selected, and says so', () => {
    const d = documentSummary(plan({ policy_document: null, models_denied: [] }));
    expect(d.present).toBe(false);
    expect(d.json).toBeNull();
    expect(d.resourceCount).toBeNull();
    expect(d.headline).toContain('nothing was selected');
    expect(d.name).toBe('AvaModelGovernanceDeny');
  });
});

describe('nothing the backend published is dropped on the way to the screen', () => {
  it('all six method and scope strings are returned, each with its own label', () => {
    const d = disclosures(plan());
    expect(d).toHaveLength(6);
    expect(new Set(d.map(x => x.label)).size).toBe(6);
    const texts = d.map(x => x.text);
    expect(texts).toContain(plan().rule_describe);
    expect(texts).toContain(plan().selection_describe);
    expect(texts).toContain(plan().principal_discovery_method);
    expect(texts).toContain(plan().policy_document_note);
    expect(texts).toContain(plan().scope_note);
    expect(texts).toContain(plan().method);
  });

  it('all three rules are offered, narrowest first, each with a distinct trade-off', () => {
    expect(RULE_IDS).toEqual(['gate_verdict_fail', 'no_recorded_approval', 'no_approval_or_gate_fail']);
    expect(RULE_OPTIONS).toHaveLength(3);
    expect(new Set(RULE_OPTIONS.map(r => r.label)).size).toBe(3);
    expect(new Set(RULE_OPTIONS.map(r => r.hint)).size).toBe(3);
    // The default is the narrowest, matching the backend default.
    expect(RULE_OPTIONS[0].id).toBe('gate_verdict_fail');
    expect(RULE_OPTIONS[0].hint).toContain('narrowest');
  });
});

describe('the surface offers an apply arm that refuses, and says so once', () => {
  /**
   * RE-POINTED 2026-11-11, AND THE GATE IT REPLACES PINNED THE DEFECT.
   *
   * It read:
   *     expect(NO_APPLY_PATH.headline).toContain('no control here');
   *     expect(NO_APPLY_PATH.detail).toContain('not a disabled button');
   *     expect(NO_APPLY_PATH.detail).toContain('not a dry-run default');
   *
   * Every one of those passed while `ModelDenyPlanPanel` mounted `<ModelDenyApplyArm />`
   * forty lines below the card rendering them, and while `stageActDerive` declared
   * `iam:PutRolePolicy` for the same stage. A gate can hold a false claim steady; that is
   * what this one did for the life of the apply arm.
   *
   * The replacement pins THREE things, because any one alone is satisfiable by a lie:
   * that the control is named with the call it makes (existence), that it refuses
   * (not in effect), and that nothing claims enforcement is working (no over-correction).
   */
  it('APPLY_ARM_CLAIM names the control, its write, and that it refuses', () => {
    // EXISTENCE. The whole construct, not a fragment, and over the VALUE rather than the
    // source — so no docblock quoting the superseded wording can satisfy it.
    expect(APPLY_ARM_CLAIM.headline).toContain('Nothing is attached');
    expect(APPLY_ARM_CLAIM.headline).toMatch(/the control that would attach it is below/i);
    expect(APPLY_ARM_CLAIM.detail).toContain('iam:PutRolePolicy');
    expect(APPLY_ARM_CLAIM.detail).toContain('bedrock:InvokeModel');
    expect(APPLY_ARM_CLAIM.detail).toContain('ADMIN');
    expect(APPLY_ARM_CLAIM.detail).toMatch(/dry run is the default/i);
    // REFUSAL, and that the refusals live on the arm rather than being summarised into a
    // constant that cannot track live state.
    expect(APPLY_ARM_CLAIM.detail).toMatch(/REFUSES rather than warns/);
    expect(APPLY_ARM_CLAIM.detail).toMatch(/every blocking condition on itself/i);
    // NEITHER DIRECTION. Each negative sits beside a positive on the SAME value above, so
    // a deleted field fails rather than passing the way a lone `not.toBe` would.
    expect(APPLY_ARM_CLAIM.headline).not.toMatch(/no control|not built/i);
    expect(APPLY_ARM_CLAIM.detail).not.toMatch(/no code|no apply path|NotImplementedError/i);
    expect(APPLY_ARM_CLAIM.detail).not.toMatch(/is enforced|is blocking|now prevents/i);
  });

  it('the panel mounts the apply arm and still issues no write of its own', () => {
    const src = read('enforce', 'ModelDenyPlanPanel.tsx');
    // The ONE endpoint this surface reads.
    expect(src).toContain('governEnforcementApi');
    expect(src).toContain('.modelDenyPlan(');
    // THE ARM IS MOUNTED, and the gate says so now. Previously this file asserted the
    // panel had "no apply call and no write verb at all" while rendering the arm.
    expect(src).toContain('<ModelDenyApplyArm rule={selected} />');
    expect(src).toContain('APPLY_ARM_CLAIM');
    // The write still does NOT live here: the POST is the arm's, and this panel must not
    // grow a second path to it. Asserted over `codeOnly` so a docblock naming the method
    // cannot satisfy — or break — the check.
    expect(codeOnly(src)).not.toMatch(/\.modelDenyApply\(/);
    expect(src).not.toMatch(/\.post\(/);
  });

  it('the panel does not fetch on mount, because every build re-runs a billable query', () => {
    const src = read('enforce', 'ModelDenyPlanPanel.tsx');
    // A `useEffect` here would be the regression: it would bill a Logs Insights query
    // every time a reader opened the Enforce section.
    expect(src).not.toContain('useEffect');
    expect(src).toContain('useCallback');
    expect(src).toContain('onClick={() => build(selected)}');
  });

  it('the headline reads the rule the BACKEND applied, never the local selection', () => {
    const src = read('enforce', 'ModelDenyPlanPanel.tsx');
    // The select and the document must not be able to disagree silently: everything shown
    // is labelled with `plan.rule`, and a changed selection marks the plan stale instead.
    expect(src).toContain('plan.rule !== selected');
    expect(src).toContain('ruleLabel(plan.rule)');
    expect(src).toContain('Built for:');
  });
});

describe('the Enforce section says a plan is not a control', () => {
  it('the panel is mounted, lazily, in the Enforce section', () => {
    const src = read('ModelManagement.tsx');
    expect(src).toContain("lazy(() => import('./enforce/ModelDenyPlanPanel'))");
    expect(src).toContain('<ModelDenyPlanPanel />');
  });

  it('the stage claim is rendered from ENFORCE_GAP, not restated locally', () => {
    const src = read('ModelManagement.tsx');
    expect(src).toContain('{ENFORCE_GAP.plan}');
  });

  it('ENFORCE_GAP.plan names what the plan covers, and asserts no live state', () => {
    // RE-POINTED 2026-11-11. The superseded assertions were
    // `toContain('A plan exists')` / `toContain('no control exists')` /
    // `toContain('no code path that can attach')` / `verdict toContain('Not built')` —
    // four assertions holding one false claim in place on a rendered string.
    //
    // The arm EXISTS and nothing is attached: both halves, or the sentence is a lie in
    // one direction or the other.
    // RE-POINTED 2026-11-12. These asserted that `plan` restated "an apply arm exists" and
    // "nothing is attached" — both of which `verdict` and `why` already own. Pinning them
    // HERE is what made the card say the same thing three times, which an operator flagged.
    // The property each field must satisfy is unchanged; it is now asserted on the field
    // that owns the fact, so the gate stops enforcing the duplication.
    //
    // `plan`'s own job: name what the plan NAMES, and its reach as a lower bound.
    expect(ENFORCE_GAP.plan).toContain('policy document');
    expect(ENFORCE_GAP.plan).toMatch(/roles it would reach/i);
    expect(ENFORCE_GAP.plan).toMatch(/floor/i);
    expect(ENFORCE_GAP.plan).toMatch(/lower bound/i);
    // It must still not read as an absence of a control.
    expect(ENFORCE_GAP.plan).not.toMatch(/no control|no code path|cannot be applied/i);
    // And the facts it used to duplicate must still be published SOMEWHERE readable.
    //
    // RE-POINTED 2026-11-14 off `verdict).toContain('nothing is attached')`. That clause
    // went false on 2026-11-13 when a canary attach landed, and the constant can no longer
    // assert an attachment state at all: it renders at mount, before the click-gated plan
    // is fetched, so it cannot know. The MEASURED claim lives on the plan response
    // (`attached`, `attached_roles`, and `ATTACHED_STATEMENT`), which is the only place
    // entitled to make it. What the constant must still carry is the mechanism.
    expect(ENFORCE_GAP.verdict).toMatch(/proven/i);
    expect(ENFORCE_GAP.why).toMatch(/explicit Deny/);
    /**
     * RE-POINTED AGAIN later the same day, and the churn is the lesson: this asserted
     * `toContain('REFUSES')`, which was correct for about an hour. The refusal was then
     * removed by narrowing two guards that could never be satisfied — `plan_complete`
     * counted measured coverage as a missing input, and one self-sealing role vetoed nine
     * clear ones — and the act was driven against the account.
     *
     * So the sentence must now say READY, and must still say nothing is attached. Both
     * halves, or it lies in one direction or the other: "refusing" understates the
     * control, "enforcing" overstates it.
     */
    /*
     * RE-POINTED FROM `plan` TO `verdict`, 2026-11-12. The property is unchanged and still
     * exactly right: the sentence must say READY and must still say nothing is attached,
     * because "refusing" understates the control and "enforcing" overstates it.
     *
     * What changed is WHICH field owns it. Pinning it on `plan` as well as `verdict` is
     * what made the rendered card state the same fact three times, which an operator
     * reported. `verdict` now carries it — and carries it STRONGER than "READY": the act
     * has been driven and prevention measured, so "Proven end to end, then reverted" is
     * what a reader gets. A gate asserting READY would now be asserting the weaker claim.
     */
    // RE-POINTED 2026-11-14, FOURTH SITE. `verdict` no longer asserts an attachment state
    // in either direction -- it renders at mount, before the click-gated plan is fetched,
    // so it cannot know one. See test_model_loop_derive.test.ts for the full history of
    // this assertion expiring three times.
    expect(ENFORCE_GAP.verdict).toMatch(/proven/i);
    expect(ENFORCE_GAP.verdict).not.toContain('nothing is attached');
    expect(ENFORCE_GAP.verdict).not.toContain('REFUSES');
    expect(ENFORCE_GAP.verdict).not.toMatch(/refusing/i);
    // `method` IS the evidence field, so it may carry measurements -- but it must not carry
    // a STALE one. It asserted "the plan returns attached false and enforced false", which
    // went false with the same canary attach. It now states the capability and defers the
    // current attachment state to the measured response.
    expect(ENFORCE_GAP.method).toMatch(/iam:PutRolePolicy/);
    expect(ENFORCE_GAP.method).toMatch(/does\s+issue an idempotency key/i);
    expect(ENFORCE_GAP.method).not.toMatch(/attached false and enforced false/i);
    // The floor is still true and must still be stated: it is the reach, not a blocker.
    // Re-pointed off the exact phrase "the plan is a floor" 2026-11-12 — the field now says
    // "Its reach is a floor", which is the same claim about the same subject. Asserting the
    // floor PROPERTY (the word plus the lower-bound reading) rather than one wording.
    expect(ENFORCE_GAP.plan).toMatch(/floor/i);
    expect(ENFORCE_GAP.plan).toMatch(/lower bound/i);
    expect(ENFORCE_GAP.plan).not.toMatch(/\ball\b|\bevery\b|complete|total reach/i);
    expect(ENFORCE_GAP.plan).toMatch(/lower bound, not a total/i);
    // And it must not drift back to the absence claim, nor forward into a success claim.
    expect(ENFORCE_GAP.plan).not.toMatch(/no control exists|no code path|none can be applied/i);
    expect(ENFORCE_GAP.plan).not.toMatch(/is enforced|is blocking|now prevents/i);
    // The verdict must NOT have been softened now that a real write arm is on the page.
    // RE-POINTED 2026-11-12 off the literal 'Built and ready', which was replaced because
    // it read identically for a control that had never been executed. The property this
    // gate wants is "neither an absence claim nor a success claim", so it is asserted as
    // that rather than as one specific wording.
    expect(ENFORCE_GAP.verdict).toMatch(/proven/i);
    expect(ENFORCE_GAP.verdict).not.toMatch(/refusing/i);
    // RE-POINTED 2026-11-14 off `toContain('does not close')`. "The loop does not close" is
    // a claim about the ATTACHMENT state wearing the language of a structural fact: the
    // loop does not close *because nothing is attached*, so once something is attached the
    // sentence is false. A constant rendered at mount cannot know which of those holds, so
    // it must assert neither -- and this gate must not require it to.
    expect(ENFORCE_GAP.verdict).not.toMatch(/does not close/i);
    expect(ENFORCE_GAP.verdict).not.toMatch(/Not built/i);
    // Still neither an absence claim nor a success claim, which is what this gate is for.
    expect(ENFORCE_GAP.verdict).not.toMatch(/enforced|fully protected|closed/i);
  });

  it('the superseded "statement rather than a dashboard" claim is gone from what renders', () => {
    // It was true while the section held four sentences and nothing else. It stopped being
    // true in the change that mounted the panel, and a stale explanation left in place is
    // how this repo has previously propagated a false claim into six rendered strings.
    //
    // Asserted over `codeOnly`, not the raw file: the comment ABOVE that tooltip quotes the
    // old wording verbatim to record what changed, and a raw-source check would therefore
    // fail for documenting the fix. Same substring trap the prose-density gate paid for.
    const src = codeOnly(read('ModelManagement.tsx'));
    expect(src).not.toContain('holds a statement rather than a dashboard');
    // RE-POINTED 2026-11-12. This asserted `toContain('no mechanism behind it at all')` as
    // "the half that is still TRUE". BOTH halves are false now: `d538cb32` applied
    // `iam:PutRolePolicy` to nine roles on 2026-11-11 and reverted it, so there IS a
    // mechanism and it has been exercised. The gate was requiring the rendered `title=` to
    // keep a false claim, and `modelLoopDerive.ts` carried a comment calling that half
    // "still exactly true" -- a comment licensing a string, with a test enforcing both.
    //
    // What replaces it is the NARROWER true claim, which is what the original was reaching
    // for: enforcement is the one stage whose control is not currently ATTACHED.
    expect(src).toContain('whose control is not currently attached');
    expect(src).toContain('built and proven');
    // THE RATCHET: the two superseded spellings may not come back.
    expect(src).not.toContain('no mechanism behind it at all');
    expect(src).not.toMatch(/is refusing to attach/i);
    expect(src).toContain('The plan below is a read, not a control');
  });
});

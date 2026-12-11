/**
 * FLEET CONTROLS: a button that did nothing rendered as a success.
 *
 * `EmergencyControls.executeAction` was:
 *
 *     await new Promise(resolve => setTimeout(resolve, 1500));
 *     setResult({ id: action.id, label: action.label, output: '…', ts: … });
 *
 * No request, no response, no branch that could report failure — eleven controls, zero
 * endpoints. An operator clicked "Kill All Agents" and got a banner.
 *
 * `fleetActionDerive.ts` is the replacement's honesty layer, and these tests pin the four
 * properties that make it worth trusting:
 *
 *   1. There is NO arm that lands on a reassuring verdict. The final `default` is
 *      `'failed'`, and a live run that applied nothing is `'failed'` even though the HTTP
 *      call succeeded.
 *   2. A dry run can never be promoted to an enforcement, including when the response
 *      contradicts itself.
 *   3. `'partial'` and `'no_change'` stay distinct from `'applied'` — "applied" is the
 *      reading that stops an operator looking.
 *   4. An unachievable action always has a stated reason, never an empty string that would
 *      render as a bare disabled control.
 *
 * MEASURED against the live reference account on 2026-10-23, which is where the numbers in
 * these fixtures come from:
 *   31 AgentCore runtimes on 15 execution roles + 7 classic Bedrock agents on 3
 *     = 38 agents on 18 roles
 *   AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0 carries 13 of them, including
 *     universal_router and ava_strands_eval (AVA's own machinery)
 *   AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn carries harness_harness_678zx
 */

import { describe, expect, it } from 'vitest';

import {
  achievabilityKey,
  acknowledgementMissing,
  acknowledgementRequirement,
  acknowledgementToSend,
  actionVerdict,
  blastRadiusSummary,
  changedNothing,
  coOccupantCount,
  confirmationSatisfied,
  confirmationTarget,
  liveRunBlocked,
  MIN_REASON_LENGTH,
  previewKey,
  reasonProblem,
  sharedTargets,
  unavailableExplanation,
} from '../components/govern/fleetActionDerive';
import type {
  ActionOutcome,
  ActionTarget,
  BlastRadius,
  FleetActionCatalogRow,
  FleetActionResponse,
  RoleCoOccupant,
  TargetOutcome,
} from '../components/govern/governFleetActionsApi';

function target(outcome: TargetOutcome, over: Partial<ActionTarget> = {}): ActionTarget {
  return {
    kind: 'execution-role',
    identifier: 'AmazonBedrockAgentCoreSDKRuntime-us-east-1-f7639879b0',
    aws_api: 'iam:PutRolePolicy',
    outcome,
    detail: 'detail',
    co_occupants: [],
    ...over,
  };
}

function resp(over: Partial<FleetActionResponse> = {}): FleetActionResponse {
  return {
    action: 'kill',
    label: 'Kill All Agents',
    achievable: 'achievable',
    dry_run: true,
    outcome: 'planned',
    aws_operations: ['iam:PutRolePolicy'],
    targets: [],
    undo: { available: true, detail: 'DeleteRolePolicy' },
    reason: 'incident 4471',
    at: '2026-10-23T12:00:00',
    ...over,
  };
}

describe('actionVerdict — no arm lands on a reassuring verdict', () => {
  it('a dry run is a plan, never an enforcement', () => {
    expect(actionVerdict(resp({ dry_run: true, outcome: 'planned', targets: [target('planned')] })))
      .toBe('plan');
  });

  it('a dry run claiming `applied` is a CONTRADICTION, not an application', () => {
    // The backend contract forbids this. Picking either of its two claims would be
    // guessing, so the honest reading is "treat the state as unknown".
    expect(actionVerdict(resp({ dry_run: true, outcome: 'applied' }))).toBe('contradiction');
  });

  it('a dry run with an applied TARGET is a contradiction even if the outcome looks sane', () => {
    expect(actionVerdict(resp({ dry_run: true, outcome: 'planned', targets: [target('applied')] })))
      .toBe('contradiction');
  });

  it('outcome `applied` with no applied target is a contradiction', () => {
    expect(actionVerdict(resp({
      dry_run: false, outcome: 'applied', targets: [target('failed')],
    }))).toBe('contradiction');
  });

  it('a live run reporting `planned` is incoherent and reported as such', () => {
    expect(actionVerdict(resp({ dry_run: false, outcome: 'planned' }))).toBe('contradiction');
  });

  it('a LIVE run that applied nothing is FAILED, not a success', () => {
    // THE CORE DEFECT. The request completed; the action did not happen.
    expect(actionVerdict(resp({ dry_run: false, outcome: 'failed', targets: [target('failed')] })))
      .toBe('failed');
  });

  it('an unrecognised outcome is FAILED, never treated as evidence anything worked', () => {
    const forged = resp({ dry_run: false, outcome: 'something-new' as unknown as ActionOutcome });
    expect(actionVerdict(forged)).toBe('failed');
  });

  it('partial is its own verdict and is not applied', () => {
    const v = actionVerdict(resp({
      dry_run: false, outcome: 'partial', targets: [target('applied'), target('failed')],
    }));
    expect(v).toBe('partial');
    expect(v).not.toBe('applied');
  });

  it('no_change is its own verdict and is not applied', () => {
    const v = actionVerdict(resp({
      dry_run: false, outcome: 'no_change', targets: [target('skipped')],
    }));
    expect(v).toBe('no-change');
    expect(v).not.toBe('applied');
  });

  it('a genuine application is applied', () => {
    expect(actionVerdict(resp({
      dry_run: false, outcome: 'applied', targets: [target('applied')],
    }))).toBe('applied');
  });

  it('refused and unavailable stay apart — one is fixable, the other never will be', () => {
    expect(actionVerdict(resp({ dry_run: false, outcome: 'refused' }))).toBe('refused');
    expect(actionVerdict(resp({ dry_run: false, outcome: 'unavailable' }))).toBe('unavailable');
    // And both survive the dry path, because a plan that is refused tells the operator the
    // live run would be refused identically.
    expect(actionVerdict(resp({ dry_run: true, outcome: 'refused' }))).toBe('refused');
    expect(actionVerdict(resp({ dry_run: true, outcome: 'unavailable' }))).toBe('unavailable');
  });

  it('every verdict that means "nothing changed in AWS" is classified as such', () => {
    expect(changedNothing('plan')).toBe(true);
    expect(changedNothing('refused')).toBe(true);
    expect(changedNothing('unavailable')).toBe(true);
    expect(changedNothing('failed')).toBe(true);
    expect(changedNothing('no-change')).toBe(true);
    expect(changedNothing('applied')).toBe(false);
    expect(changedNothing('partial')).toBe(false);
    // A contradiction is NOT "nothing changed" — the point is that it is unknown.
    expect(changedNothing('contradiction')).toBe(false);
  });
});

describe('reasonProblem — the audit record cannot be blank', () => {
  it('rejects empty, whitespace and anything under the backend minimum', () => {
    expect(reasonProblem('')).toBeTruthy();
    expect(reasonProblem('        ')).toBeTruthy();
    expect(reasonProblem('short')).toBeTruthy();
    expect(reasonProblem('1234567')).toBeTruthy();
  });

  it('accepts exactly the minimum, matching the backend boundary', () => {
    expect(MIN_REASON_LENGTH).toBe(8);
    expect(reasonProblem('12345678')).toBeNull();
  });

  it('a reason of eight SPACES is rejected — trimmed length is what counts', () => {
    expect(reasonProblem('        ')).toBeTruthy();
  });

  it('rejects anything over the maximum', () => {
    expect(reasonProblem('x'.repeat(501))).toBeTruthy();
  });
});

describe('the live run is gated, and every gate is stated', () => {
  const ok = {
    achievable: 'achievable' as const,
    reasonIssue: null,
    previewCoversInputs: true,
    confirmationOk: true,
    busy: false,
    planRefused: false,
    acknowledgementMissing: false,
  };

  it('passes only when every condition holds', () => {
    expect(liveRunBlocked(ok)).toBeNull();
  });

  it('blocks a non-achievable action outright', () => {
    expect(liveRunBlocked({ ...ok, achievable: 'not_achievable' })).toContain('no AWS mechanism');
    expect(liveRunBlocked({ ...ok, achievable: 'authoring_only' })).toContain('no AWS mechanism');
  });

  it('blocks an unpreviewed run, and says why in those words', () => {
    const msg = liveRunBlocked({ ...ok, previewCoversInputs: false });
    expect(msg).toContain('never one click');
    expect(msg).toContain('never against inputs nobody previewed');
  });

  it('blocks when the dry run was refused — the live run would be refused identically', () => {
    expect(liveRunBlocked({ ...ok, planRefused: true })).toContain('REFUSED');
  });

  it('blocks without the typed confirmation', () => {
    expect(liveRunBlocked({ ...ok, confirmationOk: false })).toContain('Type the confirmation');
  });

  it('blocks when an acknowledgement is required and has not been given', () => {
    const msg = liveRunBlocked({ ...ok, acknowledgementMissing: true });
    expect(msg).toContain('acknowledge the agents this reaches');
    // And it is NOT silently satisfied by the typed confirmation: both must hold, which is
    // the whole point of having two.
    expect(liveRunBlocked({ ...ok, acknowledgementMissing: true, confirmationOk: true }))
      .not.toBeNull();
  });

  it('never returns an empty string — a disabled control always carries its reason', () => {
    // `reasonIssue` is passed through verbatim, so the fixture uses what the real producer
    // returns rather than a short placeholder. Coupling the two here means a future
    // `reasonProblem` that started returning "" would fail THIS test too.
    const blockedCases = [
      { ...ok, achievable: 'not_achievable' as const },
      { ...ok, busy: true },
      { ...ok, reasonIssue: reasonProblem('short') },
      { ...ok, previewCoversInputs: false },
      { ...ok, planRefused: true },
      { ...ok, confirmationOk: false },
      { ...ok, acknowledgementMissing: true },
    ];
    for (const c of blockedCases) {
      const msg = liveRunBlocked(c);
      expect(msg).not.toBeNull();
      expect((msg ?? '').length).toBeGreaterThan(10);
    }
  });
});

describe('confirmationSatisfied — the typed value must match the target', () => {
  it('matches exactly, tolerating surrounding whitespace only', () => {
    expect(confirmationSatisfied('agentcore-abc', 'agentcore-abc')).toBe(true);
    expect(confirmationSatisfied('  agentcore-abc  ', 'agentcore-abc')).toBe(true);
    expect(confirmationSatisfied('agentcore-ab', 'agentcore-abc')).toBe(false);
    expect(confirmationSatisfied('AGENTCORE-ABC', 'agentcore-abc')).toBe(false);
  });

  it('an empty expectation can never be satisfied', () => {
    // Otherwise an action whose confirmation value has not resolved yet (the fleet kill,
    // before its plan reports an agent count) would be one click away.
    expect(confirmationSatisfied('', '')).toBe(false);
    expect(confirmationSatisfied('anything', '')).toBe(false);
  });

  it('the fleet kill confirms on the agent COUNT, so typing it proves the plan was read', () => {
    expect(confirmationSatisfied('13', '13')).toBe(true);
    expect(confirmationSatisfied('1', '13')).toBe(false);
  });
});

describe('previewKey — a preview covers exactly the inputs it ran against', () => {
  it('changes when any input changes', () => {
    const a = previewKey(['kill', 'incident 1', '', 'LOG_ONLY', '', '', false]);
    expect(previewKey(['kill', 'incident 1', '', 'LOG_ONLY', '', '', false])).toBe(a);
    expect(previewKey(['kill', 'incident 2', '', 'LOG_ONLY', '', '', false])).not.toBe(a);
    expect(previewKey(['kill', 'incident 1', '', 'ACTIVE', '', '', false])).not.toBe(a);
    expect(previewKey(['kill', 'incident 1', '', 'LOG_ONLY', '', '', true])).not.toBe(a);
  });

  it('cannot be collided by moving text across fields', () => {
    // A naive join on a printable separator lets ['a','b'] and ['a b',''] collide, which
    // would let a preview of one target authorise a run against another.
    expect(previewKey(['a', 'b'])).not.toBe(previewKey(['a b', '']));
    expect(previewKey(['a', 'b'])).not.toBe(previewKey(['a-b', '']));
  });

  it('treats null and undefined as the empty field they are', () => {
    expect(previewKey([null, undefined])).toBe(previewKey(['', '']));
  });
});

describe('blastRadiusSummary — the 1-vs-13 gap, and unmeasured is not zero', () => {
  const base = {
    agent_names: [] as string[],
    ava_machinery: [] as string[],
    default_service_roles: [] as string[],
    complete: true,
    // The key is ALWAYS on the wire — the backend's `BlastRadius.agents_requested` is
    // `Optional[int] = None`, which Pydantic serialises as an explicit `null`. It was
    // omitted here while the frontend type still declared it optional; `BlastRadius` is now
    // transcribed from the model, so the fixture states the null the same way the API does.
    // `blastRadiusSummary` tests `typeof requested === 'number'`, so null and undefined are
    // indistinguishable to it and no assertion below changes. Cases that exercise the
    // understatement path override this explicitly.
    agents_requested: null as number | null,
  };

  it('surfaces the understatement when more agents are reached than were named', () => {
    // The real shape: name one agent on the 13-agent role, deny thirteen.
    const s = blastRadiusSummary({ ...base, roles: 1, agents: 13, agents_requested: 1 });
    expect(s.understated).toBe(true);
    expect(s.headline).toContain('13 agent(s) across 1 execution role(s)');
    expect(s.headline).toContain('you named 1');
  });

  it('does not cry understatement on a fleet-wide action', () => {
    const s = blastRadiusSummary({ ...base, roles: 18, agents: 38, agents_requested: 38 });
    expect(s.understated).toBe(false);
    expect(s.headline).toBe('38 agent(s) across 18 execution role(s)');
  });

  it('an unmeasured radius has NO headline — it is not rendered as zero', () => {
    const s = blastRadiusSummary({ ...base, roles: null, agents: null, complete: false });
    expect(s.headline).toBeNull();
    expect(s.isFloor).toBe(true);
  });

  it('a missing radius is not an empty one', () => {
    expect(blastRadiusSummary(null).headline).toBeNull();
    expect(blastRadiusSummary(undefined).warnings).toEqual([]);
  });

  it('an incomplete walk is flagged as a FLOOR with the reason', () => {
    const s = blastRadiusSummary({ ...base, roles: 3, agents: 5, complete: false });
    expect(s.isFloor).toBe(true);
    expect(s.warnings.join(' ')).toContain('FLOOR');
    expect(s.warnings.join(' ')).toContain('refused over an incomplete walk');
  });

  it("names AVA's own machinery, and says it is disclosed rather than exempted", () => {
    const s = blastRadiusSummary({
      ...base, roles: 18, agents: 38,
      ava_machinery: ['universal_router', 'ava_strands_eval', 'harness_harness_678zx'],
    });
    const text = s.warnings.join(' ');
    expect(text).toContain('universal_router');
    expect(text).toContain('demo-up.sh --traces');
    expect(text).toContain('not exempted');
  });

  it('flags a default service role as a trap for a deployment that does not exist yet', () => {
    const s = blastRadiusSummary({
      ...base, roles: 18, agents: 38,
      default_service_roles: ['AmazonBedrockAgentCoreHarnessDefaultServiceRole-pq9yn'],
    });
    const text = s.warnings.join(' ');
    expect(text).toContain('DEFAULT service role');
    expect(text).toContain('do not exist yet');
  });

  it('a clean, complete, exclusive radius raises no warnings', () => {
    const s = blastRadiusSummary({ ...base, roles: 1, agents: 1, agents_requested: 1 });
    expect(s.warnings).toEqual([]);
    expect(s.isFloor).toBe(false);
    expect(s.understated).toBe(false);
  });
});

describe('sharedTargets — the targets that carry collateral', () => {
  it('picks out only the roles with other occupants', () => {
    const t = [
      target('planned', { identifier: 'lonely', co_occupants: [] }),
      target('planned', {
        identifier: 'shared',
        co_occupants: [
          { agent_id: 'agentcore-a', name: 'universal_router', platform: 'agentcore-runtime', is_ava_machinery: true },
        ],
      }),
    ];
    expect(sharedTargets(t).map(x => x.identifier)).toEqual(['shared']);
  });
});

describe('an unachievable action always says why', () => {
  function row(over: Partial<FleetActionCatalogRow> = {}): FleetActionCatalogRow {
    return {
      action: 'throttle',
      label: 'Throttle Fleet (10%)',
      achievable: 'not_achievable',
      requires_admin: true,
      ...over,
    };
  }

  it('returns the backend explanation verbatim', () => {
    const missing = 'There is no per-agent or per-fleet throttle API.';
    expect(unavailableExplanation(row({ missing }))).toBe(missing);
  });

  it('never returns an empty string, even when the backend sent nothing', () => {
    // A disabled control with no stated reason is indistinguishable from a bug, which is
    // the whole failure mode being fixed.
    const text = unavailableExplanation(row({ missing: null }));
    expect(text.length).toBeGreaterThan(40);
    expect(text).toContain('returned no explanation');
    expect(unavailableExplanation(row({ missing: '   ' })).length).toBeGreaterThan(40);
  });

  it('returns nothing for an achievable action — it has a button instead', () => {
    expect(unavailableExplanation(row({ achievable: 'achievable' }))).toBe('');
  });

  it('maps the three achievability states to three distinct keys', () => {
    expect(achievabilityKey('achievable')).toBe('live');
    expect(achievabilityKey('authoring_only')).toBe('authoring');
    expect(achievabilityKey('not_achievable')).toBe('unavailable');
    // An unknown value must not fall through to 'live'.
    expect(achievabilityKey('something-else' as never)).toBe('unavailable');
  });
});

// ──────────────────────────────────────────────────────────────────────────────────────
// THE ACKNOWLEDGEMENT WAS A HARDCODED CONSTANT
//
// `EmergencyControls.call()` contained `const ack = true;` and sent it as
// `acknowledge_blast_radius` / `acknowledge_co_occupants` on every live run, so the
// backend's refusal (govern_fleet_actions_service.py, the
// `if co and not request.acknowledge_co_occupants` branch, and `_fleet_refusal`'s
// `if not request.acknowledge_blast_radius`) could not fire from this UI. The field is
// documented in the request model as "the operator's statement that they read that list",
// and a forged acknowledgement is byte-identical to a real one on the wire — so nothing
// server-side could ever have caught it.
//
// `restrict-role` was the unprotected one. Its typed confirmation was `agentId.trim()`:
// the id the operator had just selected from a dropdown, which carries no information
// about who else occupies the role. `kill` was partially protected, because its typed
// confirmation is `blast_radius.agents`, a number only readable from the plan.
//
// Fixture numbers are the reference account's shape, as above: three agents on the shared
// role, so naming one leaves two co-occupants.
// ──────────────────────────────────────────────────────────────────────────────────────

function occupant(name: string, isAva = false): RoleCoOccupant {
  return {
    agent_id: `agentcore-${name}`,
    name,
    platform: 'agentcore-runtime',
    is_ava_machinery: isAva,
  };
}

function radius(over: Partial<BlastRadius> = {}): BlastRadius {
  return {
    roles: 1,
    agents: 3,
    agents_requested: 1,
    agent_names: ['ava_strands_eval', 'dora_specialist', 'universal_router'],
    ava_machinery: [],
    default_service_roles: [],
    complete: true,
    ...over,
  };
}

/** A restrict-role plan on the shared role: one agent named, two co-occupants. */
function sharedRolePlan(): FleetActionResponse {
  return resp({
    action: 'restrict-role',
    targets: [target('planned', {
      co_occupants: [occupant('universal_router', true), occupant('ava_strands_eval', true)],
    })],
    blast_radius: radius(),
  });
}

describe('coOccupantCount — null is not zero', () => {
  it('counts the OTHER agents on the plan targets', () => {
    expect(coOccupantCount(sharedRolePlan())).toBe(2);
  });

  it('is null with no plan at all', () => {
    expect(coOccupantCount(null)).toBeNull();
    expect(coOccupantCount(undefined)).toBeNull();
  });

  it('is null — NOT 0 — when the plan produced no target', () => {
    // A refusal carries `targets: []`. Reading that as "zero co-occupants" would turn a
    // failed measurement into a safe-looking fact, and it is the shape a refused plan has.
    expect(coOccupantCount(resp({ outcome: 'refused', targets: [] }))).toBeNull();
    expect(coOccupantCount(resp({ outcome: 'refused', targets: [] }))).not.toBe(0);
  });

  it('is a measured 0 when a target reports no co-occupants', () => {
    expect(coOccupantCount(resp({ targets: [target('planned', { co_occupants: [] })] }))).toBe(0);
  });

  it('sums across targets', () => {
    const two = resp({ targets: [
      target('planned', { co_occupants: [occupant('a')] }),
      target('planned', { co_occupants: [occupant('b'), occupant('c')] }),
    ] });
    expect(coOccupantCount(two)).toBe(3);
  });
});

describe('confirmationTarget — what the operator must type, per action', () => {
  it('restrict-role asks for the CO-OCCUPANT COUNT, not the agent id', () => {
    // THE DEFECT. This returned `agentId.trim()`: the id just chosen from a dropdown,
    // which carries no information about who else occupies the resolved execution role.
    const plan = sharedRolePlan();
    expect(confirmationTarget('restrict-role', { preview: plan })).toBe('2');
    // Nothing in the answer resembles an agent id, under any plan.
    expect(confirmationTarget('restrict-role', { preview: plan })).not.toContain('agentcore');
  });

  it('restrict-role cannot be confirmed without a plan — not even by an empty string', () => {
    expect(confirmationTarget('restrict-role', { preview: null })).toBe('');
    expect(confirmationSatisfied('', confirmationTarget('restrict-role', { preview: null })))
      .toBe(false);
    // And a refused plan (targets: []) is equally unconfirmable, rather than reading as 0.
    const refused = resp({ outcome: 'refused', targets: [] });
    expect(confirmationTarget('restrict-role', { preview: refused })).toBe('');
  });

  it('restrict-role accepts a measured 0 for a role the agent occupies alone', () => {
    const alone = resp({ targets: [target('planned', { co_occupants: [] })] });
    const value = confirmationTarget('restrict-role', { preview: alone });
    expect(value).toBe('0');
    expect(confirmationSatisfied('0', value)).toBe(true);
  });

  it('kill asks for the blast-radius agent count, as it always has', () => {
    expect(confirmationTarget('kill', { preview: resp({ blast_radius: radius() }) })).toBe('3');
    expect(confirmationTarget('kill', { preview: resp({ blast_radius: radius({ agents: null }) }) }))
      .toBe('');
    expect(confirmationTarget('kill', { preview: null })).toBe('');
  });

  it('the two non-destructive actions confirm against their own input', () => {
    expect(confirmationTarget('logonly', { preview: null, mode: 'LOG_ONLY' })).toBe('LOG_ONLY');
    expect(confirmationTarget('pattern-match', { preview: null, guardrailId: ' ef8shal31gle ' }))
      .toBe('ef8shal31gle');
  });

  it('an unknown action has no confirmation value, so its live run can never unlock', () => {
    expect(confirmationTarget('something-new', { preview: sharedRolePlan() })).toBe('');
  });
});

describe('acknowledgementRequirement — mirrors the backend predicate, and names the list', () => {
  it('restrict-role on a SHARED role requires one, and the statement carries the names', () => {
    const req = acknowledgementRequirement('restrict-role', sharedRolePlan());
    expect(req.required).toBe(true);
    expect(req.statement).toContain('2 agent(s) you did not name');
    expect(req.statement).toContain('universal_router');
    expect(req.statement).toContain('ava_strands_eval');
    // AVA's own machinery is flagged in the acknowledgement, never quietly exempted.
    expect(req.statement).toContain('AVA');
  });

  it('restrict-role on an UNSHARED role requires none — the backend demands none either', () => {
    // An always-on confirmation is one people learn to click through, which is the reason
    // the backend gates its own check on the real blast radius.
    const req = acknowledgementRequirement(
      'restrict-role', resp({ targets: [target('planned', { co_occupants: [] })] }),
    );
    expect(req.required).toBe(false);
  });

  it('restrict-role with NO plan requires none, because the live run is blocked anyway', () => {
    expect(acknowledgementRequirement('restrict-role', null).required).toBe(false);
  });

  it('kill requires one on every live run, whatever the radius', () => {
    // `_fleet_refusal` refuses a live fleet kill with the flag absent unconditionally, so a
    // requirement gated on the radius here would produce a UI offering a run the backend
    // will always refuse.
    expect(acknowledgementRequirement('kill', resp({ blast_radius: radius() })).required).toBe(true);
    expect(acknowledgementRequirement('kill', null).required).toBe(true);
    expect(acknowledgementRequirement('kill', resp({ blast_radius: null })).required).toBe(true);
  });

  it('kill states the measured radius, and says UNKNOWN rather than a number it does not have', () => {
    expect(acknowledgementRequirement('kill', resp({ blast_radius: radius() })).statement)
      .toContain('3 agent(s) across 1 execution role(s)');
    const unmeasured = acknowledgementRequirement(
      'kill', resp({ blast_radius: radius({ roles: null, agents: null }) }),
    );
    expect(unmeasured.statement).toContain('UNKNOWN');
    expect(unmeasured.statement).not.toMatch(/\b0 agent/);
  });

  it('asks for nothing on the two actions whose request has no acknowledgement field', () => {
    expect(acknowledgementRequirement('logonly', resp()).required).toBe(false);
    expect(acknowledgementRequirement('pattern-match', resp()).required).toBe(false);
    expect(acknowledgementRequirement('logonly', resp()).statement).toBeNull();
  });

  it('never leaves a required acknowledgement without a statement to acknowledge', () => {
    const cases: Array<[string, FleetActionResponse | null]> = [
      ['kill', resp({ blast_radius: radius() })],
      ['kill', null],
      ['kill', resp({ blast_radius: radius({ roles: null, agents: null }) })],
      ['restrict-role', sharedRolePlan()],
    ];
    for (const [id, plan] of cases) {
      const req = acknowledgementRequirement(id, plan);
      if (req.required) {
        expect(req.statement).not.toBeNull();
        expect((req.statement ?? '').length).toBeGreaterThan(20);
      }
    }
  });
});

describe('acknowledgementMissing — the gate the constant used to bypass', () => {
  it('blocks a required-but-unticked acknowledgement', () => {
    expect(acknowledgementMissing({ required: true, statement: 's' }, false)).toBe(true);
  });

  it('clears once the operator has ticked it', () => {
    expect(acknowledgementMissing({ required: true, statement: 's' }, true)).toBe(false);
  });

  it('is never missing when none is required', () => {
    expect(acknowledgementMissing({ required: false, statement: null }, false)).toBe(false);
  });

  it('treats a non-boolean as NOT acknowledged', () => {
    expect(acknowledgementMissing(
      { required: true, statement: 's' }, undefined as unknown as boolean,
    )).toBe(true);
  });
});

describe('acknowledgementToSend — the only producer of the wire value', () => {
  it('is false on a dry run even when the operator has ticked', () => {
    // The dry run is what PRODUCES the list being acknowledged, so an acknowledgement sent
    // with it would predate the thing it refers to.
    expect(acknowledgementToSend({ dryRun: true, operatorAcknowledged: true })).toBe(false);
  });

  it('is false on a LIVE run the operator has not acknowledged', () => {
    // THE DEFECT. This returned true unconditionally, on 100% of live runs.
    expect(acknowledgementToSend({ dryRun: false, operatorAcknowledged: false })).toBe(false);
  });

  it('is true only for a live run the operator acknowledged', () => {
    expect(acknowledgementToSend({ dryRun: false, operatorAcknowledged: true })).toBe(true);
  });

  it('has no input combination that forges a true without the operator', () => {
    for (const dryRun of [true, false]) {
      expect(acknowledgementToSend({ dryRun, operatorAcknowledged: false })).toBe(false);
    }
    expect(acknowledgementToSend({
      dryRun: false, operatorAcknowledged: undefined as unknown as boolean,
    })).toBe(false);
    expect(acknowledgementToSend({
      dryRun: false, operatorAcknowledged: 'yes' as unknown as boolean,
    })).toBe(false);
  });
});

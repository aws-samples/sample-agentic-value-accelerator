/**
 * The AgentCore policy-engine surface cannot claim AVA's traffic is enforced.
 *
 * `GET /govern/agentcore/policy-engines` had zero call sites and carried engine-level
 * fields only — no policy count and no `enforcementMode` — so a surface reading it could
 * have said "1 engine, ACTIVE" and nothing about whether anything can deny. The route now
 * folds in `ListPolicySummaries`, and this module is what the new panel counts with.
 *
 * Two failure directions, both pinned:
 *
 *  1. A REFUSED read must never become a zero. "ListPolicySummaries was refused for this
 *     engine" and "this engine holds no policies" are different claims, and the second is a
 *     finding. `sumOrNull` returning 0 for an all-refused estate would publish a governance
 *     gap that nobody measured — and `reduce((a, e) => a + (e.x ?? 0), 0)`, the spelling it
 *     replaces, does exactly that.
 *
 *  2. Nothing here may describe TRAFFIC. The tally counts what exists and what each policy
 *     declares. There is no decision count, no allow/deny rate and no coverage percentage,
 *     because the endpoint reports none of those — on this estate the attached engine has
 *     decided 24 times in 60 days, on exactly two days, both coinciding with AVA's own
 *     attach work; the gateway's `authorizerType` is NONE; and AVA makes zero
 *     `IsAuthorized` calls repo-wide. A derived "enforcement coverage" figure would be a
 *     fabricated number under a Live badge, so the last block below asserts that the tally
 *     exposes no such field.
 *
 * Also pinned: `enforcementMode` and `status` are separate axes. Both spell one of their
 * values "ACTIVE", and a policy can be `status: ACTIVE` with `enforcementMode: LOG_ONLY`,
 * which enforces nothing.
 */

import { describe, it, expect } from 'vitest';
import {
  numOrNull,
  sumOrNull,
  tallyEnforcement,
  tallyModes,
  type PolicyEngineLike,
} from '../components/govern/risk/agentCorePolicyEngineDerive';

/** The live estate: one engine, two policies, both at enforcementMode ACTIVE. */
const LIVE_ENGINE: PolicyEngineLike = {
  policies_read: true,
  policy_count: 2,
  enforcing_policy_count: 2,
  log_only_policy_count: 0,
  unknown_mode_policy_count: 0,
  policies_truncated: false,
};

/** An engine whose ListPolicySummaries call was refused. Counts are unknown, not zero. */
const REFUSED_ENGINE: PolicyEngineLike = {
  policies_read: false,
  policy_count: null,
  enforcing_policy_count: null,
  log_only_policy_count: null,
  unknown_mode_policy_count: null,
};

describe('a refused policy read is unknown, never zero', () => {
  it('returns null totals when no engine could be read', () => {
    const tally = tallyEnforcement([REFUSED_ENGINE, REFUSED_ENGINE]);
    expect(tally.engines).toBe(2);
    expect(tally.enginesRead).toBe(0);
    // The defect. 0 here would say "this account has no policies", which is a finding.
    expect(tally.policies).toBeNull();
    expect(tally.enforcing).toBeNull();
    expect(tally.logOnly).toBeNull();
  });

  it('distinguishes an all-refused estate from an estate with no policies', () => {
    const refused = tallyEnforcement([REFUSED_ENGINE]);
    const genuinelyEmpty = tallyEnforcement([
      { policies_read: true, policy_count: 0, enforcing_policy_count: 0, log_only_policy_count: 0 },
    ]);
    expect(refused.policies).toBeNull();
    // A MEASURED zero survives as 0 — the other half of the rule.
    expect(genuinelyEmpty.policies).toBe(0);
    expect(genuinelyEmpty.enforcing).toBe(0);
  });

  it('sums only the engines that answered, and marks the total a floor', () => {
    const tally = tallyEnforcement([LIVE_ENGINE, REFUSED_ENGINE]);
    expect(tally.enginesRead).toBe(1);
    expect(tally.policies).toBe(2);
    expect(tally.enforcing).toBe(2);
    // Two policies is a FLOOR: the other engine may hold more.
    expect(tally.floor).toBe(true);
  });

  it('is not a floor when every engine answered and no walk was bounded', () => {
    expect(tallyEnforcement([LIVE_ENGINE]).floor).toBe(false);
  });

  it('is a floor when a policy walk stopped at its bound', () => {
    const tally = tallyEnforcement([{ ...LIVE_ENGINE, policies_truncated: true }]);
    expect(tally.floor).toBe(true);
  });

  it('treats a missing policies_read as unread, not as success', () => {
    // `=== true`, not truthiness: a backend that omits the field has not said the read
    // succeeded, and reading undefined as success would sum its absent counts as zeros.
    const tally = tallyEnforcement([{ policy_count: 9, enforcing_policy_count: 9 }]);
    expect(tally.enginesRead).toBe(0);
    expect(tally.policies).toBeNull();
    expect(tally.floor).toBe(true);
  });
});

describe('sumOrNull and numOrNull keep unknown distinct from zero', () => {
  it('returns null for an empty list and for an all-missing field', () => {
    expect(sumOrNull([], (x) => x)).toBeNull();
    expect(sumOrNull([{ n: null }, { n: undefined }], (x) => x.n)).toBeNull();
  });

  it('returns 0 when a real zero was reported', () => {
    expect(sumOrNull([{ n: 0 }], (x) => x.n)).toBe(0);
  });

  it('ignores non-finite values rather than propagating NaN', () => {
    expect(sumOrNull([{ n: 3 }, { n: NaN }, { n: 4 }], (x) => x.n)).toBe(7);
    expect(numOrNull(NaN)).toBeNull();
    expect(numOrNull(Infinity)).toBeNull();
    expect(numOrNull('2')).toBeNull();
    expect(numOrNull(0)).toBe(0);
  });
});

describe('enforcementMode and status are separate axes', () => {
  it('counts a status-ACTIVE, mode-LOG_ONLY policy as NOT enforcing', () => {
    // The conflation this guards: both enums spell a value "ACTIVE".
    const modes = tallyModes([
      { enforcement_mode: 'LOG_ONLY' },
      { enforcement_mode: 'LOG_ONLY' },
    ]);
    expect(modes.enforcing).toBe(0);
    expect(modes.logOnly).toBe(2);
  });

  it('matches the live estate: two policies, both ACTIVE', () => {
    const modes = tallyModes([{ enforcement_mode: 'ACTIVE' }, { enforcement_mode: 'ACTIVE' }]);
    expect(modes.enforcing).toBe(2);
    expect(modes.logOnly).toBe(0);
    expect(modes.unknownMode).toBe(0);
  });

  it('holds an unreported mode out of BOTH sides of the split', () => {
    const modes = tallyModes([
      { enforcement_mode: 'ACTIVE' },
      { enforcement_mode: null },
      { enforcement_mode: undefined },
      { enforcement_mode: 'SOMETHING_NEW' },
    ]);
    expect(modes.enforcing).toBe(1);
    expect(modes.logOnly).toBe(0);
    // Guessing these into either bucket would over- or under-state enforcement.
    expect(modes.unknownMode).toBe(3);
  });

  it('returns nulls for an absent or empty policy array', () => {
    expect(tallyModes(undefined)).toEqual({ enforcing: null, logOnly: null, unknownMode: null });
    expect(tallyModes([])).toEqual({ enforcing: null, logOnly: null, unknownMode: null });
  });
});

describe('nothing in the tally describes traffic', () => {
  it('exposes no decision, coverage, or verdict field', () => {
    const tally = tallyEnforcement([LIVE_ENGINE]);
    const keys = Object.keys(tally);
    // An inventory must not grow a traffic-shaped field. Adding one is the regression:
    // "enforcementCoverage: 100%" derived from 2-of-2 ACTIVE would be a fabricated
    // measurement of requests nobody observed.
    for (const forbidden of [
      'decisions', 'allowed', 'denied', 'allowRate', 'denyRate',
      'enforced', 'enforcementCoverage', 'coverage', 'verdict', 'compliant',
      'requests', 'evaluated',
    ]) {
      expect(keys).not.toContain(forbidden);
    }
  });

  it('reports a fully-ACTIVE engine as a count, not as a pass', () => {
    const tally = tallyEnforcement([LIVE_ENGINE]);
    // 2 of 2 policies ACTIVE. The only thing available to a renderer is the pair of
    // integers; there is no boolean here that a tile could paint emerald.
    expect(tally.enforcing).toBe(2);
    expect(tally.policies).toBe(2);
    expect(Object.values(tally).every((v) => typeof v === 'number' || v === null || typeof v === 'boolean')).toBe(true);
    // The one boolean is `floor`, which is a caveat and not a verdict.
    expect(Object.entries(tally).filter(([, v]) => typeof v === 'boolean').map(([k]) => k)).toEqual(['floor']);
  });
});

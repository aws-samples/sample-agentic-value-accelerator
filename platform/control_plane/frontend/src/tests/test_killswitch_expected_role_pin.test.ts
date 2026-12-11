/**
 * `previewedExpectedRole` — the value a live arm pins as `expected_role`.
 *
 * WHAT THIS GUARDS. The panel renders the execution role a dry run resolved, the operator
 * approves THAT role, and the live arm then re-resolves the agent and attaches an IAM Deny
 * to whatever it finds. If the agent changed execution role between the preview and the arm
 * — a redeploy, a manual change, a role-isolation migration — the Deny lands on a role the
 * operator never saw and never approved. The backend refuses the access-revocation limb when
 * the agent no longer resolves to the stated role, so sending this value turns a silent
 * redirect into a refusal. Sending the WRONG value, or `''`, silently opts out of that guard
 * while looking like it was used, which is strictly worse than not wiring it at all.
 *
 * WHY THE ASSERTIONS ARE SHAPED THIS WAY. This repo has a documented history of unfailable
 * gates: a fixture that never crosses the branch the code tests, or a substring satisfied by
 * an import line. Each property below was mutation-proven by editing
 * `previewedExpectedRole` and confirming the named test goes red — recorded per test as
 * MUTATION. The two that matter most are the `''` case (where `|| ''` vs `??` diverge, and a
 * naive fixture of `null` would NOT distinguish them) and the limb-selection case (where a
 * single-limb fixture would pass even if the function read the wrong limb).
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { previewedExpectedRole } from '../components/govern/agentKillSwitchDerive';
import type {
  AgentKillSwitchResponse,
  KillSwitchLimbName,
  KillSwitchLimbOutcome,
  KillSwitchLimbResult,
} from '../api/client';

const ROLE = 'AvaAgentRuntime-zq7granite';
const OTHER = 'SomeOtherRole-ferret';

function limb(
  name: KillSwitchLimbName,
  target: string | null | undefined,
  outcome: KillSwitchLimbOutcome = 'planned',
): KillSwitchLimbResult {
  return { limb: name, outcome, detail: 'd', aws_api: 'iam:PutRolePolicy', target };
}

function resp(limbs: KillSwitchLimbResult[], dryRun = true): AgentKillSwitchResponse {
  return {
    agent_id: 'agent-1', dry_run: dryRun, limbs, armed: false,
    reason: 'a sufficiently long reason', at: '2026-10-29T12:00:00',
  };
}

describe('previewedExpectedRole', () => {
  it('returns the access_revocation target, which is the role the operator was shown', () => {
    // MUTATION: returning `null` unconditionally -> RED here.
    expect(previewedExpectedRole(resp([limb('access_revocation', ROLE)]))).toBe(ROLE);
  });

  it('reads the access_revocation limb SPECIFICALLY, not merely the first limb with a target', () => {
    // THE CENTRAL PROPERTY, and the one a lazy fixture misses. Ordering is deliberately
    // hostile: session_termination comes FIRST and carries a different role, so a function
    // that took `limbs[0].target`, or the first non-null target, returns OTHER.
    // Only `access_revocation` is correct. The other two limbs never carry a role in
    // production, which is exactly why a single-limb fixture cannot test this.
    // MUTATION: changing the predicate to `l.limb === 'session_termination'` -> RED.
    // MUTATION: changing it to `limbs.find(l => l.target)` -> RED.
    const r = resp([
      limb('session_termination', OTHER),
      limb('inbound_block', OTHER),
      limb('access_revocation', ROLE),
    ]);
    expect(previewedExpectedRole(r)).toBe(ROLE);
    expect(previewedExpectedRole(r)).not.toBe(OTHER);
  });

  it('returns null — never the empty string — when the target is empty or whitespace', () => {
    // WHY THIS IS THE SHARPEST TEST HERE. `?expected_role=` arrives server-side as `''`,
    // not absent, and the backend normalises it to absent because it cannot tell an
    // operator's intent from a client serialising undefined. So emitting `''` would opt
    // out of the guard while the call LOOKS pinned. A fixture using only `null` would not
    // catch that: `?? ` and `|| ` agree on null and disagree on `''`.
    // MUTATION: `(target || '').trim() ? ... : null` -> `target ?? null` -> RED on '' and '   '.
    for (const empty of ['', '   ', '\t', '\n']) {
      const got = previewedExpectedRole(resp([limb('access_revocation', empty)]));
      expect(got).toBeNull();
      expect(got).not.toBe('');
    }
  });

  it('returns null when the limb reports no target at all, and when the limb is absent', () => {
    // A MEASURED absence: the limb reports no target when the role could not be read.
    // Nothing was shown, so nothing was approved, and "no expectation stated" is truthful.
    // MUTATION: returning a placeholder such as 'unknown' -> RED.
    expect(previewedExpectedRole(resp([limb('access_revocation', null)]))).toBeNull();
    expect(previewedExpectedRole(resp([limb('access_revocation', undefined)]))).toBeNull();
    expect(previewedExpectedRole(resp([limb('session_termination', OTHER)]))).toBeNull();
    expect(previewedExpectedRole(resp([]))).toBeNull();
  });

  it('returns null for a null preview, so an un-previewed arm states no expectation', () => {
    expect(previewedExpectedRole(null)).toBeNull();
  });

  it('never invents, trims, or rewrites a role it did return', () => {
    // Property, over generated non-blank targets: whatever comes back is either null or
    // BYTE-IDENTICAL to the limb's target. A function that trimmed, lower-cased, or
    // reformatted the value would send a role the backend compares and refuses, turning a
    // safety feature into an outage during an incident.
    // MUTATION: returning `target.trim()` -> RED (a padded role survives as-is today).
    // MUTATION: returning `target.toLowerCase()` -> RED.
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (raw) => {
        const got = previewedExpectedRole(resp([limb('access_revocation', raw)]));
        if (raw.trim() === '') {
          expect(got).toBeNull();
        } else {
          expect(got).toBe(raw);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('ignores the limb outcome: a planned limb still yields its role', () => {
    // The pin is read off the DRY RUN, whose access_revocation limb is `planned`, never
    // `applied`. A function that required `applied` would return null on every real
    // preview and the guard would be dead in exactly the case it exists for.
    // MUTATION: adding `&& l.outcome === 'applied'` to the predicate -> RED.
    expect(previewedExpectedRole(resp([limb('access_revocation', ROLE, 'planned')]))).toBe(ROLE);
    expect(previewedExpectedRole(resp([limb('access_revocation', ROLE, 'failed')]))).toBe(ROLE);
  });
});

/**
 * The disarm half of the kill switch: a reason, and the role the operator was shown.
 *
 * THE DEFECT. `governAgentKillSwitchApi.disarm` had NO `expectedRole` parameter at all, and
 * `AgentKillSwitchPanel` called `disarm(agentId, false)` — so every live release of a
 * containment sent neither a role nor a reason:
 *
 *   * the audit record stored `reason_supplied: false` and a NULL reason, because the
 *     service fills its response's `reason` with the placeholder string "disarm" and the
 *     route refuses to store that as an operator's justification. The examiner-facing
 *     record of WHY containment was lifted was therefore blank — on the half of the pair
 *     whose own docstring says releasing containment is as consequential as applying it,
 *     while the ARM path correctly pinned both a reason and a role.
 *   * and nothing closed the resolve-then-mutate window. The disarm case is WORSE than arm
 *     and it is SILENT: if the agent moved execution role after the resolve, the call
 *     deletes `AvaAgentKillSwitchDeny` from a role that is no longer the named agent's,
 *     releasing every other occupant of that stale role while reporting success for an
 *     agent still denied through its new role. Arming the wrong role is loud — the denied
 *     agents fail immediately. Un-denying the wrong role is not.
 *
 * WHAT IS ASSERTED HERE. The client's param ASSEMBLY, by value, through a stubbed axios
 * instance — not a substring of it. The panel itself cannot be rendered (this suite runs
 * with no jsdom and no RTL), so its wiring is covered by a source scan over
 * comment-stripped text, which is the same approach the hub ratchet takes.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import { codeOnly } from './sourceText';

const PANEL = join(process.cwd(), 'src', 'components', 'govern', 'AgentKillSwitchPanel.tsx');

/** Captured `client.post` calls: [url, body, config]. */
const posts: Array<[string, unknown, Record<string, unknown> | undefined]> = [];

vi.mock('axios', () => {
  const instance = {
    post: (url: string, body: unknown, config?: Record<string, unknown>) => {
      posts.push([url, body, config]);
      return Promise.resolve({ data: { agent_id: 'a', dry_run: true, limbs: [], armed: false } });
    },
    get: () => Promise.resolve({ data: {} }),
    put: () => Promise.resolve({ data: {} }),
    delete: () => Promise.resolve({ data: {} }),
    patch: () => Promise.resolve({ data: {} }),
    interceptors: { request: { use: () => 0 }, response: { use: () => 0 } },
    defaults: { headers: { common: {} } },
  };
  return { default: { create: () => instance, ...instance } };
});

const { governAgentKillSwitchApi } = await import('../api/client');

function lastParams(): Record<string, unknown> {
  const call = posts[posts.length - 1];
  expect(call, 'no POST was captured — the axios mock is not wired').toBeTruthy();
  return (call[2]?.params ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
  posts.length = 0;
});

describe('governAgentKillSwitchApi.disarm sends what an audit record needs', () => {
  it('sends the reason when one is supplied', async () => {
    await governAgentKillSwitchApi.disarm('agent-1', false, 'incident 4471 remediated');
    expect(lastParams().reason).toBe('incident 4471 remediated');
  });

  it('sends the pinned expected_role when one is supplied', async () => {
    await governAgentKillSwitchApi.disarm('agent-1', false, 'r'.repeat(12), 'AvaAgentRuntime-zq7');
    expect(lastParams().expected_role).toBe('AvaAgentRuntime-zq7');
  });

  it('OMITS expected_role for null, rather than sending an empty string', async () => {
    // THE CENTRAL PROPERTY. The backend normalises `?expected_role=` to ABSENT precisely
    // because it cannot tell an operator's intent from a client serialising `undefined`.
    // Emitting `''` would quietly opt out of the guard while looking like it had been
    // used — strictly worse than not wiring it. `null` is a real case: an unreadable
    // execution role resolves the limb with no target, so no role was shown or approved.
    await governAgentKillSwitchApi.disarm('agent-1', false, 'r'.repeat(12), null);
    expect('expected_role' in lastParams()).toBe(false);
  });

  it('OMITS expected_role for an empty and a whitespace-only string', async () => {
    await governAgentKillSwitchApi.disarm('agent-1', false, 'r'.repeat(12), '');
    expect('expected_role' in lastParams()).toBe(false);
    await governAgentKillSwitchApi.disarm('agent-1', false, 'r'.repeat(12), '   ');
    expect('expected_role' in lastParams()).toBe(false);
  });

  it('OMITS reason when it is empty, so a blank is not stored as a justification', async () => {
    await governAgentKillSwitchApi.disarm('agent-1', false, '');
    expect('reason' in lastParams()).toBe(false);
  });

  it('still defaults dry_run to true', async () => {
    await governAgentKillSwitchApi.disarm('agent-1');
    expect(lastParams().dry_run).toBe(true);
  });

  it('matches arm, which has had this guard all along', async () => {
    await governAgentKillSwitchApi.arm('agent-1', 'r'.repeat(12), false, [], null);
    expect('expected_role' in lastParams()).toBe(false);
    await governAgentKillSwitchApi.arm('agent-1', 'r'.repeat(12), false, [], 'RoleX');
    expect(lastParams().expected_role).toBe('RoleX');
  });
});

describe('AgentKillSwitchPanel wires the disarm guards', () => {
  const src = () => codeOnly(readFileSync(PANEL, 'utf8'));

  it('passes the disarm preview’s own role, not the arm preview’s', () => {
    const s = src();
    expect(s).toContain('previewedExpectedRole(disarmPreview)');
    // The live disarm call must carry four arguments. A source scan is the only reach
    // available here, so it is anchored on the whole call rather than on a name that an
    // import line could satisfy.
    expect(s).toMatch(/disarm\(\s*\n?\s*agentId,\s*false,\s*disarmReason\.trim\(\),\s*disarmPreviewedRole,?\s*\n?\s*\)/);
  });

  it('requires a reason for a disarm, using the same validator as arm', () => {
    const s = src();
    expect(s).toContain('reasonProblem(disarmReason)');
    // The handler re-checks, not just the button: this is the call that releases
    // containment.
    expect(s).toContain('disarmReasonIssue');
  });

  it('invalidates the disarm preview when the reason changes', () => {
    const s = src();
    expect(s).toContain('previewKey(agentId, disarmReason, [])');
    expect(s).toContain('disarmPreviewCoversInputs');
  });

  it('no longer contains the two-argument disarm call that sent neither', () => {
    // The exact shape that shipped. A negative assertion on stripped source, so the
    // docblock above explaining the defect cannot satisfy it.
    expect(src()).not.toMatch(/disarm\(agentId,\s*false\)/);
  });
});

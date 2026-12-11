/**
 * The Agent Registry's per-row Act affordance: it must resolve the RIGHT agent, or refuse.
 *
 * WHY THIS IS THE RISKIEST THING ON THE SURFACE. The registry had no act affordance at all
 * until 2026-11-12 (4 reads, 0 writes, and the one act-shaped control was a fake "Import to
 * Registry" button that rendered a success toast and wrote nothing). The new Act column
 * deep-links each row to the fleet kill switch with that agent PRESELECTED. The link itself
 * cannot write — `ActOnAgentLink`'s whole contract is "a URL may PRESELECT, a URL may never
 * ACT", and arming still needs a reason, a dry run, a typed confirmation and the ADMIN role.
 *
 * But preselecting the WRONG agent is a real hazard, because the two surfaces do not share
 * an identity: a registry row id is minted `live-<platform>-<id>` while every kill-switch
 * endpoint keys agents as `agentcore-<runtimeId>` / `bedrock-<agentId>`. The backend probes
 * BOTH control planes when handed an unprefixed id and silently uses whichever answers — so
 * a dropped or wrong prefix does not error, it selects a different agent, and the operator's
 * typed confirmation would then be about an agent they never chose.
 *
 * So the properties under test are: the prefix is right for BOTH platforms, every refusal
 * carries a sentence, and a refusal NEVER degrades to a bare id.
 *
 * The fixtures deliberately use ids containing the delimiter (`live-...-agent-with-dashes`)
 * because a naive `split('-')` implementation passes a simple fixture and truncates a real
 * AgentCore runtime id, which always carries a 10-character suffix after a dash.
 */

import { describe, it, expect } from 'vitest';
import { fleetActTargetFor } from '../components/govern/AgentRegistry';

type Row = Parameters<typeof fleetActTargetFor>[0];
const row = (id: string, extra: Partial<Row> = {}): Row =>
  ({ id, name: 'fixture-agent', ...extra }) as Row;

describe('the Act column resolves a fleet target or refuses with a reason', () => {
  it('maps an AgentCore runtime row to the agentcore- prefix', () => {
    const t = fleetActTargetFor(row('live-agentcore-runtime-abc123XYZ99'));
    expect(t.killSwitchId).toBe('agentcore-abc123XYZ99');
    expect(t.disabledReason).toBeUndefined();
  });

  it('maps a classic Bedrock agent row to the bedrock- prefix', () => {
    const t = fleetActTargetFor(row('live-bedrock-agent-DEF456'));
    expect(t.killSwitchId).toBe('bedrock-DEF456');
    expect(t.disabledReason).toBeUndefined();
  });

  it('does not truncate an id that itself contains the delimiter', () => {
    // A real AgentCore runtime id ends in `-<10 chars>`. A `split('-')` implementation
    // returns 'agentcore-my' here and would preselect an agent that does not exist.
    const t = fleetActTargetFor(row('live-agentcore-runtime-my-runtime-aBcDeFgHiJ'));
    expect(t.killSwitchId).toBe('agentcore-my-runtime-aBcDeFgHiJ');
  });

  it('THE TWO PLATFORMS MUST NOT COLLAPSE TO THE SAME PREFIX', () => {
    // Guards the one mutation that silently acts on the wrong control plane: both arms
    // returning the same prefix. Independently sourced right-hand sides, so this is not
    // a derived-vs-derived comparison that mutates together.
    const ac = fleetActTargetFor(row('live-agentcore-runtime-sameid')).killSwitchId;
    const br = fleetActTargetFor(row('live-bedrock-agent-sameid')).killSwitchId;
    expect(ac).toBe('agentcore-sameid');
    expect(br).toBe('bedrock-sameid');
    expect(ac).not.toBe(br);
  });

  it('refuses a seeded demo row, and says it is a demo row', () => {
    const t = fleetActTargetFor(row('live-agentcore-runtime-abc', { isDemo: true }));
    expect(t.killSwitchId).toBeNull();
    expect(t.disabledReason).toMatch(/demo/i);
  });

  it('refuses a non-live record, and says why', () => {
    for (const id of ['build-agent-123', 'frontier-foo', 'live-unknown-platform-x', '']) {
      const t = fleetActTargetFor(row(id));
      expect(t.killSwitchId).toBeNull();
      expect(typeof t.disabledReason).toBe('string');
      expect((t.disabledReason ?? '').length).toBeGreaterThan(20);
    }
  });

  it('NEVER returns a bare, unprefixed id', () => {
    // The failure that matters: an unprefixed id makes the backend probe both control
    // planes and act on whichever answers. Every non-null result must carry a prefix.
    const ids = [
      'live-agentcore-runtime-a', 'live-bedrock-agent-b', 'build-agent-c',
      'frontier-d', 'live-bogus-e', 'plain-id', '',
    ];
    for (const id of ids) {
      const got = fleetActTargetFor(row(id)).killSwitchId;
      if (got !== null) {
        expect(got).toMatch(/^(agentcore|bedrock)-/);
      }
    }
  });

  it('every refusal path is exercised above, not just one', () => {
    // Non-vacuity floor: without this, deleting a case from the loop above would shrink
    // what is tested with nothing going red.
    const refused = ['build-x', 'frontier-y', 'live-bogus-z', '']
      .map(id => fleetActTargetFor(row(id)))
      .filter(t => t.killSwitchId === null);
    expect(refused).toHaveLength(4);
    const demo = fleetActTargetFor(row('live-bedrock-agent-q', { isDemo: true }));
    expect(demo.killSwitchId).toBeNull();
    // The demo refusal must be a DIFFERENT sentence from the not-live one: they are
    // different facts and an operator acts differently on each.
    expect(demo.disabledReason).not.toBe(fleetActTargetFor(row('build-x')).disabledReason);
    expect(demo.disabledReason).toBeTruthy();
  });
});

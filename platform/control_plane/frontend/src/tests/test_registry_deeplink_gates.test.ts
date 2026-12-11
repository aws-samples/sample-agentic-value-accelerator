/**
 * Gates for the registry → fleet-kill-switch deep link.
 *
 * ## Why this file was created, and what that says about the comment that cited it
 *
 * `ActOnAgentLink.tsx:12-14` read: "there is no code path by which it could grow one:
 * `fleetKillSwitchLink` builds the query from a single `URLSearchParams.set('agent', …)`
 * and `test_registry_deeplink_gates.test.ts` parses the result and asserts the parameter
 * key set is exactly `['agent']`."
 *
 * That file did not exist. Measured 2026-10-29, a grep over `src` for
 * `fleetKillSwitchLink`, `ActOnAgentLink`, `agentDeepLinkResolve`,
 * `resolvePreselectedAgent` and `selectedIdFromResolution` returned hits in exactly three
 * source files and ZERO test files. The safety property on the one page that can start an
 * agent outage was documented, reviewed, and unguarded — and the comment naming its gate is
 * precisely what would stop the next reader from checking.
 *
 * This file now asserts what that comment claims, so the claim is true rather than
 * aspirational.
 *
 * ## The property
 *
 * **A URL may PRESELECT. A URL may never ACT.**
 *
 * `AgentKillSwitchPanel`'s live arm attaches an inline IAM Deny to an agent's execution
 * role. Three operator-supplied values stand between a page load and that write: a reason
 * (>= 8 chars), a dry-run preview, and the agent id typed back by hand. Server-side a
 * forged confirmation is byte-identical to a real one, so the UI is the only layer that can
 * hold this line. Every test below names the mutation that must redden it.
 */

import { describe, expect, it } from 'vitest';

import {
  AGENT_PARAM,
  FLEET_CONTROLS_PATH,
  KILL_SWITCH_PREFIXES,
  MAX_PRESELECT_LENGTH,
  fleetKillSwitchLink,
  resolvePreselectedAgent,
  selectedIdFromResolution,
} from '../components/govern/ActOnAgentLink';
import { EMERGENCY_CONTROLS_ANCHOR } from '../components/govern/EmergencyControls';
import type { KillSwitchTarget } from '../components/govern/agentKillSwitchDerive';
import { killSwitchAgentId } from '../components/govern/agentKillSwitchDerive';
import { deepLinkTarget } from '../components/agents/agentContextDerive';

/** A base only so `new URL` will parse a root-relative path. Never dereferenced. */
const BASE = 'https://example.invalid';
const parse = (link: string) => new URL(link, BASE);

/**
 * Every parameter that could turn a navigation into an enforcement.
 *
 * `dry_run` is in the list even though it is the SAFE preview: the point is that the URL
 * supplies none of the three gating values, and a link that pre-filled the preview would
 * have skipped the step whose whole job is making the operator look at the inputs once.
 */
const DESTRUCTIVE_PARAMS = ['dry_run', 'arm', 'acknowledge', 'confirm'] as const;

/** The gate's own predicate, kept separate so it can be shown to be non-vacuous. */
function destructiveParamsIn(link: string): string[] {
  const sp = parse(link).searchParams;
  return DESTRUCTIVE_PARAMS.filter((k) => sp.has(k));
}

/**
 * THE LIST'S OWN SIZE, PINNED — because deleting an entry silently narrows this whole file.
 *
 * Found by an audit on 2026-11-05 and mutation-confirmed: every assertion below filters
 * through `DESTRUCTIVE_PARAMS`, so removing `'acknowledge'` or `'dry_run'` from it left the
 * suite green while a link carrying that parameter would then pass. A hand-kept list whose
 * only consumer is a filter over itself is not a gate.
 *
 * WHY A CARDINALITY PIN RATHER THAN A CROSS-CHECK. This list deliberately bans a SUPERSET
 * of what the API takes. Measured against `governKillSwitchApi.arm` in `api/client.ts`: the
 * real request carries `reason`, `dry_run`, `runtime_session_ids` and `expected_role`, so
 * `arm`, `acknowledge` and `confirm` are not API parameters at all — they are names a
 * future deep link might plausibly invent, banned in advance. There is therefore no
 * external population to enumerate, and the only device left is to make the size and the
 * membership explicit. Raising it is free; shrinking it has to be argued for in a diff.
 */
describe('the list of banned parameters cannot quietly shrink', () => {
  it('is exactly the four names, each distinct and non-empty', () => {
    expect([...DESTRUCTIVE_PARAMS]).toEqual(['dry_run', 'arm', 'acknowledge', 'confirm']);
    expect(new Set(DESTRUCTIVE_PARAMS).size).toBe(4);
    for (const p of DESTRUCTIVE_PARAMS) expect(p.trim()).toBeTruthy();
  });

  it('and the predicate over it actually detects each one', () => {
    // Non-vacuity, per name. Without this the pin above would survive a `destructiveParamsIn`
    // gutted to `return []`, which is the other half of the same hole.
    for (const p of DESTRUCTIVE_PARAMS) {
      expect(destructiveParamsIn(`/govern/fleet?agent=x&${p}=1`)).toContain(p);
    }
    expect(destructiveParamsIn('/govern/fleet?agent=x')).toEqual([]);
  });
});

const LIVE_RUNTIME_ID = 'hallucinator_guardian-k5TFhb47tF';
const LIVE_KILL_SWITCH_ID = `agentcore-${LIVE_RUNTIME_ID}`;

const target = (killSwitchId: string): KillSwitchTarget => ({
  killSwitchId,
  name: 'hallucinator_guardian',
  platform: 'agentcore-runtime',
  status: 'READY',
});

describe('the generated link carries exactly one parameter', () => {
  it('emits the `agent` key and nothing else', () => {
    // THE CLAIM THE HEADER COMMENT MAKES, asserted. Mutation: add any second
    // `params.set(...)` in `fleetKillSwitchLink` - including a harmless-looking
    // `params.set('dry_run', 'true')` - and the key set grows.
    const u = parse(fleetKillSwitchLink(LIVE_KILL_SWITCH_ID));
    expect([...u.searchParams.keys()]).toEqual([AGENT_PARAM]);
    expect(u.searchParams.get(AGENT_PARAM)).toBe(LIVE_KILL_SWITCH_ID);
    expect(u.pathname).toBe(FLEET_CONTROLS_PATH);
  });

  it('targets the controls panel by the anchor EmergencyControls actually renders', () => {
    // Mutation: hard-code the fragment string here or there. The producer and the DOM id
    // must be the SAME symbol or a rename silently lands the operator at the top of the
    // fleet page with an armed-looking panel somewhere below the fold.
    expect(parse(fleetKillSwitchLink(LIVE_KILL_SWITCH_ID)).hash).toBe(
      `#${EMERGENCY_CONTROLS_ANCHOR}`,
    );
    expect(EMERGENCY_CONTROLS_ANCHOR.length).toBeGreaterThan(0);
  });

  it('never emits a destructive parameter, for any id — including hostile ones', () => {
    // THE CENTRAL GATE. Mutation: build the query by concatenation,
    // `?${AGENT_PARAM}=${id}`, instead of through URLSearchParams. Every id below then
    // smuggles a real second parameter past the one-key rule, and `&agent=` twice would let
    // the LAST value win on the consumer side - i.e. the link would name one agent and
    // preselect another.
    const hostile = [
      `${LIVE_KILL_SWITCH_ID}&arm=true`,
      `${LIVE_KILL_SWITCH_ID}?dry_run=false`,
      `${LIVE_KILL_SWITCH_ID}&acknowledge=ARM&confirm=${LIVE_KILL_SWITCH_ID}`,
      `${LIVE_KILL_SWITCH_ID}#${EMERGENCY_CONTROLS_ANCHOR}&arm=1`,
      'bedrock-other&agent=agentcore-someone-else',
      `${LIVE_KILL_SWITCH_ID}%26arm%3Dtrue`,
    ];
    for (const id of hostile) {
      const link = fleetKillSwitchLink(id);
      expect([...parse(link).searchParams.keys()], `keys for ${id}`).toEqual([AGENT_PARAM]);
      expect(destructiveParamsIn(link), `destructive params for ${id}`).toEqual([]);
    }
  });

  it('the destructive-parameter predicate is not vacuous — the positive control', () => {
    // Without this, a `destructiveParamsIn` that always returned [] (a typo in the key
    // list, a `searchParams.get` on the wrong object) would satisfy every assertion above
    // while proving nothing at all. This is the unfailable-gate failure mode, so the
    // predicate is shown to redden on a forged link first.
    const forged = `${FLEET_CONTROLS_PATH}?${AGENT_PARAM}=${LIVE_KILL_SWITCH_ID}&arm=true&confirm=${LIVE_KILL_SWITCH_ID}#${EMERGENCY_CONTROLS_ANCHOR}`;
    expect(destructiveParamsIn(forged).sort()).toEqual(['arm', 'confirm']);
    expect([...parse(forged).searchParams.keys()]).not.toEqual([AGENT_PARAM]);
    expect(destructiveParamsIn(fleetKillSwitchLink(LIVE_KILL_SWITCH_ID))).toEqual([]);
  });

  it('emits NO parameter at all for a blank id, not `?agent=`', () => {
    // Mutation: delete the `if (!id) return ...` early return. An empty preselect is the
    // same thing as no preselect, and `?agent=` makes the panel render a "could not
    // resolve" notice for a request nobody made.
    for (const blank of ['', '   ', '\t\n']) {
      const link = fleetKillSwitchLink(blank);
      expect(link).toBe(`${FLEET_CONTROLS_PATH}#${EMERGENCY_CONTROLS_ANCHOR}`);
      expect(link).not.toContain('?');
      expect([...parse(link).searchParams.keys()]).toEqual([]);
    }
  });
});

describe('a URL may preselect, and selectedIdFromResolution is the only producer', () => {
  it('yields an id for `matched` and the empty string for every other kind', () => {
    // Mutation: widen the condition in `selectedIdFromResolution`, e.g.
    // `kind === 'matched' || kind === 'pending'`. Seeding `<select value={…}>` with an id
    // that is not in the option list renders a VISUALLY EMPTY picker while `agentId` is a
    // real non-empty string, so everything downstream behaves as though a target were
    // chosen from a control reading "— select an agent —".
    const targets = [target(LIVE_KILL_SWITCH_ID)];
    const matched = resolvePreselectedAgent({
      requested: LIVE_KILL_SWITCH_ID,
      targets,
      discoveryAnswered: true,
    });
    expect(matched.kind).toBe('matched');
    expect(selectedIdFromResolution(matched)).toBe(LIVE_KILL_SWITCH_ID);

    const nonMatching = [
      resolvePreselectedAgent({ requested: null, targets, discoveryAnswered: true }),
      resolvePreselectedAgent({ requested: LIVE_KILL_SWITCH_ID, targets: [], discoveryAnswered: false }),
      resolvePreselectedAgent({ requested: LIVE_KILL_SWITCH_ID, targets: [], discoveryAnswered: true }),
      resolvePreselectedAgent({ requested: 'no-prefix-here', targets, discoveryAnswered: true }),
      resolvePreselectedAgent({ requested: 'agentcore-has a space', targets, discoveryAnswered: true }),
      resolvePreselectedAgent({ requested: `agentcore-${'x'.repeat(MAX_PRESELECT_LENGTH)}`, targets, discoveryAnswered: true }),
    ];
    expect(nonMatching.map((r) => r.kind)).toEqual([
      'none',
      'pending',
      'not-found',
      'malformed',
      'malformed',
      'malformed',
    ]);
    for (const r of nonMatching) {
      expect(selectedIdFromResolution(r), `selected id for ${r.kind}`).toBe('');
    }
  });

  it('says `pending`, never `not-found`, while discovery has not answered', () => {
    // Mutation: drop the `discoveryAnswered` gate. "No such agent" derived from a list that
    // has not loaded is a fabricated verdict about an agent that exists - and it is the
    // verdict that tells an operator mid-incident that their target is gone.
    const pending = resolvePreselectedAgent({
      requested: LIVE_KILL_SWITCH_ID,
      targets: [],
      discoveryAnswered: false,
    });
    expect(pending.kind).toBe('pending');
    const answered = resolvePreselectedAgent({
      requested: LIVE_KILL_SWITCH_ID,
      targets: [],
      discoveryAnswered: true,
    });
    expect(answered.kind).toBe('not-found');
    // The denominator travels with the verdict, so the panel can say "0 discovered".
    expect(answered.kind === 'not-found' && answered.discovered).toBe(0);
  });

  it('treats a case difference as not-found rather than folding it into a match', () => {
    // Mutation: lowercase both sides before comparing. AgentCore runtime ids carry mixed
    // case and the kill-switch endpoints are case-sensitive, so a case-folded near-miss
    // would select a DIFFERENT agent than the link named.
    const res = resolvePreselectedAgent({
      requested: LIVE_KILL_SWITCH_ID.toLowerCase(),
      targets: [target(LIVE_KILL_SWITCH_ID)],
      discoveryAnswered: true,
    });
    expect(res.kind).toBe('not-found');
    expect(selectedIdFromResolution(res)).toBe('');
  });
});

describe('deepLinkTarget refuses to guess a platform', () => {
  it('derives an id when the platform is known — the positive control', () => {
    const t = deepLinkTarget({
      fleetAgentId: LIVE_RUNTIME_ID,
      platform: 'agentcore-runtime',
      joinBasis: 'provenance',
    });
    expect(t.killSwitchId).toBe(LIVE_KILL_SWITCH_ID);
    expect(t.disabledReason).toBe('');
  });

  it('BLOCKS a missing platform, and the reason is the observable the guard owns', () => {
    // THE MUTATION THIS TEST EXISTS FOR, and why it asserts the TEXT.
    //
    // Deleting the `if (!platform)` block in `deepLinkTarget` currently survives the whole
    // suite. It also leaves `killSwitchId` null, because `killSwitchAgentId` returns null
    // for any platform that is not one of its two literals - so a test asserting only
    // `killSwitchId === null` CANNOT FAIL on that mutation. The guard's observable effect
    // is which reason the operator reads, and two things change:
    //
    //   1. the honest reason ("not on the list response … expand the row") is replaced by
    //      "Platform X does not map to a kill-switch id", which asserts AWS reported a
    //      platform we could not handle. Nothing reported anything.
    //   2. the replacement interpolates the absent value, so the UI renders the literal
    //      word `undefined` or an empty `""` back at the operator.
    for (const platform of [undefined, null, ''] as (string | null | undefined)[]) {
      const t = deepLinkTarget({
        fleetAgentId: LIVE_RUNTIME_ID,
        platform,
        joinBasis: 'provenance',
      });
      expect(t.killSwitchId, `id for platform ${JSON.stringify(platform)}`).toBeNull();
      expect(t.disabledReason).toMatch(/not on the list response/i);
      expect(t.disabledReason).toMatch(/probe both platforms/i);
      expect(t.disabledReason).not.toMatch(/does not map/i);
      expect(t.disabledReason, 'the absent value must not be interpolated').not.toMatch(
        /undefined|null|""/,
      );
    }
  });

  it('uses the OTHER reason for a platform that is present and unmappable', () => {
    // The positive control for the test above: without it, returning the missing-platform
    // reason for every undecidable case would pass, and the two situations would be
    // indistinguishable to the operator. A present-but-unknown platform IS something AWS
    // told us, and the reason says so and quotes it.
    const t = deepLinkTarget({
      fleetAgentId: LIVE_RUNTIME_ID,
      platform: 'lambda',
      joinBasis: 'provenance',
    });
    expect(t.killSwitchId).toBeNull();
    expect(t.disabledReason).toMatch(/does not map/i);
    expect(t.disabledReason).toContain('lambda');
    expect(t.disabledReason).not.toMatch(/not on the list response/i);
  });

  it('blocks an unresolved join before it blocks anything else', () => {
    // An unresolved record is not joined to a live runtime at all, so "expand the row to
    // read the platform" would be advice that cannot work. Ordering matters: this arm must
    // win even when a stale fleet id and platform are both supplied.
    for (const basis of ['unresolved', 'unresolved_on_list']) {
      const t = deepLinkTarget({
        fleetAgentId: LIVE_RUNTIME_ID,
        platform: 'agentcore-runtime',
        joinBasis: basis,
      });
      expect(t.killSwitchId, `id for basis ${basis}`).toBeNull();
      expect(t.disabledReason).toMatch(/no provenance and no descriptor/i);
    }
  });

  it('blocks a missing fleet agent id', () => {
    const t = deepLinkTarget({ fleetAgentId: null, platform: 'agentcore-runtime', joinBasis: 'provenance' });
    expect(t.killSwitchId).toBeNull();
    expect(t.disabledReason).toMatch(/no fleet agent id/i);
  });
});

describe('the three halves compose, and the prefix is the thing that must survive', () => {
  it('round-trips a derived id through the link and back to `matched`', () => {
    // The end-to-end property: producer -> URL -> consumer. Mutation: strip the prefix
    // anywhere along the path. A bare id makes the kill-switch backend probe BOTH control
    // planes and silently use whichever answers, so arming the wrong role is a one-character
    // edit away, and it is worse than not arming.
    const derived = deepLinkTarget({
      fleetAgentId: LIVE_RUNTIME_ID,
      platform: 'agentcore-runtime',
      joinBasis: 'provenance',
    });
    expect(derived.killSwitchId).not.toBeNull();
    const id = derived.killSwitchId as string;

    const requested = parse(fleetKillSwitchLink(id)).searchParams.get(AGENT_PARAM);
    expect(requested).toBe(id);

    const res = resolvePreselectedAgent({
      requested,
      targets: [target(id)],
      discoveryAnswered: true,
    });
    expect(res.kind).toBe('matched');
    expect(selectedIdFromResolution(res)).toBe(id);

    // And the bare id, which is what the mutation produces, is rejected outright.
    const bare = resolvePreselectedAgent({
      requested: LIVE_RUNTIME_ID,
      targets: [target(id)],
      discoveryAnswered: true,
    });
    expect(bare.kind).toBe('malformed');
    expect(selectedIdFromResolution(bare)).toBe('');
  });

  it('accepts exactly the prefixes killSwitchAgentId can produce', () => {
    // Two copies of the platform->prefix rule are two chances to disagree about which
    // control plane an id belongs to. Mutation: add a prefix to one side only.
    const produced = [
      killSwitchAgentId({ id: 'r', platform: 'agentcore-runtime' }),
      killSwitchAgentId({ id: 'r', platform: 'bedrock-agent' }),
    ];
    expect(produced).toEqual(['agentcore-r', 'bedrock-r']);
    for (const id of produced) {
      const res = resolvePreselectedAgent({
        requested: id,
        targets: [],
        discoveryAnswered: true,
      });
      expect(res.kind, `prefix accepted for ${id}`).toBe('not-found');
    }
    expect([...KILL_SWITCH_PREFIXES]).toEqual(['agentcore-', 'bedrock-']);
    // An unmappable platform produces nothing at all, rather than a bare id.
    expect(killSwitchAgentId({ id: 'r', platform: 'lambda' })).toBeNull();
  });
});

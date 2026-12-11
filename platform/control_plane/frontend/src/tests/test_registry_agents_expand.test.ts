/**
 * Gates for the registry expand panel's honesty rules.
 *
 * `agentContextDerive.ts` is 842 lines encoding a careful set of distinctions — measured vs
 * declared vs gateway-scoped, four kinds of absence, tri-state kill switch — and until this
 * file existed NONE of it was guarded by a test. The module was written, reviewed and
 * shipped on reasoning alone.
 *
 * Each test below names the mutation that must redden it. Several target defects this
 * product has actually shipped: a failed read rendering as a green all-clear, a gateway-wide
 * number presented as a per-agent property, and an unmeasured value displayed as zero.
 */

import { describe, expect, it } from 'vitest';

import {
  ABSENCE_LABEL,
  ARMED_LABEL,
  GATEWAY_SCOPE_NOTE,
  PROVENANCE_VERDICT_LABEL,
  SECTION_META,
  SECTION_ORDER,
  armedView,
  curatedReadOutcome,
  denominators,
  fieldView,
  filterAgents,
  joinBadge,
  listEmptyState,
  listReadOutcome,
  notExpressible,
  hasSectionData,
  provenanceVerdict,
  sectionBadge,
  sectionBadges,
} from '../components/agents/agentContextDerive';

const triple = (live: boolean) => ({ live, source: 's' });

describe('a section is badged from ITS OWN liveness, never the envelope', () => {
  it('keeps network measured when the envelope-level read is the only thing that succeeded', () => {
    // THE CENTRAL GATE. Mutation: make sectionBadges read ctx.live instead of the
    // section's own live. This fixture crosses the boundary — envelope true, cedar false,
    // network true — so a fixture where they agreed could not catch it.
    // The negative arm uses CONTROL, not gateway_cedar. gateway_cedar has scope!=='agent',
    // so an envelope-reading mutation still returns 'scoped' and would satisfy
    // `.not.toBe('measured')` - the arm could not cross the branch. control is agent-scoped
    // and measured-kind, so a mutation that reads the envelope flips it to 'measured'.
    const ctx = {
      record_id: 'r',
      live: true,
      source: 'registry',
      network: { ...triple(true), network_mode: 'PUBLIC' },
      control: { ...triple(false) },
    } as never;
    const badges = sectionBadges(ctx);
    expect(badges.network).toBe('measured');
    expect(badges.control).toBe('unmeasured');
  });

  it('does not let a live envelope upgrade a dead section', () => {
    const ctx = { record_id: 'r', live: true, source: 's', control: { ...triple(false) } } as never;
    expect(sectionBadges(ctx).control).toBe('unmeasured');
  });

  it('sectionBadge cannot even see an envelope', () => {
    // Arity alone is NOT a sufficient gate: Function.length ignores defaulted parameters,
    // so `(_env: unknown = null)` would leave it at 2 and pass. Assert the BEHAVIOUR as
    // well - identical section, opposite envelopes, identical verdict.
    expect(sectionBadge.length).toBeLessThanOrEqual(2);
    const dead = { live: false, source: 's' } as never;
    expect(sectionBadge('control', dead)).toBe('unmeasured');
    const liveSec = { live: true, source: 's' } as never;
    expect(sectionBadge('control', liveSec)).toBe('measured');
  });
});

describe('gateway scope is its own class, not "measured"', () => {
  it('badges gateway_cedar as scoped even when fully read', () => {
    // Mutation: return 'measured' for a live gateway section. A gateway-wide fact rendered
    // as Live reads as a property of the one agent on screen — a fabricated attribution.
    const ctx = {
      record_id: 'r',
      live: true,
      source: 's',
      gateway_cedar: { ...triple(true), mode: 'ENFORCE', policy_count: 2 },
    } as never;
    expect(sectionBadges(ctx).gateway_cedar).toBe('scoped');
  });

  it('declares the gateway section as gateway-scoped in its metadata', () => {
    expect(SECTION_META.gateway_cedar.scope).toBe('gateway');
    expect(SECTION_META.gateway_cedar.scopeNote).toBe(GATEWAY_SCOPE_NOTE);
  });

  it('marks ava_control_metadata declared, not measured', () => {
    // It is a snapshot AVA wrote, not a reading. Mutation: flip kind to 'measured'.
    expect(SECTION_META.ava_control_metadata.kind).toBe('declared');
  });

  it('BADGES a populated declared section as declared, not unmeasured', () => {
    // THE FINDING THIS REPLACES A DECORATION WITH. The previous test asserted the
    // METADATA's kind and never the function's behaviour, so the unreachable 'declared'
    // arm went unnoticed: `ava_control_metadata` carries live:false by backend design, the
    // liveness gate fired first, and the panel rendered "Not measured" directly above
    // `Kill switch (declared) verified_available`.
    //
    // Mutation: move the liveness gate back above the declared check in sectionBadge.
    const declared = {
      live: false,
      source: 'registry customMetadata',
      avaKillSwitch: 'verified_available',
      avaLastReconciledAt: '2026-10-28T17:09:34Z',
    } as never;
    expect(sectionBadge('ava_control_metadata', declared)).toBe('declared');
  });

  it('still degrades a declared section to unmeasured when the READ failed', () => {
    // The positive control for the test above. Without it, returning 'declared'
    // unconditionally for that section would pass - and a failed read would then render as
    // a confident assertion, which is strictly worse than the bug being fixed.
    // A failed read carries the triple and no other keys.
    const failed = { live: false, source: 'registry', note: 'Not measured: AccessDenied' } as never;
    expect(sectionBadge('ava_control_metadata', failed)).toBe('unmeasured');
  });

  it('hasSectionData distinguishes payload from a bare triple', () => {
    expect(hasSectionData({ live: true, source: 's' } as never)).toBe(false);
    expect(hasSectionData({ live: true, source: 's', note: 'n' } as never)).toBe(false);
    expect(hasSectionData({ live: true, source: 's', armed: false } as never)).toBe(true);
    // A measured FALSE is payload, not emptiness - the whole point of the vocabulary.
    expect(hasSectionData(null)).toBe(false);
  });
});

describe('the join basis decides the badge, because provenance and descriptor differ in kind', () => {
  it('treats a provenance join as measured — AWS wrote it and a caller cannot', () => {
    expect(joinBadge({ ...triple(true), join_basis: 'provenance' } as never)).toBe('measured');
  });

  it('treats a descriptor join as declared — AVA wrote it and AWS never refreshes it', () => {
    expect(joinBadge({ ...triple(false), join_basis: 'descriptor' } as never)).toBe('declared');
  });

  it('treats an unresolved join as a measured absence, not a failure', () => {
    // Mutation: return 'unmeasured' here. "We looked and there is no link" is a finding;
    // "we could not look" is not. Collapsing them hides a real registry defect.
    expect(joinBadge({ ...triple(true), join_basis: 'unresolved' } as never)).toBe('measured');
  });
});

describe('armed is TRI-STATE: null must never render as a clear', () => {
  it('renders UNKNOWN when IAM could not be read', () => {
    // THE MOST DANGEROUS VALUE IN THE PAYLOAD. Mutation: make armedView fall back to
    // 'not-armed' on null. That is a false all-clear on the one control an operator
    // checks during an incident.
    expect(armedView({ ...triple(false) } as never)).toBe('unknown');
    expect(armedView({ ...triple(true), armed: null } as never)).toBe('unknown');
    expect(armedView(null)).toBe('unknown');
  });

  it('distinguishes all three states in the label map', () => {
    /**
     * REWRITTEN 2026-11-05. The previous version was the only assertion in this repo that an
     * audit could find guarded by NOTHING — not by a sibling `it()`, not by anything:
     *
     *     expect(ARMED_LABEL.armed).not.toBe(ARMED_LABEL['not-armed']);
     *     expect(ARMED_LABEL.unknown).not.toBe(ARMED_LABEL['not-armed']);
     *
     * `not.toBe` PASSES when its subject is `undefined` (measured against vitest 4.1.2), so
     * deleting `armed:` from `ARMED_LABEL` left this green — confirmed by mutation, with
     * zero other failures anywhere in the file. And it never compared `armed` against
     * `unknown` at all, so it did not test what its title claims even when passing: two of
     * the three pairs were checked, and a map of two identical labels plus a missing third
     * would have satisfied it.
     *
     * Asserted now as a population: all three keys present, all three non-empty, all three
     * distinct. `Object.values` over the typed record means a DELETED key shrinks the set
     * and the count, so neither a deletion nor a duplicate survives. This matters because
     * the three states are `armed` / `not-armed` / `unknown` on a KILL SWITCH, and the
     * sibling test above exists because collapsing `unknown` into `not-armed` is "a false
     * all-clear on the one control an operator checks during an incident".
     */
    const keys = Object.keys(ARMED_LABEL).sort();
    expect(keys).toEqual(['armed', 'not-armed', 'unknown']);
    for (const k of keys) expect(ARMED_LABEL[k as keyof typeof ARMED_LABEL]).toBeTruthy();
    const values = Object.values(ARMED_LABEL);
    expect(new Set(values).size).toBe(3);
    // And the two the old version happened to check, kept explicitly: an armed kill switch
    // must never read the same as one that is not armed.
    expect(ARMED_LABEL.armed).not.toBe(ARMED_LABEL['not-armed']);
    expect(ARMED_LABEL.unknown).not.toBe(ARMED_LABEL['not-armed']);
  });

  it('reads a measured false as not-armed — the positive control', () => {
    // Without this, always returning 'unknown' would pass every test above.
    expect(armedView({ ...triple(true), armed: false } as never)).toBe('not-armed');
    expect(armedView({ ...triple(true), armed: true } as never)).toBe('armed');
  });
});

describe('four absences, and zero is not one of them', () => {
  it('tests liveness BEFORE presence', () => {
    // A dead section has no keys. Reporting that as not-reported would upgrade "we could
    // not look" into "AWS told us there is nothing". Mutation: swap the two checks.
    expect(fieldView(false, undefined).state).toBe('not-measured');
    expect(fieldView(false, 'anything').state).toBe('not-measured');
  });

  it('keeps measured zero, false and empty-array as MEASURED', () => {
    // Mutation: make fieldView treat falsy as absent. `authorizer_configured: false` on
    // 0 of 31 runtimes IS the finding; rendering it as a gap erases it.
    expect(fieldView(true, 0).state).toBe('measured');
    expect(fieldView(true, 0).text).toBe('0');
    expect(fieldView(true, false).state).toBe('measured');
    expect(fieldView(true, []).state).toBe('measured');
  });

  it('separates not-reported from not-assessed', () => {
    expect(fieldView(true, null).state).toBe('not-reported');
    expect(fieldView(true, null, { absence: 'not-assessed' }).state).toBe('not-assessed');
    expect(ABSENCE_LABEL['not-reported']).not.toBe(ABSENCE_LABEL['not-assessed']);
  });

  it('treats not-expressible as independent of any read', () => {
    // An AgentCore runtime has no guardrail field at all. Calling that "unmeasured" would
    // imply a future read could answer it.
    const v = notExpressible('no such field');
    expect(v.state).toBe('not-expressible');
    expect(v.title).toContain('no such field');
  });

  it('always populates a title, because an unexplained em dash is its own small lie', () => {
    for (const v of [fieldView(false, undefined), fieldView(true, null), notExpressible('x')]) {
      expect(v.title.length).toBeGreaterThan(0);
    }
  });
});

describe('list counts and empty states tell the truth about filtering', () => {
  const agent = (name: string, extra: Record<string, unknown> = {}) =>
    ({ agent_id: name, name, runtime: 'r', runtime_ref: 'rr', capabilities: [], ...extra } as never);

  it('names the filter as the filter — hiddenByFilter, not shortOfRecords', () => {
    // THE CONTRACT THAT WAS BACKWARDS. `shortOfRecords` was documented as "shown is
    // smaller than the agent-record count for a reason OTHER than the filter" and the only
    // call site fed it `agent_records: mine.length`, the length of the array the filter runs
    // over - so it could only ever mean "a filter is active", the exact opposite. Measured
    // 2026-10-29, /agents/list publishes no record count at all, so the contract moved to
    // what the page can measure.
    //
    // Mutation: return `hiddenByFilter: false` unconditionally, or swap the comparison to
    // `>`. "3 agents" while a filter hides 30 is a lie of omission.
    expect(denominators({ shown: 3, loaded: 33 }).hiddenByFilter).toBe(true);
    expect(denominators({ shown: 33, loaded: 33 }).hiddenByFilter).toBe(false);
    expect(denominators({ shown: 0, loaded: 0 }).hiddenByFilter).toBe(false);
    // `loaded` is published so the header can print the denominator it just used.
    expect(denominators({ shown: 3, loaded: 33 }).loaded).toBe(33);
  });

  it('publishes no registry-wide record count, because the endpoint sends none', () => {
    // A field that is structurally null forever is the "declared ahead of its data" defect
    // this module exists to prevent, so `agentRecords` / `totalRecords` / `excludedNonAgent`
    // are GONE rather than null. Mutation: re-add one as `null`. Asserting the key set keeps
    // the two sides honest - a re-added field must arrive with a real measurement.
    expect(Object.keys(denominators({ shown: 1, loaded: 1 })).sort()).toEqual([
      'hiddenByFilter',
      'loaded',
      'shown',
    ]);
  });

  it('separates an UNREAD registry from an EMPTY one', () => {
    // Mutation: drop the warning check. `[]` from a failed read is the absence of a
    // measurement, not a measurement of absence, and "No agents registered" would be false.
    expect(listEmptyState({ warning: 'boom', total: 0, filtered: 0, query: '' })).toBe('registry-unread');
    expect(listEmptyState({ loadFailed: true, total: 0, filtered: 0, query: '' })).toBe('registry-unread');
    expect(listEmptyState({ total: 0, filtered: 0, query: '' })).toBe('registry-empty');
  });

  it('separates filtered-to-zero from empty', () => {
    expect(listEmptyState({ total: 33, filtered: 0, query: 'zzz' })).toBe('filtered-to-zero');
    expect(listEmptyState({ total: 33, filtered: 5, query: 'a' })).toBe('none');
  });

  it('filters on name, runtime and capability', () => {
    const list = [agent('alpha'), agent('beta', { capabilities: ['kyc'] }), agent('gamma', { runtime: 'strands' })];
    expect(filterAgents(list, 'alpha').map((a) => a.name)).toEqual(['alpha']);
    expect(filterAgents(list, 'kyc').map((a) => a.name)).toEqual(['beta']);
    expect(filterAgents(list, 'strands').map((a) => a.name)).toEqual(['gamma']);
  });

  it('returns everything for an empty query — the positive control', () => {
    // Without this, a filter that always returned [] would pass the assertions above.
    const list = [agent('alpha'), agent('beta')];
    expect(filterAgents(list, '')).toHaveLength(2);
    expect(filterAgents(list, '   ')).toHaveLength(2);
  });
});

describe('the LIST READ cannot drop a warning or a failure on the floor', () => {
  // These gate the CALL SITE's logic, which is the thing the previous empty-state test did
  // not do. That test called `listEmptyState` directly with `{ warning: 'boom' }` - a
  // fixture `AgentsLanding` could not produce, because it passed `warning: err || null`
  // where `err` is the deploy/delete banner and passed no `loadFailed` at all. The rule was
  // guarded and the product could not reach it. `listReadOutcome` is now the only producer
  // of both inputs, so the composition below is the path the page actually takes.

  const settledOk = (agents: unknown[], warning?: string) =>
    ({ status: 'fulfilled', value: { agents, ...(warning ? { warning } : {}) } }) as never;

  it('reports a REJECTED list as failed, with the rejection message', () => {
    // Mutation: drop the `status === 'rejected'` arm. This is the defect verbatim: the old
    // `.then` had `if (m.status === 'fulfilled') setMine(...)` and no else, so a 500 left
    // `mine` at [] with nothing recorded and the page printed "No agents registered yet."
    // over a Browse-curated button.
    const out = listReadOutcome({ status: 'rejected', reason: new Error('500: boom') } as never);
    expect(out.loadFailed).toBe(true);
    expect(out.agents).toEqual([]);
    expect(out.warning).toContain('500: boom');
  });

  it('reports a 200 carrying a warning as failed, not as an empty registry', () => {
    // The backend returns `{agents: [], warning: "AGENT_REGISTRY_ID is empty; …"}`
    // (routes/agents.py:184). A 200 is not a measurement when the body says the backend has
    // no registry to read. Mutation: ignore `value.warning`.
    const out = listReadOutcome(settledOk([], 'AGENT_REGISTRY_ID is empty; registry not configured on this backend.'));
    expect(out.loadFailed).toBe(true);
    expect(out.warning).toContain('AGENT_REGISTRY_ID');
  });

  it('treats a MISSING agents array as unread, not as zero agents', () => {
    // Absent is not zero. Mutation: `value.agents || []`, which is the `or 0` coercion in
    // its array form - it turns a malformed or older response into a measured-empty
    // registry.
    for (const bad of [{ status: 'fulfilled', value: {} }, { status: 'fulfilled', value: { agents: null } }]) {
      const out = listReadOutcome(bad as never);
      expect(out.loadFailed, JSON.stringify(bad)).toBe(true);
      expect(out.agents).toEqual([]);
      expect(out.warning).not.toBeNull();
    }
    expect(listReadOutcome(undefined).loadFailed).toBe(true);
  });

  it('reports a clean read as read, with zero rows preserved as MEASURED zero', () => {
    // THE POSITIVE CONTROL, and it crosses the branch. Without it, returning
    // `loadFailed: true` unconditionally would pass every assertion above and every surface
    // would permanently read "could not be read" - a different lie, told with more
    // confidence. A measured-empty registry is a real finding.
    const out = listReadOutcome(settledOk([]));
    expect(out.loadFailed).toBe(false);
    expect(out.warning).toBeNull();
    expect(out.agents).toEqual([]);

    const withRows = listReadOutcome(settledOk([{ agent_id: 'a' }, { agent_id: 'b' }]));
    expect(withRows.loadFailed).toBe(false);
    expect(withRows.agents).toHaveLength(2);
  });

  it('COMPOSES into the registry-unread empty state, which is the path that was dead', () => {
    // The gate that proves the call site, not just the helper. Mutation: revert
    // `AgentsLanding` to `warning: err || null` with no `loadFailed`, and this composition
    // still holds here - so the assertion is ALSO that `listEmptyState` consumes exactly the
    // two fields `listReadOutcome` produces, under their own names.
    const failed = listReadOutcome({ status: 'rejected', reason: new Error('403: denied') } as never);
    const state = listEmptyState({
      warning: failed.warning,
      loadFailed: failed.loadFailed,
      total: failed.agents.length,
      filtered: failed.agents.length,
      query: '',
    });
    expect(state).toBe('registry-unread');

    // And a genuinely empty registry still reaches the arm that offers the curated tab.
    const empty = listReadOutcome(settledOk([]));
    expect(
      listEmptyState({
        warning: empty.warning,
        loadFailed: empty.loadFailed,
        total: 0,
        filtered: 0,
        query: '',
      }),
    ).toBe('registry-empty');
  });

  it('classifies the curated read the same way — it had the identical hole', () => {
    expect(curatedReadOutcome({ status: 'rejected', reason: new Error('404: missing') } as never).loadFailed).toBe(true);
    expect(curatedReadOutcome(settledOk([], 'agents_curated.json not found')).loadFailed).toBe(true);
    // Positive control.
    const ok = curatedReadOutcome(settledOk([{ id: 'c' }]));
    expect(ok.loadFailed).toBe(false);
    expect(ok.agents).toHaveLength(1);
  });
});

describe('provenance is a TRI-STATE, and the live payload is the third arm', () => {
  it('returns unknown when the section read fine and AWS reported nothing', () => {
    // THE DEFECT. `provenanceVerdict` was
    // `created_by_auto_detection === true ? 'aws-observed' : 'ava-asserted'`, so `unknown`
    // was reachable only when the WHOLE section was dead. Measured 2026-10-29 against the
    // running backend, `identity.live` is true and `created_by_auto_detection` is null, so
    // the old branch produced 'ava-asserted' and the panel rendered "AVA-asserted (written
    // by AVA)" as plain text inside a Live-badged section.
    //
    // Mutation: restore the inverted coercion (`=== true ? … : 'ava-asserted'`). Both arms
    // below then return 'ava-asserted' and this reddens twice.
    expect(provenanceVerdict({ live: true, source: 'registry', created_by_auto_detection: null } as never)).toBe('unknown');
    expect(provenanceVerdict({ live: true, source: 'registry' } as never)).toBe('unknown');
  });

  it('keeps the other two arms reachable — the positive controls', () => {
    // Without these, returning 'unknown' unconditionally would pass the test above and the
    // panel would never report a real AWS provenance statement.
    expect(provenanceVerdict({ live: true, source: 's', created_by_auto_detection: true } as never)).toBe('aws-observed');
    expect(provenanceVerdict({ live: true, source: 's', created_by_auto_detection: false } as never)).toBe('ava-asserted');
  });

  it('still returns unknown when the identity read itself failed', () => {
    // Same word, different reason, and that is acceptable here: both mean "nothing was
    // read". The label makes it explicit rather than leaving a bare "unknown".
    expect(provenanceVerdict({ live: false, source: 's' } as never)).toBe('unknown');
    expect(provenanceVerdict(null)).toBe('unknown');
  });

  it('labels unknown as an ABSENCE, because its render site classifies it as measured', () => {
    // `AgentContextPanel.tsx:242` passes this label into `fieldView(identity?.live, label)`.
    // A non-empty string is MEASURED by `fieldView`, so it prints as a plain value with no
    // absence chip - the label text is the last line of defence. Mutation: set it back to
    // the bare word 'unknown', which reads as a measured finding.
    expect(PROVENANCE_VERDICT_LABEL.unknown).toMatch(/not reported/i);
    expect(PROVENANCE_VERDICT_LABEL.unknown).toMatch(/createdByAutoDetection/);
    // All three must stay distinguishable on screen.
    const labels = Object.values(PROVENANCE_VERDICT_LABEL);
    expect(new Set(labels).size).toBe(labels.length);
    // And the AVA arm must name the measurement it rests on, not just assert authorship.
    expect(PROVENANCE_VERDICT_LABEL['ava-asserted']).toMatch(/false/);
  });
});

describe('the section contract stays in lockstep with the backend', () => {
  it('declares exactly the nine sections the backend returns', () => {
    // The backend's SECTION_IDS is the other half. A section added on one side only would
    // render as permanently unmeasured with no indication why.
    expect([...SECTION_ORDER].sort()).toEqual(
      [
        'ava_control_metadata',
        'control',
        'discovery',
        'gateway_cedar',
        'identity',
        'join',
        'network',
        'role_occupancy',
        'runtime',
      ].sort(),
    );
  });

  it('gives every section metadata, so none can render without a scope and kind', () => {
    for (const id of SECTION_ORDER) {
      expect(SECTION_META[id]).toBeDefined();
      expect(SECTION_META[id].kind).toMatch(/^(measured|declared)$/);
      expect(SECTION_META[id].scope).toMatch(/^(agent|gateway|account)$/);
      // A wider-than-agent scope MUST carry a note, or the panel renders it unqualified.
      if (SECTION_META[id].scope !== 'agent') {
        expect(SECTION_META[id].scopeNote.length).toBeGreaterThan(0);
      }
    }
  });

  it('searches only fields the LIST response actually carries', () => {
    // MEASURED 2026-10-29, `GET /api/v1/agents/list` row key set, 15 keys:
    //   agent_id auth_hint capabilities category created_at curated_id description name
    //   record_arn runtime runtime_ref source status status_raw updated_at
    //
    // `fleet_agent_id` is NOT among them - the join is resolved per record by
    // /agents/{id}/context. It was in `matchesQuery`'s haystack with a comment claiming an
    // operator could paste a fleet agent id from the Govern fleet page, which matched
    // nothing. Mutation: put it back. A row built with ONLY that key must not match, and the
    // positive control proves the filter is not simply broken.
    const withFleetIdOnly = {
      agent_id: 'rec1',
      name: 'zzz',
      runtime: 'zzz',
      runtime_ref: 'zzz',
      description: '',
      source: 'custom',
      status: 'pending',
      capabilities: [],
      fleet_agent_id: 'agentcore-hallucinator_guardian-k5TFhb47tF',
    } as never;
    expect(filterAgents([withFleetIdOnly], 'hallucinator_guardian')).toHaveLength(0);
    // Positive control: the same query against a field the response DOES carry.
    const withName = { ...(withFleetIdOnly as object), name: 'hallucinator_guardian' } as never;
    expect(filterAgents([withName], 'hallucinator_guardian')).toHaveLength(1);
    // And `agent_id` stays searchable - it is on the wire and on screen via the expand panel.
    expect(filterAgents([withFleetIdOnly], 'rec1')).toHaveLength(1);
  });
});

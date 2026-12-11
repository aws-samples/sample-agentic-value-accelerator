/**
 * THE PERCENTAGE THAT COULD ONLY BE 100%, AND THE EMPTY ARRAY THAT CLAIMED TO BE ZERO.
 *
 * Two defect classes on `/govern/data`, both of them structural rather than arithmetic —
 * no input could have made either surface tell the truth.
 *
 *   1. GUARDRAIL DENOMINATOR. `useDataGovernance` filtered `status !== 'deleted'` out of
 *      the template list in the LOADER, before anything counted it, and `summary` then
 *      derived both sides of the ratio from that one pruned array:
 *      `totalGuardrails: guardrails.length` next to `activeGuardrails: active.length`.
 *      Every surviving template in the account is `active`, so the two were the same
 *      number and the landing page rendered "GUARDRAILS ACTIVE 7 · 7 total configured"
 *      and "Active Guardrails 100%" under a Live badge. Authoritative at the time of the
 *      fix: 11 configured, 7 active, 4 deleted — 64%. Two sibling pages
 *      (`/govern/data/quality`, `/govern/data/readiness`) read the unfiltered list and
 *      already said "7 / 11", so the page disagreed with the rest of its own module.
 *      A second mechanism reinforced it: the tile's denominator was
 *      `totalGuardrails || activeGuardrails`, which forces the ratio to 1 even when the
 *      real denominator is 0.
 *
 *   2. USE-CASE GATE. `/govern/data/ontology` and `/govern/data/taxonomy` branched on
 *      `useCaseRequirements.length === 0` alone and rendered "No use cases registered"
 *      with a "Create Use Case" call-to-action under an ungated green `LiveDataBadge`.
 *      The hook substitutes `[]` when the `prioritizationApi` read rejects, so a failed
 *      read was published as a measured empty register — while `/govern/data/glossary`,
 *      reading the IDENTICAL `useCaseRequirements`, rendered "USE CASES 10". One array,
 *      two pages, opposite claims, settled by who lost the race.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies cannot
 * be rendered. Both decisions are extracted into pure functions precisely so the rules are
 * verifiable — the established pattern in this module.
 */

import { describe, it, expect } from 'vitest';
import {
  summariseGuardrailCounts,
  useCasePanelState,
} from '../components/govern/data/useDataGovernance';
import type { GuardrailStatus } from '../types';

// The shape `summariseGuardrailCounts` actually reads. Spelled as a local helper so these
// cases stay readable and no test accidentally depends on the rest of GuardrailTemplate.
// Typed to the real `GuardrailStatus` union so a status this module does not actually
// produce cannot be asserted against.
const t = (status: GuardrailStatus) => ({ status });

/** The account as measured against the running backend when this defect was found. */
const AUTHORITATIVE = [
  ...Array.from({ length: 7 }, () => t('active')),
  ...Array.from({ length: 4 }, () => t('deleted')),
];

describe('summariseGuardrailCounts — the denominator is the CONFIGURED estate', () => {
  it('reproduces the authoritative account: 7 active of 11 configured = 64%, not 100%', () => {
    const c = summariseGuardrailCounts(AUTHORITATIVE);
    expect(c.configured).toBe(11);
    expect(c.active).toBe(7);
    expect(c.deleted).toBe(4);
    expect(c.activePct).toBe(64);
  });

  it('counts deleted templates in the denominator — the regression that made this 100%', () => {
    // THE defect, stated as an assertion: if `configured` is ever computed off a list
    // that has already had deleted templates removed, it equals `active` and the
    // percentage is pinned at 100. These must not be equal for this input.
    const c = summariseGuardrailCounts(AUTHORITATIVE);
    expect(c.configured).not.toBe(c.active);
    expect(c.configured).toBeGreaterThan(c.active);
    expect(c.activePct).not.toBe(100);
  });

  it('is not fooled by pre-filtering: the caller passing a pruned list is the bug', () => {
    // Documents the contract. Handed an already-filtered array the function can only
    // report 100% — which is exactly why the UNFILTERED list must reach it. The loader
    // now keeps both arrays for this reason.
    const prefiltered = AUTHORITATIVE.filter(g => g.status !== 'deleted');
    expect(summariseGuardrailCounts(prefiltered).activePct).toBe(100);
    // ...and the unfiltered list does not agree, which is the whole point.
    expect(summariseGuardrailCounts(AUTHORITATIVE).activePct).toBe(64);
  });

  it('only `active` counts toward the numerator — other lifecycle states are not active', () => {
    const c = summariseGuardrailCounts([
      t('active'), t('active'),
      t('deleted'),
      t('creating'), t('draft'), t('failed'),
    ]);
    expect(c.configured).toBe(6);
    expect(c.active).toBe(2);
    expect(c.deleted).toBe(1);
    // 2/6 — the three non-active, non-deleted templates stay in the denominator because
    // they ARE configured, but they are not enforcing anything.
    expect(c.activePct).toBe(33);
  });

  it('reaches a genuine 100% only when every configured template is active', () => {
    const c = summariseGuardrailCounts([t('active'), t('active'), t('active')]);
    expect(c.activePct).toBe(100);
    expect(c.deleted).toBe(0);
  });

  it('reports 0% when templates are configured but none are active', () => {
    // Distinct from the empty case below: there IS a denominator here, so 0% is a real
    // measurement of coverage and must not collapse to null.
    const c = summariseGuardrailCounts([t('deleted'), t('deleted')]);
    expect(c.configured).toBe(2);
    expect(c.active).toBe(0);
    expect(c.activePct).toBe(0);
  });

  it('returns null, not 0, for an empty estate — no denominator is not 0% coverage', () => {
    const c = summariseGuardrailCounts([]);
    expect(c.configured).toBe(0);
    expect(c.active).toBe(0);
    expect(c.activePct).toBeNull();
    // `toBeNull`, not a falsy check: `0` is falsy too, and rendering a rose "0%" for an
    // account with no guardrails configured is the opposite failure — a measured-sounding
    // coverage failure invented from an absent population.
    expect(c.activePct).not.toBe(0);
  });

  it('never exceeds 100% and never goes negative', () => {
    for (const list of [AUTHORITATIVE, [t('active')], [t('deleted')], []]) {
      const pct = summariseGuardrailCounts(list).activePct;
      if (pct !== null) {
        expect(pct).toBeGreaterThanOrEqual(0);
        expect(pct).toBeLessThanOrEqual(100);
      }
    }
  });

  it('keeps the three populations consistent: active + deleted never exceeds configured', () => {
    const c = summariseGuardrailCounts(AUTHORITATIVE);
    expect(c.active + c.deleted).toBeLessThanOrEqual(c.configured);
  });
});

describe('useCasePanelState — a failed read is never a measured zero', () => {
  // Signature is (loading, useCasesLoaded, useCaseCount).

  it('calls an unresolved feed unreadable, whatever the row count says', () => {
    // The resolve flag is checked before the count. When the read never answered, `[]` is
    // not evidence of anything and the count carries no information.
    expect(useCasePanelState(false, false, 0)).toBe('unreadable');
  });

  it('stays unreadable even if a stale non-zero count is still in state', () => {
    // Guards the ordering specifically: a `count > 0` test placed before the flag would
    // return 'rows' here and badge stale rows as live.
    expect(useCasePanelState(false, false, 10)).toBe('unreadable');
  });

  it('distinguishes the measured empty register from the failed read', () => {
    // Identical row count, opposite findings. This pair IS the defect: before the gate,
    // both of these rendered "No use cases registered" under a green Live badge.
    expect(useCasePanelState(false, true, 0)).toBe('empty');
    expect(useCasePanelState(false, false, 0)).toBe('unreadable');
    expect(useCasePanelState(false, true, 0)).not.toBe(useCasePanelState(false, false, 0));
  });

  it('reports rows when the feed resolved with use cases', () => {
    // 10 is what `/api/v1/prioritization` returns for this account, and what
    // `/govern/data/glossary` was already showing while the other two pages claimed zero.
    expect(useCasePanelState(false, true, 10)).toBe('rows');
    expect(useCasePanelState(false, true, 1)).toBe('rows');
  });

  it('only ever claims "empty" when the read actually resolved', () => {
    // The invariant the two pages depend on: "No use cases registered" — and its
    // "Create Use Case" call-to-action — is reachable from no state in which the feed
    // failed. Exhaustive over the flag for a representative set of counts.
    for (const count of [0, 1, 10, 500]) {
      expect(useCasePanelState(false, false, count)).toBe('unreadable');
      expect(useCasePanelState(false, false, count)).not.toBe('empty');
    }
  });

  // ── loading is its own state, and this was a REAL regression caught in the browser ──
  //
  // The first version of this gate took only (useCasesLoaded, count). During the cold
  // load both are false/0, so `/govern/data/ontology` and `/govern/data/taxonomy`
  // rendered a confident "Could not read use cases" under a Demo badge for the whole
  // ~50s load — verified in a browser at t=0s. That traded a measured-zero lie for a
  // failure-that-had-not-happened lie. Hence the explicit third state.

  it('reports loading while the read is in flight, not unreadable', () => {
    expect(useCasePanelState(true, false, 0)).toBe('loading');
    expect(useCasePanelState(true, false, 0)).not.toBe('unreadable');
  });

  it('prefers loading over every other state — nothing is known yet', () => {
    // `loading` is checked first, so no combination of the later arguments can produce a
    // claim about the register while the read is still outstanding.
    for (const loaded of [true, false]) {
      for (const count of [0, 1, 10]) {
        expect(useCasePanelState(true, loaded, count)).toBe('loading');
      }
    }
  });

  it('keeps all four states reachable and mutually exclusive', () => {
    expect(useCasePanelState(true, false, 0)).toBe('loading');
    expect(useCasePanelState(false, false, 0)).toBe('unreadable');
    expect(useCasePanelState(false, true, 0)).toBe('empty');
    expect(useCasePanelState(false, true, 10)).toBe('rows');
    expect(new Set([
      useCasePanelState(true, false, 0),
      useCasePanelState(false, false, 0),
      useCasePanelState(false, true, 0),
      useCasePanelState(false, true, 10),
    ]).size).toBe(4);
  });
});

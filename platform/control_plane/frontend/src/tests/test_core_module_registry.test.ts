/**
 * The Core-module registry is the single source of truth for the "Core" badge.
 *
 * CONTEXT. Until 2026-10-31 `CORE_MODULES` was imported by no file, `isCoreMModule` (sic)
 * had never been called, and `CoreBadge` took a free-text `pillar` prop — so 10 surfaces
 * across 3 non-core routes rendered "Core" while `GovernLanding` denied them the tier on
 * the same screen. The badge's own prop is now `module: CoreModuleId`, a key union, so a
 * wrong id is a COMPILE error and `tsc` is the real gate there.
 *
 * WHAT THIS FILE ADDS THAT `tsc` CANNOT. The type stops a bad id being passed; it does not
 * pin the CONTENTS of the registry. A tenth module silently added here, or a pillar
 * flipped, type-checks perfectly and changes what the product calls foundational — and the
 * "Core only" filter on the landing page reads straight off this map. So the membership
 * and the pillar split are asserted explicitly.
 */

import { describe, expect, it } from 'vitest';

import {
  CORE_MODULES,
  getModulePillar,
  isCoreModule,
} from '../components/govern/CoreBadge';

/** The nine, as the product documents them. Changing this list is a product decision. */
const EXPECTED: Record<string, 'see' | 'govern' | 'show'> = {
  'command-center': 'see',
  agents: 'see',
  fleet: 'see',
  models: 'see',
  finops: 'see',
  compliance: 'govern',
  'prompt-governance': 'govern',
  audit: 'show',
  data: 'show',
  // TENTH MEMBER, added 2026-11-25. GOVERN IT rather than See It: the See It surfaces
  // report what the estate IS, whereas the portfolio decides what may advance and
  // withholds the advance until a gate passes - it acts on the estate rather than
  // observing it, which is the same relationship `compliance` has to its controls. It is
  // also the spine the other Govern surfaces attach findings to.
  'use-case-portfolio': 'govern',
};

describe('CORE_MODULES', () => {
  it('has exactly ten members', () => {
    // A CARDINALITY PIN, and the only device available here: the registry bans a superset
    // by design, so there is no independent population to derive it from. Its whole value
    // is that adding or removing a module cannot happen without showing up in this diff -
    // which is what it just did for the tenth. Moving the number without moving EXPECTED
    // below would defeat it, so both change together or neither does.
    expect(Object.keys(CORE_MODULES)).toHaveLength(10);
  });

  it('matches the documented membership and pillar split exactly', () => {
    const actual = Object.fromEntries(
      Object.entries(CORE_MODULES).map(([id, v]) => [id, v.pillar]),
    );
    expect(actual).toEqual(EXPECTED);
  });

  it('splits 5 / 3 / 2 across See It, Govern It and Show It', () => {
    const counts = Object.values(CORE_MODULES).reduce<Record<string, number>>(
      (acc, v) => ({ ...acc, [v.pillar]: (acc[v.pillar] ?? 0) + 1 }),
      {},
    );
    expect(counts).toEqual({ see: 5, govern: 3, show: 2 });
  });

  it('marks every member isCore', () => {
    expect(Object.values(CORE_MODULES).every(v => v.isCore)).toBe(true);
  });
});

describe('isCoreModule', () => {
  it('accepts every registered module', () => {
    for (const id of Object.keys(EXPECTED)) expect(isCoreModule(id)).toBe(true);
  });

  it('rejects the routes that used to badge themselves Core', () => {
    // The three offenders, by the id `GovernLanding` knows them as. `reports` has no
    // GOV_ITEMS entry at all, which is why it is asserted alongside the other two.
    for (const id of ['euc', 'ai-ops', 'reports']) {
      expect(isCoreModule(id)).toBe(false);
      expect(getModulePillar(id)).toBeUndefined();
    }
  });

  it('rejects an unknown id without throwing', () => {
    expect(isCoreModule('')).toBe(false);
    expect(isCoreModule('not-a-module')).toBe(false);
  });

  it('does not treat inherited Object properties as modules', () => {
    // A REAL bug this caught on 2026-10-31: the guard was `id in CORE_MODULES`, and `in`
    // walks the prototype chain, so `'toString' in CORE_MODULES` is true and the guard
    // narrowed 'toString' to CoreModuleId. Asserting `getModulePillar` alone was NOT
    // enough to catch it — that returned undefined anyway, because `CORE_MODULES.toString`
    // is a function with no `.pillar`. Only asserting `isCoreModule` exposes it.
    for (const id of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', '__proto__']) {
      expect(isCoreModule(id)).toBe(false);
      expect(getModulePillar(id)).toBeUndefined();
    }
  });
});

describe('getModulePillar', () => {
  it('returns the registry pillar for a core module', () => {
    expect(getModulePillar('fleet')).toBe('see');
    expect(getModulePillar('compliance')).toBe('govern');
    expect(getModulePillar('audit')).toBe('show');
  });
});

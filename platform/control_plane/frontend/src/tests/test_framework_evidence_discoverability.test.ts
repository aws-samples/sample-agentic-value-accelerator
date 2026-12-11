/**
 * A framework with measured evidence must be FINDABLE, and the finding aid must count
 * only measured controls.
 *
 * THE DEFECT THIS EXISTS FOR, reported by the user on 2026-10-27: "why dont we see hkma
 * in the frameworks section on the compliance center".
 *
 * HKMA ART was not missing. All 15 tiles rendered and it showed 3/14 - the HIGHEST
 * assessed ratio of any framework in the product, 14 of its 20 controls. Three things
 * stacked up to hide it, and none of them was a bug on its own:
 *
 *   1. the grid sat behind a tab that was not the default (the page opened on Program
 *      Builder);
 *   2. HKMA is 15th of 15 in catalog order;
 *   3. its bounding box measured y=982 on a 1000px viewport, i.e. below the fold.
 *
 * So the best-evidenced framework was reachable only by scrolling a tab you had to know
 * to click. Nothing was broken, every number was right, and the information was
 * effectively absent. That is worth a gate precisely BECAUSE no existing gate could have
 * failed: tile count, control count and percentages were all correct.
 *
 * WHAT IS PINNED HERE, and why each would otherwise rot:
 *   - the default tab, because reverting it restores the original invisibility;
 *   - that the chip count is the MEASURED bucket only, because the seeded bucket is 735
 *     of 826 controls and folding it in would turn "6 carry measured controls" into "15"
 *     and reinstate the posture-shaped headline this module spent a day removing;
 *   - that a zero-evidence framework is EXCLUDED rather than shown with a 0.
 *
 * Catalog ORDER is deliberately not pinned. It was considered and declined as a fix: the
 * order belongs to the catalog, not to however much evidence happens to exist this week,
 * and a grid that reshuffles as attestations land is worse to demo against.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import {
  frameworksWithMeasuredEvidence,
} from '../components/govern/ComplianceCenter';
import { COMPLIANCE_CENTER_FRAMEWORKS } from '../components/govern/mockData';
import type { ComplianceFramework } from '../components/govern/mockData';

const SOURCE = readFileSync(
  join(__dirname, '..', 'components', 'govern', 'ComplianceCenter.tsx'),
  'utf-8'
);

/** Minimal framework fixture. `assessed` controls get a non-`not-started` status. */
function fw(id: string, assessed: number, unassessed: number): ComplianceFramework {
  const controls = [
    ...Array.from({ length: assessed }, (_, i) => ({
      id: `${id}-A${i}`,
      label: 'assessed',
      status: 'pass' as const,
    })),
    ...Array.from({ length: unassessed }, (_, i) => ({
      id: `${id}-U${i}`,
      label: 'unassessed',
      status: 'not-started' as const,
    })),
  ];
  return {
    id,
    name: id,
    shortName: id,
    categories: [{ name: 'cat', controls }],
  } as unknown as ComplianceFramework;
}

describe('the framework grid opens where the frameworks are', () => {
  it('defaults activeTab to the frameworks grid, not the program builder', () => {
    // RE-POINTED 2026-11-20, NOT RELAXED. The property is unchanged and still worth
    // pinning: the page must open on the framework grid, for the measured reason in this
    // file's header (HKMA ART reported as "missing" when it was merely behind a non-default
    // tab at y=982). Only the MECHANISM moved — the tab became url-addressable, so the
    // default now lives in `TAB_DEFAULT` instead of a `useState<TabId>('frameworks')` call.
    // Five deep links into this page were decorative until that change; see
    // `test_deep_links_resolve.test.ts`.
    //
    // Still anchored on a declaration rather than a loose substring: 'frameworks' appears
    // dozens of times in this file (tab ids, aria labels, prop names), so a bare
    // toContain("'frameworks'") would pass with the default reverted to 'program'.
    const match = SOURCE.match(/const TAB_DEFAULT:\s*TabId\s*=\s*'([a-z-]+)'/);
    expect(
      match,
      'the TAB_DEFAULT declaration could not be found - this gate has stopped covering it',
    ).toBeTruthy();
    expect(match![1]).toBe('frameworks');

    // And the default must be what an un-parameterised url resolves to, or "defaults to"
    // is a claim about a constant nobody reads. `resolveTab` returns it for a null param.
    expect(SOURCE).toMatch(/if \(!raw\) return TAB_DEFAULT;/);
    expect(SOURCE).toMatch(/const activeTab = resolveTab\(searchParams\.get\('tab'\)\);/);
  });

  it('renders a jump chip per evidenced framework, with a stable id', () => {
    expect(SOURCE).toContain('framework-jump-${fw.id}');
  });
});

describe('an unread bucket tally is not printed as a measured zero', () => {
  /**
   * Measured 2026-10-27: the page issues 45 `/govern/*` requests on load and the Vite dev
   * proxy is HTTP/1.1 (6 connections per host), so the per-framework attestation fan-out
   * resolves over ~12s. For that entire window the page badge read
   * `0 measured · 759 illustrative · 67 not assessed`, then flipped to `50 / 735 / 41`.
   *
   * Both were arithmetically correct. The first was an answer to a question nobody had
   * finished asking - an UNREAD value rendered as a MEASURED ZERO, which is the single
   * defect this module exists to remove. After the fix, a page load shows exactly ONE
   * badge state and never `0 measured`.
   *
   * Note what does NOT fix this, because I tried it first: deferring the slowest read on
   * the page (audit history, ~27.4s) left the settle time unchanged at 11.9s. The cost is
   * the fan-out, not any single request. The fix is to stop publishing a figure the page
   * does not have yet.
   */
  it('gates the bucket tally on the attestations loading flag', () => {
    // Anchored on the ternary's own shape. A bare toContain('attestationsLoading') would
    // pass if the flag were destructured and never used - which is exactly the state this
    // file was in before, since the hook already exposed `loading` and nothing consumed it.
    expect(
      /attestationsLoading\s*\n?\s*\?/.test(SOURCE),
      'the bucket tally is no longer conditional on attestationsLoading - an unread tally will print as 0 measured'
    ).toBe(true);
  });

  it('consumes the loading flag the hook already exposes', () => {
    expect(/loading:\s*attestationsLoading/.test(SOURCE)).toBe(true);
  });

  it('does not fetch the audit log until its panel is opened', () => {
    // The guard clause, not the call site: `governAuditApi.list()` still appears, so
    // matching on it proves nothing. This asserts the early-return that defers it.
    expect(
      /if\s*\(\s*!showAuditHistory\b/.test(SOURCE),
      'the audit-history read is firing on mount again - it is the slowest request on the page and its panel starts closed'
    ).toBe(true);
  });

  it('distinguishes an in-flight audit read from a measured-empty log', () => {
    // Three states, not a boolean. `auditLive === false` used to mean both "empty or
    // unreachable" and "nobody asked yet", and the panel rendered illustrative rows for
    // both.
    expect(SOURCE).toContain("'idle' | 'loading' | 'loaded' | 'failed'");
    expect(/auditState === 'loading'\s*\n?\s*\?\s*<PendingDataBadge/.test(SOURCE)).toBe(true);
  });
});

describe('frameworksWithMeasuredEvidence counts the measured bucket only', () => {
  it('excludes a framework with no assessed control rather than showing it as 0', () => {
    const out = frameworksWithMeasuredEvidence([fw('has', 3, 10), fw('none', 0, 20)]);
    expect(out.map(x => x.fw.id)).toEqual(['has']);
  });

  it('counts assessed controls, not total controls', () => {
    const out = frameworksWithMeasuredEvidence([fw('x', 4, 96)]);
    expect(out[0].assessed).toBe(4);
  });

  it('counts a framework whose every control is assessed', () => {
    const out = frameworksWithMeasuredEvidence([fw('all', 5, 0)]);
    expect(out[0].assessed).toBe(5);
  });

  it('returns an empty list when nothing is assessed anywhere', () => {
    // The caller must be able to say "none carry a measured control yet" rather than
    // rendering an empty rail that reads as a failed load.
    expect(frameworksWithMeasuredEvidence([fw('a', 0, 5), fw('b', 0, 5)])).toEqual([]);
  });

  it('the real catalog has every control not-started, so the list is empty pre-merge', () => {
    // This is the load-bearing assertion against the seeded bucket. mockData carries 826
    // controls all at 'not-started'; the 759 authored verdicts live in
    // seededControlStatuses.ts in a field no aggregate reads. If a seeded verdict ever
    // leaks back into `status`, THIS fails - and it fails loudly, because the count would
    // jump from 0 to most of the catalog.
    const out = frameworksWithMeasuredEvidence(
      COMPLIANCE_CENTER_FRAMEWORKS as unknown as ComplianceFramework[]
    );
    expect(
      out.map(x => `${x.fw.id}:${x.assessed}`),
      'a seeded verdict has reached `status` - the measured chip count is now counting illustrative data'
    ).toEqual([]);
  });
});

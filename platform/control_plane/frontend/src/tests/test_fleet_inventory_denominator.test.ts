/**
 * The "Not in Inventory" caption divided by the wrong denominator, and announced a
 * finding it could not support.
 *
 * TWO DEFECTS, both in one inline nested ternary in `FleetScaleView`'s JSX.
 *
 * 1. THE DENOMINATOR WAS `total`. The caption read `of ${total} · untagged`, which
 *    contradicts the backend's own field documentation: `inventory_unreadable` says in so
 *    many words that the three inventory counts are "FLOORS over `inventory_measured`,
 *    not over `total`". `total` includes the agents whose tags nobody could read, so
 *    dividing by it silently asserts that every agent in the fleet was looked at.
 *
 *    On the live reference estate the two numbers are EQUAL — 38 agents, 38 measured, 0
 *    unreadable — which is exactly why this survived: the wrong denominator only begins
 *    to lie once a tag read fails, and then it understates the untagged share.
 *
 * 2. IT ANNOUNCED "N broken ref" FROM A FAILED READ. The split between `inInventory` and
 *    `danglingUseCaseRefs` needs the use-case REGISTRY — a Tier 1 control-plane read in
 *    AVA's own region — while `notInInventory` needs only the Tier 2 resource tag. The
 *    registry read fails independently. Measured on the backend 2026-10-26 by pointing
 *    Tier 1 at a region with no prioritization table: `in_inventory` collapsed 30 → 0 and
 *    `dangling_use_case_refs` went 0 → 30, with `live` still true and
 *    `inventory_unreadable` still 0. Every one of those 30 agents was correctly tagged,
 *    so this caption would have published "30 broken ref" in a danger variant as a
 *    governance finding manufactured from a permission error.
 *
 * WHAT IS DELIBERATELY NOT CHANGED: the VALUE above this caption still uses `fmt`, not
 * `fmtOpt`. `not_in_inventory` is a non-nullable `int` on the server and a genuine
 * measured count, so an em-dash path there would be the defect rather than the fix.
 *
 * `inventorySubLabel` is exported and pure so these can be asserted at all — as an inline
 * ternary nothing could reach it without rendering the whole view, which is a large part
 * of why the denominator stayed wrong.
 */
import { describe, it, expect } from 'vitest';
import { inventorySubLabel } from '../components/govern/FleetScaleView';

/** The live reference estate, measured 2026-10-26: 38 agents, all attributed. */
const REFERENCE = {
  inInventory: 30,
  danglingUseCaseRefs: 0,
  inventoryUnreadable: 0,
  inventoryMeasured: 38,
  useCaseResolutionMeasured: true,
};

describe('inventorySubLabel — the denominator is the MEASURED agents, never the fleet', () => {
  it('divides by inventoryMeasured, not by total, when some agents are unreadable', () => {
    // 7 agents whose tags could not be read: measured 31, fleet 38. The caption must
    // never imply the 8 untagged are 8-of-38.
    const label = inventorySubLabel({
      ...REFERENCE,
      inInventory: 23,
      inventoryUnreadable: 7,
      inventoryMeasured: 31,
    });
    expect(label).toContain('31');
    expect(label).toContain('unreadable');
    // THE REGRESSION: the fleet total must not appear as the denominator.
    expect(label).not.toContain('38');
  });

  it('names the unreadable count so the figure above it reads as a floor', () => {
    expect(
      inventorySubLabel({ ...REFERENCE, inventoryUnreadable: 7, inventoryMeasured: 31 }),
    ).toBe('of 31 measured · 7 unreadable');
  });

  it('a measured zero unreadable count adds no caveat at all', () => {
    // 0 here is a MEASURED zero — every agent's attribution was established, which is a
    // stronger claim than the field being absent. It must not render as a caveat, and a
    // truthiness check on `inventoryUnreadable` would be correct here only by accident.
    expect(inventorySubLabel(REFERENCE)).toBe('of 38 · untagged');
  });
});

describe('inventorySubLabel — a finding is never manufactured from a failed read', () => {
  it('suppresses "broken ref" when the use-case registry was unreadable', () => {
    // The exact measured state: registry down, so all 30 tagged agents resolve to
    // nothing and land in danglingUseCaseRefs. They are NOT broken references.
    const label = inventorySubLabel({
      inInventory: 0,
      danglingUseCaseRefs: 30,
      inventoryUnreadable: 0,
      inventoryMeasured: 38,
      useCaseResolutionMeasured: false,
    });
    expect(label).not.toContain('broken ref');
    expect(label).toContain('registry unreadable');
    expect(label).toContain('38');
  });

  it('still reports a REAL broken reference when the registry WAS read', () => {
    // The paired half. Suppressing the finding whenever it is inconvenient is the same
    // defect in the reassuring direction: a tag pointing at a use case nobody registered
    // is a genuine broken reference and has to survive.
    const label = inventorySubLabel({
      inInventory: 29,
      danglingUseCaseRefs: 1,
      inventoryUnreadable: 0,
      inventoryMeasured: 38,
      useCaseResolutionMeasured: true,
    });
    expect(label).toBe('shadow AI · 1 broken ref');
  });

  it('does not claim the registry is unreadable when no agent carries a tag', () => {
    // resolution unmeasured but nothing to resolve: there is no tagged agent whose
    // binding the registry would have settled, so the caveat would be noise. This is the
    // client-side synthetic-fleet path, where every agent is notInInventory.
    const label = inventorySubLabel({
      inInventory: 0,
      danglingUseCaseRefs: 0,
      inventoryUnreadable: 0,
      inventoryMeasured: 100,
      useCaseResolutionMeasured: false,
    });
    expect(label).toBe('of 100 · untagged');
    expect(label).not.toContain('registry');
  });
});

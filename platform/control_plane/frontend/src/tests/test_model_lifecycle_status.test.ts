/**
 * The model lifecycle bucket: silence must never render as health.
 *
 * WHY THIS TEST EXISTS AND WHY `tsc` COULD NOT BE THE GATE. The defect was written four
 * times independently - once in the backend parse and three times in the frontend - always
 * as `|| 'ACTIVE'` or `?? 'ACTIVE'` over a possibly-absent status. Making `lifecycle`
 * nullable in `AwsFoundationModel` stops the TYPE being wrong, but `x || 'ACTIVE'` is
 * perfectly valid TypeScript against `string | null`, so the typecheck cannot catch the
 * coercion coming back. Only an assertion about the VALUE can.
 *
 * The sharpest case is `isConfirmedActive` vs `!isDeprecated`. In `LiveModelInventory` the
 * badge used a two-way branch - LEGACY, else green "Active" - so a model AWS published no
 * lifecycle for was rendered as healthy. Two predicates exist precisely so a caller
 * wanting to assert health has to ask for health.
 */

import { describe, expect, it } from 'vitest';

import {
  isConfirmedActive,
  isDeprecated,
  lifecycleBucket,
  lifecycleLabel,
  lifecycleTally,
} from '../components/govern/modelLifecycleStatus';

describe('lifecycleBucket', () => {
  it('classifies a reported ACTIVE status as ACTIVE', () => {
    expect(lifecycleBucket('ACTIVE')).toBe('ACTIVE');
  });

  it('classifies a reported LEGACY status as LEGACY', () => {
    expect(lifecycleBucket('LEGACY')).toBe('LEGACY');
  });

  it('classifies an ABSENT status as UNREPORTED, never ACTIVE', () => {
    // THE regression. `null || 'ACTIVE'` is what this forbids.
    expect(lifecycleBucket(null)).toBe('UNREPORTED');
    expect(lifecycleBucket(undefined)).toBe('UNREPORTED');
  });

  it('classifies a blank or whitespace status as UNREPORTED', () => {
    expect(lifecycleBucket('')).toBe('UNREPORTED');
    expect(lifecycleBucket('   ')).toBe('UNREPORTED');
  });

  it('tolerates casing and surrounding whitespace on a real status', () => {
    expect(lifecycleBucket(' active ')).toBe('ACTIVE');
    expect(lifecycleBucket('Legacy')).toBe('LEGACY');
  });

  it('treats a status AWS has not used before as LEGACY rather than healthy', () => {
    // If AWS introduces a third deprecation state, passing it as fine is the dangerous
    // default - the whole point of this module.
    expect(lifecycleBucket('SUNSET')).toBe('LEGACY');
    expect(lifecycleBucket('END_OF_LIFE')).toBe('LEGACY');
  });
});

describe('isDeprecated and isConfirmedActive are not each others negation', () => {
  it('an unreported model is NOT deprecated', () => {
    expect(isDeprecated(null)).toBe(false);
  });

  it('an unreported model is ALSO not confirmed active', () => {
    // The pair of assertions that pins the bug: both predicates are false for unknown, so
    // `!isDeprecated(x)` cannot be used to drive a green badge.
    expect(isConfirmedActive(null)).toBe(false);
    expect(isDeprecated(null)).toBe(false);
  });

  it('is only confirmed active when AWS actually said ACTIVE', () => {
    expect(isConfirmedActive('ACTIVE')).toBe(true);
    expect(isConfirmedActive('LEGACY')).toBe(false);
    expect(isConfirmedActive('')).toBe(false);
  });

  it('is only deprecated when AWS said something other than ACTIVE', () => {
    expect(isDeprecated('LEGACY')).toBe(true);
    expect(isDeprecated('ACTIVE')).toBe(false);
  });
});

describe('lifecycleLabel', () => {
  it('never labels an unknown status as Active', () => {
    expect(lifecycleLabel(null)).toBe('Not reported');
    expect(lifecycleLabel(null)).not.toBe('Active');
  });

  it('labels the two reported states', () => {
    expect(lifecycleLabel('ACTIVE')).toBe('Active');
    expect(lifecycleLabel('LEGACY')).toBe('Legacy');
  });
});

describe('lifecycleTally', () => {
  it('keeps the three buckets summing to the catalog total', () => {
    // The structural property: no model may fall between the buckets, the same invariant
    // the compliance split relies on.
    const models = [
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'LEGACY' },
      { lifecycle: null },
      { lifecycle: '' },
    ];
    const tally = lifecycleTally(models);
    expect(tally).toEqual({ ACTIVE: 2, LEGACY: 1, UNREPORTED: 2 });
    expect(tally.ACTIVE + tally.LEGACY + tally.UNREPORTED).toBe(models.length);
  });

  it('does not inflate ACTIVE with models that published no status', () => {
    const tally = lifecycleTally([{ lifecycle: null }, { lifecycle: null }]);
    expect(tally.ACTIVE).toBe(0);
    expect(tally.UNREPORTED).toBe(2);
  });

  it('reports all-zero buckets for an empty catalog', () => {
    expect(lifecycleTally([])).toEqual({ ACTIVE: 0, LEGACY: 0, UNREPORTED: 0 });
  });

  it('matches the live catalog shape measured on 2026-10-31', () => {
    // us-east-1: 124 models, 116 ACTIVE, 8 LEGACY, 0 unreported. Pinned so the tally
    // is exercised against a real distribution and not only hand-made edge cases.
    const models = [
      ...Array.from({ length: 116 }, () => ({ lifecycle: 'ACTIVE' as string | null })),
      ...Array.from({ length: 8 }, () => ({ lifecycle: 'LEGACY' as string | null })),
    ];
    expect(lifecycleTally(models)).toEqual({ ACTIVE: 116, LEGACY: 8, UNREPORTED: 0 });
  });
});

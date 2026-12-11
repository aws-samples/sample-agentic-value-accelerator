/**
 * The Macie sensitivity chart's exclusions, pinned by VALUE.
 *
 * `tsc` cannot see `x || 0`, a flipped `!`, or a truthiness test standing in for a
 * null check — all three of which are the exact shape of the defects this file guards.
 * So every assertion here is on a returned string or on `null`, never on a type.
 *
 * The two findings these gates come from:
 *
 *   1. The backend published the findings-sweep bucket count under BOTH
 *      `buckets_analyzed` and `buckets_with_sensitive`, and omitted
 *      `verdict_states_measured` (which the contract defines as "there is no count at
 *      all"). The live response therefore said 2 analyzed / 2 sensitive / no count
 *      beside a coverage block saying 51 monitored, 5 sensitive, 46 with a verdict.
 *   2. Detections Macie reported with no `sensitiveData[].category` were defaulted into
 *      a grey "Other" slice — a classification nobody performed — instead of being
 *      excluded and counted.
 */

import { describe, it, expect } from 'vitest';

import {
  coverageExclusionSentence,
  occurrenceFloorSentence,
  sensitivityDisclosures,
  twoBucketCountsSentence,
  unclassifiedExclusionSentence,
  type MacieSensitivityFacts,
} from '../components/govern/data/macieSensitivityDisclosure';

/** A live response with nothing excluded — the baseline every case varies from. */
function facts(overrides: Partial<MacieSensitivityFacts> = {}): MacieSensitivityFacts {
  return {
    live: true,
    coverage: {
      buckets_total: 51,
      sensitive: 5,
      not_sensitive: 41,
      not_classified: 0,
      classification_error: 0,
    },
    buckets_analyzed: 46,
    verdict_states_measured: 2,
    buckets_with_findings: 2,
    buckets_with_findings_is_floor: false,
    detections_unclassified: 0,
    unclassified_types: [],
    detections_without_count: 0,
    ...overrides,
  };
}

describe('the two bucket counts are published side by side', () => {
  it('names both numbers and the fact that they answer different questions', () => {
    // THE DEFECT, at the surface: these two numbers are 2 and 46 and they are both
    // correct. Printing only the first, under the name of the second, is what shipped.
    const s = twoBucketCountsSentence(facts());
    expect(s).toBe(
      '2 buckets with findings · 46 with a Macie verdict. Different questions, different denominators.',
    );
  });

  it('calls the findings count a floor when the sweep was capped', () => {
    expect(twoBucketCountsSentence(facts({ buckets_with_findings_is_floor: true }))).toBe(
      '2 buckets with findings (a floor — the sweep was capped) · 46 with a Macie verdict. ' +
        'Different questions, different denominators.',
    );
  });

  it('calls the verdict count a floor when Macie reported only one verdict state', () => {
    expect(
      twoBucketCountsSentence(facts({ buckets_analyzed: 5, verdict_states_measured: 1 })),
    ).toBe(
      '2 buckets with findings · 5 with a Macie verdict (a floor — Macie reported one ' +
        'verdict state). Different questions, different denominators.',
    );
  });

  it('says UNKNOWN, not zero, when the verdict read did not answer', () => {
    const s = twoBucketCountsSentence(
      facts({ buckets_analyzed: null, verdict_states_measured: null, coverage: null }),
    );
    expect(s).toBe(
      '2 buckets with findings · Macie’s own verdict count was not measured — unknown, ' +
        'not zero. Different questions, different denominators.',
    );
    expect(s).not.toContain('0 with a Macie verdict');
  });

  it('treats verdict_states_measured 0 as "no count", even with a number beside it', () => {
    // The whole point of the gate field: a populated `buckets_analyzed` with a 0 gate is
    // not a measurement, and must not be printed as one.
    const s = twoBucketCountsSentence(facts({ buckets_analyzed: 0, verdict_states_measured: 0 }));
    expect(s).toContain('not measured — unknown, not zero');
    expect(s).not.toContain('0 with a Macie verdict');
  });

  it('still prints a MEASURED zero as zero', () => {
    const s = twoBucketCountsSentence(
      facts({ buckets_with_findings: 0, buckets_analyzed: 0, verdict_states_measured: 2 }),
    );
    expect(s).toBe(
      '0 buckets with findings · 0 with a Macie verdict. Different questions, different denominators.',
    );
  });

  it('returns null when neither count exists at all', () => {
    expect(
      twoBucketCountsSentence(
        facts({
          buckets_with_findings: null,
          buckets_analyzed: null,
          verdict_states_measured: null,
        }),
      ),
    ).toBeNull();
  });
});

describe('unclassified detections are excluded and disclosed, never "Other"', () => {
  it('names the type count and the occurrence count', () => {
    expect(
      unclassifiedExclusionSentence(
        facts({ detections_unclassified: 7, unclassified_types: ['PKCS'] }),
      ),
    ).toBe(
      '1 detection type carrying 7 occurrences carry no Macie category — excluded from ' +
        'the chart, unclassified not “Other”.',
    );
  });

  it('says "unclassified not Other" in as many words', () => {
    const s = unclassifiedExclusionSentence(
      facts({ detections_unclassified: 2, unclassified_types: ['PKCS', 'JSON_WEB_TOKEN'] }),
    );
    expect(s).toContain('unclassified not “Other”');
    expect(s).toContain('2 detection types');
  });

  it('is null when every detection carried a category', () => {
    expect(unclassifiedExclusionSentence(facts())).toBeNull();
  });
});

describe('an uncounted detection makes the slices a floor', () => {
  it('says FLOOR and gives the count', () => {
    expect(occurrenceFloorSentence(facts({ detections_without_count: 3 }))).toBe(
      '3 detections reported no occurrence count, so every slice is a floor, not a total.',
    );
  });

  it('is null when Macie counted everything', () => {
    expect(occurrenceFloorSentence(facts())).toBeNull();
    expect(occurrenceFloorSentence(facts({ detections_without_count: null }))).toBeNull();
  });
});

describe('the bucket-coverage exclusion', () => {
  it('names the not-classified and errored counts and says they are excluded', () => {
    expect(
      coverageExclusionSentence({
        buckets_total: 51,
        sensitive: 5,
        not_sensitive: 41,
        not_classified: 2,
        classification_error: 3,
      }),
    ).toBe(
      '51 buckets monitored · 2 not classified · 3 classification error — excluded from ' +
        'the chart, not scanned',
    );
  });

  it('does not claim an exclusion when a MEASURED zero says there is none', () => {
    expect(
      coverageExclusionSentence({
        buckets_total: 51,
        sensitive: 5,
        not_sensitive: 46,
        not_classified: 0,
        classification_error: 0,
      }),
    ).toBe('51 buckets monitored');
  });

  it('omits an unmeasured state rather than reading null as 0', () => {
    const s = coverageExclusionSentence({
      buckets_total: 51,
      sensitive: 5,
      not_sensitive: null,
      not_classified: null,
      classification_error: null,
    });
    expect(s).toBe('51 buckets monitored');
    expect(s).not.toContain('0 not classified');
  });

  it('is null when there is no coverage block at all', () => {
    expect(coverageExclusionSentence(null)).toBeNull();
  });
});

describe('the assembled disclosure list', () => {
  it('carries every exclusion in reading order', () => {
    expect(
      sensitivityDisclosures(
        facts({
          coverage: {
            buckets_total: 51,
            sensitive: 5,
            not_sensitive: 41,
            not_classified: 2,
            classification_error: 3,
          },
          detections_unclassified: 7,
          unclassified_types: ['PKCS'],
          detections_without_count: 1,
        }),
      ),
    ).toEqual([
      '51 buckets monitored · 2 not classified · 3 classification error — excluded from the chart, not scanned',
      '2 buckets with findings · 46 with a Macie verdict. Different questions, different denominators.',
      '1 detection type carrying 7 occurrences carry no Macie category — excluded from the chart, unclassified not “Other”.',
      '1 detection reported no occurrence count, so every slice is a floor, not a total.',
    ]);
  });

  it('says nothing at all when the response is not live', () => {
    // There is no measurement on screen to qualify; the chart badges itself Mock.
    expect(sensitivityDisclosures(facts({ live: false }))).toEqual([]);
    expect(sensitivityDisclosures(null)).toEqual([]);
    expect(sensitivityDisclosures(undefined)).toEqual([]);
  });
});

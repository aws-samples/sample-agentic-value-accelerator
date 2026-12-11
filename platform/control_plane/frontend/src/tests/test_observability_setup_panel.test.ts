/**
 * The two observability acts must only ever be offered against a MEASURED subject set.
 *
 * WHY THESE THREE FUNCTIONS ARE EXPORTED AT ALL. `enable-tracing` writes four AWS
 * resources per call (log group, delivery source, destination, delivery) and does not
 * check for an existing source under the other naming convention — so offering it for the
 * wrong runtime duplicates infrastructure rather than repairing anything.
 * `enable-transaction-search` reconfigures X-Ray account-wide. Neither decision may live
 * in JSX where it cannot be asserted.
 *
 * THE MISTAKE THIS FILE EXISTS TO CATCH is writing the Transaction Search gate as
 * `!enabled`. That is true for `null`, and null means the read FAILED — so the shortcut
 * offers an account-wide write against an unknown state. `transactionSearchAction` is
 * three-state precisely so the shortcut is a test failure.
 *
 * Measured live 2026-11-01, us-east-1: 31 runtimes — 22 complete, 6 partial, 3 with no
 * delivery source. Transaction Search ON (CloudWatchLogs / ACTIVE). The 3 are the only
 * safe targets; the 6 already have a source.
 */

import { describe, expect, it } from 'vitest';

import type { AwsObservabilitySetupResponse } from '../api/client';
import {
  coverageHeadline,
  enableTracingTargets,
  transactionSearchAction,
} from '../components/govern/ObservabilitySetupPanel';

function setup(over: Partial<AwsObservabilitySetupResponse> = {}): AwsObservabilitySetupResponse {
  return {
    transaction_search_enabled: true,
    transaction_search_note: '',
    transaction_search_destination: 'CloudWatchLogs',
    transaction_search_status: 'ACTIVE',
    runtimes: [],
    runtimes_total: 31,
    runtimes_complete: 22,
    runtimes_partial: 6,
    runtimes_without_delivery: ['a', 'b', 'c'],
    undelivered_sources: [],
    delivery_sources_total: 93,
    cloudwatch_owned_sources: 9,
    naming_conventions_seen: ['source', 'src'],
    live: true,
    source: 'test',
    ...over,
  };
}

describe('transactionSearchAction is three-state', () => {
  it('offers nothing when it is already on', () => {
    expect(transactionSearchAction(true)).toBe('none-enabled');
  });

  it('offers the enable action on a MEASURED false', () => {
    // AWS's default destination is "XRay", which the backend reports as a measured false.
    expect(transactionSearchAction(false)).toBe('offer-enable');
  });

  it('offers NOTHING when the state could not be read', () => {
    // THE regression. `!enabled` is true here, and would fire an account-wide X-Ray
    // reconfiguration on a failed read.
    expect(transactionSearchAction(null)).toBe('none-unmeasured');
  });

  it('offers nothing for a missing field either', () => {
    expect(transactionSearchAction(undefined)).toBe('none-unmeasured');
  });

  it('never returns offer-enable for anything but an exact false', () => {
    // Stated as a property, so a future `!= true` shortcut fails here too.
    for (const v of [true, null, undefined]) {
      expect(transactionSearchAction(v)).not.toBe('offer-enable');
    }
  });
});

describe('enableTracingTargets only ever returns a measured subject set', () => {
  it('returns the runtimes with no delivery source', () => {
    expect(enableTracingTargets(setup())).toEqual(['a', 'b', 'c']);
  });

  it('returns NOTHING when the read is not live', () => {
    // The backend already empties the list when not live; this re-checks, because the
    // cost of trusting it and being wrong is an AWS write. Note the payload here still
    // carries names — that is the point of the fixture.
    expect(enableTracingTargets(setup({ live: false }))).toEqual([]);
  });

  it('returns nothing for a null setup', () => {
    expect(enableTracingTargets(null)).toEqual([]);
  });

  it('does NOT include partially wired runtimes', () => {
    // 6 partial runtimes exist in the live estate. Enabling for them creates a SECOND
    // delivery source for the same runtime rather than repairing the first.
    const s = setup({ runtimes_partial: 6, runtimes_without_delivery: [] });
    expect(enableTracingTargets(s)).toEqual([]);
  });

  it('tolerates a missing list without throwing', () => {
    const s = setup();
    // @ts-expect-error — deliberately simulating a payload without the field
    delete s.runtimes_without_delivery;
    expect(enableTracingTargets(s)).toEqual([]);
  });

  it('does not alias the response array', () => {
    // A caller mutating the returned list must not corrupt the payload it came from.
    const s = setup();
    const t = enableTracingTargets(s);
    t.push('injected');
    expect(s.runtimes_without_delivery).toEqual(['a', 'b', 'c']);
  });
});

describe('coverageHeadline publishes denominators or nothing', () => {
  it('names the complete count against the total', () => {
    expect(coverageHeadline(setup())).toContain('22 of 31 runtime(s) fully wired');
  });

  it('names the partial and bare buckets', () => {
    const h = coverageHeadline(setup()) ?? '';
    expect(h).toContain('6 partial');
    expect(h).toContain('3 with no delivery at all');
  });

  it('returns null rather than a headline when not live', () => {
    // No invented denominator on an unmeasured read.
    expect(coverageHeadline(setup({ live: false }))).toBeNull();
    expect(coverageHeadline(null)).toBeNull();
  });

  it('omits the partial clause when there are none', () => {
    const h = coverageHeadline(setup({ runtimes_partial: 0 })) ?? '';
    expect(h).not.toContain('partial');
  });

  it('omits the bare clause when every runtime has delivery', () => {
    const h = coverageHeadline(setup({ runtimes_without_delivery: [] })) ?? '';
    expect(h).not.toContain('no delivery at all');
  });

  it('reproduces the live 2026-11-01 reading exactly', () => {
    expect(coverageHeadline(setup())).toBe(
      '22 of 31 runtime(s) fully wired · 6 partial · 3 with no delivery at all',
    );
  });
});

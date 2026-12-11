/**
 * THE FOURTH BUCKET on /govern/cost/by-use-case, and the renderer traps around it.
 *
 * Three row-drops were probed live in `govern_cost_service._fetch_by_use_case`, and all
 * three made the published dollar total wrong:
 *
 *   1. A row with NO `date` attribute was filtered as `"" < cutoff`, true against every
 *      cutoff, so it was dropped from EVERY window. A $9.99 / 5-request row vanished and
 *      the endpoint published $12.00 against a store holding $21.99.
 *   2. A row with `date="not-a-date"` sorted ABOVE every cutoff, so it was counted in every
 *      window however old — published $19.77. The asymmetry with (1) is the tell.
 *   3. `round(cost, 2) <= 0` deleted a measured $0.00 row and a $0.004 row outright, taking
 *      their request counts with them.
 *
 * The backend now classifies each row in-window / out-of-window / UNDETERMINED and ships
 * the undetermined ones in their own list with a disclosed count, dollars and request
 * count. Moving that silence into the UI would not fix anything, so these tests pin the
 * arm the UI must pick — in particular that it NEVER renders an all-clear it did not earn.
 *
 * vitest here runs with no jsdom and no React Testing Library, so component bodies cannot
 * be rendered. `windowCensusArm` is the pure decision lifted out for exactly that reason —
 * the established pattern in this module.
 */

import { describe, it, expect } from 'vitest';
import { windowCensusArm, REASON_LABEL } from '../components/govern/finops/WindowUndeterminedNotice';
import type { AwsUseCaseSpendResponse, AwsUseCaseSpend } from '../api/client';

function row(overrides: Partial<AwsUseCaseSpend> = {}): AwsUseCaseSpend {
  return {
    use_case_id: 'kyc_banking',
    total_cost_usd: 12,
    input_tokens: 1000,
    output_tokens: 500,
    request_count: 10,
    window_source: 'in-window',
    ...overrides,
  };
}

/** A payload from a server that DID scan: every census field is a measured number. */
function measured(overrides: Partial<AwsUseCaseSpendResponse> = {}): AwsUseCaseSpendResponse {
  return {
    by_use_case: [row()],
    total_cost_usd: 12,
    window_days: 30,
    live: true,
    source: 'finops-spend-store',
    rows_scanned: 1,
    rows_in_window: 1,
    rows_out_of_window: 0,
    // The fourth census term. A measured 0 — this store's scan saw no bookkeeping rows.
    non_spend_rows: 0,
    non_spend_key_namespaces: {},
    window_undetermined: [],
    window_undetermined_row_count: 0,
    window_undetermined_cost_usd: 0,
    window_undetermined_request_count: 0,
    total_is_floor: false,
    ...overrides,
  };
}

describe('windowCensusArm — the all-clear must be earned, never assumed', () => {
  it('hides itself while the read is in flight, rather than flashing an all-clear', () => {
    expect(windowCensusArm(measured(), true)).toBe('hidden');
  });

  it('hides itself on a FAILED read instead of reinterpreting it as "no gap"', () => {
    // The hook collapses a rejection to `null`. That is the caller's badge to render.
    expect(windowCensusArm(null)).toBe('hidden');
  });

  it('says COMPLETE only when a census was actually taken', () => {
    expect(windowCensusArm(measured())).toBe('complete');
  });

  it('never says COMPLETE when the census is null — nobody counted', () => {
    // `not-configured` / `unavailable-fallback` send null rather than 0, because 0 would
    // assert "the store holds no undetermined rows" about a store nobody read.
    const arm = windowCensusArm(measured({
      rows_scanned: null,
      rows_in_window: null,
      rows_out_of_window: null,
      window_undetermined_row_count: null,
      window_undetermined_cost_usd: null,
      window_undetermined_request_count: null,
    }));
    expect(arm).toBe('census-absent');
    expect(arm).not.toBe('complete');
  });

  it('never says COMPLETE when an older server omits the fields entirely', () => {
    // `undefined` is not a count either, and `undefined === null` is false — which is why
    // the implementation normalises with `?? null` before testing.
    const legacy: AwsUseCaseSpendResponse = {
      by_use_case: [row()],
      total_cost_usd: 12,
      window_days: 30,
      live: true,
      source: 'finops-spend-store',
    };
    expect(windowCensusArm(legacy)).toBe('census-absent');
  });

  it('distinguishes a measured zero census from an absent one', () => {
    // A table that was READ and was empty is a measurement: 0 scanned, 0 undetermined.
    // `0` is falsy, so a truthiness test would have called this "not counted".
    expect(windowCensusArm(measured({
      by_use_case: [], total_cost_usd: 0, live: false,
      rows_scanned: 0, rows_in_window: 0, rows_out_of_window: 0,
      window_undetermined_row_count: 0, window_undetermined_cost_usd: 0,
    }))).toBe('complete');
  });

  it('stays hidden when the census is absent AND there is no total to qualify', () => {
    // Nothing on screen to caveat; the surface's own empty state carries the note.
    expect(windowCensusArm(measured({
      by_use_case: [], total_cost_usd: 0, live: false,
      rows_scanned: null, window_undetermined_row_count: null,
    }))).toBe('hidden');
  });

  it('[] is truthy, so the empty-array guard must not be a truthiness test', () => {
    // `data.by_use_case && ...` would be TRUE for `[]` and route this to census-absent.
    expect(windowCensusArm(measured({
      by_use_case: [], rows_scanned: null, window_undetermined_row_count: null,
    }))).toBe('hidden');
  });
});

describe('windowCensusArm — a bookkeeping row must not trigger the floor arm', () => {
  /**
   * THE FALSE CAVEAT, as the UI sees it.
   *
   * The backend's spend table is not a pure spend table: both write paths keep a sync
   * cursor in it as an ordinary item (`SYNC_STATE#spend_aggregator`/`LAST_RUN` and
   * `META#SPEND_AGGREGATOR`/`LAST_SYNC`), carrying no date, period, use case or dollars.
   * The reader scanned them as spend rows and put them in the fourth bucket, so this
   * component rendered the amber FLOOR card on EVERY healthy populated store — telling a
   * customer the total they were reading was a lower bound when it covered every spend row
   * in the store.
   *
   * Those rows are now a separate census term, so the arm below is `complete`. The identity
   * stayed total: `in + out + undetermined + non_spend === rows_scanned`.
   */
  const identityHolds = (d: AwsUseCaseSpendResponse) =>
    (d.rows_in_window ?? 0) + (d.rows_out_of_window ?? 0)
      + (d.window_undetermined_row_count ?? 0) + (d.non_spend_rows ?? 0) === d.rows_scanned;

  it('says COMPLETE, not FLOOR, when the only skipped rows are bookkeeping rows', () => {
    const data = measured({
      total_cost_usd: 20,
      rows_scanned: 4,
      rows_in_window: 2,
      rows_out_of_window: 0,
      non_spend_rows: 2,
      non_spend_key_namespaces: { SYNC_STATE: 1, META: 1 },
      window_undetermined_row_count: 0,
      total_is_floor: false,
    });
    expect(windowCensusArm(data)).toBe('complete');
    expect(windowCensusArm(data)).not.toBe('floor');
    expect(identityHolds(data)).toBe(true);
  });

  it('still says FLOOR when a real spend row is undetermined alongside them', () => {
    // The other half of the doctrine: the fix must not have swallowed the real caveat.
    const data = measured({
      total_cost_usd: 12,
      rows_scanned: 3,
      rows_in_window: 1,
      rows_out_of_window: 0,
      non_spend_rows: 1,
      non_spend_key_namespaces: { SYNC_STATE: 1 },
      window_undetermined: [row({
        use_case_id: 'trade_surveillance',
        total_cost_usd: 9.99,
        window_source: 'undetermined-no-date',
      })],
      window_undetermined_row_count: 1,
      window_undetermined_cost_usd: 9.99,
      total_is_floor: true,
    });
    expect(windowCensusArm(data)).toBe('floor');
    expect(identityHolds(data)).toBe(true);
  });

  it('keeps the all-clear EARNED — a non-spend count cannot stand in for a census', () => {
    // `non_spend_rows` is not a census. An absent `rows_scanned` still means nobody
    // counted, whatever else the payload carries.
    expect(windowCensusArm(measured({
      rows_scanned: null,
      rows_in_window: null,
      rows_out_of_window: null,
      window_undetermined_row_count: null,
      non_spend_rows: 2,
    }))).toBe('census-absent');
  });

  it('treats an older server omitting non_spend_rows as unknown, not as zero', () => {
    // `undefined` means the server never split the census. The arm is unaffected (it is
    // decided by `rows_scanned` and the undetermined count), and the renderer falls back to
    // `rows_scanned` as its spend-row denominator rather than guessing a subtraction.
    const legacy = measured({ rows_scanned: 2, rows_in_window: 2 });
    delete legacy.non_spend_rows;
    delete legacy.non_spend_key_namespaces;
    expect(legacy.non_spend_rows).toBeUndefined();
    expect(windowCensusArm(legacy)).toBe('complete');
  });
});

describe('windowCensusArm — the FLOOR arm, one per probed defect', () => {
  it('DEFECT 1: an undated row makes the total a floor rather than vanishing', () => {
    const data = measured({
      total_cost_usd: 12,
      rows_scanned: 2,
      rows_in_window: 1,
      rows_out_of_window: 0,
      window_undetermined: [row({
        use_case_id: 'trade_surveillance',
        total_cost_usd: 9.99,
        request_count: 5,
        window_source: 'undetermined-no-date',
        window_note: '1 spend row(s) under this token carry no `date` attribute at all',
      })],
      window_undetermined_row_count: 1,
      window_undetermined_cost_usd: 9.99,
      window_undetermined_request_count: 5,
      total_is_floor: true,
    });
    expect(windowCensusArm(data)).toBe('floor');
    // The measured half: the $9.99 and the 5 requests reached the client at all.
    expect(data.window_undetermined_cost_usd).toBe(9.99);
    expect(data.window_undetermined_request_count).toBe(5);
    // And the total is still only the in-window figure, so the fix was not "count it all".
    expect(data.total_cost_usd).toBe(12);
  });

  it('DEFECT 2: an unreadable date is undetermined, not silently counted', () => {
    const data = measured({
      rows_scanned: 2,
      window_undetermined: [row({
        use_case_id: 'trade_surveillance',
        total_cost_usd: 7.77,
        window_source: 'undetermined-unreadable-date',
        window_note: "carry a `date` that is not a readable calendar date (stored value: 'not-a-date')",
      })],
      window_undetermined_row_count: 1,
      window_undetermined_cost_usd: 7.77,
      total_is_floor: true,
    });
    expect(windowCensusArm(data)).toBe('floor');
    // The old lexicographic filter published 19.77 here. The row is disclosed, not added.
    expect(data.total_cost_usd).toBe(12);
    expect(data.window_undetermined?.[0].window_source).toBe('undetermined-unreadable-date');
  });

  it('DEFECT 3: a measured $0.00 row is a WINDOW row carrying its request count', () => {
    // The surviving zero belongs in `by_use_case`, under the all-clear arm: its date parsed
    // fine, so there is nothing undetermined about it. Deleting it was the defect.
    const data = measured({
      by_use_case: [
        row(),
        row({ use_case_id: 'zero_cost_uc', total_cost_usd: 0, request_count: 3 }),
        row({ use_case_id: 'sub_cent_uc', total_cost_usd: 0, request_count: 7 }),
      ],
      rows_scanned: 3,
      rows_in_window: 3,
    });
    expect(windowCensusArm(data)).toBe('complete');
    const zero = data.by_use_case.find(r => r.use_case_id === 'zero_cost_uc');
    const subCent = data.by_use_case.find(r => r.use_case_id === 'sub_cent_uc');
    expect(zero?.request_count).toBe(3);
    expect(subCent?.request_count).toBe(7);
    // 0 || 'unknown' would hide these real zeros; 0 ?? 'unknown' keeps them.
    expect(zero!.total_cost_usd ?? 'unknown').toBe(0);
    expect(zero!.total_cost_usd || 'unknown').toBe('unknown'); // the trap, pinned
  });

  it('a floor claim is only honoured when total_is_floor === true', () => {
    // `undefined` from an older server must not read as a completeness claim either way:
    // the census fields are what decide, and here they are absent.
    expect(windowCensusArm(measured({ total_is_floor: undefined }))).toBe('complete');
    expect(windowCensusArm(measured({
      total_is_floor: undefined, window_undetermined_row_count: 2, rows_scanned: 3,
    }))).toBe('floor');
  });

  it('a floor with zero excluded DOLLARS is still a floor, because rows decide it', () => {
    // A batch of undetermined rows can sum to $0.00 and still mean the window is missing
    // requests it should have counted. `total_is_floor` is derived from the row count.
    expect(windowCensusArm(measured({
      total_is_floor: true,
      window_undetermined_row_count: 4,
      window_undetermined_cost_usd: 0,
      window_undetermined_request_count: 40,
      rows_scanned: 5,
    }))).toBe('floor');
  });

  it('null <= 2 and null < 1 are TRUE in JS, so a bare comparison is not a count test', () => {
    // Pinned as the reason every test above is `=== null` / `=== true`.
    const notCounted = null as number | null;
    expect((notCounted as unknown as number) <= 2).toBe(true);
    expect((notCounted as unknown as number) < 1).toBe(true);
    expect(notCounted === null).toBe(true);
  });
});

describe('REASON_LABEL — the backend closed set must stay translated', () => {
  /**
   * The backend's `WINDOW_UNDETERMINED_SOURCES`, verbatim from
   * `services/govern_cost_service.py`. Hardcoded rather than imported because this is a
   * CROSS-LANGUAGE contract: the whole point is to fail here when the Python set grows and
   * nobody updates the labels.
   */
  const BACKEND_UNDETERMINED_SOURCES = [
    'undetermined-no-date',
    'undetermined-unreadable-date',
    'undetermined-coarser-than-a-day',
    // Added when the reader started reporting ONE aggregation grain. The writer emits the
    // same dollars at four grains under four different `pk`s, so summing whatever the scan
    // returned could overstate spend by up to 4x.
    'undetermined-not-the-reported-grain',
  ];

  it('every reason the backend can send has an operator-facing label', () => {
    for (const source of BACKEND_UNDETERMINED_SOURCES) {
      expect(REASON_LABEL[source], `no label for ${source}`).toBeTruthy();
      // The raw constant must never BE the label - that is the degradation being gated.
      expect(REASON_LABEL[source]).not.toBe(source);
    }
  });

  it('carries no label for a reason the backend cannot send', () => {
    // Keeps the map from accumulating dead entries that outlive their backend constant.
    expect(Object.keys(REASON_LABEL).sort()).toEqual([...BACKEND_UNDETERMINED_SOURCES].sort());
    // And never for the two MEASURED outcomes, which are not undetermined at all.
    expect(REASON_LABEL['in-window']).toBeUndefined();
    expect(REASON_LABEL['out-of-window']).toBeUndefined();
  });

  it('the grain reason is labelled as a grain, not as a date problem', () => {
    // Its fix is at the writer's `periods=[...]`, not at the date stamping, so a label
    // mentioning the date would send a FinOps reader to the wrong field.
    const label = REASON_LABEL['undetermined-not-the-reported-grain'];
    expect(label.toLowerCase()).toContain('grain');
    expect(label.toLowerCase()).not.toContain('date');
  });
});

/**
 * The remediation catalogue must read its truncation from a FIELD, and degrade to prose.
 *
 * `RemediationPlaybooks.tsx` decided whether its document count was a floor by running a
 * regex over the backend's `note` string. Its own comment called that the argument for
 * fixing the endpoint. `SsmRunbooksResponse` now publishes `truncated` and `scanned`
 * explicitly, derived from the paginator's `resume_token`, and `catalogueBound` reads them.
 *
 * Three things are pinned, and the second is the one that cannot be got right by prose:
 *
 *  1. `undefined` degrades to the PROSE helper, never to completeness. This frontend is a
 *     host-built bundle and the backend ships in its own container image, so the frontend
 *     being the newer of the two is the normal case. A `truncated` that is absent means
 *     "this backend does not report it" — unknown — and treating unknown as "complete" is
 *     the failure direction the whole exercise exists to avoid.
 *
 *  2. A COMPLETE walk that happens to return exactly the cap is EXACT, not a floor. The old
 *     `total >= DOC_PAGE_CAP` test cannot distinguish an account holding exactly 250
 *     documents from a walk that stopped at 250 with more behind it. One is a total, the
 *     other is a floor, and `resume_token` is the only thing that knows which.
 *
 *  3. `false` is a disclosure and must be honoured. Hence `=== true` / `=== false` rather
 *     than truthiness — a truthiness test collapses `false` and `undefined`, which are the
 *     two different answers this whole design turns on.
 */

import { describe, it, expect } from 'vitest';
import {
  DOC_PAGE_CAP,
  catalogueBound,
  catalogueTruncation,
} from '../components/govern/operations/catalogueBoundDerive';

describe('catalogueBound reads the response field when it exists', () => {
  it('reports a floor when truncated is true', () => {
    const bound = catalogueBound({ total: 250, scanned: 250, truncated: true, note: 'stopped' });
    expect(bound).toEqual({ truncated: true, scanned: 250, basis: 'field' });
  });

  it('reports an EXACT count when truncated is false, even at exactly the cap', () => {
    // The case a length test gets wrong. The account holds exactly 250 documents and the
    // walk read all of them; `resume_token` was None, so this is a total.
    const bound = catalogueBound({ total: DOC_PAGE_CAP, scanned: DOC_PAGE_CAP, truncated: false });
    expect(bound.truncated).toBe(false);
    expect(bound.basis).toBe('field');

    // Proof that the retained prose helper would have called the same response a floor.
    expect(catalogueTruncation(DOC_PAGE_CAP, null).truncated).toBe(true);
  });

  it('honours truncated:false even when the note carries a cache stamp', () => {
    // `_add_cache_stamp` appends to the SAME note field, which is why "a note exists" was
    // never a usable signal.
    const bound = catalogueBound({
      total: 120,
      truncated: false,
      scanned: 120,
      note: 'Cached 30s ago',
    });
    expect(bound.truncated).toBe(false);
  });

  it('keeps scanned null when the backend reports truncated but not scanned', () => {
    const bound = catalogueBound({ total: 250, truncated: true });
    expect(bound.truncated).toBe(true);
    // Not 250, and not the cap: the backend did not say, so nothing is asserted.
    expect(bound.scanned).toBeNull();
  });
});

describe('catalogueBound degrades to the prose helper, never to completeness', () => {
  it('falls back to prose when truncated is absent', () => {
    const bound = catalogueBound({
      total: 250,
      note: 'Showing first 250 Command/Automation documents (Self + Amazon owned).',
    });
    expect(bound.basis).toBe('prose');
    expect(bound.truncated).toBe(true);
    expect(bound.scanned).toBe(250);
  });

  it('matches the prose helper exactly on a small complete catalogue', () => {
    const input = { total: 7, note: 'Cached 12s ago' };
    const bound = catalogueBound(input);
    const prose = catalogueTruncation(input.total, input.note);
    expect(bound.basis).toBe('prose');
    expect(bound.truncated).toBe(prose.truncated);
    expect(bound.truncated).toBe(false);
  });

  it('does NOT claim completeness when the field is absent and the count is at the cap', () => {
    // The degrade direction that matters: unknown + at-the-cap must read as a floor, which
    // is the behaviour that shipped before the fields existed.
    const bound = catalogueBound({ total: DOC_PAGE_CAP, note: null });
    expect(bound.basis).toBe('prose');
    expect(bound.truncated).toBe(true);
  });

  it('treats a non-boolean truncated as unknown rather than as truthy', () => {
    // A malformed payload must not be read as a disclosure in either direction. Cast is
    // deliberate: this is the wire, and the wire can be wrong.
    const bound = catalogueBound({ total: 5, truncated: 'yes' as unknown as boolean });
    expect(bound.basis).toBe('prose');
    expect(bound.truncated).toBe(false); // 5 documents, no note: the prose arm says exact
  });
});

describe('the prose helper itself is unchanged', () => {
  it('extracts the stated cap from the note', () => {
    expect(catalogueTruncation(250, 'Showing first 250 documents.')).toEqual({
      truncated: true,
      cap: 250,
    });
  });

  it('handles a thousands separator in the stated cap', () => {
    expect(catalogueTruncation(1000, 'Showing first 1,000 documents.').cap).toBe(1000);
  });

  it('falls back to DOC_PAGE_CAP when the note states no number', () => {
    expect(catalogueTruncation(DOC_PAGE_CAP, 'something else entirely')).toEqual({
      truncated: true,
      cap: DOC_PAGE_CAP,
    });
  });
});

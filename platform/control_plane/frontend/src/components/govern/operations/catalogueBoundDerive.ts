/**
 * catalogueBoundDerive — is the Systems Manager document catalogue a total, or a floor?
 *
 * ## THE DEFECT
 *
 * `RemediationPlaybooks.tsx` decided this by PATTERN-MATCHING THE BACKEND'S PROSE. It ran
 * `/\bfirst\s+(\d[\d,]*)\b/i` over the response's `note` field, OR-ed the result with
 * `total >= 250`, and used that to choose between printing `250` and printing `≥250`. Its
 * own comment called the arrangement the argument for fixing the endpoint.
 *
 * Both signals were weak, and in opposite directions:
 *
 *   - The note is the same field `_add_cache_stamp` appends "Cached 30s ago" to, so "a note
 *     exists" never meant "truncated" — a cache hit on a complete walk would have stamped a
 *     floor badge on an exact count if the detector had keyed on presence.
 *   - `total >= 250` cannot distinguish a walk that STOPPED at the 250-document cap from an
 *     account that holds EXACTLY 250 documents. The first is a floor; the second is an
 *     exact total. A length test reports both as truncated.
 *
 * `SsmRunbooksResponse` now publishes `truncated` and `scanned` explicitly, taken from the
 * paginator's own `resume_token` rather than from a length comparison, which is precisely
 * what makes the exactly-250 case reportable as exact.
 *
 * ## WHY THE PROSE DETECTOR IS KEPT
 *
 * `catalogueTruncation` survives as the COMPATIBILITY ARM and nothing else. This frontend is
 * a host-built bundle and the backend ships in its own container image, so the frontend
 * being the newer of the two is the normal case rather than an edge case. A response with no
 * `truncated` field means "that backend does not report this" — UNKNOWN — and must degrade
 * to the old inference, never to an assumption that the count is complete. That is why
 * `catalogueBound` tests `=== true` / `=== false` and not truthiness: `false` is a
 * disclosure and `undefined` is not.
 *
 * A separate pure module because Vitest here has no jsdom, so an assertion about this logic
 * cannot live behind a `.tsx` import. Same reason as `policyDriftDerive.ts` and
 * `risk/concentrationDerive.ts`.
 */

/**
 * The document-catalogue page size the backend stops at.
 *
 * Mirrors `_SSM_DOC_CAP = 250` in `_fetch_ssm_runbooks` (govern_operations_service.py).
 * Only the compatibility path needs it; a current backend reports its own bound.
 */
export const DOC_PAGE_CAP = 250;

/**
 * Did the catalogue stop at its page limit, inferred from the server's PROSE?
 *
 * NOT the primary detector — see the module header. Two independent signals, OR-ed so the
 * page degrades toward DECLARING a floor rather than toward claiming a complete count:
 *   - the server's note, which stated "Showing first N ..." and carried N; and
 *   - `total >= DOC_PAGE_CAP`, which held whenever the cap bit, note wording or not.
 *
 * Returns the cap that was hit so a caller can name the number the server stopped at.
 */
export function catalogueTruncation(
  total: number,
  note?: string | null,
): { truncated: boolean; cap: number } {
  const stated = note ? /\bfirst\s+(\d[\d,]*)\b/i.exec(note) : null;
  const statedCap = stated ? Number(stated[1].replace(/,/g, '')) : null;
  const cap = statedCap && Number.isFinite(statedCap) ? statedCap : DOC_PAGE_CAP;
  return { truncated: statedCap !== null || total >= DOC_PAGE_CAP, cap };
}

/** The shape this derive needs from `SsmRunbooksResponse`. Structural, so no client import. */
export interface CatalogueBoundInput {
  total: number;
  note?: string | null;
  /** The backend's own flag. `undefined` on a backend that predates it — unknown, not false. */
  truncated?: boolean;
  /** Documents the backend's walk actually read. */
  scanned?: number;
}

export interface CatalogueBound {
  truncated: boolean;
  scanned: number | null;
  /** Which signal answered, so the UI need not present a regex as if it were a field. */
  basis: 'field' | 'prose';
}

/**
 * Which bound this catalogue response is under, read from the response's OWN FIELDS.
 *
 * Mirrors `configRulesBound` in ComplianceCenter.tsx, which is the same fix for a DIFFERENT
 * endpoint — `/operations/ssm/runbooks` publishes its own `truncated` / `scanned` and
 * neither surface reads the other's.
 *
 *   true       the walk stopped short. Every count on the response is a floor.
 *   false      the walk was complete and the counts are exact — INCLUDING a complete walk
 *              that happened to return exactly the cap, which the prose fallback
 *              misreports as truncated.
 *   undefined  this backend does not publish the field. Unknown, NOT complete. Falls back
 *              to `catalogueTruncation`, i.e. exactly the behaviour that shipped before.
 */
export function catalogueBound(c: CatalogueBoundInput): CatalogueBound {
  if (c.truncated === true || c.truncated === false) {
    return {
      truncated: c.truncated,
      scanned: typeof c.scanned === 'number' ? c.scanned : null,
      basis: 'field',
    };
  }
  const prose = catalogueTruncation(c.total, c.note);
  return { truncated: prose.truncated, scanned: prose.cap, basis: 'prose' };
}

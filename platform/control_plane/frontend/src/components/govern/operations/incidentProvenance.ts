/**
 * Telling a seeded incident from a measured one, structurally.
 *
 * THE DEFECT
 * ----------
 * Measured 2026-10-24: all six incidents on the reference account are demo rows. Every
 * title begins `[DEMO] ` (`[DEMO] Only 8 of 29 AgentCore runtimes are in...`), they are
 * written by `platform/control_plane/scripts/demo/seed_ai_ops_demo.py`, and they come back
 * from DynamoDB with `live: true` — so two tabs badged them `Live (dynamodb)`.
 *
 * The badge was *technically* true and materially misleading. `live: true` is the BACKEND's
 * honest answer to a question about the TRANSPORT: the table was reachable and it answered.
 * It is not an answer to the question the badge appears to answer, which is "is this row a
 * measurement of my estate". A seeded row read out of a real table is still a seeded row.
 *
 * This is the "never borrow one payload's liveness flag for another" rule applied one level
 * down: the store's liveness is not the ROW's provenance, and reading the first as the
 * second is the same mistake as reading a sibling endpoint's flag.
 *
 * WHY NOT PARSE THE TITLE
 * -----------------------
 * The `[DEMO] ` prefix was the only signal a renderer could reach, because `adaptOpsIncident`
 * dropped the wire's `tags` array. Classifying a row by substring-matching its own display
 * text is wrong three ways: the title is user-editable, the incident table truncates it
 * (`line-clamp-1`), and the prefix is load-bearing elsewhere — `teardown_ai_ops_demo.py`
 * identifies rows to delete by matching it. So the prefix is kept in the store untouched,
 * `tags` is now forwarded, and the TAG is what this module reads.
 *
 * The title prefix is still accepted as a FALLBACK, for one specific reason: a backend
 * older than the `tags` forwarding would send no tags, and in that state falling back to
 * the prefix degrades to the old behaviour instead of silently declaring every seeded row
 * genuine. Absence of evidence is not evidence of a measurement.
 *
 * Pure functions: vitest here has no jsdom, so this is where the logic can be tested.
 */

import type { Incident } from '../../../api/client';

/** The tag `seed_ai_ops_demo.py` writes on every row it creates (that script, line 567). */
export const DEMO_SEED_TAG = 'demo-seed';

/** The marker token that script embeds in its per-row slug tag, e.g. `AVA-DEMO-SEED:oncall-gap`. */
export const DEMO_SEED_MARKER = 'AVA-DEMO-SEED';

/** The display prefix the same script prepends to the stored title (that script, line 566). */
export const DEMO_TITLE_PREFIX = '[DEMO] ';

/**
 * The ONLY two fields this module reads, and the reason they are OPTIONAL here.
 *
 * `isSeededIncident` used to take `Pick<Incident, 'tags' | 'title'>`, i.e. both fields
 * REQUIRED. That is why `auditMetrics.IncidentStoreReading.rows` — narrowed to
 * `Pick<Incident, 'status' | 'severity'>` so a fixture could be two keys — could not
 * reach the predicate at all: the two types were structurally incompatible, so the
 * seeded-row check was unexpressible there and six demo incidents graded the audit
 * scorecard red.
 *
 * Optional, not required, is the honest shape. A caller that genuinely has no title and
 * no tags (an older backend, a narrow fixture) gets `false` — UNCLASSIFIABLE, which by
 * this module's documented asymmetry leaves the row in the measured total where it is
 * visible, rather than silently moving it out of a numerator. Never read `false` as
 * "proven genuine"; read it as "no seeding marker was found".
 */
export type IncidentProvenanceFields = Partial<Pick<Incident, 'title' | 'tags'>>;

/**
 * Is this row seeded demo data?
 *
 * Tag first (structural), title prefix second (fallback for a backend that does not forward
 * tags). Returns a boolean rather than a tri-state deliberately: the only two consequences
 * are "mark it" and "do not mark it", and an unknown must fall on the side of NOT claiming
 * the row is a measurement — which `false` here does not do, so note the asymmetry below.
 *
 * The asymmetry is handled by the caller: `incidentProvenance` only ever reports a Live
 * badge when the seeded count is zero, so a row this function cannot classify is still
 * covered by the store's own `live` flag, and no row is upgraded by being unclassifiable.
 */
export function isSeededIncident(incident: IncidentProvenanceFields): boolean {
  const tags = incident.tags ?? [];
  for (const tag of tags) {
    if (tag === DEMO_SEED_TAG) return true;
    if (tag.startsWith(DEMO_SEED_MARKER)) return true;
  }
  return (incident.title ?? '').startsWith(DEMO_TITLE_PREFIX);
}

/**
 * The title to put on screen.
 *
 * Strips the `[DEMO] ` prefix ONLY from a row that is already classified as seeded, because
 * such a row renders a Demo chip instead — a chip is harder to miss than six characters at
 * the start of a clamped string, which is the whole point of the change. A row carrying the
 * prefix that this module could NOT classify keeps the prefix: never remove the weaker
 * marker unless the stronger one is definitely being shown in its place.
 *
 * The STORED title is never modified. `teardown_ai_ops_demo.py` matches on it.
 */
export function displayIncidentTitle(incident: IncidentProvenanceFields): string {
  const title = incident.title ?? '';
  if (!isSeededIncident(incident)) return title;
  return title.startsWith(DEMO_TITLE_PREFIX) ? title.slice(DEMO_TITLE_PREFIX.length) : title;
}

/**
 * Three buckets, never two: `seeded + measured === total`.
 *
 * `total` is the number of rows examined, so a partial page reads as a floor at the call
 * site rather than being silently presented as the whole store.
 */
export interface IncidentProvenance {
  total: number;
  seeded: number;
  measured: number;
  /**
   * True ONLY when the store answered live AND not one row is seeded.
   *
   * This is what a `LiveDataBadge live=` must be bound to on an incident surface. It is
   * deliberately NOT `isLive`: a reachable table full of plants is not a measurement, and
   * `live: true` from the backend is a statement about the table, not about the rows.
   */
  badgeLive: boolean;
  /** A complete sentence for the badge tooltip. Never implies more than was measured. */
  detail: string;
}

export function incidentProvenance(
  incidents: readonly IncidentProvenanceFields[],
  isLive: boolean,
  source: string,
): IncidentProvenance {
  const total = incidents.length;
  let seeded = 0;
  for (const incident of incidents) {
    if (isSeededIncident(incident)) seeded += 1;
  }
  const measured = total - seeded;
  // `badgeLive` requires a live store AND zero seeded rows. Note it is true for a live,
  // EMPTY store (total 0, seeded 0): an empty live read is a measured zero and is honest.
  const badgeLive = isLive && seeded === 0;

  let detail: string;
  if (!isLive) {
    detail = `The incident store did not report live data (${source}).`;
  } else if (seeded === 0) {
    detail = total === 0
      ? `${source} was read and holds no incidents. A measured zero.`
      : `${total} incident(s) read from ${source}, none marked as seeded demo data.`;
  } else if (measured === 0) {
    detail =
      `${source} answered, and ALL ${total} row(s) are seeded demo data written by `
      + 'scripts/demo/seed_ai_ops_demo.py. The table is live; these rows are not a '
      + 'measurement of this estate.';
  } else {
    detail =
      `${source} answered with ${total} row(s): ${seeded} seeded demo, ${measured} not `
      + 'marked as seeded. A mixed list is badged Demo, because a Live badge over a list '
      + 'that contains plants would make the real rows indistinguishable from them.';
  }

  return { total, seeded, measured, badgeLive, detail };
}

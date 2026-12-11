/**
 * developerAiAnomalyDerive — the Anomaly Alerts panel's OWN provenance.
 *
 * THE DEFECT
 * ----------
 * `DeveloperAiUsageView` fetched usage and anomalies together. The usage read tracked
 * its outcome through an `ok` wrapper; the anomalies read did not —
 * `.catch(() => [] as DeveloperAiAnomaly[])`. A dead anomalies endpoint therefore
 * became an empty array, the header chip rendered `0 detected`, and the body rendered
 * the reassuring all-clear "No anomalies detected".
 *
 * Under a Live badge. And not even its own: the page badge is gated on `data?.live`,
 * the USAGE payload's flag. So a healthy usage read certified an anomaly scan that
 * never happened. Borrowing a sibling payload's liveness flag is the defect — swapping
 * the catch value alone would have left the badge lying.
 *
 * The anomalies route returns its own honest-degrade triple (`live` / `source` /
 * `note`), which is what this panel must badge itself on. The sibling Shadow AI panel
 * in the same file already does exactly that; this brings the anomaly panel in line.
 *
 * Extracted as pure functions because vitest here has no jsdom, so component bodies
 * cannot be rendered — the established pattern in this module.
 */

import type { DeveloperAiAnomaly } from '../../api/client';

/** The anomalies route's response envelope. */
export interface AnomaliesPayload {
  anomalies: DeveloperAiAnomaly[];
  live: boolean;
  source: string;
  note?: string | null;
}

/** A settled read of the anomalies route. `ok: false` means the call itself failed. */
export type AnomaliesRead =
  | { ok: true; payload: AnomaliesPayload }
  | { ok: false };

/**
 * What the Anomaly Alerts panel should render.
 *
 * `unavailable` is the state that did not previously exist, and it is NOT the same as
 * `answered` with an empty list. A measured empty list means the detector ran and found
 * nothing; `unavailable` means nothing was scanned, so no claim about the fleet can be
 * made in either direction.
 */
export type AnomalyFeedState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | {
      kind: 'answered';
      anomalies: DeveloperAiAnomaly[];
      /** The ANOMALIES payload's own flag. Never the usage payload's. */
      live: boolean;
      source: string;
      note: string | null;
    };

export function deriveAnomalyFeed(read: AnomaliesRead | null): AnomalyFeedState {
  if (read == null) return { kind: 'loading' };
  if (!read.ok) return { kind: 'unavailable' };
  return {
    kind: 'answered',
    anomalies: read.payload.anomalies ?? [],
    // `=== true`, not truthiness: a response that omits `live` is not a response
    // claiming it measured anything.
    live: read.payload.live === true,
    source: read.payload.source || 'CloudWatch',
    note: read.payload.note ?? null,
  };
}

/**
 * Count for the header chip, or `null` for "not measured".
 *
 * `null` renders as an em dash. It must never collapse to 0 — `0 detected` beside a
 * green badge is the exact false all-clear this module exists to prevent.
 */
export function anomalyCount(state: AnomalyFeedState): number | null {
  return state.kind === 'answered' ? state.anomalies.length : null;
}

/** Rows to render. Empty for every non-answered state; pair it with `anomalyCount`. */
export function anomalyRows(state: AnomalyFeedState): DeveloperAiAnomaly[] {
  return state.kind === 'answered' ? state.anomalies : [];
}

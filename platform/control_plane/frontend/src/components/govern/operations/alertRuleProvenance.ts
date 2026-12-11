/**
 * Telling a seeded alert rule from an operator-authored one, structurally.
 *
 * THE DEFECT
 * ----------
 * Measured 2026-10-26: `pk=ALERT_RULE` was empty, then
 * `platform/control_plane/scripts/demo/seed_demo_environment.py` wrote two demo rules into
 * it. Both come back from DynamoDB with `live: true`, and BOTH rule badges on the Alert
 * Center were bound straight to that flag - the `Alert Rules` StatCard
 * (`live={rulesLive}`) and the rules tab header (`live={live}`) - so a store containing
 * nothing but plants rendered a green `Live` badge.
 *
 * This is the same defect `incidentProvenance.ts` was written to fix, one surface over, and
 * the same reasoning applies verbatim: `live: true` is the BACKEND's honest answer to a
 * question about the TRANSPORT - the table was reachable and it answered. It is not an
 * answer to the question the badge appears to answer, which is "is this row a description
 * of my estate". A seeded row read out of a real table is still a seeded row.
 *
 * WHY A SIBLING MODULE AND NOT A BRANCH IN `incidentProvenance`
 * ------------------------------------------------------------
 * An alert rule has NO `tags` array. `AlertRuleCreate` exposes `name` and `description`
 * and nothing else free-form, so the structural tag check that module leads with has
 * nothing to read here and `isSeededIncident`'s `Pick<Incident, 'tags' | 'title'>` shape is
 * not satisfiable by a rule. The marker CONSTANTS are imported from there rather than
 * restated, so the two surfaces cannot drift on what a marker is - that single-definition
 * property is the thing worth preserving, not the function body.
 *
 * REQUIRES BOTH MARKERS, AND THAT IS NOT BELT-AND-BRACES
 * -----------------------------------------------------
 * The seeder writes the `[DEMO] ` prefix on `name` AND the `AVA-DEMO-SEED:<slug>` token in
 * `description`. Requiring both matters for a reason measured on the audit table the same
 * day: 16 GENUINE `attestation-update` audit rows picked up the token by accident, because
 * the route quotes the attestation's notes into `decision_context` and those notes contain
 * the token. A token-only test would have classified 16 real records as plants. A
 * prefix-only test fails the other way - the prefix is user-editable.
 *
 * So the two tests are independent on purpose, and a row satisfying only one is treated as
 * NOT seeded. Note the direction of that default: an unclassifiable row is still covered by
 * `badgeLive`'s `isLive &&` limb, so nothing is UPGRADED by being unclassifiable.
 *
 * Pure functions: vitest here has no jsdom, so this is where the logic can be tested.
 */

import {
  DEMO_SEED_MARKER,
  DEMO_TITLE_PREFIX,
} from './incidentProvenance';
import type { AlertRule } from './useAlerts';

export { DEMO_SEED_MARKER, DEMO_TITLE_PREFIX };

/** The marker-bearing subset of a rule. Both fields are forwarded by `mapWireAlertRule`. */
export type SeedCheckableRule = Pick<AlertRule, 'name' | 'description'>;

/**
 * Is this alert rule seeded demo data?
 *
 * BOTH conditions must hold - see the module docstring for the 16 false positives that
 * requiring only the token would have produced on a sibling table.
 */
export function isSeededAlertRule(rule: SeedCheckableRule): boolean {
  const name = rule.name ?? '';
  const description = rule.description ?? '';
  return name.startsWith(DEMO_TITLE_PREFIX) && description.includes(DEMO_SEED_MARKER);
}

/**
 * Three buckets, never two: `seeded + measured === total`.
 *
 * `measured` is a deliberately generous word here and the detail strings are careful about
 * it: a recorded rule is a stored threshold, not an armed CloudWatch alarm, so an
 * unseeded rule is "operator-authored", not "measured coverage". The field name matches
 * `IncidentProvenance` so the two are readable side by side.
 */
export interface AlertRuleProvenance {
  total: number;
  seeded: number;
  measured: number;
  /**
   * True ONLY when the store answered live AND not one rule is seeded.
   *
   * This is what a `LiveDataBadge live=` must be bound to on the rules surface. It is
   * deliberately NOT `isLive`.
   */
  badgeLive: boolean;
  /** A complete sentence for the badge tooltip. Never implies more than was recorded. */
  detail: string;
}

export function alertRuleProvenance(
  rules: readonly SeedCheckableRule[],
  isLive: boolean,
  source: string,
): AlertRuleProvenance {
  const total = rules.length;
  let seeded = 0;
  for (const rule of rules) {
    if (isSeededAlertRule(rule)) seeded += 1;
  }
  const measured = total - seeded;
  // Requires a live store AND zero seeded rows. Note it stays TRUE for a live, EMPTY store
  // (total 0, seeded 0). That is load-bearing and must not be "tidied" into
  // `total > 0 && ...`: AlertCenter documents the empty rule store as a measured zero and
  // renders `0` rather than an em dash precisely because the read succeeded. An empty
  // partition is the expected first-run state, and it is honest.
  const badgeLive = isLive && seeded === 0;

  let detail: string;
  if (!isLive) {
    detail = `The alert rule store did not report live data (${source}).`;
  } else if (seeded === 0) {
    detail = total === 0
      ? `${source} was read and holds no alert rules. A measured zero, not a failed read.`
      : `${total} alert rule(s) read from ${source}, none marked as seeded demo data. `
        + 'A recorded rule is a stored threshold, not an armed alarm.';
  } else if (measured === 0) {
    detail =
      `${source} answered, and ALL ${total} rule(s) are seeded demo data written by `
      + 'scripts/demo/seed_demo_environment.py. The table is live; these rules describe '
      + 'no threshold anyone on this estate chose, and none of them arms a CloudWatch '
      + 'alarm.';
  } else {
    detail =
      `${source} answered with ${total} rule(s): ${seeded} seeded demo, ${measured} not `
      + 'marked as seeded. A mixed list is badged Demo, because a Live badge over a list '
      + 'that contains plants would make the real rules indistinguishable from them.';
  }

  return { total, seeded, measured, badgeLive, detail };
}

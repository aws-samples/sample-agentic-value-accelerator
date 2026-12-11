/**
 * The arithmetic behind the "My Agents" workspace, extracted so it can be TESTED.
 *
 * This repo's vitest has no jsdom and no React Testing Library, so a `.tsx` panel cannot be
 * rendered in a unit test — only pure modules are reachable. Every number that reaches the
 * My Agents screen is therefore computed here, because this module's rules are the ones that
 * need a test rather than a comment: an unmeasured input is EXCLUDED, a MEASURED ZERO
 * survives, three buckets never two, and a share names its denominator.
 *
 * WHICH ENDPOINT, AND WHY NOT THE OBVIOUS ONE
 * -------------------------------------------
 * The obvious per-agent read is `GET /govern/operations/fleet/agents`, and it was MEASURED
 * and REFUSED (2026-10-27). It returns `health_score`, `metrics.*`, `open_incidents` and
 * `success_rate_pct` as NON-OPTIONAL Pydantic fields
 * (`backend/src/models/govern_operations.py:225-248`), so a null cannot travel over its wire
 * at all, and the values it emits for an unread agent are literal defaults:
 * `health_score = 50` (`govern_operations_service.py:1125-1126`),
 * `error_rate_pct = 0.0` and `success_rate_pct = 100.0 - error_rate`
 * (`:1092-1093`), `open_incidents` never assigned, and the CloudWatch exception handler
 * (`:1102-1104`) returns a bare `AgentHealthMetrics()` whose model default for
 * `success_rate_pct` is `100.0`. A 100% success rate over 0 invocations is a reassuring
 * verdict manufactured from a failed read, and the payload is bit-identical whether the
 * agent is idle or the read threw. No frontend `?? null` can recover that distinction —
 * the information is destroyed server-side.
 *
 * So this screen reads `GET /govern/fleet/exceptions` instead, whose row model
 * (`backend/src/models/govern_fleet.py:380-463`) makes every governance field
 * `Optional[...] = None` with "never 0 for an unscored agent" written on it, plus
 * `GET /govern/fleet/summary` for the fleet buckets. Both share the same `fleet:` TTL cache,
 * so their `source` strings agree by construction rather than by luck.
 *
 * WHAT THIS MODULE DELIBERATELY CANNOT DO
 * ---------------------------------------
 * It computes no per-agent invocation figure. See `fleetOriginDenominator`: the only honest
 * denominator for one is `origin.fleet_origin`, which was a MEASURED ZERO over the queried
 * window, and a share over zero is undefined rather than zero.
 */

/** The `—` used for an unmeasured value. Matches `KpiProvenance.NOT_MEASURED`. */
export const UNMEASURED = '—';

/**
 * The literal string the backend substitutes for an unmeasured `business_unit`.
 *
 * `backend/src/models/govern_fleet.py:22` — `NOT_DETERMINED = "not determined"` — reached
 * via `business_unit=a.get("business_unit") or NOT_DETERMINED`
 * (`govern_fleet_service.py:1304`), because the field is a non-optional `str` and cannot
 * carry a null. It is therefore a STRING SENTINEL, and it is truthy: `if (row.business_unit)`
 * is TRUE for an agent whose business unit nobody could read. 27 of 38 agents on this
 * account carry it (measured 2026-10-27), so treating it as a value would print "not
 * determined" as if it were a team name on 71% of the fleet.
 */
export const NOT_DETERMINED_SENTINEL = 'not determined';

/**
 * A text field's value, or `null` when there is nothing measured behind it.
 *
 * Collapses four distinct non-answers — `null`, `undefined`, `''` and the
 * `NOT_DETERMINED_SENTINEL` — onto one `null`, so a caller has exactly one thing to test.
 * Comparison is case-insensitive and trimmed because the sentinel reaches the wire through
 * prose-formatting code paths, and a `Not Determined` that slipped past an exact-match
 * check would render as a team name.
 */
export function textOrAbsent(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const t = v.trim();
  if (t === '') return null;
  if (t.toLowerCase() === NOT_DETERMINED_SENTINEL) return null;
  return t;
}

/**
 * Format a nullable count.
 *
 * `=== null` / `=== undefined`, never truthiness: `0` is falsy, so `n || UNMEASURED` would
 * print an em dash over a measured zero. On this payload a measured zero is the best news
 * available — `inventory_unreadable: 0` means every agent's attribution was established —
 * and hiding it would be an error in the alarming direction.
 */
export function fmtCount(n: number | null | undefined): string {
  if (n === null || n === undefined) return UNMEASURED;
  return n.toLocaleString();
}

/**
 * A percentage, or `UNMEASURED`.
 *
 * Returns UNMEASURED when either side is unmeasured OR the denominator is zero. The
 * zero-denominator guard is not defensive padding: `0 / 0` is `NaN` and `NaN.toFixed(1)`
 * renders the literal string `"NaN"`, while `1 / 0` is `Infinity`. Neither belongs on a
 * governance screen and neither is caught by a null check.
 *
 * A numerator of `0` over a real denominator correctly returns `"0.0%"`.
 */
export function sharePct(
  numerator: number | null | undefined,
  denominator: number | null | undefined,
): string {
  if (numerator === null || numerator === undefined) return UNMEASURED;
  if (denominator === null || denominator === undefined) return UNMEASURED;
  if (denominator === 0) return UNMEASURED;
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

// ───────────────────────────── fleet inventory buckets ─────────────────────────────

/**
 * The inventory partition as `/govern/fleet/summary` reports it.
 *
 * `measured` is `inventory_measured`, and it is the denominator — NOT `total`. `total`
 * includes the agents nothing could look at, so a share taken over it quietly counts every
 * UNREADABLE agent as attributed (in the denominator, not the numerator), which is an error
 * in the reassuring direction.
 */
export interface InventoryBuckets {
  /** `in_inventory` — the `ava:use-case-id` tag was READ and resolves to a registered use case. */
  attributable: number | null;
  /** `not_in_inventory` — the tag was READ and is not there. **This is the finding.** */
  untagged: number | null;
  /** `inventory_unreadable` — the tag could NOT be read. UNKNOWN, which is not an absence. */
  unreadable: number | null;
  /** `inventory_measured` — the honest denominator for the three counts above. */
  measured: number | null;
  /** `total` — the fleet size. NOT a denominator for the counts above. */
  total: number | null;
}

/** The fields of `/govern/fleet/summary` this screen reads. Structural, so a test can build one. */
export interface SummaryLike {
  total: number | null;
  in_inventory: number | null;
  not_in_inventory: number | null;
  inventory_unreadable: number | null;
  inventory_measured: number | null;
  use_case_resolution_measured: boolean;
}

/**
 * Lift the summary payload into the bucket shape.
 *
 * Nothing is defaulted. A missing summary yields all-null rather than all-zero, because an
 * absent fleet read and a fleet of zero agents are opposite conditions and the screen must
 * not render them the same.
 */
export function buckets(s: SummaryLike | null | undefined): InventoryBuckets {
  if (s === null || s === undefined) {
    return { attributable: null, untagged: null, unreadable: null, measured: null, total: null };
  }
  return {
    attributable: s.in_inventory ?? null,
    untagged: s.not_in_inventory ?? null,
    unreadable: s.inventory_unreadable ?? null,
    measured: s.inventory_measured ?? null,
    total: s.total ?? null,
  };
}

/**
 * Do the three buckets account for every agent whose attribution was looked at?
 *
 * `false` when ANY input is unmeasured, because an unanswerable question is not a passing
 * one. In JS `null + null === 0`, so a naive sum would have `0 === 0` evaluate TRUE for a
 * read that measured nothing and report a perfect partition over an empty measurement.
 *
 * Checked against `measured`, not `total`: `inventory_measured` is defined by the backend as
 * exactly the sum of the three (`client.ts` FleetSummary, `inventory_measured`), whereas
 * `total` can legitimately exceed it when a source is unreachable.
 */
export function bucketsPartition(b: InventoryBuckets): boolean {
  if (
    b.attributable === null
    || b.untagged === null
    || b.unreadable === null
    || b.measured === null
  ) {
    return false;
  }
  return b.attributable + b.untagged + b.unreadable === b.measured;
}

export type Coverage =
  /** `unreadable` is a measured 0 — every agent's attribution was established. */
  | 'complete'
  /** `unreadable > 0` — the other two counts are FLOORS over `measured`. */
  | 'floor'
  /** `unreadable` was not measured — it is unknown whether the counts cover the fleet. */
  | 'unknown';

/**
 * Which of the three coverage states this payload is in.
 *
 * Three-valued rather than a boolean, because `complete` and `unknown` are the two a boolean
 * would merge — and merging them is the bug: `!hasUnreadable` is TRUE both when every agent
 * was established and when nobody looked, since `null > 0` is FALSE in JS. The first
 * deserves a green "complete"; the second must never get one.
 */
export function coverage(unreadable: number | null | undefined): Coverage {
  if (unreadable === null || unreadable === undefined) return 'unknown';
  if (unreadable > 0) return 'floor';
  return 'complete';
}

// ───────────────────────────── per-agent attribution ─────────────────────────────

export type RowBucket =
  /** The row carries a `use_case_id`. Attributable. */
  | 'attributable'
  /** The row carries none AND the fleet read established every agent's attribution. */
  | 'untagged'
  /** The row carries none and this payload cannot say whether that is an absence. */
  | 'indeterminate';

/**
 * Which bucket ONE agent row falls in — and the reason this needs the fleet count too.
 *
 * `/govern/fleet/exceptions` rows carry `use_case_id` but NO per-row `scope_source`. So a
 * null `use_case_id` on a row is ambiguous in exactly the way the three-bucket rule exists
 * to catch: it is a measured absence (a shadow agent — the finding) only if the tag was
 * actually READ for that agent, and unreadable otherwise. The row does not say which.
 *
 * `/govern/fleet/summary`'s `inventory_unreadable` is what disambiguates it, and only in one
 * direction: a MEASURED ZERO there means no agent in the fleet was unreadable, so a null
 * `use_case_id` can only be an absence. Any other value — a positive count, or an unmeasured
 * one — leaves the row INDETERMINATE, because the fleet count does not say WHICH agents were
 * unreadable.
 *
 * Collapsing `indeterminate` into `untagged` is the defect this signature exists to prevent:
 * it converts a resolver or IAM gap into a governance finding, in the alarming direction. It
 * is not hypothetical here — `/govern/inventory-gate/status` reads `ListAgents` summaries
 * that carry no ARN and reports 7 unreadable over the SAME estate where
 * `/govern/fleet/summary` pays a `GetAgent` and reports 0 (both measured 2026-10-27).
 */
export function rowBucket(
  useCaseId: string | null | undefined,
  fleetUnreadable: number | null | undefined,
): RowBucket {
  if (textOrAbsent(useCaseId) !== null) return 'attributable';
  if (fleetUnreadable === null || fleetUnreadable === undefined) return 'indeterminate';
  if (fleetUnreadable > 0) return 'indeterminate';
  return 'untagged';
}

/** The fields of a `/govern/fleet/exceptions` row this screen reads. */
export interface AgentRowLike {
  id: string;
  name: string;
  business_unit: string;
  environment: string | null;
  scope_level: number | null;
  risk_score: number | null;
  open_incidents: number | null;
  has_policy: boolean | null;
  network_mode?: string | null;
  use_case_id?: string | null;
  use_case_name?: string | null;
  owner?: string | null;
  technical_owner?: string | null;
  lifecycle_status?: string | null;
  approval_status?: string | null;
  risk_classification?: number | null;
  region?: string | null;
}

/** The three row buckets, counted over a roster. */
export interface RowBucketCounts {
  attributable: number;
  untagged: number;
  indeterminate: number;
  total: number;
}

/**
 * Count the roster into row buckets.
 *
 * Returned counts are plain numbers because every row was SEEN — this is a census of an
 * array in hand, not a read that could fail. `total` is `rows.length`, so the three always
 * partition it by construction and a test can assert that.
 */
export function rowBucketCounts(
  rows: readonly AgentRowLike[],
  fleetUnreadable: number | null | undefined,
): RowBucketCounts {
  const c: RowBucketCounts = { attributable: 0, untagged: 0, indeterminate: 0, total: rows.length };
  for (const r of rows) c[rowBucket(r.use_case_id, fleetUnreadable)] += 1;
  return c;
}

// ───────────────────────────── per-field census ─────────────────────────────

/**
 * How many rows carry a MEASURED value for one field.
 *
 * This is the screen's answer to "what does each per-agent field actually resolve to": it is
 * rendered, not asserted in a comment, so an absence is explicit rather than a blank cell a
 * reader has to interpret.
 */
export interface FieldCensus {
  key: string;
  label: string;
  measured: number;
  unmeasured: number;
  total: number;
  /** What the field is read from, so a number never appears without its method. */
  method: string;
}

/**
 * Is this field measured on this row?
 *
 * The three traps this centralises, all of which have cost this repo before:
 *   - `has_policy === false` is MEASURED (measured-absent), and `!row.has_policy` would
 *     count it as unmeasured. `false` and `null` are different facts here.
 *   - `risk_score === 0` / `scope_level === 0` are measured values, and `|| 0` on either
 *     would be indistinguishable from an unscored agent — 0 is the LOWEST risk tier and
 *     would read as a clean bill of health.
 *   - `business_unit === 'not determined'` is a truthy STRING SENTINEL for unmeasured.
 */
function isMeasured(row: AgentRowLike, key: keyof AgentRowLike): boolean {
  const v = row[key];
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return textOrAbsent(v) !== null;
  // `false` and `0` both reach here and both are MEASURED. Do not add a truthiness test.
  return true;
}

/**
 * The fields rendered per agent, each with the method behind it.
 *
 * `owner` / `technical_owner` / `lifecycle_status` / `approval_status` /
 * `risk_classification` are declared on the bound USE CASE and reached through the agent's
 * tag — they are not agent-level ownership, and the method string says so, because "owner"
 * on an agent row otherwise reads as someone who owns that runtime.
 */
export const AGENT_FIELDS: readonly { key: keyof AgentRowLike; label: string; method: string }[] = [
  { key: 'use_case_id', label: 'Use case id', method: "the agent's own ava:use-case-id resource tag" },
  { key: 'use_case_name', label: 'Use case name', method: 'the use-case registry, joined on the tag' },
  { key: 'owner', label: 'Business owner', method: 'declared on the USE CASE, not on the agent' },
  { key: 'technical_owner', label: 'Technical owner', method: 'declared on the USE CASE, not on the agent' },
  { key: 'lifecycle_status', label: 'Lifecycle', method: "the use case's lifecycle status" },
  { key: 'approval_status', label: 'Approval', method: "the use case's GoNoGo gate outcome" },
  { key: 'risk_classification', label: 'Risk class', method: "the use case's 0-25 risk score" },
  { key: 'environment', label: 'Environment', method: 'environment/env/stage resource tag' },
  { key: 'scope_level', label: 'Autonomy scope', method: 'declared autonomy scope, 1-4' },
  { key: 'business_unit', label: 'Business unit', method: 'team or project resource tag' },
  { key: 'has_policy', label: 'Policy attached', method: 'guardrail association; unreadable for AgentCore runtimes' },
  { key: 'risk_score', label: 'Risk score', method: 'composite, computed per agent' },
  { key: 'network_mode', label: 'Network mode', method: 'AgentCore networkConfiguration.networkMode' },
  { key: 'open_incidents', label: 'Open incidents', method: 'Operations store, joined on affected_agents' },
  { key: 'region', label: 'Region', method: 'the governed region this agent was read from' },
];

/** Census every field in `AGENT_FIELDS` over the roster. */
export function fieldCensus(rows: readonly AgentRowLike[]): FieldCensus[] {
  return AGENT_FIELDS.map((f) => {
    let measured = 0;
    for (const r of rows) if (isMeasured(r, f.key)) measured += 1;
    return {
      key: String(f.key),
      label: f.label,
      measured,
      unmeasured: rows.length - measured,
      total: rows.length,
      method: f.method,
    };
  });
}

// ───────────────────────────── policy: existence is not coverage ─────────────────────────────

/**
 * Policy attachment in THREE buckets.
 *
 * `has_policy` is `Optional[bool]`, and all three values mean something different:
 *   `true`  — a policy was READ and is attached. The only one that is coverage.
 *   `false` — a policy was READ and there is none. A finding.
 *   `null`  — attachment could not be read at all. UNKNOWN, not a finding.
 *
 * Existence is not coverage, and this is where that rule has teeth: an attached guardrail is
 * not a PROVEN guardrail either. `attached` here means associated, nothing more — whether
 * the control actually fires is a separate measurement and lives on the Guardrail Efficacy
 * surface. So `attached` must never be rendered as a pass.
 */
export interface PolicyCensus {
  attached: number;
  absent: number;
  unmeasured: number;
  total: number;
}

export function policyCensus(rows: readonly AgentRowLike[]): PolicyCensus {
  const c: PolicyCensus = { attached: 0, absent: 0, unmeasured: 0, total: rows.length };
  for (const r of rows) {
    // `=== true` / `=== false`, never truthiness. `null` is falsy, so an `else` branch on
    // `if (r.has_policy)` would file every unreadable agent as measured-absent.
    if (r.has_policy === true) c.attached += 1;
    else if (r.has_policy === false) c.absent += 1;
    else c.unmeasured += 1;
  }
  return c;
}

// ───────────────────────────── invocation attribution ─────────────────────────────

/** The fields of `origin` on `/govern/models/invocations` this screen reads. */
export interface OriginLike {
  total: number;
  fleet_origin: number;
  measured: boolean;
  predicate: string;
}

/**
 * The ONLY denominator a per-agent invocation share may be taken over — or `null`, meaning
 * no such figure may be rendered at all.
 *
 * `AGENT_ATTRIBUTION_NOTE` (`backend/src/services/govern_invocations_service.py:225`, fetched
 * and rendered VERBATIM by this screen rather than paraphrased) ends: "Scope any per-agent
 * figure to the fleet-origin count, never to the invocation total." This function is that
 * sentence made executable. Passing `total_invocations` here is the error it exists to
 * prevent, and the error is not theoretical — a derived figure was repeated for a whole
 * session as an attribution ceiling when 92.3% of its denominator was a non-fleet Lambda.
 *
 * Returns `null` in three cases, all of which mean "render no share":
 *   - no origin payload: the query did not answer. Not a zero.
 *   - `measured === false`: the split is unmeasured, so `fleet_origin` carries no information.
 *   - `fleet_origin === 0`: a MEASURED zero, and a share over zero is UNDEFINED, not 0%.
 *
 * The third is the live state: 0 of 332 invocations over a 24h window were fleet-origin,
 * measured, predicate "STS session name begins 'BedrockAgentCore-'" (2026-10-27). So this
 * screen renders no per-agent invocation figure — which is the finding, not an omission.
 */
export function fleetOriginDenominator(o: OriginLike | null | undefined): number | null {
  if (o === null || o === undefined) return null;
  if (o.measured !== true) return null;
  if (o.fleet_origin <= 0) return null;
  return o.fleet_origin;
}

export type InvocationAttributionState =
  /** No origin payload — the query did not answer. */
  | 'unread'
  /** The payload answered but the split is not measured. */
  | 'unmeasured'
  /** Measured, and the fleet-origin count is zero: no per-agent share is defined. */
  | 'measured-zero'
  /** Measured and non-zero: a per-agent share COULD be scoped to it. */
  | 'scopeable';

/**
 * Which of the four invocation-attribution states we are in.
 *
 * Four-valued, and the first three are deliberately NOT merged. `unread` and `measured-zero`
 * are the pair that matters: "we could not read invocation origin" and "we read it and no
 * invocation came from the fleet" are opposite conditions, and a fall-through that landed
 * either on a reassuring verdict ("no unattributed traffic") or an alarming one ("the fleet
 * is dark") would be wrong about one of them.
 */
export function invocationAttributionState(
  o: OriginLike | null | undefined,
): InvocationAttributionState {
  if (o === null || o === undefined) return 'unread';
  if (o.measured !== true) return 'unmeasured';
  if (o.fleet_origin <= 0) return 'measured-zero';
  return 'scopeable';
}

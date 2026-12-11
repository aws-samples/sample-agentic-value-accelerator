/**
 * auditMetrics — Govern Audit & Incidents' contribution to the shared metric
 * contract. PROPOSED (see metricContract.ts).
 *
 * Two distinct things live here, kept deliberately separate:
 *  1. METRICS (ComputedMetric[]) — Incident Resolution Time (MTTR), open
 *     incidents, and resolution rate. These map to the workbook's Operational
 *     "Incident Resolution Time" KPI and feed the scorecard like the other
 *     module contributions.
 *  2. EVIDENCE (the audit-event feed) — the append-only examiner log. This is
 *     the workbook's "Critic Agent Audit Log" row. It is NOT a metric (it's the
 *     evidence substrate the metrics and risk signals are computed from), so it
 *     is exposed as its own accessor rather than shoehorned into a ComputedMetric.
 *
 * When live events are passed from governAuditApi.list(), metrics are computed
 * from them; otherwise falls back to static INCIDENT_SUMMARY.
 *
 * EMPTY IS NOT ABSENT
 * -------------------
 * Both accessors below used to test `liveEvents && liveEvents.length > 0`, which
 * folded two different states into one: "no array was passed" (nothing was read) and
 * "an array was passed and it is empty" (the Audit API answered, and the store is
 * empty). The second is a MEASURED ZERO. On an account whose audit table is empty —
 * `GET /api/v1/govern/audit/events` returns `[]` with HTTP 200 — that fold made the
 * panel render the mock INCIDENT_SUMMARY ("3 open", "82.4% resolved") underneath a
 * green `LiveDataBadge` whose own tooltip read "Metrics computed from 0 live events".
 *
 * The gate is now `liveEvents` presence alone: `undefined` means nothing was read and
 * the seeded summary is used (badged Demo by the caller); `[]` means the read
 * succeeded and every count is honestly zero.
 *
 * OPEN INCIDENTS IS NOT AN AUDIT-EVENT DERIVATION AT ALL
 * -----------------------------------------------------
 * `audit.open-incidents` used to be computed here, from audit events, by substring-matching
 * `flag`/`alert`/`paged` against each event's `action` string. That produced a GRADED
 * number: `expected 0 / actual 3 / Off Track` on `/govern/audit` → Metrics, at the same
 * instant `/govern/operations/operator?tab=incidents` correctly rendered `OPEN INCIDENTS —`
 * with the note "Incident store not reachable — no count taken". Two surfaces, one quantity,
 * one measured instant, two irreconcilable answers — and the fabricated one carried the
 * verdict. (Both the live and the fallback path happened to land on 3: the heuristic matched
 * one seeded `paged` action, and `INCIDENT_SUMMARY.open` is also 3.)
 *
 * The count now comes from the INCIDENT LIFECYCLE STORE — `GET
 * /api/v1/govern/operations/incidents`, the system of record — through the same
 * `status !== 'Resolved'` predicate `OpsOverview` and the AI Ops Incidents tab already use,
 * so the two surfaces can no longer disagree. When that store does not answer, the number is
 * WITHHELD (`actual: null`, `rag: 'na'`) and no verdict is produced. `Off Track` from a
 * fall-through is exactly as dishonest as `On Track` from one — an alarming false verdict is
 * still a false verdict, and it costs an on-call engineer a morning.
 *
 * And the other half, the one that gets forgotten: a store that ANSWERS and holds zero
 * unresolved incidents renders a real `0`, green, on track. That is a measurement and it
 * must survive. `summarizeIncidentStore` keys off the payload's own `reachable` flag, never
 * off `rows.length`, precisely so an empty-but-reachable read cannot be confused with a
 * failed one in either direction.
 *
 * A REACHABLE TABLE FULL OF PLANTS IS NOT A MEASUREMENT EITHER
 * ------------------------------------------------------------
 * All six rows in the reference account's store are demo seed written by
 * `scripts/demo/seed_ai_ops_demo.py`. `live: true` is the backend's honest answer about
 * the TRANSPORT — the table was reachable and it answered — and it is not an answer to
 * "is this row a measurement of my estate". This module graded those six anyway, which
 * published `expected 0 / actual 5 / Off Track` in red while
 * `/govern/operations?tab=incidents`, reading the SAME rows, badged every one of them
 * Demo. The predicate that told them apart existed in exactly one place this module could
 * not reach, because `IncidentStoreReading.rows` was narrowed to status+severity and
 * structurally excluded the two fields it reads. Both are now in the Pick and
 * `isSeededIncident` is IMPORTED, not restated, so the two surfaces cannot disagree.
 */
import { AUDIT_EVENTS } from '../mockData';
import type { AuditEvent } from '../mockData';
import type { Incident } from '../../../api/client';
import {
  isSeededIncident,
  type IncidentProvenanceFields,
} from '../operations/incidentProvenance';
import {
  type ComputedMetric,
  type MetricContribution,
  computeVariance,
  ragForVariance,
} from './metricContract';

/** MTTR target in minutes (workbook: incident resolution trending down/-40%). */
const MTTR_TARGET_MIN = 30;

/**
 * A read of the incident LIFECYCLE store (`GET /api/v1/govern/operations/incidents`) —
 * the system of record for "how many incidents are open".
 *
 * Structural, not the whole `Incident`: this module only ever needs the two fields the
 * predicate and the severity split are computed from, and a narrow type lets a test fixture
 * be two keys instead of a 20-field object. `useIncidents` returns full `Incident`s, which
 * satisfy this.
 */
export interface IncidentStoreReading {
  /**
   * The rows the store handed back. `[]` with `reachable: true` is a MEASURED ZERO.
   *
   * `title` and `tags` are in the Pick for ONE reason, and it is not display: they are
   * the only two fields `isSeededIncident` reads. Narrowing this to status+severity
   * STRUCTURALLY excluded the seeded-row predicate from this module — the type made the
   * honest computation unexpressible, so `audit.open-incidents` graded all six of the
   * reference account's demo plants as real and published a red "Open Incidents 5" while
   * `/govern/operations`, reading the same rows, badged every one of them as seed.
   * `useIncidents` returns full `Incident`s, which satisfy this.
   *
   * The two provenance fields are OPTIONAL (see `IncidentProvenanceFields`) so a narrow
   * two-key fixture still compiles — but they are now IN the type, which is what makes
   * the predicate reachable. A row that carries neither is unclassifiable and stays in
   * the measured bucket, where it is visible.
   */
  rows: ReadonlyArray<Pick<Incident, 'status' | 'severity'> & IncidentProvenanceFields>;
  /**
   * The store payload's OWN `live` flag. Never another payload's, never request success,
   * never an OR across sources. `GET /govern/operations/incidents` returns the standard
   * `live`/`source`/`note` triple; this is that `live`.
   */
  reachable: boolean;
  /** The store's own total, which may exceed `rows.length` when the response paginates. */
  total?: number | null;
}

/** The incident store's contribution, derived ONCE and read by both the row and the panel. */
export interface IncidentStoreSummary {
  /** True only when the store answered and said it was live. */
  measured: boolean;
  /**
   * Rows whose status is not 'Resolved' AND which are not demo seed. `null` when nothing
   * was measured — never 0.
   *
   * THE SEEDED ROWS ARE NOT IN HERE, and `seededOpen` is published beside it so the
   * number has a visible denominator: `0` here with `seededOpen: 5` says "the store
   * answered, five rows are open, and all five are plants", which is a different reading
   * from `0` with `seededOpen: 0` ("the store answered and nothing is open").
   */
  open: number | null;
  criticalOpen: number | null;
  highOpen: number | null;
  /**
   * Open rows carrying the demo seeder's markers — `isSeededIncident`, the SAME predicate
   * `/govern/operations` renders. Never graded, never summed into `open`; published only
   * as the denominator of the measured bucket. `null` when nothing was measured.
   */
  seededOpen: number | null;
  /** `open + seededOpen` — the total unresolved rows read. The honest headline count. */
  totalOpen: number | null;
  /** The third bucket, shipped so the split reads: open + resolvedInWindow === fetched. */
  resolvedInWindow: number | null;
  /** Rows actually returned by this page. */
  fetched: number | null;
  /** The store's own total across all pages. */
  total: number | null;
  /** True when `total > fetched`, so `open` is a FLOOR rather than a complete count. */
  isFloor: boolean;
}

/**
 * Collapse an incident-store read into the counts the open-incidents row and the panel both
 * need. ONE derivation, two readers — the contradiction this fix exists to remove came from
 * two surfaces computing the same quantity two different ways.
 *
 * Every count is `null` when nothing was measured, never 0. `null` and 0 are opposite
 * readings of an incident count: one is "we do not know", the other is "we looked and there
 * are none", and on an on-call surface the difference is the whole message.
 */
export function summarizeIncidentStore(reading?: IncidentStoreReading): IncidentStoreSummary {
  // `reachable` is the gate, NOT `rows.length`. An unreachable store and a reachable-empty
  // store both hand back zero rows, and they are opposite findings. Explicit `== null`
  // rather than `!reading`, because `{}` is truthy and `[]` is truthy and this file has
  // been bitten by that family of test before.
  if (reading == null || !reading.reachable) {
    return {
      measured: false,
      open: null,
      criticalOpen: null,
      highOpen: null,
      seededOpen: null,
      totalOpen: null,
      resolvedInWindow: null,
      fetched: null,
      total: null,
      isFloor: false,
    };
  }

  // THE PREDICATE. Identical to OpsOverview's (`i.status !== 'Resolved'`) and to the AI Ops
  // Incidents tab's, character for character, and that identity is the point: the fix is not
  // "compute a better number here", it is "stop computing it twice".
  const unresolved = reading.rows.filter(i => i.status !== 'Resolved');

  // THE SECOND PREDICATE, and it is IMPORTED rather than restated. `isSeededIncident` is
  // the one `/govern/operations` renders, so the two surfaces cannot disagree about which
  // of these rows is a plant — which is exactly how this module came to grade six demo
  // incidents as a red "Open Incidents 5" while the operations tab badged them seeded.
  const seededRows = unresolved.filter(isSeededIncident);
  const openRows = unresolved.filter(i => !isSeededIncident(i));
  const total = reading.total ?? null;

  return {
    measured: true,
    open: openRows.length,
    criticalOpen: openRows.filter(i => i.severity === 'Critical').length,
    highOpen: openRows.filter(i => i.severity === 'High').length,
    seededOpen: seededRows.length,
    totalOpen: unresolved.length,
    resolvedInWindow: reading.rows.filter(i => i.status === 'Resolved').length,
    fetched: reading.rows.length,
    total,
    // Explicit `!== null`: `null > n` is false but `null` compared the other way round is a
    // trap this repo has measured, so the null is excluded before the comparison runs.
    isFloor: total !== null && total > reading.rows.length,
  };
}

/**
 * The audit-event heuristic, kept ONLY as a disclosed floor and never as a graded value.
 *
 * An incident event whose `action` names a flag/alert/page is treated as still open. An
 * `AuditEvent` carries no status field, so this is the only signal the evidence feed offers.
 * It is a FLOOR on open incidents and nothing more — it cannot see an incident that was
 * opened without one of those three words in its action string, it cannot see one that was
 * closed, and it counts EVENTS rather than incidents, so two pages about one incident count
 * twice.
 *
 * It used to be the graded `actual` of `audit.open-incidents`. It is now only ever quoted in
 * that row's `note`, explicitly labelled, so a reader can see what the evidence feed implies
 * without the panel asserting it as the count. Returns a plain number: the `critical` and
 * `mttrMin` fields this function used to also return are gone, because nothing may be graded
 * from this substrate — see the two long notes in `auditMetricRows`.
 */
function openIncidentFloorFromAuditEvents(events: AuditEvent[]): number {
  const incidents = events.filter(e => e.category === 'incident');
  return incidents.filter(e =>
    e.action.includes('flag') || e.action.includes('alert') || e.action.includes('paged')
  ).length;
}

/** The open-incidents row's `note`. Long by design: it is the only place the reader can see
 *  which store was read, which predicate was applied, and what the evidence feed implies. */
function openIncidentsNote(store: IncidentStoreSummary, eventFloor: number | null): string {
  // Quoted as a floor, never as the count, and only when audit events were actually read.
  // `undefined` events would make "0 events name a flag/alert/page" an assertion about a
  // feed nobody opened.
  const floorSentence = eventFloor === null
    ? ''
    : ` Separately, and for reference only: ${eventFloor} of the audit events read name a `
      + 'flag/alert/page in their action string. That is a FLOOR implied by the evidence '
      + 'feed, not a count of open incidents, and it is deliberately not the graded value.';

  if (!store.measured) {
    return (
      'NOT MEASURED: the incident lifecycle store (GET /govern/operations/incidents) is the '
      + 'system of record for open incidents, and it did not answer, so no count was taken. '
      + 'The row is withheld rather than graded — "0 open / On Track" and "N open / Off '
      + 'Track" are both verdicts, and a read that failed is entitled to neither. This row '
      + 'used to be derived by substring-matching flag/alert/page against audit-event action '
      + 'strings, which published a graded "3 open · Off Track" while the AI Ops Incidents '
      + 'tab, reading the real store at the same instant, correctly showed an em dash.'
      + floorSentence
    );
  }

  const split =
    `Measured from the incident lifecycle store, the system of record: rows whose status is `
    + `not Resolved — the same predicate the AI Ops Incidents tab and Ops Overview apply, so `
    + `the two surfaces cannot disagree. ${store.open} open / ${store.resolvedInWindow} `
    + `resolved of ${store.fetched} fetched.`;

  // THE SEEDED DENOMINATOR, stated whenever there is one. Without this sentence a graded
  // "0 open · On Track" over a store whose every open row is a plant is true and
  // unreadable: the reader cannot tell it from an estate with no incidents at all.
  const seededSentence = store.seededOpen
    ? ` ${store.seededOpen} of the ${store.totalOpen} unresolved row(s) read are DEMO SEED `
      + 'written by scripts/demo/seed_ai_ops_demo.py (a demo-seed or AVA-DEMO-SEED tag, '
      + 'else a "[DEMO] " title prefix — the same predicate /govern/operations renders) '
      + 'and are excluded from the graded count. A seeded row read out of a real table is '
      + 'still a seeded row, and grading one is a fabricated verdict: these six rows used '
      + 'to publish a red "Open Incidents 5" here while the operations tab badged every '
      + 'one of them Demo.'
    : '';

  const zeroSentence = store.open === 0
    ? (store.seededOpen
        ? ' No unresolved row that is not demo seed was found: this 0 is a measurement of '
          + 'the non-seeded population, not a missing read and not an empty store.'
        : ' The store answered and holds no unresolved incidents: this 0 is a measurement, '
          + 'not a missing read.')
    : '';

  const floorWarning = store.isFloor
    ? ` A FLOOR, not a complete count: the store reports ${store.total} rows in total and `
      + `only ${store.fetched} were fetched, so there may be unresolved incidents this count `
      + 'cannot see.'
    : '';

  return split + seededSentence + zeroSentence + floorWarning + floorSentence;
}

/**
 * The Open Incidents tile's sub-caption. EXPORTED AND PURE so it can be value-asserted.
 *
 * `AuditMetricsPanel` built this string inline from `store.criticalOpen` / `highOpen` /
 * `resolvedInWindow`, which meant that once `open` became the measured-only bucket the
 * caption said "0 crit / 0 high" over a store holding five open demo rows — a silent
 * understatement with no disclosure anywhere on the tile. The seeded clause belongs in
 * the same string as the counts it is the denominator of, not in a comment.
 */
export function openIncidentsSubLabel(store: IncidentStoreSummary): string {
  if (store.open === null) return 'incident store not reachable — no count taken';
  const parts = [
    `${store.criticalOpen} crit / ${store.highOpen} high`
    + ` · ${store.resolvedInWindow} resolved (excluded)`,
  ];
  if (store.seededOpen) {
    parts.push(
      `${store.seededOpen} of ${store.totalOpen} open rows are demo seed (excluded)`,
    );
  }
  if (store.isFloor) {
    parts.push('a floor: the store holds more rows than were fetched');
  }
  return parts.join(' · ');
}

export function auditMetricRows(
  liveEvents?: AuditEvent[],
  incidentStore?: IncidentStoreReading,
): ComputedMetric[] {
  // A PASSED array is the measurement — including an empty one. Only `undefined`
  // (nothing was read) means the audit log was not opened, and in that case the floor is
  // null rather than 0: "0 events name a flag/alert/page" is an assertion about a feed
  // nobody opened. See the header note.
  const eventFloor = liveEvents != null
    ? openIncidentFloorFromAuditEvents(liveEvents)
    : null;

  // The incident lifecycle store, summarised once. Every count on it is null when the store
  // did not answer, and a real number — including a real 0 — when it did.
  const store = summarizeIncidentStore(incidentStore);

  // MTTR IS NEVER MEASURABLE HERE, so it is null on BOTH paths.
  //
  // This function was inverted: the live path correctly returned `mttrMin: null`, and
  // documented why — an `AuditEvent` carries no resolution timestamp, so nothing in
  // this data measures how long anything took to resolve, and falling back to the
  // TARGET makes an unmeasured metric read as exactly on target. But the fallback
  // path took `INCIDENT_SUMMARY.mttrMin` (28), a mock constant, and rendered it
  // through the same board-tier "Incident Resolution (MTTR)" row with a RAG colour
  // computed off it.
  //
  // So the COLD path fabricated a plausible number while the WARM path was honest —
  // the opposite of the safe direction, and worse because a fresh install is exactly
  // when a reader has least context to doubt it. Since the live path can never
  // produce a value, the mock was the only source of a non-null MTTR in the product.
  //
  // `computeVariance` / `ragForVariance` already return null / 'na' for a null
  // actual, which is the contract's documented behaviour, so the row renders as
  // unmeasured rather than disappearing — the metric stays visible and honest.
  const mttr = null;

  // THE RESOLUTION RATE IS NOT DERIVABLE EITHER, for exactly the same reason, so it is
  // null on BOTH paths alongside MTTR.
  //
  // It was `resolved / (open + resolved)` where `resolved = incidents.length - open` and
  // `open` counted events whose `action` string contains flag/alert/paged. Every incident
  // event missing those three words therefore counted as RESOLVED, which is a claim no
  // field in the data supports: this file already documents twice over that an AuditEvent
  // carries no resolution state, and correctly nulls MTTR on that basis — then computed a
  // rate from the same events anyway. It was labelled "(7d)" with no time window anywhere
  // in the derivation, and returned a flat 0 on an empty denominator, so an account with
  // no incidents at all published "0% resolved" in red.
  //
  // On the live-but-empty read that prompted this, the mock path was reached instead and
  // rendered 14/(14+3) = 82.4% under a green badge. Both paths were wrong; neither is
  // measurable from this substrate. computeVariance / ragForVariance return null / 'na'
  // for a null actual, so the row stays visible and reads as unmeasured.
  const resolutionRate: number | null = null;

  const rows: ComputedMetric[] = [];

  // Incident Resolution Time (MTTR) — lower is better. Board-tier operational KPI.
  {
    const { variance, variancePct } = computeVariance(MTTR_TARGET_MIN, mttr);
    rows.push({
      id: 'audit.mttr',
      label: 'Incident Resolution Time (MTTR)',
      tier: 'board',
      owningModule: 'audit',
      cadence: 'weekly',
      polarity: 'lower-is-better',
      unit: 'min',
      expected: MTTR_TARGET_MIN,
      actual: mttr,
      target: Math.round(MTTR_TARGET_MIN * 0.6),
      owner: 'CTO',
      source: 'Govern · Audit & Incidents — ITSM ticket analysis',
      variance,
      variancePct,
      rag: ragForVariance(variancePct, 'lower-is-better'),
    });
  }

  // Open incidents — lower is better; target 0.
  //
  // THE GRADED NUMBER COMES FROM THE INCIDENT LIFECYCLE STORE. NOT FROM AUDIT EVENTS.
  //
  // `actual` was `summary.open`: on the live path, the count of audit events whose `action`
  // string contains 'flag', 'alert' or 'paged'; on the cold path, `INCIDENT_SUMMARY.open`, a
  // mock constant. Both landed on 3 on the reference estate, and `expected: 0` + `actual: 3`
  // graded the row **Off Track** — at the same instant that
  // `/govern/operations/operator?tab=incidents`, reading the actual store, honestly rendered
  // `OPEN INCIDENTS —` because the store was unreachable. One surface said "no measurement
  // at all"; the other said 3 and raised an alarm about it.
  //
  // An alarming false verdict is not the safe direction of a fall-through. It is the same
  // defect as a false pass, and it is more expensive: `Off Track` on an incident count is
  // what sends somebody looking for three incidents that do not exist.
  //
  // So the row reads the system of record through `summarizeIncidentStore`, whose predicate
  // is OpsOverview's own (`status !== 'Resolved'`). Three outcomes, and the middle one is the
  // half that gets forgotten:
  //
  //   store unreachable  → actual null, rag 'na', NO verdict ("No Data" in MetricsTable)
  //   store reachable, 0 → actual 0, rag 'green', On Track. A MEASURED ZERO, and it renders
  //                        as a real 0, because withholding a true zero is its own lie
  //   store reachable, N → actual N, rag red when a Critical is open, else amber
  //
  // There is deliberately NO seeded fallback. The cold path does not get to invent a count
  // for a quantity that has a system of record; it gets to say it does not know.
  //
  // AND THE GRADED COUNT IS THE MEASURED BUCKET, NOT THE WHOLE STORE.
  //
  // All six incidents in the reference account's store are demo seed. They arrive with
  // `live: true` — the store's honest answer about the TRANSPORT — and this row graded
  // them, publishing `expected 0 / actual 5 / Off Track` in red, at the same instant
  // `/govern/operations` correctly badged every one of those rows Demo. An alarming
  // verdict manufactured from plants is the same defect as a reassuring one manufactured
  // from a failed read, and it costs the same on-call morning. So `summarizeIncidentStore`
  // splits them with the renderer's own `isSeededIncident`, `actual` is the non-seeded
  // count, and the seeded count is named in the note as its denominator.
  //
  // NOTE WHAT IS DELIBERATELY *NOT* DONE: a measured zero still grades GREEN, including
  // when it is zero because every open row was a plant. Dropping to 'na' there would
  // destroy this file's own "a measured zero must survive" contract — three paragraphs
  // above, and guarded by a test that asserts green for a reachable-empty store. The
  // honest shape is a real 0 with the plants disclosed, not a withheld number.
  {
    const open = store.open;
    rows.push({
      id: 'audit.open-incidents',
      label: 'Open Incidents',
      tier: 'management',
      owningModule: 'audit',
      cadence: 'daily',
      polarity: 'lower-is-better',
      unit: 'count',
      expected: 0,
      actual: open,
      target: 0,
      owner: 'Governance Lead',
      // The METHOD, on the wire beside the number: which store, and which rows were
      // excluded from it. A seeded/measured split whose predicate is not named is a
      // number nobody can check.
      source: store.measured
        ? 'Govern · AI Ops — incident lifecycle store (GET /govern/operations/incidents),'
          + ' demo-seeded rows excluded (isSeededIncident)'
        : 'Govern · AI Ops — incident lifecycle store did not answer (no count taken)',
      note: openIncidentsNote(store, eventFloor),
      // `expected` is 0, so variancePct is undefined by contract and the RAG bands on the
      // raw count instead. `variance` is the count itself when measured and null when not —
      // spelled out as `open` rather than `open ?? 0` so a withheld count cannot reappear
      // here as a reassuring zero variance.
      variance: open,
      variancePct: null,
      // Explicit `=== null` before the `=== 0` test: the whole defect class this guards
      // against is a null that behaves like a zero, and `null === 0` is false but
      // `null <= 0` is TRUE, so an ordering comparison here would silently grade an
      // unmeasured row green.
      rag: open === null
        ? 'na'
        : open === 0
          ? 'green'
          : (store.criticalOpen !== null && store.criticalOpen > 0) ? 'red' : 'amber',
    });
  }

  // Incident resolution rate — higher is better. NOT MEASURABLE from audit events.
  // The "(7d)" was dropped from the label: nothing in the derivation was ever windowed,
  // and a cadence claim on an unmeasured row is a second unsupported assertion.
  {
    const target = 0.9;
    const { variance, variancePct } = computeVariance(target, resolutionRate);
    rows.push({
      id: 'audit.resolution-rate',
      label: 'Incident Resolution Rate',
      tier: 'management',
      owningModule: 'audit',
      cadence: 'weekly',
      polarity: 'higher-is-better',
      unit: '%',
      expected: target,
      actual: resolutionRate,
      target,
      owner: 'Governance Lead',
      source: 'Govern · Audit & Incidents — requires incident resolution state',
      note: 'Not measured: an audit event records that something happened, not that it was '
        + 'closed, so no resolution rate is derivable from this feed. Wire the incident '
        + 'lifecycle store (GET /govern/operations/incidents, which carries status and '
        + 'resolved_at) to populate this row.',
      variance,
      variancePct,
      rag: ragForVariance(variancePct, 'higher-is-better'),
    });
  }

  return rows;
}

/**
 * The audit-event evidence feed (the "audit log" layer, not a metric). Callers
 * that want the examiner trail read this; the scorecard reads only the metrics.
 *
 * An EMPTY array is a measured empty trail and renders as one. Only `undefined` — nothing
 * was read — falls back to the seed. Returning seeded events for a store that was read and
 * found empty would put fabricated rows into an examiner-facing append-only log, which is
 * the worst place in the module for them.
 */
export function auditEvidenceFeed(limit = 8, liveEvents?: AuditEvent[]): AuditEvent[] {
  const source = liveEvents ?? AUDIT_EVENTS;
  return source.slice(0, limit);
}

/**
 * `incidentStore` is a SECOND, INDEPENDENT read and is threaded through separately on
 * purpose. The audit-event feed's liveness says nothing about whether the incident
 * lifecycle store answered, and vice versa — borrowing one payload's flag for the other's
 * number is the exact failure this module has already been corrected for twice.
 */
export function auditContribution(
  generatedAt: string,
  liveEvents?: AuditEvent[],
  incidentStore?: IncidentStoreReading,
): MetricContribution {
  return {
    owningModule: 'audit',
    generatedAt,
    metrics: auditMetricRows(liveEvents, incidentStore),
  };
}

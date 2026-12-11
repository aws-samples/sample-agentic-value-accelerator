/**
 * audit.open-incidents must not grade a store full of demo plants.
 *
 * THE DEFECT
 * ----------
 * All six incidents in the reference account's Operations store are demo seed written by
 * `scripts/demo/seed_ai_ops_demo.py`. They come back from DynamoDB with `live: true` —
 * the backend's honest answer about the TRANSPORT — and `auditMetrics` graded them,
 * publishing a red `expected 0 / actual 5 / Off Track` on the audit scorecard at the same
 * instant `/govern/operations?tab=incidents`, reading the SAME rows, badged every one of
 * them Demo.
 *
 * The predicate that tells them apart (`isSeededIncident`) was unreachable from this
 * module: `IncidentStoreReading.rows` was narrowed to `Pick<Incident,'status'|'severity'>`
 * and STRUCTURALLY excluded the only two fields it reads. A type made the honest
 * computation unexpressible.
 *
 * BOTH DIRECTIONS, EVERY TIME
 * ---------------------------
 * Excluding plants must not exclude anything else, and a MEASURED ZERO must still render
 * as a real green 0 — that contract is documented three times in auditMetrics.ts and has
 * its own tests in test_fleet_headline_and_audit_metrics.test.ts. So every "a plant is
 * excluded" assertion here is paired with "a genuine row is still graded", and the
 * partition `open + seededOpen === totalOpen` is asserted so neither bucket can eat the
 * other.
 *
 * The fixtures carry the `[DEMO] ` title prefix AND an `AVA-DEMO-SEED:<slug>` tag, which
 * is what the seeder writes — a one-marker fixture could not fail a predicate mutated to
 * require both.
 */
import { describe, it, expect } from 'vitest';
import type { Incident } from '../api/client';
import {
  auditMetricRows,
  openIncidentsSubLabel,
  summarizeIncidentStore,
  type IncidentStoreReading,
} from '../components/govern/metrics/auditMetrics';
import {
  DEMO_SEED_TAG,
  DEMO_SEED_MARKER,
  DEMO_TITLE_PREFIX,
} from '../components/govern/operations/incidentProvenance';

type StoreRow = Pick<Incident, 'status' | 'severity' | 'title' | 'tags'>;

/** A row the demo seeder wrote: prefix on the title AND the slug tag. */
const plant = (severity: Incident['severity'] = 'Critical'): StoreRow => ({
  status: 'Investigating',
  severity,
  title: `${DEMO_TITLE_PREFIX}Only 8 of 29 AgentCore runtimes are in the inventory`,
  tags: [DEMO_SEED_TAG, `${DEMO_SEED_MARKER}:inventory-gap`],
});

const real = (severity: Incident['severity'] = 'Critical'): StoreRow => ({
  status: 'Identified',
  severity,
  title: 'Latency breach on soctriage',
  tags: ['prod'],
});

const resolvedPlant = (): StoreRow => ({ ...plant(), status: 'Resolved' });

const reachable = (rows: StoreRow[], total?: number): IncidentStoreReading => ({
  rows,
  reachable: true,
  total: total ?? rows.length,
});

const UNREACHABLE: IncidentStoreReading = { rows: [], reachable: false, total: 0 };

const openRow = (store?: IncidentStoreReading) => {
  const r = auditMetricRows([], store).find(x => x.id === 'audit.open-incidents');
  if (!r) throw new Error('missing audit.open-incidents');
  return r;
};

describe('summarizeIncidentStore — the seeded bucket is split out, never graded', () => {
  it('keeps five plants out of the measured count and publishes them as the denominator', () => {
    // THE REFERENCE SHAPE. This is the exact state that published "Open Incidents 5" red.
    const s = summarizeIncidentStore(reachable([plant(), plant(), plant(), plant(), plant()]));
    expect(s.measured).toBe(true);
    expect(s.open).toBe(0);
    expect(s.seededOpen).toBe(5);
    expect(s.totalOpen).toBe(5);
  });

  it('does not let the seeded rows into criticalOpen / highOpen either', () => {
    // The RAG colour reads `criticalOpen`, so a seeded Critical would still paint the row
    // red even with `open` fixed. Both halves have to move together.
    const s = summarizeIncidentStore(reachable([plant('Critical'), plant('High')]));
    expect(s.criticalOpen).toBe(0);
    expect(s.highOpen).toBe(0);
  });

  it('still counts a genuine open row — the paired half', () => {
    const s = summarizeIncidentStore(reachable([real('Critical')]));
    expect(s.open).toBe(1);
    expect(s.criticalOpen).toBe(1);
    expect(s.seededOpen).toBe(0);
  });

  it('splits a mixed store rather than choosing one answer for it', () => {
    const s = summarizeIncidentStore(reachable([plant(), real(), real('High')]));
    expect(s.open).toBe(2);
    expect(s.seededOpen).toBe(1);
    expect(s.totalOpen).toBe(3);
  });

  it('partitions: open + seededOpen === totalOpen, so neither bucket can eat the other', () => {
    const s = summarizeIncidentStore(reachable([plant(), plant(), real(), real(), real()]));
    expect((s.open ?? 0) + (s.seededOpen ?? 0)).toBe(s.totalOpen);
    expect(s.totalOpen).toBe(5);
  });

  it('excludes a RESOLVED plant from both open buckets', () => {
    const s = summarizeIncidentStore(reachable([resolvedPlant()]));
    expect(s.open).toBe(0);
    expect(s.seededOpen).toBe(0);
    expect(s.totalOpen).toBe(0);
    expect(s.resolvedInWindow).toBe(1);
  });

  it('nulls BOTH buckets when the store did not answer — never 0', () => {
    const s = summarizeIncidentStore(UNREACHABLE);
    expect(s.open).toBeNull();
    expect(s.seededOpen).toBeNull();
    expect(s.totalOpen).toBeNull();
  });

  it('leaves an UNCLASSIFIABLE row in the measured bucket, where it is visible', () => {
    // The documented asymmetry. A row carrying neither a title nor tags (an older
    // backend, a narrow fixture) cannot be classified, and `false` here means "no seeding
    // marker found", not "proven genuine". It must stay in the total rather than be
    // silently moved out of a numerator — that is the direction that hides a real finding.
    const s = summarizeIncidentStore({
      rows: [{ status: 'Investigating', severity: 'Critical' }],
      reachable: true,
      total: 1,
    });
    expect(s.open).toBe(1);
    expect(s.seededOpen).toBe(0);
  });

  it('reports a genuine empty store as 0 seeded, not null', () => {
    // A reachable-empty read measured zero plants. That is a different fact from "nobody
    // looked", and both are different from "five plants".
    const s = summarizeIncidentStore(reachable([]));
    expect(s.open).toBe(0);
    expect(s.seededOpen).toBe(0);
  });
});

describe('audit.open-incidents — the graded verdict comes off the measured bucket', () => {
  it('grades a store of five plants as 0, not 5', () => {
    const r = openRow(reachable([plant(), plant(), plant(), plant(), plant()]));
    expect(r.actual).toBe(0);
    expect(r.variance).toBe(0);
  });

  it('does NOT raise a red Off Track verdict from seeded Critical rows', () => {
    const r = openRow(reachable([plant('Critical'), plant('Critical')]));
    // THE POSITIVE COMES FIRST, added 2026-11-05. Every assertion in this `it()` used to be
    // a `not.toBe`, and `not.toBe` PASSES against `undefined` (measured, vitest 4.1.2) — so
    // deleting `rag` from the row would have left this green while reporting that a verdict
    // is not red. "No red verdict" and "no verdict at all" are the two readings this whole
    // file exists to keep apart, so the grade is now stated rather than merely excluded.
    expect(r.rag).toBe('green');
    expect(r.rag).not.toBe('red');
    expect(r.rag).not.toBe('amber');
  });

  it('still grades a genuine open Critical red — the alarm has to survive', () => {
    expect(openRow(reachable([real('Critical')])).rag).toBe('red');
    expect(openRow(reachable([real('High')])).rag).toBe('amber');
  });

  it('keeps the measured zero GREEN, including when the zero is zero-after-exclusion', () => {
    // Deliberately NOT 'na'. Withholding a true zero is its own lie, and this file's
    // "a measured zero must survive" contract is guarded elsewhere for the empty store.
    expect(openRow(reachable([plant(), plant()])).rag).toBe('green');
    expect(openRow(reachable([])).rag).toBe('green');
  });

  it('withholds the number entirely when the store did not answer', () => {
    const r = openRow(UNREACHABLE);
    expect(r.actual).toBeNull();
    expect(r.rag).toBe('na');
  });

  it('names the plants and the predicate in the note — the detector with the number', () => {
    const r = openRow(reachable([plant(), plant(), real()]));
    expect(r.note).toMatch(/2 of the 3 unresolved row\(s\) read are DEMO SEED/i);
    expect(r.note).toContain('AVA-DEMO-SEED');
    expect(r.note).toContain('seed_ai_ops_demo.py');
  });

  it('says in the source which rows were excluded', () => {
    expect(openRow(reachable([plant()])).source).toMatch(/demo-seeded rows excluded/i);
  });

  it('does not claim a seeded exclusion when there was none', () => {
    const r = openRow(reachable([real()]));
    expect(r.note).not.toMatch(/DEMO SEED/i);
  });
});

describe('openIncidentsSubLabel — the tile caption discloses the exclusion', () => {
  it('names the seeded rows it left out', () => {
    const s = summarizeIncidentStore(reachable([plant(), plant(), plant()]));
    expect(openIncidentsSubLabel(s)).toContain('3 of 3 open rows are demo seed (excluded)');
  });

  it('prints the measured split and says nothing about seed when there is none', () => {
    const s = summarizeIncidentStore(reachable([real('Critical'), real('High')]));
    const label = openIncidentsSubLabel(s);
    expect(label).toContain('1 crit / 1 high');
    expect(label).not.toContain('demo seed');
  });

  it('says the store was not reachable rather than printing zeros', () => {
    expect(openIncidentsSubLabel(summarizeIncidentStore(UNREACHABLE)))
      .toMatch(/not reachable/i);
  });

  it('still discloses a floor beside the seeded clause', () => {
    const s = summarizeIncidentStore(reachable([plant(), real()], 99));
    const label = openIncidentsSubLabel(s);
    expect(label).toContain('demo seed');
    expect(label).toContain('a floor');
  });
});

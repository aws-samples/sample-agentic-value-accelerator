/**
 * THE AGGREGATOR'S EIGHTEEN SOURCES: a failed read is not a measured zero.
 *
 * `useGovernanceAggregator` fires eighteen API calls through one `Promise.allSettled`
 * (plus guardrail telemetry afterwards) and processed every one of them as:
 *
 *     if (deploymentsRes.status === 'fulfilled') setDeployments(deploymentsRes.value);
 *
 * On rejection the block does not run, the state keeps its initial `[]` / `0` / `null`,
 * and NOTHING records that the source failed. The one `catch` wrapping the block could
 * never fire, because `Promise.allSettled` never rejects. So `deployments.length === 0`
 * was ambiguous across every surface this hook feeds, and three of the fallbacks were
 * worse than ambiguous — a dead command-center read published `costAnomalies: 3` from
 * `ANOMALY_ALERTS.length`, a dead catalog read published `totalModels: 5`.
 *
 * Every assertion below pins one rule from the house doctrine:
 *   - a REJECTED source is never a measured zero;
 *   - a fulfilled `live: false` source is a THIRD state, distinct from both;
 *   - `live` is a floor and must be read with a measured/attempted COUNT;
 *   - an unmeasured input is EXCLUDED from a score, never defaulted to a midpoint;
 *   - no payload's liveness flag may be borrowed for another payload.
 *
 * The rejection strings here are REAL, captured 2026-10-22 by driving the actual
 * `api/client.ts` axios instance and its response interceptor against the live backend:
 * a bogus path on `127.0.0.1:8000` yields `Not Found`, port 59999 yields
 * `connect ECONNREFUSED 127.0.0.1:59999`, and a 1ms timeout yields
 * `timeout of 1ms exceeded`. They are pinned rather than paraphrased because the whole
 * point of keeping the error is that it tells an operator which of those three happened.
 *
 * vitest here has no jsdom, so the hook body cannot be rendered — the reduction logic is
 * extracted into `governanceSourceLiveness.ts` precisely so these rules are verifiable,
 * the established pattern in this module (`policyDriftDerive`,
 * `developerAiAnomalyDerive`, `dataGovernanceDerive`).
 */

import { describe, it, expect } from 'vitest';
import {
  GOVERNANCE_SOURCE_IDS,
  GOVERNANCE_SOURCES,
  SETTLED_BATCH_SOURCE_IDS,
  readSource,
  pendingSource,
  skippedSource,
  reduceSourceLiveness,
  measuredCount,
  measuredValue,
  sourceRenderState,
  allMeasured,
  blendScoreTerms,
  ratioTerm,
  type GovernanceSourceId,
} from '../components/govern/governanceSourceLiveness';

// Real axios/interceptor rejection texts — see the header note.
const NOT_FOUND = 'Not Found';
const ECONNREFUSED = 'connect ECONNREFUSED 127.0.0.1:59999';
const TIMEOUT_1MS = 'timeout of 1ms exceeded';

const ok = <T,>(value: T): PromiseSettledResult<T> => ({ status: 'fulfilled', value });
const rejected = <T,>(message: string): PromiseSettledResult<T> => ({
  status: 'rejected',
  reason: new Error(message),
});

/** An honest-degrade envelope, for the sources whose payload carries a triple. */
interface Triple {
  live?: boolean;
  source?: string;
  note?: string | null;
}
/** A rejection of a triple-carrying source — the common case below. */
const rejectedTriple = (message: string): PromiseSettledResult<Triple> =>
  rejected<Triple>(message);

// ───────────────────── The source table itself ─────────────────────

describe('source table', () => {
  it('covers the eighteen allSettled calls plus the deferred telemetry call', () => {
    expect(GOVERNANCE_SOURCE_IDS).toHaveLength(19);
    expect(SETTLED_BATCH_SOURCE_IDS).toHaveLength(18);
    expect(SETTLED_BATCH_SOURCE_IDS).not.toContain('guardrailTelemetry');
  });

  it('has a descriptor for every id, and no descriptor without an id', () => {
    for (const id of GOVERNANCE_SOURCE_IDS) {
      expect(GOVERNANCE_SOURCES[id], `missing descriptor for ${id}`).toBeDefined();
      expect(GOVERNANCE_SOURCES[id].id).toBe(id);
      expect(GOVERNANCE_SOURCES[id].label.length).toBeGreaterThan(0);
      expect(GOVERNANCE_SOURCES[id].endpoint.length).toBeGreaterThan(0);
    }
    expect(Object.keys(GOVERNANCE_SOURCES).sort()).toEqual([...GOVERNANCE_SOURCE_IDS].sort());
  });

  it('names the fabricated value for every source whose fallback is a mock literal', () => {
    // A `mock-literal` fallback without a stated value is how "this is mock" comments go
    // stale. If a source is downgraded to this fallback, it must say WHAT it invents.
    const literals = GOVERNANCE_SOURCE_IDS.filter(
      id => GOVERNANCE_SOURCES[id].fallback === 'mock-literal',
    );
    expect(literals.sort()).toEqual(
      ['commandCenter', 'compliancePosture', 'guardrailValidation', 'modelCatalog'].sort(),
    );
    for (const id of literals) {
      expect(GOVERNANCE_SOURCES[id].fallbackDetail, `${id} has no fallbackDetail`).toBeTruthy();
    }
    // Conversely: a source with no mock literal must not claim one.
    for (const id of GOVERNANCE_SOURCE_IDS) {
      if (GOVERNANCE_SOURCES[id].fallback !== 'mock-literal') {
        expect(GOVERNANCE_SOURCES[id].fallbackDetail).toBeNull();
      }
    }
  });

  it('marks guardrailValidation as a client-side literal with no endpoint', () => {
    // `guardrailValidationApi.getSummary()` is `Promise.resolve(MOCK_VALIDATION_SUMMARY)`.
    // Its promise ALWAYS fulfils, so without `clientSeeded` it would permanently inflate
    // the measured count and a total outage would read "1 of 19 measured".
    expect(GOVERNANCE_SOURCES.guardrailValidation.clientSeeded).toBe(true);
    expect(GOVERNANCE_SOURCES.guardrailValidation.endpoint).not.toMatch(/^GET /);
  });
});

// ───────────────────── A rejected source is not a measured zero ─────────────────────

describe('a rejected source is NOT a measured zero', () => {
  it('separates a healthy empty array from a dead endpoint', () => {
    // Both of these leave the aggregator's state at `[]`. That is the whole defect.
    const measuredEmpty = readSource('deployments', ok<unknown[]>([]));
    const dead = readSource('deployments', rejected<unknown[]>(ECONNREFUSED));

    expect(measuredEmpty.measured).toBe(true);
    expect(measuredEmpty.transport).toBe('fulfilled');
    expect(measuredCount(measuredEmpty, [])).toBe(0); // a measurement: render "0"

    expect(dead.measured).toBe(false);
    expect(dead.transport).toBe('rejected');
    expect(measuredCount(dead, [])).toBeNull(); // not a measurement: render an em dash

    // The two must not be equal on the one field a consumer will reach for.
    expect(measuredCount(measuredEmpty, [])).not.toBe(measuredCount(dead, []));
  });

  it('keeps the real axios message instead of flattening it to a generic string', () => {
    // Three different failures with three different remedies. A generic
    // "data unavailable" makes all three look like the same problem.
    expect(readSource('commandCenter', rejectedTriple(NOT_FOUND), p => p).error).toBe(NOT_FOUND);
    expect(readSource('useCases', rejected(ECONNREFUSED)).error).toBe(ECONNREFUSED);
    expect(readSource('modelCatalog', rejectedTriple(TIMEOUT_1MS), p => p).error).toBe(TIMEOUT_1MS);
  });

  it('survives a non-Error rejection without inventing a message', () => {
    const out = readSource('policies', { status: 'rejected', reason: 503 });
    expect(out.transport).toBe('rejected');
    expect(out.error).toBe('503');
  });

  it('reports a scalar as null when the source failed, never 0', () => {
    const dead = readSource('workloadIdentities', rejectedTriple(NOT_FOUND), p => p);
    // 42 would have been the value; the point is the source never answered.
    expect(measuredValue(dead, 42)).toBeNull();
    const live = readSource('workloadIdentities', ok({ total: 0, live: true }), p => p);
    expect(measuredValue(live, 0)).toBe(0); // a measured zero IS a value
  });

  it('treats NaN as not a measurement either', () => {
    const live = readSource('budgets', ok({ live: true }), p => p);
    expect(measuredValue(live, Number.NaN)).toBeNull();
    expect(measuredValue(live, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

// ─────────── A fulfilled live:false source is a THIRD state ───────────

describe('fulfilled-but-live:false is distinct from rejected', () => {
  it('produces a different record from a rejection', () => {
    const seeded = readSource(
      'budgets',
      ok({ live: false, source: 'aws-budgets', note: 'no budgets configured' }),
      p => p,
    );
    const dead = readSource('budgets', rejected<{ live: boolean }>(NOT_FOUND), p => p);

    // The transport axis separates them.
    expect(seeded.transport).toBe('fulfilled');
    expect(dead.transport).toBe('rejected');

    // The payload axis separates them too, and does NOT collapse into the transport.
    expect(seeded.payloadLive).toBe(false);
    expect(dead.payloadLive).toBeNull(); // nothing answered, so no claim either way

    // The backend's explanation survives on the seeded arm and cannot exist on the dead one.
    expect(seeded.payloadNote).toBe('no budgets configured');
    expect(seeded.error).toBeNull();
    expect(dead.payloadNote).toBeNull();
    expect(dead.error).toBe(NOT_FOUND);

    // Both are un-measured, which is the one thing they share.
    expect(seeded.measured).toBe(false);
    expect(dead.measured).toBe(false);
    // And only one of them is "seeded".
    expect(seeded.seeded).toBe(true);
    expect(dead.seeded).toBe(false);
  });

  it('distinguishes all three states of live for the same payload shape', () => {
    const live = readSource('modelCatalog', ok({ live: true, total: 123 }), p => p);
    const notLive = readSource('modelCatalog', ok({ live: false, total: 0 }), p => p);
    const failed = readSource('modelCatalog', rejected<{ live: boolean }>(TIMEOUT_1MS), p => p);

    expect([live.payloadLive, notLive.payloadLive, failed.payloadLive]).toEqual([true, false, null]);
    expect([live.measured, notLive.measured, failed.measured]).toEqual([true, false, false]);
    expect(new Set([live.payloadLive, notLive.payloadLive, failed.payloadLive]).size).toBe(3);
  });

  it('treats an ABSENT live flag as not-applicable, not as a denial', () => {
    // `/api/v1/deployments` returns a bare array with no envelope. Answering honestly
    // without a triple is not the same as answering `live: false`, and must not be
    // rendered as a denial.
    const bare = readSource('deployments', ok<unknown[]>([{ id: 'd1' }]));
    expect(bare.payloadLive).toBeNull();
    expect(bare.hasLivenessTriple).toBe(false);
    expect(bare.measured).toBe(true);
    expect(bare.seeded).toBe(false);

    // A payload that CARRIES a triple but omits `live` is also not claiming liveness,
    // but it is still a successful read.
    const omitted = readSource('budgets', ok({ source: 'aws-budgets' }), p => p);
    expect(omitted.payloadLive).toBeNull();
    expect(omitted.measured).toBe(true);
  });

  it('refuses truthy non-boolean live values', () => {
    const weird = readSource('gateways', ok({ live: 'yes' as unknown as boolean }), p => p);
    expect(weird.payloadLive).toBe(false); // `=== true`, not truthiness
    expect(weird.seeded).toBe(true);
  });

  it('never counts the client-side mock stub as measured even though it always fulfils', () => {
    const stub = readSource('guardrailValidation', ok({ passRate24h: 97.7 }));
    expect(stub.transport).toBe('fulfilled');
    expect(stub.answered).toBe(true);
    expect(stub.measured).toBe(false);
    expect(stub.seeded).toBe(true);
  });
});

// ───────────────────── Pending and skipped are their own states ─────────────────────

describe('pending and skipped', () => {
  it('pending is neither measured nor failed, and is NOT a zero', () => {
    const p = pendingSource('deployments');
    expect(p.transport).toBe('pending');
    expect(p.measured).toBe(false);
    expect(p.error).toBeNull();
    expect(measuredCount(p, [])).toBeNull();
    expect(sourceRenderState(p)).toBe('pending');
  });

  it('a missing settled result reads as pending rather than throwing', () => {
    expect(readSource<Triple>('budgets', null, p => p).transport).toBe('pending');
    expect(readSource<Triple>('budgets', undefined, p => p).transport).toBe('pending');
  });

  it('records WHY telemetry was skipped, which decides whether the skip is sound', () => {
    const soundSkip = skippedSource(
      'guardrailTelemetry',
      'No active guardrail in the measured fleet, so there is no telemetry to read.',
    );
    const unsoundSkip = skippedSource(
      'guardrailTelemetry',
      'The guardrail list did not answer, so the active-guardrail set is unknown.',
    );
    expect(soundSkip.skipReason).not.toBe(unsoundSkip.skipReason);
    // Either way nobody looked, so neither is a measurement.
    for (const s of [soundSkip, unsoundSkip]) {
      expect(s.transport).toBe('skipped');
      expect(s.measured).toBe(false);
      expect(s.error).toBeNull();
      expect(sourceRenderState(s)).toBe('unmeasured');
    }
  });
});

// ───────────────────── The census: measured over attempted ─────────────────────

describe('census', () => {
  it('counts measured over attempted correctly when some sources fail', () => {
    // 3 measured, 1 seeded by payload, 1 seeded by client stub, 2 rejected, 1 skipped.
    const reduced = reduceSourceLiveness([
      readSource('deployments', ok<unknown[]>([])),                                  // measured zero
      readSource('useCases', ok<unknown[]>([{ id: 'uc-1' }])),                       // measured
      readSource('budgets', ok({ live: true, total_limit: 6500 }), p => p),          // measured
      readSource('modelCatalog', ok({ live: false }), p => p),                       // seeded
      readSource('guardrailValidation', ok({ passRate24h: 97.7 })),                  // seeded (stub)
      readSource('commandCenter', rejected<{ live: boolean }>(NOT_FOUND), p => p),   // unmeasured
      readSource('compliancePosture', rejected<{ frameworks: [] }>(ECONNREFUSED)),   // unmeasured
      skippedSource('guardrailTelemetry', 'no active guardrail'),                    // skipped
    ]);

    expect(reduced.census.total).toBe(19); // every source, always — never the subset passed in
    expect(reduced.census.measured).toBe(3);
    expect(reduced.census.seeded).toBe(2);
    expect(reduced.census.unmeasured).toBe(2);
    expect(reduced.census.skipped).toBe(1);
    expect(reduced.census.pending).toBe(11);
    // `answered` is the transport question and deliberately overlaps measured + seeded.
    expect(reduced.census.answered).toBe(5);
  });

  it('partitions: measured + seeded + unmeasured + pending + skipped === total', () => {
    const reduced = reduceSourceLiveness([
      readSource('deployments', ok<unknown[]>([])),
      readSource('modelCatalog', ok({ live: false }), p => p),
      readSource('commandCenter', rejected<{ live: boolean }>(NOT_FOUND), p => p),
      skippedSource('guardrailTelemetry', 'no active guardrail'),
    ]);
    const c = reduced.census;
    expect(c.measured + c.seeded + c.unmeasured + c.pending + c.skipped).toBe(c.total);
  });

  it('does not shrink its denominator when a source is forgotten', () => {
    // A denominator that shrinks with the input is how "17 of 17 measured" gets printed
    // on an eighteen-source page.
    const reduced = reduceSourceLiveness([readSource('deployments', ok<unknown[]>([]))]);
    expect(reduced.census.total).toBe(GOVERNANCE_SOURCE_IDS.length);
    expect(reduced.ordered).toHaveLength(GOVERNANCE_SOURCE_IDS.length);
    // Every id is reachable, so no consumer ever gets `undefined`.
    for (const id of GOVERNANCE_SOURCE_IDS) {
      expect(reduced.sources[id]).toBeDefined();
      expect(reduced.sources[id].id).toBe(id);
    }
  });

  it('live is a FLOOR, and one measured source out of nineteen says so', () => {
    const reduced = reduceSourceLiveness([
      readSource('deployments', ok<unknown[]>([{ id: 'd1' }])),
      ...SETTLED_BATCH_SOURCE_IDS.filter(id => id !== 'deployments').map(id =>
        readSource(id, rejected(ECONNREFUSED)),
      ),
      readSource('guardrailTelemetry', rejectedTriple(ECONNREFUSED), p => p),
    ]);
    expect(reduced.live).toBe(true);                 // the floor holds
    expect(reduced.census.measured).toBe(1);         // and the count refuses to overstate it
    expect(reduced.census.total).toBe(19);
    expect(reduced.census.unmeasured).toBe(18);
    // So a badge gated on `live` alone would be wrong, and `allMeasured` is the honest gate.
    expect(allMeasured(reduced, GOVERNANCE_SOURCE_IDS)).toBe(false);
    expect(allMeasured(reduced, ['deployments'])).toBe(true);
  });

  it('live is false when every source failed', () => {
    const reduced = reduceSourceLiveness(
      GOVERNANCE_SOURCE_IDS.map(id => readSource(id, rejected(ECONNREFUSED))),
    );
    expect(reduced.live).toBe(false);
    expect(reduced.census.measured).toBe(0);
    expect(reduced.census.unmeasured).toBe(19);
  });

  it('live is false while everything is still in flight, so nothing flashes', () => {
    const reduced = reduceSourceLiveness([]);
    expect(reduced.live).toBe(false);
    expect(reduced.census.pending).toBe(19);
    expect(reduced.failed).toHaveLength(0);
    expect(reduced.fabricating).toHaveLength(0); // a cold load is not fabricating yet
    expect(reduced.note).toBe('Reading all governance sources.');
  });
});

// ───────────────────── Fabricated fallbacks ─────────────────────

describe('fabricated fallbacks', () => {
  it('flags only the sources that did not answer AND invent a non-zero value', () => {
    const reduced = reduceSourceLiveness([
      // Answered: its mock fallback exists but is not in use.
      readSource('modelCatalog', ok({ live: true, total: 123 }), p => p),
      // Did not answer: `summary.totalModels` is about to read the literal 5, and
      // `summary.costAnomalies` the literal 3 from ANOMALY_ALERTS.
      readSource('commandCenter', rejected<{ live: boolean }>(NOT_FOUND), p => p),
      readSource('compliancePosture', rejected<{ frameworks: [] }>(TIMEOUT_1MS)),
      // Answered, but seeded — so it IS fabricating.
      readSource('guardrailValidation', ok({ passRate24h: 97.7 })),
      // Did not answer, but its fallback is only an ambiguous empty array.
      readSource('deployments', rejected<unknown[]>(ECONNREFUSED)),
    ]);
    expect(reduced.fabricating.map(o => o.id).sort()).toEqual(
      ['commandCenter', 'compliancePosture', 'guardrailValidation'].sort(),
    );
    expect(reduced.census.fabricating).toBe(3);
    // `deployments` failed but is not fabricating — a different, lesser problem.
    expect(reduced.failed.map(o => o.id)).toContain('deployments');
    expect(reduced.fabricating.map(o => o.id)).not.toContain('deployments');
  });

  it('names the failed sources in the note instead of just counting them', () => {
    // "2 sources unavailable" does not say which two, which defeats the whole point of
    // keeping a per-source record.
    const reduced = reduceSourceLiveness([
      readSource('deployments', ok<unknown[]>([])),
      readSource('commandCenter', rejected<{ live: boolean }>(NOT_FOUND), p => p),
      readSource('modelCatalog', rejected<{ live: boolean }>(TIMEOUT_1MS), p => p),
    ]);
    expect(reduced.note).toContain('1 of 19 governance sources measured');
    expect(reduced.note).toContain(GOVERNANCE_SOURCES.commandCenter.label);
    expect(reduced.note).toContain(GOVERNANCE_SOURCES.modelCatalog.label);
    expect(reduced.note).toContain('not measurements');
  });
});

// ───────────────────── Render states ─────────────────────

describe('sourceRenderState', () => {
  it('maps the four transports to the four badge decisions', () => {
    expect(sourceRenderState(pendingSource('budgets'))).toBe('pending');
    expect(sourceRenderState(readSource('budgets', ok({ live: true }), p => p))).toBe('measured');
    expect(sourceRenderState(readSource('budgets', ok({ live: false }), p => p))).toBe('seeded');
    expect(sourceRenderState(readSource('budgets', rejectedTriple(NOT_FOUND), p => p))).toBe('unmeasured');
    expect(sourceRenderState(skippedSource('guardrailTelemetry', 'x'))).toBe('unmeasured');
  });

  it('a measured ZERO still reports measured, so it renders as 0 not an em dash', () => {
    const zero = readSource('deployments', ok<unknown[]>([]));
    expect(sourceRenderState(zero)).toBe('measured');
    expect(measuredCount(zero, [])).toBe(0);
  });

  it('an undefined outcome reads as pending rather than crashing a render', () => {
    expect(sourceRenderState(undefined)).toBe('pending');
    expect(measuredCount(undefined, [1, 2, 3])).toBeNull();
  });
});

// ───────────────────── No borrowed liveness ─────────────────────

describe('no payload may borrow another payload\'s liveness', () => {
  it('keeps each payload\'s flag on its own record', () => {
    // The specific trap with eighteen independent sources: budgets live, catalog dead.
    const reduced = reduceSourceLiveness([
      readSource('budgets', ok({ live: true, source: 'aws-budgets' }), p => p),
      readSource('modelCatalog', ok({ live: false, source: 'bedrock' }), p => p),
      readSource('commandCenter', rejected<{ live: boolean }>(NOT_FOUND), p => p),
    ]);
    expect(reduced.sources.budgets.payloadLive).toBe(true);
    expect(reduced.sources.budgets.payloadSource).toBe('aws-budgets');
    expect(reduced.sources.modelCatalog.payloadLive).toBe(false);
    expect(reduced.sources.modelCatalog.payloadSource).toBe('bedrock');
    expect(reduced.sources.commandCenter.payloadLive).toBeNull();
    expect(reduced.sources.commandCenter.payloadSource).toBeNull();
  });

  it('the extractor only ever sees its own payload', () => {
    const seen: unknown[] = [];
    readSource('budgets', ok({ live: true, marker: 'budgets' }), p => {
      seen.push(p);
      return p;
    });
    readSource('gateways', ok({ live: false, marker: 'gateways' }), p => {
      seen.push(p);
      return p;
    });
    expect(seen).toEqual([
      { live: true, marker: 'budgets' },
      { live: false, marker: 'gateways' },
    ]);
  });

  it('allMeasured requires EVERY named source, not any of them', () => {
    const reduced = reduceSourceLiveness([
      readSource('budgets', ok({ live: true }), p => p),
      readSource('commandCenter', rejected<{ live: boolean }>(NOT_FOUND), p => p),
    ]);
    expect(allMeasured(reduced, ['budgets'])).toBe(true);
    expect(allMeasured(reduced, ['budgets', 'commandCenter'])).toBe(false);
    // An empty set is not a liveness claim.
    expect(allMeasured(reduced, [])).toBe(false);
  });
});

// ───────────────────── Score terms: EXCLUDED, never defaulted ─────────────────────

describe('unmeasured score terms are excluded, not defaulted', () => {
  it('excludes a term whose source did not answer', () => {
    // The old code: `deployments.length > 0 ? ratio : 50`. A dead endpoint contributed a
    // confident 50 out of 100 to an executive trust score.
    const term = ratioTerm('Deployed ratio', 0, 0, /* measured */ false);
    expect(term.include).toBe(false);
    const { score, basis } = blendScoreTerms([
      { name: 'Compliance baseline', value: 60, include: true },
      term,
    ]);
    expect(score).toBe(60); // the dead term is gone, not averaged in as 50
    expect(basis.termsMeasured).toBe(1);
    expect(basis.termsTotal).toBe(2);
    expect(basis.excluded).toEqual(['Deployed ratio']);
    expect(basis.fabricated).toBe(false);
  });

  it('excludes a MEASURED but empty estate too, because 0/0 is undefined', () => {
    // Measured as of 2026-10-22: /api/v1/deployments returns `[]` on this account, so
    // this is the live case, not a hypothetical. A fleet of zero has no ratio.
    const term = ratioTerm('Deployed ratio', 0, 0, /* measured */ true);
    expect(term.include).toBe(false);
    expect(term.value).toBe(0); // and the value is never read, because include is false
  });

  it('includes a measured ratio, including a genuine 0%', () => {
    const allFailed = ratioTerm('Active guardrail ratio', 0, 12, true);
    expect(allFailed.include).toBe(true);
    expect(allFailed.value).toBe(0);
    const { score, basis } = blendScoreTerms([allFailed]);
    expect(score).toBe(0); // a measured 0 is a real score, unlike an excluded term
    expect(basis.fabricated).toBe(false);
  });

  it('returns null, not a midpoint, when nothing was measured', () => {
    const { score, basis } = blendScoreTerms([
      ratioTerm('Active guardrail ratio', 0, 0, false),
      ratioTerm('Deployed ratio', 0, 0, false),
      { name: 'Compliance + maturity baseline', value: 0, include: false },
    ]);
    expect(score).toBeNull();
    expect(basis.termsMeasured).toBe(0);
    expect(basis.termsTotal).toBe(3);
    expect(basis.fabricated).toBe(true);
  });

  it('the basis denominator distinguishes one measured term from three', () => {
    const one = blendScoreTerms([
      { name: 'a', value: 90, include: true },
      { name: 'b', value: 0, include: false },
      { name: 'c', value: 0, include: false },
    ]);
    const three = blendScoreTerms([
      { name: 'a', value: 90, include: true },
      { name: 'b', value: 90, include: true },
      { name: 'c', value: 90, include: true },
    ]);
    // Identical score, very different claims — which is why the basis must travel with it.
    expect(one.score).toBe(three.score);
    expect(one.basis.termsMeasured).not.toBe(three.basis.termsMeasured);
  });

  it('reproduces the live account, where the excluded term was the fabricated one', () => {
    // MEASURED against the running backend 2026-10-22:
    //   /api/v1/govern/guardrails/list   → 7 non-deleted, 7 active      → 100%
    //   /api/v1/deployments              → []  (a MEASURED empty estate) → 0/0, excluded
    //   /api/v1/govern/compliance/posture→ total_pass 24 / total_controls 826 → 3%
    //   /api/v1/maturity                 → []  (no composites)
    //
    // OLD: round((100 + 50 + 3) / 3) = 51, where that 50 was the `: 50` fallback firing
    // on a measured-empty deployments list — an invented third of an executive score.
    // NEW: round((100 + 3) / 2) = 52, blended from the two terms that measured something,
    // and `termsMeasured` says it was two of three.
    const guardrail = ratioTerm('Active guardrail ratio', 7, 7, true);
    const deployed = ratioTerm('Deployed ratio', 0, 0, true);
    const baseline = { name: 'Compliance + maturity baseline', value: 3, include: true };

    expect(guardrail.value).toBe(100);
    expect(deployed.include).toBe(false);

    const { score, basis } = blendScoreTerms([guardrail, deployed, baseline]);
    expect(score).toBe(52);
    expect(basis.termsMeasured).toBe(2);
    expect(basis.termsTotal).toBe(3);
    expect(basis.excluded).toEqual(['Deployed ratio']);
    expect(basis.fabricated).toBe(false);

    // The old arithmetic, for contrast — the number the page actually showed.
    expect(Math.round((100 + 50 + 3) / 3)).toBe(51);
  });

  it('clamps to the 0-100 domain and rounds once', () => {
    expect(blendScoreTerms([{ name: 'a', value: 140, include: true }]).score).toBe(100);
    expect(blendScoreTerms([{ name: 'a', value: -20, include: true }]).score).toBe(0);
    expect(
      blendScoreTerms([
        { name: 'a', value: 50, include: true },
        { name: 'b', value: 51, include: true },
      ]).score,
    ).toBe(51); // 50.5 → 51
  });

  it('drops a non-finite term rather than poisoning the whole score with NaN', () => {
    const { score, basis } = blendScoreTerms([
      { name: 'a', value: 80, include: true },
      { name: 'b', value: Number.NaN, include: true },
    ]);
    expect(score).toBe(80);
    expect(basis.termsMeasured).toBe(1);
    expect(basis.excluded).toEqual(['b']);
  });
});

// ───────────────────── The end-to-end shape of a partial outage ─────────────────────

describe('a realistic partial outage', () => {
  it('degrades only the sources that failed', () => {
    // The live account on 2026-10-22, with three sources knocked out by the three real
    // failure modes captured against the running backend.
    const outcomes = [
      readSource('guardrails', ok<unknown[]>(new Array(13).fill({}))),
      readSource('deployments', ok<unknown[]>([])),                                 // genuinely empty
      readSource('useCases', ok<unknown[]>(new Array(9).fill({}))),
      readSource('maturity', ok<unknown[]>([])),
      readSource('frontierAgents', ok<unknown[]>(new Array(4).fill({}))),
      readSource('businessCases', ok<unknown[]>(new Array(5).fill({}))),
      readSource('operatingModels', ok<unknown[]>([])),
      readSource('serviceApprovals', ok<unknown[]>([])),
      readSource('guardrailValidation', ok({ passRate24h: 97.7 })),                 // client stub
      readSource('policies', ok<unknown[]>(new Array(2).fill({}))),
      readSource('awsAgents', ok({ live: true, total: 38 }), p => p),
      readSource('harnesses', ok({ harnesses: [] })),
      readSource('workloadIdentities', ok({ live: true, total: 42 }), p => p),
      readSource('gateways', ok({ live: true, total: 1 }), p => p),
      readSource('commandCenter', rejected<{ live: boolean }>(NOT_FOUND), p => p),  // bogus path
      readSource('compliancePosture', rejected<{ frameworks: [] }>(ECONNREFUSED)),  // dead port
      readSource('modelCatalog', rejected<{ live: boolean }>(TIMEOUT_1MS), p => p), // 1ms timeout
      readSource('budgets', ok({ live: true, total_limit: 6500 }), p => p),
      readSource('guardrailTelemetry', ok({ live: true, total_invocations: 0 }), p => p),
    ];
    const reduced = reduceSourceLiveness(outcomes);

    expect(reduced.census).toEqual({
      total: 19,
      measured: 15,
      seeded: 1,
      unmeasured: 3,
      pending: 0,
      skipped: 0,
      answered: 16,
      fabricating: 4, // the three dead ones that invent + the client stub
    });

    // Fifteen surfaces keep working.
    expect(reduced.sources.budgets.measured).toBe(true);
    expect(reduced.sources.awsAgents.measured).toBe(true);
    // The genuinely empty estate still reports a measured zero, not an outage.
    expect(measuredCount(reduced.sources.deployments, [])).toBe(0);
    expect(reduced.failed.map(o => o.id)).not.toContain('deployments');
    // The three that died each keep their own distinct diagnosis.
    expect(reduced.failed.map(o => [o.id, o.error])).toEqual([
      ['commandCenter', NOT_FOUND],
      ['compliancePosture', ECONNREFUSED],
      ['modelCatalog', TIMEOUT_1MS],
    ]);
    // A measured telemetry zero is a real zero: CloudWatch was read and reported none.
    expect(reduced.sources.guardrailTelemetry.measured).toBe(true);
    expect(measuredValue(reduced.sources.guardrailTelemetry, 0)).toBe(0);
  });

  it('an unsound telemetry skip is visible when the guardrail list failed', () => {
    // Guardrails rejected → `activeGuardrails` is `[]` for transport reasons → telemetry
    // is skipped → `guardrailEvents24h` / `policyViolations` / `recentGuardrailBlocks` all
    // read 0. Those three zeros are not measurements and this is what says so.
    const reduced = reduceSourceLiveness([
      readSource('guardrails', rejected<unknown[]>(ECONNREFUSED)),
      skippedSource(
        'guardrailTelemetry',
        'The guardrail list did not answer, so the active-guardrail set is unknown.',
      ),
    ]);
    expect(reduced.sources.guardrails.measured).toBe(false);
    expect(reduced.sources.guardrailTelemetry.transport).toBe('skipped');
    expect(reduced.sources.guardrailTelemetry.skipReason).toContain('did not answer');
    expect(measuredValue(reduced.sources.guardrailTelemetry, 0)).toBeNull();
  });
});

// Type-level guard: a typo in a source id must fail the build, not read `undefined`.
const _idIsClosed: GovernanceSourceId = 'budgets';
void _idIsClosed;

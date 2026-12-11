/**
 * "ACTIVE GUARDRAILS" COUNTED EVERY STATUS.
 *
 * `total_guardrails` is `len(guardrails)` with no status predicate, and the multi-region
 * merge sums those unfiltered counts. `ConfigGuardrailsSideBySide` rendered that number
 * under the label "Active Guardrails", beside a Live badge — so a fleet of 7 guardrails of
 * which 2 were CREATING and 1 had FAILED read as "7 Active".
 *
 * The project already had the status-aware counts (`activeCount` on READY, plus
 * `draftCount` and `failedCount`) in `useGuardrailMetrics`, and that panel bypassed the
 * hook entirely and fetched the endpoint directly — which is how two definitions of
 * "active" came to exist in one module. There is now one, `guardrailStatusCensus`, and
 * the hook uses it too.
 *
 * Latent on this estate today (measured: 7 of 7 READY), so the fixtures below deliberately
 * cross the branch the code tests — a 7/7-READY fixture would have left the un-predicated
 * count passing.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeOnly } from './sourceText';
import { guardrailStatusCensus, BEDROCK_READY_STATE } from '../components/govern/useGuardrailMetrics';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const sbsSrc = codeOnly(readFileSync(join(GOVERN, 'ConfigGuardrailsSideBySide.tsx'), 'utf8'));
const hookSrc = codeOnly(readFileSync(join(GOVERN, 'useGuardrailMetrics.ts'), 'utf8'));

// A fleet that CROSSES the branch: not every guardrail is READY.
const MIXED = [
  { status: 'READY' },
  { status: 'READY' },
  { status: 'READY' },
  { status: 'READY' },
  { status: 'CREATING' },
  { status: 'UPDATING' },
  { status: 'FAILED' },
];

describe('the census separates READY from the total', () => {
  it('counts each status and keeps the total as the denominator', () => {
    const c = guardrailStatusCensus(MIXED, 7);
    expect(c.total).toBe(7);
    expect(c.ready).toBe(4);
    expect(c.draft).toBe(2);
    expect(c.failed).toBe(1);
    expect(c.other).toBe(0);
    // THE DEFECT: `ready` must not equal the raw total on a mixed fleet.
    expect(c.ready).not.toBe(c.total);
  });

  it('the four buckets always sum to the total', () => {
    for (const fixture of [MIXED, [], [{ status: 'READY' }], [{ status: 'SOMETHING_NEW' }]]) {
      const c = guardrailStatusCensus(fixture);
      expect(c.ready + c.draft + c.failed + c.other).toBe(c.total);
    }
  });

  it('a status this build does not classify lands in `other`, not in READY', () => {
    const c = guardrailStatusCensus([{ status: 'READY' }, { status: 'ARCHIVED' }]);
    expect(c.ready).toBe(1);
    expect(c.other).toBe(1);
  });

  it('a declaredTotal larger than the rows makes the surplus `other`, never READY', () => {
    // A partial read: the payload says 10 exist but only 3 rows came back.
    const c = guardrailStatusCensus([{ status: 'READY' }, { status: 'READY' }, { status: 'FAILED' }], 10);
    expect(c.total).toBe(10);
    expect(c.ready).toBe(2);
    expect(c.other).toBe(7);
  });

  it('a declaredTotal smaller than the rows does not lose rows', () => {
    const c = guardrailStatusCensus(MIXED, 2);
    expect(c.total).toBe(7);
  });

  it('an empty fleet is all zeros, not a fabricated one', () => {
    expect(guardrailStatusCensus([])).toEqual({ total: 0, ready: 0, draft: 0, failed: 0, other: 0 });
  });

  it('READY is the one state treated as live and enforcing', () => {
    expect(BEDROCK_READY_STATE).toBe('READY');
  });
});

describe('the tile label matches the number under it', () => {
  it('no label claims "Active Guardrails" over an un-predicated count', () => {
    expect(sbsSrc).not.toContain('Active Guardrails');
    expect(sbsSrc).not.toContain('{guardrailStats.total}</div>');
  });

  it('the tile renders the census total with the READY count beside it', () => {
    expect(sbsSrc).toContain('{guardrailStats.census.total}');
    expect(sbsSrc).toContain('{guardrailStats.census.ready} of {guardrailStats.census.total} READY');
  });

  it('the panel uses the shared census rather than its own filter', () => {
    expect(sbsSrc).toContain('guardrailStatusCensus(');
    expect(sbsSrc).not.toContain("g.status === 'READY'");
  });
});

describe('there is exactly one definition of active', () => {
  it('the hook no longer inlines its own three status filters', () => {
    expect(hookSrc).not.toContain("guardrailTelemetry!.guardrails.filter(g => g.status === 'READY')");
    expect(hookSrc).not.toContain("guardrailTelemetry!.guardrails.filter(g => g.status === 'FAILED')");
    expect(hookSrc).toContain('guardrailStatusCensus(guardrailTelemetry!.guardrails');
  });
});

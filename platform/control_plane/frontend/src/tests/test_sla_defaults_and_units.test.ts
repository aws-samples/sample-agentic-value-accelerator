/**
 * SLA DEFAULTS WERE MICROSERVICE NUMBERS, AND THE UNIT MAPPING LOST A FACTOR OF 1000.
 *
 * All three findings here came from measuring the reference fleet on 2026-11-24 rather than
 * from reading code: 11 live AgentCore runtimes with real p99 Latency data, min 9,432 ms,
 * median 38,373 ms, max 46,206 ms.
 *
 * 1. EVERY TEMPLATE CEILING PASSED 0 OF 11. The tiers were 50 / 200 / 500 / 1000 ms --
 *    web-service numbers against multi-turn LLM work. A correctly behaving fleet read
 *    BREACHED on all four, including Dev/Test at 1000 ms against a fastest agent of 9.4
 *    SECONDS. The replacement ladder discriminates: 15s->2/11, 30s->3/11, 45s->10/11,
 *    60s->11/11. A tier nothing meets and a tier everything meets are equally useless.
 *
 * 2. `'s'` COLLAPSED TO `'ms'`, a 1000x misstatement on the number a breach is read from.
 *    A target authored as "2 s" stored `target_unit: 'ms'` with the value unchanged. The
 *    backend has always accepted 's' and converts it (_SLA_LATENCY_UNITS_PER_MS: s ->
 *    0.001), so the collapse discarded information the evaluator wanted.
 *
 * 3. THROUGHPUT WAS UNCREATABLE. Its unit is a time denominator, nothing mapped to one,
 *    inferTargetUnit returned null and the caller refused the payload -- so no throughput
 *    target could be created through this UI at all. The `req/s` the metric list offered
 *    mapped to null as well.
 *
 * AVAILABILITY DEFAULTS ARE DELIBERATELY UNCHANGED, and that is asserted below so a future
 * reader does not "finish the job". Those targets are volume-dependent, not
 * workload-dependent: expressing 99.9% needs >=1000 invocations and this fleet measured 38
 * a month, but that is one sparse estate rather than a fact about agents. The backend
 * reports sample size and flags an inexpressible target at runtime, which is the honest
 * handling; lowering the default to fit this demo would overfit the template.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const CENTER = codeOnly(
  readFileSync(join(__dirname, '..', 'components', 'govern', 'operations', 'SLACenter.tsx'), 'utf8'),
);
const DATA = codeOnly(
  readFileSync(join(__dirname, '..', 'components', 'govern', 'operations', 'useSLAData.ts'), 'utf8'),
);

// The measured distribution the ladder is answerable to.
const MEASURED_P99_MS = [
  9431.58, 14832.0, 24276.81, 30118.0, 35513.0, 38372.51,
  38767.69, 40060.79, 40166.16, 44086.76, 46205.54,
];

describe('SLA latency templates are in agent time', () => {
  const ceilings = Array.from(CENTER.matchAll(/latencyP99:\s*(\d+)/g)).map(m => Number(m[1]));

  it('offers four ceilings, none of them a microservice number', () => {
    expect(ceilings).toHaveLength(4);
    for (const c of ceilings) {
      expect(c).toBeGreaterThanOrEqual(5000);
    }
    // The specific old values, pinned so a revert is caught by name.
    for (const old of [50, 200, 500, 1000]) {
      expect(ceilings).not.toContain(old);
    }
  });

  it('every tier is achievable by at least one measured runtime', () => {
    // A ceiling nothing can meet marks a healthy fleet red and teaches operators to
    // ignore the page. This is the assertion the old defaults failed 4/4.
    for (const c of ceilings) {
      const pass = MEASURED_P99_MS.filter(v => v <= c).length;
      expect(pass, `ceiling ${c}ms passes ${pass}/11 measured runtimes`).toBeGreaterThan(0);
    }
  });

  it('the tiers discriminate rather than all passing everything', () => {
    // If every tier passed all 11 the ladder would carry no information either.
    const strictest = Math.min(...ceilings);
    const passAtStrictest = MEASURED_P99_MS.filter(v => v <= strictest).length;
    expect(passAtStrictest).toBeLessThan(MEASURED_P99_MS.length);
  });

  it('no two tiers share a ceiling, and each grades a different population', () => {
    // Checking only the strictest tier let a mutation raising Production Critical to
    // 60000ms survive -- it would then have been identical to Dev/Test, so an operator
    // picking the strictest template would have got the loosest grading under a name
    // promising the opposite. A duplicate rung is a ladder lying about its own resolution.
    expect(new Set(ceilings).size).toBe(ceilings.length);
    const populations = ceilings.map(c => MEASURED_P99_MS.filter(v => v <= c).length);
    expect(new Set(populations).size).toBe(ceilings.length);
  });

  it('keeps the availability defaults, which are volume- not workload-dependent', () => {
    expect(CENTER).toMatch(/availability:\s*99\.99/);
    expect(CENTER).toMatch(/availability:\s*99\.9\b/);
  });
});

describe('unit inference is per metric type', () => {
  it('takes the metric type, because the same unit means different things', () => {
    expect(DATA).toMatch(/function inferTargetUnit\(\s*unit: string,\s*metricType: string\s*\)/);
  });

  it('never collapses seconds into milliseconds', () => {
    // The 1000x bug: `if (unit === 'ms' || unit === 's') return 'ms';`
    expect(DATA).not.toMatch(/unit === 'ms' \|\| unit === 's'\) return 'ms'/);
    expect(DATA).toMatch(/return 's'/);
  });

  it('maps throughput to a time denominator so it can be created at all', () => {
    expect(DATA).toContain('per_hour');
    expect(DATA).toContain('per_second');
    expect(DATA).toContain('per_day');
  });

  it('still refuses a unit it cannot justify, rather than guessing', () => {
    // The fall-through must stay null: a wrong unit is worse than a rejected create,
    // because the target then exists and reports a number against the wrong scale.
    expect(DATA).toMatch(/default:\s*return null;/);
  });
});

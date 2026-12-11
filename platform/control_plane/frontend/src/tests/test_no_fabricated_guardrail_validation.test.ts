/**
 * Guardrail validation must never publish a fabricated pass rate.
 *
 * WHAT WAS THERE, removed 2026-11-20. `api/client.ts` held a 74-line
 * `MOCK_VALIDATION_SUMMARY` asserting `passRate24h: 97.7`, four suites, thirteen test
 * cases and a set of named "recent runs" with ids like `run-001`. Three API functions
 * served it, and `getSummary`'s own comment said `// Mock - would call
 * /api/v1/guardrails/validation/summary` -- a route a backend grep confirms does not
 * exist and never did.
 *
 * WHY THIS ONE MATTERED MORE THAN MOST FABRICATIONS. A pass rate is the single most
 * misleading field on a control-effectiveness surface: 97.7% says the guardrails were
 * tested and nearly all passed. It rendered on the Command Center, which is the page
 * someone looks at to decide whether the estate is safe.
 *
 * THE COUNTS ARE NULL, NEVER 0 AND NEVER 100, and that is the property these tests pin.
 * Zero reads as a total failure of the controls and 100 as a flawless one; both are
 * assertions about a suite that did not run. The real measurement exists elsewhere
 * (`/govern/controls/guardrail-efficacy`, which probes the actual guardrails through
 * ApplyGuardrail) and the note points at it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const CLIENT = join(process.cwd(), 'src', 'api', 'client.ts');

/** Source with comments stripped, so an assertion is not satisfied by the comment that
 *  describes the line -- a failure mode this repo has paid for repeatedly. Every mention
 *  of the old mock left in the tree is prose explaining its removal. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

describe('guardrail validation publishes no fabricated data', () => {
  const code = codeOnly(readFileSync(CLIENT, 'utf8'));

  it('extracts a non-trivial amount of code, so the assertions are not vacuous', () => {
    expect(code.length).toBeGreaterThan(20000);
  });

  it('has no MOCK_VALIDATION_SUMMARY', () => {
    expect(code).not.toContain('MOCK_VALIDATION_SUMMARY');
  });

  it('does not hardcode a pass rate', () => {
    // The specific invented value, and any sibling that looks like a hand-written rate
    // on this object.
    expect(code).not.toContain('passRate24h: 97.7');
    expect(code).toMatch(/passRate24h:\s*null/);
  });

  it('reports the three counts as null rather than 0 or 100', () => {
    for (const field of ['passRate24h', 'failedTests24h', 'criticalFailures24h']) {
      const re = new RegExp(`${field}:\\s*(null|0|100)`);
      const m = code.match(re);
      expect(m, `${field} must be present in the unmeasured summary`).toBeTruthy();
      expect(
        m![1],
        `${field} is ${m![1]} -- 0 reads as a total control failure and 100 as a ` +
          `flawless one. Both assert something about a suite that did not run.`,
      ).toBe('null');
    }
  });

  it('carries the honest-degrade triple and names where the real measurement lives', () => {
    // SCOPED TO THE SUMMARY OBJECT, not the whole file. A first version asserted
    // `code.toContain('guardrail-efficacy')` and SURVIVED a mutation that removed the
    // pointer from the note -- because `client.ts` also defines a real
    // guardrail-efficacy API function elsewhere, and the bare assertion was satisfied by
    // that unrelated line. Found by mutation; it is the "satisfied by a sibling line"
    // trap, and the fix is to bound the region being asserted over.
    const start = code.indexOf('const UNMEASURED_VALIDATION_SUMMARY');
    expect(start, 'the unmeasured summary object must exist').toBeGreaterThan(-1);
    const end = code.indexOf('\n};', start);
    expect(end, 'the summary object must be terminated').toBeGreaterThan(start);
    const summary = code.slice(start, end);

    expect(summary).toMatch(/live:\s*false/);
    expect(summary).toContain('not-implemented');
    // The note must point a reader at the measurement that DOES exist, or an honest
    // empty is merely a dead end.
    expect(summary).toContain('guardrail-efficacy');
  });

  it('keeps no invented run ids', () => {
    expect(code).not.toMatch(/['"]run-00\d['"]/);
    expect(code).not.toMatch(/['"]suite-00\d['"]/);
  });
});

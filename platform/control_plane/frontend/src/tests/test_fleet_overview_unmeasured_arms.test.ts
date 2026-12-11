/**
 * `FleetOverview.tsx`: four places where an UNMEASURED value was rendered as a measured one.
 *
 * All four were found by an audit on 2026-11-12 and fixed the same day. They are grouped
 * here because they are one defect wearing four costumes -- a value that is absent being
 * published as though it had been read -- and because on every one of these metrics the
 * fabricated value is the FLATTERING direction, so none of them looks like a bug on screen.
 *
 * These are SOURCE assertions, not render tests: vitest runs without a DOM in this repo
 * (no `.test.tsx` exists and the config collects only `src/**` `.test.ts`), so the
 * component cannot be mounted. Source assertions have a documented failure mode here --
 * a positive needle is satisfied by the COMMENT that describes the line -- so every
 * positive assertion below runs over `codeOnly(...)` with block comments stripped, and
 * every claim that lives in a comment is asserted on ORDER instead.
 *
 * Mutation-proven: see `.scratch_registry_layout/mutate_fleet.mjs` for the applied set.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const SRC = join(process.cwd(), 'src/components/govern/FleetOverview.tsx');
const raw = readFileSync(SRC, 'utf8');

/** Strip block and line comments so a needle cannot be satisfied by prose about the code. */
function codeOnly(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}
const code = codeOnly(raw);

describe('a provider with no readable governance contributes nothing, not zero', () => {
  it('the governance triple is nullable, so an unread provider cannot be a compliant-zero', () => {
    expect(code).toContain('compliant: number | null;');
    expect(code).toContain('review_needed: number | null;');
    expect(code).toContain('blocked: number | null;');
  });

  it('the live non-AWS overlay writes null, never 0', () => {
    // The whole construct, not a fragment: `compliant: null` alone would also match a
    // type annotation or an unrelated initialiser.
    expect(code).toContain('{ count: inv.total, compliant: null, review_needed: null, blocked: null }');
    // And the fabricated form must be gone from CODE. It legitimately survives in the
    // comment that documents the fix, which is why this runs over `codeOnly`.
    expect(code).not.toContain('{ count: inv.total, compliant: 0, review_needed: 0, blocked: 0 }');
  });

  it('the rate divides by the MEASURED population, not the whole fleet', () => {
    expect(code).toContain('governanceMeasuredAgents');
    // The exact old denominator must not return. `totalAgents` still exists and is still
    // rendered as a count, so the assertion names the division specifically.
    expect(code).not.toContain('(totalCompliant / totalAgents)');
  });

  it('null is excluded from the numerators by FILTERING, not by ?? 0 on the whole fleet', () => {
    // `sum + (stat.compliant ?? 0)` over ALL providers is the original bug wearing a
    // nullish operator: the agent stays in the denominator while contributing 0 compliant.
    // The guard is that the reduce runs over `governanceMeasured`, a filtered list.
    expect(code).toContain("governanceMeasured = activeProviders.filter(([, stat]) => stat.compliant !== null)");
    expect(code).toContain('governanceMeasured.reduce');
  });

  it('the disclosure badge tracks unread governance, not non-AWS liveness', () => {
    expect(code).toContain('governanceUnreadAgents > 0 && <MockDataBadge');
    // The inverted original: the badge was REMOVED when the non-AWS data went live.
    expect(code).not.toContain('{!nonAwsLive && <MockDataBadge');
  });
});

describe('a null that cannot become a number must not render inside a measured arm', () => {
  it('blockedCount is branched on null rather than interpolated bare', () => {
    expect(code).toContain('effectiveGuardrailMetrics.blockedCount === null');
  });

  it('the null arm says it is unmeasured rather than rendering an empty gap', () => {
    // React renders `null` as nothing, so the old markup was an amber empty space followed
    // by the bare word "blocked".
    const nullArm = code.slice(code.indexOf('effectiveGuardrailMetrics.blockedCount === null'));
    expect(nullArm.slice(0, 700)).toContain('NotMeasuredChip');
  });
});

describe('every tile is gated on its OWN payload liveness', () => {
  it('the CPU tile reads resourceUsage.live, not the runtime-metrics flag', () => {
    expect(code).toContain('resourceUsage?.live');
  });

  it('the CPU total comes from the server, not a second client-side sum', () => {
    expect(code).toContain('resourceUsage.total_cpu_vcpu_hours');
    // Two implementations of one sum can disagree, and the client's carried no coverage.
    expect(code).not.toContain('sum + r.cpu_vcpu_hours');
  });

  it('the CPU tile has an unmeasured arm, which it did not have as hand-rolled markup', () => {
    const tile = code.slice(code.indexOf('label="CPU (vCPU-hrs)"'));
    expect(tile.slice(0, 900)).toContain('unmeasuredHint');
  });
});

describe('the demo-chain badge interrogates the rendered value', () => {
  it('isDemo is reference equality against the fixture, not a duplicated predicate', () => {
    expect(code).toContain('isDemo = chains === DEMO_CHAINS');
    // The duplicate it replaced. Two copies of one condition 85 lines apart meant either
    // seeded chains with no Demo chip, or real chains labelled Demo.
    expect(code).not.toContain("isDemo = useCases.filter(uc => uc.ai_type === 'Agentic AI'");
  });

  it('the fixture it compares against still exists under that exact name', () => {
    // Guards the assertion above from passing vacuously if DEMO_CHAINS were renamed:
    // `chains === DEMO_CHAINS` would then not compile, but this file would still be green
    // on the string alone, so pin the declaration too.
    expect(code).toMatch(/const DEMO_CHAINS\s*:/);
  });
});

describe('the gate itself is not vacuous', () => {
  it('codeOnly strips comments but keeps code, so negative assertions mean something', () => {
    expect(codeOnly('/* compliant: 0 */ const x = 1;')).not.toContain('compliant: 0');
    expect(codeOnly('/* note */ const kept = 2;')).toContain('const kept = 2');
    expect(codeOnly('// compliant: 0\nconst y = 3;')).not.toContain('compliant: 0');
  });

  it('is reading a real file of the expected size', () => {
    // A path typo would make every `not.toContain` pass over an empty string.
    expect(raw.length).toBeGreaterThan(50_000);
    expect(code).toContain('function FleetOverview');
  });
});

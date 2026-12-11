/**
 * DEAD CODE CARRYING FABRICATED VERDICTS, AND A BILLABLE READ NOBODY CONSUMED.
 *
 * Five artefacts read as shipped capability while rendering nowhere. Two of them were
 * worse than dead:
 *
 *   `FleetRiskPosture.tsx` graded agents healthy/watch/gap purely from the autonomy-scope
 *   distribution while CAPTIONING it "graded against per-scope dimension floors", and
 *   rendered a green "No gaps - all agents meet floor" off a `controlGaps = []` DEFAULT.
 *   Its gate covered only tiles 1-2 and could not tell an omitted prop from a measured
 *   all-zero.
 *
 *   `useDataGovernance`'s `accessEntries` memo stamped `accessLevel: 'admin'` on every
 *   entry — a permissions verdict with no source — and `awsRegion: 'us-east-1'` on the
 *   guardrail branch, which is simply wrong in a multi-region estate whose payload
 *   carries a `region` field. (`awsAccount: 'shared'` on the same branch IS a documented
 *   sentinel and was not the defect.) Nothing read the field, so the obvious next step
 *   for anyone building an access surface was to render it.
 *
 *   `GuardrailsCoverage.tsx` hard-coded "(24h)" on a 30-day window and ignored the hook's
 *   contract to gate on `bedrockLive`. Its ONE valuable arm — the `m == null`
 *   "not measured, this is not a measured zero" branch — was the only place that
 *   distinction was drawn, so it is ported into `ConfigGuardrailsSideBySide`, which had
 *   no arm for `invocations === 0` at all: the block simply vanished and nothing was said.
 *
 *   `useAwsCostEnhanced` fetched `/cost/agent-costs` on every cold mount of the dashboard
 *   tab — three AWS fan-outs including a TAG-GroupBy `GetCostAndUsage` — and the sole
 *   caller omits the field. `should_cache=lambda r: r.live` with `live=len(agents) > 0`
 *   means the empty case is never cached, so it re-ran in full every mount, and because
 *   `end()` sits in the `allSettled().finally()` the unused request gated the render of
 *   the four panels that ARE used.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { codeOnly } from './sourceText';

const SRC = join(__dirname, '..');
const GOVERN = join(SRC, 'components', 'govern');
const read = (p: string) => codeOnly(readFileSync(p, 'utf8'));

/** Every .ts/.tsx under src/, recursively. */
function allSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) allSources(full, out);
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

const DELETED = ['FleetRiskPosture', 'GuardrailsCoverage'];

/**
 * The deleted modules an arbitrary source text imports. The gate's own predicate, kept
 * separate so it can be shown to be non-vacuous.
 *
 * MATCHES BOTH FORMS, and the second one was the whole point of the comment below without
 * ever being implemented: `from '…/Name'` AND `import('…/Name')`. The original inline
 * regex required the literal `from`, so `lazy(() => import('./GuardrailsCoverage'))` — the
 * exact case the test's own comment claimed to catch "that tsc would miss" — was not
 * matched by it. Found 2026-11-09 by writing the non-vacuity check the file did not have.
 */
function deletedImportsIn(source: string): string[] {
  return DELETED.filter((name) =>
    new RegExp(`(?:from|import\\()\\s*['"][^'"]*/${name}['"]`).test(source),
  );
}

/**
 * THE LIST'S OWN SIZE AND MEMBERSHIP, PINNED — because deleting an entry silently narrows
 * every assertion in the first describe block.
 *
 * Mutation-confirmed open on 2026-11-09: `DELETED` reduced to `['FleetRiskPosture']` left
 * this file at 13 passed / 0 failed. Both consumers iterate the list — the per-name
 * `existsSync` and the repo-wide import scan — so an entry's only consumer is a loop over
 * itself, and removing it removes its own check along with it.
 *
 * WHY A CARDINALITY PIN AND NOT A DERIVED POPULATION. Every other gate in this file reads
 * an independent source: `allSources` walks the filesystem, the memo gates read the hook,
 * the side-by-side gates read the surviving component. This list cannot, because its
 * members are files that DO NOT EXIST — a filesystem walk enumerates what is present,
 * never what was deliberately removed. Git history is the only external record of a
 * deletion and it is not a population a test can hold steady. So the membership and the
 * length are stated: adding a name is free, removing one has to be argued for in a diff.
 */
describe('the deleted-component list cannot quietly shrink', () => {
  it('is exactly the two names, each distinct and non-empty', () => {
    expect(DELETED).toEqual(['FleetRiskPosture', 'GuardrailsCoverage']);
    expect(new Set(DELETED).size).toBe(2);
    for (const name of DELETED) expect(name.trim()).toBeTruthy();
  });

  it('and the import predicate over it detects BOTH import forms, per name', () => {
    // Non-vacuity, per name and per form. Without this the pin above would survive a
    // `deletedImportsIn` gutted to `return []`, which is the other half of the same hole —
    // and it is not hypothetical: the `import(` form really was unmatched until this test
    // was written.
    for (const name of DELETED) {
      expect(deletedImportsIn(`import X from '../govern/${name}';`), `static: ${name}`)
        .toEqual([name]);
      expect(deletedImportsIn(`const X = lazy(() => import('./${name}'));`), `lazy: ${name}`)
        .toEqual([name]);
    }
    // ...and it does not fire on an unrelated import, or on a longer identifier that
    // merely starts with a deleted name.
    expect(deletedImportsIn("import { Icon } from './icons';")).toEqual([]);
    expect(deletedImportsIn("import X from './FleetRiskPostureRow';")).toEqual([]);
  });
});

describe('the two dead components are gone and nothing imports them', () => {
  for (const name of DELETED) {
    it(`${name}.tsx no longer exists`, () => {
      expect(existsSync(join(GOVERN, `${name}.tsx`))).toBe(false);
    });
  }

  // 20s, NOT the 5s default. This walks and READS every file under src/ (hundreds), so
  // its cost is I/O, and vitest runs test FILES in parallel. Measured 2026-11-03: 1.19s
  // of test time when run alone, 6307ms under full-suite contention -- so it failed the
  // 5000ms default intermittently and ONLY under load. Two separate agents reported it as
  // a regression on the same day; it was never an assertion failure.
  //
  // A gate that fails for reasons unrelated to what it asserts is worse than no gate:
  // the next person reads the red and distrusts the claim instead of the clock.
  it('no module imports either of them', { timeout: 20_000 }, () => {
    // An import of a deleted module is a build break, so this is belt-and-braces — but
    // it is also what catches a re-added import in a lazy() string that tsc would miss.
    const files = allSources(SRC);
    // THE CORPUS IS REAL. A walk that returned nothing — a renamed directory, a throw
    // swallowed by a future refactor — would leave `offenders` empty and report a clean
    // sweep over zero files, which reads identical to a clean sweep over the estate.
    expect(files.length, 'the source walk found nothing').toBeGreaterThan(200);
    expect(files.some((f) => f.endsWith(`${sep}App.tsx`)), 'the walk missed App.tsx').toBe(true);
    // THIS FILE IS EXEMPT, and the exemption is the proof the predicate works: the
    // non-vacuity test above constructs `import('./GuardrailsCoverage')` as a fixture, and
    // the widened predicate matched it — a real offender the old `from`-only regex would
    // not have seen. One file, named explicitly, not a pattern.
    const SELF = `${sep}tests${sep}test_dead_surfaces_removed.test.ts`;
    const scanned = files.filter((f) => !f.endsWith(SELF));
    expect(scanned.length, 'the self-exemption matched more than itself')
      .toBe(files.length - 1);
    const offenders: string[] = [];
    for (const file of scanned) {
      for (const name of deletedImportsIn(readFileSync(file, 'utf8'))) {
        offenders.push(`${file} -> ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('the fabricating memos are gone', () => {
  const hookSrc = read(join(GOVERN, 'data', 'useDataGovernance.ts'));

  it('accessEntries no longer invents an access level', () => {
    expect(hookSrc).not.toContain("accessLevel: 'admin'");
    expect(hookSrc).not.toContain('const accessEntries = useMemo');
  });

  it('accessEntries no longer hardcodes a region', () => {
    expect(hookSrc).not.toContain("awsRegion: 'us-east-1'");
  });

  it('neither memo is returned from the hook', () => {
    expect(hookSrc).not.toContain('pendingApprovals: pendingApprovalsList');
    expect(hookSrc).not.toContain('const pendingApprovalsList = useMemo');
    // The `summary.pendingApprovals` COUNT is a different field, is read by a surface,
    // and stays. This guards against the deletion going too far.
    expect(hookSrc).toContain('pendingApprovals: serviceApprovals.filter');
  });
});

describe('the unused agent-cost request is gone', () => {
  const costSrc = read(join(GOVERN, 'useAwsCost.ts'));

  it('useAwsCostEnhanced no longer calls /cost/agent-costs', () => {
    const start = costSrc.indexOf('export function useAwsCostEnhanced');
    const body = costSrc.slice(start, costSrc.indexOf('\n}\n', start));
    expect(start).toBeGreaterThan(-1);
    expect(body).not.toContain('governCostApi.agentCosts');
    expect(body).not.toContain('setAgentCosts');
  });

  it('the hook no longer publishes a field its caller does not read', () => {
    const typeStart = costSrc.indexOf('export interface UseAwsCostEnhancedResult');
    const typeBody = costSrc.slice(typeStart, costSrc.indexOf('}', typeStart));
    expect(typeBody).not.toContain('agentCosts:');
  });

  it('the Agent Costs hook that DOES read the endpoint is untouched', () => {
    // The endpoint stays published; only this hook stops asking.
    expect(costSrc).toContain('useAgentCoreCosts');
  });
});

describe("GuardrailsCoverage's one valuable arm survived its deletion", () => {
  const sbsSrc = read(join(GOVERN, 'ConfigGuardrailsSideBySide.tsx'));

  it('the panel distinguishes NOT MEASURED from a measured idle zero', () => {
    expect(sbsSrc).toContain('NOT MEASURED');
    expect(sbsSrc).toContain('This is not zero');
    expect(sbsSrc).toContain('Deployed but idle');
    // The discriminator is the payload's own field, not an inference.
    expect(sbsSrc).toContain('guardrailStats.withMetrics === 0');
  });

  it('there is EXACTLY ONE zero-invocations arm, not two that can disagree', () => {
    // This assertion exists because the first version of the one above was satisfied by
    // a SIBLING arm further down the same file — the classic false pass. A pre-existing
    // `invocations === 0` block said "No invocations recorded / Guardrails configured
    // but not yet invoked", a measured claim of zero traffic published whether or not
    // any guardrail returned a CloudWatch series. It is deleted; counting the arms is
    // what stops it, or another like it, coming back alongside the honest one.
    const arms = sbsSrc.split('guardrailStats.invocations === 0').length - 1;
    expect(arms).toBe(1);
  });

  it('the deleted fail-open copy is gone', () => {
    expect(sbsSrc).not.toContain('Guardrails configured but not yet invoked');
    expect(sbsSrc).not.toContain('No invocations recorded');
  });

  it('the measured-idle arm publishes its denominator', () => {
    expect(sbsSrc).toContain('{guardrailStats.withMetrics} of {guardrailStats.census.total} guardrails');
  });

  it("the deleted component's stale 24h label did not come with it", () => {
    expect(sbsSrc).not.toContain('Invocations (24h)');
  });
});

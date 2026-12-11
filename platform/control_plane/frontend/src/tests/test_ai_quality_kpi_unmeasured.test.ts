/**
 * No KPI grid may render an unmeasured metric as a number. Covers BOTH components that
 * have one: `ModelMonitoring` (the grid that renders on `/govern/models/operate`) and
 * `AIQualityMonitor`.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * BOTH GRIDS ARE REACHABLE. CORRECTED 2026-11-16 — the claim below was FALSE WHEN WRITTEN
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `AIQualityMonitor` is mounted TWICE:
 *
 *     GovernanceCommandCenter.tsx:811   <AIQualityMonitor compact />
 *     ModelManagement.tsx:3705          <AIQualityMonitor />        <- the FULL grid
 *
 * The second renders at `/govern/models?tab=operate&sub=quality`, and it was added
 * **2026-07-23** in `5446913c` — nearly four months BEFORE this gate was written on
 * 2026-11-12. So this was not drift; the premise was wrong on day one.
 *
 * THE REASON THE AUTHOR'S GREP MISSED IT, which is the reusable part: `ModelManagement.tsx`
 * imports the component LAZILY —
 * `const AIQualityMonitor = lazy(() => import('./AIQualityMonitor'))` at `:124`. A scan for
 * a static `from './AIQualityMonitor'` finds exactly one import, which is what the
 * superseded note reports, and misses the dynamic one. This repo already records that trap
 * ("walk lazy `import()` or you miss exactly the files you are looking for") and it cost a
 * population of 31-of-103 files in the prose gate the same way.
 *
 * WHAT IT COST HERE. The note below reasons from "renders nowhere" to the conclusion that
 * `AIQualityMonitor`'s `?? 0` "could not have produced the symptom" and was merely "a real
 * latent bug". The first half of that is right — the on-screen tile WAS `ModelMonitoring`'s,
 * identified by a string only it emits — but the second half de-prioritised a live defect on
 * a surface a user reaches by clicking Operate → Quality. That grid is now wired to real
 * CloudWatch dimensions, so it is the opposite of unreachable.
 *
 * THE ASSERTIONS WERE NEVER WRONG, only the prose: this file always covered BOTH components,
 * which is why the correction is a docblock change and not a re-point.
 *
 * SUPERSEDED TEXT, kept because a correction that cannot be compared with what it replaced
 * is how the same claim returns: *"`AIQualityMonitor` is mounted in exactly one place in the
 * app — `GovernanceCommandCenter` at `<AIQualityMonitor compact />` — so its FULL grid
 * renders nowhere. Verified by grep for the component name across `components/`: one import,
 * one JSX usage, `compact` always set."*
 *
 * This matters because the defect below was first chased into the wrong file. The symptom
 * was found by driving `/govern/models/operate`; `AIQualityMonitor` contains a KPI grid with
 * thresholds and an identical `?? 0`, so it looked like the source and was fixed first. It
 * was a real latent bug and worth fixing, but it could not have produced the symptom: the
 * on-screen tile is `ModelMonitoring`'s, identifiable because it renders
 * `Target: {invert ? '>' : '<'}{green}{unit}` and an uppercase `CloudWatch`/`Illustrative`
 * tag, neither of which `AIQualityMonitor` emits. The thing that settled it was re-driving
 * the browser after the first fix and seeing `0%` still on screen.
 *
 * The lesson is the repo's standing rule, which was skipped: trace the route to the
 * component before editing it. A grep for a matching PATTERN finds every file with the same
 * bug, not the file with the bug you are looking at.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE DEFECT, found 2026-11-12 by driving `/govern/models/operate` in a browser
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The full KPI grid did:
 *
 *     const value = kpiValues[key as keyof typeof kpiValues] ?? 0;
 *     const status = getStatus(value, threshold);
 *
 * and rendered, on screen, for ERROR RATE:
 *
 *     0.000%   ERROR RATE   Target: <0.5%   [Healthy]   [Live]
 *
 * Three compounding claims out of one `??`: a value nobody measured, a green health verdict
 * derived from that value, and live provenance stamped on both.
 *
 * THE BACKEND HAD ALREADY REFUSED TO SEND THAT ZERO. Measured the same day against the
 * running stack, `GET /govern/models/runtime-metrics?days=7` returns `live: true` with
 * `fleet_error_rate_pct: null`, `error_rate_pct` null on 10 of 10 `by_model` rows, and a
 * note that says in words: "Error rate NOT MEASURED: 0 of 22 InvocationClientErrors/
 * InvocationServerErrors reads returned a datapoint, so AWS/Bedrock publishes no error
 * series for these models. Reported as null, NOT as 0% - a 0% error rate is the most
 * flattering reading." So this was not a missing wire-up. The honesty decision was taken
 * correctly at the source and destroyed one layer up by a two-character fallback.
 *
 * WHY THE LIVE FLAG DID NOT CATCH IT. `kpiLive.errorRate` is `liveFlags.runtime` — whether
 * the ENDPOINT answered, not whether the FIELD was measured. A live response carrying a null
 * field is a third state, and the tile had arms for only two.
 *
 * WHY INSPECTION DID NOT CATCH IT. Three of the four consumers of `kpiValues` in that same
 * file were already correct, each with a comment explaining the null handling:
 * `statusCounts` excludes null from every bucket, `recommendedInterventions` guards
 * `errorRate !== null`, and the COMPACT grid has a full `value === null` arm rendering
 * "not measured" in slate. The file argued for the right behaviour three times and then
 * defeated it once. Same shape as `ModelDenyPlanPanel` rendering "There is no control here
 * to apply this" 228 lines above the control that applies it.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS GATE ASSERTS, AND WHY IT IS A SOURCE SCAN
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `AIQualityMonitor` is a ~1,000-line component whose KPI values come from four hooks that
 * each hit AWS. Rendering it needs the whole hook tree stubbed, which is a far larger and
 * more fragile fixture than the property deserves: the property is about a FALLBACK
 * OPERATOR, which is a syntactic fact.
 *
 * So this scans source — with the two documented traps closed:
 *
 *   · asserted over `codeOnly(...)`, because the docblocks on the fixed lines QUOTE the old
 *     `?? 0`, and a raw-source scan would be red for documenting its own fix;
 *   · and the positive arm asserts the WHOLE construct, not a fragment, because a substring
 *     is satisfied by a sibling line or a type reference.
 *
 * Mutation-proven: restoring `?? 0` on either grid turns this file red.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const SRC = join(__dirname, '..', 'components', 'govern', 'AIQualityMonitor.tsx');
const raw = readFileSync(SRC, 'utf8');
const KPI_HOOK = join(__dirname, '..', 'components', 'govern', 'useLiveKPIs.ts');
const kpiHookRaw = readFileSync(KPI_HOOK, 'utf8');

/** Strip block and line comments so a claim in prose cannot satisfy a code assertion. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const code = codeOnly(raw);

/**
 * The FULL KPI grid's block, isolated.
 *
 * THIS SLICE IS THE GATE'S OWN BUG FIX, and it is worth recording because the first version
 * of this file failed for exactly the reason the repo's rules predict. It anchored on
 * `indexOf('const status = getStatus(value, threshold);')` — and that line exists TWICE in
 * this component. `indexOf` found the COMPACT grid's copy, ~4,300 characters earlier than
 * the arm under test, so the slice came back EMPTY and three assertions were being made
 * against `''`. Two of them (`not.toContain`) would have passed on an empty string forever:
 * a gate that proves nothing while reporting green.
 *
 * So the anchor is now a construct that is unique to the full grid. Asserted unique below,
 * rather than assumed — that assertion is the thing standing between this file and the same
 * mistake after the next refactor.
 */
const FULL_GRID_ANCHOR = 'Object.entries(QUALITY_THRESHOLDS).map(';
const COMPACT_GRID_ANCHOR = 'Object.entries(kpiValues).slice(0, 6).map(';

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Source of the full grid's callback body, from its unique anchor to its status line. */
function fullGridHead(): string {
  const start = code.indexOf(FULL_GRID_ANCHOR);
  const status = code.indexOf('const status = getStatus(value, threshold);', start);
  return start === -1 || status === -1 ? '' : code.slice(start, status);
}

describe('an unmeasured KPI is never rendered as a number', () => {
  it('neither KPI grid falls back to 0 for a null KPI value', () => {
    // The exact defect. `kpiValues` is the only source of these tiles' numbers, so any
    // fallback on a read of it reintroduces the fabricated zero.
    expect(code).not.toMatch(/kpiValues\[[^\]]*\]\s*\?\?\s*0/);
    expect(code).not.toMatch(/kpiValues\[[^\]]*\]\s*\|\|\s*0/);
    // And the destructured form, which a refactor would reach for next.
    expect(code).not.toMatch(/\bvalue\s*=\s*value\s*\?\?\s*0/);
  });

  it('the full grid reads the KPI value without a fallback', () => {
    // The WHOLE construct, not the fragment `kpiValues[`. A fragment is satisfied by the
    // compact grid's own loop and by the `statusCounts` reader.
    expect(code).toContain('const value = kpiValues[key as keyof typeof kpiValues];');
  });

  it('each grid anchor is unique, so the slices below cannot silently target the wrong one', () => {
    // THE GATE ON THE GATE. If either anchor stops being unique, `fullGridHead()` can pick
    // up the other grid and every assertion in this file starts measuring the wrong block —
    // which is precisely how the first draft of this file came to assert against ''.
    expect(occurrences(code, FULL_GRID_ANCHOR)).toBe(1);
    expect(occurrences(code, COMPACT_GRID_ANCHOR)).toBe(1);
    // And the slice must be non-trivial, so an empty string can never be the thing passing.
    expect(fullGridHead().length).toBeGreaterThan(500);
  });

  it('the full grid has an explicit unmeasured arm before it computes a status', () => {
    // Order matters and is the actual property: `getStatus` takes a `number`, so the null
    // check has to come FIRST or the fallback is structurally required again. Scoped to the
    // full grid's own block — the compact grid has its own null arm and its own status line,
    // and a file-wide `indexOf` interleaves the two.
    expect(fullGridHead()).toContain('if (value === null || value === undefined)');
  });

  it('the unmeasured arm says "not measured" rather than showing a digit', () => {
    const head = fullGridHead();
    const arm = head.slice(head.indexOf('if (value === null || value === undefined)'));
    expect(arm.length).toBeGreaterThan(200);
    expect(arm).toContain('not measured');
    // No formatter in this arm. `toFixed` is how a number reaches the screen here, so its
    // absence is what proves no digit is published.
    expect(arm).not.toContain('toFixed');
    // And it must not borrow the measured tiles' status colouring, which is what turned an
    // absent error rate into an emerald "Healthy".
    expect(arm).not.toContain('STATUS_BG[');
    expect(arm).not.toContain('STATUS_TEXT[');
    expect(arm).not.toMatch(/Healthy|Warning|Critical/);
  });

  it('the unmeasured arm is badged Pending, not Live and not Mock', () => {
    const head = fullGridHead();
    const arm = head.slice(head.indexOf('if (value === null || value === undefined)'));
    expect(arm.length).toBeGreaterThan(200);
    // The source IS connected and DID answer, so "illustrative" would be false; the field
    // was not measured, so "Live" would be the original defect. Pending is the third state.
    expect(arm).toContain('<PendingDataBadge');
    expect(arm).not.toContain('<LiveDataBadge');
    expect(arm).not.toContain('<MockDataBadge');
  });

  it('PendingDataBadge is actually imported, so the arm can render', () => {
    // A JSX tag for an unimported component is a `tsc` error, but this gate is the cheaper
    // signal and it names the reason.
    expect(code).toMatch(
      /import\s*\{[^}]*\bPendingDataBadge\b[^}]*\}\s*from\s*'\.\/DataSourceIndicator'/,
    );
  });

  it('the three consumers that were already correct have not regressed', () => {
    // These were right before the fix and are the reason the defect was findable at all.
    // Pinned so a future "simplification" cannot collapse them into the old fallback.
    expect(code).toContain('if (threshold && value !== null)');
    expect(code).toMatch(/kpiValues\.errorRate\s*!==\s*null/);
    // The compact grid's own unmeasured arm.
    expect(code).toMatch(/if \(value === null\)\s*\{/);
  });

  it('the KPI source keeps the fleet error rate nullable, so the null arm stays reachable', () => {
    // THE STRUCTURAL HALF, and it lives in another file. Everything above is about how the
    // component HANDLES a null; this is about whether a null can still arrive. If
    // `fleetErrorRatePct` ever becomes a plain `number`, the arm goes unreachable and the
    // whole file degrades to decoration without one assertion turning red.
    //
    // Re-pointed after the first draft asserted `errorRate: number | null` against
    // AIQualityMonitor.tsx, where no such annotation exists — `kpiValues` is an inferred
    // useMemo. That assertion failed honestly, which is the only reason this one is here.
    expect(codeOnly(kpiHookRaw)).toMatch(/fleetErrorRatePct:\s*number\s*\|\s*null/);
  });
});

/* ══════════════════════════════════════════════════════════════════════════════════════════
 * ModelMonitoring — THE GRID THAT ACTUALLY RENDERS ON /govern/models/operate
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Measured before the fix by driving the browser: the ERROR RATE tile read `0%` in emerald,
 * badged `CloudWatch`, against `Target: <0.5%`. After: `not measured` / `NO DATAPOINT`, in
 * slate, with no target line. Both readings taken from `main.innerText`.
 *
 * The mechanism was NOT a missing null filter — the per-model loop already had one, with a
 * comment explaining that pushing 0 would make the fleet look better the blinder we are. It
 * was `avg([])` returning `0` two lines later, reintroducing the same zero by fallback when
 * EVERY row is null. That is the live state: `error_rate_pct` null on 10 of 10 rows.
 */
const MM_SRC = join(__dirname, '..', 'components', 'govern', 'ModelMonitoring.tsx');
const mmRaw = readFileSync(MM_SRC, 'utf8');
const mm = codeOnly(mmRaw);

describe('ModelMonitoring does not pool an empty distribution into a zero', () => {
  it('an all-null metric becomes null, not the average of nothing', () => {
    // THE FIX, as the whole construct. `totals.errorRate.length` is the load-bearing
    // choice: it distinguishes "no row carried a measured rate" (live and blind) from
    // "no invocation denominator" (the mock path, where the arithmetic mean is a real
    // illustrative value that must keep rendering).
    expect(mm).toContain(
      'result.errorRate = totals.errorRate.length === 0 ? null : result.errorRate;',
    );
    // It must not be re-expressed in terms of invocations, which would blank the mock path.
    expect(mm).not.toMatch(/errorRate\s*=\s*errorMeasuredInv\s*===\s*0\s*\?\s*null/);
  });

  it('the fleet metrics type keeps errorRate nullable so tsc enforces both call sites', () => {
    // The structural half, and the reason this cannot regress quietly: `getStatus` takes a
    // `number`, so a null that reaches it is a compile error rather than a silent 0.
    expect(mm).toMatch(
      /type FleetMetrics\s*=\s*Record<Exclude<MetricKey, 'errorRate'>, number>\s*&\s*\{\s*errorRate: number \| null\s*\}/,
    );
    // The cast on the pooled result must use it, or the type is decorative.
    expect(mm).toContain('as FleetMetrics;');
    expect(mm).not.toContain('as Record<MetricKey, number>;');
  });

  it('the KPI tile has an unmeasured arm before it computes a status', () => {
    const nullArm = mm.indexOf('if (value === null) {');
    const status = mm.indexOf('const status = getStatus(value, threshold);');
    expect(nullArm).toBeGreaterThan(-1);
    expect(status).toBeGreaterThan(-1);
    expect(nullArm).toBeLessThan(status);
  });

  it('the unmeasured tile shows no digit, no status colour and no CloudWatch tag', () => {
    const arm = mm.slice(
      mm.indexOf('if (value === null) {'),
      mm.indexOf('const status = getStatus(value, threshold);'),
    );
    expect(arm.length).toBeGreaterThan(300);
    expect(arm).toContain('not measured');
    expect(arm).toContain('No datapoint');
    // All three of the claims the fabricated 0 was supporting.
    expect(arm).not.toContain('STATUS_BG[');
    expect(arm).not.toContain('STATUS_COLORS[status]');
    expect(arm).not.toContain("'CloudWatch'");
    // And no target line: a target beside a blank reads as a missed target.
    expect(arm).not.toContain('Target:');
    // `{value}` must not be interpolated anywhere in this arm.
    expect(arm).not.toMatch(/\{value\}/);
  });

  it('the expanded Fleet Average narrows too, rather than rendering a bare unit', () => {
    // Rendering a null here produced the string "%" with no number before it, which reads
    // as a rendering fault rather than an absence.
    expect(mm).toContain('{fleetMetrics[expandedMetric] === null ? (');
  });

  it('the three readers that were already correct have not regressed', () => {
    // The per-model null filter, statusCounts, and the best/worst ranking were all correct
    // before this fix and are why the fabricated zero was isolatable to one line.
    expect(mm).toContain('if (v !== null) totals[key].push(v);');
    expect(mm).toContain('if (v === null) return;');
    expect(mm).toContain(".filter(m => m.metrics[expandedMetric] !== null)");
  });

  it('the measured reason is recorded ON THE FIX ITSELF, with its denominator', () => {
    /*
     * SCOPED TO THE FIX'S OWN COMMENT BLOCK, and the first version of this test was a
     * MUTATION SURVIVOR for not being.
     *
     * It asserted `expect(mmRaw).toMatch(/10 of 10/)` over the whole file. Rewriting the
     * fix comment's "null on 10 of 10" to "null on some" left it GREEN, because that phrase
     * occurs four times in this component — the file header, two rendered `title=` strings,
     * and the fix. One `toMatch` is satisfied by any of them, which is the recorded rule
     * that a guard needed in two places must COUNT its matches.
     *
     * A cardinality pin of 4 would be the other option and is the wrong one here: two of
     * the four RENDER, so a future author legitimately citing the figure in a fifth place
     * would go red for being right. Slicing the block under test is both precise and
     * stable, and it is the same device the arm assertions above use.
     */
    const start = mmRaw.indexOf('THE EMPTY DISTRIBUTION IS NOT A ZERO');
    expect(start).toBeGreaterThan(-1);
    const block = mmRaw.slice(start, mmRaw.indexOf('*/', start));
    expect(block.length).toBeGreaterThan(800);

    // The numbers are what make the claim re-derivable rather than re-arguable.
    expect(block).toMatch(/10 of 10/);
    expect(block).toMatch(/0 of 22/);
    expect(block).toMatch(/most flattering/i);
    expect(block).toMatch(/runtime-metrics/);
    // And the reasoning that is easiest to lose: WHY the length test beats an invocation
    // test. Without it, the next author "simplifies" to `errorMeasuredInv === 0` and
    // silently blanks the mock path.
    expect(block).toMatch(/pure-mock path/i);
  });
});

describe('the correction is recorded where the next author will read it', () => {
  it('the fixed line carries the measured reason, not just a "fixed" marker', () => {
    // Over RAW source: this claim lives in a comment by design. The specific numbers are
    // what make it re-derivable — a bare "don't use ?? 0 here" would be re-litigated.
    expect(raw).toMatch(/0 of 22/);
    expect(raw).toMatch(/runtime-metrics/);
    expect(raw).toMatch(/most flattering/i);
  });

  it('the supersession marker precedes the quoted old code', () => {
    // ORDER, not absence: the docblock must QUOTE `?? 0` to explain what it replaced, so
    // `not.toContain` over raw source could never pass. The marker coming first is what
    // makes the quote read as history rather than as instruction.
    const marker = raw.indexOf('THE UNMEASURED ARM');
    const quoted = raw.indexOf('`?? 0`');
    expect(marker).toBeGreaterThan(-1);
    expect(quoted).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(quoted);
  });

  it('the supersession marker precedes the quoted "renders nowhere" claim', () => {
    // Same device for THIS file's own correction (2026-11-16). The old claim is quoted
    // verbatim below, so order is the only assertion that can hold.
    const self = readFileSync(__filename, 'utf8');
    const corrected = self.indexOf('BOTH GRIDS ARE REACHABLE');
    const stale = self.indexOf('its FULL grid\n * renders nowhere');
    expect(corrected).toBeGreaterThan(-1);
    expect(stale).toBeGreaterThan(-1);
    expect(corrected).toBeLessThan(stale);
  });
});

/**
 * THE PREMISE IS A GATE NOW, NOT PROSE.
 *
 * The superseded claim ("mounted in exactly one place ... so its FULL grid renders nowhere")
 * was false for four months because NOTHING CHECKED IT — it was a grep result written into
 * a comment, and a comment cannot go red. The author's grep found one STATIC import and
 * missed `lazy(() => import('./AIQualityMonitor'))`.
 *
 * So this block re-derives the mount census from the filesystem on every run. It is the
 * repo's standing rule applied to a docblock: derive the POPULATION, do not declare it.
 */
describe('the AIQualityMonitor mount census is derived, not asserted in a comment', () => {
  const COMPONENTS = join(__dirname, '..', 'components');

  /**
   * Every candidate under components/, RAW. The population is still the whole tree — the
   * prefilter below only decides where the expensive comment-stripping runs.
   *
   * MY FIRST VERSION RAN `codeOnly` ON EVERY FILE AND TOOK 5.8s, which passed solo and
   * TIMED OUT at the default 5000ms under full-suite worker contention. A gate that goes
   * red for a reason unrelated to the fact it pins is not a gate, so the cost matters.
   */
  function candidateFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.name.endsWith('.tsx') || ent.name.endsWith('.ts')) out.push(p);
      }
    };
    walk(COMPONENTS);
    return out;
  }

  /** JSX usages, i.e. what actually RENDERS — not imports. */
  function mountSites(): Array<{ file: string; compact: boolean }> {
    const sites: Array<{ file: string; compact: boolean }> = [];
    for (const file of candidateFiles()) {
      const rawText = readFileSync(file, 'utf8');
      // Cheap substring prefilter. A file with no mention at all cannot hold a mount, so
      // skipping it changes nothing about the answer -- only about the runtime.
      if (!rawText.includes('<AIQualityMonitor')) continue;
      for (const m of codeOnly(rawText).matchAll(/<AIQualityMonitor(\s[^>]*)?\/?>/g)) {
        sites.push({ file, compact: /\bcompact\b/.test(m[1] ?? '') });
      }
    }
    return sites;
  }

  it('finds BOTH mounts, one compact and one full', () => {
    const sites = mountSites();
    const names = sites.map((s) => s.file.split(/[\\/]/).pop());
    // Cardinality pin: a third mount, or a deletion, must show up in a diff rather than
    // silently re-making the "renders nowhere" mistake.
    expect(names.sort()).toEqual(['GovernanceCommandCenter.tsx', 'ModelManagement.tsx']);
    expect(sites.filter((s) => s.compact).map((s) => s.file.split(/[\\/]/).pop()))
      .toEqual(['GovernanceCommandCenter.tsx']);
    expect(sites.filter((s) => !s.compact).map((s) => s.file.split(/[\\/]/).pop()))
      .toEqual(['ModelManagement.tsx']);
    // A belt on top of the prefilter: this walks the tree, so it is the one test here that
    // can be slowed by sibling workers rather than by its own logic.
  }, 15000);

  it('the full-grid mount is reached by a LAZY import, which is why a grep missed it', () => {
    // The mechanism, pinned. If this ever becomes a static import the comment above stops
    // being the explanation, and whoever changes it should have to update both.
    const mm = codeOnly(readFileSync(
      join(COMPONENTS, 'govern', 'ModelManagement.tsx'), 'utf8'));
    expect(mm).toContain("lazy(() => import('./AIQualityMonitor'))");
    // And it is NOT also statically imported, or the grep would have found it.
    expect(mm).not.toMatch(/^import .*from '\.\/AIQualityMonitor'/m);
  });

  it('the full grid is reachable from a real sub-tab, not dead behind a false condition', () => {
    const mm = codeOnly(readFileSync(
      join(COMPONENTS, 'govern', 'ModelManagement.tsx'), 'utf8'));
    // A mount guarded by `false &&` would satisfy the census above while rendering nowhere
    // -- which is the exact claim being corrected, so it gets its own assertion.
    const line = mm.split('\n').find((l) => l.includes('<AIQualityMonitor'));
    expect(line).toBeTruthy();
    expect(line).toContain("subTab === 'quality'");
    expect(line).not.toMatch(/\bfalse\s*&&/);
  });
});

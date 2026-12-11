/**
 * Rendered prose does not grow in ANY core Govern module — not just the model one.
 *
 * ## WHY THIS EXISTS SEPARATELY FROM `test_model_prose_density`
 *
 * That gate works and is staying. But its population is the import closure of ONE shell,
 * `ModelManagement.tsx`, so nine of the ten core modules were capped by nothing. Measured
 * 2026-12-09 by pointing its own predicate at every shell in `CORE_MODULE_SHELLS`:
 *
 *     command-center        99 files   313 `<p>`   OpsCompliance.tsx (34)
 *     finops                56 files   106         CallerAttribution.tsx (41)
 *     agents                76 files   104         EmergencyControls.tsx (36)
 *     audit                 46 files    86         AgentTraceExplorer.tsx (21)
 *     compliance            59 files    83         GpaiModelCard.tsx (22)
 *     fleet                 55 files    74         EmergencyControls.tsx (36)
 *     data                  24 files    34         DataSensitivity.tsx (8)
 *     models               127 files    21         ModelManagement.tsx (10)
 *     use-case-portfolio    25 files    18
 *     prompt-governance     22 files    10
 *
 * **THE PILOT IS THE ARGUMENT FOR THE REST, AND THE NUMBERS MAKE IT RATHER THAN ASSERT IT.**
 * `models` carries the MOST files (127) and the FEWEST paragraphs (21). So this metric
 * tracks the treatment a module has had, not how big it is — which is the only reason a
 * per-module ceiling means anything.
 *
 * **BUT EVERY ROW IS AN IMPORT-CLOSURE TOTAL, NOT WHAT ONE SCREEN RENDERS, AND I GOT THAT
 * WRONG ABOUT THE FIRST ROW.** I read command-center's 313 as "the command-center page is
 * the largest target in Govern". It is not: that page renders 9 paragraphs across its two
 * own files, and ~300 of the 313 are the `/govern/operations` surface, dragged in by a
 * constants import. See the note on that ceiling for the chain. A closure is not an
 * affordance — the repo already records that, and this gate reproduced the mistake on its
 * first use. Treat each row as "prose reachable in this module's chunk graph", which is a
 * real and useful thing to cap, and go find the rendering surface before reducing anything.
 *
 * ## THE TOTAL IS DISTINCT-FILE, NOT A SUM OF THE ROWS
 *
 * Summing the column above gives 849. The honest figure is **775 over 326 distinct files**,
 * because **78 files belong to two or more module closures** and carry 71 paragraphs between
 * them — `EmergencyControls.tsx` is the worst file in BOTH `agents` and `fleet`, counted
 * twice in any row-sum. Adding per-module counts to get a module-set total is precisely the
 * "hand-kept list summed over itself" error this repo records, where deleting an entry both
 * removes its check and lowers the total. So the distinct total is computed from a set, and
 * an accounting identity below proves nothing is double counted.
 *
 * ## THE SHARED SET IS DERIVED, WHICH IS THE POINT
 *
 * `test_model_prose_density` needs a hand-kept `SHARED_WITH_OTHER_GOVERN_SURFACES` (39
 * entries) because with one module in view, "shared" is not observable — you cannot see the
 * other closures. With all ten in view it is simply *membership in more than one*, so there
 * is no list to maintain and no list to hide a file in. A model-only file dropped into that
 * exclusion would be caught here by having exactly one owner.
 *
 * ## WHAT THIS DELIBERATELY DOES NOT DO
 *
 * It does not re-assert that the module ids equal `CORE_MODULES`.
 * `test_govern_act_census.test.ts` already owns that accounting identity, and a second copy
 * of one fact is the defect this file's own author spent the day removing from six other
 * places. It consumes `CORE_MODULE_SHELLS` and relies on that gate to keep it honest.
 *
 * A `<p>` count is a PROXY for body copy, as the model gate's docblock says at length: a
 * finding rendered as a number, tile, row or badge is not prose, and moving a sentence into
 * a `title=` satisfies this gate without helping a reader. It is cheap and stable, and it
 * tracked the thing a user actually complained about. It is not a quality score.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { CORE_MODULE_SHELLS, reachableFrom, SRC } from './actCensusLib';
import { codeOnly } from './sourceText';

/**
 * Opening paragraph tags in CODE, over `codeOnly` so a comment that MENTIONS `<p>` is not
 * counted as a rendered one. Identical predicate to `test_model_prose_density`'s on purpose:
 * two gates counting one thing two ways is how the same module gets two numbers.
 */
function countParagraphs(src: string): number {
  return (codeOnly(src).match(/<p[ >]/g) ?? []).length;
}

/**
 * Per-module ceilings, set to the values MEASURED 2026-12-09.
 *
 * **Lower these freely; raising one needs a stated reason in this note.** A ceiling is a
 * ratchet, and the whole value of the model module's version was that it only ever went
 * down (131 -> 32 -> 20 over three independent measurements).
 */
const MODULE_CEILINGS: Record<string, { max: number; note: string }> = {
  /**
   * **313 IS A CLOSURE TOTAL AND NOT WHAT THE COMMAND-CENTER SCREEN RENDERS. Do not read
   * this row as "the command-center page is prose-heavy" — I did, and said so, and it is
   * wrong.**
   *
   * Traced 2026-12-09. `CommandCenter.tsx` renders **1** paragraph and
   * `GovernanceCommandCenter.tsx` **8**. The other ~300 live under `components/govern/
   * operations/`, which is the `/govern/operations` route — a SEPARATE, non-core route that
   * this screen does not render.
   *
   * How they arrive: `AiOpsZone.tsx:55` does
   * `import { TABS as AI_OPS_TABS, hubHref, type OpsView } from './OperationsLanding'` — a
   * constants-and-type import — and `OperationsLanding.tsx` holds **17 lazy
   * `import('./operations/...')` children**. So one line taken for two constants and a type
   * pulls an entire surface into the closure. `OperationsLanding` itself has ZERO static
   * `operations/` imports; every other mention of it in this module is in a COMMENT.
   *
   * This is the repo's own recorded error committed again: a closure is not an affordance,
   * and only a render walk from the shell answers what a user sees. The ceiling is still
   * worth having — it stops prose growing anywhere reachable, and reachable is what ships in
   * the chunk graph — but the ATTRIBUTION is to the import graph, not to a page. The real
   * reduction target behind this number is the Operations surface.
   */
  'command-center': {
    max: 9,
    note:
      'CLOSURE total, not screen prose: CommandCenter.tsx renders 1 and '
      + 'GovernanceCommandCenter.tsx 8. ~300 are the /govern/operations surface, reached '
      + 'via a constants import at AiOpsZone.tsx:55 plus OperationsLandings 17 lazy '
      + 'children. Reduce it there, under its own route.',
  },
  finops: { max: 106, note: 'untreated; CallerAttribution.tsx alone carries 41' },
  agents: { max: 104, note: 'untreated; shares EmergencyControls.tsx with fleet' },
  audit: { max: 86, note: 'untreated. Named as the next redesign target in CLAUDE.md' },
  compliance: { max: 83, note: 'untreated; GpaiModelCard.tsx carries 22' },
  fleet: { max: 74, note: 'untreated; shares EmergencyControls.tsx with agents' },
  data: { max: 34, note: 'untreated but already low; 24 files' },
  models: {
    max: 21,
    /**
     * TREATED: reduced 131 -> 32 -> 20 across three measured passes.
     *
     * **21 HERE AND 20 THERE ARE NOT A CONTRADICTION, AND THE DIFFERENCE IS THE POPULATION.**
     * `test_model_prose_density` pins an EXACT 20 over the files that module OWNS, with
     * shared components deliberately excluded via its `SHARED_WITH_OTHER_GOVERN_SURFACES`
     * list. This gate caps the module's WHOLE import closure, shared files included,
     * because its subject is the module-set total and a shared file's prose reaches a
     * reader on every surface that renders it. Same predicate, different denominators.
     *
     * Deliberately NOT reconciled by an assertion coupling the two gates. The one I was
     * about to write would have had to re-derive the other gate's hand-kept enrolment, so
     * it would have failed whenever that list changed for a legitimate reason — a coupling
     * that rots is worse than a stated difference. The model gate remains the owner of this
     * module's internals and its per-file ceilings; this row only stops the closure total
     * growing.
     */
    note:
      'TREATED, exact per-file ceilings owned by test_model_prose_density. 21 is the WHOLE '
      + 'closure including shared files; that gate pins 20 over owned files only.',
  },
  'use-case-portfolio': { max: 18, note: 'new in the 2026-12-08 merge; built to the template' },
  'prompt-governance': { max: 10, note: 'smallest core module, 22 files' },
};

/**
 * Non-core Govern surfaces that own their own route and shell.
 *
 * **THIS MAP IS WHY THE EXTRACTION NEEDED A ROW, and the numbers made the case.** Moving the
 * hub's nav metadata out of `OperationsLanding.tsx` on 2026-12-10 took command-center from
 * **313 to 9** — its two own files, exactly — and the core-module distinct total from **775
 * to 474**. Those ~301 paragraphs did not improve; they stopped being reachable from any
 * CORE shell. Without a row here they would have been capped by nothing at all, and the
 * headline figure would have "improved" by 39% while the prose sat untouched one route over.
 *
 * Kept separate from `CORE_MODULE_SHELLS` rather than merged into it, because
 * `test_govern_act_census` pins that map's keys to the machine-defined `CORE_MODULES`
 * registry. Adding a non-core id there would break a correct identity to satisfy this gate.
 *
 * Deliberately NOT a general census of all 88 `/govern` routes. This holds the surfaces whose
 * prose is actually at stake; a full route census is a different gate with a different
 * population, and inventing it here would be a hand-kept list masquerading as completeness.
 */
const NON_CORE_SURFACE_SHELLS: Record<string, string> = {
  operations: 'components/govern/OperationsLanding.tsx',
};

const NON_CORE_CEILINGS: Record<string, { max: number; note: string }> = {
  operations: {
    max: 304,
    note:
      'The /govern/operations hub: 19 files under operations/ plus the shell. This is the '
      + 'largest untreated prose surface in Govern and the next reduction target. Its '
      + 'honesty disclosures are pinned separately by '
      + 'test_operations_disclosures_survive_reduction, because the sentences that make its '
      + 'numbers honest look exactly like the filler a reduction removes.',
  },
};

/**
 * Distinct-file total across every measured surface, CORE AND NON-CORE. See the docblock on
 * why not a row-sum.
 *
 * Spans both maps on purpose: with core-only scope, prose could be moved out of a core
 * module into a file only the Operations shell reaches and both the module row and this
 * total would fall. That is the relocation loophole the per-module ceilings already cannot
 * see, one level up.
 */
const DISTINCT_TOTAL_CEILING = 775;

interface ModuleMeasurement {
  id: string;
  files: string[];
  total: number;
}

/** Every surface this gate measures: the ten core modules plus the non-core routes above. */
const ALL_SHELLS: Record<string, string> = {
  ...CORE_MODULE_SHELLS,
  ...NON_CORE_SURFACE_SHELLS,
};
const ALL_CEILINGS: Record<string, { max: number; note: string }> = {
  ...MODULE_CEILINGS,
  ...NON_CORE_CEILINGS,
};

function measure(shells: Record<string, string> = ALL_SHELLS): ModuleMeasurement[] {
  return Object.entries(shells).map(([id, rel]) => {
    const files = reachableFrom(join(SRC, rel));
    let total = 0;
    for (const f of files) {
      try {
        total += countParagraphs(readFileSync(f, 'utf8'));
      } catch {
        /* a file in the graph that cannot be read is caught by the act census, not here */
      }
    }
    return { id, files, total };
  });
}

/** file -> how many module closures contain it. The derived replacement for a shared list. */
function ownerCounts(measurements: ModuleMeasurement[]): Map<string, number> {
  const owners = new Map<string, number>();
  for (const m of measurements) {
    for (const f of m.files) owners.set(f, (owners.get(f) ?? 0) + 1);
  }
  return owners;
}

describe('rendered prose does not grow in any core Govern module', { timeout: 120_000 }, () => {
  const measurements = measure();

  it('EVERY module in the shell map has a ceiling, and no ceiling names a dead module', () => {
    /**
     * THE ACCOUNTING IDENTITY, both directions.
     *
     * Forward: a module added to `CORE_MODULE_SHELLS` without a ceiling here is uncapped,
     * which is exactly the hole this file exists to close — nine modules were uncapped
     * because the only prose gate was anchored to one shell.
     *
     * Backward: a ceiling for a module that no longer exists reads as coverage and checks
     * nothing. Both directions matter because the failure is silent in each.
     *
     * Asserted at RUNTIME rather than by `Record<CoreModuleId, …>`, because
     * `CORE_MODULE_SHELLS` is annotated `Record<string, string>` — that annotation WIDENS
     * its keys to `string`, so a keyed type here would accept anything and compile. This
     * repo already records that trap: keep a registry `as const satisfies` or the type-level
     * check silently stops working, proven there by mutation.
     */
    expect(Object.keys(MODULE_CEILINGS).sort()).toEqual(Object.keys(CORE_MODULE_SHELLS).sort());
    // The same identity for the non-core surfaces, asserted separately rather than over the
    // merged map: a merged check would pass if a core id were mistakenly added to the
    // non-core map, which is exactly the drift keeping the two maps apart is meant to stop.
    expect(Object.keys(NON_CORE_CEILINGS).sort())
      .toEqual(Object.keys(NON_CORE_SURFACE_SHELLS).sort());
    // And the two populations must stay disjoint, or a surface could be measured twice and
    // its ceiling satisfied by whichever row is looser.
    const overlap = Object.keys(NON_CORE_SURFACE_SHELLS)
      .filter((id) => id in CORE_MODULE_SHELLS);
    expect(overlap).toEqual([]);
  });

  it('no module renders more prose than its ceiling', () => {
    const over = measurements
      .filter((m) => m.total > ALL_CEILINGS[m.id].max)
      .map((m) => `${m.id}: ${m.total} > ${ALL_CEILINGS[m.id].max} (${ALL_CEILINGS[m.id].note})`);
    expect(over).toEqual([]);
  });

  it('the DISTINCT-file total does not grow, so prose cannot be moved between modules', () => {
    /**
     * The per-module ceilings alone are satisfiable by relocation: move a paragraph from
     * command-center into a file only fleet imports and both rows can stay under. This is
     * the same reason the model gate asserts a whole-module total "wherever the paragraphs
     * are moved to".
     */
    const owners = ownerCounts(measurements);
    let distinctTotal = 0;
    for (const f of owners.keys()) {
      try {
        distinctTotal += countParagraphs(readFileSync(f, 'utf8'));
      } catch {
        /* unreadable */
      }
    }
    expect(distinctTotal).toBeLessThanOrEqual(DISTINCT_TOTAL_CEILING);
  });

  it('the distinct total is NOT the row-sum, and the gap is the shared files', () => {
    /**
     * A property, not a pinned pair of numbers. It proves the two figures are computed
     * differently and that the difference is accounted for by double-counted shared files —
     * so a future author cannot "simplify" the distinct total into a row-sum, which would
     * silently inflate the ceiling by the shared paragraphs (71 at the time of writing).
     *
     * Measured 2026-12-09: row-sum 849, distinct 775, 78 files with 2+ owners carrying 71
     * paragraphs. The identity below holds without pinning any of those four numbers.
     */
    const owners = ownerCounts(measurements);
    const rowSum = measurements.reduce((s, m) => s + m.total, 0);

    let distinctTotal = 0;
    let doubleCounted = 0;
    for (const [f, n] of owners) {
      let paras = 0;
      try {
        paras = countParagraphs(readFileSync(f, 'utf8'));
      } catch {
        continue;
      }
      distinctTotal += paras;
      doubleCounted += paras * (n - 1);
    }

    expect(rowSum - distinctTotal).toBe(doubleCounted);
    // And the sharing is real, not a theoretical allowance: if this ever reaches 0 the
    // row-sum and the distinct total coincide and the assertion above becomes vacuous.
    expect([...owners.values()].filter((n) => n > 1).length).toBeGreaterThan(0);
  });

  it('a shared file really is shared, so the model gate\'s exclusion list cannot hide one', () => {
    /**
     * `test_model_prose_density` excludes 39 files as "shared with other Govern surfaces",
     * a list it has to keep by hand because one module in view cannot observe sharing. With
     * every closure in view, sharing is measurable — so this checks the list's CLAIM rather
     * than trusting it. A model-only file parked in that exclusion to dodge a ceiling has
     * exactly one owner here and shows up.
     *
     * Read out of the model gate's source rather than imported, because that constant is
     * local to it; parsing it is what makes this a cross-check instead of a shared mistake.
     */
    const modelGate = readFileSync(join(SRC, 'tests', 'test_model_prose_density.test.ts'), 'utf8');
    const block = modelGate.match(/const SHARED_WITH_OTHER_GOVERN_SURFACES = \[([\s\S]*?)\]/);
    expect(block, 'the shared-exclusion list could not be parsed out of the model gate')
      .not.toBeNull();

    const names = [...(block![1].matchAll(/'([^']+\.tsx?)'/g))].map((m) => m[1]);
    expect(names.length, 'parsed an empty exclusion list, so this check proves nothing')
      .toBeGreaterThan(0);

    /**
     * THE PREDICATE HAS TO BE THE LIST'S OWN CLAIM, AND MY FIRST ONE WAS NARROWER.
     *
     * This first asked "is the file in two or more CORE module closures", which flagged
     * `exportUtils.ts` and `criFsAiRmfProvenance.ts`. Both are genuinely shared and the
     * check was wrong: `criFsAiRmfProvenance` is imported by
     * `operations/FrameworkReportsModule.tsx`, and `/govern/operations` is one of the
     * NON-CORE Govern routes, while `exportUtils` reaches `MultiAgentOrchestrator`,
     * `TrustStack3Layer` and `WorkflowsPage` — none of them a core shell. The list's claim
     * is "imported by a file OUTSIDE the model module's graph", which those satisfy.
     *
     * Relaxing the assertion would have buried two correct entries; narrowing the
     * population to core modules only would have kept a predicate that cannot express the
     * claim. So the claim is checked as written — at least one importer outside the models
     * closure — by scanning imports across the whole Govern tree rather than reusing the
     * model gate's own resolver, which is what keeps this an independent cross-check.
     */
    const modelsClosure = new Set(reachableFrom(join(SRC, CORE_MODULE_SHELLS.models)));
    const govern = join(SRC, 'components', 'govern');

    const everyGovernFile: string[] = [];
    (function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else if (/\.tsx?$/.test(entry.name)) everyGovernFile.push(abs);
      }
    })(govern);

    // basename -> does any file outside the models closure import it?
    const importedFromOutside = new Map<string, boolean>();
    for (const importer of everyGovernFile) {
      if (modelsClosure.has(importer)) continue;
      let src: string;
      try {
        src = readFileSync(importer, 'utf8');
      } catch {
        continue;
      }
      for (const m of src.matchAll(/(?:from\s+|import\(\s*)['"]([^'"]+)['"]/g)) {
        const base = (m[1].split('/').pop() ?? '').replace(/\.(tsx?|js)$/, '');
        if (base) importedFromOutside.set(base, true);
      }
    }

    /**
     * BOTH SIDES ARE NORMALISED TO A BASENAME-WITHOUT-EXTENSION, and forgetting that flagged
     * six more correct entries on the way here. The exclusion list stores some entries with
     * a directory prefix (`metrics/metricContract.ts`, `finops/modelPricing.ts`) while an
     * import specifier is matched on its last segment, so `metrics/metricContract` could
     * never equal `metricContract`. Two false-positive rounds on this one assertion is the
     * argument for normalising explicitly rather than comparing whatever each side happens
     * to hold.
     */
    const stem = (p: string) => (p.split('/').pop() ?? p).replace(/\.(tsx?)$/, '');

    const judged = names.filter((n) => importedFromOutside.has(stem(n)));
    expect(judged.length, 'none of the excluded files could be located, so this proves nothing')
      .toBeGreaterThan(0);

    const notActuallyShared = names.filter((n) => !importedFromOutside.has(stem(n)));
    expect(notActuallyShared).toEqual([]);
  });

  it('the predicate still COUNTS a planted paragraph and IGNORES one in a comment', () => {
    /**
     * The gate on the gate. Every ceiling above is only as good as `countParagraphs`, and
     * its two failure modes are opposite: counting prose that is only described in a comment
     * (which made a sibling agent's docblock fail the model gate once), and missing a real
     * one. Both are checked here rather than assumed, because a predicate that silently
     * returns 0 turns every ceiling green at once.
     */
    expect(countParagraphs('<div><p className="x">hi</p></div>')).toBe(1);
    expect(countParagraphs('<p>a</p><p>b</p>')).toBe(2);
    expect(countParagraphs('/* this file renders a <p> tag */')).toBe(0);
    expect(countParagraphs('// a <p> here is prose ABOUT prose\n')).toBe(0);
    // `<ps>` or `<path>` must not count: the predicate requires a space or `>` after `<p`.
    expect(countParagraphs('<path d="M0" /><pre>x</pre>')).toBe(0);
  });
});

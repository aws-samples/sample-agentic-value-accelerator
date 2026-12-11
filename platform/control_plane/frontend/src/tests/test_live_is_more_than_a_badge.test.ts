/**
 * MODULE-WIDE: `live` must GATE something, not just feed a badge.
 *
 * Added 2026-11-20. Two whole-module censuses found ~60 surfaces rendering figures from
 * reads that failed, and every one had the same shape: the payload's `live` flag was
 * consulted exactly once, as a `live={…}` prop on `<LiveDataBadge>`. The badge correctly
 * degrades to a Demo pill, so provenance was labelled — and that is where the reasoning
 * stopped. **A badge qualifies provenance; it does not stop `$0.00` reading as "nothing was
 * spent", `0` as "no containment failed", or `0%` as "total control failure".**
 *
 * WHY THIS GATE EXISTS AT ALL, given each fix is individually tested. Of 171 test files,
 * none enumerated a population for this axis — `test_failed_read_vs_measured_zero.test.ts`
 * covers four named surfaces through extracted pure functions, which is the right shape but
 * is a hand-kept list of four. So twenty fixes landed with the CLASS unguarded: a
 * twenty-first surface could be written tomorrow with badge-only liveness and nothing would
 * say so.
 *
 * THE PROPERTY, chosen because it is mechanically decidable and matches the real defect:
 * if a file consults `.live` AT ALL, at least one of those uses must be somewhere other
 * than a badge prop. A file whose only `.live` is `live={x.live}` has labelled its
 * provenance and gated nothing.
 *
 * WHAT THIS DELIBERATELY DOES NOT CLAIM. It cannot tell whether the right numbers are
 * gated — that needed ~580 JSX reads by hand, and a regex cannot replace them. It catches
 * the specific shape that produced every finding, and it is a FLOOR on correctness, not a
 * proof of it. Saying so is the point: an over-claimed gate is worse than a narrow one.
 *
 * AND THE FLOOR IS LOWER THAN IT FIRST LOOKS, because the first version of this gate
 * accused TEN files and **every one was a false positive** — across three distinct, entirely
 * legitimate gating shapes: a companion `*_measured` flag, an imported predicate rendering
 * `NotMeasuredChip`, and a total discriminated union over the read's outcome. See
 * `hasOtherGatingSignal`. A gate that marks correct designs wrong is worse than no gate,
 * because it teaches the reader to dismiss it and it pushes authors away from the best
 * pattern in the module. That ratio — 10 accusations, 0 defects — is the honest measure of
 * how much this gate proves, and it is recorded here rather than tidied away.
 *
 * THE BASELINE SHRINKS AND MAY NEVER GROW. Surfaces not yet remediated are listed with
 * their reason. The count is pinned, so removing an entry is a visible diff and ADDING one
 * fails — which is the only honest device available when the offender set is irreducibly
 * hand-kept (the repo's own record: 29 unsafe lists across 19 files, each of which passed
 * when an entry was deleted).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const GOVERN = join(process.cwd(), 'src', 'components', 'govern');

/**
 * Surfaces that consult `.live` only for a badge and are NOT yet fixed.
 *
 * EVERY ENTRY NEEDS A REASON, so the list cannot quietly become a parking space. Shrink
 * it; never extend it. If a new surface needs to be added, that is a defect to fix, not a
 * line to append.
 */
const BADGE_ONLY_BASELINE = new Map<string, string>([
  // Nothing. The twenty surfaces the censuses found have been remediated; this map is kept
  // deliberately EMPTY rather than deleted, because an empty map with a cardinality pin is
  // what makes a regression visible, and because the next author needs somewhere obvious to
  // see that the answer is currently zero.
]);

/** Files that legitimately render no figure of their own, so badge-only is correct. */
const NO_FIGURES_OF_ITS_OWN = new Set<string>([
  // The shared badge component itself: it RECEIVES `live` as a prop and renders the pill.
  'DataSourceIndicator.tsx',
  'LiveHeader.tsx',
  'RegionCoverageBadge.tsx',
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(entry) && !/\.test\./.test(entry)) out.push(p);
  }
  return out;
}

/** Comments stripped, so no assertion is satisfied by the prose describing the code —
 *  this file's own docblocks name every shape it forbids. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const FILES = walk(GOVERN);

/**
 * Every `.live` read in a file, split by whether it sits inside a JSX prop assignment.
 *
 * A badge use looks like `live={data.live}` or `live={!!d?.live}`. A GATING use is any
 * other position: a conditional, a variable assignment, an early return, an argument to a
 * predicate. The distinction is positional, so it survives renaming the badge component.
 */
function liveUses(code: string): { total: number; badgeProp: number } {
  const total = (code.match(/\.live\b/g) ?? []).length;
  // `live={ … .live … }` — the prop form, including `!!`, `?.` and `=== true` variants.
  const badgeProp = (code.match(/\blive=\{[^}]*\.live\b[^}]*\}/g) ?? []).length;
  return { total, badgeProp };
}

/**
 * OTHER WAYS A SURFACE LEGITIMATELY GATES, which `.live` alone cannot see.
 *
 * MY FIRST VERSION OF THIS GATE WAS UNSOUND AND I SHIPPED IT INTO A FAILING RUN. It
 * assumed the only honest gate is a direct `.live` read outside a badge prop, and it
 * accused TEN files — two of which I had just watched being correctly fixed:
 *
 *   `enforce/ModelDenyPlanPanel.tsx` gates on `models_measured` via the imported
 *   `undecidableFact(plan)` predicate, because the defect there was two ARRAY LENGTHS
 *   (`[]` → `.length` is a well-typed 0) that no `live` check would have caught.
 *
 *   `operations/ControlTrends.tsx` imports its gates from `GovernPostureScore` and renders
 *   `NotMeasuredChip`, because that surface must NOT gate on `live` (which is `all_live`
 *   over six dimensions) or it would suppress a legitimately partial score.
 *
 * This is precisely the method error the census itself had already corrected and I failed
 * to carry into the detector: **a regex over one field name cannot see a flag that changes
 * identifier, so a mechanical negative is a CANDIDATE, never a proof.** Recorded rather
 * than quietly fixed, because the next person to widen this gate will be tempted the same
 * way.
 *
 * Deliberately GENEROUS. A false accusation trains the reader to dismiss the gate, which
 * costs more than a missed case — the same reasoning that made the deep-link gate accept
 * `.has()` as a read.
 */
function hasOtherGatingSignal(code: string): boolean {
  return (
    // the module's own unmeasured renderers
    /\bNOT_MEASURED\b|\bNotMeasuredChip\b|\bPendingDataBadge\b/.test(code) ||
    // a measured/scored companion flag, which is what a partial-read surface must use
    /\b\w*_measured\b|\b\w*_scored\b|\bscored\b/.test(code) ||
    // an extracted predicate: `measured(x)`, `mayPublish…(x)`, `…WasRead(x)`, `…Tier(`
    /\bmeasured\s*\(|\bmayPublish\w*\s*\(|\w+WasRead\s*\(|\w+Tier\s*\(/.test(code) ||
    // an explicit early refusal
    /if\s*\(\s*!\w+[?.]?\.?\w*\.live\s*\)/.test(code) ||
    // A DISCRIMINATED UNION over the read's outcome, which is the STRONGEST shape here and
    // the one my detector insulted last. `changes/ModelChangeTimeline.tsx` gates its whole
    // numeric block on `read.kind === 'rows'`, where `timelineRead` returns
    // `reading | failed | failed | failed | empty | rows` — so `'rows'` is reachable only
    // past every failure arm, and a new outcome cannot compile until someone handles it.
    // A boolean `live` cannot express that, and a gate that demands one would push authors
    // AWAY from the better pattern. That is the failure mode to fear in a gate like this:
    // not a missed defect, but a correct design marked wrong.
    /\.kind\s*===\s*'(rows|measured|complete|loaded)'/.test(code) ||
    // A TOTAL RECORD OVER A THREE-VALUED VERDICT, which is the same shape as the union
    // above and got insulted next. `portfolio/UseCaseArtefactPanel.tsx` consults `.live`
    // only for its badge and gates every figure on `signal.verdict`, whose union is
    // `recorded | absent | unknown` — and `unknown` IS the store-unreadable arm, so an
    // unreadable read cannot render as a zero. It is STRONGER than a boolean `live`: there
    // are three outcomes, not two, and the panel's
    // `satisfies Record<ArtefactSignal['verdict'], unknown>` makes a fourth outcome fail to
    // compile until somebody decides how it reads.
    //
    // Matched on the TOTAL RECORD rather than on `verdict ===` alone, deliberately. Any
    // string comparison would be too loose to mean anything, whereas a record asserted
    // total over a `['verdict']` or `['state']` union is a real exhaustiveness guarantee
    // that a boolean cannot express. This is the second time this detector has had to learn
    // a correct design - the docstring above says that is the failure mode to fear, and it
    // was right twice.
    /satisfies\s+Record<[^>]*\['(verdict|state)'\]/.test(code)
  );
}

describe('the census can see the module', () => {
  it('walks a real tree', () => {
    // NOT DECORATION. Every assertion below iterates this list, so an empty or tiny
    // population would make the whole file pass vacuously — the failure shape this repo
    // has paid for repeatedly ("an accounting identity passes VACUOUSLY when its offender
    // sets are empty").
    expect(FILES.length).toBeGreaterThan(90);
  });

  it('finds files that actually consult live, or it is measuring nothing', () => {
    const consulting = FILES.filter((f) => liveUses(codeOnly(readFileSync(f, 'utf8'))).total > 0);
    expect(consulting.length).toBeGreaterThan(30);
  });
});

describe('a payload consulted for a badge must also be consulted for a gate', () => {
  it('no surface uses live ONLY as a badge prop', () => {
    const offenders: string[] = [];
    for (const file of FILES) {
      const name = file.split(/[\\/]/).pop()!;
      if (NO_FIGURES_OF_ITS_OWN.has(name)) continue;
      const rel = file.slice(file.indexOf('govern')).replace(/\\/g, '/');
      const code = codeOnly(readFileSync(file, 'utf8'));
      const { total, badgeProp } = liveUses(code);
      if (total === 0) continue; // consults no liveness at all — a different question
      if (total === badgeProp && !hasOtherGatingSignal(code)) {
        if (BADGE_ONLY_BASELINE.has(rel)) continue;
        offenders.push(
          `${rel}: ${total} use(s) of .live, all badge props, and no other gating signal`,
        );
      }
    }
    expect(
      offenders,
      'These surfaces label their provenance and gate nothing. A Demo badge does not stop ' +
        'a zero asserting a fact — gate the figure on the same flag, and withhold the ' +
        'colour with it:\n  ' + offenders.join('\n  '),
    ).toEqual([]);
  });

  it('the baseline is empty, and its size is pinned so it cannot grow', () => {
    // A CARDINALITY PIN, because no independent population of "surfaces we have not got to
    // yet" can exist — it is a statement about our own progress. Pinning it means adding an
    // entry fails here rather than passing silently, and the diff shows the regression.
    expect(BADGE_ONLY_BASELINE.size).toBe(0);
  });

  it('every baseline entry, if any are ever added, names a real file and a reason', () => {
    // Guards the stale-entry direction too: an entry for a deleted or renamed file would
    // silently exempt nothing while looking like coverage.
    const rels = new Set(
      FILES.map((f) => f.slice(f.indexOf('govern')).replace(/\\/g, '/')),
    );
    for (const [rel, reason] of BADGE_ONLY_BASELINE) {
      expect(rels.has(rel), `baseline names ${rel}, which is not a file in the module`).toBe(true);
      expect(reason.length, `baseline entry ${rel} has no reason`).toBeGreaterThan(20);
    }
  });
});

describe('the detector itself distinguishes a badge use from a gate', () => {
  // GATE-ON-THE-GATE. If `liveUses` could not tell the two apart, the assertion above
  // would pass over every file in the module and this whole test would be theatre.
  it('counts a badge prop as a badge prop', () => {
    expect(liveUses('<LiveDataBadge live={data.live} />')).toEqual({ total: 1, badgeProp: 1 });
    expect(liveUses('<LiveDataBadge live={!!d?.live} />')).toEqual({ total: 1, badgeProp: 1 });
  });

  it('counts a conditional, an assignment and a predicate argument as GATES', () => {
    expect(liveUses('if (!data.live) return null;').badgeProp).toBe(0);
    expect(liveUses('const ok = payload.live && payload.total > 0;').badgeProp).toBe(0);
    expect(liveUses('const m = measured(data) ? d.live : null;').badgeProp).toBe(0);
  });

  it('separates the two when a file does BOTH, which is the fixed state', () => {
    const fixed = '<LiveDataBadge live={d.live} />\nif (!d.live) return NOT_MEASURED;';
    const { total, badgeProp } = liveUses(fixed);
    expect(total).toBe(2);
    expect(badgeProp).toBe(1);
    expect(total === badgeProp).toBe(false);
  });
});

describe('the surfaces remediated on 2026-11-20 keep a real gate', () => {
  /**
   * A spot-check with named surfaces, as a SECOND and disjoint population.
   *
   * The census above is mechanical and could be defeated by a file that adds one unrelated
   * `.live` read. These are the specific surfaces whose defects were measured, so they are
   * asserted by name as well — two independent populations for one property, which is the
   * only thing that caught the link-census bug earlier today.
   */
  const REMEDIATED = [
    'finops/CallerAttribution.tsx',
    'finops/BudgetVariance.tsx',
    'finops/CapacityManagement.tsx',
    'GovernPostureScore.tsx',
    'TrustStack3Layer.tsx',
    'risk/PolicyAsCode.tsx',
    'operations/AgentAttribution.tsx',
    'operations/ControlTrends.tsx',
    'DevToolsGovernance.tsx',
    'marketplace/MarketplaceAdmin.tsx',
    'marketplace/MarketplaceLanding.tsx',
    'ShadowAI.tsx',
    'LivePromptTelemetry.tsx',
    'PromptAnalytics.tsx',
    'HallucinationDetection.tsx',
    'ModelMonitoring.tsx',
    'enforce/ModelDenyPlanPanel.tsx',
  ];

  it('each remediated surface exists and consults live outside a badge prop', () => {
    expect(REMEDIATED).toHaveLength(17);
    for (const rel of REMEDIATED) {
      const file = join(GOVERN, ...rel.split('/'));
      const code = codeOnly(readFileSync(file, 'utf8'));
      const { total, badgeProp } = liveUses(code);
      expect(total, `${rel} consults no liveness at all`).toBeGreaterThan(0);
      // EITHER a direct `.live` gate OR another recognised signal. Two of these seventeen
      // legitimately gate on a companion flag rather than `live` — see
      // `hasOtherGatingSignal` for why demanding `.live` here was unsound.
      expect(
        total - badgeProp > 0 || hasOtherGatingSignal(code),
        `${rel} consults .live ${total} time(s), all badge props, and shows no other ` +
          `gating signal — its gate was lost`,
      ).toBe(true);
    }
  });
});

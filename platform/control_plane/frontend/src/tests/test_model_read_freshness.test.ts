/**
 * THE AGE OF THE MODEL READ IS ON THE SCREEN, AND `null` NEVER WEARS `0`'s CLOTHES.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS DEFENDS, measured 2026-11-12
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `GET /govern/models/onboarding` is served from a 600-second process cache. An operator
 * recorded a real approval for `amazon.nova-micro-v1:0` (HTTP 201, then a 200 reading back
 * `status: "approved"`), re-read the endpoint seconds later, saw `approved: false` and
 * `in_use_unapproved: 9` unchanged, and concluded the write had FAILED. It had not.
 *
 * `a1c05a91` added `cached_age_seconds` to the response and a `Cached Ns ago` stamp to
 * `note`. **No component rendered the field** - so for anyone reading the UI the situation
 * was unchanged. `models/ReadFreshness.tsx` renders it, and this file grades three
 * properties of that, in increasing order of how easily they rot:
 *
 *   1. THE THREE STATES ARE DISTINCT. `0` means this request measured it, `null` means
 *      nobody said, a positive number is an age. No pair may render as another.
 *   2. THE STALENESS BAR IS WHERE IT SAYS IT IS, crossed from both sides.
 *   3. THE DISCLOSURE IS MOUNTED, and every surface that reads this endpoint has had a
 *      decision taken about whether it discloses - derived from the import graph, not from
 *      a list somebody has to remember to update.
 *
 * ── WHY THE FIRST BLOCK RENDERS RATHER THAN READS SOURCE ──────────────────────────────────
 * "null must never display as 0" is a claim about MARKUP, and a `toContain` over source
 * cannot see it: the component could branch correctly and still interpolate the wrong
 * variable. So the three states are rendered with `react-dom/server`, following
 * `test_rbac_role_affordance_rendered.test.ts` - `renderToStaticMarkup` needs no DOM, no
 * `jsdom`, and no new dependency (measured 2026-11-12: `node_modules` contains neither
 * `jsdom` nor `@testing-library`, and `vitest.config.ts` sets no `environment`, so all 148
 * files in `src/tests/` run in bare node).
 *
 * `ReadAgeNote` renders from the first paint with no `useEffect`, which is the condition
 * that makes it gradeable this way at all.
 *
 * ── WHY THE BAR IS PINNED AS A LITERAL AND NOT DERIVED FROM THE CONSTANT ──────────────────
 * `expect(readFreshness(STALE_AFTER_SECONDS).kind).toBe('stale')` would be the natural
 * spelling and it is UNFAILABLE: raising the constant moves both the input and the branch,
 * so the two sides stay equal by construction. That is the shape CLAUDE.md names - a gate
 * comparing a constant to itself. The constant is pinned to `60` on its own line, and the
 * arms are then asserted at the LITERALS `59` and `60`, so moving the constant breaks the
 * pin and inverting the comparison breaks one of the two arms.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve, sep } from 'path';
import { describe, expect, it } from 'vitest';

import {
  ReadAgeNote,
  STALE_AFTER_SECONDS,
  formatReadAge,
  readFreshness,
  readFreshnessDetail,
} from '../components/govern/models/ReadFreshness';
import { codeOnly } from './sourceText';

const GOVERN = resolve(__dirname, '..', 'components', 'govern');

/** What a reader SEES: the text nodes, with every tag (and therefore every `title=`) gone. */
function visibleText(markup: string): string {
  return markup.replace(/<[^>]*>/g, '').trim();
}

function render(age: number | null | undefined): string {
  return renderToStaticMarkup(createElement(ReadAgeNote, { age }));
}

describe('the three freshness states are distinct, and null is not zero', () => {
  it('null and undefined are UNKNOWN, and render no digit at all', () => {
    for (const absent of [null, undefined]) {
      const state = readFreshness(absent);
      expect(state.kind).toBe('unknown');
      // Exact, not `not.toBe(0)`: per CLAUDE.md, `not.toBe('x')` PASSES on `undefined`, so a
      // negative alone would survive the field being deleted outright.
      expect(state.seconds).toBeNull();
      expect(state.label).toBe('read age not reported');
      expect(state.detail).toContain('UNKNOWN');

      // THE PROPERTY, ON THE MARKUP. A digit in the visible text of the unknown arm is the
      // defect: it would mean an age got rendered where there is no age. Asserted as an
      // exact string AND as the absence of any digit, because the exact match could be
      // satisfied by a future label that happens to contain a number too.
      const markup = render(absent);
      expect(visibleText(markup)).toBe('read age not reported');
      expect(visibleText(markup)).not.toMatch(/\d/);
    }
  });

  it('0 means THIS request measured it, and says so in the tooltip', () => {
    const state = readFreshness(0);
    expect(state.kind).toBe('now');
    expect(state.seconds).toBe(0);
    expect(state.detail).toContain('Measured by this request');
    // A fresh read does not shout: nothing on the page.
    expect(state.label).toBeNull();
    expect(render(0)).toBe('');
  });

  it('0 and null do NOT render as one another, in either direction', () => {
    /**
     * The pair assertion the two tests above cannot make on their own. Both of them could
     * pass against an implementation that returned the SAME label for both inputs if that
     * label happened to satisfy each - so the two are compared directly here.
     */
    const now = readFreshness(0);
    const unknown = readFreshness(null);
    expect(now.kind).not.toBe(unknown.kind);
    expect(now.seconds).toBe(0);
    expect(unknown.seconds).toBeNull();
    // One is quiet, the other is on the page. Asserted as values, not as a difference.
    expect(now.label).toBeNull();
    expect(typeof unknown.label).toBe('string');
    expect(render(0)).toBe('');
    expect(render(null)).toContain('read age not reported');
    // And the two tooltips are different sentences, so a hover cannot conflate them either.
    expect(now.detail).not.toBe(unknown.detail);
    expect(now.detail).toContain('by this request');
    expect(unknown.detail).toContain('did not say');
  });

  it('a negative or non-finite age is UNKNOWN, never rounded toward "now"', () => {
    /**
     * The backend clamps with `max(0, ...)`, so this is a guard against the value arriving
     * from somewhere else - clock skew across a container rebuild being the realistic one.
     * It matters because the wrong answer here is the strongest claim available: a `-3`
     * coerced toward zero reads as "measured now".
     */
    for (const bad of [-1, -3600, Number.NaN, Number.POSITIVE_INFINITY]) {
      const state = readFreshness(bad);
      expect(state.kind).toBe('unknown');
      expect(state.seconds).toBeNull();
      expect(visibleText(render(bad))).not.toMatch(/\d/);
    }
  });
});

describe('the staleness bar is where the module says it is', () => {
  it('the bar is 60 seconds', () => {
    // A LITERAL. Deriving the boundary cases from this constant below would make them
    // unfailable; this line is what makes moving it visible.
    expect(STALE_AFTER_SECONDS).toBe(60);
  });

  it('59s is fresh and silent; 60s is stale and on the page', () => {
    const fresh = readFreshness(59);
    expect(fresh.kind).toBe('fresh');
    expect(fresh.seconds).toBe(59);
    expect(fresh.label).toBeNull();
    expect(fresh.detail).toContain('59s ago');
    expect(render(59)).toBe('');

    const stale = readFreshness(60);
    expect(stale.kind).toBe('stale');
    expect(stale.seconds).toBe(60);
    expect(stale.label).toBe('measured 1 min ago');
    expect(visibleText(render(60))).toBe('measured 1 min ago');
  });

  it('a ten-minute-old read - the full TTL - names the consequence, not just the age', () => {
    /**
     * 600s is the real worst case: `_ONBOARDING_TTL` in
     * `services/govern_model_onboarding_service.py` is 600. The age alone is not the
     * disclosure - "measured 10 min ago" means nothing to a reader who does not know that a
     * write in that window is invisible - so the tooltip is asserted to carry the
     * consequence.
     */
    const state = readFreshness(600);
    expect(state.kind).toBe('stale');
    expect(state.label).toBe('measured 10 min ago');
    expect(state.detail).toContain('NOT reflected here');
    const markup = render(600);
    expect(visibleText(markup)).toBe('measured 10 min ago');
    // The explanation is in a `title=`, which is this repo's first choice for a method a
    // reader must be able to check without being made to read it.
    expect(markup).toContain('title=');
    expect(markup).toContain('NOT reflected here');
  });

  it('durations read as durations at every unit boundary', () => {
    expect(formatReadAge(0)).toBe('0s');
    expect(formatReadAge(59)).toBe('59s');
    expect(formatReadAge(60)).toBe('1 min');
    expect(formatReadAge(599)).toBe('9 min');
    expect(formatReadAge(600)).toBe('10 min');
    expect(formatReadAge(3600)).toBe('1h');
    expect(formatReadAge(3660)).toBe('1h 1 min');
  });
});

describe('the badge tooltip carries the age AND whatever the response said', () => {
  it('composes the age sentence with the note, and survives a missing note', () => {
    const withNote = readFreshnessDetail('approval store answered · Cached 300s ago', 300);
    // The age in the TOOLTIP is the stale arm's `detail`, not its `label` - the two are
    // worded differently on purpose and this assertion is pinned to the one that renders
    // here. Both the age and the response's own sentence have to survive the compose.
    expect(withNote).toContain('read from AWS 5 min ago');
    expect(withNote).toContain('approval store answered');
    // The age sentence comes FIRST, so a reader who truncates the tooltip still gets it.
    expect(withNote.indexOf('5 min ago')).toBeLessThan(withNote.indexOf('approval store'));

    // A null/absent note must not produce the string "null" in a tooltip.
    for (const noNote of [null, undefined, '']) {
      const out = readFreshnessDetail(noNote, 0);
      expect(out).toContain('Measured by this request');
      expect(out).not.toContain('null');
      expect(out).not.toContain('undefined');
    }
  });

  it('an UNKNOWN age composes a tooltip that claims nothing, with no digit from the age', () => {
    const out = readFreshnessDetail(null, undefined);
    expect(out).toContain('UNKNOWN');
    // No age was reported, so no age may appear. The note is null here, so every digit in
    // the result would have to have come from the age.
    expect(out).not.toMatch(/\d+\s*(s|min|h) ago/);
  });
});

describe('the disclosure is mounted, and every reader of this endpoint has had a decision', () => {
  /**
   * ══════════════════════════════════════════════════════════════════════════════════════
   * THE POPULATION IS THE IMPORT GRAPH, NOT A LIST I TYPED
   * ══════════════════════════════════════════════════════════════════════════════════════
   *
   * Per CLAUDE.md: a hand-maintained gate list is not a gate, because deleting an entry
   * passes. The independent population available here is every file under
   * `components/govern` that READS this endpoint - either by calling
   * `governModelOnboardingApi` directly or through the shared `useModelOnboarding()` hook.
   * Both spellings are matched, over `codeOnly`, and the two lists below must partition it
   * exactly.
   *
   * `codeOnly` is load-bearing and not hygiene: `ModelManagement.tsx` contains the comment
   * *"`governModelOnboardingApi` is deliberately NOT imported here"*, so a raw-source scan
   * would enrol it for the wrong reason. (It is in the population anyway - it calls the
   * hook - but it would have been there on the strength of a sentence saying the opposite.)
   *
   * So a new consumer of this read cannot arrive without someone deciding whether it
   * discloses the age, and `UNDISCLOSED` cannot become a hiding place without the reason
   * being written down next to the file name.
   */
  /**
   * ── THE DISCRIMINATOR IS "CAN A STALE READ MISREPRESENT A WRITE?", NOT "IS THERE A
   *    NUMBER ON SCREEN?" ─────────────────────────────────────────────────────────────────
   * The measured defect was an APPROVAL: a human recorded one, the cached read still said
   * it was absent, and that read as a failed write. Approval (and retirement) are the only
   * fields on this response that a reader of this app can change; catalog metadata,
   * lifecycle dates and invocation counts move on AWS's own schedule, where a minute of age
   * carries nothing like the same risk.
   *
   * TWO OF THESE REASONS WERE WRONG ON THE FIRST WRITING AND THE ACT OF WRITING THEM IS
   * WHAT CAUGHT IT. `DeploymentGate.tsx` was filed as "gate verdicts, not approval state" -
   * its TALLY is gate verdicts, but every row badges `APPROVAL_META[approvalState(r)]`, so a
   * stale read shows a recorded approval as absent at row level. And
   * `evals/RunProbeAction.tsx` was filed as "a picker, publishes no count" - `resolveScope`
   * renders `N of M models - in production with no approval` on its scope banner, which is
   * the defect's own number. Both are now in DISCLOSES. A reason you cannot verify is a
   * reason that is probably false.
   */
  const DISCLOSES: Record<string, string> = {
    'models/DashboardKpis.tsx':
      'the five headline estate tiles - total, in production, ever approved, has a gate '
      + 'verdict - are all this read. The module front door.',
    'ModelRegistry.tsx':
      'the five summary tiles, one of which IS the number from the measured defect: '
      + '`funnel.in_use_unapproved`.',
    'approvals/ModelApprovalPanel.tsx':
      'records the approval AND renders a count of approvals, so the write and the '
      + 'pre-write answer are on one screen. The sharpest instance.',
    'DeploymentGate.tsx':
      'every row badges APPROVAL state off this read (APPROVAL_META[approvalState(r)]), so '
      + 'a stale answer shows a recorded approval as absent at row level.',
    'evals/RunProbeAction.tsx':
      'its scope banner publishes `N of M models - in production with no approval` through '
      + 'resolveScope, which is the defect\'s own number, on a screen that spends money.',
  };

  const UNDISCLOSED: Record<string, string> = {
    'models/useModelOnboarding.ts':
      'the fetch hook itself. It renders nothing, and it returns the response VERBATIM '
      + 'including cached_age_seconds, which is what makes every disclosure above possible.',
    'ModelManagement.tsx':
      'A REAL UNCOVERED SURFACE, not an exemption: it renders inProductionCount / '
      + 'approvedCount / attentionTally off this read. Owned by a concurrent session and '
      + 'not edited here.',
    'loop/useModelControlLoop.ts':
      'A REAL UNCOVERED SURFACE: the Overview board publishes per-stage counts from this '
      + 'read. components/govern/loop/ is owned by a concurrent session and not edited here.',
    'ModelLifecycle.tsx':
      'its spine-derived counts are sunset exposure (sunsetPlan over onboarding.rows), '
      + 'which moves on AWS lifecycle metadata and invocations rather than on a write; and '
      + 'it already passes detail={onboarding.note}, so the backend stamp is in its tooltip.',
    'models/SpendUnderGovernance.tsx':
      'renders money from the cost read; this endpoint supplies only the model list it '
      + 'joins against, and the cost read carries its own provenance and its own badge.',
    'writes/RecordModelChangeDrawer.tsx':
      'a model selector inside a write drawer. Its only count is `{rows.length} models to '
      + 'choose from`, the size of the chooser, which no approval or retirement moves.',
  };

  /** Every `.ts`/`.tsx` under `components/govern`, recursively, module-relative. */
  function governFiles(dir = GOVERN): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) out.push(...governFiles(abs));
      else if (/\.tsx?$/.test(name)) out.push(relative(GOVERN, abs).split(sep).join('/'));
    }
    return out;
  }

  const spineReaders = governFiles().filter((rel) => {
    const code = codeOnly(readFileSync(resolve(GOVERN, ...rel.split('/')), 'utf8'));
    return /governModelOnboardingApi/.test(code) || /useModelOnboarding\(\)/.test(code);
  });

  it('the scan finds the readers at all, so an empty population cannot pass', () => {
    // A glob or a filter that matches nothing is this repo's most repeated silent failure.
    expect(spineReaders.length).toBeGreaterThan(5);
    expect(spineReaders).toContain('models/DashboardKpis.tsx');
    expect(spineReaders).toContain('models/useModelOnboarding.ts');
  });

  it('EVERY reader of this endpoint is in exactly one list, with nothing listed twice', () => {
    const listed = [...Object.keys(DISCLOSES), ...Object.keys(UNDISCLOSED)];
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...spineReaders].sort());
    // Every reason is a real sentence. An empty string would satisfy the identity above and
    // document nothing, which is how an exclusion list becomes a hiding place.
    for (const [file, why] of Object.entries({ ...DISCLOSES, ...UNDISCLOSED })) {
      expect(why.length, `${file} has no stated reason`).toBeGreaterThan(40);
    }
  });

  it('each DISCLOSES surface really mounts the note, against the real field', () => {
    for (const rel of Object.keys(DISCLOSES)) {
      const code = codeOnly(readFileSync(resolve(GOVERN, ...rel.split('/')), 'utf8'));
      // The import AND the mount. The import alone is satisfied by a dead import line,
      // which is how a previous gate in this module went green over a removed call.
      expect(code, `${rel} does not import the note`).toMatch(/ReadAgeNote/);
      expect(code, `${rel} does not mount <ReadAgeNote age=`)
        .toMatch(/<ReadAgeNote\s+age=\{[^}]*cached_age_seconds\}/);
    }
  });

  it('DashboardKpis folds the age into the badge tooltip as the WHOLE call', () => {
    /**
     * The fragment `readFreshnessDetail` would be satisfied by the import line. The whole
     * call with both arguments is asserted instead, so swapping the note back in on its own
     * (`detail={data?.note ?? undefined}`, which is what this replaced) goes red.
     */
    const code = codeOnly(
      readFileSync(resolve(GOVERN, 'models', 'DashboardKpis.tsx'), 'utf8'),
    );
    expect(code).toContain(
      'detail={readFreshnessDetail(data?.note, data?.cached_age_seconds)}',
    );
    expect(code).not.toContain('detail={data?.note ?? undefined}');
  });

  it('NOWHERE in the module does the age get defaulted to 0', () => {
    /**
     * THE ONE-LINE REGRESSION THIS WHOLE FILE EXISTS TO STOP. `cached_age_seconds ?? 0` is
     * the obvious way to satisfy a `number` prop, it typechecks, it renders, and it turns
     * every unknown age into the single strongest freshness claim available. CLAUDE.md
     * records `or 0` doing exactly this on a different field, in both directions.
     *
     * Scanned over the WHOLE module rather than the three mount sites, because the next
     * consumer is the one that would write it.
     */
    // READ AND STRIPPED ONCE. This scanned the module TWICE — once for offenders, once for
    // the non-vacuity check — and `codeOnly` over every file in `components/govern` costs
    // seconds, so in the full 148-file suite it blew vitest's 5s default and FAILED on its
    // own cost rather than on the code. It passed when run alone, which is the dangerous
    // version: a gate that is green in isolation and red in CI reads as a flake and gets
    // skipped. Same failure I hit in `test_govern_rbac_ui_gating.test.ts` the same day.
    const scanned = governFiles().map((rel) => [
      rel,
      codeOnly(readFileSync(resolve(GOVERN, ...rel.split('/')), 'utf8')),
    ] as const);

    const offenders = scanned
      .filter(([, code]) => /cached_age_seconds\s*(\?\?|\|\|)\s*0/.test(code))
      .map(([rel]) => rel);
    expect(offenders).toEqual([]);
    // Non-vacuity: the field has to still BE somewhere in the module, or this scan is
    // guarding an identifier nobody uses and would pass after the feature was deleted.
    const users = scanned.filter(([, code]) => /cached_age_seconds/.test(code));
    expect(users.length).toBeGreaterThanOrEqual(Object.keys(DISCLOSES).length);
  });
});

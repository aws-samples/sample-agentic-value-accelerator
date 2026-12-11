/**
 * NO EMOJI ANYWHERE THE MODEL MANAGEMENT MODULE CAN REACH — population DERIVED, not listed.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY A SECOND EMOJI GATE EXISTS, measured 2026-11-14
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * An emoji gate already existed and did not catch a live offender. `test_model_governance_
 * honesty.test.ts` asserts
 *
 *     expect(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(RENDER)).toBe(false)
 *
 * where `RENDER` is a slice of ONE file's source — and the file is `ModelGovernance.tsx`
 * (`:129`), not the offender. The defect it missed:
 *
 *   * `ModelOperations.tsx` rendered a reaction chip as `{r.emoji} {r.users.length}`.
 *   * `ModelOperations.tsx` contains NO emoji character. The literals lived in
 *     `mockData.ts` (`reactions: [{ emoji: '…' }]`) and reached the screen through a
 *     variable.
 *
 * So TWO things had to be true for it to hide, and both are worth naming because fixing only
 * the first would leave it hidden: the existing gate never read the offending file at all,
 * AND pointing it at that file would not have helped, because the character is not there. A
 * per-file scan of the rendering component passes while the module renders an emoji.
 * That is this repo's recorded error shape — **a FILE fact mistaken for a SCREEN fact**, the
 * same one that produced "fleet is a zero-action module" (true: `FleetOverview.tsx` issues no
 * write of its own; false: it renders one, two levels down). A gate over one file's text
 * cannot answer "does this module render an emoji?".
 *
 * THE FIX IN SHAPE: the population here is the static AND dynamic import closure of
 * `ModelManagement.tsx` — the module shell — so every file the module can mount is scanned,
 * and the list is maintained by the APP (its own import statements) rather than by this test.
 * A hand-kept list is not a gate: deleting an entry passes. The prose-density ratchet learned
 * that the expensive way, deriving its module from a hand-kept list of THREE while 103 files
 * were mounted, 72 unenrolled, 101 paragraphs uncounted.
 *
 * LAZY `import()` IS THE LOAD-BEARING HALF, and the two halves of the defect differ, which
 * is worth stating exactly rather than rounding off. `mockData.ts` — where the literals lived
 * — IS statically reachable (`ModelManagement.tsx:79`, `import { MODELS } from './mockData'`),
 * so a static-only walk would have caught the data. `ModelOperations.tsx` — the file that
 * RENDERS them — is reached ONLY via `import('./ModelOperations')`, as is `ModelRegistry.tsx`;
 * most of this module's tabs are lazy. So the lazy arm is what carries the renderers, and an
 * emoji written directly into a tab component is precisely what a static walk would miss.
 * Mutation M1 (data) and M2 (renderer) were run separately for this reason. That is why
 * `reachableFrom` is reused from `actCensusLib.ts` instead of written again: it is already the
 * population for two act-census gates, it already matches both import forms, and a second
 * walker is a second place for the lazy arm to be forgotten. Proven load-bearing by mutation:
 * stubbing `reachableFromShell()` down to the shell alone leaves an emoji planted in
 * `ModelOperations.tsx` UNDETECTED while the shell-only assertion still fails, so the walk is
 * carrying real coverage rather than decorating the test name.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT COUNTS AS AN EMOJI HERE, AND WHAT DELIBERATELY DOES NOT
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * INCLUDED, four ranges, each for a reason rather than for breadth:
 *
 *   U+1F300-1FAFF  Pictographic (Misc Symbols & Pictographs, Emoticons, Transport,
 *                  Supplemental Symbols, Symbols & Pictographs Extended-A). The thumbs-up
 *                  that was removed was U+1F44D and sits here.
 *   U+1F1E6-1F1FF  Regional indicators, i.e. flag emoji. `GOVERN_DESIGN_STANDARDS.md:327`
 *                  records three flag emoji in `ModelRegistry.tsx`, which IS in this closure.
 *                  Re-measured 2026-11-14: zero remain in that file, so including the range
 *                  ratchets a cleanup that already happened. NOTE it is BELOW U+1F300 — a
 *                  "pictographic range" that starts at U+1F300 does not contain flags.
 *   U+FE0F         Variation Selector-16. It is what turns a text-presentation glyph into an
 *                  emoji-presentation one, so a scan that ignores it misses the mechanism.
 *   U+2600-27BF    Misc Symbols + Dingbats. **This range is why the gate catches the whole
 *                  defect rather than half of it**: the second literal removed was U+2705
 *                  (white heavy check mark), which is NOT in U+1F300-1FAFF. A
 *                  pictographic-only gate would have gone green over it.
 *
 * EXCLUDED, deliberately, and these are decisions not oversights:
 *
 *   * The icon-substitute DINGBAT baseline `✓ ✕ ✗ ↻ ● ○ ◐ ★ ▲ ▼` is a separate, tracked,
 *     pre-existing issue — `GOVERN_DESIGN_STANDARDS.md:143` records **68 occurrences across
 *     27 files** as a standing baseline. Four of those ten glyphs (U+2713, U+2715, U+2717,
 *     U+2605) fall inside U+2600-27BF, so this gate would inherit them. Measured
 *     2026-11-14 across `src/components/**`: `✓`/`✕`/`✗` appear **40 times in 19 files**, of
 *     which 5 are under `components/govern` — and **ZERO are inside this module's closure**.
 *     So no exclusion list is needed and none is kept: the range goes in whole, the current
 *     count is zero, and a dingbat arriving in a closure file would now be blocked rather
 *     than added to a baseline. Nothing outside the closure is touched.
 *   * Navigational `→`/`←` (U+2192/U+2190) and decorative `•` (U+2022) are an accepted
 *     platform-wide typographic convention per the same standards doc, and all three are
 *     outside every range above, so the carve-out is structural rather than listed.
 *   * Box-drawing characters used in comment rules (U+2500-257F) are outside the ranges too;
 *     this file and most of the module use them in docblocks.
 *
 * RAW SOURCE, NOT COMMENT-STRIPPED. A character inside a `//` comment does not render, so
 * stripping comments would be the semantically tighter scan — and it is rejected anyway,
 * because a stripper that mis-parses (a `//` inside a string literal, a `/*` inside a regex)
 * hides a character that DOES render. Failing closed on a comment is a one-character fix;
 * a false green is not. The one comment glyph this surfaced (a U+26A0 in `mockData.ts`) was
 * spelled out as the word instead, which is the same move the secret scanner requires:
 * describe the character, never quote it. If you need to write about an emoji in a file in
 * this closure, name its codepoint.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * MUTATION RESULTS (2026-11-14) — a gate in this repo is not trusted until it has gone RED
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * See the harness report in the session notes. Every row graded on the parsed vitest summary
 * line, never on an exit code: a run that crashes before collecting anything exits non-zero
 * and would be scored KILLED, which manufactures confidence instead of hiding a survivor.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';

// DERIVED POPULATION, SHARED MACHINERY. `reachableFrom` follows `from '...'` AND
// `import('...')`; it is already the population for `test_model_act_census.test.ts` and
// `test_govern_act_census.test.ts`, so it is maintained for two other gates as well as this
// one. `actCensusLib.ts` is not collected by vitest (`include: ['src/**/*.test.ts']`).
import { GOVERN, SRC, reachableFrom } from './actCensusLib';

const SHELL = resolve(GOVERN, 'ModelManagement.tsx');

/**
 * The four ranges, in ONE place. Parsed back out below so the gate's REACH is pinned and not
 * just its output — a scan whose reach is unasserted can be silently narrowed, which is
 * exactly how `what=` went missing from the jargon scan's prop list and hid a live offender.
 */
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{2600}-\u{27BF}]/gu;

const EXPECTED_RANGES = [
  ['1F300', '1FAFF'],   // pictographic
  ['1F1E6', '1F1FF'],   // regional indicators / flags
  ['FE0F', 'FE0F'],     // variation selector-16
  ['2600', '27BF'],     // misc symbols + dingbats
] as const;

/** Every file the module shell can mount, relative to `src/`, for readable failures. */
function reachableFromShell(): string[] {
  return reachableFrom(SHELL).map(f => relative(SRC, f).split(sep).join('/'));
}

interface Offender {
  file: string;
  line: number;
  codepoint: string;
  text: string;
}

/**
 * Hoisted out of every `it()` on purpose. The scan is identical for all assertions and the
 * prose-density gate's own history is three wall-clock flakes from re-scanning the tree
 * inside a test: 120 files share the clock in a full run, so per-test timeouts bite there and
 * never when you check the file by hand.
 */
function scan(files: string[]): Offender[] {
  const out: Offender[] = [];
  for (const rel of files) {
    let src: string;
    try { src = readFileSync(resolve(SRC, rel), 'utf8'); } catch { continue; }
    // No `.test()` pre-filter: `EMOJI` is global, and `.test()` on a global regex advances
    // `lastIndex`, so a pre-filter is one forgotten reset away from skipping matches.
    src.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(EMOJI)) {
        out.push({
          file: rel,
          line: i + 1,
          codepoint: `U+${(m[0].codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0')}`,
          text: line.trim().slice(0, 100),
        });
      }
    });
  }
  return out;
}

const CLOSURE = reachableFromShell();
const OFFENDERS = scan(CLOSURE);

const fmt = (o: Offender[]) =>
  o.map(x => `${x.file}:${x.line} ${x.codepoint}  | ${x.text}`).join('\n');

const OPERATIONS = resolve(GOVERN, 'ModelOperations.tsx');
const MOCKDATA = resolve(GOVERN, 'mockData.ts');
const ICONS = resolve(GOVERN, 'icons.tsx');
const OPERATIONS_SRC = readFileSync(OPERATIONS, 'utf8');
const MOCKDATA_SRC = readFileSync(MOCKDATA, 'utf8');
const ICONS_SRC = readFileSync(ICONS, 'utf8');

describe('the model management module renders no emoji, over a derived population', () => {
  // ───────────────────────────── the population itself ─────────────────────────────

  it('derives its population from the shell import closure, lazy imports included', () => {
    // A FLOOR, not an equality: the closure was 124 files on 2026-11-14 (118 inside
    // `components/govern`), and the module is under active development by several sessions.
    // Pinning the exact count would turn every added sub-component into a failure; pinning a
    // floor still catches the failure mode that matters, which is the walk collapsing.
    expect(CLOSURE.length).toBeGreaterThan(90);

    // `ModelOperations.tsx` and `ModelRegistry.tsx` are reachable ONLY through a lazy
    // `import()` from the shell; if either drops out, the walk has stopped following
    // `import(` and this gate has quietly shrunk to the static graph. `mockData.ts` is
    // STATICALLY reachable (`ModelManagement.tsx:79`) and is asserted for completeness, not
    // as evidence about the lazy arm — conflating the two is how a static-only walk reads as
    // proven.
    expect(CLOSURE).toContain('components/govern/ModelOperations.tsx');
    expect(CLOSURE).toContain('components/govern/ModelRegistry.tsx');
    expect(CLOSURE).toContain('components/govern/mockData.ts');

    // ...and that the reach really is lazy rather than incidentally static, so the previous
    // assertion cannot be satisfied by a static edge appearing later.
    const shellSrc = readFileSync(SHELL, 'utf8');
    expect(shellSrc).toContain("import('./ModelOperations')");
    expect(shellSrc).toContain("import('./ModelRegistry')");

    // The shell itself is in its own closure. Cheap, and it is the one member a broken walk
    // still returns, so the lazy assertions above are the discriminator and this is the
    // control.
    expect(CLOSURE).toContain('components/govern/ModelManagement.tsx');
  });

  it('pins the ranges it scans, parsed back out of the regex that does the scanning', () => {
    // A SCAN'S REACH MUST BE PINNED, NOT JUST ITS OUTPUT. Deleting a range from `EMOJI`
    // leaves a narrower gate that still passes over a clean tree; parsing the source of the
    // regex makes the narrowing itself the failure.
    const ranges = [...EMOJI.source.matchAll(/\\u\{([0-9A-F]{4,5})\}(?:-\\u\{([0-9A-F]{4,5})\})?/g)]
      .map(m => [m[1], m[2] ?? m[1]]);
    expect(ranges).toEqual(EXPECTED_RANGES.map(r => [r[0], r[1]]));
    expect(EMOJI.flags).toContain('u');   // without /u the surrogate ranges do not match

    // The pair that proves the two WIDE ranges are both doing work: the removed literals were
    // U+1F44D (inside 1F300-1FAFF) and U+2705 (inside 2600-27BF, NOT inside 1F300-1FAFF).
    // Asserted by codepoint arithmetic rather than by embedding the characters, since
    // embedding them here would make this very file an offender if it ever joined a closure.
    const inRange = (cp: number) =>
      EXPECTED_RANGES.some(([lo, hi]) => cp >= parseInt(lo, 16) && cp <= parseInt(hi, 16));
    expect(inRange(0x1f44d)).toBe(true);
    expect(inRange(0x2705)).toBe(true);
    expect(0x2705 < 0x1f300).toBe(true);   // why a pictographic-only range is not enough
    // ...and the accepted typographic carve-outs stay outside, so the standards doc's
    // `→`/`←`/`•` convention is not retroactively a defect.
    expect(inRange(0x2192)).toBe(false);   // →
    expect(inRange(0x2190)).toBe(false);   // ←
    expect(inRange(0x2022)).toBe(false);   // •
    expect(inRange(0x2500)).toBe(false);   // box drawing, used in every docblock here
  });

  // ───────────────────────────── the assertion itself ─────────────────────────────

  it('finds no emoji in any file the module can mount', () => {
    expect(
      OFFENDERS,
      `emoji reached a file in the model module's import closure:\n${fmt(OFFENDERS)}`,
    ).toEqual([]);
  });

  it('would still fail on the shell alone, so a collapsed walk cannot read as clean', () => {
    // The control for the mutation that stubs the walk: the shell is always in the
    // population, so a shell emoji is caught either way. It is the LAZY members above that
    // the walk is responsible for, which is what makes that mutation diagnostic.
    expect(scan(['components/govern/ModelManagement.tsx'])).toEqual([]);
  });

  // ──────────────── the reaction chip, which is what made this necessary ────────────────

  it('types reactions as a named kind, so a third reaction cannot be a character', () => {
    // `emoji: string` was free text. The field is a discriminated kind now, resolved through
    // a TOTAL Record — the same device as `FINDING_SLOT` in `loop/modelLifecycleBoard.ts`,
    // where a sixth finding does not compile until someone decides which stage owns it.
    expect(MOCKDATA_SRC).toContain('export type ReactionKind =');
    expect(MOCKDATA_SRC).toContain(
      'export const REACTION_META: Record<ReactionKind, { icon: IconName; label: string }>',
    );
    // The ANNOTATION is the whole mechanism and it is one keystroke from useless: widening it
    // to `Record<string, …>` makes an unlisted kind legal again and nothing else here would
    // notice. Asserted literally, for the same reason `CORE_MODULES` needs its
    // `as const satisfies` pinned.
    expect(MOCKDATA_SRC).not.toContain('REACTION_META: Record<string,');
    // And the field no longer carries a character.
    expect(MOCKDATA_SRC).not.toContain('reactions?: { emoji: string; users: string[] }[]');
    expect(MOCKDATA_SRC).toContain('reactions?: { kind: ReactionKind; users: string[] }[]');

    // Every union member has an entry. TypeScript already guarantees totality in the
    // compile-time direction; this catches the other one — a key in the Record that is not in
    // the union is a type error, but a union member silently dropped from BOTH is not a
    // defect TypeScript can see, and it would delete a reaction from the UI.
    const union = (MOCKDATA_SRC.match(/export type ReactionKind = ([^;]+);/) as RegExpMatchArray)[1];
    const kinds = [...union.matchAll(/'([^']+)'/g)].map(m => m[1]);
    expect(kinds.length).toBeGreaterThanOrEqual(2);
    const metaBlock = MOCKDATA_SRC.slice(
      MOCKDATA_SRC.indexOf('export const REACTION_META'),
      MOCKDATA_SRC.indexOf('export interface DiscussionThread'),
    );
    expect(metaBlock.length).toBeGreaterThan(0);
    for (const k of kinds) {
      expect(metaBlock, `REACTION_META has no entry for '${k}'`).toContain(`'${k}': { icon:`);
    }
  });

  it('renders the chip as an Icon with an accessible label, not a bare glyph', () => {
    expect(OPERATIONS_SRC).toContain('const meta = REACTION_META[r.kind];');
    expect(OPERATIONS_SRC).toContain('<Icon name={meta.icon}');
    // The emoji was carrying the reaction's MEANING. `Icon` renders `aria-hidden="true"`, so
    // an unlabelled icon would drop it outright — both the hover and the AT text are asserted
    // because either one alone leaves a class of user with a number and no noun.
    expect(OPERATIONS_SRC).toContain('title={`${meta.label} - ${r.users.join(\', \')}`}');
    expect(OPERATIONS_SRC).toContain('<span className="sr-only">{meta.label}</span>');
    // The old render, gone. Counted rather than `toContain`-ed in the negative, because
    // `r.emoji` appearing anywhere at all in this file would mean the field survived.
    expect((OPERATIONS_SRC.match(/r\.emoji/g) ?? []).length).toBe(0);
  });

  it('resolves every icon REACTION_META names against the real IconName union and PATHS', () => {
    // An `<Icon name>` that is not in `PATHS` renders an EMPTY `<svg>` — a blank where the
    // reaction used to be, which is a worse outcome than the emoji and is invisible to
    // `tsc` if the name was added to the union and not to the Record. Both ends asserted.
    const metaBlock = MOCKDATA_SRC.slice(
      MOCKDATA_SRC.indexOf('export const REACTION_META'),
      MOCKDATA_SRC.indexOf('export interface DiscussionThread'),
    );
    const icons = [...metaBlock.matchAll(/icon: '([^']+)'/g)].map(m => m[1]);
    expect(icons.length).toBeGreaterThanOrEqual(2);
    for (const name of icons) {
      expect(ICONS_SRC, `'${name}' is not in the IconName union`).toContain(`| '${name}'`);
      expect(ICONS_SRC, `'${name}' has no PATHS entry`).toContain(`  '${name}': (`);
    }
  });
});

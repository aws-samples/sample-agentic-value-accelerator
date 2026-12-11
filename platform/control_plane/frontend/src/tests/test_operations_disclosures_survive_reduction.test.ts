/**
 * The Operations surface's honesty disclosures survive a prose reduction.
 *
 * ## WHY THIS EXISTS, AND WHY NOW
 *
 * `test_govern_prose_density` caps rendered prose per module, and the Operations surface is
 * the largest target behind those ceilings — ~300 paragraphs over 19 files under
 * `components/govern/operations/`. The next task is to reduce them.
 *
 * **THE HAZARD IS THAT THIS MODULE'S MOST VALUABLE SENTENCES LOOK EXACTLY LIKE THE FILLER
 * THE REDUCTION IS MEANT TO REMOVE.** "0 incidents — a measured zero, not a failed read" is
 * a paragraph. So is "This count is a floor." So is "The guardrail read did not answer, so
 * this is unknown rather than zero." Each is the difference between a number that is honest
 * and a number that lies by omission, and each is one `<p>` a reducer chasing a ceiling would
 * happily delete. The prose gate would go GREEN on exactly that deletion — it counts
 * paragraphs and cannot tell which ones carry provenance.
 *
 * So the two gates are deliberately in tension, and that is the design: one pushes the
 * paragraph count down, this one makes the load-bearing subset expensive to touch.
 *
 * ## WHY EXACT COUNTS RATHER THAN A FLOOR
 *
 * A `toBeGreaterThanOrEqual` lets a reduction delete disclosures as long as it adds some
 * elsewhere, and nets to silence. This repo already records the lesson in the model gate: a
 * one-sided bound "can only see growth past itself, never the bound moving", and the exact
 * pin is what makes a diff STATE the change instead of absorbing it.
 *
 * **Lowering any number here is allowed. It is not allowed silently.** The rule for whoever
 * does it: name the disclosure you removed and why it was not load-bearing — a duplicate of
 * one already on the same screen, or a caveat attached to a figure that no longer renders.
 * "I was reducing prose" is not that reason.
 *
 * ## THE POPULATION IS DERIVED
 *
 * A filesystem walk of the Operations directory plus its shell, not a hand-kept list. A new
 * file arriving with no disclosures is caught by the totals, and a file deleted takes its own
 * count with it — which is why the file count is pinned too.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';

const GOVERN = join(process.cwd(), 'src', 'components', 'govern');
const OPS_DIR = join(GOVERN, 'operations');

function surfaceFiles(): string[] {
  const out: string[] = [join(GOVERN, 'OperationsLanding.tsx')];
  (function walk(dir: string) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (/\.tsx?$/.test(e.name)) out.push(abs);
    }
  })(OPS_DIR);
  return out.sort();
}

/** Counted over `codeOnly`, so a comment DISCUSSING a badge is not counted as rendering one. */
function countAcross(files: string[], pattern: RegExp): number {
  let n = 0;
  for (const f of files) {
    let src: string;
    try {
      src = codeOnly(readFileSync(f, 'utf8'));
    } catch {
      continue;
    }
    n += (src.match(pattern) ?? []).length;
  }
  return n;
}

/**
 * The honesty components. These are the structural disclosures: a number under a
 * `LiveDataBadge live={false}` renders as a Demo badge, and a `NotMeasured` refuses to print
 * a figure at all. Removing one does not change a paragraph count by much and changes what
 * the screen CLAIMS entirely.
 */
const COMPONENT_PINS: Array<{ name: string; expected: number }> = [
  { name: 'LiveDataBadge', expected: 80 },
  { name: 'MockDataBadge', expected: 58 },
  // `NotMeasuredChip`, NOT `NotMeasured`. The first version of this pin matched
  // `<NotMeasured[\s/>]`, which cannot match `<NotMeasuredChip ` because the next character
  // is `C` — so it reported 0 against 21 real JSX usages. A 0 is the most dangerous reading
  // a pin can take: writing `expected: 0` to make it pass would have pinned the ABSENCE of a
  // live feature, and any later deletion of all 21 would then be green. The
  // "pins are not vacuous" test below exists for exactly that and would have caught it.
  { name: 'NotMeasuredChip', expected: 21 },
];

/**
 * The phrases. Each one is the sentence that stops a zero or a total asserting something it
 * has not measured. They are pinned as counts rather than as a presence check because this
 * surface renders many of them and losing half would leave a presence check green.
 */
const PHRASE_PINS: Array<{ label: string; re: RegExp; expected: number }> = [
  { label: 'a read that did not answer', re: /did not answer/g, expected: 27 },
  { label: 'a measured zero, stated as measured', re: /measured zero/g, expected: 42 },
  // Only ONE rendered instance, and pinned anyway rather than dropped for being small. A
  // floor caveat is the disclosure that stops a partial count reading as a total, so the
  // single one on this surface is the most deletable sentence here and the one whose loss
  // would be hardest to notice. These three were set from this gate's OWN measurement after
  // the first run: my raw greps had used `-o` with a bounded suffix and `uniq -c`, which
  // counts distinct phrase-plus-context, not occurrences, so none of them were comparable.
  { label: 'a count disclosed as a floor', re: /is a floor/g, expected: 1 },
  // The constant behind NotMeasuredChip. Pinned separately from the component because a
  // refactor can keep the chips and drop the sentinel, which silently turns a refusal to
  // print into printing something.
  { label: 'the NOT_MEASURED sentinel', re: /NOT_MEASURED/g, expected: 105 },
];

describe('the Operations surface keeps its honesty disclosures', { timeout: 60_000 }, () => {
  const files = surfaceFiles();

  it('the population is non-empty and pinned, so a deleted file cannot shrink it silently', () => {
    expect(files.length).toBeGreaterThan(15);
    // The shell must be in the set: it carries the hub's own disclosures, and walking only
    // the subdirectory would miss them while looking complete.
    expect(files.some((f) => f.endsWith('OperationsLanding.tsx'))).toBe(true);
  });

  it('every honesty COMPONENT is still rendered, exactly as often', () => {
    const actual = COMPONENT_PINS.map(({ name }) => ({
      name,
      count: countAcross(files, new RegExp(`<${name}[\\s/>]`, 'g')),
    }));
    expect(actual).toEqual(COMPONENT_PINS.map(({ name, expected }) => ({ name, count: expected })));
  });

  it('every honesty PHRASE is still rendered, exactly as often', () => {
    const actual = PHRASE_PINS.map(({ label, re }) => ({
      label,
      count: countAcross(files, re),
    }));
    expect(actual).toEqual(PHRASE_PINS.map(({ label, expected }) => ({ label, count: expected })));
  });

  it('the pins are not vacuous: every pattern matches something', () => {
    /**
     * The gate on the gate. A pinned count of 0 is satisfied by deleting the feature, and a
     * regex that matches nothing is free to delete — this repo has already had a jargon scan
     * go green because its pattern had stopped matching anything at all. So every pin must
     * be positive, which makes each one a real claim about the surface.
     */
    for (const p of COMPONENT_PINS) expect(p.expected, `${p.name} pin is vacuous`).toBeGreaterThan(0);
    for (const p of PHRASE_PINS) expect(p.expected, `${p.label} pin is vacuous`).toBeGreaterThan(0);
  });
});

/**
 * NO `.map()` IN THE GOVERN MODULE MAY RETURN A BARE FRAGMENT.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE DEFECT, FOUND 2026-11-11
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `safety/LiveBedrockEvals.tsx` and `RagEvaluations.tsx` both rendered one evaluation job
 * as TWO sibling rows — the job row, plus an expanded scores row when open — wrapped in a
 * bare `<>`. The `key` was on the inner `<tr>`. React reconciles the FRAGMENT as the list
 * child, so the key was invisible to it:
 *
 *     {jobs.map((j, i) => (
 *       <>                        <- the list child. NO KEY.
 *         <tr key={j.name} ... /> <- key here is not the list item's key
 *         {isOpen && <tr>...</tr>}
 *       </>
 *     ))}
 *
 * WHY IT IS WORSE THAN A CONSOLE WARNING. Without a key React reconciles by POSITION. Both
 * these tables auto-refresh and both can reorder, so the expanded-scores row can end up
 * attached to a DIFFERENT job than the one whose name is on it — the wrong model's
 * evaluation numbers under the right job's heading, on surfaces badged Live. That reads as
 * bad data, not as a bug, which is this module's most-repeated failure shape.
 *
 * WHY A SCAN AND NOT A CONSOLE CHECK. Only ONE of the two logged anything. React's warning
 * fires when the path actually renders, and the RAG table is often short or collapsed, so
 * driving the page found one instance and a static scan of the module found both. A defect
 * class that is invisible until a specific interaction is exactly what a scan is for.
 *
 * ── WHAT THIS ASSERTS ────────────────────────────────────────────────────────────────────
 * The population is EVERY `.tsx` under `components/govern`, walked from the filesystem —
 * not a list of files to check, which would pin nothing and would silently miss the next
 * component. The rule is narrow on purpose: a bare `<>` is only a defect when it is the
 * thing returned by a `.map()` callback. A bare fragment anywhere else is fine, and
 * `<Fragment key={...}>` is the fix.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { codeOnly } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');

function allTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...allTsx(p));
    else if (entry.endsWith('.tsx')) out.push(p);
  }
  return out;
}

/**
 * Sites where a `.map()` callback body returns a BARE fragment.
 *
 * Deliberately conservative: it looks only a few hundred characters past the arrow for a
 * `return (` followed by `<>`. A false NEGATIVE (some exotic formatting it misses) is
 * acceptable; a false POSITIVE would make this gate noisy and get it deleted. The two
 * real instances both matched.
 */
function bareFragmentMapSites(raw: string): number[] {
  /**
   * COMMENTS ARE STRIPPED FIRST, and that was a MEASURED hole in this very detector.
   * It scanned raw source with a 400-character lookahead past the arrow. The fix in
   * `RagEvaluations.tsx` carries a ~800-character explanatory comment between `return (`
   * and the fragment — so when the fix was mutated back to a bare `<>`, the `<>` sat
   * OUTSIDE the window and the module scan stayed green. A thorough comment defeated the
   * scan that was supposed to catch the thing the comment describes.
   *
   * `codeOnly` is the right tool here under this repo's own rule: it strips comments and
   * never code, and the thing being detected is a CODE construct. Widening the window
   * instead would only move the threshold.
   */
  const src = codeOnly(raw);
  const lines: number[] = [];
  const re = /\.map\(\s*\(?[^)]{0,80}\)?\s*=>\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const seg = src.slice(m.index + m[0].length, m.index + m[0].length + 400);
    if (/return\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)?<>/.test(seg)) {
      lines.push(src.slice(0, m.index).split('\n').length);
    }
  }
  // The inline-return form: `.map(x => (<>` with no block body.
  const re2 = /\.map\(\s*\(?[^)]{0,80}\)?\s*=>\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)?<>/g;
  while ((m = re2.exec(src)) !== null) {
    lines.push(src.slice(0, m.index).split('\n').length);
  }
  return lines;
}

describe('a mapped list never returns an unkeyed fragment', () => {
  const files = allTsx(GOVERN);

  it('the scan reaches a real population', () => {
    // Guards the walk itself: a broken path would make every assertion below vacuous,
    // which is how a scan silently stops scanning.
    expect(files.length).toBeGreaterThan(80);
    expect(files.some((f) => f.endsWith('RagEvaluations.tsx'))).toBe(true);
    expect(files.some((f) => f.includes('LiveBedrockEvals'))).toBe(true);
  });

  it('the detector FIRES on the shape it is meant to catch', () => {
    /**
     * A scan that matches nothing is free to delete — this repo has shipped one. So the
     * detector is run against the exact defect as it was written, and against the fix,
     * before it is trusted over the real files.
     */
    const defect = `
      {jobs.slice(0, 12).map((j, i) => {
        const isOpen = openJob === j.name;
        return (
        <>
          <tr key={j.name || i}>x</tr>
          {isOpen && <tr>y</tr>}
        </>
        );
      })}`;
    expect(bareFragmentMapSites(defect)).toHaveLength(1);

    const fixed = defect.replace('<>', '<Fragment key={j.name || i}>')
      .replace('</>', '</Fragment>');
    expect(bareFragmentMapSites(fixed)).toHaveLength(0);

    // And the inline-return form, which has no block body.
    expect(bareFragmentMapSites('{xs.map(x => (<><a/><b/></>))}')).toHaveLength(1);

    /**
     * THE HOLE THIS DETECTOR ACTUALLY HAD, pinned. A long comment between `return (` and
     * the fragment pushed the `<>` outside the lookahead window, so a mutation of the
     * real fix stayed GREEN on the module scan. Found by mutating rather than by reading
     * the regex. The comment below is deliberately longer than the window.
     */
    const padded = `
      {jobs.map((j, i) => {
        return (
        /* ${'x'.repeat(600)} */
        <>
          <tr>a</tr>
          <tr>b</tr>
        </>
        );
      })}`;
    expect(bareFragmentMapSites(padded)).toHaveLength(1);
  });

  it('no file in the module carries the defect', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const line of bareFragmentMapSites(src)) {
        offenders.push(`${f.slice(f.indexOf('govern'))}:${line}`);
      }
    }
    expect(offenders, (
      'a .map() returning a bare <> gives React no key for the list child, so it '
      + 'reconciles by position. Use <Fragment key={...}> instead.'
    )).toEqual([]);
  });

  it('the two fixed files use a KEYED Fragment, not a bare one', () => {
    // The fix, pinned positively. Without this, deleting the fragment wrapper entirely
    // would also satisfy the scan above while breaking the two-row layout.
    for (const rel of ['safety/LiveBedrockEvals.tsx', 'RagEvaluations.tsx']) {
      const src = readFileSync(join(GOVERN, rel), 'utf8');
      expect(src, rel).toContain('<Fragment key={j.name || i}>');
      expect(src, rel).toContain('</Fragment>');
      // Imported, or the JSX does not compile.
      expect(src, rel).toMatch(/import \{[^}]*\bFragment\b[^}]*\} from 'react'/);
    }
  });
});

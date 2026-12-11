/**
 * A SUPERSEDED CLAIM MAY NOT REAPPEAR WITHOUT ITS CORRECTION ABOVE IT.
 *
 * ── WHY THIS EXISTS, AND WHY IT IS NOT A SECOND COPY OF AN EXISTING GATE ──────────────
 * The claim "the model module's Enforce control is refusing / is not built / has no
 * mechanism" has now been false twice and been swept twice:
 *
 *   2026-11-10  the apply arm shipped (`ebae48c3`), and 18 sites still said it did not
 *               exist. Swept.
 *   2026-11-11  `d538cb32` applied `iam:PutRolePolicy` to nine roles and reverted it, so
 *               "refusing" became false. `7302e281` swept FOUR rendered strings.
 *   2026-11-12  ELEVEN more sites were still stale, including a `title=` on every tab, the
 *               module's front-door `hint=`, and a TRACKED design doc whose "Confirmation"
 *               section said no IAM policy had ever been created.
 *
 * Gates already pin what the rendered strings say RIGHT NOW (`test_model_section_opener`,
 * `test_dashboard_spend_join`, `test_model_deny_plan_derive`), and each of those carries
 * negatives for the retired wordings. **This gate exists because those negatives cannot
 * defend a claim that lives in a COMMENT**, for a reason this repo has already paid for
 * twice: they assert over `codeOnly()`, which strips block comments, so a negative there
 * can never fail for a docblock; and the raw-source form is permanently RED, because a
 * good correction QUOTES the wording it supersedes. Two of the 2026-11-12 sites were
 * exactly that — a comment asserting a claim was "still exactly true" while a `title=`
 * rendered it and a test REQUIRED the string.
 *
 * So: rendered claims are pinned by negatives over `codeOnly`, and comment-borne claims
 * are pinned HERE, by ORDER. The two halves are complementary and neither is sufficient.
 *
 * ── THE PROPERTY ──────────────────────────────────────────────────────────────────────
 * For every file under `components/govern/`, every occurrence of a superseded wording must
 * be preceded, in that same file, by a supersession marker. A file may say "built but
 * refusing" as much as it likes in the paragraph explaining that it was wrong; it may not
 * say it cold.
 *
 * ── THE POPULATION IS DERIVED, NOT LISTED ─────────────────────────────────────────────
 * A filesystem walk of `components/govern/`, not a hand-kept array. The repo's standing
 * rule (29 unsafe lists found in one audit) is that a list maintained beside the thing it
 * measures gets summed over itself: deleting an entry passes. A new file that acquires one
 * of these wordings is caught here without anyone remembering to enrol it.
 *
 * ── AND THE GATE CARRIES A SELF-TEST, BECAUSE ITS HONEST STATE IS "NOTHING TO FIND" ───
 * Once the sweep is complete this gate passes because no uncorrected stale wording exists
 * — which is indistinguishable, from the outside, from passing because the checker is
 * broken. That is precisely the hole CLAUDE.md records for the jargon scan, where removing
 * the scanned prop left the test green because the offender had been reworded: a pattern
 * that matches nothing is free to delete. `unsupersededClaims` is therefore a pure
 * function graded directly against synthetic inputs, in both directions, so the checker is
 * proven independently of whatever the tree currently contains.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';

import { describe, expect, it } from 'vitest';

const GOVERN = resolve(__dirname, '..', 'components', 'govern');

/**
 * Wordings this module has used and outgrown. Each was TRUE when written and is false now.
 *
 * Kept as plain lowercase substrings rather than regexes so the list is readable and so a
 * reader can grep for an entry directly. Matched case-insensitively.
 */
const SUPERSEDED_WORDINGS = [
  'built but refusing',
  'is refusing to attach',
  'nothing is blocked today',
  'no mechanism behind it at all',
  'absence of a control',
  'has never happened',
  'never exercised end to end',
] as const;

/*
 * ONE ENTRY WAS REMOVED ON FIRST RUN, and the reason is a rule about gate design rather
 * than a concession. `'the control does not exist'` was in this list and produced a FALSE
 * POSITIVE immediately: `modelLoopDerive.ts` documents the `'broken'` member of
 * `StageHealth` as "The control does not exist. A measured absence, and a finding." That is
 * a correct, generic definition of a health state that any stage can be in — not a claim
 * about `enforce` at all.
 *
 * It is removed rather than exempted because **a gate that cries wolf gets defused.** The
 * pressure a false positive creates is to delete the gate or to blank the entry, and this
 * repo has 29 recorded instances of exactly that kind of silent narrowing. A wording broad
 * enough to match legitimate prose costs more than the coverage it adds.
 *
 * The real stale sentence that entry was aimed at is still caught: it read "`enforce` has
 * no mechanism to count. 'The control does not exist' is an ANSWER", and
 * `'no mechanism behind it at all'` plus `'absence of a control'` cover that site.
 */

/**
 * What counts as a correction. Deliberately broad on FORM and strict on ORDER: the point is
 * not to police how an author words a supersession, only that one is present and comes
 * first. `until <date>` is included because that is the natural phrasing for an inline
 * note ("X until 2026-11-12"), and it reads before the quote it introduces.
 */
const MARKER = /SUPERSEDED|CORRECTED\s+20\d\d-\d\d-\d\d|AMENDED\s+20\d\d-\d\d-\d\d|until\s+20\d\d-\d\d-\d\d|RE-POINTED\s+20\d\d-\d\d-\d\d/i;

type Offence = { wording: string; at: number; markerAt: number };

/**
 * HOW CLOSE THE MARKER MUST BE, and why this is not file-level.
 *
 * The first version of this gate asked only "does a marker appear earlier in the file?".
 * **I found the hole by trying to mutate it, which is the entire reason that rule exists.**
 * Every file corrected on 2026-11-12 carries a marker in its header, so under a file-level
 * rule a brand-new uncorrected claim appended to the BOTTOM of any of those files would
 * have passed — the gate would have been strictly weaker on exactly the files most likely
 * to acquire the next stale sentence.
 *
 * A proximity window approximates "in the same correction block" without needing to parse
 * comment structure. 1,500 characters is roughly one long docblock here; the real
 * corrections in this module sit 60-400 characters from their marker, so the window has
 * ample margin without being wide enough for an unrelated header to defend a claim
 * hundreds of lines below it.
 */
const MARKER_WINDOW = 1500;

/**
 * Every superseded wording in `src` that is NOT preceded by a NEARBY supersession marker.
 *
 * Pure, exported to the tests below, and graded against synthetic strings — so this
 * function's correctness does not depend on the current contents of the repo.
 *
 * Reports EVERY occurrence of every wording, not the first of each: a file half-corrected
 * is the realistic failure, and `indexOf` alone would stop at an occurrence that happened
 * to be defended while a later bare one survived.
 */
export function unsupersededClaims(src: string): Offence[] {
  const hay = src.toLowerCase();
  const markers: number[] = [];
  for (const m of src.matchAll(new RegExp(MARKER.source, 'gi'))) {
    if (m.index !== undefined) markers.push(m.index);
  }
  const out: Offence[] = [];
  for (const wording of SUPERSEDED_WORDINGS) {
    let at = hay.indexOf(wording);
    while (at !== -1) {
      // Defended only by a marker that is EARLIER and WITHIN the window.
      const near = markers.filter((m) => m <= at && at - m <= MARKER_WINDOW);
      if (near.length === 0) {
        const earlier = markers.filter((m) => m <= at);
        out.push({ wording, at, markerAt: earlier.length ? earlier[earlier.length - 1] : -1 });
      }
      at = hay.indexOf(wording, at + 1);
    }
  }
  return out;
}

/** Every `.ts`/`.tsx` file under `components/govern/`, walked from disk. */
function governFiles(dir: string = GOVERN, acc: string[] = []): string[] {
  // `withFileTypes` instead of a `statSync` per entry: one syscall for the whole
  // directory rather than one per file. Same population, measurably cheaper.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) governFiles(full, acc);
    else if (/\.tsx?$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

describe('a superseded Enforce claim cannot reappear without its correction', () => {
  // ── THE SELF-TEST COMES FIRST, because everything below is vacuous without it ───────
  describe('the checker itself is proven, independently of the tree', () => {
    it('flags a stale wording with no correction anywhere', () => {
      const offences = unsupersededClaims('the control is built but refusing, so nothing.');
      expect(offences).toHaveLength(1);
      expect(offences[0].wording).toBe('built but refusing');
      expect(offences[0].markerAt).toBe(-1);
    });

    it('flags a stale wording whose correction comes AFTER it — the ordering is the point', () => {
      // This is the case a plain `not.toContain` cannot express and a plain `toContain`
      // cannot either. Both halves are present; only the sequence is wrong.
      //
      // THIS CASE IS NOT HYPOTHETICAL: it is the defect this gate found in TWO of its
      // author's own corrections on first run. Writing `said "<stale>" until 2026-11-12`
      // reads naturally and puts the marker AFTER the quote it is meant to defend. The
      // convention this enforces is marker-first.
      const src = 'the control is built but refusing. CORRECTED 2026-11-12: it is not.';
      const offences = unsupersededClaims(src);
      expect(offences).toHaveLength(1);
      // `markerAt` reports the nearest marker AT OR BEFORE the hit, so a marker that only
      // appears later is correctly reported as "none before this" (-1) rather than as a
      // distant one. Asserting -1 is what distinguishes this from the out-of-range case
      // below, where a real earlier marker exists but is too far away.
      expect(offences[0].markerAt).toBe(-1);
      // And the marker really is present in the text — the file is not simply uncorrected.
      expect(src).toMatch(/CORRECTED 2026-11-12/);
    });

    it('accepts a stale wording quoted INSIDE a correction', () => {
      const src = 'CORRECTED 2026-11-12. This said "built but refusing", which is false.';
      expect(unsupersededClaims(src)).toEqual([]);
    });

    it('accepts text that makes no such claim', () => {
      expect(unsupersededClaims('the control is built and proven.')).toEqual([]);
    });

    it('reports EVERY stale wording in a file, not just the first', () => {
      // A file corrected halfway is the realistic failure, so one offence must not mask
      // another: the 2026-11-12 sweep found two stale claims in a single file.
      const offences = unsupersededClaims('built but refusing and no mechanism behind it at all');
      expect(offences.map((o) => o.wording).sort()).toEqual([
        'built but refusing',
        'no mechanism behind it at all',
      ]);
    });

    it('matches case-insensitively, so SHOUTED prose is not a loophole', () => {
      expect(unsupersededClaims('IT HAS NEVER HAPPENED')).toHaveLength(1);
    });

    it('a marker far ABOVE does not defend a claim added further down', () => {
      // THE HOLE IN THIS GATE'S FIRST VERSION, pinned so it cannot come back. Every file
      // corrected on 2026-11-12 has a marker in its header, so a file-level rule would
      // have let a fresh uncorrected claim appended to the bottom pass — weakest exactly
      // where the next stale sentence is most likely to land.
      const src = `SUPERSEDED 2026-11-12. ${'x'.repeat(MARKER_WINDOW + 50)} built but refusing`;
      const offences = unsupersededClaims(src);
      expect(offences).toHaveLength(1);
      // The marker EXISTS and is earlier — it is simply too far away to be about this
      // occurrence. Asserting that distinguishes "no marker" from "marker out of range".
      expect(offences[0].markerAt).toBeGreaterThanOrEqual(0);
      expect(offences[0].at - offences[0].markerAt).toBeGreaterThan(MARKER_WINDOW);
    });

    it('a SECOND bare occurrence is caught even when the first is defended', () => {
      // `indexOf` alone stops at the first hit. A half-corrected file is the realistic
      // failure mode and was literally one of the 2026-11-12 sites.
      const src = `CORRECTED 2026-11-12: it said "built but refusing".`
        + `${'y'.repeat(MARKER_WINDOW + 50)} the control is built but refusing.`;
      expect(unsupersededClaims(src)).toHaveLength(1);
    });
  });

  // ── THE LIST ITSELF IS PINNED, so shrinking it shows up in a diff ──────────────────
  it('the superseded-wording list is non-empty and its exact membership is pinned', () => {
    // A CARDINALITY PIN, which is the only device available when no independent population
    // can exist: nothing in the repo can derive "sentences this module used to believe".
    // So the length and the membership are asserted outright — deleting an entry to make a
    // red gate green becomes a visible, reviewable diff rather than a silent narrowing.
    expect(SUPERSEDED_WORDINGS).toHaveLength(7);
    expect([...SUPERSEDED_WORDINGS]).toEqual([
      'built but refusing',
      'is refusing to attach',
      'nothing is blocked today',
      'no mechanism behind it at all',
      'absence of a control',
      'has never happened',
      'never exercised end to end',
    ]);
    for (const w of SUPERSEDED_WORDINGS) {
      // Guards against an entry being blanked to defuse it: '' would match every file at
      // index 0 and be "defended" by any marker, silently removing the check.
      expect(w.length, w).toBeGreaterThan(8);
    }
  });

  // ── THE POPULATION IS DERIVED FROM DISK ────────────────────────────────────────────
  it('walks the real govern tree, and finds a substantial population', () => {
    const files = governFiles();
    // A floor, not an exact count: this tree legitimately grows. The floor's job is to
    // fail if the walk breaks and silently returns almost nothing, which is how a
    // directory-list typo once dropped a whole surface in this repo.
    expect(files.length).toBeGreaterThan(200);
    expect(files.every((f) => /\.tsx?$/.test(f))).toBe(true);
  });

  it('no file under components/govern carries an uncorrected superseded claim', () => {
    // This walks every file under `components/govern` and reads it -- seconds of real
    // work. It crossed vitest's 5000ms default under full-suite contention while passing
    // in isolation. Fixed GLOBALLY in `vitest.config.ts` (`testTimeout: 30_000`) rather
    // than per-test: eight distinct tests across six files tripped over four runs and the
    // set differed every time, so a per-test override only records which one lost the
    // race that day. See that config for why a timeout is NO INFORMATION, not a red.
    const failures: string[] = [];
    for (const file of governFiles()) {
      const offences = unsupersededClaims(readFileSync(file, 'utf8'));
      for (const o of offences) {
        failures.push(`${file.slice(GOVERN.length + 1)}: "${o.wording}" at ${o.at} with no supersession marker before it`);
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });
});

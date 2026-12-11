/**
 * Every Govern landing card renders a hero illustration.
 *
 * THE DEFECT THIS GATES. `GovItem.illustration` is OPTIONAL, and `GovCard` selects art
 * through a chain of strict-equality branches. A card added without an `illustration`
 * matched no branch and rendered an EMPTY hero — and that is not a neutral failure:
 *
 *   - the hero band carries no background of its own, so it painted as the card's
 *     `bg-white/90` — a blank white strip where 22 other cards showed colour; and
 *   - the icon badge inside it is styled for a saturated gradient (`bg-white/25`,
 *     `text-white`), so on the white band the icon went white-on-white and vanished.
 *
 * Two of 24 cards shipped that way — `ai-ops` and `euc` — i.e. a blank strip with a ghost
 * square. `euc` was the worse of the two: `CitizenDevArt`, 43 lines of bespoke SVG written
 * for that exact card, existed and had a live branch, and no card ever set it.
 *
 * WHY NOTHING ELSE CATCHES IT, which is why this file exists rather than a type:
 *   - `tsc` cannot. The field is optional, so omitting it is legal; and every union member
 *     DOES have a branch, so there is no exhaustiveness hole to flag either.
 *   - ESLint cannot flag the unused art: `CitizenDevArt` IS referenced, just behind a
 *     condition no card satisfied. Reachable code behind an unsatisfiable guard.
 *
 * WHY THE ASSERTIONS ARE SHAPED THIS WAY. A substring gate here is worse than none: on the
 * broken tree `expect(src).toContain("'citizen-dev'")` PASSED, satisfied by the dead union
 * member and the dead branch. So this parses the `GOV_ITEMS` entries and the branch chain
 * separately and joins them, over COMMENT-STRIPPED source — the file's comments name both
 * `'ai-ops'` and `'citizen-dev'` while explaining this very fix, which would satisfy a naive
 * positive match. Mutation-proven; see MUTATION notes per test.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { codeOnly } from './sourceText';

const SRC = codeOnly(
  readFileSync(resolve(__dirname, '../components/GovernLanding.tsx'), 'utf8'),
);

/** Start offset of every card's `id:` line inside GOV_ITEMS. */
function cardSpans(): { id: string; body: string }[] {
  const ids = [...SRC.matchAll(/^ {4}id: '([^']+)',/gm)];
  return ids.map((m, i) => ({
    id: m[1],
    body: SRC.slice(m.index!, i + 1 < ids.length ? ids[i + 1].index! : SRC.length),
  }));
}

/** Illustration values that `GovCard` actually has a branch for. */
function branchedIllustrations(): Set<string> {
  return new Set(
    [...SRC.matchAll(/item\.illustration === '([^']+)'/g)].map((m) => m[1]),
  );
}

describe('Govern landing cards', () => {
  it('parses a plausible number of cards, so the gate cannot pass vacuously', () => {
    // THE ANTI-VACUITY FLOOR. Every assertion below iterates the parsed cards, so a regex
    // that silently matched nothing would make all of them pass over an empty list. This is
    // the one unconditional claim in the file.
    // MUTATION: breaking the `id:` regex (e.g. 6-space indent) -> RED here.
    const cards = cardSpans();
    expect(cards.length).toBeGreaterThanOrEqual(20);
    expect(new Set(cards.map((c) => c.id)).size).toBe(cards.length);
  });

  it('every card declares an illustration', () => {
    // MUTATION: deleting `illustration: 'ai-ops',` from the ai-ops card -> RED, naming it.
    const missing = cardSpans()
      .filter((c) => !/^ {4}illustration: '[^']+',/m.test(c.body))
      .map((c) => c.id);
    expect(missing).toEqual([]);
  });

  it("every card's illustration has a matching branch in GovCard", () => {
    // The half a "does the key exist" check misses. A card could name an illustration that
    // no branch renders — a typo, or a value added to the union and never wired — and the
    // hero would be blank for exactly the same reason, with the field present.
    // MUTATION: changing the ai-ops card to `illustration: 'ai-opz'` -> RED here while the
    // previous test stays GREEN, which is what makes these two tests non-redundant.
    const branched = branchedIllustrations();
    const unrendered = cardSpans()
      .map((c) => ({ id: c.id, ill: c.body.match(/^ {4}illustration: '([^']+)',/m)?.[1] }))
      .filter((c) => c.ill && !branched.has(c.ill));
    expect(unrendered).toEqual([]);
  });

  it('GovCard keeps a fallback, so a future card without an illustration is not a white hole', () => {
    // The structural floor. The two tests above fail LOUDLY in CI for a card added without
    // an illustration, but this repo has no CI — so the runtime behaviour has to be safe on
    // its own. Asserted on comment-stripped source precisely because the comment above the
    // fallback describes it in prose that would satisfy a naive match.
    // MUTATION: deleting the `{!item.illustration && (...)}` block -> RED.
    expect(SRC).toMatch(/\{!item\.illustration && \(/);
    expect(SRC).toMatch(/bg-gradient-to-br \$\{item\.iconBg\}/);
  });

  it('no Art component is dead: every branched illustration is claimed by some card', () => {
    // The reverse direction, and the one that would have caught `euc` by itself.
    // `CitizenDevArt` had a union member and a live branch and no card — 43 lines of art
    // drawn for a card that rendered blank. An unclaimed branch is either a card waiting to
    // be wired or art that should be deleted; both deserve a failing test rather than
    // silence.
    // MUTATION: removing `illustration: 'citizen-dev'` from the euc card -> RED here AND in
    // the "every card declares" test, which is the correct double signal.
    const claimed = new Set(
      cardSpans()
        .map((c) => c.body.match(/^ {4}illustration: '([^']+)',/m)?.[1])
        .filter(Boolean) as string[],
    );
    const orphaned = [...branchedIllustrations()].filter((i) => !claimed.has(i));
    expect(orphaned).toEqual([]);
  });

  it('uses no emoji as card art, per the repo UI rule', () => {
    // Heroicons via the platform Icon component, never emojis. Checked over the card
    // literals only, not the whole file, so prose in a comment cannot fail it — and the
    // comment-stripped source means it could not anyway.
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const offenders = cardSpans().filter((c) => emoji.test(c.body)).map((c) => c.id);
    expect(offenders).toEqual([]);
  });
});

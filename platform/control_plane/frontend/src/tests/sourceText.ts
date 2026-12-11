/**
 * Strip comments before asserting on source text. Not collected as a test — the vitest
 * include pattern is `src/**\/*.test.ts`.
 *
 * WHY THIS EXISTS, MEASURED RATHER THAN ANTICIPATED
 * ------------------------------------------------
 * A source gate that reads raw text cannot tell code from a comment ABOUT that code, and
 * that cuts both ways:
 *
 *   FALSE FAILURE on a negative assertion. `expect(src).not.toContain('live={false}')` is a
 *   real rule — a `LiveDataBadge` with `live={false}` degrades to a "Demo data for
 *   illustration" pill, which lies on a surface whose data is absent rather than seeded.
 *   But the panel's own docblock EXPLAINS that rule, and explaining it requires writing the
 *   string. Four of this suite's gates failed on exactly this when first written: the
 *   component comments quoted `const [, setAlertsData]`, `<LiveDataBadge />` and
 *   `live={false}` while describing the defects they had just fixed. Deleting the
 *   explanations to satisfy a parser is the wrong trade — the explanation is the more
 *   valuable artefact.
 *
 *   FALSE PASS on a positive assertion. `expect(src).toContain('not an all-clear')` would
 *   be satisfied by a comment saying "we should render 'not an all-clear' here". A gate
 *   that a TODO can satisfy is not a gate.
 *
 * So both directions use the stripped text, and the stripper is tested in
 * `test_measured_counts_reach_the_surface.test.ts` so it cannot silently start returning
 * everything (which would restore both bugs) or nothing (which would make every negative
 * assertion pass vacuously).
 *
 * The existing hub ratchet (`test_ops_live_badges_are_wired.test.ts`) deliberately does NOT
 * use this and keeps a documented ceiling of 1 for a doc-comment match instead. That choice
 * is left alone: changing how a gate that currently works parses its input is a change to
 * the gate, and its ceiling is disclosed. This helper is for the gates added alongside it.
 */

/**
 * `source` with block comments and whole-line `//` comments removed.
 *
 * Deliberately conservative about `//`: only a comment occupying its own line is stripped,
 * because a trailing `//` cannot be told from the one inside `'https://...'` without
 * lexing string literals, and over-stripping would silently delete real code from the text
 * a gate then asserts on. A trailing comment therefore survives — a disclosed, narrow miss
 * rather than a parser that is wrong in an invisible way.
 *
 * Block comments are replaced with a single newline rather than deleted outright, so line
 * structure is roughly preserved and two tokens either side of a stripped docblock cannot
 * be joined into a third that neither file contains.
 */
export function codeOnly(source: string): string {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, '\n');
  return withoutBlocks
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
}

/**
 * The raw text of every `<Component` opening tag in `source`, brace-depth aware.
 *
 * Not a regex over `<Component[^>]*>`: a JSX attribute value can contain `>`
 * (`source={n > 0 ? 'a' : 'b'}`), template literals and nested JSX, so a greedy character
 * class would truncate the tag and miss an attribute that is really there — a FALSE
 * FAILURE, which is how a gate ends up deleted. This walks the tag tracking brace depth so
 * it ends at the real close, and it is the same approach `liveDataBadgeTags` takes in the
 * hub ratchet.
 *
 * Guards against a longer identifier, so `<LiveDataBadge` does not match
 * `<LiveDataBadgeRow`.
 */
export function openingTags(source: string, component: string): string[] {
  const tags: string[] = [];
  const needle = `<${component}`;
  let from = 0;
  for (;;) {
    const start = source.indexOf(needle, from);
    if (start === -1) break;
    const after = source[start + needle.length];
    if (after !== undefined && /[A-Za-z0-9_]/.test(after)) {
      from = start + needle.length;
      continue;
    }
    let depth = 0;
    let i = start + needle.length;
    for (; i < source.length; i += 1) {
      const ch = source[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      else if (ch === '>' && depth === 0) break;
    }
    tags.push(source.slice(start, i + 1));
    from = i + 1;
  }
  return tags;
}

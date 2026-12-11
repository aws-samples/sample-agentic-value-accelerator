/**
 * `?record=<use_case_id>` MUST PRESELECT THE ROW, AND MUST NEVER ACT ON IT.
 *
 * WHY THIS EXISTS. The parameter was accepted and the value discarded. `UseCasesHub.tsx:22`
 * branches on `params.has('record')` to select the Prioritize tab and nothing read the value,
 * so a deep link carrying a use-case id landed on the right tab with no row selected and the
 * user had to find it by hand.
 *
 * IT IS NOT A DEAD PARAMETER, which is what makes it worth a gate rather than a deletion.
 * `transformation_value_model/EntityDetail.tsx` navigates to
 * `/use-cases?record=${created.use_case_id}` IMMEDIATELY AFTER creating a use case from a
 * catalog entity - the exact moment a user expects to land on the thing they just made.
 *
 * AND THE EXISTING CENSUS CANNOT CATCH THIS, which is the reason for a second gate rather than
 * a wider one. `test_deep_links_resolve.test.ts` asks "does the destination READ this param",
 * and accepts `.has(` as a read - correctly, because a presence test is a legitimate way to
 * consume a param, and that acceptance fixed a real false positive of its own. So the census
 * was GREEN while the link was half-broken: the tab resolved, the identity did not. Both
 * statements are true, and they answer different questions. This file asks the narrower one:
 * is the VALUE used to select a row.
 *
 * Source-scanning, with the limit stated: this cannot prove the drawer opens on the right
 * record at runtime, only that the id is resolved against the loaded population, that the
 * effect cannot loop, and that nothing on this path writes. It is a FLOOR.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const P = (...parts: string[]) => join(process.cwd(), 'src', ...parts);

const PRIORITIZATION = readFileSync(P('components', 'Prioritization.tsx'), 'utf8');
const HUB = readFileSync(P('components', 'UseCasesHub.tsx'), 'utf8');
const ENTITY_DETAIL = readFileSync(
  P('components', 'transformation_value_model', 'EntityDetail.tsx'), 'utf8',
);

/** Comments stripped, so no assertion is satisfied by the prose describing the code. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const code = codeOnly(PRIORITIZATION);
const hubCode = codeOnly(HUB);
const entityCode = codeOnly(ENTITY_DETAIL);

describe('the emitter and the destination agree the param exists', () => {
  it('something still navigates with ?record=, so this is not a dead parameter', () => {
    // THE INDEPENDENT POPULATION. If this emitter is ever removed, the gate below stops
    // defending anything and should be deleted rather than left to pass vacuously - so the
    // caller is asserted rather than assumed.
    expect(
      entityCode,
      'nothing navigates to /use-cases?record= any more, so the resolution this file gates ' +
        'may be dead code - re-check before keeping it',
    ).toMatch(/\/use-cases\?record=\$\{/);
  });

  it('the hub still routes a ?record= link to the Prioritize tab', () => {
    // Half of the original behaviour, and the half that already worked. Pinned because
    // Prioritization resolving the id is useless if the hub stops showing that tab.
    expect(hubCode).toMatch(/params\.has\(\s*['"]record['"]\s*\)/);
    expect(hubCode).toMatch(/'prioritize'/);
  });
});

describe('the value is consumed, not just its presence', () => {
  it('Prioritization reads the record VALUE with .get(', () => {
    // `.has(` is what the hub does and it is not enough here: a presence test cannot name a
    // row. This is the assertion the broader deep-link census deliberately does not make.
    expect(
      code,
      'Prioritization does not read the record value, so the deep link selects a tab and ' +
        'drops the identity - the defect this gate exists for',
    ).toMatch(/params\.get\(\s*['"]record['"]\s*\)/);
  });

  it('and resolves it against the LOADED rows by use_case_id', () => {
    // Not a blind open: the id is matched against the population actually fetched, which is
    // what makes "not found" a true statement rather than a guess.
    expect(code).toMatch(/items\.find\(\s*\w+\s*=>\s*\w+\.use_case_id\s*===/);
  });

  it('an unresolved id renders a notice rather than failing silently', () => {
    // A stale link landing on an unfiltered table reads as "the link worked and the record is
    // one of these rows", with no way to tell which. Worse than an error.
    expect(code).toMatch(/recordNotFound/);
    expect(
      code,
      'the unresolved-record branch sets no state, so a stale link is indistinguishable from ' +
        'a working one',
    ).toMatch(/setRecordNotFound\(\s*requestedRecord\s*\)/);
  });
});

describe('the effect cannot loop, and the param cannot resurrect', () => {
  it('honouring an id is ONE-SHOT, guarded by a ref rather than by state', () => {
    /*
     * THE TRAP THIS DEFENDS. `handleSubmit` calls `refresh()`, which replaces `items`. With
     * `items` in the dependency array and no guard, saving reopens the drawer on the row just
     * saved, and closing it reopens it again - the user cannot leave the drawer.
     *
     * A REF AND NOT STATE, deliberately: setting state inside the effect that depends on it
     * is its own re-render loop, and the guard must be read-before-write within one pass.
     */
    expect(code).toMatch(/useRef/);
    expect(code).toMatch(/honouredRecord/);
    expect(
      code,
      'the one-shot guard is not checked before opening, so the drawer reopens on every ' +
        'items change - including the refresh that follows a save',
    ).toMatch(/honouredRecord\.current\s*===\s*requestedRecord/);
    // And the guard must be SET, or checking it is free.
    expect(code).toMatch(/honouredRecord\.current\s*=\s*requestedRecord/);
  });

  it('the param is deleted when the drawer closes', () => {
    expect(code).toMatch(/clearRecordParam/);
    expect(code).toMatch(/next\.delete\(\s*['"]record['"]\s*\)/);
  });

  it('and clearing it keeps the user on the Prioritize tab', () => {
    // THE HUB DERIVES THE TAB FROM `record` OR `tab`. Deleting `record` without setting
    // `tab` sends the user back to the catalog - the view silently changes under them as a
    // side effect of closing a drawer.
    expect(
      code,
      'clearRecordParam deletes record without ensuring tab=prioritize, so closing the ' +
        'drawer bounces the user to the Reference Catalog',
    ).toMatch(/set\(\s*['"]tab['"]\s*,\s*['"]prioritize['"]\s*\)/);
  });
});

describe('a URL may PRESELECT, a URL may never ACT', () => {
  it('the record path opens the editor and writes nothing', () => {
    /*
     * The doctrine is already stated in `govern/ActOnAgentLink.tsx` and
     * `govern/agentDeepLinkResolve.ts`; this reuses it rather than restating it as new.
     *
     * ASSERTED ON THE EFFECT BODY, not the file: `handleSubmit` legitimately calls
     * `useCaseStore.update`, and a file-wide negative about writes would be red for the
     * component doing its job. The narrow claim is that ARRIVING via a URL writes nothing.
     */
    /*
     * ANCHORED ON THE EFFECT'S OWN FIRST STATEMENT, AND THE FIRST VERSION WAS NOT. It opened
     * with a generic `useEffect\(\(\)\s*=>\s*\{` and lazily ran to the first `requestedRecord`
     * - which starts the match at the EARLIER `useEffect(() => { refresh(); }, [])` and
     * swallows 845 characters including the `const handleEdit = ...` DEFINITION. So
     * `toContain('handleEdit')` was satisfied by the definition and a mutation deleting the
     * CALL survived. Measured by printing the captured region, not reasoned about.
     *
     * The negatives below were scoped by luck for the same reason: they passed at baseline
     * only because `handleSubmit` (which legitimately calls `useCaseStore.update`) happens to
     * be declared BELOW this effect. Had it been declared above, the no-write assertions
     * would have been red from the start - a gate that is correct by accident of ordering.
     */
    const effect = code.match(
      /useEffect\(\(\)\s*=>\s*\{\s*if \(!requestedRecord[\s\S]*?\},\s*\[[^\]]*\]\s*\)/,
    );
    if (!effect) {
      throw new Error(
        'could not locate the ?record= effect by its own first statement - it was rewritten, ' +
          'so this gate is no longer checking that arriving via a URL performs no write',
      );
    }
    // The region must be the effect and nothing above it.
    expect(
      effect[0],
      'the captured region reaches back past this effect, so every assertion below is ' +
        'scoped to a superset and can be satisfied by unrelated code',
    ).not.toContain('const handleEdit');
    for (const write of ['useCaseStore.update', 'useCaseStore.create', 'handleSubmit', 'delete']) {
      expect(
        effect[0],
        `the ?record= effect calls ${write}, so a URL performs a write`,
      ).not.toContain(write);
    }
    // It must still do the preselection, or the negatives above are satisfied by an empty
    // body. Asserted as the CALL, not the bare symbol - the symbol alone is what survived.
    expect(
      effect[0],
      'the ?record= effect no longer opens the matched record, so the link resolves the id ' +
        'and does nothing with it',
    ).toMatch(/handleEdit\(\s*match\s*\)/);
  });
});

/**
 * PLAN'S USE-CASE TABLE MUST SAY WHERE GOVERNANCE HAS TAKEN A USE CASE, AND WHETHER A
 * BUSINESS CASE IS ATTACHED - WITH A FAILED READ RENDERED AS A THIRD STATE.
 *
 * WHY THIS EXISTS. `components/Prioritization.tsx` had ZERO references to the governed
 * lifecycle stage and zero to a business case. Its columns were Rank, Use Case, AI Type,
 * Status, Composite, Risk, Readiness, Verdict, Actions - and `Status` is Plan's OWN
 * six-value field (Concept / Active / Pilot / Production / Paused / Archived), not the
 * governed stage. So the one screen where a use case is created, scored and ranked could not
 * identify it through its lifecycle, and nothing said whether the justification REQ-05 asks
 * for exists. `GET /prioritization/lifecycle-join` answers both and this file gates the
 * rendering of that answer.
 *
 * THE THREE THINGS IT DEFENDS, each of which has already shipped broken somewhere in this
 * repo:
 *
 *   1. A FAILED READ IS NOT AN ABSENCE. `not-registered` ("the lifecycle store answered and
 *      holds no record") and `unreadable` ("the store could not be read") both arrive with
 *      `governed_stage: null`. Drawing the second as the first manufactures a governance
 *      finding out of a DynamoDB error. Same for `business_case`.
 *   2. `Status` AND THE GOVERNED STAGE ARE TWO AXES. They legitimately disagree - an owner
 *      may call a use case Production that was never registered in governance - so neither
 *      column replaces the other, and the disagreement is explained where a reader sees it.
 *   3. ALL SIX REQ-05 VERDICTS ARE HANDLED, and `missing-past-gate` is the strongest of the
 *      six because it is the only one that is a control FINDING rather than a status.
 *
 * SOURCE-SCANNING, WITH THE LIMIT STATED. This cannot prove a browser paints the chips; it
 * proves the states exist in the source, that the failed-read arm is reached before any row
 * field is touched, and that the two axes are not conflated. It is a FLOOR. Where a thing
 * must appear more than once, the matches are COUNTED, and every string assertion is scoped
 * to the function or the `<thead>` it belongs to - this repo has repeatedly shipped
 * assertions satisfied by a different occurrence of the same string.
 *
 * THE POPULATION OF VERDICTS IS THE BACKEND'S OWN ENUMS, read out of
 * `models/use_case_lifecycle_join.py`. A hand-typed list here would let a seventh verdict
 * ship unrendered while this file stayed green.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = join(process.cwd(), 'src');
const PRIORITIZATION_PATH = join(SRC, 'components', 'Prioritization.tsx');
const CLIENT_PATH = join(SRC, 'api', 'client.ts');
const JOIN_MODEL_PATH = join(
  SRC, '..', '..', 'backend', 'src', 'models', 'use_case_lifecycle_join.py',
);

/** Comments stripped, so no assertion is satisfied by the prose describing the code. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const PRIORITIZATION = codeOnly(readFileSync(PRIORITIZATION_PATH, 'utf8'));
const CLIENT = codeOnly(readFileSync(CLIENT_PATH, 'utf8'));
const JOIN_MODEL = readFileSync(JOIN_MODEL_PATH, 'utf8');

/** A top-level function's body, so a string cannot be satisfied by a sibling's identical line. */
function fnBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, `signature not found, so this gate would prove nothing: ${signature}`)
    .toBeGreaterThan(-1);
  const end = src.indexOf('\n}\n', start);
  expect(end, `could not find the end of ${signature}`).toBeGreaterThan(start);
  return src.slice(start, end);
}

/** A region between two anchors, both of which must exist. */
function between(src: string, from: string, to: string): string {
  const start = src.indexOf(from);
  expect(start, `anchor not found: ${from}`).toBeGreaterThan(-1);
  const end = src.indexOf(to, start + from.length);
  expect(end, `closing anchor not found: ${to}`).toBeGreaterThan(start);
  return src.slice(start, end);
}

/** Values of a python `str, Enum`, bounded by the next top-level `class`/`def`. */
function pyEnumValues(src: string, cls: string): string[] {
  const start = src.indexOf(`class ${cls}(str, Enum):`);
  expect(start, `${cls} is not in the backend model any more`).toBeGreaterThan(-1);
  const rest = src.slice(start);
  const next = rest.slice(1).search(/\n(?:class|def) /);
  const body = next === -1 ? rest : rest.slice(0, next + 1);
  const values = [...body.matchAll(/^ {4}[A-Z_0-9]+ = "([a-z-]+)"$/gm)].map((m) => m[1]);
  expect(values.length, `no members parsed out of ${cls} - the EXTRACTION moved, not the contract`)
    .toBeGreaterThan(1);
  return values;
}

/** Members of a TS string-literal union. Run on `codeOnly` - a trailing `//` comment
 *  containing a `;` truncates this extraction, which has already cost this repo a red. */
function tsUnion(src: string, name: string): string[] {
  const start = src.indexOf(`export type ${name} =`);
  expect(start, `${name} is not declared in client.ts`).toBeGreaterThan(-1);
  const semi = src.indexOf(';', start);
  expect(semi, `${name} has no terminating semicolon`).toBeGreaterThan(start);
  const members = [...src.slice(start, semi).matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
  expect(members.length, `no members parsed out of ${name} - check the extraction first`)
    .toBeGreaterThan(1);
  return members;
}

const THEAD = between(PRIORITIZATION, '<thead', '</thead>');
const STAGE_CELL = fnBody(PRIORITIZATION, 'function GovernedStageCell(');
const BC_CELL = fnBody(PRIORITIZATION, 'function BusinessCaseCell(');
const JOIN_CELL_FOR = fnBody(PRIORITIZATION, 'function joinCellFor(');
const REFRESH = between(PRIORITIZATION, 'const refresh = async () => {', '\n  };');
const META = between(PRIORITIZATION, 'const REQUIREMENT_META', '\n};');
const READ_SUMMARY = fnBody(PRIORITIZATION, 'function JoinReadSummary(');

describe('the endpoint is wired and the rendered vocabulary is the SERVER\'S', () => {
  it('prioritizationApi exposes the join at its real path, once', () => {
    const api = between(CLIENT, 'export const prioritizationApi = {', '\n};');
    expect(api).toContain('lifecycleJoin:');
    expect(api).toContain('"/api/v1/prioritization/lifecycle-join"');
    // Exactly one call site in the client: a second would be a second definition of the
    // same read, free to drift.
    expect(CLIENT.match(/\/api\/v1\/prioritization\/lifecycle-join/g)).toHaveLength(1);
  });

  it('the list endpoint is still there, because the join is ADDITIVE', () => {
    // If `list` were replaced by the join, Plan's table would go blank whenever a Govern
    // store was unreadable - the exact failure this whole design refuses.
    const api = between(CLIENT, 'export const prioritizationApi = {', '\n};');
    expect(api).toContain('"/api/v1/prioritization"');
  });

  it('the three TS unions equal the backend enums, member for member', () => {
    const stageStates = pyEnumValues(JOIN_MODEL, 'StageState');
    const bcStates = pyEnumValues(JOIN_MODEL, 'BusinessCaseState');
    const requirements = pyEnumValues(JOIN_MODEL, 'BusinessCaseRequirement');

    // Cardinality pinned as well as membership: the six-valued verdict is the design, and a
    // frontend that silently handled five would collapse a state back into another.
    expect(stageStates.sort()).toEqual(['not-registered', 'registered', 'unreadable']);
    expect(bcStates.sort()).toEqual(['attached', 'not-attached', 'unreadable']);
    expect(requirements).toHaveLength(6);

    expect(tsUnion(CLIENT, 'UseCaseStageState').sort()).toEqual(stageStates.sort());
    expect(tsUnion(CLIENT, 'UseCaseBusinessCaseState').sort()).toEqual(bcStates.sort());
    expect(tsUnion(CLIENT, 'BusinessCaseRequirement').sort()).toEqual([...requirements].sort());
  });

  it('every backend verdict has a rendering, and the map is TOTAL over them', () => {
    const requirements = pyEnumValues(JOIN_MODEL, 'BusinessCaseRequirement');
    for (const value of requirements) {
      expect(META, `REQUIREMENT_META has no entry for '${value}', so that verdict renders nothing`)
        .toContain(`'${value}':`);
    }
    // And nothing extra: a key the server never sends is a branch nobody can reach.
    expect(META.match(/^ {2}'[a-z-]+':/gm)).toHaveLength(requirements.length);
  });
});

describe('a failed read renders as NOT READ - never as an absence, never as blank', () => {
  it('a failed join request becomes the not-read cell state', () => {
    expect(JOIN_CELL_FOR).toMatch(/state\.kind === 'failed'\) return \{ kind: 'not-read'/);
  });

  it('a join whose own plan read failed is not-read, not "no stage"', () => {
    // `plan.live === false` means the join published NO rows, so every row misses the map.
    // Reading that miss as "not registered" would report an outage as an ungoverned estate.
    const planArm = between(JOIN_CELL_FOR, '!state.response.plan.live', 'return {');
    expect(planArm.length).toBeGreaterThan(0);
    expect(JOIN_CELL_FOR.match(/kind: 'not-read'/g)!.length).toBeGreaterThanOrEqual(3);
  });

  it('the stage cell checks not-read BEFORE it touches any row field', () => {
    const guard = STAGE_CELL.indexOf("cell.kind === 'not-read'");
    const rowUse = STAGE_CELL.indexOf('cell.row');
    expect(guard).toBeGreaterThan(-1);
    expect(rowUse).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(rowUse);
    expect(STAGE_CELL).toContain('return <NotReadChip why={cell.why} />');
  });

  it('the business-case cell does the same', () => {
    const guard = BC_CELL.indexOf("cell.kind === 'not-read'");
    const rowUse = BC_CELL.indexOf('cell.row');
    expect(guard).toBeGreaterThan(-1);
    expect(rowUse).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(rowUse);
    expect(BC_CELL).toContain('return <NotReadChip why={cell.why} />');
  });

  it('not-registered and unreadable are DIFFERENT branches with different words', () => {
    // Both arrive as `governed_stage: null`; only `stage_state` tells them apart. This is the
    // single most load-bearing distinction on the response.
    expect(STAGE_CELL.match(/stage_state === 'unreadable'/g)).toHaveLength(1);
    expect(STAGE_CELL.match(/stage_state === 'not-registered'/g)).toHaveLength(1);

    const unreadableArm = between(
      STAGE_CELL, "stage_state === 'unreadable'", "stage_state === 'not-registered'",
    );
    expect(unreadableArm).toContain('NotReadChip');
    expect(
      unreadableArm,
      'an unreadable lifecycle store must NOT render as "not in governance" - that reports an '
        + 'outage as a governance finding',
    ).not.toContain('Not in governance');

    const notRegisteredArm = between(
      STAGE_CELL, "stage_state === 'not-registered'", 'row.governed_stage',
    );
    expect(notRegisteredArm).toContain('Not in governance');
    expect(
      notRegisteredArm,
      'a store that ANSWERED and holds no record is an absence somebody can close, not an '
        + 'unread store',
    ).not.toContain('NotReadChip');
  });

  it('"not in governance" says what it means, since the words alone are ambiguous', () => {
    const notRegisteredArm = between(
      STAGE_CELL, "stage_state === 'not-registered'", 'row.governed_stage',
    );
    expect(notRegisteredArm).toMatch(/title=\{/);
    expect(notRegisteredArm).toContain('exists in');
    expect(notRegisteredArm).toContain('never been registered');
  });

  it('an unreadable business-case store stays separable from the verdict it did not decide', () => {
    // A pre-governance, unregistered or terminal stage decides the verdict BY ITSELF even when
    // the attachment could not be read, so the verdict is NOT downgraded - and this second
    // line is how the two facts stay distinguishable on screen.
    expect(BC_CELL).toContain("business_case === 'unreadable'");
    expect(BC_CELL).toContain('attachment not read');
  });

  it('no arm of either cell renders nothing', () => {
    // A blank cell is indistinguishable from "nothing to say", which is never true here.
    expect(STAGE_CELL).not.toContain('return null');
    expect(BC_CELL).not.toContain('return null');
    expect(STAGE_CELL).toContain("cell.kind === 'reading'");
    expect(BC_CELL).toContain("cell.kind === 'reading'");
  });

  it('the NOT READ chip exists once and defaults to those words', () => {
    const chip = fnBody(PRIORITIZATION, 'function NotReadChip(');
    expect(chip).toContain("label = 'Not read'");
    expect(PRIORITIZATION.match(/function NotReadChip\(/g)).toHaveLength(1);
  });
});

describe('Status and the governed stage are two axes, and both survive', () => {
  it('the table keeps Status and gains the two columns, in that order', () => {
    const status = THEAD.search(/>\s*Status\s*<\/th>/);
    const stage = THEAD.search(/>\s*Governed stage\s*<\/th>/);
    const bc = THEAD.search(/>\s*Business case\s*<\/th>/);
    expect(status, 'Plan\'s own Status column was removed or renamed').toBeGreaterThan(-1);
    expect(stage).toBeGreaterThan(status);
    expect(bc).toBeGreaterThan(stage);
    // Eleven headers: the nine that were there plus these two. A count, so a column
    // SWAPPED for one of the new ones cannot pass.
    // `[\s>]` so the opening `<thead` is not counted as a twelfth header.
    expect(THEAD.match(/<th[\s>]/g)).toHaveLength(11);
    for (const kept of ['Rank', 'Use Case', 'AI Type', 'Composite', 'Risk', 'Readiness', 'Verdict']) {
      expect(THEAD, `the ${kept} column disappeared`).toContain(kept);
    }
  });

  it('Plan\'s own status value is still rendered in the row', () => {
    expect(PRIORITIZATION).toContain('{u.status}');
  });

  it('the stage cell never reads Plan\'s status, so the axes cannot be conflated', () => {
    expect(
      STAGE_CELL,
      'the governed stage must come from the lifecycle store alone - deriving it from, or '
        + 'falling back to, Plan\'s declared status would publish one axis as the other',
    ).not.toMatch(/\bstatus\b/);
    expect(STAGE_CELL).toContain('row.governed_stage');
  });

  it('the disagreement is EXPLAINED on screen, not just in a tooltip', () => {
    const note = fnBody(PRIORITIZATION, 'function GovernedAxisNote(');
    expect(note).toContain('two different axes');
    expect(note).toContain('legitimately disagree');
    // Named so a reader knows which column is which claim.
    expect(note).toMatch(/Status is the owner/);
    expect(note).toContain('REQ-05');
    expect(note).toContain('Submitted');
  });

  it('that explanation is actually MOUNTED, gated at both ends', () => {
    // A cross-reference checked at one end only is how this repo shipped a card that
    // asserted an absence while rendering the control.
    expect(PRIORITIZATION.match(/function GovernedAxisNote\(/g)).toHaveLength(1);
    expect(PRIORITIZATION.match(/<GovernedAxisNote\s/g)).toHaveLength(1);
    expect(PRIORITIZATION.match(/<GovernedStageCell\s/g)).toHaveLength(1);
    expect(PRIORITIZATION.match(/<BusinessCaseCell\s/g)).toHaveLength(1);
  });
});

describe('the join is fetched ALONGSIDE the list, and cannot take it down', () => {
  it('both reads are issued, and the join is not awaited ahead of the list', () => {
    expect(REFRESH).toContain('prioritizationApi');
    expect(REFRESH).toContain('lifecycleJoin()');
    expect(REFRESH).toContain('useCaseStore.list()');
    expect(REFRESH.indexOf('lifecycleJoin()')).toBeLessThan(REFRESH.indexOf('useCaseStore.list()'));
    expect(REFRESH).not.toMatch(/await\s+prioritizationApi/);
  });

  it('a join rejection lands in the join\'s own state, not in the page error', () => {
    // Routed into `setError`, a 500 on the join would read as "failed to load use cases" and
    // the table would not render at all.
    const chain = between(REFRESH, 'lifecycleJoin()', 'try {');
    expect(chain).toContain('.catch(');
    expect(chain).toContain("kind: 'failed'");
    expect(chain).not.toContain('setError');
    expect(chain).not.toContain('setItems');
    // And nothing anywhere empties the table.
    expect(PRIORITIZATION).not.toContain('setItems([])');
  });

  it('the rows are joined by use_case_id', () => {
    const map = between(PRIORITIZATION, 'const joinByUseCase = useMemo(', '}, [joinState]);');
    expect(map).toContain('r.use_case_id');
    expect(JOIN_CELL_FOR).toContain('byUseCase.get(useCaseId)');
  });
});

describe('the counts and store reads are reported honestly', () => {
  it('a null rows_read is never rendered as zero', () => {
    expect(
      PRIORITIZATION,
      'rows_read is NULL on a failed read; `?? 0` would claim a measured empty store',
    ).not.toContain('rows_read ?? 0');
    const label = fnBody(PRIORITIZATION, 'function rowsReadLabel(');
    expect(label).toContain('rows === null');
    expect(label).toContain("'not read'");
  });

  it('the missing-past-gate count never appears without the attribution floor beside it', () => {
    // Measured in the live estate: 0 of 8 business cases carry a `scope_use_case_id`. A bare
    // count of "missing" business cases would accuse people of work they may well have done,
    // when the real gap is attribution wiring. The store note carries that rate.
    const missingBlock = between(READ_SUMMARY, 'missing > 0 &&', '</div>');
    expect(missingBlock).toContain('business_cases.note');
    expect(missingBlock).toContain('past the REQ-05 gate');
  });

  it('the summary reports WHICH store answered, per store', () => {
    expect(READ_SUMMARY).toContain('r.lifecycle.source');
    expect(READ_SUMMARY).toContain('r.business_cases.source');
    expect(READ_SUMMARY).toContain('rowsReadLabel(r.lifecycle.rows_read)');
    expect(READ_SUMMARY).toContain('rowsReadLabel(r.business_cases.rows_read)');
    // The three stage states are all published as counts, including the unreadable one -
    // which must be visible as its own number rather than folded into "not registered".
    expect(READ_SUMMARY).toContain("by_stage_state['registered']");
    expect(READ_SUMMARY).toContain("by_stage_state['not-registered']");
    expect(READ_SUMMARY).toContain("by_stage_state['unreadable']");
  });

  it('response-level `live` does not gate stage or business-case rendering', () => {
    // `lifecycle.source: 'memory'` reports live=false while the stage is genuinely KNOWN, so
    // gating the chips on the conjunction would hide stages that were read fine.
    expect(STAGE_CELL).not.toContain('.live');
    expect(BC_CELL).not.toContain('.live');
    // It is still disclosed, as a note rather than as a blank column.
    expect(READ_SUMMARY).toContain('!r.live');
  });
});

describe('missing-past-gate is the strongest of the six verdicts', () => {
  it('it is rose, bold and ringed, and it is the ONLY ringed one', () => {
    const missing = between(META, "'missing-past-gate':", '},');
    expect(missing).toContain('rose');
    expect(missing).toContain('font-bold');
    expect(missing).toContain('ring-1');
    // Counted, so a second ringed verdict (which would flatten the emphasis) fails here.
    expect(META.match(/ring-1/g)).toHaveLength(1);
  });

  it('the expected absences are the quietest, and never rose', () => {
    for (const quiet of ['not-needed-yet', 'not-applicable']) {
      const entry = between(META, `'${quiet}':`, '},');
      expect(entry).toContain('slate');
      expect(
        entry,
        `'${quiet}' is an EXPECTED absence - rendering it as a finding would accuse every idea `
          + 'in the funnel of missing paperwork nobody owes yet',
      ).not.toContain('rose');
    }
    const attached = between(META, "'attached':", '},');
    expect(attached).toContain('emerald');
  });

  it('every verdict renders with the reason behind it', () => {
    // `requirement_note` is mandatory on the wire precisely so a verdict cannot reach a
    // screen bare. A `missing-past-gate` chip with no reason is an unanswerable accusation.
    expect(BC_CELL).toContain('title={row.requirement_note}');
  });
});

/**
 * THE GATE THAT DID NOT EXIST: the fleet-action catalog has exactly one copy.
 *
 * WHAT THIS REPLACES
 * ------------------
 * An action's label and its achievability tier lived in THREE places:
 *
 *   1. the backend catalog rows in `backend/src/services/govern_fleet_actions_service.py`;
 *   2. a `FLEET_ACTIONS` array in `components/govern/EmergencyControls.tsx`, carrying its
 *      own `label` per card plus `howItWorks` prose that made its own capability claims;
 *   3. the module docstring of that same component, which restated the tiers and named
 *      every action in each one.
 *
 * Nothing could fail when they disagreed, and they had already disagreed in the way that
 * matters: the backend's reason for calling throttle unachievable said no settable
 * invocation rate exists anywhere in Bedrock or AgentCore, which is FALSE — six
 * `*GatewayRateLimit*` operations exist — and the frontend restated it twice, once as card
 * prose and once in this docstring's tier list.
 *
 * Copies 2 and 3 are gone. This file is the frontend half of the gate that keeps them
 * gone; `backend/tests/test_fleet_action_catalog_parity.py` is the other half.
 *
 * WHY A HALF EXISTS IN EACH LANGUAGE
 * ----------------------------------
 * The two sides are edited by different changes. A backend change that adds an enum member
 * runs pytest and not vitest; a frontend change that drops a presentation key runs vitest
 * and not pytest. A gate present on only one side is absent exactly when the other side is
 * being edited. The id-set assertions are therefore INTENTIONALLY duplicated across the
 * two halves; the assertions below them are not.
 *
 * NO COUNT IS ASSERTED, DELIBERATELY
 * ----------------------------------
 * Not "thirteen actions", not "four live". Every assertion is a set equality or a subset
 * relation derived from the backend enum, because a gate that pins a number has to be
 * edited by the very change it guards — and an author who bumps the literal without doing
 * the work gets a green gate. Two other tests asserted the literal `11`, and both had to
 * be changed by the work that added `harden-runtime` and `network-quarantine`. That is the
 * tell.
 *
 * SOURCE TEXT, NOT IMPORTS
 * ------------------------
 * `EmergencyControls.tsx` is a React component and this vitest project has no DOM
 * environment (`vitest.config.ts` sets only `include`), so it cannot be imported here any
 * more than it can from Python. Every parser below asserts it found something, so a renamed
 * declaration fails as "the parser found nothing" rather than passing over an empty set —
 * which is the shape an unfailable gate takes.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// <repo>/platform/control_plane/frontend/src/tests -> <repo>/platform/control_plane
const CONTROL_PLANE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const MODELS_PY = resolve(
  CONTROL_PLANE, 'backend', 'src', 'models', 'govern_fleet_actions.py',
);
const SERVICE_PY = resolve(
  CONTROL_PLANE, 'backend', 'src', 'services', 'govern_fleet_actions_service.py',
);
const CONTROLS_TSX = resolve(
  CONTROL_PLANE, 'frontend', 'src', 'components', 'govern', 'EmergencyControls.tsx',
);
const API_CLIENT_TS = resolve(CONTROL_PLANE, 'frontend', 'src', 'api', 'client.ts');

function read(path: string): string {
  expect(existsSync(path), `${path} does not exist; this gate is pointed at the wrong file`)
    .toBe(true);
  return readFileSync(path, 'utf-8');
}

/**
 * The text between `opener` and the first `closer` after it.
 *
 * Asserts both markers exist. A helper that silently returns '' when a declaration is
 * renamed is how a gate passes for the wrong reason.
 */
function block(source: string, opener: string, closer: string, what: string): string {
  const start = source.indexOf(opener);
  expect(start, `${what}: could not find ${JSON.stringify(opener)}. Update this parser.`)
    .toBeGreaterThanOrEqual(0);
  const rest = source.slice(start + opener.length);
  const end = rest.indexOf(closer);
  expect(end, `${what}: found the opener but no ${JSON.stringify(closer)} after it.`)
    .toBeGreaterThanOrEqual(0);
  return rest.slice(0, end);
}

function matchAll(source: string, re: RegExp, what: string): string[] {
  const out = [...source.matchAll(re)].map(m => m[1]);
  expect(out.length, `parsed nothing out of ${what}`).toBeGreaterThan(0);
  return out;
}

/** `class FleetActionId(str, Enum):` members — THE action set. */
function pythonActionIds(): string[] {
  const body = block(
    read(MODELS_PY),
    'class FleetActionId(str, Enum):',
    '\nclass ',
    'the Python FleetActionId enum',
  );
  return matchAll(body, /^ {4}[A-Z_]+ = "([a-z0-9-]+)"$/gm, 'the Python FleetActionId enum');
}

/** `export type FleetActionId = 'a' | 'b' | …` in api/client.ts. */
function typescriptActionIds(): string[] {
  const body = block(
    read(API_CLIENT_TS),
    'export type FleetActionId =',
    ';',
    'the TypeScript FleetActionId union',
  );
  return matchAll(body, /'([a-z0-9-]+)'/g, 'the TypeScript FleetActionId union');
}

/**
 * The keys of `ACTION_PRESENTATION`.
 *
 * The map is written one quoted key per line at column 2 specifically so this parse is
 * unambiguous; the component's own comment says so, next to the declaration.
 */
function presentationKeys(): string[] {
  const body = block(
    read(CONTROLS_TSX),
    'const ACTION_PRESENTATION: Record<FleetActionId, ActionPresentation> = {',
    '\n};',
    'the ACTION_PRESENTATION map',
  );
  return matchAll(body, /^ {2}'([a-z0-9-]+)': \{/gm, 'the ACTION_PRESENTATION map');
}

/**
 * The `case '<id>':` arms of `call()` in `LiveActionPanel`.
 *
 * Bounded at the `No live handler for` throw, which is that switch's own default arm — a
 * terminator that cannot drift away from the cases above it.
 */
function liveHandlerIds(): string[] {
  const body = block(
    read(CONTROLS_TSX),
    'switch (actionId) {',
    'No live handler for',
    'the live-action switch',
  );
  return matchAll(body, /case '([a-z0-9-]+)':/g, 'the live-action switch');
}

/**
 * Per catalog row: its action id, its tier and its label, parsed from the SERVICE SOURCE.
 *
 * From source rather than from a fixture of the HTTP response, because the thing being
 * policed is what a reader of that file would copy. A response-shaped fixture would also
 * pass if the label were assembled at runtime from a constant the frontend could hold too.
 */
interface BackendRow { action: string; tier: string; label: string }

function backendRows(): BackendRow[] {
  const source = read(SERVICE_PY);
  const chunks = source.split('FleetActionCatalogRow(').slice(1);
  expect(chunks.length, 'found no FleetActionCatalogRow( constructions').toBeGreaterThan(0);

  // `action=FleetActionId.KILL` -> 'kill'. Derived from the Python enum rather than
  // lower-cased with a dash substitution, so a member whose value is not a mechanical
  // transform of its name cannot be silently mismapped.
  const enumBody = block(
    read(MODELS_PY),
    'class FleetActionId(str, Enum):',
    '\nclass ',
    'the Python FleetActionId enum',
  );
  const byMember = new Map<string, string>(
    [...enumBody.matchAll(/^ {4}([A-Z_]+) = "([a-z0-9-]+)"$/gm)].map(m => [m[1], m[2]]),
  );
  expect(byMember.size, 'parsed no NAME = "value" pairs out of the enum').toBeGreaterThan(0);

  return chunks.map(chunk => {
    const member = /action=FleetActionId\.([A-Z_]+)/.exec(chunk);
    expect(member, 'a catalog row has no action=FleetActionId.X').not.toBeNull();
    const tier = /achievable=Achievability\.([A-Z_]+)/.exec(chunk);
    expect(tier, `row ${member?.[1]} has no achievable=Achievability.X`).not.toBeNull();
    const label = /^\s*label="([^"]+)",$/m.exec(chunk);
    expect(
      label,
      `row ${member?.[1]} has no single-line label="…". If a label became a multi-line `
      + 'implicit concatenation this parser must be updated rather than allowed to skip it.',
    ).not.toBeNull();
    const id = byMember.get(member![1]);
    expect(id, `FleetActionId has no member named ${member![1]}`).toBeTruthy();
    return { action: id as string, tier: tier![1], label: label![1] };
  });
}

// ─────────────────────── 1. one action set, three declarations ───────────────────────

describe('the action set is declared once and agreed everywhere', () => {
  it('the TypeScript union matches the Python enum', () => {
    const py = new Set(pythonActionIds());
    const ts = new Set(typescriptActionIds());
    // Reported by NAME in both directions. "11 vs 13" sends the reader off to count.
    expect(
      [...py].filter(a => !ts.has(a)),
      'in the Python FleetActionId enum but not in frontend/src/api/client.ts',
    ).toEqual([]);
    expect(
      [...ts].filter(a => !py.has(a)),
      'in the client.ts FleetActionId union but not in the Python enum',
    ).toEqual([]);
  });

  it('neither declaration repeats a member', () => {
    const py = pythonActionIds();
    const ts = typescriptActionIds();
    expect(new Set(py).size, `duplicate in the Python enum: ${py}`).toBe(py.length);
    expect(new Set(ts).size, `duplicate in the TS union: ${ts}`).toBe(ts.length);
  });

  it('every action has presentation, and presentation exists for nothing else', () => {
    const py = new Set(pythonActionIds());
    const keys = presentationKeys();
    expect(new Set(keys).size, `duplicate key in ACTION_PRESENTATION: ${keys}`)
      .toBe(keys.length);
    expect(
      [...py].filter(a => !keys.includes(a)),
      'backend action(s) with no ACTION_PRESENTATION entry — they would render with no '
      + 'icon, no category and no use cases',
    ).toEqual([]);
    expect(
      keys.filter(k => !py.has(k)),
      'ACTION_PRESENTATION entries for action(s) the backend does not publish — dead code '
      + 'that reads as a live feature',
    ).toEqual([]);
  });

  it('the catalog has exactly one row per action', () => {
    const py = new Set(pythonActionIds());
    const rows = backendRows();
    const ids = rows.map(r => r.action);
    expect(new Set(ids).size, `a catalog row is duplicated: ${ids}`).toBe(ids.length);
    expect(
      [...py].filter(a => !ids.includes(a)),
      'action(s) in the enum with no catalog row — the grid iterates the catalog, so these '
      + 'would simply not render',
    ).toEqual([]);
  });
});

// ─────────── 2. an ACHIEVABLE row must have something that can execute it ───────────

describe('the live-control tier and the live handlers cannot drift', () => {
  it('every achievable row has a case in call()', () => {
    const live = backendRows().filter(r => r.tier === 'ACHIEVABLE').map(r => r.action);
    expect(live.length, 'no row is ACHIEVABLE; the parse is probably wrong')
      .toBeGreaterThan(0);
    const handlers = liveHandlerIds();
    // Marking a row ACHIEVABLE makes this component render a LIVE CONTROL panel with an
    // Execute button. With no case for it, that button reaches the switch's default arm and
    // throws — an Execute button that cannot execute, i.e. the original simulated control
    // with a network call bolted on. `throttle` was reconsidered for exactly this reason on
    // 2026-10-29 and is AUTHORING_ONLY, not ACHIEVABLE, because nothing wires it.
    expect(
      live.filter(a => !handlers.includes(a)),
      'achievable row(s) whose Execute button would throw',
    ).toEqual([]);
  });

  it('no case exists for a row that is not achievable', () => {
    const rows = backendRows();
    const notLive = rows.filter(r => r.tier !== 'ACHIEVABLE').map(r => r.action);
    const known = new Set(rows.map(r => r.action));
    const handlers = liveHandlerIds();
    expect(
      handlers.filter(a => notLive.includes(a)),
      'live handler(s) for action(s) the catalog does not report as achievable: the card '
      + 'renders NotAvailablePanel, so the handler is unreachable — until someone flips the '
      + 'tier and gets a live write nobody reviewed a dry-run flow for',
    ).toEqual([]);
    expect(
      handlers.filter(a => !known.has(a)),
      'live handler(s) for action(s) that have no catalog row at all',
    ).toEqual([]);
  });
});

// ──────────── 3. the frontend holds no second copy of a label or a tier ────────────

describe('the component renders the catalog rather than restating it', () => {
  const tsx = read(CONTROLS_TSX);

  it('no catalog label appears as a literal anywhere in the component', () => {
    const leaked = backendRows().filter(r => tsx.includes(r.label));
    // Whole file, comments included. A label quoted in a comment is the same hazard as one
    // in a string: the next author copies from the comment. This project has already had a
    // false claim reach six rendered strings by exactly that route.
    expect(
      leaked.map(r => `${r.action}: ${JSON.stringify(r.label)}`),
      'backend label(s) restated in EmergencyControls.tsx — render {row.label} instead',
    ).toEqual([]);
  });

  it('ActionPresentation declares no capability field', () => {
    // BOTH SIDES ARE PARSED NOW, and neither list lives in this file.
    //
    // Until 2026-11-09 this held two hand-typed lists and both were mutation-confirmed
    // open: dropping `'undo'` from the banned set, and `'purpose'` from the required set,
    // each left this file GREEN with that name checked by nothing. A banned list that
    // nothing cross-checks is just a
    // memo about what someone once remembered the catalog carried — and the catalog has
    // since grown `requires_admin`, which that list never covered.
    //
    // The property is a DISJOINTNESS, and it has an exact population on each side:
    //   - the fields `FleetActionCatalogRow` declares (backend, the catalog's own model);
    //   - the fields `ActionPresentation` declares (this component's interface).
    // No presentation field may be a catalog field. A key added to the backend row is then
    // banned here from the moment it exists, with no list to update.
    const catalogFields = matchAll(
      block(
        read(MODELS_PY).replace(/"""[\s\S]*?"""/g, '\n'),
        'class FleetActionCatalogRow(BaseModel):',
        '\nclass ',
        'the FleetActionCatalogRow model',
      ),
      /^ {4}([a-z_]+):/gm,
      'the FleetActionCatalogRow model',
    );
    expect(catalogFields, 'the catalog row model lost its label/achievable pair')
      .toEqual(expect.arrayContaining(['action', 'label', 'achievable']));

    // Scoped to the interface, not the file: `label:` is a legitimate key on three
    // unrelated maps in this component (achievability chips, category config, target
    // tones). A file-wide absence assertion would have to be weakened until it matched one
    // of those, which is how a substring gate ends up satisfied by a sibling line.
    const decl = block(
      tsx, 'interface ActionPresentation {', '\n}', 'the ActionPresentation interface',
    );
    const presentationFields = matchAll(
      decl, /^ {2}(\w+)\??:/gm, 'the ActionPresentation interface',
    );
    expect(
      presentationFields.filter(f => catalogFields.includes(f)),
      "ActionPresentation declares field(s) that FleetActionCatalogRow owns. Render the "
      + 'catalog row instead — a second copy of a capability claim is how a card that '
      + 'cannot act acquires an Execute button.',
    ).toEqual([]);

    // PAIRED PRESENCE, also derived: every key the map actually SETS must be declared by
    // the interface. Without this, emptying the interface would satisfy the disjointness
    // above with nothing left to disagree about — and the keys used by the map are the
    // independent population for "the interface still declares the presentation".
    const usedKeys = [...new Set(matchAll(
      block(
        tsx,
        'const ACTION_PRESENTATION: Record<FleetActionId, ActionPresentation> = {',
        '\n};',
        'the ACTION_PRESENTATION map',
      ),
      /^ {4}(\w+):/gm,
      'the ACTION_PRESENTATION map',
    ))];
    expect(usedKeys.length, 'parsed no presentation keys').toBeGreaterThanOrEqual(5);
    expect(
      usedKeys.filter(k => !presentationFields.includes(k)),
      'ACTION_PRESENTATION sets key(s) ActionPresentation does not declare; re-point this '
      + 'gate rather than trusting it',
    ).toEqual([]);
  });

  it('the catalog fields it no longer copies are the ones it renders', () => {
    // Paired PRESENCE for the absence assertions above: without this, DELETING the label
    // render would satisfy "no label literal appears" and leave the gate green over a UI
    // with no titles.
    // EACH NEEDLE IS ANCHORED TO ITS OWN RENDER SITE, not to the bare `{row.label}`.
    // Caught by mutation: replacing the CARD title with a literal left the bare substring
    // satisfied by the DETAIL title two hundred lines away, so the gate stayed green over a
    // grid of hardcoded titles. A presence assertion on a string that occurs more than once
    // proves only that one occurrence survives.
    const required: Array<[string, string]> = [
      [
        '<div className="text-[11px] font-semibold text-slate-800 leading-tight">{row.label}</div>',
        'the CARD title comes from the catalog row',
      ],
      [
        '<div className="text-sm font-semibold text-slate-900">{row.label}</div>',
        'the DETAIL title comes from the catalog row',
      ],
      [
        'ACHIEVABILITY_CHIP[achievabilityKey(row.achievable)]',
        'the tier chip is derived from the row',
      ],
      ['unavailableExplanation(row)', 'the reason shown instead of a button is row.missing'],
      [
        '<span className="font-semibold">Mechanism: </span>{row.mechanism}',
        'a LIVE card states the backend mechanism, not its own',
      ],
      [
        '<span className="font-semibold">The write that does exist: </span>{row.mechanism}',
        'an AUTHORING-ONLY card states the backend mechanism too',
      ],
      [
        '<span className="font-semibold">Where the capability does exist: </span>{row.alternative}',
        "the 'where it does exist' pointer is the backend's",
      ],
      [
        'visibleRows.map(row =>',
        'the grid iterates the CATALOG; iterating a local array is how the frontend '
        + 'reacquires the action set',
      ],
    ];
    // THE LIST'S OWN SIZE, PINNED. Mutation-confirmed open on 2026-11-09: deleting the
    // `unavailableExplanation(row)` row left this file GREEN, so the one assertion
    // that the operator still reads the backend's REASON rather than a frontend guess left
    // with it. Every needle here is a render site in a component this suite cannot mount —
    // there is no response, no enum and no filesystem walk that can enumerate "the places
    // the catalog must be rendered", so the only device left is to make shrinking visible.
    // Raising it is free.
    expect(required).toHaveLength(8);
    expect(new Set(required.map(([needle]) => needle)).size).toBe(8);
    for (const [needle, why] of required) {
      expect(needle.trim(), 'an empty needle would pass for every source').toBeTruthy();
      expect(tsx.includes(needle), `${JSON.stringify(needle)} is gone: ${why}`).toBe(true);
    }
  });

  it('an unanswered catalog renders no cards rather than a guessed list', () => {
    // The honesty property the catalog-driven grid buys, and the one most easily lost by a
    // well-meaning `?? []`. A null row set is not an empty action set.
    expect(tsx).toContain('if (!catalog) return null;');
    expect(tsx).toContain('visibleRows === null ?');
    expect(tsx).not.toContain('catalog ?? []');
  });
});

// ───────────────── 4. the corrected claims cannot come back as prose ─────────────────

describe('the stale capability claims do not survive in the component', () => {
  const tsx = read(CONTROLS_TSX);

  // Each was TRUE when written and became false later, which is why no generic rule would
  // have caught them. Listing them individually is the only form a gate for a restatement
  // can take. NOT quoted in the component itself, including in comments explaining the
  // fix — that is how the previous false claim in this repo reached six rendered strings.
  const stale: Array<[string, string]> = [
    [
      'AWS exposes no such control for an agent, a runtime or a fleet',
      'six *GatewayRateLimit* operations exist and are settable; the real boundary is that '
      + 'they govern GATEWAY tool calls and not InvokeAgentRuntime',
    ],
    [
      'Throttle Fleet',
      'the mechanism rate-limits gateway tool calls, so a fleet-wide label overstates it',
    ],
    [
      'Kill All Agents',
      'the scope word is derived from the measured blast radius by '
      + 'GovernFleetActionsService._kill_label',
    ],
    [
      'one role carries 13',
      'role isolation ended that; occupancy is measured per request into BlastRadius',
    ],
    [
      '38 agents share 18 roles',
      're-measured 2026-10-29 as 31 runtimes on 27 roles, and written into no rendered '
      + 'string',
    ],
    [
      'AWS exposes no way to list live runtime sessions',
      'the catalog row makes this claim with its method attached; a second copy here is a '
      + 'capability claim the frontend cannot measure',
    ],
  ];

  // THE LIST'S OWN SIZE AND MEMBERSHIP, PINNED — because every assertion in this block is
  // generated FROM the list, so deleting an entry deletes its test and the file still
  // reports a clean run. Mutation-confirmed on 2026-11-09: removing the 'Kill All Agents'
  // entry left this file GREEN with one `it` fewer, and with the scope-overstating label
  // free to come back.
  //
  // WHY A CARDINALITY PIN. These are claims that were TRUE WHEN WRITTEN and became false
  // later, which is the whole reason no generic rule catches them. There is no population
  // anywhere — not the enum, not the catalog, not the response — that can enumerate "the
  // things this component used to assert and must not re-assert", because the set is a
  // history rather than a state. So the size and the membership are explicit: adding a
  // refuted claim is free, dropping one has to be argued for in a diff.
  it('the stale-claim list cannot quietly shrink', () => {
    expect(stale).toHaveLength(6);
    expect(stale.map(([needle]) => needle)).toEqual([
      'AWS exposes no such control for an agent, a runtime or a fleet',
      'Throttle Fleet',
      'Kill All Agents',
      'one role carries 13',
      '38 agents share 18 roles',
      'AWS exposes no way to list live runtime sessions',
    ]);
    // Non-vacuity, per entry: an empty needle is `''`, which `includes` finds in every
    // string, so it would REDDEN rather than pass — but a whitespace-only one would not,
    // and neither carries a correction anyone can read.
    for (const [needle, correction] of stale) {
      expect(needle.trim(), 'empty stale needle').toBeTruthy();
      expect(correction.trim(), `${needle} has no correction recorded`).toBeTruthy();
    }
  });

  for (const [needle, correction] of stale) {
    it(`does not contain ${JSON.stringify(needle)}`, () => {
      expect(tsx.includes(needle), correction).toBe(false);
    });
  }

  it('the scope-neutral replacements are present (paired with the absences above)', () => {
    // Otherwise every assertion above is satisfiable by deleting the cards entirely.
    expect(tsx).toContain("'throttle': {");
    expect(tsx).toContain("'kill': {");
    expect(tsx).toContain('NOT InvokeAgentRuntime');
  });
});

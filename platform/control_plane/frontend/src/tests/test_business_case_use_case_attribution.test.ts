/**
 * The UI writer that makes `BusinessCase.scope_use_case_id` real.
 *
 * WHY THIS GATE EXISTS. A validated field with a backend writer and NO frontend path that
 * sets it is never populated by the product, and a gate wired to it then reports a confident
 * zero forever. That was the measured state of THIS field, and it is the one
 * `backend/src/models/govern_use_case_gates.py` quotes verbatim as REQ-05's blocker
 * ("Business justification documented"): `BusinessCaseBase` declares it,
 * `_coerce_scope_use_case_id` validates it, `BusinessCaseService._to_item` promotes it into
 * a sparse DynamoDB attribute and `_from_item` round-trips it inside `data` — while
 * `grep -rn "scope_use_case_id" frontend/src` returned hits only in READ types
 * (`UseCasePortfolioRow`, the eval-run response) and none in any component that saves a
 * business case. `models/govern_use_case_portfolio.py` already publishes business-case
 * counts as a structural zero for exactly that reason.
 *
 * THE PROPERTIES PINNED HERE, each of which would quietly put the field back in that state:
 *
 *   1. THE SAVE BODY MUST OMIT THE KEY when nothing was chosen — not `null`, not `''`.
 *      Asserted by VALUE against a stubbed axios instance, so it tests the request that
 *      would actually go out rather than the source that builds it. Note the difference from
 *      the deployment sibling: `_coerce_scope_use_case_id` COERCES a blank to None rather
 *      than raising, so a `''` would NOT 422 here. That makes omission more important, not
 *      less — the defect would be invisible, and on the UPDATE path (`model_dump(
 *      exclude_none=True)`) an always-present key destroys the only way to express "I did
 *      not touch the attribution".
 *   2. THE SELECT MUST NOT RENDER ON A FAILED REGISTRY READ. An empty dropdown asserts
 *      "nobody has registered a use case" — a fact about the estate — on the strength of a
 *      failed read. Three branch heads, three states, COUNTED so a deleted branch cannot
 *      pass.
 *   3. AN EXISTING ATTRIBUTION MUST ROUND-TRIP through an edit, rather than being dropped by
 *      the next save of an already-attributed record.
 *   4. THE OFFLINE MIRROR MUST CARRY IT. `business_cases/store.ts` falls back to localStorage
 *      when the API is unreachable, and its `hydrate()` rebuilds the record field by field —
 *      so a field it forgets is silently absent from what the list then renders.
 *   5. THE WIRE CONTRACT STAYS IN SYNC, frontend type through backend model to the sparse
 *      write, because nothing else can see a rename on the other side.
 *
 * This suite has no jsdom and no RTL, so the drawer cannot be rendered. The rendering half
 * is therefore a source scan over `codeOnly(...)` — the same reach
 * `test_deployment_use_case_attribution.test.ts` takes — and the request half is behavioural
 * through the real `businessCasePayload`, the real `businessCasesApi` and the real
 * `businessCaseStore`.
 *
 * TWO TRAPS THIS FILE DELIBERATELY AVOIDS, both recorded in this repo as its commonest gate
 * defects:
 *
 *   * `not.toContain('scopeUseCaseId')` is UNUSABLE against the drawer, which legitimately
 *     holds that identifier as its React state name. So the camelCase ban is asserted only
 *     where it applies (the Python model) and everything else COUNTS matches.
 *   * an assertion satisfied by a SIBLING occurrence of the same string elsewhere in the file
 *     is not an assertion. `api/client.ts` already carried two UNRELATED `scope_use_case_id`
 *     declarations before this change (`UseCasePortfolioRow`, the eval-run response), so
 *     every client-side type assertion is made against a SLICE of the interface it is about,
 *     never against the whole file.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { codeOnly } from './sourceText';

const read = (p: string) => readFileSync(resolve(__dirname, p), 'utf8');

/**
 * `codeOnly` for Python: triple-quoted blocks and whole-line `#` comments removed.
 *
 * Needed for the same reason the TypeScript one is: a negative assertion over RAW source is
 * satisfied by the comment that explains the rule, and `business_case.py` argues at length
 * about this exact field in a docstring. Conservative about `#` for the same reason
 * `codeOnly` is about `//` — a trailing `#` cannot be told from one inside a string literal
 * without lexing, and over-stripping would silently delete real code from the text a gate
 * asserts on.
 */
function pyCodeOnly(source: string): string {
  const withoutDocstrings = source.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '\n');
  return withoutDocstrings
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

const DRAWER_RAW = read('../components/business_cases/BusinessCaseDrawer.tsx');
const DRAWER = codeOnly(DRAWER_RAW);
const STORE = codeOnly(read('../components/business_cases/store.ts'));
const LIST = codeOnly(read('../components/BusinessCases.tsx'));
const CLIENT = codeOnly(read('../api/client.ts'));
const APP = codeOnly(read('../App.tsx'));
const BACKEND_MODEL = pyCodeOnly(read('../../../backend/src/models/business_case.py'));
const BACKEND_SERVICE = pyCodeOnly(read('../../../backend/src/services/business_case_service.py'));
const BACKEND_ROUTE = pyCodeOnly(read('../../../backend/src/api/routes/business_cases.py'));

/** A well-formed anchor: `uc-` + exactly 10 lowercase hex, which is all the validator takes. */
const UC = 'uc-0123456789';
/** A second one, so a round-trip assertion cannot pass by echoing the first. */
const UC_OTHER = 'uc-abcdef0123';

const count = (source: string, re: RegExp) => (source.match(re) ?? []).length;

/** The text of `interface <name> {` up to its closing brace at column 0. */
function interfaceBody(source: string, name: string): string {
  const start = source.indexOf(`export interface ${name} {`);
  expect(start, `interface ${name} not found`).toBeGreaterThan(-1);
  const end = source.indexOf('\n}', start);
  expect(end, `interface ${name} is unterminated`).toBeGreaterThan(start);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// 1. THE SAVE BODY — behavioural, by value, against a stubbed axios instance
// ---------------------------------------------------------------------------

/** Captured write calls: [verb, url, body]. */
const writes: Array<['post' | 'put', string, unknown]> = [];
/** When true the stubbed axios REJECTS, which is how the offline fallback is reached. */
let apiDown = false;

vi.mock('axios', () => {
  const fail = () => Promise.reject(new Error('network down (stubbed)'));
  const instance = {
    post: (url: string, body: unknown) => {
      writes.push(['post', url, body]);
      return apiDown ? fail() : Promise.resolve({ data: { ...(body as object), business_case_id: 'bc-1' } });
    },
    put: (url: string, body: unknown) => {
      writes.push(['put', url, body]);
      return apiDown ? fail() : Promise.resolve({ data: { ...(body as object), business_case_id: 'bc-1' } });
    },
    get: () => (apiDown ? fail() : Promise.resolve({ data: [] })),
    delete: () => (apiDown ? fail() : Promise.resolve({ data: {} })),
    patch: () => (apiDown ? fail() : Promise.resolve({ data: {} })),
    interceptors: { request: { use: () => 0 }, response: { use: () => 0 } },
    defaults: { headers: { common: {} } },
  };
  return { default: { create: () => instance, ...instance }, AxiosError: class extends Error {} };
});

const { businessCasesApi } = await import('../api/client');
const { businessCasePayload } = await import('../components/business_cases/BusinessCaseDrawer');
const { businessCaseStore } = await import('../components/business_cases/store');

type SaveBody = Parameters<typeof businessCasesApi.create>[0];

/**
 * A minimal but REAL drawer form: the object `handleSubmit` builds, minus the anchor.
 * Deliberately carries no account id, no ARN and no path.
 */
const FORM = {
  name: 'AI-Powered Underwriting Acceleration',
  description: 'Why this investment, what outcome, and how value is realized.',
  status: 'Draft',
} as unknown as SaveBody;

beforeEach(() => {
  writes.length = 0;
  apiDown = false;
});

const sentBody = () => {
  const call = writes[writes.length - 1];
  expect(call, 'no write was captured — the axios mock is not wired').toBeTruthy();
  return call[2] as Record<string, unknown>;
};

describe('the business-case save body is sparse in the scope anchor', () => {
  it('OMITS scope_use_case_id entirely when no use case was chosen', async () => {
    await businessCasesApi.create(businessCasePayload(FORM, ''));
    const body = sentBody();
    // THE CENTRAL PROPERTY. `Object.keys(...)` with `not.toContain` THROWS on an absent key
    // rather than passing vacuously, unlike `not.toBe(undefined)`. The key must be ABSENT:
    // a stored '' or null is a fabricated join key, and on the UPDATE path a key that
    // arrives is a key that is SET (`model_dump(exclude_none=True)`), so always sending it
    // would make "leave the attribution alone" unexpressible.
    expect(Object.keys(body)).not.toContain('scope_use_case_id');
    expect(body).toEqual(FORM);
  });

  it('CARRIES scope_use_case_id when a use case was chosen', async () => {
    await businessCasesApi.create(businessCasePayload(FORM, UC));
    expect(sentBody()).toEqual({ ...FORM, scope_use_case_id: UC });
    expect(sentBody().scope_use_case_id).toBe(UC);
  });

  it.each(['', '   ', '\t', '\n'])('omits the key for the blank value %j', async (blank) => {
    await businessCasesApi.create(businessCasePayload(FORM, blank));
    const body = sentBody();
    expect(Object.keys(body)).not.toContain('scope_use_case_id');
    expect(body).toEqual(FORM);
  });

  it('never sends a null, and never sends the key at all, when unattributed', async () => {
    await businessCasesApi.create(businessCasePayload(FORM, ''));
    const wire = JSON.stringify(sentBody());
    expect(wire).not.toContain('scope_use_case_id');
    expect(wire).not.toContain('null');
  });

  it('trims the chosen id rather than sending surrounding whitespace', async () => {
    await businessCasesApi.create(businessCasePayload(FORM, `  ${UC}  `));
    expect(sentBody().scope_use_case_id).toBe(UC);
  });

  it('does not MUTATE the drawer form, so the form object never acquires the key', async () => {
    businessCasePayload(FORM, UC);
    expect(Object.keys(FORM)).not.toContain('scope_use_case_id');
  });

  it('posts to the existing business-cases endpoint — no new endpoint was added', async () => {
    await businessCasesApi.create(businessCasePayload(FORM, UC));
    expect(writes[writes.length - 1][0]).toBe('post');
    expect(writes[writes.length - 1][1]).toBe('/api/v1/business-cases');
  });

  it('carries the SAME anchor through UPDATE, on the existing PUT', async () => {
    // The drawer is the edit path too, so the round-trip has to hold on PUT and not only on
    // POST. A second id (`UC_OTHER`) so this cannot pass by echoing the create case.
    await businessCasesApi.update('bc-1', businessCasePayload(FORM, UC_OTHER));
    expect(writes[writes.length - 1][0]).toBe('put');
    expect(writes[writes.length - 1][1]).toBe('/api/v1/business-cases/bc-1');
    expect(sentBody().scope_use_case_id).toBe(UC_OTHER);
  });

  it('omits the key on UPDATE when unattributed, which is what preserves a stored anchor', async () => {
    // `BusinessCaseService.update()` applies `model_dump(exclude_none=True)`, so an omitted
    // key leaves the stored value alone. That is the ONLY way "I did not touch the
    // attribution" can be said, and it is why the drawer renders a notice instead of
    // implying that choosing "no use case" clears one.
    await businessCasesApi.update('bc-1', businessCasePayload(FORM, ''));
    expect(Object.keys(sentBody())).not.toContain('scope_use_case_id');
  });
});

// ---------------------------------------------------------------------------
// 2. THE OFFLINE MIRROR — behavioural, through the real store
// ---------------------------------------------------------------------------

describe('the localStorage fallback carries the anchor', () => {
  /** Minimal in-memory `localStorage`; this suite runs on node, with no jsdom. */
  const installLocalStorage = () => {
    const mem = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
      clear: () => { mem.clear(); },
      key: () => null,
      length: 0,
    };
    return mem;
  };

  it('stores the chosen anchor on the local record when the API is unreachable', async () => {
    const mem = installLocalStorage();
    apiDown = true;
    const res = await businessCaseStore.create(businessCasePayload(FORM, UC));
    // The fallback is what ran, not the API — otherwise this would assert nothing about
    // `hydrate()`, which is the function that rebuilds the record field by field.
    expect(res.source).toBe('local');
    expect(res.item.scope_use_case_id).toBe(UC);
    // And it SURVIVES the serialisation, because the mirror is what the list renders next.
    const mirrored = JSON.parse(mem.get('ava.businessCases') ?? '[]') as Array<Record<string, unknown>>;
    expect(mirrored[0].scope_use_case_id).toBe(UC);
  });

  it('writes NO key on the local record when unattributed', async () => {
    const mem = installLocalStorage();
    apiDown = true;
    const res = await businessCaseStore.create(businessCasePayload(FORM, ''));
    expect(res.source).toBe('local');
    expect(Object.keys(res.item)).not.toContain('scope_use_case_id');
    expect(mem.get('ava.businessCases')).not.toContain('scope_use_case_id');
  });

  it('keeps an existing local anchor when an edit does not carry one', async () => {
    const mem = installLocalStorage();
    apiDown = true;
    const created = await businessCaseStore.create(businessCasePayload(FORM, UC));
    const updated = await businessCaseStore.update(
      created.item.business_case_id,
      businessCasePayload({ ...FORM, name: 'Renamed' } as SaveBody, ''),
    );
    expect(updated.source).toBe('local');
    // Same precedence as the backend's `exclude_none=True`: an absent key is not a clear.
    expect(updated.item.scope_use_case_id).toBe(UC);
    expect(mem.get('ava.businessCases')).toContain(UC);
  });
});

// ---------------------------------------------------------------------------
// 3. THE THREE REGISTRY STATES IN THE DRAWER
// ---------------------------------------------------------------------------

describe('the attribution control distinguishes empty from unreadable', () => {
  it('renders the select ONLY when the registry read succeeded and returned rows', () => {
    expect(DRAWER).toContain('{useCasesLive && useCases.length > 0 && (');
  });

  it('has a distinct arm for a registry that answered and holds nothing', () => {
    expect(DRAWER).toContain('{useCasesLive && useCases.length === 0 && (');
    expect(DRAWER).toContain('no registered use cases');
  });

  it('has a distinct arm for a registry that could NOT be read', () => {
    // THE LOAD-BEARING ONE. Without it the select renders empty on a failed read, which
    // asserts that nobody has registered a use case.
    expect(DRAWER).toContain('{!useCasesLive && (');
    expect(DRAWER).toContain('use case registry unavailable');
  });

  it('gates all three arms on useCasesLive and nothing else', () => {
    // COUNTED, not asserted once: a single `toContain` is satisfied by any ONE arm, so a
    // deleted branch — or a select rendered unconditionally — would pass. Two positive arms
    // plus one negative arm, exactly.
    expect(count(DRAWER, /\{useCasesLive &&/g)).toBe(2);
    expect(count(DRAWER, /\{!useCasesLive &&/g)).toBe(1);
  });

  it('renders exactly one select for the anchor, inside the live-and-nonempty arm', () => {
    // The anchor's `aria-label` is the identity of that control. Exactly one, so the select
    // cannot also exist outside the guarded arm.
    expect(
      count(DRAWER, /aria-label="Attribute this business case to a registered use case"/g),
    ).toBe(1);
  });

  it('surfaces the read failure as a title rather than swallowing it', () => {
    expect(count(DRAWER, /title=\{useCasesError \?\? undefined\}/g)).toBe(1);
  });

  it('starts useCasesLive FALSE, so the pre-read state is unreadable not empty', () => {
    expect(DRAWER).toContain('const [useCasesLive, setUseCasesLive] = useState(false);');
  });

  it('leaves useCasesLive false on a failed registry read', () => {
    expect(DRAWER).toContain('setUseCasesLive(false);');
    expect(count(DRAWER, /setUseCasesLive\(true\)/g)).toBe(1); // only the success path
  });

  it('defaults a NEW business case to UNATTRIBUTED rather than preselecting a use case', () => {
    // A preselected first option would attribute every business case to whatever the
    // registry happened to list first — a join nobody chose.
    expect(DRAWER).toContain("const [scopeUseCaseId, setScopeUseCaseId] = useState('');");
    // Counted on the WHOLE option, not on `<option value="">`: the Status select in the same
    // tab is built from `STATUSES.map` and other selects in this file legitimately carry
    // their own options, so a bare form could be satisfied by a sibling control.
    expect(
      count(DRAWER, /<option value="">No use case — this business case will not count as gate evidence<\/option>/g),
    ).toBe(1);
    // And it is the FIRST option of the anchor's select, so it is the default. The closing
    // tag is searched FROM the anchor: a bare `indexOf('</select>')` finds the Status
    // select's close, which sits EARLIER in the file, and the slice comes back empty.
    const anchorAt = DRAWER.indexOf('aria-label="Attribute this business case to a registered use case"');
    expect(anchorAt).toBeGreaterThan(-1);
    const sel = DRAWER.slice(anchorAt, DRAWER.indexOf('</select>', anchorAt));
    expect(sel.length).toBeGreaterThan(80);
    expect(sel.indexOf('<option value="">')).toBeGreaterThan(-1);
    expect(sel.indexOf('<option value="">')).toBeLessThan(sel.indexOf('{uc.name}'));
  });

  it('states the CONSEQUENCE on the unattributed option, not just its absence', () => {
    expect(DRAWER).toContain('this business case will not count as gate evidence');
  });

  it('captions with a SPAN, never a label pointing at the conditional select', () => {
    // A `<label htmlFor="bc-scope-uc">` would dangle in two of the three states — a screen
    // reader announces it as a label with no field.
    expect(DRAWER).toContain('Attribute this business case to');
    expect(count(DRAWER, /htmlFor=/g)).toBe(0);
  });

  it('echoes the uc- anchor in a code element so the join key is confirmable', () => {
    // Counted on the whole construct: the bare identifier `scopeUseCaseId` also appears in
    // the state declaration, the select's value, the payload call and two guards.
    expect(count(DRAWER, /<code [^>]*>\{scopeUseCaseId\}<\/code>/g)).toBe(1);
  });

  it('populates the picker from the registry that mints uc- ids', () => {
    expect(DRAWER).toContain('prioritizationApi');
    expect(count(DRAWER, /prioritizationApi\s*\n?\s*\.list\(\)/g)).toBe(1);
    // NOT the portfolio endpoint, which reads the AWS fleet and is ~66s cold - RE-MEASURED 2026-11-30 at 14.6s cold on an estate of 55 runtimes; re-derive rather than quoting either figure.
    expect(DRAWER).not.toContain('useCasePortfolioApi');
  });

  it('uses the platform Icon component, never an emoji, for the control heading', () => {
    expect(DRAWER).toContain("import { Icon } from '../govern/icons';");
    expect(count(DRAWER, /<Icon name="link"/g)).toBe(1);
    // The control's own markup, scanned for pictographic characters. Scoped to the block so
    // this cannot be satisfied (or broken) by anything else in a 600-line file.
    const blockAt = DRAWER.indexOf('<Icon name="link"');
    const block = DRAWER.slice(blockAt, DRAWER.indexOf('</div>', blockAt));
    expect(block.length).toBeGreaterThan(40);
    expect(block).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});

// ---------------------------------------------------------------------------
// 4. THE ANCHOR LIVES IN THE PAYLOAD, NOT IN THE SAVED FORM OBJECT
// ---------------------------------------------------------------------------

describe('the drawer never carries the anchor in the object it saves', () => {
  it('mentions scope_use_case_id in exactly TWO places, and names both', () => {
    // THE MUTATION THIS KILLS: adding `scope_use_case_id: scopeUseCaseId` (or `: ''`) to the
    // object literal `handleSubmit` passes to `onSubmit`, and letting it travel verbatim.
    // That is the defect this writer exists to avoid, and it is invisible to any assertion
    // that merely checks the field is mentioned somewhere.
    //
    // TWO rather than the deployment sibling's one, because this drawer EDITS as well as
    // creates, so it must also READ the anchor already on the record. Both occurrences are
    // pinned individually below, so the total is an accounting identity: a third occurrence
    // anywhere turns this red.
    //
    // DISCLOSED LIMIT: `codeOnly` strips block comments and whole-line `//` comments, but
    // deliberately NOT a TRAILING `//` (it cannot be told from one inside a URL literal
    // without lexing). So documenting this field in a trailing comment turns this red. The
    // fix is to move the note onto its own line, never to raise the ceiling — a ceiling that
    // drifts upward is how this repo's prose gates stopped counting.
    expect(count(DRAWER, /scope_use_case_id/g)).toBe(2);
    expect(count(DRAWER, /\.\.\.\(scope \? \{ scope_use_case_id: scope \} : \{\}\)/g)).toBe(1);
    expect(count(DRAWER, /const storedAnchor = initial\?\.scope_use_case_id \?\? '';/g)).toBe(1);
  });

  it('saves through the payload builder, never the raw form object', () => {
    expect(count(DRAWER, /await onSubmit\(businessCasePayload\(\{/g)).toBe(1);
    expect(count(DRAWER, /\}, scopeUseCaseId\), initial\?\.business_case_id\);/g)).toBe(1);
    expect(count(DRAWER, /await onSubmit\(\{/g)).toBe(0);
  });

  it('exports the payload builder so the request can be asserted by value', () => {
    expect(DRAWER).toContain('export function businessCasePayload(');
  });

  it('prefills the anchor from the record being edited, so an edit round-trips it', () => {
    // Without this, saving an already-attributed record from the drawer would omit the key
    // and — because the backend cannot clear it either — the attribution would merely be
    // invisible in the UI while still stored. The operator would be reading a lie.
    expect(count(DRAWER, /setScopeUseCaseId\(storedAnchor\);/g)).toBe(1);
  });

  it('DISCLOSES that choosing "no use case" cannot clear a stored attribution', () => {
    // `BusinessCaseUpdate` has no clear sentinel (the model says so at the field), so the
    // honest move is to state the outcome rather than imply a capability. Guarded on the
    // STORED value, so it appears only where it is true.
    expect(DRAWER).toContain("{storedAnchor && !scopeUseCaseId.trim() && (");
    expect(DRAWER).toContain('clearing an');
    expect(DRAWER).toContain('attribution is not supported yet');
  });
});

// ---------------------------------------------------------------------------
// 5. THE ROUTE — the component under test is the one the route actually mounts
// ---------------------------------------------------------------------------

describe('the edited component is the one /business-cases renders', () => {
  it('App.tsx routes /business-cases to BusinessCases', () => {
    expect(APP).toContain('<Route path="/business-cases" element={<BusinessCases />} />');
    expect(APP).toContain("import BusinessCases from './components/BusinessCases';");
  });

  it('BusinessCases mounts the drawer that was edited, and submits through the store', () => {
    expect(LIST).toContain("import BusinessCaseDrawer from './business_cases/BusinessCaseDrawer';");
    expect(LIST).toContain('<BusinessCaseDrawer');
    expect(LIST).toContain('onSubmit={handleSubmit}');
    // Both save paths go through the store, which is the hop the offline test above covers.
    expect(count(LIST, /businessCaseStore\.create\(req\)/g)).toBe(1);
    expect(count(LIST, /businessCaseStore\.update\(id, req\)/g)).toBe(1);
  });

  it('BusinessCases itself does not re-shape the request, so nothing can re-add the key', () => {
    // `handleSubmit` forwards `req` verbatim. If it ever spread the anchor in, the drawer's
    // accounting identity above would no longer describe what goes on the wire.
    expect(count(LIST, /scope_use_case_id/g)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 6. THE WIRE CONTRACT
// ---------------------------------------------------------------------------

describe('pyCodeOnly itself', () => {
  // THE GATE ON THE GATE. If the stripper returned '' every negative assertion below would
  // pass vacuously; if it returned the input unchanged, the comment-satisfies-assertion bug
  // it exists to fix would be back. Both directions pinned.
  it('removes a whole-line # comment but keeps the code', () => {
    const out = pyCodeOnly('# never spell it scopeUseCaseId\nx = 1\n');
    expect(out).not.toContain('scopeUseCaseId');
    expect(out).toContain('x = 1');
  });

  it('removes a docstring but keeps the code', () => {
    const out = pyCodeOnly('"""never spell it scopeUseCaseId."""\ny = 2\n');
    expect(out).not.toContain('scopeUseCaseId');
    expect(out).toContain('y = 2');
  });

  it('does not return empty or unchanged for the real business-case model', () => {
    const raw = read('../../../backend/src/models/business_case.py');
    expect(BACKEND_MODEL.length).toBeGreaterThan(200);
    expect(BACKEND_MODEL.length).toBeLessThan(raw.length);
    expect(BACKEND_MODEL).toContain('def _coerce_scope_use_case_id');
  });
});

describe('the frontend and backend agree on the field', () => {
  it('client.ts declares it on the CREATE payload, snake_case and optional', () => {
    // Sliced to the interface, because `api/client.ts` already carried two unrelated
    // `scope_use_case_id` declarations before this change — a whole-file assertion would be
    // satisfied by either of them.
    const iface = interfaceBody(CLIENT, 'BusinessCaseCreate');
    expect(iface).toContain('scope_use_case_id?: string;');
    expect(count(iface, /scope_use_case_id/g)).toBe(1);
  });

  it('client.ts declares it on the RESPONSE too, nullable because the item is sparse', () => {
    const iface = interfaceBody(CLIENT, 'BusinessCase');
    expect(iface).toContain('scope_use_case_id?: string | null;');
    expect(count(iface, /scope_use_case_id/g)).toBe(1);
  });

  it('the backend declares it on the base (so create AND the record carry it) and on update', () => {
    // TWO declarations, counted. `BusinessCaseCreate(BusinessCaseBase)` and
    // `BusinessCase(BusinessCaseBase)` both INHERIT the base's field — so a third literal
    // declaration would mean a duplicate shape nobody is keeping in sync, and fewer than two
    // means one of the two inbound hops has dropped it.
    expect(count(BACKEND_MODEL, /scope_use_case_id: ScopeUseCaseId/g)).toBe(2);
    expect(BACKEND_MODEL).toContain('class BusinessCaseCreate(BusinessCaseBase):');
    expect(BACKEND_MODEL).toContain('class BusinessCase(BusinessCaseBase):');
    // snake_case breaks no convention here, but the camelCase spelling would silently never
    // arrive. Safe to assert on this file: it holds zero occurrences today, and a future
    // docstring arguing the point is stripped by pyCodeOnly.
    expect(BACKEND_MODEL).not.toContain('scopeUseCaseId');
  });

  it('validates the anchor at the boundary, rejecting a typo rather than nulling it', () => {
    // The coercion is the reason a blank would not 422 — and therefore the reason the writer
    // must OMIT rather than blank the key, since the mistake would otherwise be invisible.
    expect(BACKEND_MODEL).toContain('def _coerce_scope_use_case_id');
    expect(BACKEND_MODEL).toContain(
      'ScopeUseCaseId = Annotated[Optional[str], BeforeValidator(_coerce_scope_use_case_id)]',
    );
    expect(BACKEND_MODEL).toContain('if not UC_ID_RE.match(candidate):');
    expect(count(BACKEND_MODEL, /raise ValueError\(/g)).toBeGreaterThanOrEqual(2);
  });

  it('the stored item stays SPARSE, so an unattributed case writes no attribute', () => {
    // The far end of the same property the request body has. A NULL here reads as a value
    // rather than as "no attribution", and once a GSI is keyed on it a NULL key makes
    // DynamoDB reject the whole PutItem.
    expect(BACKEND_SERVICE).toContain('if bc.scope_use_case_id:');
    expect(BACKEND_SERVICE).toContain('item["scope_use_case_id"] = bc.scope_use_case_id');
    expect(count(BACKEND_SERVICE, /item\["scope_use_case_id"\]/g)).toBe(1);
  });

  it('the authoritative copy round-trips through `data`, not through the promoted attribute', () => {
    // `_to_item` serialises the whole model into `data` and `_from_item` validates it back,
    // which is what makes a saved anchor readable again. The promoted attribute is
    // write-only (for the index); asserting the round-trip on IT would pass over a
    // `_from_item` that dropped the field.
    expect(BACKEND_SERVICE).toContain('"data": json.dumps(body),');
    expect(BACKEND_SERVICE).toContain(
      'return BusinessCase.model_validate(_from_ddb(json.loads(item["data"])))',
    );
  });

  it('the update path applies exclude_none, which is what makes omission mean "untouched"', () => {
    expect(BACKEND_SERVICE).toContain('update_data = req.model_dump(exclude_none=True)');
  });

  it('the create and update endpoints already existed and are OPERATOR-gated', () => {
    expect(BACKEND_ROUTE).toContain('@router.post("", response_model=BusinessCase, status_code=201)');
    expect(count(BACKEND_ROUTE, /@router\.post\(""/g)).toBe(1);
    expect(BACKEND_ROUTE).toContain('req: BusinessCaseCreate,');
    expect(BACKEND_ROUTE).toContain('@router.put("/{business_case_id}", response_model=BusinessCase)');
    expect(BACKEND_ROUTE).toContain('req: BusinessCaseUpdate,');
    expect(count(BACKEND_ROUTE, /require_role\(Role\.OPERATOR\)/g)).toBeGreaterThanOrEqual(3);
  });

  it('the offline mirror rebuilds the anchor sparsely, matching the wire and the item', () => {
    // `hydrate()` rebuilds field by field, so a field it forgets is silently absent. Pinned
    // as the same conditional-spread shape used on the wire rather than as a mention.
    expect(STORE).toContain("const scope = req.scope_use_case_id ?? base?.scope_use_case_id ?? '';");
    expect(count(STORE, /\.\.\.\(scope \? \{ scope_use_case_id: scope \} : \{\}\),/g)).toBe(1);
    // FOUR occurrences, each named, so the total is an accounting identity: the two reads in
    // the precedence line, the conditional spread, and the `HydrateInput` widening. A fifth
    // anywhere turns this red.
    expect(count(STORE, /scope_use_case_id/g)).toBe(5);
    // `Omit<..> &`, not a bare `&`. An intersection NARROWS a shared property, so the bare
    // form compiles into exactly the type it was meant to relax and tsc still rejects the
    // call — measured, not anticipated: it was written that way first and `tsc --noEmit`
    // returned TS2345 with `HydrateInput` substituted into the same message. Pinned on the
    // `Omit<...>` because that is the load-bearing half.
    expect(count(STORE, /Omit<BusinessCaseCreate, 'scope_use_case_id'> & \{ scope_use_case_id\?: string \| null \}/g)).toBe(1);
  });

  it('does NOT widen the request type to admit a null anchor', () => {
    // The tsc error this replaced was real: a stored `BusinessCase` (anchor `string | null`)
    // is spread into a `BusinessCaseCreate` position (anchor `string | undefined`) by the
    // local update fallback. The cheap fix — widen `BusinessCaseCreate` — would have made
    // `scope_use_case_id: null` a legal thing to SEND, which is the fabricated-join-key
    // shape this whole writer exists to avoid. Pinned so the cheap fix cannot come back.
    const iface = interfaceBody(CLIENT, 'BusinessCaseCreate');
    expect(iface).not.toContain('scope_use_case_id?: string | null;');
    expect(iface).toContain('scope_use_case_id?: string;');
  });
});

/**
 * The UI writer that makes `EvalRun.scope_use_case_id` real.
 *
 * WHY THIS GATE EXISTS. A validated field with a backend writer and NO frontend path that
 * sets it is never populated by the product, and a gate wired to it then reports a
 * confident zero forever. That general rule is the whole reason this file exists and it is
 * unaffected by the correction below.
 *
 * THE EXAMPLE THIS DOCBLOCK CITED HAS BEEN FIXED, so the cross-reference is corrected rather
 * than left pointing at a string that is no longer on the screen. These lines read: "it is
 * the recorded state of `BusinessCase.scope_use_case_id`, which
 * `components/govern/portfolio/UseCasePortfolio.tsx` renders as 'the backend writes
 * scope_use_case_id on a business case, but no frontend path sets it, so the field is never
 * populated by the product'". As of `65470b9a` that field HAS a frontend writer
 * (`components/business_cases/BusinessCaseDrawer.tsx`), and on 2026-11-29 that board's card
 * was re-pointed to a dated "1 of 7 attributed" with the superseded sentence recorded in its
 * tooltip - so the quoted string is no longer rendered anywhere and quoting it as current UI
 * text would send the next reader looking for it. The business case is now an example of
 * this rule being ACTED ON. This file pins the three things that would quietly put the
 * evaluation field into the state the rule warns about:
 *
 *   1. THE BODY MUST OMIT THE KEY when nothing was attributed - not send `null`, not send
 *      `''`. Asserted behaviourally against a stubbed `fetch`, so it tests the request that
 *      would actually go out rather than the source that builds it.
 *   2. THE SELECT MUST NOT RENDER ON A FAILED REGISTRY READ. An empty dropdown asserts
 *      "nobody has registered a use case" - a fact about the estate - on the strength of a
 *      failed read. Three branch heads, three states, each asserted as a whole construct.
 *   3. THE WIRE CONTRACT STAYS IN SYNC. `components/evaluation/types.ts`' own docstring
 *      requires it, and nothing else can see a rename on the other side.
 *
 * Source assertions run over `codeOnly(...)`, because a positive assertion over raw text is
 * satisfied by the comment that describes the line - the single most repeated defect in this
 * repo's gates.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { codeOnly } from './sourceText';

const read = (p: string) => readFileSync(resolve(__dirname, p), 'utf8');

/**
 * `codeOnly` for Python: triple-quoted blocks and whole-line `#` comments removed.
 *
 * NEEDED BECAUSE THIS GATE WENT RED ON ITS OWN DOCUMENTATION, which is the exact failure
 * this repo has recorded twice: a negative assertion over RAW source is satisfied by the
 * comment that explains the rule. `models/evaluations.py` argues at length that a
 * `scopeUseCaseId` spelling would be wrong — and writing that argument requires writing the
 * string — so `not.toContain('scopeUseCaseId')` failed against a file that does exactly
 * what the gate wants. Stripping comments is the shared `codeOnly` remedy, applied to the
 * other language.
 *
 * Conservative about `#` for the same reason `codeOnly` is about `//`: only a comment on
 * its own line is removed, because a trailing `#` cannot be told from one inside a string
 * literal without lexing, and over-stripping would silently delete real code from the text
 * a gate then asserts on.
 */
function pyCodeOnly(source: string): string {
  const withoutDocstrings = source.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '\n');
  return withoutDocstrings
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

const DETAIL_SRC = read('../components/evaluation/EvaluationDetail.tsx');
const DETAIL = codeOnly(DETAIL_SRC);
const TYPES = codeOnly(read('../components/evaluation/types.ts'));
const API = codeOnly(read('../components/evaluation/api.ts'));
const BACKEND_MODEL = pyCodeOnly(read('../../../backend/src/models/evaluations.py'));
const BACKEND_ROUTE = pyCodeOnly(read('../../../backend/src/api/routes/evaluations.py'));

const UC = 'uc-a1b2c3d4e5';

// ---------------------------------------------------------------------------
// 1. THE REQUEST BODY — behavioural, against a stubbed fetch
// ---------------------------------------------------------------------------

describe('startRun builds a sparse request body', () => {
  let calls: Array<{ url: string; init: RequestInit }>;

  beforeEach(() => {
    calls = [];
    // `authHeaders()` reads localStorage, which does not exist in vitest's default node
    // environment. Stubbed rather than worked around so the real code path runs.
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve({
        ok: true,
        status: 202,
        json: () => Promise.resolve({ runId: 'run-1' }),
      });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const sentBody = () => JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;

  it('omits scope_use_case_id entirely when no use case was chosen', async () => {
    const { evaluationApi } = await import('../components/evaluation/api');
    await evaluationApi.startRun('dep-1');
    const body = sentBody();
    expect(body).toEqual({ deployment_id: 'dep-1' });
    // `not.toHaveProperty` THROWS on an absent key rather than passing vacuously, unlike
    // `not.toBe(...)` which passes for `undefined`. The key must be ABSENT, because a
    // stored null is a different claim from an omitted attribute and becomes a hard
    // DynamoDB ValidationException once a GSI is keyed on it.
    expect(Object.keys(body)).not.toContain('scope_use_case_id');
  });

  it('sends scope_use_case_id when a use case was chosen', async () => {
    const { evaluationApi } = await import('../components/evaluation/api');
    await evaluationApi.startRun('dep-1', UC);
    expect(sentBody()).toEqual({ deployment_id: 'dep-1', scope_use_case_id: UC });
  });

  it.each(['', '   ', '\t'])('omits the key for the blank value %j', async (blank) => {
    const { evaluationApi } = await import('../components/evaluation/api');
    await evaluationApi.startRun('dep-1', blank);
    const body = sentBody();
    expect(Object.keys(body)).not.toContain('scope_use_case_id');
    expect(body).toEqual({ deployment_id: 'dep-1' });
  });

  it('never sends a null in the join key', async () => {
    const { evaluationApi } = await import('../components/evaluation/api');
    await evaluationApi.startRun('dep-1', undefined);
    expect(String(calls[0].init.body)).not.toContain('null');
  });

  it('posts to the runs endpoint', async () => {
    const { evaluationApi } = await import('../components/evaluation/api');
    await evaluationApi.startRun('dep-1', UC);
    expect(calls[0].url).toContain('/api/v1/evaluations/runs');
    expect(calls[0].init.method).toBe('POST');
  });
});

// ---------------------------------------------------------------------------
// 2. THE THREE REGISTRY STATES IN THE COMPONENT
// ---------------------------------------------------------------------------

describe('the attribution control distinguishes empty from unreadable', () => {
  it('renders the select ONLY when the registry read succeeded and returned rows', () => {
    expect(DETAIL).toContain('{useCasesLive && useCases.length > 0 && (');
  });

  it('has a distinct arm for a registry that answered and holds nothing', () => {
    expect(DETAIL).toContain('{useCasesLive && useCases.length === 0 && (');
    expect(DETAIL).toContain('no registered use cases');
  });

  it('has a distinct arm for a registry that could NOT be read', () => {
    // THE LOAD-BEARING ONE. Without it the select renders empty on a failed read, which
    // asserts that nobody has registered a use case.
    expect(DETAIL).toContain('{!useCasesLive && (');
    expect(DETAIL).toContain('use case registry unavailable');
  });

  it('gates all three arms on useCasesLive and nothing else', () => {
    // COUNTED, not asserted once: a single `toContain` is satisfied by any one arm, so a
    // deleted branch would pass. Two positive arms plus one negative arm, exactly.
    const positive = DETAIL.match(/\{useCasesLive &&/g) ?? [];
    const negative = DETAIL.match(/\{!useCasesLive &&/g) ?? [];
    expect(positive).toHaveLength(2);
    expect(negative).toHaveLength(1);
  });

  it('defaults to UNATTRIBUTED rather than preselecting a use case', () => {
    // A preselected first option would attribute every run to whatever the registry
    // happened to list first - a join nobody chose.
    expect(DETAIL).toContain("const [scopeUseCaseId, setScopeUseCaseId] = useState('');");
    expect(DETAIL).toContain('<option value="">');
  });

  it('starts useCasesLive FALSE, so the pre-read state is unreadable not empty', () => {
    expect(DETAIL).toContain('const [useCasesLive, setUseCasesLive] = useState(false);');
  });

  it('leaves useCasesLive false on a failed registry read', () => {
    // The catch arm must NOT set it true. Asserted as the whole statement.
    expect(DETAIL).toContain('setUseCasesLive(false);');
    const trueCalls = DETAIL.match(/setUseCasesLive\(true\)/g) ?? [];
    expect(trueCalls).toHaveLength(1); // only the success path
  });

  it('passes the chosen use case through to startRun', () => {
    // The whole expression, not the fragment `scopeUseCaseId` (which the state
    // declaration and the echo both also contain).
    const passThrough = DETAIL.match(/scopeUseCaseId \|\| undefined/g) ?? [];
    expect(passThrough).toHaveLength(1);
  });

  it('echoes the uc- anchor so the operator can confirm the join key', () => {
    expect(DETAIL).toContain('{scopeUseCaseId}');
  });

  it('populates the picker from the registry that mints uc- ids', () => {
    expect(DETAIL).toContain('prioritizationApi');
    expect(DETAIL).toContain('prioritizationApi\n      .list()');
    // NOT the portfolio endpoint, which reads the AWS fleet and is ~66s cold - RE-MEASURED 2026-11-30 at 14.6s cold on an estate of 55 runtimes; re-derive rather than quoting either figure.
    expect(DETAIL).not.toContain('useCasePortfolioApi');
  });
});

// ---------------------------------------------------------------------------
// 3. THE WIRE CONTRACT
// ---------------------------------------------------------------------------

describe('pyCodeOnly itself', () => {
  // THE GATE ON THE GATE. If the stripper returned '' every negative assertion below would
  // pass vacuously; if it returned the input unchanged, the comment-satisfies-assertion bug
  // it exists to fix would be back. Both directions are pinned, following the precedent in
  // `sourceText.ts`, whose own stripper is tested for exactly these two failures.
  it('removes a whole-line # comment but keeps the code', () => {
    const out = pyCodeOnly('# scopeUseCaseId is wrong\nx = 1\n');
    expect(out).not.toContain('scopeUseCaseId');
    expect(out).toContain('x = 1');
  });

  it('removes a docstring but keeps the code', () => {
    const out = pyCodeOnly('"""never spell it scopeUseCaseId."""\ny = 2\n');
    expect(out).not.toContain('scopeUseCaseId');
    expect(out).toContain('y = 2');
  });

  it('does not return empty or unchanged for the real backend model', () => {
    const raw = read('../../../backend/src/models/evaluations.py');
    expect(BACKEND_MODEL.length).toBeGreaterThan(200);
    expect(BACKEND_MODEL.length).toBeLessThan(raw.length);
    // And the code it must preserve really is still there.
    expect(BACKEND_MODEL).toContain('class EvalRun(RunSummary):');
  });
});

describe('the frontend and backend agree on the field name', () => {
  it('types.ts declares the field on RunSummary, snake_case and optional', () => {
    expect(TYPES).toContain('scope_use_case_id?: string;');
    // Exactly two declarations: one on RunSummary, one on StartRunRequest. A third would
    // mean a duplicate shape nobody is keeping in sync.
    //
    // RETITLED AND RE-REASONED 2026-11-30, COUNT DELIBERATELY UNCHANGED. It read "one on
    // EvalRun", and that placement WAS the defect: the server projects a stored run
    // through a pydantic field whitelist (`RunSummary.model_fields`), so a field declared
    // only on the subclass was stripped from `GET /evaluations/apps` - whose `lastRun`
    // and `history` are both typed `RunSummary`. The declaration MOVED to the base on
    // both sides rather than being added, which is why this stays 2 rather than becoming
    // 3.
    //
    // AND NOTE WHAT THE PIN COULD NOT SEE. A count cannot say WHICH class holds a
    // declaration, so this gate was green throughout the defect and the only wrong part
    // of it was its stated reason. The two assertions below are the placement check the
    // count cannot perform.
    const decls = TYPES.match(/scope_use_case_id\?: string;/g) ?? [];
    expect(decls).toHaveLength(2);

    const evalRunAt = TYPES.indexOf('export interface EvalRun extends RunSummary');
    const summaryAt = TYPES.indexOf('export interface RunSummary');
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    expect(evalRunAt).toBeGreaterThan(summaryAt);
    const summaryBody = TYPES.slice(summaryAt, evalRunAt);
    const evalRunBody = TYPES.slice(evalRunAt, TYPES.indexOf('\n}', evalRunAt));
    expect(summaryBody, 'RunSummary must carry the anchor, or the apps endpoints lose it')
      .toContain('scope_use_case_id?: string;');
    expect(
      evalRunBody,
      'EvalRun redeclares the anchor; it must be inherited from RunSummary so the backend '
      + 'field whitelist cannot strip it from the apps endpoints',
    ).not.toContain('scope_use_case_id?: string;');
  });

  it('declares a real request type rather than an inline literal', () => {
    expect(TYPES).toContain('export interface StartRunRequest');
    expect(API).toContain('const body: StartRunRequest = {');
  });

  it('the backend model spells it the same way on the run AND the create payload', () => {
    // snake_case breaks this module's camelCase convention deliberately - it is the
    // platform-wide join key. Both sides must break it the SAME way or the field silently
    // never arrives. Counted: RunSummary and RunCreateRequest.
    //
    // WAS "EvalRun and RunCreateRequest" until 2026-11-30. The declaration moved to the
    // base class so the route's `RunSummary.model_fields` whitelist stops stripping it
    // from `GET /evaluations/apps`; the count is unchanged because it MOVED rather than
    // being added.
    const decls = BACKEND_MODEL.match(/scope_use_case_id: ScopeUseCaseId/g) ?? [];
    expect(decls).toHaveLength(2);
    expect(BACKEND_MODEL).not.toContain('scopeUseCaseId');
    // The placement, which the count cannot see. `RunSummary` is declared before
    // `EvalRun`, so the first declaration must fall inside it.
    const summaryAt = BACKEND_MODEL.indexOf('class RunSummary(BaseModel):');
    const evalRunAt = BACKEND_MODEL.indexOf('class EvalRun(RunSummary):');
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    expect(evalRunAt).toBeGreaterThan(summaryAt);
    expect(
      BACKEND_MODEL.slice(summaryAt, evalRunAt),
      'RunSummary must declare the anchor, or the route whitelist strips it from /apps',
    ).toContain('scope_use_case_id: ScopeUseCaseId');
  });

  it('the backend route actually persists it on the run record', () => {
    // A create payload that accepts the field and a route that drops it would look exactly
    // like success from the UI: a 202 and a run id, with no attribution stored.
    expect(BACKEND_ROUTE).toContain('"scope_use_case_id": req.scope_use_case_id');
  });

  it('the route spreads it CONDITIONALLY, so an unattributed run stores no key', () => {
    expect(BACKEND_ROUTE).toContain(
      '**({"scope_use_case_id": req.scope_use_case_id} if req.scope_use_case_id else {})',
    );
  });
});

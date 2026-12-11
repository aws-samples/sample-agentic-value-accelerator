/**
 * The UI writer that makes `Deployment.scope_use_case_id` real.
 *
 * WHY THIS GATE EXISTS. A validated field with a backend writer and NO frontend path that
 * sets it is never populated by the product, and a gate wired to it then reports a
 * confident zero forever. That was the measured state of this field: `DeploymentCreate`,
 * `Deployment` and `DeploymentResponse` all declare it, and the two INBOUND ones validate
 * it (`backend/src/models/deployment.py:294/325/451` — re-grepped 2026-11-29; this line
 * said ":429" and said all three VALIDATE, which contradicted the "validates the anchor on
 * both INBOUND hops" case below in the same file and was read by a later reviewer as an
 * unvalidated-boundary defect), `DeploymentService.create_deployment`
 * carries it through verbatim, `_to_item` keeps it sparse, and the deploy route even
 * attributes the approval row off it — while `grep -rn "scope_use_case_id" frontend/src`
 * returned zero hits in `components/DeploymentCreate.tsx`. It WAS the same state
 * `components/govern/portfolio/UseCasePortfolio.tsx` rendered as a finding about
 * `BusinessCase.scope_use_case_id` - and that cross-reference went stale on 2026-11-29, so
 * it is corrected rather than left pointing at prose that no longer says it. That board no
 * longer reports the business case as never linked: `65470b9a` gave the field a frontend
 * writer in `components/business_cases/BusinessCaseDrawer.tsx`, the card now reads a dated
 * "1 of 7 attributed", and the card's tooltip records the superseded claim. Both anchors
 * therefore have UI writers now, which is what this suite and its business-case sibling
 * exist to keep true.
 *
 * THE THREE THINGS PINNED HERE, each of which would quietly put the field back in that
 * state:
 *
 *   1. THE POST BODY MUST OMIT THE KEY when nothing was chosen - not `null`, not `''`.
 *      Asserted by VALUE against a stubbed axios instance, so it tests the request that
 *      would actually go out rather than the source that builds it. `''` is not a cosmetic
 *      defect here: `normalize_scope_use_case_id` raises ValueError for anything that is
 *      not a `uc-` id, so a blank picker would 422 the whole deploy.
 *   2. THE SELECT MUST NOT RENDER ON A FAILED REGISTRY READ. An empty dropdown asserts
 *      "nobody has registered a use case" - a fact about the estate - on the strength of a
 *      failed read. Three branch heads, three states, COUNTED so a deleted branch cannot
 *      pass.
 *   3. THE WIRE CONTRACT STAYS IN SYNC, frontend type through backend model to the sparse
 *      write, because nothing else can see a rename on the other side.
 *
 * This suite has no jsdom and no RTL, so the component cannot be rendered. The rendering
 * half is therefore a source scan over `codeOnly(...)` - the same reach
 * `test_killswitch_disarm_is_accountable.test.ts` and the hub ratchet take - and the POST
 * half is behavioural through the real `deploymentCreatePayload` and the real
 * `deploymentsApi.create`.
 *
 * TWO TRAPS THIS FILE DELIBERATELY AVOIDS, both recorded in this repo as its commonest
 * gate defects:
 *
 *   * `not.toContain('scopeUseCaseId')` is UNUSABLE against the component, which
 *     legitimately holds that identifier as its React state name. The sibling gate
 *     `test_eval_run_use_case_attribution.test.ts` went red on exactly this. So the
 *     camelCase ban is asserted only where it applies (the Python models) and everything
 *     else COUNTS matches.
 *   * an assertion satisfied by a SIBLING occurrence of the same string elsewhere in the
 *     file is not an assertion. Every property that must hold in exactly one place is
 *     checked with `(SRC.match(/.../g) ?? []).length` and an exact count, never a single
 *     `toContain`.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { codeOnly } from './sourceText';
import type { DeploymentCreate as DeploymentCreateType } from '../types';

const read = (p: string) => readFileSync(resolve(__dirname, p), 'utf8');

/**
 * `codeOnly` for Python: triple-quoted blocks and whole-line `#` comments removed.
 *
 * Needed for the same reason the TypeScript one is: a negative assertion over RAW source
 * is satisfied by the comment that explains the rule, and `deployment.py` argues at length
 * about this exact field. Conservative about `#` for the same reason `codeOnly` is about
 * `//` - a trailing `#` cannot be told from one inside a string literal without lexing,
 * and over-stripping would silently delete real code from the text a gate asserts on.
 */
function pyCodeOnly(source: string): string {
  const withoutDocstrings = source.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '\n');
  return withoutDocstrings
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

const WIZARD_RAW = read('../components/DeploymentCreate.tsx');
const WIZARD = codeOnly(WIZARD_RAW);
const TYPES = codeOnly(read('../types/index.ts'));
const APP = codeOnly(read('../App.tsx'));
const BACKEND_MODEL = pyCodeOnly(read('../../../backend/src/models/deployment.py'));
const BACKEND_SERVICE = pyCodeOnly(read('../../../backend/src/services/deployment_service.py'));
const BACKEND_ROUTE = pyCodeOnly(read('../../../backend/src/api/routes/deployments.py'));

/** A well-formed anchor: `uc-` + exactly 10 lowercase hex, which is all the validator takes. */
const UC = 'uc-0123456789';

const count = (source: string, re: RegExp) => (source.match(re) ?? []).length;

// ---------------------------------------------------------------------------
// 1. THE REQUEST BODY — behavioural, by value, against a stubbed axios instance
// ---------------------------------------------------------------------------

/** Captured `client.post` calls: [url, body]. */
const posts: Array<[string, unknown]> = [];

vi.mock('axios', () => {
  const instance = {
    post: (url: string, body: unknown) => {
      posts.push([url, body]);
      return Promise.resolve({ data: { deployment_id: 'dep-1' } });
    },
    get: () => Promise.resolve({ data: [] }),
    put: () => Promise.resolve({ data: {} }),
    delete: () => Promise.resolve({ data: {} }),
    patch: () => Promise.resolve({ data: {} }),
    interceptors: { request: { use: () => 0 }, response: { use: () => 0 } },
    defaults: { headers: { common: {} } },
  };
  return { default: { create: () => instance, ...instance }, AxiosError: class extends Error {} };
});

const { deploymentsApi } = await import('../api/client');
const { deploymentCreatePayload } = await import('../components/DeploymentCreate');

/**
 * A minimal but REAL wizard form: every field `useState<DeploymentCreateType>` starts with.
 * Deliberately carries no account id, no ARN and no path.
 */
const FORM: DeploymentCreateType = {
  deployment_name: 'my-agent-deployment',
  template_id: 'foundation-stack',
  iac_type: 'terraform',
  framework_id: '',
  aws_region: 'us-east-1',
  parameters: {},
};

beforeEach(() => {
  posts.length = 0;
});

const sentBody = () => {
  const call = posts[posts.length - 1];
  expect(call, 'no POST was captured — the axios mock is not wired').toBeTruthy();
  return call[1] as Record<string, unknown>;
};

describe('the deploy POST body is sparse in the scope anchor', () => {
  it('OMITS scope_use_case_id entirely when no use case was chosen', async () => {
    await deploymentsApi.create(deploymentCreatePayload(FORM, ''));
    const body = sentBody();
    // THE CENTRAL PROPERTY. `Object.keys(...)` with `not.toContain` THROWS on an absent
    // key rather than passing vacuously, unlike `not.toBe(undefined)`. The key must be
    // ABSENT: the backend validator raises ValueError on a non-`uc-` string, so a `''`
    // would 422 the whole deploy, and a stored null is a different claim from an omitted
    // attribute (it becomes a hard ValidationException once a GSI is keyed on it).
    expect(Object.keys(body)).not.toContain('scope_use_case_id');
    expect(body).toEqual(FORM);
  });

  it('CARRIES scope_use_case_id when a use case was chosen', async () => {
    await deploymentsApi.create(deploymentCreatePayload(FORM, UC));
    expect(sentBody()).toEqual({ ...FORM, scope_use_case_id: UC });
    expect(sentBody().scope_use_case_id).toBe(UC);
  });

  it.each(['', '   ', '\t', '\n'])('omits the key for the blank value %j', async (blank) => {
    await deploymentsApi.create(deploymentCreatePayload(FORM, blank));
    const body = sentBody();
    expect(Object.keys(body)).not.toContain('scope_use_case_id');
    expect(body).toEqual(FORM);
  });

  it('never sends a null, and never sends the key at all, when unattributed', async () => {
    await deploymentsApi.create(deploymentCreatePayload(FORM, ''));
    const wire = JSON.stringify(sentBody());
    expect(wire).not.toContain('scope_use_case_id');
    expect(wire).not.toContain('null');
  });

  it('trims the chosen id rather than sending surrounding whitespace', async () => {
    await deploymentsApi.create(deploymentCreatePayload(FORM, `  ${UC}  `));
    expect(sentBody().scope_use_case_id).toBe(UC);
  });

  it('does not MUTATE the wizard form, so `form` never acquires the key', async () => {
    // If the payload builder wrote into `form`, the key would survive into the NEXT
    // deploy's state and "Deploy Another" could not clear it.
    deploymentCreatePayload(FORM, UC);
    expect(Object.keys(FORM)).not.toContain('scope_use_case_id');
  });

  it('posts to the existing deployments endpoint — no new endpoint was added', async () => {
    await deploymentsApi.create(deploymentCreatePayload(FORM, UC));
    expect(posts[posts.length - 1][0]).toBe('/api/v1/deployments');
  });
});

// ---------------------------------------------------------------------------
// 2. THE THREE REGISTRY STATES IN THE WIZARD
// ---------------------------------------------------------------------------

describe('the attribution control distinguishes empty from unreadable', () => {
  it('renders the select ONLY when the registry read succeeded and returned rows', () => {
    expect(WIZARD).toContain('{useCasesLive && useCases.length > 0 && (');
  });

  it('has a distinct arm for a registry that answered and holds nothing', () => {
    expect(WIZARD).toContain('{useCasesLive && useCases.length === 0 && (');
    expect(WIZARD).toContain('no registered use cases');
  });

  it('has a distinct arm for a registry that could NOT be read', () => {
    // THE LOAD-BEARING ONE. Without it the select renders empty on a failed read, which
    // asserts that nobody has registered a use case.
    expect(WIZARD).toContain('{!useCasesLive && (');
    expect(WIZARD).toContain('use case registry unavailable');
  });

  it('gates all three arms on useCasesLive and nothing else', () => {
    // COUNTED, not asserted once: a single `toContain` is satisfied by any ONE arm, so a
    // deleted branch — or a select rendered unconditionally — would pass. Two positive
    // arms plus one negative arm, exactly.
    expect(count(WIZARD, /\{useCasesLive &&/g)).toBe(2);
    expect(count(WIZARD, /\{!useCasesLive &&/g)).toBe(1);
  });

  it('renders exactly one select for the anchor, inside the live-and-nonempty arm', () => {
    // The anchor's `aria-label` is the identity of that control. Exactly one, so the
    // select cannot also exist outside the guarded arm.
    expect(
      count(WIZARD, /aria-label="Attribute this deployment to a registered use case"/g),
    ).toBe(1);
  });

  it('surfaces the read failure as a title rather than swallowing it', () => {
    expect(count(WIZARD, /title=\{useCasesError \?\? undefined\}/g)).toBe(1);
  });

  it('starts useCasesLive FALSE, so the pre-read state is unreadable not empty', () => {
    expect(WIZARD).toContain('const [useCasesLive, setUseCasesLive] = useState(false);');
  });

  it('leaves useCasesLive false on a failed registry read', () => {
    expect(WIZARD).toContain('setUseCasesLive(false);');
    expect(count(WIZARD, /setUseCasesLive\(true\)/g)).toBe(1); // only the success path
  });

  it('defaults to UNATTRIBUTED rather than preselecting a use case', () => {
    // A preselected first option would attribute every deploy to whatever the registry
    // happened to list first — a join nobody chose.
    expect(WIZARD).toContain("const [scopeUseCaseId, setScopeUseCaseId] = useState('');");
    // Counted on the WHOLE option, not on `<option value="">`: the Framework select in the
    // same step legitimately carries `<option value="">Default</option>`, so the bare form
    // is satisfied by a sibling control and measured 2 when first written.
    expect(
      count(WIZARD, /<option value="">No use case — this deployment will not count as gate evidence<\/option>/g),
    ).toBe(1);
    // And it is the FIRST option of the anchor's select, so it is the default. The closing
    // tag has to be searched FROM the anchor: a bare `indexOf('</select>')` finds the
    // Deployment Type select's close, which sits earlier in the file, and the slice comes
    // back EMPTY — which is how this assertion passed on nothing when first written.
    const anchorAt = WIZARD.indexOf('aria-label="Attribute this deployment to a registered use case"');
    expect(anchorAt).toBeGreaterThan(-1);
    const sel = WIZARD.slice(anchorAt, WIZARD.indexOf('</select>', anchorAt));
    expect(sel.length).toBeGreaterThan(80);
    expect(sel.indexOf('<option value="">')).toBeGreaterThan(-1);
    expect(sel.indexOf('<option value="">')).toBeLessThan(sel.indexOf('{uc.name}'));
  });

  it('states the CONSEQUENCE on the unattributed option, not just its absence', () => {
    expect(WIZARD).toContain('this deployment will not count as gate evidence');
  });

  it('captions with a SPAN, never a label pointing at the conditional select', () => {
    // A `<label htmlFor="deploy-scope-uc">` would dangle in two of the three states — a
    // screen reader announces it as a label with no field.
    expect(WIZARD).toContain('<span className="label">Attribute this deployment to</span>');
    expect(count(WIZARD, /htmlFor=/g)).toBe(0);
  });

  it('echoes the uc- anchor in a code element so the join key is confirmable', () => {
    // Counted on the whole construct: the bare identifier `scopeUseCaseId` also appears in
    // the state declaration, the select's value, the payload call and the guard.
    expect(count(WIZARD, /<code [^>]*>\{scopeUseCaseId\}<\/code>/g)).toBe(1);
  });

  it('populates the picker from the registry that mints uc- ids', () => {
    expect(WIZARD).toContain('prioritizationApi');
    expect(count(WIZARD, /prioritizationApi\s*\n?\s*\.list\(\)/g)).toBe(1);
    // NOT the portfolio endpoint, which reads the AWS fleet and is ~66s cold - RE-MEASURED 2026-11-30 at 14.6s cold on an estate of 55 runtimes; re-derive rather than quoting either figure.
    expect(WIZARD).not.toContain('useCasePortfolioApi');
  });
});

// ---------------------------------------------------------------------------
// 3. THE SPARSE WRITE LIVES IN THE PAYLOAD, NOT IN THE FORM STATE
// ---------------------------------------------------------------------------

describe('the wizard never carries the anchor in its form state', () => {
  it('mentions scope_use_case_id in exactly ONE place: the conditional spread', () => {
    // THE MUTATION THIS KILLS: adding `scope_use_case_id: ''` to the `useState` initialiser
    // and posting `form` verbatim. That is the defect this writer exists to avoid, and it
    // is invisible to any assertion that merely checks the field is mentioned somewhere.
    //
    // DISCLOSED LIMIT: `codeOnly` strips block comments and whole-line `//` comments, but
    // deliberately NOT a TRAILING `//` (it cannot be told from one inside a URL literal
    // without lexing). So documenting this field in a trailing comment turns this red. The
    // fix is to move the note onto its own line, never to raise the ceiling — a ceiling
    // that drifts upward is how the repo's prose gates stopped counting.
    expect(count(WIZARD, /scope_use_case_id/g)).toBe(1);
    expect(count(WIZARD, /\.\.\.\(scope \? \{ scope_use_case_id: scope \} : \{\}\)/g)).toBe(1);
  });

  it('posts the payload builder, never the raw form', () => {
    expect(count(WIZARD, /deploymentsApi\.create\(deploymentCreatePayload\(form, scopeUseCaseId\)\)/g)).toBe(1);
    expect(count(WIZARD, /deploymentsApi\.create\(form\)/g)).toBe(0);
  });

  it('resets the chosen use case in the Deploy Another handler', () => {
    // The anchor lives outside `form`, so the reset that already clears `form` has to clear
    // it too — otherwise the previous deploy's attribution is silently credited to the next
    // one. Asserted as one call, in the same handler that resets the form.
    expect(count(WIZARD, /setScopeUseCaseId\(''\)/g)).toBe(1);
    const handler = WIZARD.slice(
      WIZARD.indexOf('setSuccessResult(null); setStep(0);'),
      WIZARD.indexOf('>Deploy Another<'),
    );
    expect(handler.length).toBeGreaterThan(40);
    expect(handler).toContain("setScopeUseCaseId('')");
    expect(handler).toContain("setForm({deployment_name:''");
  });
});

// ---------------------------------------------------------------------------
// 4. THE ROUTE — the component under test is the one the route actually mounts
// ---------------------------------------------------------------------------

describe('the edited component is the one /deployments/create renders', () => {
  it('App.tsx routes /deployments/create to DeploymentCreate', () => {
    expect(APP).toContain('<Route path="/deployments/create" element={<DeploymentCreate />} />');
    expect(APP).toContain("import DeploymentCreate from './components/DeploymentCreate';");
  });
});

// ---------------------------------------------------------------------------
// 5. THE WIRE CONTRACT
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

  it('does not return empty or unchanged for the real deployment model', () => {
    const raw = read('../../../backend/src/models/deployment.py');
    expect(BACKEND_MODEL.length).toBeGreaterThan(200);
    expect(BACKEND_MODEL.length).toBeLessThan(raw.length);
    expect(BACKEND_MODEL).toContain('def normalize_scope_use_case_id');
  });
});

describe('the frontend and backend agree on the field', () => {
  it('types.ts declares it on DeploymentCreate, snake_case and optional', () => {
    const iface = TYPES.slice(
      TYPES.indexOf('export interface DeploymentCreate {'),
      TYPES.indexOf('export interface Deployment {'),
    );
    expect(iface.length).toBeGreaterThan(100);
    expect(iface).toContain('scope_use_case_id?: string;');
    // Exactly one declaration in the whole file: a second would mean a duplicate shape
    // nobody is keeping in sync, and `Deployment` reads the field off the response type.
    expect(count(TYPES, /scope_use_case_id\?: string;/g)).toBe(1);
  });

  it('the backend declares it on the create payload, the record AND the response', () => {
    // Three, counted. Two would mean one of the three hops drops it — which looks exactly
    // like success from the UI: a 201 and a deployment id, with no attribution stored.
    expect(count(BACKEND_MODEL, /scope_use_case_id: Optional\[str\] = None/g)).toBe(3);
    // snake_case breaks no convention here, but the camelCase spelling would silently never
    // arrive. Safe to assert on this file: it holds zero occurrences today, and a future
    // docstring arguing the point is stripped by pyCodeOnly.
    expect(BACKEND_MODEL).not.toContain('scopeUseCaseId');
  });

  it('validates the anchor on both INBOUND hops', () => {
    // TWO, not three, and the difference is measured rather than assumed. `DeploymentCreate`
    // (:296) and `Deployment` (:335) each validate on the way in; `DeploymentResponse`
    // (:451) declares the field with NO validator, because it is an outbound echo of a
    // value that already passed the inbound validator twice. Pinned at 2 so a deleted
    // inbound validator is red, and so this asymmetry is a stated decision rather than
    // something a reader has to re-derive.
    //
    // RE-ASKED AND UPHELD 2026-11-29, after this count went red for an added third
    // validator. The decision now also lives in Python, where the reader who would add one
    // actually is: a comment on the field itself plus
    // `backend/tests/test_deployment_scope_link.py::
    // test_the_response_model_echoes_rather_than_revalidating` (the echo) and
    // `::test_but_the_inbound_hops_refuse_every_one_of_them` (what makes the echo safe).
    // Keep the three in step; a cross-language source-text count is a poor sole home for a
    // design decision, because it reports in the wrong language at the wrong moment.
    expect(count(BACKEND_MODEL, /@field_validator\("scope_use_case_id", mode="before"\)/g)).toBe(2);
    expect(count(BACKEND_MODEL, /return normalize_scope_use_case_id\(v\)/g)).toBe(2);
    expect(BACKEND_MODEL).toContain('def normalize_scope_use_case_id');
    // The validator is the reason a writer must OMIT rather than blank the key.
    expect(BACKEND_MODEL).toContain(
      'raise ValueError("scope_use_case_id must be a uc- id string, or omitted")',
    );
  });

  it('the service carries it through to the stored record', () => {
    expect(BACKEND_SERVICE).toContain('scope_use_case_id=req.scope_use_case_id');
  });

  it('the stored item stays SPARSE, so an unattributed deploy writes no attribute', () => {
    // This is the far end of the same property the POST body has. A NULL here reads as a
    // value rather than as "no attribution".
    expect(BACKEND_SERVICE).toContain('if not item.get("scope_use_case_id"):');
    expect(BACKEND_SERVICE).toContain('item.pop("scope_use_case_id", None)');
  });

  it('the create endpoint already existed and is still the only POST ""', () => {
    expect(BACKEND_ROUTE).toContain('@router.post("", status_code=201, response_model=DeploymentResponse)');
    expect(count(BACKEND_ROUTE, /@router\.post\(""/g)).toBe(1);
    expect(BACKEND_ROUTE).toContain('def create_deployment(');
    expect(BACKEND_ROUTE).toContain('req: DeploymentCreate,');
  });

  it('the deploy decision is attributed off the STORED record, not the request', () => {
    expect(BACKEND_ROUTE).toContain('scope_use_case_id=deployment.scope_use_case_id');
  });
});

/**
 * WHICH GOVERN SURFACES OFFER AN ACT, AND WHETHER THEY KNOW WHO MAY TAKE IT.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS PINS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Operator direction, 2026-11-11: AVA Govern is becoming an AI control plane, and the
 * platform has three roles — admin, operator, read-only — so Govern must express "whom can
 * do what in the platform and take action".
 *
 * The BACKEND side of that is already pinned by `backend/tests/
 * test_govern_rbac_write_coverage.py`: all 111 Govern write endpoints carry
 * `require_role(...)`, none at a level that fails to separate the three roles. This file
 * pins the UI side,
 * which is a DIFFERENT property: the server refusing an act and the surface SAYING SO
 * BEFORE THE CLICK are not the same thing, and only the first was true. A read-only user
 * discovered their permissions by being refused.
 *
 * Three assertions, in increasing order of what they would have caught:
 *
 *   1. `ROLE` in `rbacGate.ts` equals `Role` in `backend/src/core/rbac.py`. The frontend
 *      copy is a transcription of a Python IntEnum; nothing but a gate stops the two
 *      drifting, and the whole comparison rests on VIEWER < OPERATOR < ADMIN.
 *
 *   2. Every Govern component that issues a write call is either role-aware or NAMED in
 *      `ROLE_UNAWARE` below. That list is the honest remaining debt, pinned by exact
 *      membership and length so shrinking the gate shows up as a diff against an
 *      assertion rather than as a green test.
 *
 *   3. **A component that DOES gate must gate at the level the server actually requires.**
 *      This is the one worth having. A UI that disables a control at OPERATOR when the
 *      server wants ADMIN tells an operator they may act and then refuses them — strictly
 *      worse than no gate, because it is confidently wrong. It is also the mistake that
 *      inspection cannot catch: `evals/automation-apply` and `models/gate-thresholds` are
 *      ADMIN, not the OPERATOR their blast radius suggests.
 *
 * ── BOTH POPULATIONS ARE DERIVED ─────────────────────────────────────────────────────────
 * No list here enumerates "the endpoints that need a role" or "the components that write".
 * This repo has 29 recorded instances of a hand-kept gate list summed over itself, so:
 *
 *   - write-capable client methods are read out of `api/client.ts` (the methods whose
 *     bodies call `client.post/put/patch/delete`), each carrying the URL it posts to;
 *   - the required role per URL is read out of `backend/src/api/routes/*.py` — the
 *     `APIRouter(prefix=...)`, the `@router.post(...)` path, and the `require_role(Role.X)`
 *     in the handler signature;
 *   - the components are a filesystem walk of `components/govern/**`.
 *
 * So adding a new act surface enrols it automatically, and changing a server-side level
 * breaks the UI assertion rather than silently diverging from it.
 *
 * ── WHY A QUALIFIED CALL ─────────────────────────────────────────────────────────────────
 * The call-site pattern requires the api OBJECT: `governModelsApi.delete(...)`. A bare
 * `.delete(`/`.create(`/`.update(` collides with ordinary JavaScript — `searchParams
 * .delete('tab')`, `Map.delete`, `Set.delete` — and the unqualified form reported 46
 * write-capable components when the real number was 27, most of the extras being URL
 * bookkeeping.
 *
 * ── WHAT THIS DOES NOT CLAIM ─────────────────────────────────────────────────────────────
 * None of this is a security boundary; see the note in `rbacGate.ts`. A green run here
 * means the affordance matches the server's policy, not that the browser enforces it.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

import { describe, expect, it } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const FRONTEND_SRC = resolve(__dirname, '..');
const GOVERN = join(FRONTEND_SRC, 'components', 'govern');
// No `CLIENT` constant: the write clients are WALKED (see `WRITE_MODULES`), because
// reading `api/client.ts` alone missed eleven more modules that can issue a write.
const BACKEND_ROUTES = resolve(FRONTEND_SRC, '..', '..', 'backend', 'src', 'api', 'routes');
const RBAC_PY = resolve(FRONTEND_SRC, '..', '..', 'backend', 'src', 'core', 'rbac.py');
const RBAC_GATE_TS = join(GOVERN, 'rbacGate.ts');

const read = (p: string) => readFileSync(p, 'utf8');

function walk(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full, ext));
    else if (entry.endsWith(ext)) out.push(full);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// The write-capable client methods, and the URL each one writes to.
// ─────────────────────────────────────────────────────────────────────────────────────────

export interface Writer {
  /** The exported api object, e.g. `governModelsApi`. */
  object: string;
  method: string;
  verb: string;
  /** Path with `/api/v1` stripped and every interpolation collapsed to `*`. */
  path: string;
}

/**
 * Attribute each `client.post("...")` in `client.ts` to its enclosing api OBJECT and
 * method by walking BACKWARD to the nearest preceding declaration of each.
 *
 * Backward attribution rather than a forward body parse: the methods use several shapes
 * (`name: async (x) => (await client.post(...))`, a braced body, a destructured arg list
 * spanning lines) and a forward matcher that handles all of them is a regex nobody can
 * verify. The nearest preceding `name: (` before a write call is the method that performs
 * it in every shape present.
 *
 * ── THE KEY IS `object.method`, AND KEYING ON THE METHOD ALONE WAS WRONG ────────────────
 * `client.ts` exports 100 api objects and the write-capable method names collide heavily
 * across them — `create`, `update`, `delete`, `refresh`, `resolve`, `seed`, `promote`. A
 * method-only index therefore resolved every `somethingApi.create(` to whichever `create`
 * it happened to index first. Measured consequence while writing this gate:
 * `approvals/ModelApprovalPanel.tsx` was reported as calling
 * `POST /govern/sr26/mappings` (OPERATOR) when what it really calls is
 * `approvalRequestsApi.approve` and `approvalRequestsApi.create`. The required LEVEL is
 * what this file grades a surface against, so a mis-attributed endpoint is a wrong level,
 * which is the exact failure the level assertion exists to catch.
 */
export function writerIndex(modules: { file: string; source: string }[]): Map<string, Writer> {
  const writers = new Map<string, Writer>();
  for (const { source } of modules) {
    const src = codeOnly(source);

    // Module-level string consts, so a `${BASE}/kill` template resolves to a real path
    // instead of collapsing to `*` and matching no endpoint.
    const consts = new Map<string, string>();
    for (const m of src.matchAll(/^const (\w+)\s*=\s*(["'`])([^"'`]*)\2\s*;/gm)) {
      consts.set(m[1], m[3]);
    }
    const expand = (raw: string) =>
      raw.replace(/\$\{(\w+)\}/g, (whole, name) => consts.get(name) ?? whole);

    const collect = (re: RegExp) => {
      const out: { name: string; at: number }[] = [];
      for (const m of src.matchAll(re)) out.push({ name: m[1], at: m.index ?? 0 });
      return out;
    };
    const methods = collect(/^\s{0,8}(\w+):\s*(?:async\s*)?\(/gm);
    const objects = collect(/^export const (\w+)\s*=/gm);

    // TWO call shapes, because the app has two. `client.post("<url>", ...)` in
    // `api/client.ts` and friends, and a local `req<T>('post', `<url>`, body)` helper in
    // `components/approvals/api.ts`. A one-shape matcher found 91 writers and silently
    // missed every approval-request act, including the approve button that sits on the
    // model Approval Pipeline — the surface this gate most needed to grade.
    const calls: { verb: string; raw: string; at: number }[] = [];
    // THE GENERIC TYPE ARGUMENT IS OPTIONAL, and omitting it from this pattern hid 52 write
    // calls. `client.post<ProjectResponse>("/api/v1/...", data)` is the dominant shape in
    // `api/client.ts`; the bare `client.post("...")` form is the minority. Found while
    // verifying a peer's challenge that `FleetOverview.tsx` might have acquired a write —
    // the check reported two of its calls "unclassified", and chasing those two found the
    // hole. The census this file publishes was itself incomplete until this line.
    for (const m of src.matchAll(
      /client\.(post|put|patch|delete)(?:<[^(;{}]{0,160}>)?\(\s*(["'`])([^"'`]+)\2/g,
    )) {
      calls.push({ verb: m[1], raw: m[3], at: m.index ?? 0 });
    }
    // THE PATH PREFIX CAN LIVE IN THE HELPER, NOT AT THE CALL SITE.
    // `components/agents/api.ts` declares `const PREFIX = '/api/v1/agents'` and its `req`
    // builds `url: ${PREFIX}${path}`, so the call sites carry only the tail. Without this,
    // `req('delete', `/${id}`)` resolved to `/*` and matched no route.
    const helperPrefix = (() => {
      const t = src.match(/url:\s*`\$\{(\w+)\}\$\{\w+\}`/);
      return t ? consts.get(t[1]) ?? '' : '';
    })();
    for (const m of src.matchAll(
      // `([^"'`]*)` — ZERO or more. `register: (r) => req('post', '', r)` posts to the
      // collection root with an EMPTY path, and requiring one character made the single
      // most interesting write in that module invisible: creating an agent registry record.
      /\w+(?:<[^>]*>)?\(\s*(["'])(post|put|patch|delete)\1\s*,\s*(?:(["'`])([^"'`]*)\3|(\w+))\s*[,)]/g,
    )) {
      // The path may be a BARE CONST, not a literal: `req<T>('post', R, body)` where
      // `const R = '/api/v1/approval-requests'`. Requiring a quote here hid
      // `approvalRequestsApi.create` — the one OPERATOR endpoint on the model Approval
      // Pipeline — so the panel read as ADMIN-only and the correct OPERATOR gate on its
      // "open a request" control looked like an invented level.
      const literal = m[4];
      const viaConst = m[5] ? consts.get(m[5]) : undefined;
      const raw = literal ?? viaConst;
      if (raw === undefined) continue;
      calls.push({ verb: m[2], raw: helperPrefix + raw, at: m.index ?? 0 });
    }

    for (const call of calls) {
      const method = [...methods].reverse().find((d) => d.at < call.at);
      const object = [...objects].reverse().find((d) => d.at < call.at);
      if (!method || !object) continue;
      const key = `${object.name}.${method.name}`;
      // First write wins: a method's own first call is the one it is named for.
      if (writers.has(key)) continue;
      writers.set(key, {
        object: object.name,
        method: method.name,
        verb: call.verb.toUpperCase(),
        path: normaliseTsPath(expand(call.raw)),
      });
    }
  }
  return writers;
}

export function normaliseTsPath(url: string): string {
  return url
    .replace(/^\/api\/v1/, '')
    .replace(/\$\{[^}]*\}/g, '*')
    .replace(/\?.*$/, '')
    .replace(/\/+$/, '');
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// The role each write endpoint requires, from the backend route modules.
// ─────────────────────────────────────────────────────────────────────────────────────────

export function requiredRoleByPath(routeFiles: { name: string; source: string }[]): Map<string, string> {
  const byPath = new Map<string, string>();
  for (const { source } of routeFiles) {
    const prefixMatch = source.match(/APIRouter\((?:[^)]*?)prefix\s*=\s*["']([^"']+)["']/s);
    const prefix = prefixMatch ? prefixMatch[1] : '';
    const decoRe = /@router\.(post|put|patch|delete)\(\s*(["'])([^"']*)\2/g;
    for (let m = decoRe.exec(source); m !== null; m = decoRe.exec(source)) {
      // The handler signature runs from the decorator to the first line that closes it
      // with `):` at zero indent — enough to see `require_role(Role.X)` in the defaults.
      const after = source.slice(m.index, m.index + 3000);
      const sigEnd = after.search(/^\)\s*(?:->[^:]*)?:/m);
      // WHOLE-LINE `#` COMMENTS ARE STRIPPED, and without that this parser was WRONG on a
      // live endpoint. `request_subscription` in `govern_marketplace.py` is
      // `require_role(Role.OPERATOR)`, but its comment explains the 2026-11-11 raise by
      // QUOTING the defect — "`require_role(Role.VIEWER)` is `user_role < 0`" — so the first
      // match in the signature was the comment and the endpoint read as VIEWER. `censusActs`
      // then dropped it from `required` (VIEWER is excluded because it separates no roles),
      // so `MarketplaceLanding` passed the level assertion on its DELETE alone and a
      // component calling only `requestSubscription` would have been graded as needing no
      // role at all. This repo's oldest source-gate trap — an assertion satisfied by the
      // comment describing the line — in a parser, where it fails silently instead of
      // loudly. Found 2026-11-12 by an independently written parser hitting the same rock.
      // Whole-line only: a trailing `#` cannot be told from one inside a `description=`
      // string without lexing, and over-stripping would delete the default itself.
      const sigRaw = sigEnd === -1 ? after.slice(0, 1200) : after.slice(0, sigEnd);
      const sig = sigRaw.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
      const role = sig.match(/require_role\(\s*Role\.(\w+)\s*\)/);
      // TWO MECHANISMS. `core/rbac.py::require_role(Role.X)` compares an IntEnum level;
      // `core/security.py::require_admin` checks Cognito GROUP membership, and 13 of
      // `multicloud.py`'s writes use that one. Reading only the first reported those 13 as
      // UNGUARDED — a false finding I was one step from acting on. They agree on who is an
      // admin because `ADMIN_GROUP === 'admin'` is the same group `rbac.py` maps to
      // `Role.ADMIN`; `backend/tests/test_govern_rbac_write_coverage.py::
      // test_the_two_admin_checks_agree` asserts that equivalence rather than assuming it.
      const groupAdmin = /Depends\(\s*require_admin(_dev)?\s*\)/.test(sig);
      const path = normalisePyPath(prefix + m[3]);
      if (role) byPath.set(path, role[1]);
      else if (groupAdmin) byPath.set(path, 'ADMIN');
      else if (!byPath.has(path)) byPath.set(path, 'UNGUARDED');
    }
  }
  return byPath;
}

export function normalisePyPath(path: string): string {
  // `/api/v1` is stripped from the Python side too. One router spells its prefix with the
  // mount point already in it (`multicloud.py`), so without this its 13 write endpoints
  // match no client method and 11 `multicloudApi` call sites resolve to nothing — which is
  // how this gate found that the BACKEND gate had excluded that module from its population
  // for its entire life.
  return path
    .replace(/^\/api\/v\d+/, '')
    .replace(/\{[^}]*\}/g, '*')
    .replace(/\/+$/, '');
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// Which components write, and which know the caller's role.
// ─────────────────────────────────────────────────────────────────────────────────────────

export interface ComponentActs {
  /** Path relative to `components/govern`, POSIX separators. */
  file: string;
  /** Qualified write calls found, e.g. `governModelsApi.modelDenyApply`. */
  calls: string[];
  /** Distinct roles the server requires across those calls, VIEWER excluded. */
  required: string[];
  /** Write endpoints this surface reaches that declare NO role at all. */
  unguarded: string[];
  /** Role names passed to `roleGate(...)` in this file. */
  gated: string[];
  /** Which role mechanism(s) this surface uses: `roleGate`, `roleLevel`, `can_deploy`. */
  signals: string[];
  roleAware: boolean;
}

const ROLE_ORDER = ['VIEWER', 'OPERATOR', 'ADMIN'];

/**
 * The census. Pure, so the detector itself can be fired at a synthetic offender — a check
 * that has only ever run against clean input is not known to refuse anything, which is how
 * this repo shipped a secret scanner whose self-test iterated its own fixture list.
 */
export function censusActs(
  files: { file: string; source: string }[],
  writers: Map<string, Writer>,
  roleByPath: Map<string, string>,
  roleAwareModules: Set<string> = new Set(),
): ComponentActs[] {
  const rows: ComponentActs[] = [];
  for (const { file, source } of files) {
    const code = codeOnly(source);
    const calls = new Set<string>();
    const required = new Set<string>();
    const unguarded = new Set<string>();
    for (const [key, writer] of writers) {
      // Both halves must agree: the api object AND the method. See the note on
      // `writerIndex` for what keying on the method alone attributed to whom.
      const re = new RegExp(`\\b${writer.object}\\.${writer.method}\\s*\\(`, 'g');
      if (!re.test(code)) continue;
      calls.add(key);
      // NOT restricted to the `/govern/` prefix. A Govern surface's act is an act whoever
      // owns the router: the model Approval Pipeline's approve button posts to
      // `/approval-requests/*/approve` (ADMIN), and a prefix filter excused it from this
      // whole gate while it sat on a Govern screen.
      const role = roleByPath.get(writer.path);
      // VIEWER is excluded on purpose: `require_role(Role.VIEWER)` is `user_role < 0`,
      // never true for any of the three roles, so it draws no line a UI could render and
      // there is no affordance to gate. It is NOT open to anyone — `_extract_role` 401s an
      // unauthenticated caller first — so this exclusion is "no role DISTINCTION here",
      // not "no protection here". The backend gate asserts no MUTATING Govern endpoint
      // sits at this level.
      if (role === 'UNGUARDED') unguarded.add(`${writer.verb} ${writer.path}`);
      else if (role && role !== 'VIEWER') required.add(role);
    }
    if (calls.size === 0) continue;
    const gated = [...new Set([...code.matchAll(/roleGate\([^)]*?['"](VIEWER|OPERATOR|ADMIN)['"]/gs)].map((m) => m[1]))];
    // Awareness can arrive through a derive, so the import graph counts as well as the
    // file's own text. `writes/ModelDecommissionDrawer.tsx` reads the role itself but
    // computes its blockers in `modelWriteDerive.ts`; a detector that only looked for
    // `roleGate(` called it debt, which would have put two already-gated surfaces on a
    // list of surfaces to fix.
    const imports = [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(
      (m) => m[1].split('/').pop() ?? '',
    );
    // A THIRD mechanism exists and it is not a mistake: `/users/me` publishes
    // `can_deploy`, which `api/routes/users.py:84` computes as `role >= Role.OPERATOR`.
    // `operations/ChangeManagement.tsx` reads that flag instead of comparing a level to a
    // number in the browser, and its own comment gives the right reason — the two cannot
    // drift apart. It is genuine role awareness and the first version of this census
    // reported it as debt.
    //
    // But it answers ONE question. `can_deploy` is true for an operator, so it cannot gate
    // an ADMIN act; `test_can_deploy_is_not_used_for_an_admin_act` below is what stops that
    // from being introduced quietly.
    // `roleGate` AND `callerRole` ARE SEPARATE SIGNALS, and conflating them cost a
    // mutation. The first version matched `/roleGate\(|useCallerRole/` as one signal, so
    // replacing a real `roleGate(...)` call with a hardcoded `{ allowed: true }` object
    // left the file still "roleGate-signalled" (it still calls `useCallerRole`) — a surface
    // that reads the caller's role and then ignores it passed every assertion.
    //
    // READING the role is not GRADING it. `test_an_aware_surface_actually_grades_the_role`
    // below is what separates the two.
    // A FOURTH GRADING MECHANISM, added 2026-12-01: a component that RECEIVES a `RoleGate`
    // as a prop and branches on it. `UseCasePromotionDecisionsPanel` was accused by this
    // census while being fully role-aware - it renders `gate.reason` instead of the control
    // - because the `roleGate(` CALL lives in its parent, deliberately, so the detail page
    // pays one identity read rather than two. Injecting the whole gate rather than
    // `gate.allowed` is itself a recorded lesson from `UseCaseConditionsPanel`: the boolean
    // "would satisfy a census while the blocker sentence never reaches the component".
    //
    // THE SAME SHAPE AS THE `live` GATE ACCUSING TEN FILES WITH ZERO DEFECTS over three
    // legitimate gating shapes it could not see. A census that cannot see a correct
    // mechanism does not measure compliance, it measures resemblance to one implementation.
    //
    // BOTH halves are required so this is not a wider hole than the thing it closes: the
    // prop must be TYPED `RoleGate` (so a stray `foo.allowed` on an unrelated object does
    // not qualify) AND the component must branch on `.allowed` (so merely accepting the
    // prop and ignoring it does not). It is listed in `graders` below because branching on
    // `allowed` IS taking the decision - the distinction that test draws is between reading
    // a role and acting on one, and this acts.
    const injectedGate = /:\s*RoleGate\b/.test(code) && /\bgate\.allowed\b/.test(code);
    const signals = [
      /roleGate\(/.test(code) ? 'roleGate' : null,
      injectedGate ? 'injectedGate' : null,
      /useCallerRole/.test(code) ? 'callerRole' : null,
      /roleLevel/.test(code) ? 'roleLevel' : null,
      /can_deploy/.test(code) ? 'can_deploy' : null,
      imports.some((i) => roleAwareModules.has(i)) ? 'derive' : null,
    ].filter((s): s is string => s !== null);
    rows.push({
      file,
      calls: [...calls].sort(),
      required: [...required].sort((a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b)),
      unguarded: [...unguarded].sort(),
      gated,
      signals,
      roleAware: signals.length > 0,
    });
  }
  return rows.sort((a, b) => a.file.localeCompare(b.file));
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// Live inputs
// ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * EVERY module that can issue an HTTP write, found by walking `src/**` — not just
 * `api/client.ts`.
 *
 * Pinning the scan's REACH and not only its output, because this repo has already shipped
 * the other mistake: a jargon scan whose prop list omitted `what=`, hiding a live offender,
 * and a census that read one file while three others held write clients. Measured here:
 * `components/approvals/api.ts` declares `approvalRequestsApi` with its own `req()` helper,
 * and `components/govern/governFleetActionsApi.ts` holds the fleet kill-switch acts. A
 * single-file reader called both of those surfaces act-free.
 */
const WRITE_MODULES = walk(FRONTEND_SRC, '.ts')
  .concat(walk(FRONTEND_SRC, '.tsx'))
  .map((p) => ({ file: relative(FRONTEND_SRC, p).split('\\').join('/'), source: read(p) }))
  .filter(({ file }) => !file.startsWith('tests/'))
  .filter(({ source }) => canWrite(codeOnly(source)));

/**
 * Does `code` issue an HTTP write by ANY of the three transports this app uses?
 *
 * THE THIRD ONE WAS MISSING AND THE MEMBERSHIP PIN COULD NOT CATCH IT. A peer session
 * measured it: the first two patterns found 12 modules and missed 4 — `components/harness/
 * api.ts`, `components/harness/HarnessDetail.tsx`, `components/evaluation/api.ts` (8 writes)
 * and `lib/fsiAppLink.ts` — all of which write with a raw
 * `fetch(url, { method: 'POST', ... })`. The real count is 16.
 *
 * And this is the one class an exact-membership pin is blind to, which is worth stating
 * plainly because that pin is this file's main defence: a module the SCANNER never sees
 * never enters the list, so there is no entry whose deletion a diff could show. Only the
 * predicate's own reach protects it — the same lesson as "pin a scan's reach, not just its
 * output", arriving a second time in the same file.
 *
 * ANCHORED ON THE TRANSPORT, NOT ON `fetch`. The peer's count was 16 and this arm first
 * found 15, because `components/harness/api.ts` is a FOURTH shape again: a local `json()`
 * helper wrapping axios, called as `json('', { method: 'POST', ... })`, with no `fetch(`
 * anywhere (its only mention of fetch is a comment saying raw fetch broke the auth
 * interceptor — and `codeOnly` strips that line). So the condition is "a write-method
 * literal AND some HTTP transport in the module", which covers the options-object shape
 * whoever wraps it.
 *
 * The method literal ALONE is not enough: `operations/AgentResourceInventory.tsx` carries
 * `{ name: 'createTicket', method: 'POST', path: '/tickets' }` as DATA describing a gateway
 * target's API schema and issues no request at all. Verified: it contains no transport
 * token, so requiring one excludes it without naming it.
 */
export function canWrite(code: string): boolean {
  const viaClient = /(?:client|axios)\.(?:post|put|patch|delete)(?:<[^(;{}]{0,160}>)?\(/.test(code);
  const viaVerbArg = /\(\s*['"](?:post|put|patch|delete)['"]\s*,/.test(code);
  const viaOptions = /method:\s*['"](?:POST|PUT|PATCH|DELETE)['"]/.test(code)
    && /\b(?:fetch|axios|httpClient)\s*[(.]/.test(code);
  return viaClient || viaVerbArg || viaOptions;
}

const WRITERS = writerIndex(WRITE_MODULES);
const ROLE_BY_PATH = requiredRoleByPath(
  walk(BACKEND_ROUTES, '.py').map((p) => ({ name: p, source: read(p) })),
);
/**
 * Govern modules that GRADE the caller's role on a surface's behalf, so an importer
 * inherits the verdict — `writes/modelWriteDerive.ts` and `evals/runProbeDerive.ts`.
 *
 * THE TWO PRIMITIVES ARE EXCLUDED, and leaving them in kept a mutation alive through two
 * rounds. `rbacGate.ts` contains `roleGate(` in its own definition, so it matched this
 * filter — and then any file IMPORTING it inherited "a derive grades for me". Replacing a
 * real `roleGate(...)` call with a hardcoded `{ allowed: true }` therefore still passed:
 * the import line alone was carrying the awareness.
 *
 * Importing a primitive is not grading. CALLING it is. Same trap as a source assertion
 * satisfied by the import that names the symbol.
 */
const PRIMITIVES = new Set(['rbacGate', 'useCallerRole']);
const ROLE_AWARE_MODULES = new Set(
  walk(GOVERN, '.ts')
    .filter((p) => /useCallerRole|roleGate\(|roleLevel/.test(codeOnly(read(p))))
    .map((p) => (relative(GOVERN, p).split('\\').join('/').split('/').pop() ?? '').replace(/\.ts$/, ''))
    .filter((name) => !PRIMITIVES.has(name)),
);

const ROWS = censusActs(
  walk(GOVERN, '.tsx').map((p) => ({
    file: relative(GOVERN, p).split('\\').join('/'),
    source: read(p),
  })),
  WRITERS,
  ROLE_BY_PATH,
  ROLE_AWARE_MODULES,
);

/**
 * Components that issue a role-gated Govern write and do NOT yet know the caller's role.
 *
 * This is DEBT, not policy: every entry is a surface where a read-only user is still shown
 * a control they cannot use. It is named rather than tolerated silently so the number can
 * only go down in a visible diff. The gated surfaces were chosen first by what a control
 * plane actually acts with — the kill switch, the IAM Deny, the billable cadence, the
 * deployment-gate thresholds, the marketplace entitlements.
 */
const ROLE_UNAWARE: string[] = [];

describe('the frontend role model matches the server', () => {
  it('ROLE mirrors backend Role, as an ordered IntEnum', () => {
    const py = read(RBAC_PY);
    const block = py.match(/class Role\(IntEnum\):([\s\S]*?)\n\n/);
    expect(block).toBeTruthy();
    const pyLevels = Object.fromEntries(
      [...block![1].matchAll(/^\s+(\w+)\s*=\s*(\d+)/gm)].map((m) => [m[1], Number(m[2])]),
    );
    expect(Object.keys(pyLevels).sort()).toEqual(['ADMIN', 'OPERATOR', 'VIEWER']);

    const ts = read(RBAC_GATE_TS);
    const tsBlock = ts.match(/export const ROLE = \{([\s\S]*?)\} as const;/);
    expect(tsBlock).toBeTruthy();
    const tsLevels = Object.fromEntries(
      [...tsBlock![1].matchAll(/(\w+):\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]),
    );

    expect(tsLevels).toEqual(pyLevels);
    // The whole gate rests on the levels being COMPARABLE, not merely present.
    expect(tsLevels.VIEWER).toBeLessThan(tsLevels.OPERATOR);
    expect(tsLevels.OPERATOR).toBeLessThan(tsLevels.ADMIN);
  });

  it('keeps `as const` so a widened Record cannot silently accept a fourth role', () => {
    expect(codeOnly(read(RBAC_GATE_TS))).toContain('} as const;');
  });
});

describe('the census populations are derived, not declared', () => {
  it('scans every module that can write, and says which they are', () => {
    // Exact membership, not a count: a NEW write client must be a visible diff against
    // this list, because an unscanned one makes its surfaces silently act-free here.
    expect(WRITE_MODULES.map((m) => m.file).sort()).toEqual([
      'api/client.ts',
      'api/llmGateway.ts',
      'components/a2a/api.ts',
      'components/agents/api.ts',
      'components/approvals/api.ts',
      'components/customresources/api.ts',
      'components/evaluation/api.ts',
      'components/gateway/KeyManagement.tsx',
      'components/govern/governFleetActionsApi.ts',
      'components/harness/HarnessDetail.tsx',
      'components/harness/api.ts',
      'components/identity/api.ts',
      'components/mcp/api.ts',
      'components/memory/api.ts',
      'components/skills/api.ts',
      'lib/fsiAppLink.ts',
    ]);
  });

  it('no Govern component writes by a transport the writer index cannot parse', () => {
    // This walks every file under `components/govern` and reads it -- seconds of real
    // work. It crossed vitest's 5000ms default under full-suite contention while passing
    // in isolation. Fixed GLOBALLY in `vitest.config.ts` (`testTimeout: 30_000`) rather
    // than per-test: eight distinct tests across six files tripped over four runs and the
    // set differed every time, so a per-test override only records which one lost the
    // race that day. See that config for why a timeout is NO INFORMATION, not a red.
    const unparseable = walk(GOVERN, '.tsx')
      .concat(walk(GOVERN, '.ts'))
      .map((p) => ({ file: relative(GOVERN, p).split('\\').join('/'), source: codeOnly(read(p)) }))
      .filter(
        ({ source }) =>
          /method:\s*['"](?:POST|PUT|PATCH|DELETE)['"]/.test(source)
          && /\b(?:fetch|axios|httpClient)\s*[(.]/.test(source),
      )
      .map(({ file }) => file);
    expect(unparseable).toEqual([]);
  });

  it('finds write-capable client methods and Govern endpoints with required roles', () => {
    expect(WRITERS.size).toBeGreaterThan(80);
    const governWrites = [...ROLE_BY_PATH.keys()].filter((p) => p.startsWith('/govern/'));
    expect(governWrites.length).toBeGreaterThan(90);
    expect(ROWS.length).toBeGreaterThan(20);
  });

  it('resolves known endpoints end to end, including a colliding method name', () => {
    // Worked examples, so a parser that quietly matches nothing cannot pass the counts
    // above by accident on some unrelated population.
    const apply = [...WRITERS.values()].find((w) => w.method === 'modelDenyApply');
    expect(apply?.path).toBe('/govern/enforcement/model-deny-apply');
    expect(ROLE_BY_PATH.get('/govern/enforcement/model-deny-apply')).toBe('ADMIN');

    // `create` is declared on many api objects. Two of them must resolve to DIFFERENT
    // paths, or the index has collapsed them again and every `create` call site inherits
    // one arbitrary endpoint's required role.
    const creates = [...WRITERS.values()].filter((w) => w.method === 'create');
    expect(creates.length).toBeGreaterThan(1);
    expect(new Set(creates.map((w) => w.path)).size).toBeGreaterThan(1);
    expect([...WRITERS.keys()].every((k) => k.includes('.'))).toBe(true);
  });

  it('resolves the three shapes that each hid writes from an earlier version', () => {
    // Each of these was invisible once. Pinned as worked examples so a regression in the
    // matcher fails HERE, with a named endpoint, rather than silently shrinking the census.
    const byKey = (k: string) => WRITERS.get(k);

    // 1. The generic type argument: `client.post<T>("...")`. 52 calls, one whole surface.
    expect(byKey('governEnforcementApi.evaluate')?.path).toBe('/govern/enforcement/evaluate');

    // 2. The verb as DATA plus a prefix held in the helper: `req('delete', `/${id}`)` in
    //    `components/agents/api.ts`, whose `const PREFIX` never appears at the call site.
    expect(byKey('agentsApi.remove')?.path).toBe('/agents/*');
    expect(byKey('agentsApi.remove')?.verb).toBe('DELETE');

    // 3. An EMPTY path: `req('post', '', r)` posts to the collection root.
    expect(byKey('agentsApi.register')?.path).toBe('/agents');
    expect(byKey('agentsApi.register')?.verb).toBe('POST');
  });

  it('reads a role past a comment that quotes a DIFFERENT role', () => {
    // THE PARSER'S OUTPUT, PINNED PER ENDPOINT — not inferred from a component's level set.
    //
    // A surviving mutation showed why this is needed. Removing the whole-line `#` strip
    // makes `request_subscription` read as VIEWER (its comment explains the 2026-11-11
    // raise by QUOTING `require_role(Role.VIEWER)`), and every assertion stayed green:
    // VIEWER is dropped from `required`, but `MarketplaceLanding`'s sibling DELETE is also
    // OPERATOR, so the level set was unchanged and the mismatch was masked.
    //
    // One component's aggregate cannot detect a per-endpoint parse error when a sibling
    // supplies the same level. So the endpoint is asserted directly.
    expect(ROLE_BY_PATH.get('/govern/marketplace/subscriptions')).toBe('OPERATOR');
    expect(ROLE_BY_PATH.get('/govern/marketplace/subscriptions/*')).toBe('OPERATOR');
    expect(ROLE_BY_PATH.get('/govern/marketplace/subscriptions/*/accept-attestation'))
      .toBe('ADMIN');
  });
});

describe('an act affordance states who may take it', () => {
  it('every write-capable Govern component is role-aware or named as debt', () => {
    const unaware = ROWS.filter((r) => r.required.length > 0 && !r.roleAware).map((r) => r.file);
    const unexpected = unaware.filter((f) => !ROLE_UNAWARE.includes(f));
    expect(unexpected).toEqual([]);
  });

  it('an aware surface actually GRADES the role, it does not merely read it', () => {
    // Found by a surviving mutation: replacing a real `roleGate(...)` call with a hardcoded
    // `{ allowed: true, blocker: null, reason: null }` left all 22 assertions green,
    // because the file still called `useCallerRole()` and still mentioned `roleLevel` — so
    // it still counted as role-aware while permitting everyone.
    //
    // Three mechanisms GRADE: `roleGate(`, a derive that does it for you, or the server's
    // own `can_deploy` flag. `useCallerRole`/`roleLevel` alone are inputs to a decision
    // that nothing takes.
    // `injectedGate` grades: the component branches on an injected gate's `allowed` and
    // renders its `reason` otherwise. The decision is taken in the parent and APPLIED here,
    // which is the thing this test separates from merely reading a role.
    const graders = ['roleGate', 'injectedGate', 'derive', 'can_deploy'];
    const theatre = ROWS.filter(
      (r) => r.required.length > 0 && r.roleAware && !r.signals.some((s) => graders.includes(s)),
    ).map((r) => ({ file: r.file, signals: r.signals, required: r.required }));
    expect(theatre).toEqual([]);
  });

  it('the debt list is exact: nothing listed that is already fixed or no longer writes', () => {
    // Both directions, and the second is the one that rots. A stale entry excuses a file
    // that has since been fixed, so the next surface added at that path inherits an
    // exemption nobody granted it.
    //
    // NOT `expect(ROLE_UNAWARE).toHaveLength(ROLE_UNAWARE.length)`, which is what stood
    // here first: comparing a value to itself cannot fail. This repo already shipped that
    // exact shape once — `assert p.statement == NOT_ENFORCED_STATEMENT` compared a constant
    // to itself, so editing the constant moved both sides.
    const stillUnaware = ROWS.filter((r) => r.required.length > 0 && !r.roleAware)
      .map((r) => r.file)
      .sort();
    const stale = ROLE_UNAWARE.filter((f) => !stillUnaware.includes(f));
    expect(stale).toEqual([]);
    // Exact membership, which pins the length too: the list may only shrink, in a diff.
    expect(stillUnaware).toEqual([...ROLE_UNAWARE].sort());
  });
});

/**
 * The reason block is a `div`, and until this test that was a CONVENTION, not a rule.
 *
 * Raised by a peer session reviewing this sweep, and the objection was correct: I briefed
 * five agents to render the blocked-reason notice in a `div` rather than a `<p>`, because
 * `test_model_prose_density.test.ts` counts rendered paragraphs per file against a ceiling
 * and twenty new notices would have moved twenty ceilings. A briefing convention does not
 * survive the next author. With nothing asserting it, the next reason block lands as a
 * paragraph, the ceiling gets raised to accommodate it, and the prose gate quietly loses a
 * notch — which is the same failure this repo recorded when a hand-kept ceiling list summed
 * over itself.
 *
 * IT MATCHES THE GATE'S reason, NOT THE WORD "reason", and the first version did the
 * latter. Over the real tree that flagged three files, all three FALSE: `PathJailEditor`
 * renders `<p>{result.reason}</p>`, which is a path-jail TEST RESULT's reason and has
 * nothing to do with roles, and the other two matched the English word inside unrelated
 * prose. A gate that cries wolf on correct code gets deleted, so the pattern is anchored to
 * the `<something>Gate.reason` shape that `roleGate()`'s return value is always bound to
 * (measured across the module: 121 `gate.reason`, plus `adminGate`, `operatorGate`,
 * `tracingGate` and a dozen more — every one suffixed `Gate`).
 *
 * REACH, stated because it is narrower than the rule: this catches the common shape
 * `<p ...>{gate.reason}</p>` and anything up to ~200 characters between the tag and the
 * reason. It does not parse JSX, so a reason rendered by a deeply nested child of a `<p>`
 * would slip past. A disclosed narrow miss, not a parser that is wrong invisibly.
 */
export function reasonInParagraph(source: string): boolean {
  return /<p[^>]*>(?:(?!<\/p>)[\s\S]){0,200}?\w*[Gg]ate\.reason/.test(codeOnly(source));
}

/** The first argument of every `roleGate(...)` call in `source`, raw. */
export function roleGateFirstArgs(source: string): string[] {
  const out: string[] = [];
  const code = codeOnly(source);
  for (const m of code.matchAll(/roleGate\(/g)) {
    let depth = 1;
    let i = (m.index ?? 0) + m[0].length;
    const start = i;
    for (; i < code.length && depth > 0; i += 1) {
      const ch = code[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (ch === ',' && depth === 1) break;
    }
    out.push(code.slice(start, i).trim());
  }
  return out;
}

/**
 * Identifiers that carry "this caller is blocked" in `source` — the gate objects plus any
 * boolean derived from one in the same file.
 */
export function blockerIdentifiers(source: string): string[] {
  const code = codeOnly(source);
  const names = new Set<string>();
  for (const m of code.matchAll(/(?:const|let)\s+(\w+)\s*(?::[^=]{0,80})?=\s*roleGate\(/g)) {
    names.add(m[1]);
  }
  // Follow renaming TO A FIXED POINT, in the two forms the module actually uses:
  //
  //   const roleBlocked = !gate.allowed;          a derived value
  //   <ActionDetail gate={liveGate} />            the same value under a prop name
  //
  // Transitive, and it has to be. Two real chains defeated the single-hop version while
  // being correctly gated:
  //
  //   EmergencyControls   liveGate -> prop `gate` -> `const roleBlocked = !gate.allowed`
  //                       -> `disabled={busy || roleBlocked}`
  //   GuardrailSpotCheck  gate -> roleBlocked -> `const ready = ... && !roleBlocked`
  //                       -> `disabled={!ready}`
  //
  // So the question this answers is "does the blocker REACH a disabled attribute by any
  // chain of local names", which is the property that matters. One hop answered a narrower
  // question and called two correct files offenders.
  // The initialiser runs to the SEMICOLON, newlines included. `[^;\n]` stopped at the first
  // line break, so `CadenceApplyArm.tsx`'s four-line `const canWrite = !reasonBad && ... &&
  // !roleBlocked;` was read as `!reasonBad` alone — the `roleBlocked` reference was on line
  // four — and `canWrite` never entered the blocker set, leaving its button ungraded.
  // Requiring the `;` keeps it bounded: a declaration without one simply does not enter the
  // set, which errs toward a STRICTER gate rather than a more permissive one.
  const declRe = /(?:const|let)\s+(\w+)\s*(?::[^=\n]{0,120})?=\s*([^;]{0,400});/g;
  const decls = [...code.matchAll(declRe)].map((m) => ({ name: m[1], init: m[2] }));
  const props = [...code.matchAll(/(\w+)=\{\s*(\w+)\s*\}/g)].map((m) => ({ to: m[1], from: m[2] }));
  for (let changed = true; changed; ) {
    changed = false;
    for (const d of decls) {
      if (names.has(d.name)) continue;
      if ([...names].some((n) => new RegExp(`\\b${n}\\b`).test(d.init))) {
        names.add(d.name);
        changed = true;
      }
    }
    for (const p of props) {
      if (!names.has(p.to) && names.has(p.from)) {
        names.add(p.to);
        changed = true;
      }
    }
  }
  return [...names];
}

/**
 * The names of the functions in `source` that contain a write call.
 *
 * DERIVED, because the alternative was annotating every read. The first version of the
 * per-control assertion graded EVERY `<button>` carrying a `disabled=` in a gating file,
 * and that population is wrong: `DevToolsGovernance.tsx` alone has four such buttons whose
 * handlers only set local state (`setLocalAgentsScanTriggered`, `setDriftData(null)`, a
 * display toggle, a client-side report). Marking each as a VIEWER read would have meant
 * asserting something about handlers whose semantics I had not read — and a wrong marker is
 * worse than the gap it closes.
 *
 * So the population is the buttons whose `onClick` names a function that actually reaches a
 * write client, found by walking backward from each write call to its enclosing declaration.
 */
export function writingHandlers(
  source: string,
  writers: Map<string, Writer>,
  roleByPath: Map<string, string>,
): string[] {
  const code = codeOnly(source);
  // ONLY FUNCTION-LIKE DECLARATIONS, and this is the whole reason the first version missed
  // the defect it was written for. `const res = await governAgentCoreApi.ceilingAlarms(...)`
  // is itself a `const` declaration sitting on the SAME LINE as the write and a few
  // characters before it — so a backward walk over every `const` attributed the write to
  // `res`, not to the enclosing handler `run`. The button's `onClick={() => run(false)}`
  // then matched no handler, the control was never graded, and a peer's proving mutation
  // survived twice.
  const decls = [...code.matchAll(
    /(?:(?:const|let)\s+(\w+)\s*(?::[^=\n]{0,120})?=\s*([^;\n]{0,60})|(?:async\s+)?function\s+(\w+))/g,
  )]
    .map((m) => ({ name: m[1] ?? m[3], init: m[2] ?? 'function', at: m.index ?? 0 }))
    .filter((d) => /^(?:async\s*)?(?:\(|function|useCallback|\w+\s*=>|async\b)/.test(d.init));

  const names = new Set<string>();
  for (const w of writers.values()) {
    // A write VERB is not an act. `handleTest` in `PathJailEditor.tsx` posts to
    // `/govern/path-jail/test`, which is `require_role(Role.VIEWER)` because it writes
    // nothing — it tests a path against the jail and returns a verdict. Gating it would
    // refuse every role a read they hold, so a handler whose only writes are VIEWER-level
    // must not enter this population. Same rule the census applies to `required`.
    const role = roleByPath.get(w.path);
    if (!role || role === 'VIEWER' || role === 'UNGUARDED') continue;
    const re = new RegExp(`\\b${w.object}\\.${w.method}\\s*\\(`, 'g');
    for (const hit of code.matchAll(re)) {
      const owner = [...decls].reverse().find((d) => d.at < (hit.index ?? 0));
      if (owner) names.add(owner.name);
    }
  }
  return [...names];
}

/** Every `disabled={...}` expression in `source`, brace-balanced. */
export function disabledExpressions(source: string): string[] {
  const code = codeOnly(source);
  const out: string[] = [];
  for (const m of code.matchAll(/disabled=\{/g)) {
    let depth = 1;
    let i = (m.index ?? 0) + m[0].length;
    const start = i;
    for (; i < code.length && depth > 0; i += 1) {
      if (code[i] === '{') depth += 1;
      else if (code[i] === '}') depth -= 1;
    }
    out.push(code.slice(start, i - 1));
  }
  return out;
}

/**
 * Read ONCE at module load, not per test. Walking ~200 `.tsx` files and running `codeOnly`
 * over each takes about 7s, and recomputing it inside three `it()` bodies pushed the first
 * past vitest's 5s default timeout — a gate that fails on its own cost rather than on the
 * code is indistinguishable from a real failure in CI.
 */
const GATING_FILES = walk(GOVERN, '.tsx')
  .map((p) => ({ file: relative(GOVERN, p).split('\\').join('/'), source: read(p) }))
  .filter(({ source }) => /roleGate\(/.test(codeOnly(source)));

describe('the gate reaches the control, and unknown is still not viewer', () => {
  const gatingFiles = () => GATING_FILES;

  it('never coerces an unknown role to a number', () => {
    // THE HEADLINE RULE OF `rbacGate.ts` HAD NO GATE UNTIL NOW. A subagent mutated
    // `roleRead ? roleLevel : null` to `roleRead ? (roleLevel ?? 0) : 0` and the whole
    // suite stayed GREEN — which turns every "your role could not be read" into a silent
    // "you are read-only", telling an admin they lack a role they hold. Reported honestly
    // by that agent as a surviving mutation rather than left for someone to find.
    const offenders = gatingFiles()
      .map(({ file, source }) => ({
        file,
        bad: roleGateFirstArgs(source).filter((a) => /\?\?|\|\||:\s*(0|ROLE\.)/.test(a)),
      }))
      .filter((r) => r.bad.length > 0);
    expect(offenders).toEqual([]);
  });

  it('every gate feeds at least one disabled control', () => {
    // The census grades role AWARENESS and LEVEL. It never read a `disabled` attribute, so
    // a file could hold a perfect `roleGate` call and still enable every button — the
    // second surviving mutation. `tsc` catches only the sub-case where the variable then
    // goes unused.
    const offenders = gatingFiles()
      .map(({ file, source }) => {
        const blockers = blockerIdentifiers(source);
        const disabledExprs = disabledExpressions(source);
        const reached = blockers.filter((b) =>
          disabledExprs.some((e) => new RegExp(`\\b${b}\\b`).test(e)),
        );
        return { file, blockers, reached };
      })
      // A file that only RECEIVES a gate as a prop declares no blocker of its own; the file
      // that built it is where the assertion belongs.
      .filter((r) => r.blockers.length > 0 && r.reached.length === 0);
    expect(offenders).toEqual([]);
  });

  it('every disabled-capable control in a gated file carries the blocker', () => {
    // "AT LEAST ONE" WAS THE HOLE, and a peer session supplied the proving mutation:
    // `audit/AgentSessionExplorer.tsx` has one ADMIN gate feeding THREE controls, so
    // dropping the blocker from the first — the primary alarm-creation button — left
    // `reached` non-empty via the other two and the suite stayed green, with an ADMIN write
    // live for a read-only user.
    //
    // Graded per CONTROL now: in a file that gates, every `<button>` carrying a `disabled=`
    // must include a blocker identifier. Scoped to buttons that already have `disabled=`
    // because that is the population the gate can speak about — a button with no `disabled`
    // at all is either not a write trigger or is covered by the subagents' per-control
    // gates, which derive the handler-to-write mapping this file deliberately does not
    // duplicate.
    const offenders = gatingFiles()
      .map(({ file, source }) => {
        const blockers = blockerIdentifiers(source);
        if (blockers.length === 0) return { file, ungated: [] as string[] };
        const handlers = writingHandlers(source, WRITERS, ROLE_BY_PATH);
        const ungated = openingTags(codeOnly(source), 'button')
          // Only controls that TRIGGER A WRITE. Derived from the handler names, not from a
          // marker on each read — see `writingHandlers`.
          .filter((tag) => {
            const click = tag.match(/onClick=\{([\s\S]*?)\}\s*(?:\n|[a-zA-Z-]+=|>|\/>)/);
            const expr = click?.[1] ?? '';
            return handlers.some((h) => new RegExp(`\\b${h}\\b`).test(expr));
          })
          .filter((tag) => /disabled=\{/.test(tag))
          // THE `disabled` EXPRESSION, NOT THE WHOLE TAG. Matching the tag let the peer's
          // proving mutation survive: removing `|| roleBlocked` from
          // `AgentSessionExplorer.tsx:430` left `title={gate.reason ?? undefined}` in the
          // SAME tag, so the tag still contained a blocker identifier and the control read
          // as gated while being live. A tooltip explaining why a control is disabled is
          // not the thing that disables it.
          .filter((tag) => {
            const expr = disabledExpressions(tag)[0] ?? '';
            return !blockers.some((b) => new RegExp(`\\b${b}\\b`).test(expr));
          })
          // A control that is a VIEWER-level READ is exempt and must SAY so, with
          // `data-viewer-ok`. Over-gating a read every role holds is the mirror defect, so
          // the exemption is real — but it has to be a STATEMENT, not an assumption.
          //
          // First run flagged four, all genuine reads (a refresh and three reloads). The
          // choice was: invent this marker, or derive each `onClick` handler's write
          // reachability. The latter is what the subagents' per-control gates already do;
          // duplicating it here would put two parsers in disagreement about which control
          // writes. So this file asks the source to declare it, and `data-viewer-ok` is
          // inspectable in the DOM rather than being a comment a tag parser cannot see.
          .filter((tag) => !/data-viewer-ok/i.test(tag));
        return { file, ungated: ungated.map((t) => t.slice(0, 90)) };
      })
      .filter((r) => r.ungated.length > 0);
    expect(offenders).toEqual([]);
  });

  it('the two detectors refuse what they must', () => {
    expect(roleGateFirstArgs("roleGate(roleRead ? roleLevel : null, 'ADMIN', 'x')"))
      .toEqual(['roleRead ? roleLevel : null']);
    expect(roleGateFirstArgs("roleGate(roleRead ? (roleLevel ?? 0) : 0, 'ADMIN', 'x')")
      .some((a) => /\?\?|:\s*0/.test(a))).toBe(true);
    expect(blockerIdentifiers(
      "const gate = roleGate(x, 'ADMIN', 'y');\nconst roleBlocked = !gate.allowed;",
    ).sort()).toEqual(['gate', 'roleBlocked']);
    // The prop hop, which four correctly-gated files needed.
    expect(blockerIdentifiers(
      "const liveGate = roleGate(x, 'ADMIN', 'y');\n<Detail gate={liveGate} />",
    ).sort()).toEqual(['gate', 'liveGate']);
    // Brace-balanced, so a nested expression is not truncated at the first `}`.
    expect(disabledExpressions('<button disabled={busy || !gate.allowed} />'))
      .toEqual(['busy || !gate.allowed']);
    expect(disabledExpressions('<button disabled={a ? {x: 1}.x > 0 : roleBlocked} />'))
      .toEqual(['a ? {x: 1}.x > 0 : roleBlocked']);
  });
});

describe('the blocked-reason notice is not a paragraph', () => {
  it('no gated surface renders the role reason inside a <p>', () => {
    const offenders = walk(GOVERN, '.tsx')
      .map((p) => ({ file: relative(GOVERN, p).split('\\').join('/'), source: read(p) }))
      .filter(({ source }) => /roleGate\(/.test(codeOnly(source)))
      .filter(({ source }) => reasonInParagraph(source))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('the detector refuses a synthetic paragraph notice', () => {
    // Without this the test above is "no offenders found", which is also what a broken
    // detector reports.
    expect(reasonInParagraph('<p className="x">{gate.reason}</p>')).toBe(true);
    expect(reasonInParagraph('<p className="x">{adminGate.reason}</p>')).toBe(true);
    expect(reasonInParagraph('<div className="x">{gate.reason}</div>')).toBe(false);
    // And it must not fire on an unrelated paragraph in a file that happens to gate.
    expect(reasonInParagraph('<p>Create the default catalog to begin.</p>')).toBe(false);
    // The three real false positives that the loose version produced, so the narrowing
    // cannot be undone without a test going red.
    expect(reasonInParagraph('<p className="x">{result.reason}</p>')).toBe(false);
    expect(reasonInParagraph('<p>There is a reason this is disabled.</p>')).toBe(false);
    expect(reasonInParagraph('<p className="x">{row.reason}</p>')).toBe(false);
  });
});

describe('no Govern surface reaches a write endpoint that declares no role', () => {
  it('every act reachable from Govern is gated somewhere on the server', () => {
    // This looks past the `/govern/` prefix on purpose. The backend gate covers the Govern
    // routers; this covers whatever a Govern SCREEN can actually reach, which is the set
    // that matters to "whom can do what in the platform and take action".
    const reaching = ROWS.filter((r) => r.unguarded.length > 0).map((r) => ({
      file: r.file,
      unguarded: r.unguarded,
    }));
    expect(reaching).toEqual([]);
  });
});

describe('a gated surface gates at the level the server requires', () => {
  it('does not gate an ADMIN act with `can_deploy`, which is true for operators', () => {
    // `can_deploy` is the server's `role >= Role.OPERATOR` (api/routes/users.py:84). It is
    // the RIGHT signal for an operator-level act and the WRONG one for an admin-level act,
    // where it would offer the control to every operator and let the 403 explain. Nothing
    // is in this state today; the assertion is here because the distinction is invisible at
    // the call site — both read as "the user may write".
    const offenders = ROWS.filter(
      (r) =>
        r.required.includes('ADMIN')
        && r.signals.includes('can_deploy')
        && !r.signals.includes('roleGate'),
    ).map((r) => ({ file: r.file, required: r.required, signals: r.signals }));
    expect(offenders).toEqual([]);
  });

  it('passes no role the server does not require for one of its own calls', () => {
    const invented = ROWS.filter((r) => r.gated.length > 0)
      .map((r) => ({
        file: r.file,
        extra: r.gated.filter((g) => !r.required.includes(g)),
        // Carried into the failure message on purpose: "you gated OPERATOR and nothing
        // requires it" is unactionable without the list of what this surface does call.
        required: r.required,
        calls: r.calls,
      }))
      .filter((r) => r.extra.length > 0);
    expect(invented).toEqual([]);
  });

  it('gates every level its own calls require, not just the strongest', () => {
    // SET EQUALITY, not "the strongest is present". The weaker form was a third surviving
    // mutation reported by a subagent: in a file that calls both an ADMIN and an OPERATOR
    // endpoint, re-pointing the OPERATOR control's gate at ADMIN passed, because `gated`
    // dedupes to `['ADMIN']`, ADMIN *is* required by a sibling call, and the strongest
    // level was still gated. That is over-gating — an operator refused an act the server
    // accepts — and it is the error a reviewer is least likely to see, because every
    // individual line looks defensive.
    //
    // Set equality catches it from the other side: the OPERATOR level simply disappears
    // from `gated` while remaining in `required`.
    // Gated on the SIGNAL, not on `gated.length > 0`. The latter skipped any file whose
    // `roleGate` call passes a non-literal level, so a gate the parser cannot read was
    // indistinguishable from a file with no gate — and both passed.
    const mismatched = ROWS.filter((r) => r.signals.includes('roleGate') && r.required.length > 0)
      .map((r) => ({
        file: r.file,
        required: [...r.required].sort(),
        gated: [...r.gated].sort(),
        calls: r.calls,
      }))
      .filter((r) => r.required.join(',') !== r.gated.join(','));
    expect(mismatched).toEqual([]);
  });
});

describe('the detector can refuse', () => {
  const writers = new Map<string, Writer>([
    [
      'fakeApi.armKillSwitch',
      { object: 'fakeApi', method: 'armKillSwitch', verb: 'POST', path: '/govern/fake/arm' },
    ],
  ]);
  const roleByPath = new Map<string, string>([['/govern/fake/arm', 'ADMIN']]);

  it('flags a synthetic component that writes without knowing the role', () => {
    const rows = censusActs(
      [{ file: 'Synthetic.tsx', source: 'const go = () => fakeApi.armKillSwitch(id);' }],
      writers,
      roleByPath,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].required).toEqual(['ADMIN']);
    expect(rows[0].roleAware).toBe(false);
  });

  it('clears a synthetic component that gates on an INJECTED RoleGate', () => {
    // The mechanism added 2026-12-01. Without this the clearance of
    // `UseCasePromotionDecisionsPanel` would rest on the real file alone, and a detector
    // that has only ever cleared one file is not known to clear the right thing.
    const rows = censusActs(
      [
        {
          file: 'Synthetic.tsx',
          source:
            'function S({ gate }: { gate: RoleGate }) {\n'
            + '  const go = () => fakeApi.armKillSwitch(id);\n'
            + '  return gate.allowed ? <button onClick={go} /> : <p>{gate.reason}</p>;\n'
            + '}',
        },
      ],
      writers,
      roleByPath,
    );
    expect(rows[0].roleAware).toBe(true);
    expect(rows[0].signals).toContain('injectedGate');
  });

  it('REFUSES a component that takes the gate type and never branches on it', () => {
    // THE HALF THAT STOPS THIS BEING A WIDER HOLE. Accepting a `RoleGate` prop and ignoring
    // it is precisely the "reads the role and then permits everyone" theatre the graders
    // list exists to catch - so the type annotation alone must not clear a file.
    const rows = censusActs(
      [
        {
          file: 'Synthetic.tsx',
          source:
            'function S({ gate }: { gate: RoleGate }) {\n'
            + '  const go = () => fakeApi.armKillSwitch(id);\n'
            + '  return <button onClick={go} />;\n'
            + '}',
        },
      ],
      writers,
      roleByPath,
    );
    expect(rows[0].signals).not.toContain('injectedGate');
    // Paired positive: the row must still have been censused as a writer, or the negative
    // above would pass on a component the detector never looked at.
    expect(rows[0].required).toEqual(['ADMIN']);
    expect(rows[0].roleAware).toBe(false);
  });

  it('REFUSES a bare `.allowed` on something that is not a RoleGate', () => {
    const rows = censusActs(
      [
        {
          file: 'Synthetic.tsx',
          source:
            'const go = () => fakeApi.armKillSwitch(id);\n'
            + 'const ok = gate.allowed;',
        },
      ],
      writers,
      roleByPath,
    );
    expect(rows[0].signals).not.toContain('injectedGate');
    expect(rows[0].roleAware).toBe(false);
  });

  it('clears a synthetic component that gates at the right level', () => {
    const rows = censusActs(
      [
        {
          file: 'Synthetic.tsx',
          source:
            "const gate = roleGate(roleLevel, 'ADMIN', 'Arming');\n"
            + 'const go = () => fakeApi.armKillSwitch(id);',
        },
      ],
      writers,
      roleByPath,
    );
    expect(rows[0].roleAware).toBe(true);
    expect(rows[0].gated).toEqual(['ADMIN']);
  });

  it('catches the dangerous case: gating LOWER than the server requires', () => {
    const rows = censusActs(
      [
        {
          file: 'Synthetic.tsx',
          source:
            "const gate = roleGate(roleLevel, 'OPERATOR', 'Arming');\n"
            + 'const go = () => fakeApi.armKillSwitch(id);',
        },
      ],
      writers,
      roleByPath,
    );
    // OPERATOR is not required by any of its calls, and ADMIN is not gated: both live
    // assertions above would fail on this row. Proven here rather than assumed, because
    // under-gating is the failure mode that is worse than no gate at all.
    expect(rows[0].gated).toEqual(['OPERATOR']);
    expect(rows[0].gated.filter((g) => !rows[0].required.includes(g))).toEqual(['OPERATOR']);
    expect(rows[0].gated).not.toContain(rows[0].required[rows[0].required.length - 1]);
  });

  it('sees `can_deploy` as awareness, but records it as a DIFFERENT signal', () => {
    // Both halves matter. Counting it as awareness stops a correct surface being reported
    // as debt (`operations/ChangeManagement.tsx` was); keeping it distinct from `roleGate`
    // is what lets the ADMIN assertion above tell an operator-level signal from an
    // admin-level one.
    const rows = censusActs(
      [
        {
          file: 'Synthetic.tsx',
          source:
            'const canWrite = user ? !!user.can_deploy : null;\n'
            + 'const go = () => fakeApi.armKillSwitch(id);',
        },
      ],
      writers,
      roleByPath,
    );
    expect(rows[0].roleAware).toBe(true);
    expect(rows[0].signals).toEqual(['can_deploy']);
    expect(rows[0].required).toEqual(['ADMIN']);
    // Which is precisely the offender shape the ADMIN assertion must reject.
    expect(rows[0].signals.includes('roleGate')).toBe(false);
  });

  it('ignores a comment that merely mentions a write call', () => {
    const rows = censusActs(
      [{ file: 'Synthetic.tsx', source: '/* calls fakeApi.armKillSwitch(id) one day */' }],
      writers,
      roleByPath,
    );
    expect(rows).toEqual([]);
  });
});

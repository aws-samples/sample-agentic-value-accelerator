/**
 * THE FLEET CONTROLS SAY WHO MAY USE THEM, AND THE SPLIT BETWEEN ADMIN AND OPERATOR IS THE
 * POINT.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS BESIDE THE TWO RBAC GATES
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `test_govern_rbac_ui_gating.test.ts` is the CENSUS — which Govern surfaces write, and does
 * the level they gate at match the server. `test_rbac_affordance_is_wired.test.ts` is the
 * WIRING — is the gate on the `disabled` attribute rather than only in a variable. Neither
 * can see the property that makes `EmergencyControls.tsx` different from the four surfaces
 * they already cover:
 *
 *   **It reaches endpoints at TWO DIFFERENT LEVELS.** Six fleet writes are
 *   `require_role(Role.ADMIN)`; `POST /fleet/attempt/{action}` is `require_role(
 *   Role.OPERATOR)`. The census grades a file by its STRONGEST required role, so a single
 *   ADMIN gate over the whole file passes it — while telling an operator they cannot press
 *   the one button they are entitled to. Over-gating is a defect in the same way
 *   under-gating is: a UI refusing what the server allows.
 *
 * So this file asserts the PAIRING: every endpoint the live panel can reach is ADMIN, the
 * attempt endpoint is OPERATOR, and the component gates each of those two groups at its own
 * level with its own sentence.
 *
 * ── EVERY POPULATION HERE IS DERIVED ─────────────────────────────────────────────────────
 * Nothing below enumerates "the fleet endpoints" or "the buttons that write". The methods
 * come out of `governFleetActionsApi.ts`, the URL each one posts to comes out of the same
 * module's own `BASE` const, the required role comes out of
 * `backend/src/api/routes/govern_agent_killswitch.py`, and the guarded controls are the
 * component's own `<button` tags. A hand-kept list of any of those would be a gate that
 * passes when an entry is deleted — this repo has 29 recorded instances of exactly that.
 *
 * ── AND THE PARSERS CAN FAIL ─────────────────────────────────────────────────────────────
 * Each one is self-tested against input it must refuse, because a parser that silently
 * matches nothing satisfies every assertion that compares two of its own outputs. The role
 * reader additionally strips whole-line `#` comments: `govern_agent_killswitch.py` quotes
 * role names in prose beside its handlers, and a positive match satisfied by the comment
 * that describes the line is this repo's oldest source-gate trap.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const FRONTEND_SRC = resolve(__dirname, '..');
const GOVERN = join(FRONTEND_SRC, 'components', 'govern');
const ROUTE_PY = resolve(
  FRONTEND_SRC, '..', '..', 'backend', 'src', 'api', 'routes', 'govern_agent_killswitch.py',
);

const COMPONENT = codeOnly(readFileSync(join(GOVERN, 'EmergencyControls.tsx'), 'utf8'));
const API_MODULE = codeOnly(readFileSync(join(GOVERN, 'governFleetActionsApi.ts'), 'utf8'));
const ROUTES = readFileSync(ROUTE_PY, 'utf8');

// ─────────────────────────────────────────────────────────────────────────────────────────
// The client's own answer: which method posts to which path.
// ─────────────────────────────────────────────────────────────────────────────────────────

/** `/govern/agent-killswitch/fleet`, read from the module rather than retyped. */
function clientBase(src: string): string | null {
  const m = src.match(/^const BASE = ['"]([^'"]+)['"]/m);
  return m ? m[1].replace(/^\/api\/v1/, '') : null;
}

interface ClientCall {
  method: string;
  verb: string;
  /** Full path with `/api/v1` stripped and `${...}` collapsed to `*`, matching the route. */
  path: string;
}

/**
 * Every `client.<verb>(`${BASE}/...`)` in the api module, attributed to the nearest
 * preceding `name:` declaration.
 *
 * Backward attribution for the same reason the census gate uses it: the methods span
 * several shapes and a forward body parser that handles all of them is a regex nobody can
 * verify. The nearest preceding declaration is the method performing the call in every
 * shape present here.
 */
function clientCalls(src: string): ClientCall[] {
  const base = clientBase(src);
  if (base === null) return [];
  const decls = [...src.matchAll(/^\s{2}(\w+): async \(/gm)].map((m) => ({
    name: m[1], at: m.index ?? 0,
  }));
  const out: ClientCall[] = [];
  for (const m of src.matchAll(/client\.(get|post|put|patch|delete)\(\s*`\$\{BASE\}([^`]*)`/g)) {
    const at = m.index ?? 0;
    const owner = [...decls].reverse().find((d) => d.at < at);
    if (!owner) continue;
    out.push({
      method: owner.name,
      verb: m[1].toUpperCase(),
      path: (base + m[2]).replace(/\$\{[^}]*\}/g, '*'),
    });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// The server's own answer: the role each endpoint requires.
// ─────────────────────────────────────────────────────────────────────────────────────────

/** `/govern/agent-killswitch`, read from the router rather than retyped. */
function routerPrefix(src: string): string | null {
  return src.match(/APIRouter\(\s*prefix\s*=\s*["']([^"']+)["']/)?.[1] ?? null;
}

/**
 * `require_role(Role.X)` per `<VERB> <full path>`, with `{param}` collapsed to `*` so the
 * two sides can be compared.
 *
 * Whole-line `#` comments are stripped from the signature. This module's handlers explain
 * their levels in prose directly above and below the decorator, and a reader that counted
 * the first `Role.` token in the raw slice would be graded by the sentence describing the
 * line rather than by the line.
 */
function requiredRoles(src: string): Map<string, string> {
  const prefix = routerPrefix(src) ?? '';
  const byRoute = new Map<string, string>();
  for (const m of src.matchAll(/@router\.(get|post|put|patch|delete)\(\s*["']([^"']*)["']/g)) {
    const after = src.slice(m.index ?? 0, (m.index ?? 0) + 4000);
    const end = after.search(/^\)\s*(?:->[^:]*)?:/m);
    const sig = (end === -1 ? after.slice(0, 1500) : after.slice(0, end))
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    const role = sig.match(/require_role\(\s*Role\.(\w+)\s*\)/)?.[1];
    const path = (prefix + m[2]).replace(/\{[^}]*\}/g, '*').replace(/\/+$/, '');
    byRoute.set(`${m[1].toUpperCase()} ${path}`, role ?? 'UNGUARDED');
  }
  return byRoute;
}

const CALLS = clientCalls(API_MODULE);
const ROLES = requiredRoles(ROUTES);

/** The methods this COMPONENT actually calls, out of everything the api module offers. */
const CALLED = CALLS.filter((c) =>
  new RegExp(`\\bgovernFleetActionsApi\\.${c.method}\\s*\\(`).test(COMPONENT));

const roleFor = (c: ClientCall) => ROLES.get(`${c.verb} ${c.path}`) ?? null;

// ─────────────────────────────────────────────────────────────────────────────────────────
// The parsers must be able to answer AND to refuse.
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('the parsers can answer and can fail', () => {
  it('reads the client base path and the router prefix off their own modules', () => {
    expect(clientBase(API_MODULE)).toBe('/govern/agent-killswitch/fleet');
    expect(routerPrefix(ROUTES)).toBe('/govern/agent-killswitch');
    // Neither may be guessed from an empty module.
    expect(clientBase('')).toBeNull();
    expect(routerPrefix('')).toBeNull();
    expect(clientCalls('')).toEqual([]);
  });

  it('resolves a known method end to end, and finds nothing for a method that is not there', () => {
    const kill = CALLS.find((c) => c.method === 'kill');
    expect(kill).toEqual({
      method: 'kill', verb: 'POST', path: '/govern/agent-killswitch/fleet/kill',
    });
    expect(CALLS.find((c) => c.method === 'notAMethod')).toBeUndefined();
  });

  it('reads a known ADMIN write and a known VIEWER read, and refuses an absent route', () => {
    expect(ROLES.get('POST /govern/agent-killswitch/fleet/kill')).toBe('ADMIN');
    expect(ROLES.get('GET /govern/agent-killswitch/fleet/catalog')).toBe('VIEWER');
    expect(ROLES.get('POST /govern/agent-killswitch/fleet/not-a-real-endpoint')).toBeUndefined();
    expect(requiredRoles('').size).toBe(0);
  });

  it('is not fooled by a role name that appears only in a comment', () => {
    // A synthetic handler whose ONLY `require_role` is commented out must come back
    // UNGUARDED, not ADMIN — otherwise every level below could be read off prose.
    const synthetic = [
      'router = APIRouter(prefix="/x")',
      '@router.post("/synthetic")',
      'def synthetic(',
      '    # _role: Role = Depends(require_role(Role.ADMIN)),',
      '):',
    ].join('\n');
    expect(requiredRoles(synthetic).get('POST /x/synthetic')).toBe('UNGUARDED');
    // And the strip must not eat a real default.
    expect(ROLES.get('POST /govern/agent-killswitch/fleet/attempt/*')).toBe('OPERATOR');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// Which acts this component reaches, and at what level the server holds each one.
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('the acts this surface reaches', () => {
  it('reaches the seven fleet calls, every one resolving to a real route', () => {
    // Exact membership, not a count. The brief for this work listed SIX write calls and
    // omitted `restrictRole` — a seventh ADMIN write, on the same panel, reached by the
    // same two buttons. A count would have passed over that; a membership assertion makes
    // adding or dropping a call a visible diff.
    expect(CALLED.map((c) => c.method).sort()).toEqual([
      'attempt', 'catalog', 'kill', 'killUndo', 'logOnly',
      'patternFilter', 'patternFilterUndo', 'restrictRole',
    ]);
    for (const call of CALLED) {
      expect(roleFor(call), `${call.verb} ${call.path} matched no route`).not.toBeNull();
      expect(roleFor(call)).toMatch(/^(VIEWER|OPERATOR|ADMIN)$/);
    }
  });

  it('every WRITE the live panel can run is ADMIN, and the default arm throws', () => {
    /**
     * The panel gates at a literal `'ADMIN'`. That literal is only correct while every
     * endpoint `call()` can reach is ADMIN, which is the thing asserted here rather than
     * asserted in a comment. The `switch` is parsed for its `governFleetActionsApi.X`
     * calls, so a live handler added at OPERATOR turns this red.
     */
    // Bounded by the switch's own head and its `default:` throw. NOT by the enclosing
    // `useCallback` dependency array — `[actionId, reason, agentId` also opens
    // `previewKey([...])` thirty lines EARLIER, so that marker produced an empty slice and
    // a vacuously green assertion. Both ends are asserted to have been found.
    const start = COMPONENT.indexOf('switch (actionId)');
    const end = COMPONENT.indexOf('No live handler for', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const switchBody = COMPONENT.slice(start, end);
    expect(switchBody.length).toBeGreaterThan(200);
    const inSwitch = [...switchBody.matchAll(/governFleetActionsApi\.(\w+)\(/g)].map((m) => m[1]);
    // Six: kill, killUndo, restrictRole, logOnly, patternFilter, patternFilterUndo.
    expect([...new Set(inSwitch)].sort()).toEqual([
      'kill', 'killUndo', 'logOnly', 'patternFilter', 'patternFilterUndo', 'restrictRole',
    ]);
    for (const name of inSwitch) {
      const call = CALLS.find((c) => c.method === name);
      expect(call, `${name} is not a method of governFleetActionsApi`).toBeTruthy();
      expect(roleFor(call!), `${name} -> ${call!.path}`).toBe('ADMIN');
    }
    // No fall-through can reach AWS at some other level. Asserted on the whole module,
    // because the slice above deliberately ENDS at this string.
    expect(COMPONENT).toContain('default:');
    expect(COMPONENT).toContain('throw new Error(`No live handler for ${actionId}`)');
  });

  it('the capability confirmation is OPERATOR — a LOWER bar than the live controls', () => {
    const attempt = CALLS.find((c) => c.method === 'attempt');
    expect(attempt?.verb).toBe('POST');
    expect(roleFor(attempt!)).toBe('OPERATOR');
    // The whole reason this file exists: the two groups are NOT at the same level, so one
    // gate over the panel would be wrong for one of them.
    expect(roleFor(attempt!)).not.toBe(roleFor(CALLS.find((c) => c.method === 'kill')!));
  });

  it('the catalog read is VIEWER and is fetched on mount, so it must not be gated', () => {
    const catalog = CALLS.find((c) => c.method === 'catalog');
    expect(catalog?.verb).toBe('GET');
    expect(roleFor(catalog!)).toBe('VIEWER');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// The component gates each group at its own level, with its own sentence.
// ─────────────────────────────────────────────────────────────────────────────────────────

const LIVE_PHRASE = 'Running or previewing a fleet control';
const ATTEMPT_PHRASE = 'Asking the backend to attempt this action';

describe('EmergencyControls gates per control, not per panel', () => {
  it('reads the caller role ONCE, through the shared hook', () => {
    expect(COMPONENT.match(/useCallerRole\(\)/g) ?? []).toHaveLength(1);
    expect(COMPONENT).toContain("from './useCallerRole'");
  });

  it('gates the live controls at the level the route module requires', () => {
    const level = roleFor(CALLS.find((c) => c.method === 'kill')!);
    expect(level).toBe('ADMIN');
    // THE WHOLE CALL, not a fragment: the unknown-aware first argument, the level and the
    // act phrase in one assertion, so none of the three can drift alone.
    expect(COMPONENT).toMatch(
      new RegExp(`roleGate\\(roleRead \\? roleLevel : null, '${level}', '${LIVE_PHRASE}'\\)`),
    );
  });

  it('gates the capability confirmation at OPERATOR, not at the live level', () => {
    const level = roleFor(CALLS.find((c) => c.method === 'attempt')!);
    expect(level).toBe('OPERATOR');
    expect(COMPONENT).toMatch(
      new RegExp(`roleGate\\(\\s*roleRead \\? roleLevel : null, '${level}', '${ATTEMPT_PHRASE}',`),
    );
    // An ADMIN literal must not be the ONLY level in the file: if the OPERATOR gate is
    // flipped up to ADMIN, the operator loses an act they hold and this goes red.
    expect(COMPONENT).toContain("'OPERATOR'");
  });

  it('makes exactly two gates, so neither group can be dropped silently', () => {
    expect(COMPONENT.match(/roleGate\(/g) ?? []).toHaveLength(2);
    expect(COMPONENT.match(/roleRead \? roleLevel : null/g) ?? []).toHaveLength(2);
  });

  it('never passes the bare roleLevel, so the first paint is UNKNOWN not read-only', () => {
    // `useCallerRole` returns null until the read settles, so `roleGate(roleLevel, ...)`
    // renders "you may not" at an admin for the length of the identity read.
    expect(COMPONENT).not.toMatch(/roleGate\(\s*roleLevel\s*,/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// The gate reaches the controls, and only the controls that write.
// ─────────────────────────────────────────────────────────────────────────────────────────

const TAGS = openingTags(COMPONENT, 'button');
const disabledAttr = (tag: string) => tag.match(/disabled=\{([^{}]*)\}/)?.[1] ?? '';
const GUARDED = TAGS.filter((t) => /roleBlocked|!gate\.allowed/.test(disabledAttr(t)));

describe('every control that triggers a write carries the guard, and says why', () => {
  it('finds the file’s buttons at all', () => {
    // Without this the two assertions below could both be satisfied by an empty tag list.
    expect(TAGS.length).toBeGreaterThanOrEqual(7);
  });

  it('guards exactly the three controls that issue a POST', () => {
    // Derived from the tags, and pinned as a NUMBER as well as a predicate: the preview,
    // the live run, and the capability confirmation. Removing the conjunct from any one of
    // them drops this to 2.
    expect(GUARDED).toHaveLength(3);
    expect(GUARDED.filter((t) => t.includes('runPreview'))).toHaveLength(1);
    expect(GUARDED.filter((t) => t.includes('runLive'))).toHaveLength(1);
    expect(GUARDED.filter((t) => t.includes('governFleetActionsApi.attempt'))).toHaveLength(1);
  });

  it('explains every guarded control rather than just disabling it', () => {
    const silent = GUARDED.filter((t) => !/title=\{gate\.reason/.test(t));
    expect(silent).toEqual([]);
  });

  it('leaves the controls that reach NO endpoint open', () => {
    /**
     * Over-gating is a defect too. The category tabs, the card selector and the detail
     * close button are local state only — a role has no bearing on them, and disabling
     * them would refuse a read-only user the ability to READ the catalog, which the server
     * gates at VIEWER.
     */
    const navigation = TAGS.filter((t) =>
      /setActiveCategory|setSelectedAction|onClose/.test(t));
    expect(navigation.length).toBeGreaterThanOrEqual(4);
    expect(navigation.filter((t) => /roleBlocked|!gate\.allowed/.test(disabledAttr(t))))
      .toEqual([]);
  });

  it('does not regress the existing disable conditions', () => {
    /**
     * The role blocker is an EXTRA conjunct. Typed confirmation, the dry-run-covers-these-
     * inputs check, the reason and the in-flight flag all predate it and each one is the
     * only thing standing between a page load and a real IAM write.
     */
    const preview = GUARDED.find((t) => t.includes('runPreview'))!;
    for (const token of ['busy !== null', 'reasonIssue !== null', '!inputsComplete']) {
      expect(disabledAttr(preview), token).toContain(token);
    }
    const live = GUARDED.find((t) => t.includes('runLive'))!;
    expect(disabledAttr(live)).toContain('blocked !== null');
    const attempt = GUARDED.find((t) => t.includes('governFleetActionsApi.attempt'))!;
    expect(disabledAttr(attempt)).toContain('busy');
    // And the handlers re-check, because these are the calls that change AWS.
    expect(COMPONENT).toContain('if (reasonIssue || !inputsComplete || roleBlocked) return;');
    expect(COMPONENT).toContain('if (blocked !== null || !inputsComplete || roleBlocked) return;');
  });
});

describe('the reason is on screen, in both panels, conditionally', () => {
  it('renders a lock-iconed notice that disappears for a caller who may act', () => {
    expect(COMPONENT).toContain('if (!gate.reason) return null;');
    expect(COMPONENT).toContain('name="lock-closed"');
    // A `title=` is the reason a user finds AFTER wondering why a button is dead.
    expect(COMPONENT).toMatch(/<RoleNotice gate=\{gate\}/);
  });

  it('mounts the notice in BOTH panels, so one group is not left unexplained', () => {
    // Counted, not `toContain`: one occurrence is satisfied by either panel, and the
    // OPERATOR group is the one a reviewer is least likely to click through to.
    expect(COMPONENT.match(/<RoleNotice gate=\{gate\}/g) ?? []).toHaveLength(2);
  });

  it('uses a div, not a paragraph, for the notice', () => {
    // `test_model_prose_density.test.ts` counts rendered `<p>` tags per file against a
    // ceiling, and a refusal sentence is a control affordance rather than prose.
    const notice = COMPONENT.slice(
      COMPONENT.indexOf('if (!gate.reason) return null;'),
      COMPONENT.indexOf('if (!gate.reason) return null;') + 600,
    );
    expect(notice).toContain('<div');
    expect(notice).not.toContain('<p ');
  });
});

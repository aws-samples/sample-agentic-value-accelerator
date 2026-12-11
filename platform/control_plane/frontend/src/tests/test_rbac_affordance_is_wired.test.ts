/**
 * THE ROLE GATE REACHES THE CONTROL — not just the component.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS BESIDE `test_govern_rbac_ui_gating.test.ts`
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * That file is the CENSUS: it derives every write-capable Govern component, derives the role
 * each of its endpoints requires out of `backend/src/api/routes/*.py`, and asserts that a
 * gated surface gates at the level the server actually wants. It is the right gate for
 * "which surfaces know who may act" and for "is the level correct", and this file does not
 * repeat either question.
 *
 * What the census cannot see is WIRING. Its awareness test is satisfied by the presence of a
 * `roleGate(...)` call and its level test by the role STRING passed to it, so a component can
 * compute a perfectly correct gate, render the reason, and still leave every button enabled.
 * The affordance would then be a decorative sentence next to a live Arm button.
 *
 * Stated as the mechanism rather than as a run, deliberately: the census grades a file by
 * `/roleGate\(/`, `/useCallerRole|roleLevel/` and the quoted role name, and it never reads a
 * `disabled` attribute — verifiable by reading `censusActs`. An earlier draft of this comment
 * claimed "with `roleBlocked` deleted the census passes unchanged", which was not something
 * anyone had measured: that file had other failing assertions at the time, so a run would have
 * been red either way and the claim would have been inherited from reasoning, not observation.
 * What WAS measured (2026-11-12, 25 mutations, all killed): deleting `roleBlocked` from the
 * kill switch's arm, preview or disarm button is caught here. It is caught NOWHERE ELSE, and
 * the method matters more than the claim: a test can only catch that deletion by asserting on
 * the token, and `grep -rln roleBlocked src/tests/` returns three files — this one,
 * `test_model_deny_apply_arm` (which reads only `enforce/ModelDenyApplyArm.tsx`) and
 * `test_fleet_controls_role_gating` (which reads only `EmergencyControls.tsx`). Of the five
 * test files that reference `AgentKillSwitchPanel` at all, this is the only one of the three.
 *
 * So this asserts the three things that make the gate an affordance rather than a comment:
 *
 *   1. **The act phrase.** `roleGate` requires one because a generic "this action" is what
 *      makes a disabled button unexplainable. Pinned per surface, as the WHOLE call including
 *      the level, so a fragment cannot satisfy it.
 *
 *   2. **`roleRead ? roleLevel : null`.** The first paint must be `role-unknown`, not
 *      `role-insufficient`. Passing the bare `roleLevel` would tell an admin they lack a role
 *      they hold for as long as the identity read takes, and `useCallerRole` returns `null`
 *      before it settles — so the bare form is wrong in exactly the way that looks right.
 *
 *   3. **Every control that triggers the write carries the guard, and says why.** Derived
 *      from the file's own `<button` tags rather than from a list of control names: a tag
 *      carrying a direct guard token must also carry `title={gate.reason`, and the number of
 *      guarded tags per file is pinned so deleting a whole control is a visible diff.
 *
 * ── AND THE OPPOSITE ERROR, WHICH IS EASY TO MISS ────────────────────────────────────────
 * Over-gating is also a defect. `GET /govern/models/gate-thresholds` is `require_role(
 * Role.VIEWER)` and its docstring says why — gating the read higher "would mean the people
 * who have to defend a verdict cannot see its basis". Same for `GET .../state` on the kill
 * switch and `GET /automation-plan`. A UI that disabled those would refuse something the
 * server allows, which is the mirror image of the defect this work closes. Each of those
 * three read controls is therefore asserted to carry NO guard token, with the VIEWER level
 * read out of the route module rather than remembered.
 *
 * ── THE ONE CLAIM THAT IS A NEGATIVE ABOUT A FEATURE ─────────────────────────────────────
 * `POST /govern/marketplace/subscriptions/{id}/accept-attestation` is ADMIN on the server
 * (raised from VIEWER in `b6e25e74`: accepting terms is a legal commitment recorded against
 * the organisation). No file in this frontend calls it. That is asserted here so the day
 * someone builds the control, this gate names the level it has to carry instead of the
 * control shipping ungated.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const FRONTEND_SRC = resolve(__dirname, '..');
const GOVERN = join(FRONTEND_SRC, 'components', 'govern');
const ROUTES = resolve(FRONTEND_SRC, '..', '..', 'backend', 'src', 'api', 'routes');

const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));
const route = (name: string) => readFileSync(join(ROUTES, name), 'utf8');

// ─────────────────────────────────────────────────────────────────────────────────────────
// The server's own answer, parsed. Independently of the census gate's parser on purpose:
// two files asserting the same property through one shared helper share its bugs too, and
// this one is ten lines.
// ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * The `require_role(Role.X)` level on one route handler, by verb and EXACT decorator path.
 *
 * Returns `null` when no such decorator exists, which is what makes the self-test below
 * meaningful: a parser that silently matched nothing would otherwise satisfy every
 * assertion that compares two of its own outputs.
 *
 * ── THE COMMENT STRIP IS NOT TIDINESS, IT IS THE WHOLE CORRECTNESS OF THIS FUNCTION ──────
 * Written without it, this reported `POST /govern/marketplace/subscriptions` as **VIEWER**
 * when the decorator says OPERATOR. The handler's own comment explains the 2026-11-11 raise
 * and, in explaining it, QUOTES the defect: "`require_role(Role.VIEWER)` is `user_role < 0`,
 * which is never true". The first regex match in the signature was therefore the comment,
 * and a well-written justification graded its own endpoint at the level it had just been
 * raised away from.
 *
 * That is this repo's oldest source-gate trap — a positive assertion satisfied by the
 * comment that describes the line — appearing in a PARSER rather than an assertion, where it
 * is quieter: nothing fails, a number is just wrong. Whole-line `#` only, deliberately: a
 * trailing `#` cannot be told from one inside a `description="...#..."` string without
 * lexing, and over-stripping would delete the `require_role` default itself.
 */
function serverRole(source: string, verb: string, path: string): string | null {
  const deco = `@router.${verb.toLowerCase()}("${path}"`;
  const at = source.indexOf(deco);
  if (at === -1) return null;
  const after = source.slice(at, at + 4000);
  // The signature runs from the decorator to the line closing it with `):` at zero indent.
  const end = after.search(/^\)\s*(?:->[^:]*)?:/m);
  const sig = (end === -1 ? after.slice(0, 1500) : after.slice(0, end))
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  return sig.match(/require_role\(\s*Role\.(\w+)\s*\)/)?.[1] ?? null;
}

const KILLSWITCH_PY = route('govern_agent_killswitch.py');
const EVALS_PY = route('govern_evals.py');
const GATE_PY = route('govern_model_gate_policy.py');
const MARKET_PY = route('govern_marketplace.py');

describe('the route parser can answer and can fail', () => {
  it('reads a known ADMIN write and a known VIEWER read', () => {
    expect(serverRole(KILLSWITCH_PY, 'POST', '/{agent_id}/arm')).toBe('ADMIN');
    expect(serverRole(KILLSWITCH_PY, 'GET', '/{agent_id}/state')).toBe('VIEWER');
  });

  it('returns null for a decorator that is not there', () => {
    // Without this, every comparison below could be `null === null`.
    expect(serverRole(KILLSWITCH_PY, 'POST', '/{agent_id}/not-a-real-endpoint')).toBeNull();
    expect(serverRole('', 'POST', '/{agent_id}/arm')).toBeNull();
  });

  it('is not fooled by a comment that quotes a DIFFERENT role', () => {
    /**
     * THE LIVE CASE, not a synthetic one. `request_subscription`'s comment quotes
     * `require_role(Role.VIEWER)` while explaining why the endpoint was raised AWAY from
     * VIEWER. Without the comment strip this returns VIEWER — a parser graded by the
     * sentence describing its own fix.
     */
    expect(serverRole(MARKET_PY, 'POST', '/subscriptions')).toBe('OPERATOR');
    expect(MARKET_PY).toContain('`require_role(Role.VIEWER)` is');

    // And the strip must not eat a real default: a synthetic handler whose ONLY
    // `require_role` is on a commented line must come back null, not ADMIN.
    const synthetic = [
      '@router.post("/synthetic")',
      'def synthetic(',
      '    # _=Depends(require_role(Role.ADMIN)),',
      '):',
    ].join('\n');
    expect(serverRole(synthetic, 'POST', '/synthetic')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// The gated surfaces, their act phrase, and the endpoint whose level they must mirror.
// ─────────────────────────────────────────────────────────────────────────────────────────

interface Surface {
  file: string[];
  /** Each `roleGate(...)` the file makes: the act phrase and the level it must pass. */
  gates: { phrase: string; server: () => string | null }[];
  /**
   * `<button` tags that must carry a role guard. `direct` tags name `roleBlocked` or
   * `!gate.allowed` in the tag itself; `viaCanWrite` tags inherit it through a `canWrite`
   * that is separately asserted to contain `!roleBlocked`.
   */
  direct: number;
  viaCanWrite: number;
  /** A substring identifying a control that reads a VIEWER endpoint and must stay open. */
  openReads: { marker: string; server: () => string | null }[];
}

const SURFACES: Surface[] = [
  {
    // THE REFERENCE IMPLEMENTATION, enrolled so the pattern the other four copy is itself
    // pinned. Its `canWrite` conjunct is asserted in `test_model_deny_apply_arm.test.ts`
    // as part of the whole expression.
    file: ['enforce', 'ModelDenyApplyArm.tsx'],
    gates: [{
      phrase: 'Attaching the IAM Deny',
      server: () => serverRole(
        route('govern_model_enforcement.py'), 'POST', '/model-deny-apply',
      ),
    }],
    // 2 -> 1, AND THIS ENTRY WAS PINNING A DEFECT. `direct: 2` counted the Estimate button
    // alongside the dry-run one, so it REQUIRED the role conjunct on a control whose route
    // (`GET /model-deny-estimate`) is `require_role(Role.VIEWER)`. The gate was enforcing an
    // over-gate: an operator refused a read the server grants. Fixed 2026-11-12 after
    // observing the rendered output per role; `openReads` now carries the entry this
    // surface should always have had, which is the mechanism the other four enrolled
    // surfaces already use.
    direct: 1,
    viaCanWrite: 1,
    openReads: [
      // "Estimate the write" — the route creates nothing and is VIEWER. It IS expensive
      // (iam:SimulatePrincipalPolicy plus policy reads per role) but cost is not
      // authorisation, and the route is the authority on who may call it.
      {
        marker: 'onClick={runEstimate}',
        server: () => serverRole(
          route('govern_model_enforcement.py'), 'GET', '/model-deny-estimate',
        ),
      },
    ],
  },
  {
    file: ['AgentKillSwitchPanel.tsx'],
    gates: [{
      phrase: 'Arming or disarming the kill switch',
      server: () => serverRole(KILLSWITCH_PY, 'POST', '/{agent_id}/arm'),
    }],
    // Preview, Arm, Preview disarm, Disarm. The two previews call the SAME two endpoints
    // with `dry_run: true`, so they are gated at the same level.
    direct: 4,
    viaCanWrite: 0,
    openReads: [
      // "Re-read IAM" — whether an agent is contained is what a viewer is for.
      { marker: 'loadState(agentId)', server: () => serverRole(KILLSWITCH_PY, 'GET', '/{agent_id}/state') },
    ],
  },
  {
    file: ['loop', 'CadenceApplyArm.tsx'],
    gates: [{
      phrase: 'Enabling or disabling the evaluation schedule',
      server: () => serverRole(EVALS_PY, 'POST', '/automation-apply'),
    }],
    direct: 1,
    viaCanWrite: 1,
    openReads: [
      { marker: 'onClick={load}', server: () => serverRole(EVALS_PY, 'GET', '/automation-plan') },
    ],
  },
  {
    file: ['evals', 'GateThresholdArm.tsx'],
    gates: [{
      phrase: 'Recording the gate policy',
      server: () => serverRole(GATE_PY, 'POST', '/gate-thresholds'),
    }],
    direct: 1,
    viaCanWrite: 1,
    openReads: [
      // "Preview the estate" re-judges HYPOTHETICALLY. It is a GET, and a costly one, but
      // it is a read and the server lets a viewer take it.
      { marker: 'load(true)', server: () => serverRole(GATE_PY, 'GET', '/gate-thresholds') },
    ],
  },
  {
    file: ['marketplace', 'MarketplaceLanding.tsx'],
    gates: [
      {
        phrase: 'Subscribing to a marketplace resource',
        server: () => serverRole(MARKET_PY, 'POST', '/subscriptions'),
      },
      {
        // TWO GATES AT THE SAME LEVEL, because the SENTENCE differs. A disabled Unsubscribe
        // explained as "subscribing needs the operator role" is a confusing non-answer.
        phrase: 'Removing a marketplace subscription',
        server: () => serverRole(MARKET_PY, 'DELETE', '/subscriptions/{subscription_id}'),
      },
    ],
    // Catalog card Subscribe, subscribe-form submit, drawer Subscribe, the table's
    // Unsubscribe, and the confirm dialog's Unsubscribe.
    direct: 5,
    viaCanWrite: 0,
    openReads: [
      { marker: 'onViewDetails(item)', server: () => serverRole(MARKET_PY, 'GET', '/catalog') },
    ],
  },
];

/** `roleBlocked` / `!gate.allowed` named in the tag itself. */
const DIRECT_GUARD = /roleBlocked|!gate\.allowed/;
/** The guard arriving through a `canWrite` that is asserted to contain `!roleBlocked`. */
const VIA_CAN_WRITE = /!canWrite/;

function disabledAttr(tag: string): string | null {
  // No nested braces appear in any of these `disabled=` expressions, and a tag whose
  // disabled attribute DID nest braces would simply not match — a miss, not a false pass.
  return tag.match(/disabled=\{([^{}]*)\}/)?.[1] ?? null;
}

describe.each(SURFACES)('$file', (surface) => {
  const src = read(...surface.file);
  const tags = openingTags(src, 'button');
  const guarded = tags.filter(
    (t) => DIRECT_GUARD.test(disabledAttr(t) ?? '') || VIA_CAN_WRITE.test(disabledAttr(t) ?? ''),
  );
  const direct = tags.filter((t) => DIRECT_GUARD.test(disabledAttr(t) ?? ''));

  it('reads the caller role ONCE, through the shared hook', () => {
    // One identity request per mount. Twenty duplicate effects calling the same endpoint is
    // how one of them ends up handling the failure differently from the rest, which is why
    // `useCallerRole` was extracted in the first place.
    expect(src.match(/useCallerRole\(\)/g) ?? []).toHaveLength(1);
    expect(src).toContain("useCallerRole'");
  });

  it('gates each act at the server’s level, with its own act phrase', () => {
    for (const { phrase, server } of surface.gates) {
      const level = server();
      // The server must have ANSWERED. A null here would make the comparison vacuous.
      expect(level, `no require_role found for the endpoint behind "${phrase}"`)
        .toMatch(/^(VIEWER|OPERATOR|ADMIN)$/);
      // THE WHOLE CALL, not a fragment: the level, the act phrase, and the unknown-aware
      // first argument in one assertion, so none of the three can drift alone.
      expect(src, phrase).toMatch(
        new RegExp(`roleGate\\(\\s*roleRead \\? roleLevel : null,\\s*'${level}',\\s*'${phrase}'`),
      );
    }
    // ...and the number of gates is pinned, so deleting one is not silently fewer acts
    // gated at the right level.
    expect(src.match(/roleGate\(/g) ?? []).toHaveLength(surface.gates.length);
  });

  it('never passes the bare roleLevel, so the first paint is UNKNOWN not read-only', () => {
    // `useCallerRole` returns `null` until the read settles. `roleGate(roleLevel, ...)`
    // therefore renders `role-insufficient` — "you may not" — at an admin, during every
    // first paint. This is the assertion that catches dropping the ternary.
    expect(src.match(/roleRead \? roleLevel : null/g) ?? []).toHaveLength(surface.gates.length);
    expect(src).not.toMatch(/roleGate\(\s*roleLevel\s*,/);
  });

  it('puts the guard on every control that triggers the write', () => {
    expect(guarded).toHaveLength(surface.direct + surface.viaCanWrite);
    expect(direct).toHaveLength(surface.direct);
    if (surface.viaCanWrite > 0) {
      // The indirect guard is only a guard if `canWrite` carries it.
      expect(src).toMatch(/canWrite\s*=[\s\S]{0,200}?!roleBlocked/);
    }
  });

  it('explains every directly-guarded control, rather than just disabling it', () => {
    // Derived pairing: a dead button with no reason is the thing this work removes, so the
    // guard and the explanation are asserted together per tag rather than per file.
    const silent = direct.filter((t) => !/title=\{gate\.reason/.test(t));
    expect(silent).toEqual([]);
  });

  it('renders the reason ON SCREEN, conditionally, with a lock icon', () => {
    // A `title=` is the reason a user finds AFTER wondering why a button is dead. The
    // visible notice is the one that stops them wondering — and it is conditional, so a
    // caller who may act sees nothing.
    expect(src).toMatch(/\{gate\.reason && \(|if \(!gate\.reason\) return null;/);
    expect(src).toContain('name="lock-closed"');
  });

  it('leaves the VIEWER-level reads open', () => {
    for (const { marker, server } of surface.openReads) {
      expect(server(), `the read behind "${marker}" is not VIEWER on the server`).toBe('VIEWER');
      const tag = tags.find((t) => t.includes(marker));
      expect(tag, `no <button> tag contains ${marker}`).toBeTruthy();
      const attr = disabledAttr(tag!) ?? '';
      // Over-gating is a defect too: a UI refusing what the server allows.
      expect(DIRECT_GUARD.test(attr), `${marker} is gated but its endpoint is VIEWER`).toBe(false);
      expect(VIA_CAN_WRITE.test(attr)).toBe(false);
    }
  });
});

describe('the marketplace attestation act does not exist in the UI yet', () => {
  it('is ADMIN on the server', () => {
    expect(
      serverRole(MARKET_PY, 'POST', '/subscriptions/{subscription_id}/accept-attestation'),
    ).toBe('ADMIN');
  });

  it('no Govern component and no client method reaches it', () => {
    /**
     * The brief that produced this work listed accept-attestation as a control on
     * `MarketplaceLanding.tsx` to gate at ADMIN. It is not one — the component calls
     * `requestSubscription` and `unsubscribe` and nothing else, and `governMarketplaceApi`
     * has no method for the endpoint at all. Gating a control that does not exist would
     * have been building a feature rather than gating one.
     *
     * Asserted rather than left as a note, so the control cannot arrive ungated.
     */
    const client = codeOnly(readFileSync(join(FRONTEND_SRC, 'api', 'client.ts'), 'utf8'));
    expect(client).not.toContain('accept-attestation');
    expect(client).not.toContain('acceptAttestation');
    expect(read('marketplace', 'MarketplaceLanding.tsx')).not.toContain('ttestation');
  });
});

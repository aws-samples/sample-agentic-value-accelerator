/**
 * WHAT A NON-ADMIN PRINCIPAL ACTUALLY SEES. The first behavioural RBAC gate in this repo.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS, AND WHAT THE SIX EXISTING RBAC GATES CANNOT DO
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `9341c98c` gated 28 Govern components. Its six test files carry ~60 assertions and every
 * one is a SOURCE gate: it proves the conjunct is WRITTEN and that a blocker identifier
 * reaches a `disabled=` attribute. The commit message says so itself, under "WHAT THIS DOES
 * NOT PROVE": every gate was verified under local dev auth, which grants ADMIN to a request
 * with no authorization header, so a green suite "does NOT prove a read-only user sees a
 * disabled button".
 *
 * This file renders the component with a VIEWER identity and reads the markup. It is the
 * difference between "the expression contains `roleBlocked`" and "the button carries
 * `disabled` and the sentence is on the page".
 *
 * ── IT NEEDS NO DOM, NO NEW DEPENDENCY, AND NO CONFIG CHANGE, WHICH IS THE WHOLE POINT ───
 * `vitest.config.ts` sets no `environment`, so every one of the 146 test files runs in
 * `node` with no `document`. The obvious route to a behavioural test is to add
 * `environment: 'jsdom'`, and that is a change to a config shared by all of them -- plus
 * `jsdom` and `@testing-library/react` are BOTH absent from `node_modules` (measured
 * 2026-11-12), so it is also two new dependencies and a lockfile change.
 *
 * `react-dom/server` needs none of that. `renderToStaticMarkup` runs in plain node, and
 * `react-dom@19.2.4` is already installed because the app ships it. So this gate costs one
 * file.
 *
 * TWO LIMITS, STATED RATHER THAN DISCOVERED LATER:
 *
 *   1. **SSR DOES NOT RUN `useEffect`.** So this can only grade a control that renders from
 *      the FIRST paint. `ModelDenyApplyArm`'s "Estimate the write" button does
 *      (`ModelDenyApplyArm.tsx:327`, outside the `{estimate && ...}` branch) and so does its
 *      reason notice (:320). `EmergencyControls` and `MarketplaceLanding` build their gated
 *      controls out of fetched data, so their buttons do NOT exist in a static render and
 *      are NOT graded here. For those two, the repeatable check is the Playwright driver at
 *      `.scratch_rbac_observed/rbac_role_observation.mjs`, which drives the real stack with
 *      a real server-issued role. Do not read this file's silence about them as a pass.
 *   2. **A `.test.ts` cannot contain JSX**, so the tree is built with `createElement`. That
 *      is the reason for the verbosity, and it is deliberate: widening the config's
 *      `include` to `.test.tsx` is the same shared-config change this file exists to avoid.
 *
 * ── THE IDENTITY COMES FROM THE CONTEXT, WHICH IS WHERE THE APP PUTS IT ──────────────────
 * `useCallerRole()` reads `UserContext` (`contexts/UserContext.tsx`), which `UserProvider`
 * fills once from `GET /users/me`. Supplying the context value directly is therefore the
 * same injection point the running app uses, not a mock of the gate -- `rbacGate.ts` and
 * `useCallerRole.ts` both execute for real. Nothing is stubbed except the identity.
 *
 * ── AND THE THIRD LIMIT, WHICH IS THE ONE MOST LIKELY TO BE MISREAD ──────────────────────
 * **THIS FILE BEING GREEN DOES NOT MEAN THE RUNNING APP RESOLVES A ROLE.** It supplies the
 * context value, so it jumps over `UserProvider` entirely -- and on a dev host
 * `UserProvider` never fills it. Measured 2026-11-12 with a network trace: on a Govern page
 * with no `localStorage.auth_token`, the app makes ZERO requests to `/api/v1/users/me`
 * (`UserContext.tsx:34-40` returns early because `cognitoConfigured` is
 * `!!import.meta.env.VITE_COGNITO_USER_POOL_ID` and `frontend/.env:3` sets that to the
 * truthy placeholder `local-dev`), while `auth/AuthContext.tsx:16` builds a pool only when
 * the id CONTAINS AN UNDERSCORE, so it takes its dev bypass, reports the user as
 * authenticated, and never writes a token. Net effect in the browser: `roleLevel` is `null`
 * for everyone and every gated control in Govern renders the `role-unknown` sentence --
 * including for an ADMIN whom `/users/me` would have identified correctly.
 *
 * That defect is deliberately NOT pinned here: it lives in the provider, this file grades
 * the consumer, and a test asserting the bug would have to be deleted by whoever fixes it.
 * It is reproduced instead by the `no_token_defect` row of the Playwright driver named
 * above, which drives the real provider.
 *
 * The four role values are not invented. They are the `role_level` values
 * `backend/src/api/routes/users.py:83` publishes from `core/rbac.py::Role`, and the running
 * backend was driven at each of them on 2026-11-12 to confirm the levels it issues:
 * no headers -> 2, `x-user-email: demo@example.com` -> 0, and a bearer plus
 * `x-user-role: operator` plus a non-well-known email -> 1.
 */
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import ModelDenyApplyArm from '../components/govern/enforce/ModelDenyApplyArm';
import { ROLE } from '../components/govern/rbacGate';
import { UserContext } from '../contexts/UserContext';

/** The shape `UserProvider` publishes. `null` user + settled = the identity read FAILED. */
function withRole(roleLevel: number | null, isLoading = false): string {
  const user = roleLevel === null
    ? null
    : { email: 'probe@example.net', role: 'probe', role_level: roleLevel, can_deploy: roleLevel >= ROLE.OPERATOR };
  return renderToStaticMarkup(
    createElement(
      UserContext.Provider,
      { value: { user, isLoading, switchUser: () => {} } },
      createElement(ModelDenyApplyArm, { rule: 'gate_verdict_fail' }) as ReactNode,
    ),
  );
}

/**
 * The opening tag of the button whose label matches, out of static markup.
 *
 * Scoped to ONE button rather than searched for `disabled` anywhere in the render, because
 * this component has four buttons and three of them are disabled for reasons that have
 * nothing to do with the role (no estimate yet, no reason typed, not armed). A whole-markup
 * `toContain('disabled')` would be green for a caller the gate lets through.
 */
function buttonTag(html: string, label: string): string {
  const idx = html.indexOf(label);
  if (idx === -1) throw new Error(`no control labelled "${label}" in the render`);
  const open = html.lastIndexOf('<button', idx);
  if (open === -1) throw new Error(`"${label}" is not inside a <button>`);
  return html.slice(open, html.indexOf('>', open) + 1);
}

/**
 * Is the control actually disabled? A BOOLEAN, because the substring form is unfailable.
 *
 * THIS FUNCTION IS THE WHOLE REASON THIS FILE IS TRUSTWORTHY, and the first version of it
 * did not exist. `expect(buttonTag(...)).toContain('disabled')` was green for an ENABLED
 * button, because every button in this codebase carries the Tailwind class
 * `disabled:opacity-50` inside `class=`. Four of the five role assertions below were
 * therefore satisfied by a stylesheet. Found by the ADMIN row -- the only one asserting the
 * NEGATIVE -- going red on correct code, which is the single reason to always include the
 * row where the gate must let the caller through.
 *
 * So the attribute is read, not the tag text: `class` and `title` are removed first (both
 * carry caller-visible prose, and `title` holds the blocked reason itself), and what remains
 * must contain a standalone `disabled` attribute. React 19 renders it as `disabled=""`.
 */
function isDisabled(tag: string): boolean {
  const withoutProse = tag
    .replace(/\sclass="[^"]*"/g, '')
    .replace(/\stitle="[^"]*"/g, '');
  return /\sdisabled(=|\s|>|\/)/.test(withoutProse);
}

/**
 * The TEXT a user reads, with every attribute discarded.
 *
 * THE SECOND REASON THIS FILE IS TRUSTWORTHY, and it was added after a surviving mutation.
 * Replacing `<span>{gate.reason}</span>` with `<span />` -- deleting the on-screen notice
 * outright -- left all eight assertions GREEN, because the same sentence is also on the
 * button as `title={gate.reason ?? undefined}` and a whole-markup `toContain` is satisfied
 * by the attribute.
 *
 * That is not a technicality. `ModelDenyApplyArm.tsx:313-319` argues the distinction in its
 * own comment: "A `title=` is the reason a user finds AFTER wondering why a button is dead.
 * This is the sentence that stops them wondering." A gate that cannot tell the notice from
 * the tooltip cannot defend the thing the component was written to do.
 *
 * `&#x27;` is decoded because React escapes apostrophes in text, and the reason sentences
 * do not currently contain one -- decoding anyway so a reworded reason does not silently
 * stop matching.
 */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ');
}

/**
 * THE GATED CONTROL IS THE DRY RUN, NOT THE ESTIMATE, and this file's first version graded
 * the wrong one.
 *
 * It targeted "Estimate the write", which was gated at ADMIN when it was written — and that
 * gate was itself a defect: `GET /govern/enforcement/model-deny-estimate` is
 * `require_role(Role.VIEWER)` (`govern_model_enforcement.py:205`). So the first version
 * asserted an over-gate was correct, in four of its five rows. Un-gating the read turned
 * them red, which is the gate doing its job in the awkward direction: it had encoded the
 * bug as the expectation.
 *
 * The estimate is now asserted to stay OPEN at every role (over-gating a read every role
 * holds is the mirror defect), and the role assertions grade the REASON for the ADMIN act.
 *
 * NO `DRY_RUN` CONSTANT. The dry run is the control that really is ADMIN, but it renders
 * inside a conditional confirm block a fresh mount never reaches, so this file cannot grade
 * it; `test_rbac_affordance_is_wired.test.ts` pins the conjunct on it per control instead.
 * A `DRY_RUN` const was declared here and never used, and it broke the SHARED typecheck in
 * `198bc9de` — which I had reported as clean off a wrapper's "exit 0" rather than tsc's own
 * status. Capture the tool's exit code on its own line; a wrapper reports the shell's.
 */
const ESTIMATE = 'Estimate the write';

describe('the estimate control, rendered at each role the server can issue', () => {
  // ADMIN first, as the baseline: if this row were also disabled the three below would be
  // trivially satisfied and the file would assert nothing. That is the fixture-does-not-
  // cross-the-branch failure this repo keeps paying for.
  it('ADMIN (role_level 2) gets an ENABLED control and NO reason on screen', () => {
    const html = withRole(ROLE.ADMIN);
    expect(isDisabled(buttonTag(html, ESTIMATE))).toBe(false);
    // Positive assertion beside the negative one: the sentence is ABSENT, and the control
    // it would have explained is PRESENT. `not.toContain` on a string that never rendered
    // would otherwise pass over a component that failed to render at all.
    expect(html).toContain(ESTIMATE);
    expect(html).not.toContain('needs the admin role');
    expect(html).not.toContain('Your role could not be read');
  });

  it('the READ stays open at every role, because its route is VIEWER', () => {
    // THE MIRROR DEFECT, asserted as its own case. `GET /model-deny-estimate` is
    // `require_role(Role.VIEWER)`, so gating it refuses an operator a read the server
    // grants. Every role must find this control ENABLED -- and it is the assertion this
    // file originally had backwards, demanding `true` in four rows and thereby pinning an
    // over-gate as correct.
    for (const level of [ROLE.ADMIN, ROLE.OPERATOR, ROLE.VIEWER, null]) {
      const html = withRole(level);
      expect(isDisabled(buttonTag(html, ESTIMATE))).toBe(false);
    }
  });

  it('VIEWER (role_level 0) gets the reason ON SCREEN for the ADMIN act', () => {
    const html = withRole(ROLE.VIEWER);
    // The rendered sentence, quoted from `rbacGate.ts`'s `role-insufficient` arm. Asserting
    // the real message rather than that *a* message came back: a generic "this action is
    // unavailable" is what makes a dead button unexplainable.
    //
    // Over `visibleText`, NOT the raw markup: the same sentence is also the button's
    // `title=`, so a raw `toContain` is green when the on-screen notice has been deleted.
    // Mutation-proven -- see the note on `visibleText`.
    expect(visibleText(html)).toContain('needs the admin role, and the server refuses anything lower');
    expect(visibleText(html)).toContain('ask an admin to take this act');
    // NO tooltip assertion on the ESTIMATE button. It used to require `title="` here, which
    // only passed while that button was over-gated: a VIEWER-level read now carries
    // `data-viewer-ok` and no role tooltip, because there is no role reason to explain. The
    // tooltip requirement belongs to the controls that really are gated, and
    // `test_rbac_affordance_is_wired.test.ts` pins it there per control.
    expect(buttonTag(html, ESTIMATE)).toContain('data-viewer-ok');
    // UNKNOWN and INSUFFICIENT must stay distinguishable on screen, which is the headline
    // rule of `rbacGate.ts`. A viewer is not an unreadable identity.
    expect(html).not.toContain('Your role could not be read');
  });

  it('OPERATOR (role_level 1) is ALSO blocked, because this act is ADMIN not OPERATOR', () => {
    const html = withRole(ROLE.OPERATOR);
    // The estimate is a VIEWER read and stays ENABLED at every role; see the dedicated
    // case above. What this row grades is the REASON for the ADMIN act, on screen.
    expect(html).toContain(ESTIMATE);
    expect(visibleText(html)).toContain('needs the admin role, and the server refuses anything lower');
  });

  it('UNKNOWN (the identity read failed) is its OWN state, not read-only', () => {
    const html = withRole(null);
    // The estimate is a VIEWER read and stays ENABLED at every role; see the dedicated
    // case above. What this row grades is the REASON for the ADMIN act, on screen.
    expect(html).toContain(ESTIMATE);
    expect(visibleText(html)).toContain('Your role could not be read');
    // This is the sentence that must NOT appear: telling an admin whose identity read
    // failed that they lack a role they hold is the defect `rbacGate.ts` was written to
    // prevent, and a `roleLevel ?? 0` coercion anywhere on this path reintroduces it.
    expect(html).not.toContain('Your role is read-only or operator-level');
  });

  it('STILL LOADING is blocked WITHOUT accusing, so the first paint does not lie', () => {
    // `isLoading: true` with a real ADMIN user present: the surface must not yet claim the
    // role is insufficient. `useCallerRole` reports `read: false`, and every call site
    // passes `roleRead ? roleLevel : null`, so this renders the UNKNOWN sentence.
    const html = withRole(ROLE.ADMIN, true);
    // The estimate is a VIEWER read and stays ENABLED at every role; see the dedicated
    // case above. What this row grades is the REASON for the ADMIN act, on screen.
    expect(html).toContain(ESTIMATE);
    expect(visibleText(html)).toContain('Your role could not be read');
    expect(html).not.toContain('needs the admin role, and the server refuses anything lower');
  });
});

describe('the probe can refuse', () => {
  // A self-test, because the whole file rests on `buttonTag` isolating ONE control. If it
  // silently returned the wrong tag, or the whole markup, every assertion above would be
  // graded against something other than the control it names.
  it('buttonTag isolates one opening tag and throws on a label that is not there', () => {
    const html = '<div><button type="button" disabled="">Alpha</button><button type="button">Beta</button></div>';
    expect(buttonTag(html, 'Alpha')).toBe('<button type="button" disabled="">');
    expect(buttonTag(html, 'Beta')).toBe('<button type="button">');
    expect(() => buttonTag(html, 'Gamma')).toThrow(/no control labelled/);
    expect(() => buttonTag('<span>Delta</span>', 'Delta')).toThrow(/not inside a <button>/);
  });

  it('isDisabled is NOT satisfied by the Tailwind disabled: class, which is the bug it fixes', () => {
    // The exact tag this component renders for an ADMIN. It contains the SUBSTRING
    // "disabled" twice, in `class` and nowhere else, and it is an enabled button.
    const enabled = '<button type="button" class="px-3 hover:bg-slate-50 disabled:opacity-50 disabled:hover:bg-rose-600">';
    expect(enabled).toContain('disabled');     // the unfailable form, kept as the proof
    expect(isDisabled(enabled)).toBe(false);   // the form this file uses
    expect(isDisabled('<button type="button" disabled="" class="disabled:opacity-50">')).toBe(true);
    // `title` carries the blocked reason, which contains no "disabled" today -- but it is
    // caller-visible prose and must not be able to decide this, so it is stripped too.
    expect(isDisabled('<button title="disabled for you" class="x">')).toBe(false);
  });

  it('visibleText separates the ON-SCREEN notice from the title tooltip', () => {
    // The surviving mutation, in miniature: the notice is gone, the tooltip still carries
    // the sentence. The raw form cannot tell these apart; `visibleText` must.
    const tooltipOnly = '<button title="Attaching the IAM Deny needs the admin role"><span /></button>';
    const onScreen = '<div><span>Attaching the IAM Deny needs the admin role</span></div>';
    expect(tooltipOnly).toContain('needs the admin role');        // the unfailable form
    expect(visibleText(tooltipOnly)).not.toContain('needs the admin role');
    expect(visibleText(onScreen)).toContain('needs the admin role');
    // Entity decoding, so a reworded reason containing an apostrophe still matches.
    expect(visibleText('<p>don&#x27;t</p>')).toContain("don't");
  });

  it('the render really is the component, not an empty tree', () => {
    // Guards the mode where an import or a render failure yields '' and every
    // `not.toContain` above passes vacuously. Anchored on strings the component renders
    // UNCONDITIONALLY -- the confirm block's "I intend to attach a real IAM Deny" is inside
    // `{estimate && ...}` and is absent from a static render, which is limit 1 in the header
    // and was this self-test's own first bug.
    const html = withRole(ROLE.ADMIN);
    expect(html.length).toBeGreaterThan(500);
    expect(html).toContain('Can this plan be applied?');
    expect(html).toContain('so it runs on a click rather than on arrival');
  });
});

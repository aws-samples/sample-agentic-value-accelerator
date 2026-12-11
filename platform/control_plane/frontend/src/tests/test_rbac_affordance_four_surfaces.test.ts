/**
 * THE ROLE GATE IS WIRED TO EVERY CONTROL, ON FOUR SURFACES.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS FILE EXISTS, AND WHAT IT ADDS TO THE GATES ALREADY HERE
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `test_govern_rbac_ui_gating.test.ts` derives both of its populations and pins the thing
 * that matters most: a component that writes must know the caller's role, and must gate at
 * the level the SERVER requires. Measured 2026-11-12 by mutation, flipping `'ADMIN'` to
 * `'OPERATOR'` in all four files below made it RED in two separate assertions and named
 * every one of them. That half is covered and this file does not repeat it.
 *
 * WHAT IT DOES NOT SEE IS THE WIRING. Measured the same day, on the same file: deleting
 * `disabled={!gate.allowed}` from MarketplaceAdmin's Approve button left every existing
 * gate in the repo GREEN — the `roleGate(...)` call was still there, so the component was
 * still "role-aware" and still gated at the right level, while the control it was supposed
 * to gate had gone live again for a read-only user. A gate on the DECLARATION is not a gate
 * on the AFFORDANCE.
 *
 * Two sibling files close the same hole for other surfaces by hand-keeping a `SURFACES`
 * list (`test_govern_rbac_control_conjuncts.test.ts`, `test_rbac_affordance_is_wired.test.ts`).
 * Neither names these four. This one covers them and is deliberately built so the
 * load-bearing half cannot be shrunk silently:
 *
 *   1. **The write-issuing HANDLERS are derived, not declared.** The write-capable method
 *      names come out of `api/client.ts` (the methods whose body calls
 *      `client.post/put/patch/delete`), the call sites come out of each component, and the
 *      enclosing handler is found by walking backward to its declaration. Every such
 *      handler must re-check the role BEFORE the write. So a tenth marketplace write added
 *      to one of these files enrols itself — it does not wait for someone to extend a list.
 *
 *   2. **The buttons are an ACCOUNTING IDENTITY.** Each surface declares its controls, and
 *      the number of declared tags must equal the number of role-gated `<button>` tags the
 *      file actually contains. Deleting a control's entry therefore does not lower the
 *      total it is compared against — the hazard this repo has recorded 29 times — because
 *      the total is counted independently from the file.
 *
 *   3. **The detector is fired at synthetic offenders.** A check that has only run against
 *      clean input is not known to refuse anything; this repo shipped a BLOCKING secret
 *      scanner whose self-test iterated its own fixture list.
 *
 * ── WHAT THIS IS NOT ─────────────────────────────────────────────────────────────────────
 * Not a security boundary; see the long note in `components/govern/rbacGate.ts`. The browser
 * can be made to say anything and the 403 remains the enforcement. This asserts that a user
 * learns what they may do BEFORE the click rather than from the refusal after it.
 *
 * ── DISCLOSED REACH ──────────────────────────────────────────────────────────────────────
 * The handler walk attributes a write to the nearest preceding `const <name> =` or
 * `function <name>`, which is right for these four files and would mis-attribute a write
 * issued from a bare top-level expression. It is pinned by worked examples below, both
 * directions, so a parser that quietly matches nothing cannot pass by counting zero.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const FRONTEND_SRC = resolve(__dirname, '..');
const GOVERN = join(FRONTEND_SRC, 'components', 'govern');
const CLIENT = join(FRONTEND_SRC, 'api', 'client.ts');

const raw = (...p: string[]) => readFileSync(join(GOVERN, ...p), 'utf8');
const code = (...p: string[]) => codeOnly(raw(...p));

// ─────────────────────────────────────────────────────────────────────────────────────────
// Derived population: which `govern*Api` methods actually WRITE
// ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Method names in `client.ts` whose body issues an HTTP write.
 *
 * Backward attribution rather than a forward body parse: the methods use several shapes
 * (`name: async (x) => (await client.post(...)).data`, a braced body, a destructured
 * argument list spanning lines) and a forward matcher that handles all of them is a regex
 * nobody can verify. The nearest preceding `  name:` declaration before a write call is the
 * method that performs it.
 *
 * Returns BARE method names, not `object.method`. That is coarser than it could be, and
 * deliberately so here: these four components call exactly one api object each, so a bare
 * name cannot be attributed to the wrong owner, and the finer index already exists in
 * `test_govern_rbac_ui_gating.test.ts`. A name collision across api objects can only make
 * this set LARGER, which makes the handler rule stricter rather than weaker.
 */
export function writeMethodNames(clientSource: string): Set<string> {
  const src = codeOnly(clientSource);
  const decls = [...src.matchAll(/^ {2}(\w+):\s*(?:async\b\s*)?[(<]/gm)].map((m) => ({
    at: m.index ?? 0,
    name: m[1],
  }));
  const found = new Set<string>();
  for (const w of src.matchAll(/\bclient\.(?:post|put|patch|delete)\s*[(<]/g)) {
    const at = w.index ?? 0;
    let owner: string | null = null;
    for (const d of decls) {
      if (d.at < at) owner = d.name;
      else break;
    }
    if (owner) found.add(owner);
  }
  return found;
}

const WRITE_METHODS = writeMethodNames(readFileSync(CLIENT, 'utf8'));

/**
 * A role guard that runs before the write. Two shapes, and deliberately no third.
 *
 * It would have been easy to accept a DERIVED boolean here — FinOps's apply arm already
 * guards on `if (!canApply) return;`, and `canApply` contains the role. Accepting it was
 * rejected: the detector would then be satisfied by any name whose definition some other
 * assertion happens to check today, and the whole point of this file is that the guard
 * cannot drift out from under the gate. FinOps carries an explicit `if (roleBlocked)
 * return;` in BOTH handlers instead, and `canApply`'s composition is asserted separately
 * as a second line of defence rather than as the only one.
 */
const GUARD = /if\s*\(\s*(?:!\s*\w*[gG]ate\.allowed|\w*roleBlocked)\s*\)\s*return/;

/**
 * Every write call in `source`, with the handler that encloses it and whether that handler
 * guards on the role before reaching it.
 */
export function guardedWrites(
  source: string,
  writeMethods: Set<string>,
): { handler: string; method: string; guarded: boolean }[] {
  const src = codeOnly(source);
  // Only a declaration that is a FUNCTION may own a write. Measured: a looser
  // `const (\w+) =` attributed `createPanel` to `panel` and `planCostControls` to `resp`,
  // because `const panel = await governValidationApi.createPanel(...)` is the nearest
  // preceding declaration — the local that receives the result, inside the real handler.
  // Requiring `(` or `async (` right after the `=` skips those and finds the handler.
  const handlers = [
    ...src.matchAll(/^\s*(?:const\s+(\w+)\s*=\s*(?:async\s*)?\(|function\s+(\w+)\s*\()/gm),
  ].map((m) => ({ at: m.index ?? 0, name: m[1] ?? m[2] }));
  const out: { handler: string; method: string; guarded: boolean }[] = [];
  for (const call of src.matchAll(/\b(\w*[aA]pi)\.(\w+)\s*\(/g)) {
    const method = call[2];
    if (!writeMethods.has(method)) continue;
    const at = call.index ?? 0;
    let owner: { at: number; name: string } | null = null;
    for (const h of handlers) {
      if (h.at < at) owner = h;
      else break;
    }
    if (!owner) continue;
    out.push({
      handler: owner.name,
      method,
      guarded: GUARD.test(src.slice(owner.at, at)),
    });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// Declared controls, compared against an independently counted total
// ─────────────────────────────────────────────────────────────────────────────────────────

interface Control {
  /** A fragment that identifies the control's `<button>` tag — a handler or a setter. */
  fires: string;
  /** How many tags name it. A number, not a minimum: a deleted button must be a failure. */
  tags: number;
  /** The `.allowed` expression its `disabled` must contain. */
  conjunct: string;
  /** The `.reason` expression its `title` must contain. */
  reason: string;
}

interface Surface {
  file: string[];
  /** Exact `roleGate(...)` calls, whitespace-collapsed. Pins the level AND the act phrase. */
  calls: string[];
  /**
   * Fragments proving the reason is RENDERED, not only hovered, each with how many times it
   * appears.
   *
   * COUNTED, not `toContain`: five notice sites rendering the same `<RoleNotice gate={gate}
   * />` would satisfy one `toContain` with four of them deleted.
   */
  notices: { fragment: string; count: number }[];
  /**
   * `name="lock-closed"` occurrences, pinned exactly.
   *
   * Not `>= notices.length`: two of these files render their notice through a local
   * `RoleNotice` helper, so ONE icon serves five sites, and a floor derived from the notice
   * count is simply wrong there. An exact number makes a deleted icon a failure in either
   * arrangement.
   */
  lockIcons: number;
  controls: Control[];
  /**
   * Handlers that must guard on the role, DERIVED from `client.ts` and the file. Declared
   * here only so a handler silently losing its write (and therefore its enrolment) shows up
   * as a diff rather than as a smaller green test.
   */
  writeHandlers: string[];
}

const SURFACES: Surface[] = [
  {
    file: ['marketplace', 'MarketplaceAdmin.tsx'],
    // ADMIN for the CATALOGUE, OPERATOR for one SUBSCRIPTION. Both on one screen, so a
    // single gate would be wrong in one direction or the other.
    calls: [
      "roleGate( roleRead ? roleLevel : null, 'ADMIN', 'Creating, editing, publishing or deleting a listing', )",
      "roleGate( roleRead ? roleLevel : null, 'OPERATOR', 'Approving, denying or revoking a subscription', )",
    ],
    // FIVE sites: one per tab above its table (listings, subscriptions, approvals) and one
    // inside each of the two listing modals.
    notices: [{ fragment: '<RoleNotice gate={gate} />', count: 5 }],
    lockIcons: 1,
    controls: [
      // Catalogue, ADMIN. The two modal submits are `type="submit"` and name no handler —
      // the form's `onSubmit` does — so they are counted by that attribute instead.
      { fires: 'type="submit"', tags: 2, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'setShowCreateModal(true)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'setEditingListing(listing)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'handlePublish(listing.id)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'handleUnpublish(listing.id)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'setDeprecateId(listing.id)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'setDeleteId(listing.id)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'onClick={handleDeprecate}', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'onClick={handleDelete}', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      // Subscriptions, OPERATOR.
      { fires: 'setRevokeId(sub.id)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'onClick={handleRevoke}', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'handleApprove(sub.id)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'setDenyId(sub.id)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'onClick={handleDeny}', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
    ],
    writeHandlers: [
      'handleApprove', 'handleDelete', 'handleDeny', 'handleDeprecate', 'handlePublish',
      'handleRevoke', 'handleSubmit', 'handleUnpublish',
    ],
  },
  {
    file: ['ValidationPanelUI.tsx'],
    // OPERATOR assembles the evidence, ADMIN publishes the verdict it implies.
    calls: [
      "roleGate( roleRead ? roleLevel : null, 'OPERATOR', 'Creating a panel, submitting a finding or scoring a criterion', )",
      "roleGate( roleRead ? roleLevel : null, 'ADMIN', 'Finalizing a panel verdict', )",
    ],
    notices: [
      { fragment: '<RoleNotice gate={writeGate} />', count: 1 },
      { fragment: '<RoleNotice gate={finalizeGate} />', count: 1 },
    ],
    lockIcons: 1,
    controls: [
      { fires: 'setShowCreate(true)', tags: 1, conjunct: 'writeGate.allowed', reason: 'writeGate.reason' },
      { fires: 'onClick={handleCreatePanel}', tags: 1, conjunct: 'writeGate.allowed', reason: 'writeGate.reason' },
      { fires: 'onClick={handleFinalizePanel}', tags: 1, conjunct: 'finalizeGate.allowed', reason: 'finalizeGate.reason' },
      // PersonaCard and ScoreInput take the gate as a prop and grade it locally, so their
      // conjunct is `roleBlocked` rather than `<name>Gate.allowed`. Two entry buttons
      // (Submit Finding on an empty card, Update Finding on a filled one) plus the commit.
      { fires: 'setIsEditing(true)', tags: 2, conjunct: 'roleBlocked', reason: 'gate?.reason' },
      { fires: 'onClick={handleSubmit}', tags: 1, conjunct: 'roleBlocked', reason: 'gate?.reason' },
      { fires: 'onClick={commit}', tags: 1, conjunct: 'roleBlocked', reason: 'gate?.reason' },
    ],
    writeHandlers: [
      'handleCreatePanel', 'handleFinalizePanel', 'handleScoreCriterion', 'handleSubmitFinding',
    ],
  },
  {
    file: ['FinOps.tsx'],
    // ONE endpoint, ADMIN, and `apply` is a body field — so the dry-run preview is gated
    // too. Offering a plan the server will 403 is the same defect in a smaller form.
    calls: ["roleGate( roleRead ? roleLevel : null, 'ADMIN', 'Planning or creating AWS cost controls', )"],
    notices: [{ fragment: '{gate.reason && (', count: 1 }],
    lockIcons: 1,
    controls: [
      { fires: 'void runPreview()', tags: 1, conjunct: 'roleBlocked', reason: 'gate.reason' },
      // The apply button's conjunct arrives through `canApply`, whose definition is
      // asserted to contain the role below — three expressions restate its conditions and
      // a conjunct added to two of three yields a control that looks live and refuses.
      { fires: 'void runApply()', tags: 1, conjunct: 'canApply', reason: 'gate.reason' },
    ],
    writeHandlers: ['runApply', 'runPreview'],
  },
  {
    file: ['LlmMonitoringPatterns.tsx'],
    calls: ["roleGate( roleRead ? roleLevel : null, 'ADMIN', 'Deploying the CloudWatch quality dashboard', )"],
    // TWO notices for TWO controls on two different tabs: a reader can reach the Dashboard
    // tab without ever seeing the status banner at the top of the page.
    notices: [
      { fragment: '{!statusLoading && !status?.dashboard_deployed && gate.reason && (', count: 1 },
      { fragment: '{!status?.dashboard_deployed && gate.reason && (', count: 1 },
    ],
    lockIcons: 2,
    controls: [
      { fires: 'onClick={handleDeployDashboard}', tags: 2, conjunct: 'roleBlocked', reason: 'gate.reason' },
    ],
    writeHandlers: ['handleDeployDashboard'],
  },
];

/** `roleGate(...)` calls in `code`, whitespace-collapsed, for comparison against `calls`. */
export function gateCalls(source: string): string[] {
  return (codeOnly(source).match(/roleGate\([^)]*?\)/gs) ?? []).map((c) => c.replace(/\s+/g, ' '));
}

/**
 * Every `<button>` tag naming `fires`, and whether each carries the conjunct and the reason.
 *
 * Exported and fired at synthetic offenders below.
 */
export function auditControl(
  source: string,
  control: Control,
): { tags: number; ungated: string[]; untitled: string[] } {
  const tags = openingTags(codeOnly(source), 'button').filter((t) => t.includes(control.fires));
  return {
    tags: tags.length,
    ungated: tags.filter((t) => !t.includes(control.conjunct)).map((t) => t.replace(/\s+/g, ' ')),
    untitled: tags.filter((t) => !t.includes(control.reason)).map((t) => t.replace(/\s+/g, ' ')),
  };
}

/** `<button>` tags in `source` that carry ANY role conjunct. Counted from the file. */
export function roleGatedButtons(source: string): string[] {
  return openingTags(codeOnly(source), 'button').filter((t) =>
    /(?:\w*[gG]ate\??\.allowed|roleBlocked|canApply)/.test(t),
  );
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// The live assertions
// ─────────────────────────────────────────────────────────────────────────────────────────

describe.each(SURFACES)('$file', (surface) => {
  const src = raw(...surface.file);

  it('gates at exactly the declared levels, with an act phrase on each', () => {
    expect(gateCalls(src)).toEqual(surface.calls);
    // The act phrase is required by `roleGate` and is the whole reason a disabled control
    // is explainable. A call with an empty third argument would satisfy a looser matcher.
    for (const call of surface.calls) {
      expect(call).toMatch(/'(?:VIEWER|OPERATOR|ADMIN)', '[^']{10,}'/);
    }
  });

  it('never passes the bare roleLevel, so the first paint is UNKNOWN not read-only', () => {
    // `roleGate(roleLevel, ...)` before the read settles reports `role-unknown`, which is
    // correct — but it does so for a reason that stops being true a moment later. The
    // `roleRead ?` form is what makes the pending state deliberate.
    expect(code(...surface.file)).not.toMatch(/roleGate\(\s*roleLevel\b/);
  });

  it('renders the blocked reason on screen, not only in a tooltip', () => {
    const stripped = code(...surface.file);
    for (const { fragment, count } of surface.notices) {
      expect(
        stripped.split(fragment).length - 1,
        `notice "${fragment}"`,
      ).toBe(count);
    }
    // Heroicons through the Icon component, never an emoji, and pinned by count.
    expect(stripped.match(/name="lock-closed"/g) ?? []).toHaveLength(surface.lockIcons);
    // Every notice is CONDITIONAL on there being a reason. An unconditional one would
    // accuse an admin of lacking the role they hold, on every paint.
    expect(stripped).toMatch(/(?:[gG]ate\.reason && \(|if \(!gate\.reason\) return null;)/);
  });

  it('puts the role guard inside every handler that issues a write', () => {
    const writes = guardedWrites(src, WRITE_METHODS);
    // The population must be non-empty, or this whole test passes by finding nothing.
    expect(writes.length).toBeGreaterThan(0);
    expect([...new Set(writes.map((w) => w.handler))].sort()).toEqual(surface.writeHandlers);
    expect(writes.filter((w) => !w.guarded)).toEqual([]);
  });

  describe.each(surface.controls)('$fires', (control) => {
    it('is disabled by the role and explains itself', () => {
      const audit = auditControl(src, control);
      expect(audit.tags).toBe(control.tags);
      expect(audit.ungated).toEqual([]);
      expect(audit.untitled).toEqual([]);
    });
  });

  it('declares every role-gated button it has: the counts are an identity', () => {
    // THE POINT OF THIS ASSERTION. The declared list above is hand-kept, and a hand-kept
    // gate list that is summed over itself is not a gate — deleting an entry passes. The
    // total here is counted from the FILE, so deleting a control's entry makes the two
    // disagree instead of lowering both sides together.
    const declared = surface.controls.reduce((n, c) => n + c.tags, 0);
    expect(roleGatedButtons(src)).toHaveLength(declared);
  });
});

describe('the two derived conjuncts carry the role, not only their own conditions', () => {
  it('FinOps canApply is the inputs AND the role', () => {
    const src = code('FinOps.tsx');
    expect(src).toMatch(/const canApply = inputsReady && !roleBlocked;/);
    // And the hint about the INPUTS must not key off the role, or a read-only user is told
    // to preview again — advice they cannot act on, offered as the explanation.
    expect(src).toContain('previewedKey !== null && !inputsReady');
  });

  it('ValidationPanelUI treats an ABSENT gate prop as blocked, never as permission', () => {
    const src = code('ValidationPanelUI.tsx');
    // Two components take the gate as an optional prop. A default of "allowed" would make
    // forgetting the prop on a future call site look like permission.
    const blocked = src.match(/const roleBlocked = gate\?\.allowed !== true;/g) ?? [];
    expect(blocked).toHaveLength(2);
    // Counted, not `toContain`: one assertion is satisfied by either copy. THREE sites —
    // the notice, the ScoreBar for every criterion, and each PersonaCard.
    const passed = src.match(/gate=\{writeGate\}/g) ?? [];
    expect(passed).toHaveLength(3);
    // And ScoreBar must hand it on to the input that actually writes, or the criterion
    // score is gated on the bar and live on the control inside it.
    expect(src).toContain('<ScoreInput current={score} saving={saving} onSubmit={onScore} label={label} gate={gate} />');
  });
});

describe('the detectors can refuse', () => {
  const control: Control = {
    fires: 'handleArm',
    tags: 1,
    conjunct: 'gate.allowed',
    reason: 'gate.reason',
  };

  it('flags a button whose disabled lost the role conjunct', () => {
    const audit = auditControl(
      '<button onClick={handleArm} title={gate.reason ?? undefined}>Arm</button>',
      control,
    );
    expect(audit.tags).toBe(1);
    expect(audit.ungated).toHaveLength(1);
    expect(audit.untitled).toEqual([]);
  });

  it('flags a button whose title lost the reason', () => {
    const audit = auditControl(
      '<button onClick={handleArm} disabled={!gate.allowed}>Arm</button>',
      control,
    );
    expect(audit.ungated).toEqual([]);
    expect(audit.untitled).toHaveLength(1);
  });

  it('does not credit a conjunct sitting on a SIBLING control', () => {
    const audit = auditControl(
      '<button onClick={handleArm}>Arm</button>'
      + '<button onClick={other} disabled={!gate.allowed} title={gate.reason}>X</button>',
      control,
    );
    expect(audit.ungated).toHaveLength(1);
  });

  it('clears a correctly wired button, including one spanning lines', () => {
    const audit = auditControl(
      '<button\n  onClick={handleArm}\n  disabled={busy || !gate.allowed}\n'
      + '  title={gate.reason ?? undefined}\n>Arm</button>',
      control,
    );
    expect(audit.tags).toBe(1);
    expect(audit.ungated).toEqual([]);
    expect(audit.untitled).toEqual([]);
  });

  it('reports zero tags when the control is deleted, so the count assertion catches it', () => {
    expect(auditControl('<button onClick={other}>X</button>', control).tags).toBe(0);
  });

  it('is not credited by a COMMENT that quotes the conjunct', () => {
    const audit = auditControl(
      '/* disabled={!gate.allowed} title={gate.reason} */\n'
      + '<button onClick={handleArm}>Arm</button>',
      control,
    );
    expect(audit.ungated).toHaveLength(1);
    expect(audit.untitled).toHaveLength(1);
  });

  it('flags a write whose handler has no role guard, and clears one that has', () => {
    const methods = new Set(['armKillSwitch']);
    const ungated = guardedWrites(
      'const handleArm = async () => {\n  await fleetApi.armKillSwitch(id);\n};',
      methods,
    );
    expect(ungated).toEqual([{ handler: 'handleArm', method: 'armKillSwitch', guarded: false }]);

    const gated = guardedWrites(
      'const handleArm = async () => {\n  if (!gate.allowed) return;\n'
      + '  await fleetApi.armKillSwitch(id);\n};',
      methods,
    );
    expect(gated).toEqual([{ handler: 'handleArm', method: 'armKillSwitch', guarded: true }]);
  });

  it('does not credit a guard that sits in a LATER handler', () => {
    const rows = guardedWrites(
      'const handleArm = async () => {\n  await fleetApi.armKillSwitch(id);\n};\n'
      + 'const other = () => { if (!gate.allowed) return; };',
      new Set(['armKillSwitch']),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].guarded).toBe(false);
  });

  it('reads real write methods out of client.ts, and leaves the reads out', () => {
    // Worked examples both directions, so a parser that matched nothing could not pass the
    // handler assertions above by finding zero writes.
    expect(WRITE_METHODS.size).toBeGreaterThan(80);
    for (const m of [
      'createListing', 'deleteListing', 'publishListing', 'unpublishListing',
      'deprecateListing', 'updateListing', 'approveSubscription', 'denySubscription',
      'revokeSubscription', 'createPanel', 'submitFinding', 'updateCriterionScore',
      'finalizePanel', 'planCostControls', 'deployDashboard',
    ]) {
      expect(WRITE_METHODS.has(m)).toBe(true);
    }
    for (const m of ['listListings', 'listPanels', 'getPendingApprovals', 'budgets']) {
      expect(WRITE_METHODS.has(m)).toBe(false);
    }
  });
});

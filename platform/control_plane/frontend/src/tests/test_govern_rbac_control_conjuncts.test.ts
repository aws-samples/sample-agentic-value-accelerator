/**
 * EVERY CONTROL THAT TRIGGERS A GATED WRITE CARRIES THE ROLE CONJUNCT — ON THE CONTROL.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY A SECOND RBAC FILE, AND WHAT IT PINS THAT THE FIRST ONE CANNOT
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `test_govern_rbac_ui_gating.test.ts` derives two populations and answers two questions:
 * does a write-capable Govern component KNOW the caller's role, and does it gate at the
 * level the server requires. Both are necessary and neither is this one. Its awareness
 * detector is `/useCallerRole|roleGate\(|roleLevel/` over the file, so a component that
 * calls `roleGate` and then wires the result to NOTHING is indistinguishable there from one
 * that disables every button — the affordance can be deleted a control at a time and that
 * file stays green.
 *
 * That is not a hypothetical shape. It is the shape this repo keeps shipping: a gate
 * satisfied by the presence of a name rather than by the name being load-bearing. The
 * closest recorded instance is `enforce/ModelDenyPlanPanel.tsx`, which rendered "There is
 * no control here to apply this" at :190 while mounting the real apply arm at :418 — one
 * component asserting a thing and doing the opposite, 228 lines apart, with gates on both.
 *
 * ── THE POPULATION IS THE BUTTONS, PARSED ────────────────────────────────────────────────
 * Not a count of `gate.allowed` occurrences in the file — that is satisfied by any two
 * copies and says nothing about WHICH control holds them. `openingTags(code, 'button')`
 * walks every `<button` tag brace-depth aware (a JSX attribute value can contain `>`), and
 * the control is identified by the handler its own `onClick` names. So the assertion is
 * made against the tag that fires the write, and moving the conjunct off that tag onto a
 * sibling fails even though the file-level count is unchanged.
 *
 * The expected number of tags per handler is pinned as well, because without it a deleted
 * control passes: zero matching tags all satisfying "every matching tag is gated" is
 * vacuously true, and that is this repo's single most common unfailable-gate shape.
 *
 * ── WHAT IT DELIBERATELY DOES NOT CLAIM ──────────────────────────────────────────────────
 *   - It is not a security boundary. See the long note in `rbacGate.ts`; the server's 403
 *     is the enforcement and every surface here keeps its error path.
 *   - The CONTROL LIST IS HAND-KEPT, and this file says so rather than implying otherwise.
 *     A derived list would need a call graph from each `onClick` through the handlers to a
 *     write client, which `test_govern_rbac_ui_gating.test.ts` already builds one half of.
 *     The mitigation is the one CLAUDE.md names for a list with no independent population:
 *     a CARDINALITY PIN. Exact membership and exact per-handler counts, so shrinking this
 *     list is a diff against an assertion rather than a silently smaller gate.
 *   - It covers the five surfaces gated in this change only, named below. It is not a
 *     module-wide census and must not be read as one.
 */
import { readFileSync } from 'fs';
import { join, resolve } from 'path';

import { describe, expect, it } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const GOVERN = resolve(__dirname, '..', 'components', 'govern');
const read = (rel: string) => readFileSync(join(GOVERN, ...rel.split('/')), 'utf8');

interface Control {
  /** A string that appears in the opening tag of the control, naming what it fires. */
  fires: string;
  /** How many `<button>` tags name it. Pinned: a deleted control must not pass vacuously. */
  tags: number;
  /** The expression that must appear in that tag's `disabled`. */
  conjunct: string;
  /** The gate whose sentence must appear in that tag's `title`. */
  reason: string;
}

interface Surface {
  file: string;
  /**
   * The exact `roleGate(...)` calls, whitespace-collapsed. Pins THREE things at once: the
   * required level (which must mirror the server), the act phrase a user reads, and the
   * fact that the level argument is `roleRead ? roleLevel : null` rather than a value that
   * collapses UNKNOWN to read-only.
   */
  calls: string[];
  /** `{<gate>.reason && (` — the visible notice, one per distinct blocked level. */
  notices: string[];
  controls: Control[];
}

/**
 * THE LEVELS ARE THE SERVER'S, read out of the route table on 2026-11-12:
 *
 *   multicloud.py          POST/DELETE /configure/<provider>  Depends(require_admin)   ADMIN
 *   multicloud.py          POST /test-connection/{provider}   Role.OPERATOR         OPERATOR
 *   govern_regions.py:93   POST /regions/govern               Role.ADMIN               ADMIN
 *   govern_capacity.py:136 POST /capacity/request-increase    Role.ADMIN               ADMIN
 *   govern_data_sources.py:85 POST /data-sources/refresh      Role.OPERATOR         OPERATOR
 *
 * `require_admin` is a Cognito GROUP check in `core/security.py` rather than
 * `require_role(Role.ADMIN)`; the two agree, and
 * `backend/tests/test_govern_rbac_write_coverage.py::test_the_two_admin_checks_agree`
 * asserts the equivalence rather than assuming it. The level-vs-server comparison itself is
 * derived in `test_govern_rbac_ui_gating.test.ts`; what is pinned HERE is that each
 * individual control is wired to the gate at that level.
 */
const SURFACES: Surface[] = [
  {
    file: 'MultiCloudGovernance.tsx',
    calls: [
      // Written out twice rather than hoisted: the repo's "never coerce an unknown role"
      // detector reads the first ARGUMENT of each call, so a hoisted name is a hop it
      // cannot see through.
      "roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Storing or removing a connector credential')",
      "roleGate(roleRead ? roleLevel : null, 'OPERATOR', 'Testing a stored connector credential')",
    ],
    notices: ['{adminGate.reason && (', '{testGate.reason && ('],
    controls: [
      // ADMIN and OPERATOR on the SAME panel. Collapsing them would be wrong in both
      // directions: an operator refused a test the server permits, or offered a save it
      // will 403.
      { fires: 'handleSaveConfig', tags: 1, conjunct: 'adminGate.allowed', reason: 'adminGate.reason' },
      { fires: 'handleDeleteConfig', tags: 1, conjunct: 'adminGate.allowed', reason: 'adminGate.reason' },
      { fires: 'handleTestConnection', tags: 1, conjunct: 'testGate.allowed', reason: 'testGate.reason' },
    ],
  },
  {
    file: 'RegionDiscoveryPrompt.tsx',
    calls: ["roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Bringing a region under governance')"],
    notices: ['{gate.reason && ('],
    controls: [
      { fires: 'pullIn', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
    ],
  },
  {
    file: 'finops/CapacityManagement.tsx',
    calls: ["roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Requesting a quota increase')"],
    notices: ['{gate.reason && ('],
    controls: [
      // TWO entry buttons (the quota table and the at-risk sidebar) plus the write itself.
      // The entry buttons are gated because the modal they open is the request form and
      // nothing else — a viewer has no read in there they cannot see on the row.
      { fires: 'handleRequestIncrease', tags: 2, conjunct: 'gate.allowed', reason: 'gate.reason' },
      { fires: 'submitIncreaseRequest', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
    ],
  },
  {
    file: 'operations/CapacityPlanning.tsx',
    calls: ["roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Filing a quota-increase request with AWS')"],
    notices: ['{gate.reason && ('],
    controls: [
      { fires: 'handleRequestIncrease', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      // "New Request", on a different tab from the row buttons, opens the same modal.
      { fires: 'setShowRequestModal(true)', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
      // The submit reads `submitBlocked` because THREE expressions used to restate its
      // conditions (disabled, title, and the className ternary that greys it) and a
      // conjunct added to two of three yields a control that looks live and refuses.
      // `submitBlocked`'s own definition is asserted to contain the role below.
      { fires: 'handleSubmitIncrease', tags: 1, conjunct: 'submitBlocked', reason: 'gate.reason' },
    ],
  },
  {
    file: 'ConnectionWizard.tsx',
    calls: ["roleGate(roleRead ? roleLevel : null, 'OPERATOR', 'Forcing a data-source re-probe')"],
    notices: ['{gate.reason && ('],
    controls: [
      { fires: 'handleRefresh', tags: 1, conjunct: 'gate.allowed', reason: 'gate.reason' },
    ],
  },
];

/** `roleGate(...)` calls in `code`, whitespace-collapsed, for comparison against `calls`. */
export function gateCalls(code: string): string[] {
  return (code.match(/roleGate\([^)]*?\)/gs) ?? []).map((c) => c.replace(/\s+/g, ' '));
}

/**
 * Every `<button>` tag naming `fires`, and whether each is wired to `conjunct`/`reason`.
 *
 * Exported and fired at a synthetic offender below: a detector that has only ever run
 * against clean input is not known to refuse anything. This repo shipped a BLOCKING secret
 * scanner whose self-test iterated its own fixture list and therefore could not fail.
 */
export function auditControl(code: string, control: Control): { tags: number; ungated: string[]; untitled: string[] } {
  const tags = openingTags(code, 'button').filter((t) => t.includes(control.fires));
  return {
    tags: tags.length,
    ungated: tags.filter((t) => !t.includes(control.conjunct)).map((t) => t.replace(/\s+/g, ' ')),
    untitled: tags.filter((t) => !t.includes(control.reason)).map((t) => t.replace(/\s+/g, ' ')),
  };
}

describe('each gated surface gates at the server’s level, with the act named', () => {
  for (const surface of SURFACES) {
    it(`${surface.file}: the roleGate calls are exactly as declared`, () => {
      // Over `codeOnly`, because a positive source assertion against RAW text is satisfied
      // by the comment that DESCRIBES the line — three recorded instances in this repo,
      // including a `toContain('apply: true')` that passed over a call mutated to false.
      const calls = gateCalls(codeOnly(read(surface.file)));
      expect(calls).toEqual(surface.calls);
    });

    it(`${surface.file}: the blocked reason is RENDERED, not only in a tooltip`, () => {
      const code = codeOnly(read(surface.file));
      for (const notice of surface.notices) {
        // One per DISTINCT blocked level. MultiCloud has two because it genuinely has two
        // refusals: an operator may test a credential they may not store.
        expect(code.split(notice)).toHaveLength(2);
      }
      // Heroicons via the Icon component, never an emoji — and one lock per notice.
      expect(code.match(/name="lock-closed"/g) ?? []).toHaveLength(surface.notices.length);
    });
  }
});

describe('every control that fires a gated write carries the conjunct', () => {
  for (const surface of SURFACES) {
    for (const control of surface.controls) {
      it(`${surface.file}: ${control.fires} is disabled by ${control.conjunct}`, () => {
        const audit = auditControl(codeOnly(read(surface.file)), control);
        // The COUNT first. Without it a deleted or renamed control passes vacuously —
        // "every matching tag is gated" over zero tags is true.
        expect(audit.tags).toBe(control.tags);
        expect(audit.ungated).toEqual([]);
        expect(audit.untitled).toEqual([]);
      });
    }
  }

  it('CapacityPlanning’s submitBlocked is the role AND the preflight, not one of them', () => {
    const code = codeOnly(read('operations/CapacityPlanning.tsx'));
    // The whole construct, not a fragment: `!gate.allowed` alone would be satisfied by the
    // handler's own re-check a few lines below.
    expect(code).toContain(
      'const submitBlocked = submittingIncrease || preflightBlock !== null || !gate.allowed;',
    );
  });

  it('no surface collapses an unreadable role to read-only', () => {
    // UNKNOWN IS NOT VIEWER: a failed identity read must not tell an admin they lack a role
    // they hold. `roleGate` reports `role-unknown` as its own blocker with its own
    // sentence, so the defect would be a caller defaulting the level before passing it.
    for (const surface of SURFACES) {
      const code = codeOnly(read(surface.file));
      expect(code).toContain('useCallerRole()');
      expect(code).toContain('roleRead ? roleLevel : null');
      expect(code).not.toMatch(/roleLevel\s*\?\?\s*(?:0|ROLE\.VIEWER)/);
    }
  });
});

describe('the detector can refuse', () => {
  const control: Control = {
    fires: 'handleSaveConfig',
    tags: 1,
    conjunct: 'adminGate.allowed',
    reason: 'adminGate.reason',
  };

  it('flags a button whose disabled lost the role conjunct', () => {
    const audit = auditControl(
      '<button onClick={handleSaveConfig} disabled={configSaving} title={adminGate.reason ?? undefined}>Save</button>',
      control,
    );
    expect(audit.tags).toBe(1);
    expect(audit.ungated).toHaveLength(1);
    expect(audit.untitled).toEqual([]);
  });

  it('flags a button whose title lost the reason', () => {
    const audit = auditControl(
      '<button onClick={handleSaveConfig} disabled={configSaving || !adminGate.allowed}>Save</button>',
      control,
    );
    expect(audit.ungated).toEqual([]);
    expect(audit.untitled).toHaveLength(1);
  });

  it('does not credit a conjunct that sits on a SIBLING control', () => {
    // The whole reason the population is the parsed tag rather than a file-level count.
    const audit = auditControl(
      '<button onClick={handleSaveConfig} disabled={configSaving}>Save</button>\n'
      + '<button onClick={other} disabled={!adminGate.allowed} title={adminGate.reason}>X</button>',
      control,
    );
    expect(audit.tags).toBe(1);
    expect(audit.ungated).toHaveLength(1);
  });

  it('clears a correctly wired button', () => {
    const audit = auditControl(
      '<button\n  onClick={handleSaveConfig}\n  disabled={configSaving || !adminGate.allowed}\n'
      + '  title={adminGate.reason ?? undefined}\n>Save</button>',
      control,
    );
    expect(audit).toEqual({ tags: 1, ungated: [], untitled: [] });
  });

  it('reports zero tags when the control is gone, so the count assertion is what catches it', () => {
    const audit = auditControl('<button onClick={unrelated}>No</button>', control);
    expect(audit.tags).toBe(0);
    // Both lists are empty — vacuously clean. This is why `tags` is asserted first.
    expect(audit.ungated).toEqual([]);
  });
});

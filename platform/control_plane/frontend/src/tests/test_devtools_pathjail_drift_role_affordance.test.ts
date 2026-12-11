/**
 * THE ROLE VERDICT HAS TO REACH A `disabled`, NOT JUST BE COMPUTED.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS PINS, AND WHY IT IS NOT WHAT THE NEIGHBOURING GATE PINS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `test_govern_rbac_ui_gating.test.ts` derives, properly, two things about every Govern
 * component that writes: that it KNOWS the caller's role, and that the level it passes to
 * `roleGate` is the level the server requires. Both matter. Neither says the verdict changes
 * anything on screen.
 *
 * A component can therefore satisfy that gate completely while ignoring its own answer:
 *
 *     const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Arming');
 *     // ...and no control consults `gate`.
 *
 * `roleAware` is true, `gated` is `['ADMIN']`, the level is right, every assertion there
 * passes, and a read-only user is still handed a live button. That is the repo's own
 * recurring shape — a gate satisfied by the artefact that DESCRIBES the fix rather than by
 * the fix (`toContain('apply: true')` passing over a call mutated to `apply: false`, because
 * the docblock said the words). So this file asserts the wiring, which is the part the
 * declaration cannot imply.
 *
 * ── THE FOUR FILES, AND THE CARDINALITY PIN ──────────────────────────────────────────────
 * The population here is DECLARED, and that is a deliberate, disclosed choice rather than an
 * oversight: the honest independent population — "the controls that can trigger a write" —
 * is already derived next door, and re-deriving it with a second parser is how two gates end
 * up disagreeing about which component writes. This repo has 29 recorded instances of a
 * hand-kept list summed over ITSELF, so the device used instead is the one `CLAUDE.md`
 * prescribes when no independent superset exists: an EXACT count, so shrinking the gate is a
 * diff against an assertion rather than a green run.
 *
 * An exact count is also robust in both directions, which a floor is not. If the detector
 * over-matches, the count goes UP and the test fails; if a conjunct is deleted, it goes DOWN
 * and the test fails. A `toBeGreaterThan` would have been satisfied by either.
 *
 * ── THE ONE ASSERTION WORTH HAVING: TWO LEVELS ON ONE SCREEN ─────────────────────────────
 * `DevToolsGovernance.tsx` mixes them. Its kill switch and its harness-policy `PUT` are
 * ADMIN; resolving a drift finding is OPERATOR. Gating the whole page at ADMIN — the obvious
 * simplification, ADMIN being the strongest level present — passes the neighbouring gate's
 * level assertions (ADMIN *is* required by one of its calls, and it *is* the strongest) and
 * tells an operator they may not take the one act they are entitled to. Confidently wrong,
 * which is worse than ungated. So the drift button is asserted to carry the OPERATOR blocker
 * and NOT the ADMIN one, by name.
 *
 * ── WHAT THIS DOES NOT CLAIM ─────────────────────────────────────────────────────────────
 * Nothing here is a security boundary; see the long note in `rbacGate.ts`. There is no DOM
 * in this suite (no jsdom, and the vitest include is `src/**\/*.test.ts`), so these are
 * source assertions over `codeOnly(...)` — comments stripped, for the reason that helper
 * exists. A green run means the blocker is wired into the attribute, not that a browser
 * rendered it disabled.
 */

import { readFileSync } from 'fs';
import { join, resolve } from 'path';

import { describe, expect, it } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const GOVERN = resolve(__dirname, '..', 'components', 'govern');

/** Comments stripped: a positive source assertion is otherwise met by the comment. */
const read = (file: string) => codeOnly(readFileSync(join(GOVERN, file), 'utf8'));

// ─────────────────────────────────────────────────────────────────────────────────────────
// Detectors. Exported and pure, so they can be fired at a synthetic offender below — a
// check that has only ever run against clean input is not known to refuse anything.
// ─────────────────────────────────────────────────────────────────────────────────────────

export interface DeclaredGate {
  /** The const the verdict is assigned to, e.g. `gate`, `adminGate`. */
  variable: string;
  /** The level passed to `roleGate`. */
  requires: string;
}

/**
 * Every `const <x> = roleGate(..., '<LEVEL>', ...)` in the source.
 *
 * `[^)]*?` before the literal, matching the neighbouring gate's own pattern, so a call whose
 * first argument contains a `)` would be missed by BOTH. Keeping the two readers identical
 * is the point: a file that one sees and the other does not is the drift this comment is
 * warning about.
 */
export function declaredGates(code: string): DeclaredGate[] {
  return [
    ...code.matchAll(/const\s+(\w+)\s*=\s*roleGate\([^)]*?['"](VIEWER|OPERATOR|ADMIN)['"]/g),
  ].map((m) => ({ variable: m[1], requires: m[2] }));
}

/**
 * The identifiers that carry a gate's verdict, transitively.
 *
 * Seeded with `const <b> = !<gate>.allowed` and then closed over any `const` whose
 * right-hand side mentions a name already in the set. One real indirection needs this:
 * `GuardrailSpotCheck` disables on `!ready`, where `ready` is
 * `canRunCheck(...) && !roleBlocked` — the blocker as an EXTRA conjunct, which is the shape
 * the brief requires, and a detector that only looked for the bare name would call that
 * file ungated and be wrong.
 *
 * Over-matching here is SAFE by construction: a wrongly-included name can only add buttons
 * to the count, and the count is asserted exactly.
 */
export function verdictCarriers(code: string, gates: DeclaredGate[]): string[] {
  const names = new Set<string>();
  for (const g of gates) {
    for (const m of code.matchAll(
      new RegExp(`const\\s+(\\w+)\\s*=\\s*!\\s*${g.variable}\\.allowed`, 'g'),
    )) {
      names.add(m[1]);
    }
  }
  // Props carry the verdict across a component boundary (`RuleRow`, `FindingsTable`,
  // `AddRuleForm` all take it as one), and a prop declaration is not a `const`. They are
  // named identically to the page-level boolean on purpose, so the seed covers them.
  for (let pass = 0; pass < 6; pass += 1) {
    const before = names.size;
    for (const m of code.matchAll(/const\s+(\w+)\s*=\s*([^;]+);/g)) {
      const [, name, rhs] = m;
      if (names.has(name)) continue;
      if ([...names].some((n) => new RegExp(`\\b${n}\\b`).test(rhs))) names.add(name);
    }
    if (names.size === before) break;
  }
  return [...names].sort();
}

/**
 * The expression inside `<attr>={...}` on one opening tag, brace-balanced.
 *
 * Not `attr=\{([^}]*)\}`: `disabled={busy !== null || roleBlocked}` is fine for that, but
 * `title={roleReason ?? (rule.persisted === false ? `...${x}` : 'y')}` is not, and a
 * truncated read is a FALSE PASS — it would drop exactly the conjunct this file is here to
 * find.
 */
export function attrExpr(tag: string, attr: string): string | null {
  const open = new RegExp(`\\b${attr}=\\{`).exec(tag);
  if (!open) return null;
  const start = open.index + open[0].length;
  let depth = 1;
  let i = start;
  for (; i < tag.length && depth > 0; i += 1) {
    if (tag[i] === '{') depth += 1;
    else if (tag[i] === '}') depth -= 1;
  }
  return tag.slice(start, i - 1);
}

/** The `<button>` tags whose `disabled` consults one of `carriers`. */
export function roleBlockedButtons(code: string, carriers: string[]): string[] {
  if (carriers.length === 0) return [];
  const re = new RegExp(`\\b(?:${carriers.join('|')})\\b`);
  return openingTags(code, 'button').filter((tag) => {
    const expr = attrExpr(tag, 'disabled');
    return expr !== null && re.test(expr);
  });
}

/** The `<button>` tags whose `onClick` names `handler`. */
export function buttonsCalling(code: string, handler: string): string[] {
  const re = new RegExp(`\\b${handler}\\b`);
  return openingTags(code, 'button').filter((tag) => {
    const expr = attrExpr(tag, 'onClick');
    return expr !== null && re.test(expr);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────
// The four surfaces
// ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * EXACT counts, not floors. Each is the number of `<button>`s on that surface whose
 * `disabled` consults the role verdict, counted from the file after the gating landed:
 *
 *   PathJailEditor        6  toggle, edit, delete (per rule row) + Add Rule, Add Your First
 *                            Rule, and the drawer's Create/Update
 *   PolicyDriftDashboard  4  row tick, bulk resolve, expanded row, drawer confirm
 *   DevToolsGovernance    4  kill switch, policy Edit, policy Save (ADMIN) + drift tick
 *                            (OPERATOR)
 *   GuardrailSpotCheck    1  the one billed-check button
 *
 * A control added later without the blocker does not move these, which is the limit of a
 * cardinality pin and the reason the neighbouring gate's derived population exists. What
 * this catches is the regression: a conjunct deleted, or a whole file's wiring reverted.
 */
interface Surface {
  file: string;
  blockedButtons: number;
  levels: string[];
  /**
   * `<gateVariable>` -> how many `{<it>.reason && (` notices it renders.
   *
   * COUNTED, not `toContain`-ed, and that is a correction to this file's own first draft.
   * `PolicyDriftDashboard` renders the notice TWICE — once on the page and once inside the
   * resolve drawer, because the drawer is an overlay and hides the page copy — so a single
   * `toContain` was satisfied by either one and deleting the drawer copy passed. The repo's
   * standing rule: when a guard must exist in two places, count the matches.
   *
   * `PathJailEditor`'s second notice is keyed on the PROP (`roleReason`), not on `gate`, so
   * it is counted separately below rather than folded in here.
   */
  notices: Record<string, number>;
}

const SURFACES: Surface[] = [
  { file: 'PathJailEditor.tsx', blockedButtons: 6, levels: ['ADMIN'], notices: { gate: 1 } },
  {
    file: 'PolicyDriftDashboard.tsx',
    blockedButtons: 4,
    levels: ['OPERATOR'],
    notices: { gate: 2 },
  },
  {
    file: 'DevToolsGovernance.tsx',
    blockedButtons: 4,
    levels: ['ADMIN', 'OPERATOR'],
    // Two for ADMIN: the kill-switch popover and the harness-policy drawer, both overlays.
    notices: { adminGate: 2, operatorGate: 1 },
  },
  { file: 'GuardrailSpotCheck.tsx', blockedButtons: 1, levels: ['OPERATOR'], notices: { gate: 1 } },
];

describe.each(SURFACES)('$file wires its role verdict into its controls', ({
  file,
  blockedButtons,
  levels,
  notices,
}) => {
  const code = read(file);
  const gates = declaredGates(code);
  const carriers = verdictCarriers(code, gates);

  it('declares exactly the levels the server requires of it, and no others', () => {
    // Exact, both directions: an extra level is a control gated above what the server
    // asks (an operator refused an act they hold), a missing one is a control not gated
    // at all.
    expect([...new Set(gates.map((g) => g.requires))].sort()).toEqual([...levels].sort());
  });

  it('derives a blocker from every gate it declares', () => {
    // A `roleGate` call whose verdict is never turned into a boolean is a computation with
    // no consumer — the exact shape this file exists to refuse.
    expect(gates.length).toBeGreaterThan(0);
    expect(carriers.length).toBeGreaterThanOrEqual(gates.length);
  });

  it('passes `roleRead ? roleLevel : null`, so the first paint does not accuse', () => {
    // UNKNOWN is not VIEWER. Passing `roleLevel` bare would read as VIEWER-shaped before
    // the identity read settles only if the hook defaulted it — it does not, it stays
    // null — but passing the raw value also means a SETTLED failed read is indistinguishable
    // from an unsettled one. The ternary is what keeps `role-unknown` meaningful.
    const calls = [...code.matchAll(/roleGate\(([^,]+),/g)].map((m) => m[1].trim());
    expect(calls.length).toBe(gates.length);
    for (const arg of calls) expect(arg).toBe('roleRead ? roleLevel : null');
  });

  it('renders the reason visibly, with a lock icon and not as a bare tooltip', () => {
    // A `title=` is the reason a user finds AFTER wondering why a button is dead. Asserted
    // over code, so the docblock above cannot satisfy it — and COUNTED, so deleting one of
    // two copies cannot be satisfied by the other.
    expect(Object.keys(notices).sort()).toEqual(gates.map((g) => g.variable).sort());
    for (const [variable, count] of Object.entries(notices)) {
      const found = code.match(
        new RegExp(`\\{\\s*${variable}\\.reason && \\(`, 'g'),
      );
      expect(found).toHaveLength(count);
    }
    expect(code).toContain('name="lock-closed"');
  });

  it('consults the blocker on exactly the expected number of buttons', () => {
    const blocked = roleBlockedButtons(code, carriers);
    expect(blocked).toHaveLength(blockedButtons);
  });

  it('puts the reason on every control it disables', () => {
    // A disabled button with no explanation reachable from it is the defect in a smaller
    // form. `title=` is the floor; the visible notice above is the real answer.
    const blocked = roleBlockedButtons(code, carriers);
    const untitled = blocked.filter((tag) => {
      const t = attrExpr(tag, 'title');
      // CASE-INSENSITIVE, and that is not cosmetic: the reason arrives as `gate.reason` on
      // a page-level control and as the prop `roleReason` inside `RuleRow` /
      // `FindingsTable`. A `/reason/` match reported five correctly-titled buttons as
      // untitled — a FALSE FAILURE, which is how a gate gets weakened to make it pass.
      return t === null || !/reason/i.test(t);
    });
    expect(untitled).toEqual([]);
  });
});

describe('DevToolsGovernance gates PER CONTROL, because its two acts are not one level', () => {
  const code = read('DevToolsGovernance.tsx');
  const gates = declaredGates(code);

  it('declares an ADMIN gate and an OPERATOR gate, distinctly', () => {
    const byLevel = Object.fromEntries(gates.map((g) => [g.requires, g.variable]));
    expect(Object.keys(byLevel).sort()).toEqual(['ADMIN', 'OPERATOR']);
    expect(byLevel.ADMIN).not.toEqual(byLevel.OPERATOR);
    // Paired with a positive assertion: `not.toBe` PASSES on `undefined`, so a deleted
    // gate would otherwise satisfy the line above while asserting nothing.
    expect(typeof byLevel.ADMIN).toBe('string');
    expect(typeof byLevel.OPERATOR).toBe('string');
  });

  it('blocks the drift resolve at OPERATOR and NOT at ADMIN', () => {
    // THE assertion. Resolving is the one act on this page an operator holds; inheriting
    // the kill switch's ADMIN would refuse them, and would pass the level gate next door
    // because ADMIN is genuinely required by another of this file's calls.
    const buttons = buttonsCalling(code, 'handleResolveDriftFinding');
    expect(buttons).toHaveLength(1);
    const disabled = attrExpr(buttons[0], 'disabled');
    expect(disabled).toContain('operatorBlocked');
    expect(disabled).not.toContain('adminBlocked');
    // The pre-existing in-flight guard is still a conjunct: gating must not regress a
    // disable condition that was already there.
    expect(disabled).toContain('driftResolving');
  });

  it('blocks the kill switch and the policy save at ADMIN and NOT at OPERATOR', () => {
    for (const handler of ['handleKillswitchToggle', 'handleHarnessPolicySave']) {
      const buttons = buttonsCalling(code, handler);
      expect(buttons).toHaveLength(1);
      const disabled = attrExpr(buttons[0], 'disabled');
      expect(disabled).toContain('adminBlocked');
      expect(disabled).not.toContain('operatorBlocked');
    }
  });

  it('keeps the two blockers off the same control', () => {
    const both = openingTags(code, 'button').filter((tag) => {
      const d = attrExpr(tag, 'disabled') ?? '';
      return d.includes('adminBlocked') && d.includes('operatorBlocked');
    });
    // One control cannot need two different levels. If this ever fires, one of the two is
    // wrong and the surface is refusing someone the server would allow.
    expect(both).toEqual([]);
  });
});

describe('PathJailEditor gates the toggle, which does not look like a write', () => {
  const code = read('PathJailEditor.tsx');

  it('disables the enable/disable toggle on both rule tables', () => {
    // `PUT /rules/{id}` either way, and the built-in table's toggle is the higher-
    // consequence of the two: it can turn off a credential-blocking pattern. One
    // `RuleRow` serves both tables, so the pin is on the prop reaching it TWICE.
    expect(code.match(/roleBlocked=\{roleBlocked\}/g)).toHaveLength(3);
    expect(buttonsCalling(code, 'onToggle')).toHaveLength(1);
    expect(attrExpr(buttonsCalling(code, 'onToggle')[0], 'disabled')).toBe('roleBlocked');
  });

  it('ADDS the blocker to the drawer save, and does not REPLACE the guard already there', () => {
    // FOUND BY MUTATION, and it survived the first version of this file. Rewriting
    // `disabled={!pattern.trim() || roleBlocked}` as `disabled={roleBlocked}` passed every
    // other assertion here: the button is still counted as role-blocked, still titled, and
    // the level is still ADMIN — while an admin can now submit an EMPTY pattern, which the
    // server would 422. "Add the role blocker as an extra conjunct" is only checkable if
    // the other conjunct is asserted too, and the equivalent assertion for
    // `DevToolsGovernance` (`driftResolving`) is what killed the same mutation there.
    const save = buttonsCalling(code, 'handleSubmit');
    expect(save).toHaveLength(1);
    const disabled = attrExpr(save[0], 'disabled');
    expect(disabled).toContain('roleBlocked');
    expect(disabled).toContain('!pattern.trim()');
  });

  it('leaves the VIEWER-level test calls ungated', () => {
    // `POST /test` and `POST /test-pattern` are `require_role(Role.VIEWER)`. Disabling them
    // would withhold a read every role is entitled to — over-gating is its own defect, and
    // a counted assertion is what tells the two apart.
    const testButtons = openingTags(code, 'button').filter((tag) => {
      const click = attrExpr(tag, 'onClick') ?? '';
      return /handleTest|runTest/.test(click);
    });
    expect(testButtons.length).toBeGreaterThan(0);
    for (const tag of testButtons) {
      expect(attrExpr(tag, 'disabled') ?? '').not.toContain('roleBlocked');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// The detectors can refuse
// ─────────────────────────────────────────────────────────────────────────────────────────

describe('the detector refuses a synthetic offender', () => {
  const COMPUTED_BUT_IGNORED = `
    const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Arming');
    const roleBlocked = !gate.allowed;
    export default function X() {
      return <button onClick={arm} disabled={busy}>Arm</button>;
    }
  `;

  it('finds the gate and the blocker but NO blocked control', () => {
    const gates = declaredGates(COMPUTED_BUT_IGNORED);
    expect(gates).toEqual([{ variable: 'gate', requires: 'ADMIN' }]);
    const carriers = verdictCarriers(COMPUTED_BUT_IGNORED, gates);
    expect(carriers).toContain('roleBlocked');
    // The whole point: role-aware, right level, and the button is live.
    expect(roleBlockedButtons(COMPUTED_BUT_IGNORED, carriers)).toEqual([]);
  });

  it('clears the same component once the conjunct is added', () => {
    const fixed = COMPUTED_BUT_IGNORED.replace('disabled={busy}', 'disabled={busy || roleBlocked}');
    const gates = declaredGates(fixed);
    expect(roleBlockedButtons(fixed, verdictCarriers(fixed, gates))).toHaveLength(1);
  });

  it('follows the verdict through one indirection, as GuardrailSpotCheck needs', () => {
    const indirect = `
      const gate = roleGate(roleRead ? roleLevel : null, 'OPERATOR', 'Checking');
      const roleBlocked = !gate.allowed;
      const ready = canRunCheck(a, b, c) && !roleBlocked;
      <button onClick={run} disabled={!ready}>Go</button>
    `;
    const gates = declaredGates(indirect);
    const carriers = verdictCarriers(indirect, gates);
    expect(carriers).toContain('ready');
    expect(roleBlockedButtons(indirect, carriers)).toHaveLength(1);
  });

  it('reads a brace-nested attribute without truncating it', () => {
    // A `[^}]*` reader returns `roleReason ?? (x.y === false ? \`a${b}\` : 'c'` here and
    // would miss a conjunct sitting after the nested brace.
    const tag = "<button disabled={busy || roleBlocked} title={roleReason ?? (p === false ? `a${b}` : 'c')}>";
    expect(attrExpr(tag, 'disabled')).toBe('busy || roleBlocked');
    expect(attrExpr(tag, 'title')).toBe("roleReason ?? (p === false ? `a${b}` : 'c')");
  });

  it('does not mistake a comment for a wired control', () => {
    // `read()` strips comments for this reason; proven rather than assumed.
    const commented = codeOnly(`
      /* const gate = roleGate(roleLevel, 'ADMIN', 'Arming'); */
      // <button disabled={roleBlocked}>Arm</button>
      const x = 1;
    `);
    expect(declaredGates(commented)).toEqual([]);
    expect(roleBlockedButtons(commented, ['roleBlocked'])).toEqual([]);
  });
});

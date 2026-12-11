/**
 * THE CALLER'S ROLE, AND WHETHER IT MAY TAKE A GIVEN ACT.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Operator direction, 2026-11-11: AVA is "developing AVA Govern as a AI control plane",
 * and the platform has three roles — admin, operator, read-only — so Govern must express
 * "whom can do what in the platform and take action".
 *
 * The BACKEND enforces this correctly: all 111 Govern write endpoints carry
 * `require_role(...)`, asserted by `backend/tests/test_govern_rbac_write_coverage.py`. The
 * gap was the UI. Measured 2026-11-12 by deriving write-capable client methods out of
 * `api/client.ts` and matching their call sites: **27 Govern components issue a qualified
 * write call and only 4 knew the caller's role.** The other 23 offer the control to
 * everyone and let the server's 403 be the first time a read-only user learns they cannot
 * use it.
 *
 * A control plane that only answers "who may act" with an error after the attempt is not
 * answering it. So the affordance has to know, and the reason has to be on screen BEFORE
 * the click.
 *
 * ── ONE SOURCE, MIRRORING THE SERVER ─────────────────────────────────────────────────────
 * `evals/runProbeDerive.ts` and `writes/modelWriteDerive.ts` had each declared their own
 * `OPERATOR_ROLE_LEVEL = 1` and their own blocker wording. Two copies of a number that
 * mirrors `backend/src/core/rbac.py` is two places to get it wrong, so the levels live
 * here now and `test_govern_rbac_ui_gating.test.ts` asserts they match the Python enum
 * parsed out of that file — not a transcription anyone has to remember.
 *
 * ── UNKNOWN IS NOT `VIEWER`, AND THAT IS THE WHOLE DESIGN ────────────────────────────────
 * If the identity read FAILS, `roleLevel` is `null`. That must NOT collapse to "read-only":
 *
 *   - Treating unknown as VIEWER disables a control an admin is entitled to use, and tells
 *     them they lack a role they actually have.
 *   - Treating unknown as permitted offers an act that the server will refuse, which is the
 *     defect this file exists to remove.
 *
 * So `null` is its own blocker with its own sentence, exactly as the two derives it
 * replaces already did ("the identity read failed rather than returning VIEWER, and
 * unknown is not permission"). This is the same honest-degrade rule the rest of the module
 * applies to measurements: a failed read is UNKNOWN, never a reassuring default.
 *
 * ── WHY IT DOES NOT REPLACE THE SERVER CHECK ─────────────────────────────────────────────
 * Nothing here is a security boundary. The browser can be made to say anything, and
 * `USE_DEV_AUTH=true` locally treats every request as an admin. This is an AFFORDANCE: it
 * stops a user discovering their permissions by being refused. The 403 remains the
 * enforcement, and a surface must still handle it.
 */

/** Mirrors `backend/src/core/rbac.py::Role`. Asserted equal by a gate, not trusted. */
export const ROLE = {
  VIEWER: 0,
  OPERATOR: 1,
  ADMIN: 2,
} as const;

export type RoleName = keyof typeof ROLE;

/** Why an act is unavailable. `null` when it is available. */
export type RoleBlocker = 'role-unknown' | 'role-insufficient';

export interface RoleGate {
  /** True only when the role is KNOWN and sufficient. */
  allowed: boolean;
  blocker: RoleBlocker | null;
  /** A sentence to render beside the disabled control. `null` when allowed. */
  reason: string | null;
  /** The role the server requires, for a tooltip or a help link. */
  requires: RoleName;
}

/** Lowercase, for prose: "needs the operator role". */
export function roleWord(role: RoleName): string {
  return role.toLowerCase();
}

/**
 * May this caller take an act the server gates at `requires`?
 *
 * `act` is a short noun phrase for the sentence — "arming the kill switch", "attaching the
 * Deny". It is required rather than defaulted because a generic "this action" is what makes
 * a disabled button unexplainable, and every call site knows its own verb.
 */
export function roleGate(
  roleLevel: number | null | undefined,
  requires: RoleName,
  act: string,
): RoleGate {
  if (roleLevel === null || roleLevel === undefined) {
    return {
      allowed: false,
      blocker: 'role-unknown',
      requires,
      reason:
        `Your role could not be read, so whether you may take this act is UNKNOWN — the `
        + `identity read failed rather than returning read-only, and unknown is not `
        + `permission. ${act} needs the ${roleWord(requires)} role. Reload, or check `
        + `whether you are signed in.`,
    };
  }
  if (roleLevel < ROLE[requires]) {
    return {
      allowed: false,
      blocker: 'role-insufficient',
      requires,
      reason:
        `${act} needs the ${roleWord(requires)} role, and the server refuses anything `
        + `lower. Your role is read-only or operator-level; ask an `
        + `${roleWord(requires)} to take this act.`,
    };
  }
  return { allowed: true, blocker: null, reason: null, requires };
}

/**
 * The role name a level corresponds to, for displaying what the caller IS.
 *
 * Returns `null` for an unknown level rather than guessing the nearest one — the same
 * reason `roleGate` keeps `role-unknown` separate.
 */
export function roleNameFor(roleLevel: number | null | undefined): RoleName | null {
  if (roleLevel === null || roleLevel === undefined) return null;
  const match = (Object.keys(ROLE) as RoleName[])
    .filter((n) => ROLE[n] <= roleLevel)
    .sort((a, b) => ROLE[b] - ROLE[a])[0];
  return match ?? null;
}

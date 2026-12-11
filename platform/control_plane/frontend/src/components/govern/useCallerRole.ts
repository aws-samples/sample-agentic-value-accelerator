/**
 * The caller's role level, for deciding whether to offer an act.
 *
 * Extracted 2026-11-12 with `rbacGate.ts`. Before it, the two components that knew the
 * caller's role each carried their own copy of an identity fetch — and 23 others that can
 * issue a write carried none.
 *
 * ── IT READS THE APP'S EXISTING CONTEXT, AND THE FIRST VERSION DID NOT ───────────────────
 * This hook originally ran its own `userApi.getCurrentUser()` in a `useEffect`. That was
 * wrong twice over, and both faults were already paid for elsewhere in this app:
 *
 *   - `contexts/UserContext.tsx` ALREADY fetches that endpoint once, at the provider, and
 *     already carries `role_level`. A per-component fetch meant one extra request for every
 *     gated surface on a screen — and every Govern route renders inside `UserProvider`
 *     (`App.tsx:141` wraps `<Routes>` at :152), so the context is never actually absent.
 *   - Two independent reads of the same fact can disagree. One component would then disable
 *     a control while its neighbour offered it, with no way to tell which was right.
 *
 * So the role has ONE source now. The hook keeps its original signature, which is why the
 * surfaces that adopted it need no change.
 *
 * ── `roleLevel === null` MEANS UNKNOWN, NOT READ-ONLY ────────────────────────────────────
 * That is a DISTINCT state and callers must keep it distinct — see the long note in
 * `rbacGate.ts`. A missing user, a failed fetch, or a missing provider all leave the level
 * `null` rather than defaulting to `ROLE.VIEWER`, which would tell an admin they lack a
 * role they hold.
 *
 * `read` goes true when the provider has settled either way, so a surface can distinguish
 * "still loading" from "answered, and the answer is unknown". Because the fetch now happens
 * once at app start, a user navigating to a Govern page normally finds it already settled —
 * the per-component version flashed a "your role could not be read" message on every mount.
 */
import { useContext } from 'react';

import { UserContext } from '../../contexts/UserContext';

export interface CallerRole {
  /** From `userApi.getCurrentUser().role_level`, via `UserContext`. null = UNKNOWN. */
  roleLevel: number | null;
  /** True once the identity read has settled, successfully or not. */
  read: boolean;
}

export function useCallerRole(): CallerRole {
  const ctx = useContext(UserContext);
  // No provider: nothing has been read, and the role is unknown. Deliberately not a throw
  // (that is `useUser`'s contract) and deliberately not VIEWER.
  if (!ctx) return { roleLevel: null, read: false };
  // Only a NUMBER is a role. A missing or malformed field is unknown, not viewer.
  const level = typeof ctx.user?.role_level === 'number' ? ctx.user.role_level : null;
  return { roleLevel: level, read: !ctx.isLoading };
}

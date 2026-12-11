/**
 * IS COGNITO REALLY CONFIGURED? ONE ANSWER, BECAUSE TWO ANSWERS DISABLED THE WHOLE MODULE.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * THE DEFECT THIS EXISTS TO PREVENT, measured 2026-11-12
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `auth/AuthContext.tsx` and `contexts/UserContext.tsx` each tested
 * `VITE_COGNITO_USER_POOL_ID` and they tested it DIFFERENTLY:
 *
 *   AuthContext   poolId.includes('_')   -> a real pool id is `<region>_<id>`
 *   UserContext   !!poolId               -> any non-empty string counts
 *
 * `frontend/.env` sets `VITE_COGNITO_USER_POOL_ID=local-dev` — non-empty, no underscore. So
 * the two disagreed on every dev and demo build:
 *
 *   AuthContext : not a valid pool -> dev bypass -> `isAuthenticated = true`, and
 *                 **no `auth_token` is ever written to localStorage**
 *   UserContext : "configured" -> `if (!token && cognitoConfigured) { setUser(null); return }`
 *                 -> **`GET /users/me` is never called**
 *
 * Proved with a network trace: ZERO requests to `/api/v1/users/me` without an `auth_token`,
 * two with one (any value).
 *
 * ── WHY THAT WAS CATASTROPHIC RATHER THAN COSMETIC ───────────────────────────────────────
 * `components/govern/useCallerRole.ts` reads `role_level` from `UserContext`. With the user
 * `null` the level is `null`, which `roleGate()` correctly reports as `role-unknown` — and
 * so **all 28 act controls gated in commit `9341c98c` disabled themselves for EVERYONE,
 * including an admin, under the message "Your role could not be read".**
 *
 * The gating logic was right; its input was never fetched. An RBAC sweep intended to stop a
 * read-only user discovering their permissions by being refused instead stopped an ADMIN
 * from acting at all, on the demo path. Nothing caught it: no test in the repo referenced
 * `cognitoConfigured`, `UserProvider` or `VITE_COGNITO_USER_POOL_ID`, `demo-check.sh` has no
 * role check, and the six RBAC gates only ever matched `useCallerRole` as a source string —
 * which is exactly the difference between "proven written" and "observed working".
 *
 * ── THE RULE ─────────────────────────────────────────────────────────────────────────────
 * A Cognito user pool id is `<region>_<alphanumerics>`; the underscore is not optional in
 * the AWS format. So a value WITHOUT one is a placeholder, not a pool, and the only honest
 * reading is "Cognito is not configured here". `AuthContext` already had this right; the
 * fix is that nothing may ask the question a second way.
 */

/** The raw env value, empty string when unset. */
export function cognitoPoolId(): string {
  return import.meta.env.VITE_COGNITO_USER_POOL_ID || '';
}

/**
 * True only for a value shaped like a real AWS user pool id.
 *
 * Deliberately NOT `!!poolId`: a placeholder such as `local-dev` is non-empty and is not a
 * pool. Callers use this to decide whether an auth token is REQUIRED before calling the API
 * — so a false positive here means no identity is ever fetched, and a false negative means
 * an unauthenticated request is attempted against a real deployment.
 */
export function isCognitoConfigured(): boolean {
  return cognitoPoolId().includes('_');
}

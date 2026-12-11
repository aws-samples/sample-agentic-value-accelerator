/**
 * modelLifecycle — one place to decide what a Bedrock model's lifecycle status MEANS.
 *
 * WHY THIS EXISTS AS A SHARED HELPER rather than inline at each site. The same defect was
 * written independently at four places, because `|| 'ACTIVE'` is the obvious way to handle
 * a possibly-absent string and it is wrong here:
 *
 *   govern_models_service.py  `.get("status", "ACTIVE")`        backend parse
 *   ModelManagement.tsx       `mod.lifecycle || 'ACTIVE'`       lifecycle histogram
 *   useSecurityHubAIInventory `model.lifecycle || 'ACTIVE'`     inventory awsStatus
 *   LiveModelInventory.tsx    `cat?.lifecycle ?? 'ACTIVE'`      table row + green badge
 *
 * AWS publishes `modelLifecycle.status` as ACTIVE or LEGACY, and sometimes does not
 * publish the block at all. Absent is UNKNOWN. Coercing it to ACTIVE turns "nobody
 * measured this" into "this is fine" - and in `LiveModelInventory` it literally rendered a
 * green Active badge for a model with no published status. Three similar lines would
 * normally beat an abstraction in this codebase, but these three lines were all WRONG in
 * the same way, which is the case the rule does not cover.
 *
 * Measured 2026-10-31: zero models in us-east-1 (124), us-east-2 (97) or us-west-2 (121)
 * currently omit the status, so the live impact of the old coercion was nil. This is a
 * latent defect being closed, not a visible one being repaired - stated plainly so the
 * next person reading this does not re-tell it as a shipped bug.
 *
 * The backend counterpart is `core/model_lifecycle.py`, which does the usage join.
 *
 * NAMED `modelLifecycleStatus` and not `modelLifecycle`: a `ModelLifecycle.tsx` COMPONENT
 * already sits beside this file, and on a case-insensitive filesystem `modelLifecycle.ts`
 * and `ModelLifecycle.tsx` collide - tsc reports TS1149 and resolves imports to whichever
 * casing it saw first.
 */

/** The three buckets. `active + legacy + unreported === total`, always. */
export type LifecycleBucket = 'ACTIVE' | 'LEGACY' | 'UNREPORTED';

/**
 * Classify a lifecycle status into exactly one bucket.
 *
 * `null` / `undefined` / blank all mean AWS said nothing -> UNREPORTED. Anything AWS DID
 * say that is not ACTIVE is treated as LEGACY, so a future deprecation state AWS invents
 * is reported as a risk rather than silently passing as healthy.
 */
export function lifecycleBucket(status: string | null | undefined): LifecycleBucket {
  if (status == null) return 'UNREPORTED';
  const normalised = status.trim().toUpperCase();
  if (!normalised) return 'UNREPORTED';
  if (normalised === 'ACTIVE') return 'ACTIVE';
  return 'LEGACY';
}

/** Whether AWS has marked this model as no longer current. UNKNOWN is NOT at risk... */
export function isDeprecated(status: string | null | undefined): boolean {
  return lifecycleBucket(status) === 'LEGACY';
}

/**
 * ...and it is NOT healthy either, which is what this separate predicate is for.
 *
 * Two predicates rather than one negation, deliberately: `!isDeprecated(x)` is true for an
 * unreported model, and using it to drive a green badge is exactly the bug. A caller that
 * wants to assert health must ask for health.
 */
export function isConfirmedActive(status: string | null | undefined): boolean {
  return lifecycleBucket(status) === 'ACTIVE';
}

/** Short human label for a badge. Never claims health for an unknown status. */
export function lifecycleLabel(status: string | null | undefined): string {
  const bucket = lifecycleBucket(status);
  if (bucket === 'ACTIVE') return 'Active';
  if (bucket === 'LEGACY') return 'Legacy';
  return 'Not reported';
}

/** Tally a catalog into the three buckets. Returns counts that sum to `models.length`. */
export function lifecycleTally(
  models: ReadonlyArray<{ lifecycle: string | null }>,
): Record<LifecycleBucket, number> {
  const tally: Record<LifecycleBucket, number> = {
    ACTIVE: 0,
    LEGACY: 0,
    UNREPORTED: 0,
  };
  for (const model of models) tally[lifecycleBucket(model.lifecycle)] += 1;
  return tally;
}

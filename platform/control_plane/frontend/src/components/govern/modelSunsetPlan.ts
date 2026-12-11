/**
 * modelSunsetPlan — the derivations behind the Model Lifecycle surface.
 *
 * WHY THIS FILE EXISTS. `ModelLifecycle.tsx` used to hold a 190-line `LIFECYCLE_DATA`
 * const: 8 hand-written models, 38 use-case rows with invented owners and business units,
 * 3 migration paths with invented deadlines, and a `successorModel` field. One
 * `MockDataBadge` covered the pipeline card; the Use Cases table, the Migration Paths list
 * and the Upcoming Sunsets table carried no provenance marker at all. The worst single row
 * recommended `sonnet-4-5` as the migration target for `sonnet-4-0` — and AWS marked
 * `anthropic.claude-sonnet-4-5-20250929-v1:0` LEGACY on 2026-10-08. The shipped migration
 * target was itself deprecated, under no badge.
 *
 * All of it is deleted. This module holds what replaced it, extracted so the values are
 * assertable: `tsc` cannot tell a null from a zero, and every defect in the old surface was
 * a value defect rather than a type defect.
 *
 * ── A SUCCESSOR IS AWS-UNDOCUMENTED, SO IT IS OUR INFERENCE ────────────────────────────
 * All 910 shapes in the bedrock service model were scanned (2026-11-02):
 * `FoundationModelLifecycle` has exactly five members — `status`, `startOfLifeTime`,
 * `legacyTime`, `endOfLifeTime`, `publicExtendedAccessTime` — and none of them concerns
 * replacement. There is no successor field, anywhere. `inferSuccessor` is therefore
 * labelled an INFERENCE at every render site, states its heuristic, and is hard-guarded
 * against the defect that shipped: it can only ever return a model that the live catalog
 * confirms is ACTIVE.
 *
 * ── BOTH LIFECYCLE DATES ARE NOW CORRECTLY NAMED, AND THIS SURFACE STILL READS CONTINUITY ─
 * THE BUG, recorded because a fix nobody can see the need for is a fix that gets undone.
 * Until 2026-11-03 `GET /govern/models/onboarding` carried a field NAMED `eol_date` that
 * the service populated from `modelLifecycle.legacyTime`. `legacyTime` is already PAST for
 * every LEGACY model by construction, so a countdown built on it read as OVERDUE while
 * months of runway remained: `claude-sonnet-4-5` was 26 days past its `legacyTime` on
 * 2026-11-03 with 156 days still to run. Wrong, and wrong in the alarming direction, on
 * the one field a retirement decision rests on. This surface was written to read
 * `/govern/models/continuity` specifically to route around that.
 *
 * FIXED 2026-11-03 in `govern_model_onboarding_service._fetch_catalog`. Both AWS dates now
 * travel under their own names, and the two endpoints AGREE about the same model:
 *
 *     onboarding `eol_date`  ═ continuity `end_of_life_at` ← endOfLifeTime: STOPS SERVING
 *     onboarding `legacy_at` ═ continuity `legacy_at`      ← legacyTime:    MARKED LEGACY
 *
 * The evidence, so this block is checkable rather than merely assertive — all 8 distinct
 * LEGACY models, `legacyTime` / `endOfLifeTime`, from `list_foundation_models` in
 * us-east-1 + us-east-2 on 2026-11-03. All 8 carry BOTH dates; no ACTIVE model carries an
 * `endOfLifeTime` at all (0 of 208 across the two regions), so a non-null end-of-life date
 * is equivalent to LEGACY on this account:
 *
 *     ai21.jamba-1-5-large-v1:0              2026-05-26 / 2026-11-26   gap 184d
 *     ai21.jamba-1-5-mini-v1:0               2026-05-26 / 2026-11-26   gap 184d
 *     twelvelabs.marengo-embed-2-7-v1:0      2026-05-29 / 2026-11-30   gap 185d
 *     anthropic.claude-opus-4-1-20250805     2026-07-08 / 2027-01-08   gap 184d
 *     writer.palmyra-x4-v1:0                 2026-09-09 / 2027-03-09   gap 181d
 *     writer.palmyra-x5-v1:0                 2026-09-21 / 2027-03-21   gap 181d
 *     twelvelabs.pegasus-1-2-v1:0            2026-09-22 / 2027-03-22   gap 181d
 *     anthropic.claude-sonnet-4-5-20250929   2026-10-08 / 2027-04-08   gap 182d
 *
 * THE GAP IS 181 TO 185 DAYS, NOT "EXACTLY SIX MONTHS". An earlier version of this very
 * block said six months, which is an approximation stated as an identity — and it was then
 * restated as "~183 days", a figure no pair actually has. AWS publishes no rule for the
 * interval, so never compute one date from the other; read the field you need. The gaps are
 * machine-checked against these pairs in `test_model_lifecycle_surface.test.ts`.
 *
 * WHY THIS SURFACE STILL READS CONTINUITY, now that the spine's field name is honest. The
 * old reason ("the matching field lies") is gone; this is the reason that remains, and it
 * is ONE SOURCE PER CLAIM rather than superstition. `at_risk[]` answers three things in a
 * single read that the spine answers for none: WHICH models are at risk (the spine is the
 * whole 134-row population and publishes no at-risk set), BY WHEN (`end_of_life_at` beside
 * `legacy_at`), and HOW LONG LEFT (`days_to_end_of_life`, computed SERVER-side at
 * `govern_models_service.py:1024` as `(eol - now).days`). Taking the dates off the spine
 * instead would mean recomputing that countdown in the browser against the BROWSER's clock
 * and timezone, and splitting one claim across two reads that fail independently. The
 * spine is still read for what only it has: usage (`invocations` / `in_use`) and the
 * ACTIVE/LEGACY status of successor candidates. Nothing in this module does date
 * arithmetic, which is gated.
 *
 * ── NULL IS NOT ZERO, AND THE FLAG THAT DECIDES IT IS ON THE RESPONSE ─────────────────
 * `row.invocations` is null in two completely different situations and the row cannot tell
 * them apart. `govern_model_onboarding_service._fetch_onboarding` reads
 * `usage.get(cid) if usage_measured else None` (line 393 as of 2026-11-03; cited by symbol
 * rather than line because the line MOVED when the end-of-life fix above landed), so null
 * means "measured, nothing attributed" when `invocations_measured` is true and "not
 * measured" when it is false. The deciding flag is on the RESPONSE, not the row.
 * Measured live: 7 of the 8 LEGACY models
 * carry `invocations: null` with `invocations_measured: true` — so a row-level
 * `invocations == null ? 'not measured'` test would mislabel 7 of 8 measured answers, and
 * the same expression with the flag false would publish an unmeasured fleet as clean.
 * `usageVerdict` takes the flag, which is why it takes an object and not a number.
 */

import { isConfirmedActive, lifecycleBucket, type LifecycleBucket } from './modelLifecycleStatus';

// ─────────────────────── Family / version parsing ───────────────────────

/** A model id split into the part that identifies the family and the part that orders it. */
export type ModelFamily = {
  /** Provider + family, version and release-date segments removed. */
  stem: string;
  /** Trailing numeric segments, most significant first. Empty when none is parseable. */
  version: number[];
};

/**
 * Split a Bedrock model id into `{ stem, version }`.
 *
 * Deliberately conservative: only a trailing segment that is PURELY digits joins the
 * version tuple. `writer.palmyra-x4-v1:0` therefore parses as stem `writer.palmyra-x4`
 * with NO version, and `anthropic.claude-3-5-sonnet-20240620-v1:0` (the old
 * version-before-family naming) likewise. Those refuse to produce a successor rather than
 * guessing one, which is the behaviour this surface wants — a wrong migration target is
 * worse than a blank, because the old surface proved a wrong one gets believed.
 */
export function parseModelFamily(modelId: string): ModelFamily {
  const segments = modelId.split(':')[0].split('-');
  // `-v1`, `-v2`: an API revision, not a product version.
  while (segments.length > 1 && /^v\d+$/.test(segments[segments.length - 1])) segments.pop();
  // `-20250929`: a release date. Dropped before the version scan so its 8 digits are
  // never mistaken for a version number.
  while (segments.length > 1 && /^\d{8}$/.test(segments[segments.length - 1])) segments.pop();
  const version: number[] = [];
  while (segments.length > 1 && /^\d{1,3}$/.test(segments[segments.length - 1])) {
    version.unshift(Number(segments.pop()));
  }
  return { stem: segments.join('-'), version };
}

/**
 * Order two version tuples. Negative when `a` is older.
 *
 * A missing component counts as -1, not 0, so `[5]` sorts strictly below `[5, 5]`:
 * `claude-opus-5` really is older than `claude-opus-5-5`, and a 0 would tie them and let
 * the tie-break pick arbitrarily.
 */
export function compareVersion(a: number[], b: number[]): number {
  const width = Math.max(a.length, b.length);
  for (let i = 0; i < width; i += 1) {
    const left = i < a.length ? a[i] : -1;
    const right = i < b.length ? b[i] : -1;
    if (left !== right) return left - right;
  }
  return 0;
}

// ─────────────────────── Successor inference ───────────────────────

/** The candidate pool shape: one row of the onboarding spine, narrowed to what is used. */
export type SuccessorCandidate = {
  model_id: string;
  lifecycle?: string | null;
  in_catalog: boolean;
};

/**
 * The heuristic, in one sentence, rendered verbatim next to every inferred successor.
 *
 * Exported as a const rather than written at the render site so the surface cannot show a
 * successor while describing a different rule than the one the code applies.
 */
export const SUCCESSOR_HEURISTIC =
  'AVA inference, not AWS guidance: the NEAREST higher-versioned model sharing this ' +
  "model's provider and family stem that the live catalog confirms is ACTIVE. AWS " +
  'publishes no successor field — FoundationModelLifecycle has five members and none ' +
  'concerns replacement — so there is nothing authoritative to read here.';

export type SuccessorInference = {
  /** null when none could be inferred. Never a LEGACY or unreported-lifecycle model. */
  successor: string | null;
  /** Why this answer, in the surface's own words. Always populated. */
  reason: string;
  /**
   * Newer siblings that were REJECTED because the catalog does not confirm them ACTIVE.
   * Rendered, because "we skipped the obvious next version and here is why" is the whole
   * finding: `sonnet-4-5` lands in this list and the old surface recommended it.
   */
  rejected: string[];
};

/**
 * Infer a migration target, or honestly decline to.
 *
 * THE GUARD IS THE POINT. `isConfirmedActive` — not `!isDeprecated` — decides eligibility,
 * so a candidate whose lifecycle AWS never published is excluded as unknown rather than
 * waved through as healthy. On live data this changes the answer: the nearest newer sibling
 * of `anthropic.claude-sonnet-4-20250514-v1:0` is `anthropic.claude-sonnet-4-5-...`, which
 * is LEGACY, and that pair is exactly the row the old hardcoded table shipped.
 */
export function inferSuccessor(
  modelId: string,
  candidates: ReadonlyArray<SuccessorCandidate>,
): SuccessorInference {
  const self = parseModelFamily(modelId);
  if (self.version.length === 0) {
    return {
      successor: null,
      rejected: [],
      reason: `No version is parseable from "${modelId}", so no newer sibling can be identified.`,
    };
  }

  const newer = candidates
    .filter((c) => c.model_id !== modelId)
    .map((c) => ({ candidate: c, family: parseModelFamily(c.model_id) }))
    .filter((c) => c.family.stem === self.stem)
    .filter((c) => compareVersion(c.family.version, self.version) > 0)
    .sort((a, b) => compareVersion(a.family.version, b.family.version));

  const rejected = newer
    .filter((c) => !(isConfirmedActive(c.candidate.lifecycle ?? null) && c.candidate.in_catalog))
    .map((c) => c.candidate.model_id);
  const eligible = newer.filter(
    (c) => isConfirmedActive(c.candidate.lifecycle ?? null) && c.candidate.in_catalog,
  );

  if (eligible.length === 0) {
    return {
      successor: null,
      rejected,
      reason:
        newer.length === 0
          ? `No model in the "${self.stem}" family carries a higher version, so this family has no ` +
            'upgrade path in the catalog.'
          : `Every higher-versioned model in the "${self.stem}" family is itself LEGACY or has no ` +
            'ACTIVE catalog row, so there is no safe target to recommend.',
    };
  }

  const pick = eligible[0];
  return {
    successor: pick.candidate.model_id,
    rejected,
    reason:
      rejected.length > 0
        ? `Nearest ACTIVE higher version in the "${self.stem}" family. ` +
          `${rejected.length} nearer sibling(s) were skipped because the catalog does not confirm ` +
          'them ACTIVE.'
        : `Nearest ACTIVE higher version in the "${self.stem}" family.`,
  };
}

/**
 * The answer when the candidate pool itself was never read.
 *
 * Distinct from "no successor exists", and the distinction is the whole contract: an
 * unread pool produces the same empty cell as a genuinely successor-less model, and only
 * one of those two is a finding. Measured live, 3 of the 8 sunsetting models DO have an
 * inferable ACTIVE target, so publishing "none" for all 8 after a failed catalog read
 * would understate the available options as well as overstating the risk.
 */
export const POOL_NOT_READ: SuccessorInference = {
  successor: null,
  rejected: [],
  reason:
    'The candidate pool was not read, so no successor can be inferred. This is NOT a ' +
    'finding that none exists.',
};

/**
 * How many catalog models from the same provider the catalog confirms ACTIVE, over how
 * many it knows about.
 *
 * Rendered beside a row that has no inferable successor, because "no newer sibling" and
 * "this provider has nothing ACTIVE left at all" are very different findings and the
 * second one is the real exit risk. Measured live: AI21 Labs is 0 of 2.
 */
export function providerActiveCount(
  modelId: string,
  candidates: ReadonlyArray<SuccessorCandidate>,
): { active: number; total: number } {
  const prefix = `${modelId.split('.')[0]}.`;
  const sameProvider = candidates.filter((c) => c.model_id.startsWith(prefix) && c.in_catalog);
  return {
    active: sameProvider.filter((c) => isConfirmedActive(c.lifecycle ?? null)).length,
    total: sameProvider.length,
  };
}

// ─────────────────────── Usage verdict ───────────────────────

/**
 * Three outcomes, never two. `no-invocation-attributed` is a MEASURED zero and
 * `not-measured` is the absence of a measurement; collapsing them is the defect this
 * module's docblock opens with.
 */
export type UsageVerdict = 'invoked' | 'no-invocation-attributed' | 'not-measured';

export const USAGE_VERDICT_LABEL: Record<UsageVerdict, string> = {
  invoked: 'In use',
  'no-invocation-attributed': 'No invocation attributed',
  'not-measured': 'Not measured',
};

/**
 * Neutral for the unmeasured arm on purpose. An unread model must not render amber (which
 * would invent exposure) or emerald (which would invent safety).
 */
export const USAGE_VERDICT_CLASS: Record<UsageVerdict, string> = {
  invoked: 'bg-amber-50 border-amber-200 text-amber-700',
  'no-invocation-attributed': 'bg-emerald-50 border-emerald-200 text-emerald-700',
  'not-measured': 'bg-slate-100 border-slate-300 text-slate-500',
};

/**
 * Decide the usage verdict for one model.
 *
 * `invocationsMeasured` is the RESPONSE-level flag; `inUse` and `invocations` are the row.
 * Both are required because neither alone is sufficient — see the module docblock. A row
 * that is absent from the spine entirely passes `inUse: null`, which lands on
 * `not-measured` even when the response measured usage overall: nothing was read about
 * THAT model.
 */
export function usageVerdict(args: {
  invocationsMeasured: boolean;
  inUse?: boolean | null;
  invocations?: number | null;
}): UsageVerdict {
  if (!args.invocationsMeasured) return 'not-measured';
  if (args.inUse == null) return 'not-measured';
  if (args.inUse) return 'invoked';
  return 'no-invocation-attributed';
}

// ─────────────────────── The sunset plan ───────────────────────

/** One AWS-published at-risk model, narrowed. Shape of `substitutability.at_risk[]`. */
export type AtRiskModel = {
  model_id: string;
  provider: string;
  status: string | null;
  legacy_at?: string | null;
  end_of_life_at?: string | null;
  days_to_end_of_life: number | null;
};

/** One row of the Upcoming Sunsets table. Every field is measured or explicitly null. */
export type SunsetRow = {
  modelId: string;
  provider: string;
  lifecycleBucket: LifecycleBucket;
  legacyAt: string | null;
  endOfLifeAt: string | null;
  /** null = AWS published no end-of-life date. NOT "no deadline" and NOT zero days. */
  daysToEndOfLife: number | null;
  usage: UsageVerdict;
  /** null unless `usage === 'invoked'`. A floor, never a total. */
  invocations: number | null;
  successor: SuccessorInference;
  /** null when the pool was not read, so "0 active" is never fabricated. */
  providerActive: { active: number; total: number } | null;
};

/**
 * Join the AWS-published at-risk list to the onboarding spine and infer a target per row.
 *
 * Sorted by deadline with undated rows LAST: an undated model is not the most urgent, and a
 * null sorting first is how "no date" becomes "due immediately" on a screen.
 */
export function sunsetPlan(
  atRisk: ReadonlyArray<AtRiskModel>,
  spine:
    | ReadonlyArray<SuccessorCandidate & { in_use?: boolean | null; invocations?: number | null }>
    | null,
  invocationsMeasured: boolean,
): SunsetRow[] {
  const pool = spine ?? [];
  const byId = new Map(pool.map((r) => [r.model_id, r]));
  return atRisk
    .map((m) => {
      const row = byId.get(m.model_id);
      const usage = usageVerdict({
        // A null spine means nothing was read about usage either, whatever the flag said.
        invocationsMeasured: spine != null && invocationsMeasured,
        inUse: row ? row.in_use : null,
        invocations: row ? row.invocations : null,
      });
      return {
        modelId: m.model_id,
        provider: m.provider,
        lifecycleBucket: lifecycleBucket(m.status),
        legacyAt: m.legacy_at ?? null,
        endOfLifeAt: m.end_of_life_at ?? null,
        daysToEndOfLife: m.days_to_end_of_life,
        usage,
        invocations: usage === 'invoked' ? (row?.invocations ?? null) : null,
        successor: spine == null ? POOL_NOT_READ : inferSuccessor(m.model_id, spine),
        providerActive: spine == null ? null : providerActiveCount(m.model_id, spine),
      };
    })
    .sort((a, b) => {
      if (a.daysToEndOfLife == null && b.daysToEndOfLife == null) return 0;
      if (a.daysToEndOfLife == null) return 1;
      if (b.daysToEndOfLife == null) return -1;
      return a.daysToEndOfLife - b.daysToEndOfLife;
    });
}

/** Exposure over the sunsetting population. The three buckets always sum to `total`. */
export type SunsetExposure = {
  total: number;
  invoked: number;
  noInvocationAttributed: number;
  notMeasured: number;
  /**
   * How many of the sunsetting models have an inferable ACTIVE target. `null` when the
   * candidate pool was not read — NOT zero, because "no model has a successor" is the
   * alarming lie and it is exactly what a failed catalog read would otherwise produce.
   */
  withInferredSuccessor: number | null;
  /** How many have none — the actual exit risk. `null` on an unread pool, same reason. */
  withoutInferredSuccessor: number | null;
};

export function sunsetExposure(rows: ReadonlyArray<SunsetRow>): SunsetExposure {
  // `providerActive` is set in the same arm as the successor inference, so a null here is
  // the single marker for "the pool was never read".
  const poolRead = rows.every((r) => r.providerActive != null);
  return {
    total: rows.length,
    invoked: rows.filter((r) => r.usage === 'invoked').length,
    noInvocationAttributed: rows.filter((r) => r.usage === 'no-invocation-attributed').length,
    notMeasured: rows.filter((r) => r.usage === 'not-measured').length,
    withInferredSuccessor: poolRead ? rows.filter((r) => r.successor.successor != null).length : null,
    withoutInferredSuccessor: poolRead
      ? rows.filter((r) => r.successor.successor == null).length
      : null,
  };
}

/**
 * The exposure, or `null` when the DENOMINATOR itself was not measured.
 *
 * WHY THIS WRAPPER EXISTS rather than a `posture && ...` in the JSX. The buckets come from
 * the usage read but the population size comes from the catalog read, and those fail
 * independently. With the catalog unread, `atRisk` is `[]`, so `sunsetExposure` returns a
 * perfectly well-formed `0 / 0 / 0` over a total of `0` — an all-clear assembled entirely
 * out of absent data, and the most flattering output this surface can produce.
 *
 * Returning null from a FUNCTION rather than branching in the renderer is deliberate: a
 * guard living in JSX can only be defended by a source-text gate, and a mutation that
 * replaced the condition with `true` survived exactly such a gate here (measured, first
 * mutation pass). As a function the rule is assertable by value, and the component can no
 * longer render the tiles at all without narrowing the null away first.
 */
export function measuredExposure(
  posture: LifecyclePosture | null,
  rows: ReadonlyArray<SunsetRow>,
): SunsetExposure | null {
  if (!posture) return null;
  return sunsetExposure(rows);
}

// ─────────────────────── Catalog posture ───────────────────────

/** The three lifecycle buckets over the whole catalog, plus EOL-date coverage. */
export type LifecyclePosture = {
  total: number;
  active: number;
  legacy: number;
  unreported: number;
  withEndOfLifeDate: number;
  soonestEndOfLifeAt: string | null;
};

/**
 * Narrow `substitutability` to a posture, or null when it was not measured.
 *
 * Returns null — not a zero-filled posture — when `measured` is false or any count came
 * back null. A posture of all zeros would render "0 LEGACY models", which is the single
 * most flattering lie this surface could tell: it is the answer a healthy fleet gives.
 */
export function lifecyclePosture(
  substitutability:
    | {
        measured: boolean;
        models_total: number | null;
        active: number | null;
        legacy: number | null;
        lifecycle_unreported: number | null;
        with_end_of_life_date: number | null;
        soonest_end_of_life_at?: string | null;
      }
    | null
    | undefined,
): LifecyclePosture | null {
  if (!substitutability || !substitutability.measured) return null;
  const { models_total, active, legacy, lifecycle_unreported, with_end_of_life_date } =
    substitutability;
  if (
    models_total == null ||
    active == null ||
    legacy == null ||
    lifecycle_unreported == null ||
    with_end_of_life_date == null
  ) {
    return null;
  }
  return {
    total: models_total,
    active,
    legacy,
    unreported: lifecycle_unreported,
    withEndOfLifeDate: with_end_of_life_date,
    soonestEndOfLifeAt: substitutability.soonest_end_of_life_at ?? null,
  };
}

/**
 * Whether it is DERIVABLE from this payload that no ACTIVE model publishes an
 * `endOfLifeTime`. `null` when the payload cannot settle it.
 *
 * The derivation, stated because it is the kind of claim that otherwise gets restated
 * without its basis: `at_risk` is exactly the set AWS did NOT mark ACTIVE. If every row in
 * it carries a date AND the catalog-wide count of dated models equals that set's size,
 * then no model outside the set carries a date — so no ACTIVE model does.
 *
 * `withEndOfLifeDate === legacy` ALONE does not prove it (four dated ACTIVE models plus
 * four dated LEGACY ones also sum to eight), which is why the row-level check is required
 * and not an optimisation.
 */
export function noActiveModelPublishesEol(
  posture: LifecyclePosture | null,
  rows: ReadonlyArray<SunsetRow>,
): boolean | null {
  if (!posture) return null;
  if (rows.length !== posture.legacy) return null;
  if (!rows.every((r) => r.endOfLifeAt != null)) return null;
  return posture.withEndOfLifeDate === rows.length;
}

// ─────────────────────── Formatting ───────────────────────

/** Human label for a bucket. Separate from `lifecycleLabel`, which takes a raw status. */
export const BUCKET_LABEL: Record<LifecycleBucket, string> = {
  ACTIVE: 'Active',
  LEGACY: 'Legacy',
  UNREPORTED: 'Status not reported',
};

/** `2026-11-26T08:00:00+00:00` → `2026-11-26`. Null becomes an explicit disclosure. */
export function formatIsoDay(iso?: string | null): string {
  if (!iso) return 'Not published';
  return iso.slice(0, 10);
}

/**
 * Label a day count. `null` is "No date published", NOT "0d" and NOT "No deadline" —
 * "no deadline" would read as reassurance where the truth is that nothing was published.
 */
export function daysLeftLabel(days: number | null): string {
  if (days == null) return 'No date published';
  if (days < 0) return `${Math.abs(days)}d past`;
  return `${days}d`;
}

/** Tone for a day count. Null is neutral: unknown urgency is not low urgency. */
export function daysLeftClass(days: number | null): string {
  if (days == null) return 'text-slate-500';
  if (days < 0) return 'text-rose-600';
  if (days < 30) return 'text-rose-600';
  if (days < 90) return 'text-amber-600';
  return 'text-slate-600';
}

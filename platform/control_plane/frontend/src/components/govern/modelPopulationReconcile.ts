/**
 * Pure derivations that repoint the Model Registry onto the ONE canonical model
 * population, and that stop the Registry's status column asserting a review nobody did.
 *
 * ───────────────────────────────────────────────────────────────────────────────────────
 * DEFECT 1 — FOUR SURFACES, FOUR ANSWERS TO "WHICH MODELS DO WE HAVE"
 * ───────────────────────────────────────────────────────────────────────────────────────
 * Measured 2026-11-02 by driving the live UI: Dashboard 134 (the onboarding spine,
 * correct), Registry 50, Evaluations 33, Operations 5. The Registry's 50 was not a
 * measurement of anything — it was `catalog.models.slice(0, 50)`, the first page of the
 * Bedrock catalog capped "for UI performance" (ModelRegistry.tsx:278 before this change),
 * published under live badges with no truncation language anywhere on the surface. The
 * most authoritative-looking surface in the module was the least reconciled.
 *
 * Worse, and this is why inspection missed it: the Registry's "9 in production" matched the
 * Dashboard's 9 exactly, because all nine invoked models happened to fall inside the first
 * 50 catalog rows. A correct-looking numerator over a truncated denominator.
 *
 * `modelPopulation` therefore counts `rows.length` over the spine and NEVER a slice, a
 * filter, or a job count. The count crossing 50 is the whole point, so the gate fixture is
 * 134 rows wide — a 50-row fixture could not tell a cap from no cap.
 *
 * ───────────────────────────────────────────────────────────────────────────────────────
 * DEFECT 2 — "PENDING REVIEW" MEANT "ZERO INVOCATIONS"
 * ───────────────────────────────────────────────────────────────────────────────────────
 * VERIFIED IN THE FILE before acting, not taken from the briefing. At
 * ModelRegistry.tsx:221 and :241-243 as they stood:
 *
 *     const measuredInvocations = metricsLive ? (runtime?.invocations ?? 0) : null;
 *     status: measuredInvocations === null ? null
 *           : (measuredInvocations > 0 ? 'Production' : 'Pending Review'),
 *
 * So "Pending Review" was derived PURELY from a CloudWatch invocation count. It named a
 * human decision — a review in someone's queue — on the strength of a metric read, in a
 * module where approval state now genuinely exists as its own field. A model nobody had
 * ever looked at and a model whose review was genuinely outstanding rendered as the same
 * amber pill.
 *
 * The fix here is BOTH halves, because renaming alone would have left the real field
 * unrendered:
 *   - `usageVerdict`    says what the invocation read actually measured. Its labels are
 *                       asserted to contain no approval vocabulary at all.
 *   - `approvalVerdict` reads the spine's own `approved`, which the backend sets to None
 *                       (never False) when the approval store cannot be read
 *                       (govern_model_onboarding_service.py:370).
 *
 * ───────────────────────────────────────────────────────────────────────────────────────
 * WHY A SIBLING MODULE RATHER THAN INLINE
 * ───────────────────────────────────────────────────────────────────────────────────────
 * `tsc` cannot tell a null from a zero. `row.in_use ?? false`, `invocations || 0` and
 * `if (row.approved)` are all perfectly typed and all three destroy the distinction this
 * surface rests on — the third silently converts "not measured" into "not approved".
 * Only a VALUE assertion stops them.
 *
 * Gated by src/tests/test_model_population_reconcile.test.ts.
 */

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
} from '../../api/client';

/* ─────────────────────────── The population ─────────────────────────── */

/** What the spine's population IS, carried next to its count wherever it is published. */
export const SPINE_POPULATION_METHOD =
  'GET /api/v1/govern/models/onboarding — one canonical row per model keyed by the '
  + "backend's canonical_model_id, unioning the Bedrock catalog, inference profiles and "
  + 'every evaluated model. Not sliced and not capped.';

/**
 * What the Registry showed before this change, so the new number reads as a CORRECTION
 * rather than a regression. Measured 2026-11-02 by driving the live UI in a browser.
 */
export const PRIOR_REGISTRY_COUNT = 50;

export interface ModelPopulation {
  /** Every canonical row. Not sliced, not filtered, not sorted by anything lossy. */
  rows: AwsModelOnboardingRow[];
  /** The number a surface may publish as "how many models do we have". */
  count: number;
  /** The backend's own total, for cross-checking the payload against itself. */
  reportedTotal: number;
  /**
   * True when `count` and `reportedTotal` disagree. Published, never silently preferred:
   * if the rows and the funnel describe different populations, BOTH numbers are suspect.
   */
  inconsistent: boolean;
  method: string;
}

/**
 * The canonical population.
 *
 * `count` is `rows.length` — deliberately not `funnel.total`, because the rows are what
 * the table renders and a count that does not match the visible rows is the original bug
 * in a new costume. The funnel total is kept beside it so a mismatch is visible.
 */
export function modelPopulation(data: AwsModelOnboardingResponse): ModelPopulation {
  const count = data.rows.length;
  const reportedTotal = data.funnel.total;
  return {
    rows: data.rows,
    count,
    reportedTotal,
    inconsistent: count !== reportedTotal,
    method: SPINE_POPULATION_METHOD,
  };
}

/** `null` in, `null` out — a failed spine read is not an empty population. */
export function modelPopulationOrNull(
  data: AwsModelOnboardingResponse | null,
): ModelPopulation | null {
  return data === null ? null : modelPopulation(data);
}

/**
 * Whether the population count may sit under a Live badge.
 *
 * `data.live` alone is NOT enough: the spine can answer live with its catalog read failed,
 * in which case the population is a floor assembled from evaluated models and profiles
 * only. A floor under a green badge is the thing this module exists to prevent.
 */
export function populationLive(data: AwsModelOnboardingResponse): boolean {
  return data.live && data.catalog_measured;
}

/**
 * The denominator line. Every published numerator in this surface is a fraction of this,
 * so it is rendered beside the count rather than hidden in a tooltip.
 */
export function populationLine(pop: ModelPopulation): string {
  // "every model we know about", not "canonical population". `population` is in this
  // module's own `JARGON_WORDS`, and this string RENDERS — it reached the screen as
  // "133 models · canonical population". It survived the jargon scan because that scan
  // only flags jargon inside something shaped like a SENTENCE, and this is a label. A
  // deliberate scope choice in the gate, so the label has to be caught by reading the
  // screen, which is how this one was found.
  const base = `${pop.count} models · every model we know about`;
  return pop.inconsistent
    ? `${base} · payload inconsistent: ${pop.count} rows but funnel total ${pop.reportedTotal}`
    : base;
}

/**
 * The correction banner. Names BOTH the old number and the new one, and says what the old
 * one actually counted — a reader who has seen "50" needs to know it was a page size, not
 * an estate. A bare new number would read as a regression.
 */
export function correctionNote(pop: ModelPopulation): string {
  return (
    `This tab previously showed ${PRIOR_REGISTRY_COUNT} models. That was not a count of `
    + 'the estate: it was the first page of the Bedrock catalog, capped in the component '
    + `for rendering. It now counts the same ${pop.count} models as the Dashboard.`
  );
}

/* ─────────────────────────── Usage, not approval ─────────────────────────── */

/**
 * Vocabulary that asserts a HUMAN DECISION. A usage label containing any of these is a
 * lie, because usage is derived from an invocation read and no person is in that loop.
 *
 * 'pending' and 'review' are both listed on purpose: the defect string was "Pending
 * Review" and either word alone reintroduces it.
 */
export const REVIEW_WORDS = [
  'approv', 'review', 'reject', 'pending', 'sign-off', 'signoff', 'unapproved', 'cleared',
] as const;

/** True when a label claims a review happened. Used to assert the usage labels do not. */
export function labelAssertsReview(label: string): boolean {
  const l = label.toLowerCase();
  return REVIEW_WORDS.some((w) => l.includes(w));
}

/**
 * Vocabulary that asserts a DEPLOYMENT ENVIRONMENT.
 *
 * FOUND BY MUTATION, not by inspection: renaming the in-use label back to "Production"
 * survived the first sweep, because "Production" contains no review word and the gate was
 * only looking for those. It is still a claim the measurement cannot support — the
 * invocation read cannot see an environment. A model called once from a developer's
 * notebook and a model serving customers produce the same CloudWatch row, and the old
 * column badged both of them "Production" in emerald.
 */
export const ENVIRONMENT_WORDS = [
  'production', 'prod', 'staging', 'deployed', 'promoted', 'live', 'retired',
] as const;

export function labelAssertsEnvironment(label: string): boolean {
  const l = label.toLowerCase();
  return ENVIRONMENT_WORDS.some((w) => l.includes(w));
}

/**
 * The single predicate every rendered usage string must satisfy: it may describe
 * invocations, and it may describe nothing else.
 */
export function usageLabelIsHonest(label: string): boolean {
  return !labelAssertsReview(label) && !labelAssertsEnvironment(label);
}

export type UsageState = 'in-use' | 'not-invoked' | 'not-measured';

export interface UsageVerdict {
  state: UsageState;
  /** Reader-facing. Describes invocations and nothing else. */
  label: string;
  /** Which API, which window, which predicate. */
  method: string;
}

/** `in_use` is the backend's own predicate; invocations are the evidence behind it. */
export function usageVerdict(
  row: AwsModelOnboardingRow,
  data: Pick<
    AwsModelOnboardingResponse,
    'invocations_measured' | 'invocation_window_hours' | 'invocation_source'
  >,
): UsageVerdict {
  const predicate = data.invocation_source ?? 'invocation predicate not published';
  const window = data.invocation_window_hours
    ? `${data.invocation_window_hours}h window`
    : 'window not published';

  // A dead read is not a quiet model. Check this BEFORE the row, because when the read
  // fails every row's `in_use` is null and treating that as false would badge the entire
  // estate unused — the most flattering reading of total blindness.
  if (!data.invocations_measured) {
    return {
      state: 'not-measured',
      label: 'Not measured',
      method: `The invocation read did not answer (${predicate}), so usage is unknown `
        + 'for every model. This is an absence of data, not an absence of use.',
    };
  }
  if (row.in_use === null || row.in_use === undefined) {
    return {
      state: 'not-measured',
      label: 'Not measured',
      method: `No usage verdict was returned for this model (${predicate}, ${window}).`,
    };
  }
  if (row.in_use === true) {
    return {
      state: 'in-use',
      label: 'In use',
      method: `Invoked in the ${window} · ${predicate}`
        + (row.invocations === null || row.invocations === undefined
          ? ' · invocation count not published'
          : ` · ${row.invocations} invocations`),
    };
  }
  return {
    state: 'not-invoked',
    label: 'No invocations',
    method: `No invocations in the ${window} · ${predicate}. This is a usage measurement, `
      + 'not an approval state — nobody has been asked to review this model.',
  };
}

/* ─────────────────────────── Approval, the real field ─────────────────────────── */

export type ApprovalState = 'approved' | 'not-approved' | 'not-measured';

export interface ApprovalVerdict {
  state: ApprovalState;
  label: string;
  method: string;
}

/**
 * The spine's REAL approval state.
 *
 * `approved` is `boolean | null` and the backend sets it to None — never False — when the
 * approval store cannot be read, precisely so that "nothing is approved" is never
 * published as a measured finding when in truth nothing can be recorded at all. This
 * function must preserve that, which is why there is no `?? false` anywhere in it.
 */
export function approvalVerdict(
  row: AwsModelOnboardingRow,
  data: Pick<AwsModelOnboardingResponse, 'approvals_measured'>,
): ApprovalVerdict {
  const source = row.approval_source ?? 'approval source not published';
  if (!data.approvals_measured) {
    return {
      state: 'not-measured',
      label: 'No approval record',
      method: 'The approval store could not be read, so no approval decision exists to '
        + 'report for any model. Unknown, not negative.',
    };
  }
  if (row.approved === null || row.approved === undefined) {
    return {
      state: 'not-measured',
      label: 'No approval record',
      method: `No approval decision is recorded for this model (${source}).`,
    };
  }
  if (row.approved === true) {
    return { state: 'approved', label: 'Approved', method: `Approved · ${source}` };
  }
  return {
    state: 'not-approved',
    label: 'Not approved',
    method: `No approval recorded against this model · ${source}`,
  };
}

/* ─────────────────────────── Censuses, with denominators ─────────────────────────── */

export interface UsageCensus {
  /** `null` when the invocation read did not answer. NEVER 0. */
  inUse: number | null;
  notInvoked: number | null;
  /** Always a real count: rows with no usage verdict. */
  notMeasured: number;
  total: number;
  /** Publishable line carrying the denominator. */
  line: string;
}

export function usageCensus(data: AwsModelOnboardingResponse): UsageCensus {
  const total = data.rows.length;
  if (!data.invocations_measured) {
    return {
      inUse: null,
      notInvoked: null,
      notMeasured: total,
      // The denominator survives a failed read. Withholding it too would leave the
      // surface unable to say WHAT it could not measure the usage of.
      total,
      line: `usage not measured for any of ${total} models — the invocation read did not answer`,
    };
  }
  const verdicts = data.rows.map((r) => usageVerdict(r, data).state);
  const inUse = verdicts.filter((s) => s === 'in-use').length;
  const notInvoked = verdicts.filter((s) => s === 'not-invoked').length;
  const notMeasured = verdicts.filter((s) => s === 'not-measured').length;
  return {
    inUse,
    notInvoked,
    notMeasured,
    total,
    line: `${inUse} of ${total} models invoked in the window`
      + (notMeasured > 0 ? ` · ${notMeasured} not measured` : ''),
  };
}

export interface ApprovalCensus {
  /** `null` when the approval store could not be read. NEVER 0. */
  approved: number | null;
  notApproved: number | null;
  notMeasured: number;
  total: number;
  line: string;
}

export function approvalCensus(data: AwsModelOnboardingResponse): ApprovalCensus {
  const total = data.rows.length;
  if (!data.approvals_measured) {
    return {
      approved: null,
      notApproved: null,
      notMeasured: total,
      // As above: the population is known even when the approval store is not.
      total,
      line: `no approval record for any of ${total} models — the approval store could not be read`,
    };
  }
  const verdicts = data.rows.map((r) => approvalVerdict(r, data).state);
  const approved = verdicts.filter((s) => s === 'approved').length;
  const notApproved = verdicts.filter((s) => s === 'not-approved').length;
  const notMeasured = verdicts.filter((s) => s === 'not-measured').length;
  return {
    approved,
    notApproved,
    notMeasured,
    total,
    line: `${approved} of ${total} models approved`
      + (notMeasured > 0 ? ` · ${notMeasured} with no record` : ''),
  };
}

/**
 * The inversion that only a single population can show: models being INVOKED while
 * carrying no approval record.
 *
 * `null` when either read failed — crossing an unmeasured usage with an unmeasured
 * approval cannot produce a finding, and a `0` here would read as "no ungoverned use".
 */
export function inUseWithoutApproval(data: AwsModelOnboardingResponse): number | null {
  if (!data.invocations_measured || !data.approvals_measured) return null;
  return data.rows.filter(
    (r) => usageVerdict(r, data).state === 'in-use'
      && approvalVerdict(r, data).state !== 'approved',
  ).length;
}

/* ─────────────────────────── Render-side helpers ─────────────────────────── */

export const USAGE_CLASS: Record<UsageState, string> = {
  // Emerald for "in use" is a statement of FACT, not of health: a model in use without an
  // approval record is a problem, and the approval column is what says so.
  'in-use': 'bg-emerald-50 text-emerald-700 border-emerald-200',
  // Slate, not amber. Amber implies something is outstanding; nothing is outstanding about
  // a model nobody has called.
  'not-invoked': 'bg-slate-50 text-slate-600 border-slate-200',
  'not-measured': 'bg-slate-50 text-slate-400 border-dashed border-slate-300',
};

export const APPROVAL_CLASS: Record<ApprovalState, string> = {
  approved: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  'not-approved': 'bg-amber-50 text-amber-700 border-amber-200',
  'not-measured': 'bg-slate-50 text-slate-400 border-dashed border-slate-300',
};

/** Filter arms for the table. Mirrors `UsageState` plus an "all" arm. */
export const USAGE_FILTERS = ['all', 'in-use', 'not-invoked', 'not-measured'] as const;
export type UsageFilter = (typeof USAGE_FILTERS)[number];

export const USAGE_FILTER_LABEL: Record<UsageFilter, string> = {
  all: 'All usage',
  'in-use': 'In use',
  'not-invoked': 'No invocations',
  'not-measured': 'Not measured',
};

/**
 * A model's quality as a 0-100 figure, or `null` when unmeasured or off-scale.
 *
 * NOT a percentage when `scale_exceeds_unit`: one of the four live metric sets
 * (Accuracy/Robustness/Toxicity) returns Robustness in the 14-20 range, so multiplying by
 * 100 would publish 1,400-2,000 as a score out of 100.
 */
export function qualityOutOf100(row: AwsModelOnboardingRow): number | null {
  if (row.quality_mean === null || row.quality_mean === undefined) return null;
  if (row.scale_exceeds_unit) return null;
  return Math.round(row.quality_mean * 100);
}

/**
 * Lifecycle rows worth flagging: a non-ACTIVE model that is being invoked.
 *
 * NOTE ON THE EARLY RETURN: it is REDUNDANT and proven so. Mutating it to `if (false)`
 * leaves the gate green, because `usageVerdict` already returns 'not-measured' for every
 * row when `invocations_measured` is false, so the filter below yields nothing either
 * way. It is kept as defence-in-depth and documented as redundant so nobody later reads
 * it as the thing doing the work — the gate's
 * "claims nothing when usage is unmeasured" case is what actually holds this property,
 * and it would still hold if this line were deleted.
 */
export function deprecatedAndInUse(
  data: AwsModelOnboardingResponse,
): AwsModelOnboardingRow[] {
  if (!data.invocations_measured) return [];
  return data.rows.filter(
    (r) => usageVerdict(r, data).state === 'in-use'
      && (r.lifecycle ?? '').toUpperCase() !== 'ACTIVE'
      && (r.lifecycle ?? '') !== '',
  );
}

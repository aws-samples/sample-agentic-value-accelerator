/**
 * controlBasis — where a compliance control's rendered status actually came from.
 *
 * The Compliance Center checklist is 826 controls (`COMPLIANCE_CENTER_FRAMEWORKS` in
 * mockData.ts). Only a small minority of those statuses are a measurement; the rest are
 * seeded literals that were authored by hand to make the checklist look complete. Before
 * this module there was no way to tell them apart on screen, in a roll-up, or in an
 * exported CSV — a seeded `pass` and an evaluator-confirmed `pass` rendered identically,
 * and the page-level roll-up counted both into one blended "82% compliant" score under a
 * green Live badge.
 *
 * `basis` is the discriminator, and it is DERIVED at the two merge points, never authored:
 *
 *   - `measured`  — a backend evaluator returned a usable verdict for this control during
 *                   this session. Set by `useControlEvaluation.mergeControl`, which is the
 *                   only thing that overwrites a status from a live AWS read.
 *   - `attested`  — a stored attestation from the control-plane backend resolved onto this
 *                   control (join key `framework_id` + `ctrl.id`). Set by
 *                   `useComplianceAttestations`'s framework merge.
 *   - `seeded`    — the status in `status` is the mockData.ts literal. The default, and the
 *                   honest answer for the ~780 controls nothing measures.
 *
 * TWO VOCABULARIES, AND THEY ARE NOT THE SAME QUESTION. Since all 759 authored verdicts
 * were moved out of `status` (2026-10-26) and recovered into ./seededControlStatuses,
 * `basis: 'seeded'` means only "the value in `status` did not come from the backend" — and
 * `status` is `'not-started'` for every such row, so the basis alone can no longer tell you
 * whether the row has anything to show. `ControlBucket` / `bucketOf` is the second
 * vocabulary and the one every COUNT should use:
 *
 *   measured + seeded + unassessed === total
 *
 * `basis` is the provenance of the status; the BUCKET is what the row is entitled to
 * display. They differ on exactly one row shape — an unmeasured row carrying a recovered
 * literal — which is the shape the whole three-bucket contract exists for. See the
 * "three-bucket contract" block below.
 *
 * `basisUnreadable` is deliberately NOT a fourth basis value. An evaluator that ran and
 * answered `unknown` / `error` has produced no verdict at all: it is not a pass, not a
 * fail, and not a measurement. Such a row keeps whatever basis and status it already had
 * (seeded, or an earlier attestation) and is flagged so the UI can say "no verdict"
 * instead of silently degrading to "N/A" — which is what the old `mapEvaluationStatus`
 * default branch did, turning three distinct backend answers into a grey dash.
 *
 * Kept as pure TypeScript with structural parameter types so the arithmetic is reachable
 * from a unit test (no jsdom / RTL in this repo) and so this module can never import
 * mockData.ts back — mockData imports `ControlProvenance` from here.
 */

// Type-only import, so this module stays runtime-free and loadable from a unit test:
// `import type` is erased at compile time, so icons.tsx is never pulled in at runtime.
import type { IconName } from './icons';

/** Provenance of the status a control is rendering. See the module header. */
export type ControlBasis = 'measured' | 'attested' | 'seeded';

/**
 * The human label for each checklist status, in one place.
 *
 * `not-started` is "Not Assessed", NOT "N/A", and the difference is the whole reason this
 * map exists outside the component. The two words make opposite claims about the same row:
 * "not applicable" says the obligation does not bind this estate and the row is correctly
 * empty; "not assessed" says it binds and nobody has looked. Only the second is ever true
 * of this status.
 *
 * `aws-rai-lens` is the case that forced it. Thirty-five AWS Responsible-AI controls moved
 * from seeded `pass` literals to `not-started` once the backend was found to be measuring
 * none of them, and the Compliance Center's stats row then read "N/A 35" — thirty-five
 * applicable responsible-AI obligations, labelled inapplicable, in the largest font on the
 * tile.
 *
 * Here rather than inline in ComplianceCenter.tsx for two reasons: one config drives four
 * surfaces there (filter tiles, per-control badge, status dropdown, CSV Status column), and
 * a pure module is reachable from a unit test, which is what pins the word against a
 * one-token regression. AWS Config's own `NOT_APPLICABLE` compliance type keeps its "N/A"
 * label elsewhere — there the term is AWS's and it is accurate.
 */
export const CONTROL_STATUS_LABELS = {
  'pass': 'Compliant',
  'in-progress': 'In Progress',
  'fail': 'Gap',
  'not-started': 'Not Assessed',
} as const;

/**
 * The four checklist statuses, derived from the label map above rather than re-declared.
 *
 * Structurally identical to `ControlStatus` in mockData.ts, and deliberately NOT imported
 * from there: mockData imports this module, so the dependency can only run one way. Derived
 * from `CONTROL_STATUS_LABELS` so a fifth status cannot be added to one and missed by the
 * other — which would silently reintroduce the "counted in `total`, counted in no bucket"
 * hole `tallyChecklist` is written to close.
 *
 * There is NO `'not-assessed'` member and there must not be one. `'not-started'` already
 * renders as "Not Assessed" through the map above, and that wording is pinned by a test.
 */
export type ChecklistStatus = keyof typeof CONTROL_STATUS_LABELS;

/**
 * Checklist completeness over the ASSESSED rows, or `null` when nothing was assessed.
 *
 * `Math.round((pass / (total - notStarted)) * 100) || 0` was the previous spelling, in three
 * places in ComplianceCenter.tsx. On `aws-rai-lens` — 35 controls, every one `not-started` —
 * that divides 0 by 0 and the `|| 0` guard turns the resulting `NaN` into a confident `0%`.
 * A reader cannot distinguish that from a framework whose controls were ALL assessed and
 * none passed, which is the strongest possible failure claim, and it was being published
 * about an estate nobody had looked at.
 *
 * `null` is the house spelling for an unmeasured input, and it is what the callers render as
 * a dash plus "not assessed". The frameworks with at least one assessed control are
 * arithmetically unaffected: `assessed > 0` takes the same branch and returns the same
 * integer as before.
 *
 * `notStarted` is subtracted rather than passed as the denominator so the call site reads
 * off the same `stats` shape the component already builds.
 */
export function checklistCompletenessPct(
  pass: number,
  total: number,
  notStarted: number,
): number | null {
  const assessed = total - notStarted;
  if (assessed <= 0) return null;
  return Math.round((pass / assessed) * 100);
}

/**
 * Fields the two merge points attach to a control. All optional: a control straight out
 * of mockData.ts carries none of them, which is exactly what `basisOf` reads as `seeded`.
 */
export interface ControlProvenance {
  /** Omitted means `seeded` — read it through `basisOf`, never directly. */
  basis?: ControlBasis;
  /** The evaluator source or attestation author behind a measured/attested status. */
  basisSource?: string;
  /** ISO timestamp of the verdict, when the backend supplied one. */
  basisAt?: string;
  /**
   * An evaluator was asked about this control and could not answer (`unknown` / `error`).
   * The status alongside this flag is NOT a measurement.
   */
  basisUnreadable?: boolean;
  /** The backend's own words for why there is no verdict, or how one was reached. */
  basisNote?: string;
  /**
   * THE ILLUSTRATIVE VERDICT, QUARANTINED AWAY FROM `status`.
   *
   * The status literal the framework catalog used to author for this control, recovered
   * into ./seededControlStatuses after all 759 of them were flipped to 'not-started' in
   * mockData.ts. Stamped by the attestation merge (the third merge point), so this is the
   * one `ControlProvenance` field that is attached to a row nothing measured.
   *
   * IT IS A SEPARATE FIELD ON PURPOSE, AND THAT IS THE WHOLE SAFETY ARGUMENT. Every
   * percentage, coverage count, progress bar, status tile, CSV `Status` column and
   * `LiveDataBadge` on the Compliance Center reads `status`. None of them reads this. So a
   * seeded verdict cannot leak into a measured number by someone forgetting to filter it
   * out — it is not in the field the measured numbers are computed from. Restoring the
   * literals into `status` instead would have put the burden back on every one of those
   * call sites, which is how the 86% headline happened the first time.
   *
   * `undefined` means this control had no seeded verdict either, and that is a DIFFERENT
   * fact from a seeded 'not-started'. Read it through `hasSeededVerdict` / `bucketOf`,
   * never directly, and never with `||`.
   */
  seededStatus?: ChecklistStatus;
}

/** Structural shapes so this module stays independent of mockData's concrete types. */
export interface BasisControlLike extends ControlProvenance {
  status: string;
}
export interface BasisFrameworkLike {
  categories: { controls: BasisControlLike[] }[];
}

/**
 * The basis of a control, defaulting to `seeded`.
 *
 * Absence of the field is meaningful rather than unknown: the only way a control reaches
 * the UI without one is straight from the mockData literal, so there is nothing to
 * fabricate and no "undefined" state worth rendering.
 */
export function basisOf(control: ControlProvenance | null | undefined): ControlBasis {
  return control?.basis ?? 'seeded';
}

/** True when the rendered status came from the backend rather than a seeded literal. */
export function isBackedByBackend(control: ControlProvenance | null | undefined): boolean {
  const basis = basisOf(control);
  return basis === 'measured' || basis === 'attested';
}

// ───────────────────────── The three-bucket contract ─────────────────────────
//
// `measured + seeded + unassessed === total`, for every control, on every surface, with no
// row outside all three and no row in two. Two buckets is what produced the defects this
// module keeps being extended to prevent: measured-vs-everything-else let 759 seeded
// literals into a coverage percentage, and assessed-vs-not let an unmeasured framework
// publish a confident 0%.
//
// The buckets are NOT the same question as `ControlBasis`. `basis` asks "where did the
// status in `status` come from"; the bucket asks "what, if anything, is this row entitled
// to display as a verdict". They differ on exactly one row shape — a seeded row carrying a
// recovered literal — which is the row this contract exists for.

/**
 * What a control row is entitled to show.
 *
 *   - `measured`   — the backend answered for this row (basis `measured` or `attested`).
 *                    The ONLY bucket any percentage, coverage figure or `LiveDataBadge` may
 *                    count. A measured `fail` is in here exactly as a measured `pass` is:
 *                    the question is "did we look", not "did we pass".
 *   - `seeded`     — nothing measured it, and the catalog authored an illustrative verdict
 *                    for it. Displayed, labelled, and counted only by surfaces that carry a
 *                    `MockDataBadge`.
 *   - `unassessed` — nothing measured it and there is no illustrative verdict either. The
 *                    obligation binds and nobody has looked.
 */
export type ControlBucket = 'measured' | 'seeded' | 'unassessed';

/**
 * Whether this row carries an illustrative verdict to display.
 *
 * `!= null` catches `undefined` as well as `null`, which is the only safe test here: `||`
 * would also reject a hypothetical empty string, and `?? false` on a string is not a
 * boolean. A seeded `'not-started'` is explicitly NOT a verdict — it is an absence, and the
 * recovered catalog deliberately omits those 67 rows rather than storing the enum member
 * (see ./seededControlStatuses), so this reduces to a presence test.
 */
export function hasSeededVerdict(control: ControlProvenance | null | undefined): boolean {
  const seeded = control?.seededStatus;
  return seeded != null && seeded !== 'not-started';
}

/**
 * The bucket a control belongs to. Exhaustive and mutually exclusive by construction.
 *
 * THE RENDERER CONTRACT: `bucketOf(c) === 'seeded'` if and only if the row renders an
 * illustrative verdict. That biconditional is what makes the accounting checkable against
 * the screen instead of merely internally consistent, and it is asserted by the gate.
 *
 * Order of the three tests is load-bearing:
 *
 *   1. A BACKEND VERDICT WINS. This is the "provenance flips to measured" requirement, and
 *      it is where the supersession lives: both merge points overwrite `status`, so once an
 *      attestation or an evaluator verdict lands, the recovered literal underneath is stale
 *      and must stop being displayed and stop being counted as seeded.
 *   2. AN UNREADABLE PROBE SUPPRESSES THE LITERAL. An evaluator ran for THIS control and
 *      could not answer. Showing a hand-authored "Compliant" next to a failed real read is
 *      the precise adjacency that caused the original defect — `mergeControl`'s no-verdict
 *      branch keeps the existing status, and with a seeded `pass` underneath a failed AWS
 *      read rendered as compliant. The row reports "No verdict" and nothing else. Note the
 *      ordering against (1): `basisUnreadable` can be set on an ATTESTED row, because
 *      `mergeControl` does not clear basis, and there the real attestation still wins.
 *   3. Otherwise the literal shows, or the row is unassessed.
 */
export function bucketOf(control: ControlProvenance | null | undefined): ControlBucket {
  if (isBackedByBackend(control)) return 'measured';
  if (control?.basisUnreadable) return 'unassessed';
  return hasSeededVerdict(control) ? 'seeded' : 'unassessed';
}

export interface BucketTally {
  /** Controls counted. From the data, never a constant. */
  total: number;
  /** Rows the backend answered for. The only bucket a percentage may be taken over. */
  measured: number;
  /** Rows displaying a recovered illustrative verdict. */
  seeded: number;
  /** Rows with no verdict of any kind. */
  unassessed: number;
}

/**
 * Count controls into the three buckets.
 *
 * Returned as one object rather than three functions so a caller cannot take two of the
 * three and present them as the whole — "28 measured, 798 not measured" is the two-bucket
 * framing, and it is how a seeded row gets quietly filed as unassessed (or worse, the
 * reverse). Every consumer gets all three or none.
 */
export function tallyBuckets(frameworks: BasisFrameworkLike[]): BucketTally {
  const counts: Record<ControlBucket, number> = { measured: 0, seeded: 0, unassessed: 0 };
  let total = 0;

  frameworks.forEach((fw) => {
    fw.categories.forEach((cat) => {
      cat.controls.forEach((ctrl) => {
        total += 1;
        counts[bucketOf(ctrl)] += 1;
      });
    });
  });

  return { total, ...counts };
}

/**
 * Presentation metadata per bucket. Heroicons via the local `Icon` component only.
 *
 * The `seeded` entry reuses the vocabulary `CONTROL_BASIS_META.seeded` already established —
 * the word "Illustrative", the beaker icon, slate on a DASHED border — because a reader who
 * has learned the row chip should not have to learn a second language for the tile that
 * counts those rows. Nothing here is emerald, rose or amber: a bucket is a provenance, and
 * colouring a provenance as a verdict is what the dashed-slate treatment exists to avoid.
 */
export const CONTROL_BUCKET_META: Record<
  ControlBucket,
  { label: string; icon: IconName; className: string; title: string }
> = {
  measured: {
    label: 'Measured',
    icon: 'bolt',
    className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    title:
      'Measured — the control-plane backend supplied this row\'s status, either as a stored ' +
      'attestation or as a live AWS evaluator verdict in this session. These are the only ' +
      'rows any percentage or coverage figure on this page counts. Most evaluators are ' +
      'existence probes, so a pass means the resource the control depends on is present — ' +
      'not that the control works.',
  },
  seeded: {
    label: 'Illustrative',
    icon: 'beaker',
    className: 'bg-slate-50 text-slate-500 border-dashed border-slate-300',
    title:
      'Illustrative — the framework catalog authored a status literal for this row and ' +
      'nothing measured it. Shown so the shape of the obligation is visible; excluded from ' +
      'every percentage, every coverage count and every Live badge on this page.',
  },
  unassessed: {
    label: 'Not Assessed',
    icon: 'minus-circle',
    className: 'bg-white text-slate-400 border-slate-200',
    title:
      'Not assessed — no backend verdict and no illustrative literal. The obligation binds ' +
      'and nobody has looked. NOT "not applicable": this row is excluded from percentages ' +
      'for want of a measurement, not because the obligation does not apply.',
  },
};

/** Presentation metadata per basis. Heroicons via the local `Icon` component only. */
export const CONTROL_BASIS_META: Record<
  ControlBasis,
  { label: string; icon: IconName; className: string; title: string }
> = {
  measured: {
    label: 'Measured',
    icon: 'bolt',
    className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    title:
      'Measured — an AWS evaluator returned this verdict for this control during this session. ' +
      'Most evaluators are existence probes: they ask whether the AWS resource a control ' +
      'depends on is present. The guardrail evaluator is the exception — it joins real ' +
      'per-agent attachment across the fleet and will not pass while any agent is ' +
      'unprotected or unreadable. Neither kind is an efficacy test.',
  },
  attested: {
    label: 'Attested',
    icon: 'clipboard-document-check',
    className: 'bg-blue-50 text-blue-700 border-blue-200',
    title:
      'Attested — this status is a stored attestation from the control-plane backend, ' +
      'resolved onto this control by framework id + control id.',
  },
  seeded: {
    label: 'Illustrative',
    icon: 'beaker',
    className: 'bg-slate-50 text-slate-400 border-dashed border-slate-300',
    title:
      'Illustrative — this status is a seeded literal from the frontend framework catalog. ' +
      'Nothing measured it; treat it as reference data showing the shape of the obligation.',
  },
};

/** Presentation metadata for a control an evaluator could not answer for. */
export const CONTROL_NO_VERDICT_META: {
  label: string;
  icon: IconName;
  className: string;
  title: string;
} = {
  label: 'No verdict',
  icon: 'minus-circle',
  className: 'bg-amber-50 text-amber-700 border-amber-200',
  title:
    'No verdict — an evaluator ran for this control and returned no usable result ' +
    '(unknown or error). That is neither a pass nor a fail; the status shown beside it is ' +
    'still the unmeasured value.',
};

export interface BasisTally {
  /** Controls counted. Sourced from the catalog being tallied, not a constant. */
  total: number;
  measured: number;
  attested: number;
  /**
   * Controls whose BASIS is `seeded` — i.e. every row the backend did not answer for.
   *
   * NOT THE SEEDED BUCKET, and do not render it as one. This counts
   * `total - measured - attested`, which since 2026-10-26 spans BOTH the rows displaying a
   * recovered illustrative verdict AND the rows with no verdict at all. Several strings on
   * the Compliance Center used to say "the remaining N are seeded literals" off this field;
   * that was true when mockData.ts authored all 826 statuses and became an overstatement
   * the moment 67 of them had nothing to show. Use `tallyBuckets` for anything a human
   * reads.
   */
  seeded: number;
  /** Controls an evaluator ran for and could not answer. A subset of the three above. */
  unreadable: number;
  /** `measured + attested` — controls whose status came from the backend. */
  backed: number;
  /** `backed / total` as a percentage, one decimal place. 0 when there is nothing to count. */
  backedPct: number;
}

/**
 * Count controls by provenance across a set of frameworks.
 *
 * `backed` is the only coverage number this module will produce, and it is a count of
 * rows a backend answered for — not a score. A measured `fail` counts toward coverage
 * exactly as a measured `pass` does, because coverage asks "did we look?", not "did we
 * pass?". Blending the two is the defect this module exists to prevent.
 */
export function tallyBasis(frameworks: BasisFrameworkLike[]): BasisTally {
  const counts: Record<ControlBasis, number> = { measured: 0, attested: 0, seeded: 0 };
  let total = 0;
  let unreadable = 0;

  frameworks.forEach((fw) => {
    fw.categories.forEach((cat) => {
      cat.controls.forEach((ctrl) => {
        total += 1;
        counts[basisOf(ctrl)] += 1;
        if (ctrl.basisUnreadable) unreadable += 1;
      });
    });
  });

  const backed = counts.measured + counts.attested;
  return {
    total,
    measured: counts.measured,
    attested: counts.attested,
    seeded: counts.seeded,
    unreadable,
    backed,
    backedPct: total > 0 ? Math.round((backed / total) * 1000) / 10 : 0,
  };
}

export interface ChecklistTally {
  total: number;
  pass: number;
  inProgress: number;
  fail: number;
  notStarted: number;
  /** Controls that are not `not-started`. The denominator the checklist % has always used. */
  applicable: number;
  /**
   * `pass / applicable` as a whole percentage, or `null` when `applicable` is 0.
   *
   * NULLABLE, and the null is the point. This used to be
   * `applicable > 0 ? Math.round((pass / applicable) * 100) : 0`, which published a
   * confident `0` for a catalog in which nothing had been assessed. A reader cannot
   * distinguish that from a catalog whose controls were ALL assessed and none passed —
   * the strongest possible failure claim — and the only reason it was not visibly wrong
   * was that the seeded catalog always had a few hundred `'pass'` literals to divide.
   *
   * Since every one of the 826 seeded statuses became `'not-started'` (2026-10-26) the
   * zero arm is the COMMON case: it is reached for every framework with no stored
   * attestation, which is most of them. Returning `null` forces the call site to render a
   * dash and say "not assessed" instead of a red 0%.
   *
   * Computed through `checklistCompletenessPct` rather than inline, so this module has ONE
   * definition of checklist completeness instead of two that can drift on the null arm.
   */
  passPct: number | null;
}

/**
 * Count controls by `status`, ignoring provenance entirely.
 *
 * THIS FUNCTION'S MEANING INVERTED ON 2026-10-26 AND THE DOC HERE WAS WRONG FOR A DAY. It
 * used to read "the illustrative framework-checklist number ... callers rendering this must
 * carry a MockDataBadge — on the current catalog ~82% of it is seeded literals", and that
 * was accurate while mockData.ts authored 759 status literals. It is now backwards. Every
 * catalog row is seeded as `'not-started'`, so the only way a row reaches `pass`,
 * `in-progress` or `fail` is through a merge point that overwrote it from a stored
 * attestation or a live evaluator. `applicable` and `passPct` are therefore MEASURED-ONLY,
 * by construction rather than by filtering, and a MockDataBadge over them now understates
 * what they are.
 *
 * The recovered illustrative verdicts live in `seededStatus`, which this function does not
 * read. `tallySeededChecklist` below is their counterpart, and the two must never be added
 * together: their denominators are disjoint sets of rows, which is the point.
 *
 * Still kept separate from `tallyBasis`, for the original reason — one function that could
 * return both a coverage count and a pass rate is an invitation to blend them.
 */
export function tallyChecklist(frameworks: BasisFrameworkLike[]): ChecklistTally {
  let total = 0;
  let pass = 0;
  let inProgress = 0;
  let fail = 0;
  let notStarted = 0;

  frameworks.forEach((fw) => {
    fw.categories.forEach((cat) => {
      cat.controls.forEach((ctrl) => {
        total += 1;
        if (ctrl.status === 'pass') pass += 1;
        else if (ctrl.status === 'in-progress') inProgress += 1;
        else if (ctrl.status === 'fail') fail += 1;
        else if (ctrl.status === 'not-started') notStarted += 1;
      });
    });
  });

  const applicable = total - notStarted;
  return {
    total,
    pass,
    inProgress,
    fail,
    notStarted,
    applicable,
    // One definition of checklist completeness, shared with the function above, so the
    // null arm cannot drift between them.
    passPct: checklistCompletenessPct(pass, total, notStarted),
  };
}

export interface SeededChecklistTally {
  /** Controls looked at. Includes rows in all three buckets. */
  total: number;
  /** Rows in the `seeded` bucket — i.e. rows actually displaying an illustrative verdict. */
  seeded: number;
  pass: number;
  inProgress: number;
  fail: number;
  /**
   * `pass / seeded` as a whole percentage, or `null` when no row is in the seeded bucket.
   *
   * NULLABLE FOR THE SAME REASON `ChecklistTally.passPct` IS, and it is not interchangeable
   * with it. The denominator here is the seeded rows ONLY. It is an answer to "how complete
   * does the authored checklist look", which is a statement about how the catalog was
   * written; it is never posture, it never shares a tile with a measured figure, and no
   * caller may render it without a `MockDataBadge`.
   */
  passPct: number | null;
}

/**
 * Count the recovered illustrative verdicts — the seeded bucket, and only it.
 *
 * SUPERSESSION IS HANDLED HERE, AND IT IS THE REASON THIS DOES NOT SIMPLY COUNT
 * `seededStatus`. A row keeps its recovered literal in `seededStatus` forever, including
 * after a stored attestation or a live evaluator has supplied a real verdict for it. Once
 * that happens the literal is stale: `bucketOf` reports the row as `measured`, the UI stops
 * displaying the literal, and counting it here as well would double-count the row — once in
 * the measured figure under a Live badge, once in the illustrative figure under a Mock
 * badge, with the two adding to more than the catalog. Gating on `bucketOf(ctrl) ===
 * 'seeded'` makes this tally count exactly the rows on screen showing an illustrative
 * verdict, which is the renderer contract stated on `bucketOf`.
 *
 * `'not-started'` is not counted into any of the three status fields, because the recovered
 * catalog holds no such entry and `hasSeededVerdict` would have excluded the row anyway.
 */
export function tallySeededChecklist(frameworks: BasisFrameworkLike[]): SeededChecklistTally {
  let total = 0;
  let seeded = 0;
  let pass = 0;
  let inProgress = 0;
  let fail = 0;

  frameworks.forEach((fw) => {
    fw.categories.forEach((cat) => {
      cat.controls.forEach((ctrl) => {
        total += 1;
        if (bucketOf(ctrl) !== 'seeded') return;
        seeded += 1;
        if (ctrl.seededStatus === 'pass') pass += 1;
        else if (ctrl.seededStatus === 'in-progress') inProgress += 1;
        else if (ctrl.seededStatus === 'fail') fail += 1;
      });
    });
  });

  return {
    total,
    seeded,
    pass,
    inProgress,
    fail,
    // Reuses the one definition of completeness. `total - notStarted` is spelled
    // `seeded - 0` here: every row in this denominator carries a verdict by construction,
    // so there is nothing to exclude, and `seeded === 0` takes the same null arm.
    passPct: checklistCompletenessPct(pass, seeded, 0),
  };
}

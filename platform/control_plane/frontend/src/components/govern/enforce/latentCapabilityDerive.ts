/**
 * latentCapabilityDerive — every sentence, tone and figure the latent-capability panel
 * renders, decided here so each one is assertable over a VALUE rather than over a DOM.
 *
 * The panel itself decides nothing. That split is the repo convention for this directory
 * (`modelDenyPlanDerive.ts` is its sibling) and it exists because a claim rendered inside
 * JSX can only be tested by scanning source text, which a reworded string silently
 * satisfies.
 *
 * ## THE ONE THING TO UNDERSTAND BEFORE CHANGING ANYTHING HERE
 *
 * This surface publishes `permitted \ actual` — roles holding an Allow covering
 * `bedrock:InvokeModel` that were not seen exercising it inside a stated window. It is a
 * CEILING: the permitted half is a statement about now, the actual half can only ever be a
 * subset of what a principal has ever done, and subtracting a subset leaves a superset.
 *
 * So the two directions are NOT symmetric, and every function below respects it:
 *
 *   * an EMPTY set proves no role holds an unexercised grant — a strong, actionable pass;
 *   * a NON-EMPTY set is a REVIEW QUEUE, because a member may have invoked the day before
 *     the window opened. Revoking a grant purely because it appears here is how a working
 *     agent gets broken, so no sentence here phrases a row as a defect.
 *
 * ## AND `live` IS ABOUT THE READ, NOT THE ROWS
 *
 * `counts()` gates every figure on `live` AND on the field being non-null, so an
 * unreadable store cannot render a number at all. The fabrication that guards against is
 * specific: `permitted \ {}` is the whole permitted set, so a dead invocation read treated
 * as "nobody invoked" would publish every role in the account as latent — a large,
 * specific, confident, false finding.
 */

import type { AwsLatentCapabilityResponse, AwsLatentPrincipal } from '../../../api/client';

export type LatentTone = 'ok' | 'warn' | 'bad' | 'unknown';

export const TONE_CLASS: Record<LatentTone, string> = {
  ok: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  warn: 'bg-amber-50 text-amber-800 border-amber-200',
  bad: 'bg-rose-50 text-rose-800 border-rose-200',
  unknown: 'bg-slate-100 text-slate-600 border-slate-200',
};

/**
 * What a figure reads as when it was not measured.
 *
 * NOT "0", and not "—". A dash is read as a zero by most people; this says which kind of
 * nothing it is.
 */
export const NOT_MEASURED = 'not measured';

/** Window choices offered. A WIDER window gives a TIGHTER ceiling — see `WINDOW_HINT`. */
export const WINDOW_OPTIONS: ReadonlyArray<{ hours: number; label: string }> = [
  { hours: 24, label: 'Last 24 hours' },
  { hours: 168, label: 'Last 7 days' },
  { hours: 336, label: 'Last 14 days' },
  { hours: 720, label: 'Last 30 days' },
];

export const WINDOW_HINT =
  'A WIDER window produces a SMALLER list, which is the opposite of the usual intuition: '
  + 'more roles get seen invoking, so fewer of them look unexercised. The 7-day default '
  + 'matches the cap on the invocation aggregates endpoint so the two surfaces can be '
  + 'compared without converting windows.';

/**
 * The bound, rendered beside the count every time rather than filed under a disclosure.
 *
 * AN UNRECOGNISED VALUE SAYS SO INSTEAD OF GUESSING. If the backend ever starts sending
 * `floor` — the bound its SIBLING deny-plan surface sends — this must not silently render
 * it as a ceiling, because a floor and a ceiling point at opposite remedies.
 */
export function boundClaim(r: AwsLatentCapabilityResponse): {
  kind: 'ceiling' | 'unmeasurable' | 'unrecognised';
  tone: LatentTone;
  headline: string;
} {
  if (r.bound === 'ceiling') {
    return {
      kind: 'ceiling',
      tone: 'warn',
      headline:
        'A CEILING, not a measurement: every truly unexercised grant is in this list, and '
        + 'some entries invoked before the window opened. An empty list is proof; a '
        + 'non-empty one is a review queue.',
    };
  }
  if (r.bound === 'unmeasurable') {
    return {
      kind: 'unmeasurable',
      tone: 'unknown',
      headline:
        'UNMEASURABLE: a half of the difference did not answer, so the set has no bound at '
        + 'all. It is not empty, and it is not everything.',
    };
  }
  return {
    kind: 'unrecognised',
    tone: 'unknown',
    headline:
      `The response claims the bound "${r.bound}", which this surface has no basis to `
      + 'interpret. Read nothing from the count until that is resolved — a floor and a '
      + 'ceiling imply opposite remedies.',
  };
}

/** The verdict against the MEASURABLE requirement, argued from the response's own reason. */
export function verdictClaim(r: AwsLatentCapabilityResponse): {
  tone: LatentTone;
  label: string;
  reason: string;
} {
  if (r.verdict === 'met') {
    return { tone: 'ok', label: 'Every permitted role invoked in the window', reason: r.verdict_reason };
  }
  if (r.verdict === 'unmet') {
    return { tone: 'bad', label: 'Unexercised invoke grants exist', reason: r.verdict_reason };
  }
  return {
    tone: 'unknown',
    label: `Unmeasurable${r.unmeasurable_kind ? ` (${r.unmeasurable_kind})` : ''}`,
    reason: r.verdict_reason,
  };
}

/**
 * Every figure, gated on the READ. Returns strings so a null can never reach `toLocaleString`.
 *
 * `reconciles` IS AN ACCOUNTING IDENTITY, NOT A DISPLAY FLAG. permitted - exercised must
 * equal latent; when it does not, the three numbers describe different populations and the
 * panel says so rather than showing a subtraction that does not hold.
 */
export function counts(r: AwsLatentCapabilityResponse): {
  latent: string;
  permitted: string;
  exercised: string;
  rolesRead: string;
  callers: string;
  reconciles: boolean | null;
} {
  const g = (v: number | null): string => (r.live && v !== null ? String(v) : NOT_MEASURED);
  const reconciles =
    r.live && r.permitted_count !== null && r.exercised_count !== null && r.latent_count !== null
      ? r.permitted_count - r.exercised_count === r.latent_count
      : null;
  return {
    latent: g(r.latent_count),
    permitted: g(r.permitted_count),
    exercised: g(r.exercised_count),
    rolesRead: g(r.roles_read),
    callers: g(r.callers_in_window),
    reconciles,
  };
}

/**
 * The window claim, which must travel with every figure.
 *
 * `note` IS RENDERED VERBATIM FROM THE BACKEND rather than rebuilt here, following the
 * precedent set by the concentration-risk card: the backend measured the log group's start
 * date, so the backend states the consequence. A second copy of the sentence in TypeScript
 * is a second thing to keep true.
 */
export function windowClaim(r: AwsLatentCapabilityResponse): {
  tone: LatentTone;
  label: string;
  note: string;
  dataStart: string;
} {
  const { hours, effective_hours, window_exceeds_data, data_available_from } = r.window;
  if (window_exceeds_data) {
    return {
      tone: 'bad',
      label: `${hours}h requested · ${effective_hours ?? NOT_MEASURED}h of evidence`,
      note: r.window.note,
      dataStart: data_available_from ?? NOT_MEASURED,
    };
  }
  if (data_available_from === null) {
    return {
      tone: 'unknown',
      label: `${hours}h requested · evidence depth ${NOT_MEASURED}`,
      note: r.window.note,
      dataStart: NOT_MEASURED,
    };
  }
  return {
    tone: 'ok',
    label: `${hours}h, inside the log group's lifetime`,
    note: r.window.note,
    dataStart: data_available_from,
  };
}

/**
 * Rows, split by whether revoking the grant is even an option.
 *
 * AVA's own and eval-bearing roles are separated rather than filtered. They are EXPECTED to
 * hold the grant and may legitimately idle, and the enforcement surface records why denying
 * them is self-sealing — but dropping them would make the list look smaller than the
 * discovery was, and "we found nothing there" versus "we found something and set it aside"
 * is the difference a reviewer most needs.
 */
export function rowGroups(r: AwsLatentCapabilityResponse): {
  reviewable: AwsLatentPrincipal[];
  neverRevoke: AwsLatentPrincipal[];
} {
  const rows = r.live ? r.latent_principals : [];
  return {
    reviewable: rows.filter(p => !p.never_deny_reason),
    neverRevoke: rows.filter(p => !!p.never_deny_reason),
  };
}

/**
 * Everything that bounds this answer, worst first, RENDERED VERBATIM.
 *
 * The backend orders these (read failures, then truncation, then the window, then the
 * permanent method limits) and owns the wording. Re-ranking or rewording them here would
 * put a second editorial judgement between the measurement and the reader.
 */
export function limits(r: AwsLatentCapabilityResponse): string[] {
  return r.coverage_limits;
}

/**
 * Whether the panel may show a table at all.
 *
 * FALSE ON A DEAD READ EVEN THOUGH `latent_principals` IS ALREADY EMPTY. Belt and braces on
 * purpose: this is the one surface where a rendered table of role names, produced from a
 * failed read, would be a fabricated security finding. Two independent guards is the right
 * number for that.
 */
export function mayRenderRows(r: AwsLatentCapabilityResponse): boolean {
  return r.live && r.bound === 'ceiling' && r.latent_count !== null;
}

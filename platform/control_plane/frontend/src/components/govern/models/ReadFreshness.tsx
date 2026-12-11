/**
 * HOW OLD IS THIS ANSWER? — the one place the model read's age is turned into something a
 * reader can see.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS, measured 2026-11-12
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `GET /govern/models/onboarding` is served from a 600-second process cache. An operator
 * recorded a real approval for `amazon.nova-micro-v1:0` (HTTP 201, then a 200 reading back
 * `status: "approved"`), re-read the endpoint seconds later, saw `approved: false` and
 * `in_use_unapproved: 9` unchanged, and CONCLUDED THE WRITE HAD FAILED. It had not:
 * recreating the backend container returned `approved: true` and `in_use_unapproved: 8`
 * from the same code. Both the write path and the read path were correct. The response
 * simply did not say it predated the action.
 *
 * `a1c05a91` fixed the BACKEND half: a model decision write now invalidates the cache, and
 * every response carries `cached_age_seconds`. **No component rendered the field.** So the
 * number an operator could have used to tell "measured now" from "measured ten minutes ago"
 * was on the wire and off the screen, which is the same situation as before for anyone
 * reading the UI.
 *
 * ── THREE STATES, AND NO PAIR OF THEM MAY RENDER AS ANOTHER ───────────────────────────────
 * This is the whole correctness property, so it is spelled out:
 *
 *   - **`0`** means THIS request measured the reads. It is the one value that claims "now".
 *   - **`null` / absent** means nobody stamped an age. That is UNKNOWN, and rendering it as
 *     `0` would publish the strongest available freshness claim over no evidence at all.
 *     It is the LIVE arm today: the backend container has no source mount and has not been
 *     rebuilt since `a1c05a91`, so a surface that treated absence as `0` would be wrong on
 *     every page load right now rather than in some future edge case.
 *   - **A positive number** is a real age, and the only question left is whether it is worth
 *     interrupting the reader for.
 *
 * ── WHY A FRESH READ IS SILENT, AND WHY THE BAR IS 60 SECONDS ─────────────────────────────
 * A disclosure that fires on every page load is noise, and noise is how a real disclosure
 * gets ignored. So `now` and `fresh` render NOTHING visible and put the age in the tooltip
 * the badge beside them already carries; `stale` and `unknown` render an inline note.
 *
 * 60 seconds is derived from the defect rather than picked for roundness. A model decision
 * write invalidates this cache, so any non-zero age also means no decision was recorded in
 * this process since that load — under a minute, nothing a person did on this screen can
 * have moved these numbers, and the backend's own `note` stamp already carries the age from
 * 2 seconds for anyone who hovers. At a minute or more the read predates most of the
 * reader's time on the page and, with a 600-second TTL, can be ten minutes old. That is the
 * span in which the measured defect happened.
 *
 * ── NOT A NEW BADGE ───────────────────────────────────────────────────────────────────────
 * Deliberately inline text, not a chip. This module's honesty vocabulary is
 * `LiveDataBadge` / `MockDataBadge` / `PendingDataBadge`, and a fourth pill-shaped thing
 * beside them would read as a fourth provenance verdict rather than as a qualifier on the
 * one already there. The age QUALIFIES a live read; it does not replace its verdict.
 *
 * `<span>` and `<div>`, never `<p>`: `test_model_prose_density.test.ts` caps rendered
 * paragraphs per file across this module and this file is pinned at 0.
 */

/** Seconds at which the age stops being a tooltip and starts being on the page. */
export const STALE_AFTER_SECONDS = 60;

export type ReadFreshnessKind = 'unknown' | 'now' | 'fresh' | 'stale';

export interface ReadFreshness {
  kind: ReadFreshnessKind;
  /**
   * The age in seconds, or null when it is UNKNOWN.
   *
   * `null` here is never `0`. A consumer that renders this field must branch on `kind`, or
   * at minimum on `seconds === null`, before putting it next to the word "ago".
   */
  seconds: number | null;
  /**
   * The text to put ON THE PAGE, or null when this state should stay quiet.
   *
   * Null for `now` and `fresh` — see the 60-second reasoning above. Non-null for `stale`
   * and `unknown`, which are the two states a reader needs without hovering.
   */
  label: string | null;
  /** The tooltip sentence. ALWAYS present, in every state, including the quiet ones. */
  detail: string;
}

/**
 * Seconds as a human duration. Short units on purpose: this renders in a 10px inline note
 * beside a badge, not in a sentence.
 */
export function formatReadAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hours}h` : `${hours}h ${rem} min`;
}

/**
 * `cached_age_seconds` -> what to show.
 *
 * Takes `number | null | undefined` because an older backend omits the field entirely and
 * `undefined` must land in the same arm as an explicit `null`: both mean "nobody said", and
 * a surface cannot tell them apart in a way that matters to a reader.
 *
 * A NEGATIVE OR NON-FINITE VALUE IS UNKNOWN, NOT ZERO. The backend clamps with
 * `max(0, ...)` so it should not arrive, but clock skew across a rebuild is exactly the kind
 * of thing that produces a `-3` — and `-3` coerced toward zero would claim "measured now",
 * which is the one claim this file exists to stop being made without evidence.
 */
export function readFreshness(ageSeconds: number | null | undefined): ReadFreshness {
  if (typeof ageSeconds !== 'number' || !Number.isFinite(ageSeconds)) {
    return {
      kind: 'unknown',
      seconds: null,
      label: 'read age not reported',
      detail:
        'This response did not say how old its reads are, so their age is UNKNOWN - it is '
        + 'not "just now". A backend older than this field returns nothing here. Treat every '
        + 'count beside it as being of unknown age until the age arrives.',
    };
  }
  if (ageSeconds < 0) {
    return {
      kind: 'unknown',
      seconds: null,
      label: 'read age not reported',
      detail:
        `This response reported an age of ${ageSeconds} seconds, which is not a measurement, `
        + 'so the age is treated as UNKNOWN rather than rounded toward "just now".',
    };
  }
  if (ageSeconds === 0) {
    return {
      kind: 'now',
      seconds: 0,
      label: null,
      detail:
        'Measured by this request. Every count beside this badge was read from AWS while '
        + 'this page loaded, so nothing recorded before now is missing from it.',
    };
  }
  if (ageSeconds < STALE_AFTER_SECONDS) {
    return {
      kind: 'fresh',
      seconds: ageSeconds,
      label: null,
      detail:
        `Measured ${formatReadAge(ageSeconds)} ago, inside the ${STALE_AFTER_SECONDS}-second `
        + 'bar this module treats as fresh. A recorded model decision clears this cache, so '
        + 'an age this small also means no decision has been recorded since.',
    };
  }
  return {
    kind: 'stale',
    seconds: ageSeconds,
    label: `measured ${formatReadAge(ageSeconds)} ago`,
    detail:
      `These counts were read from AWS ${formatReadAge(ageSeconds)} ago and served from a `
      + 'cache since. An approval or a retirement recorded by someone else in that window is '
      + 'NOT reflected here - which is how a successful write has been mistaken for a failed '
      + 'one on this very screen. Reload to pay for a fresh read.',
  };
}

/**
 * The badge tooltip: the age sentence, then whatever the response said about itself.
 *
 * The backend also appends its own short `Cached Ns ago` stamp to `note` once the age is
 * >= 2s, so the two can sit in one tooltip. They cannot DISAGREE - both come from the same
 * `cached_age_seconds` on the same response - and the note is passed through verbatim rather
 * than being edited here, because parsing a backend-owned string to strip a phrase out of it
 * would be a second place for the convention to be wrong.
 */
export function readFreshnessDetail(
  note: string | null | undefined,
  ageSeconds: number | null | undefined,
): string {
  const { detail } = readFreshness(ageSeconds);
  return note ? `${detail} · ${note}` : detail;
}

/**
 * The inline note. Renders NOTHING when the read is fresh enough not to need saying.
 *
 * Mount it beside the surface's existing provenance badge, once per surface rather than once
 * per number: every count on these surfaces comes from the one read, so one age qualifies
 * all of them and five copies of it would be five chances to look like a rendering fault.
 */
export function ReadAgeNote({ age }: { age: number | null | undefined }) {
  const state = readFreshness(age);
  if (state.label === null) return null;
  return (
    <span
      className={`text-[10px] cursor-help tabular-nums ${
        state.kind === 'stale' ? 'text-amber-700' : 'text-slate-500'
      }`}
      title={state.detail}
    >
      {state.label}
    </span>
  );
}

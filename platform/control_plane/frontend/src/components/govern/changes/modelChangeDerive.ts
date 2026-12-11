/**
 * Pure derivations for the model change record (the change timeline).
 *
 * Extracted from the component so every honesty rule is VALUE-assertable. `tsc` cannot
 * tell a null from a false: `successor_verified ? …` and `verified ?? false` are both
 * perfectly typed and each one destroys the distinction this surface exists to make. Only
 * a value assertion stops them, so each rule below has a test that pins the string the
 * right code produces ALONGSIDE the one the wrong code would.
 *
 * ══════════════════ THE FOUR RULES, IN ORDER OF HOW BADLY THEY FAIL ══════════════════
 *
 * 1. **A CHANGE AWS FORCED ON US IS NOT A CHANGE WE ELECTED, AND THEY MAY NOT RENDER
 *    ALIKE.** This is the entire reason `change_type` is a closed enum rather than a free
 *    string: the enum's job is to record WHO DECIDED. `aws_end_of_life` is a deadline set
 *    outside this account — the only open question it leaves is whether we are ready.
 *    `approved` / `decommissioned` / `migrated` / `routing_changed` / `threshold_changed`
 *    are decisions somebody here made, on our own timetable, reversible by us. A timeline
 *    that draws both as the same grey row with the same icon has deleted the one fact the
 *    reader needs first. `decider()` is the partition and `CHANGE_VISUALS` is the vocabulary.
 *
 * 2. **AN UNRECOGNISED `change_type` IS NEITHER FORCED NOR ELECTIVE.** The enum is closed
 *    on the BACKEND, not on the wire: this build can be served a token a newer backend
 *    added. The dangerous default is `elective`, because it reads as "we chose this" about
 *    something nobody here has ever seen. `decider()` returns a third value, `'unknown'`,
 *    and the row says so. This is why `ModelChangeRecord.change_type` is typed `string` in
 *    client.ts and narrowed HERE — a `change_type: ModelChangeType` on the wire type would
 *    have `tsc` assert a guarantee the network does not make.
 *
 * 3. **`successor_verified` IS TRI-STATE AND `null` IS NOT `false`.** `true` = the named
 *    successor was checked and is ACTIVE + evaluated + approved. `false` = it was checked
 *    and FAILED. `null` = THE CHECK DID NOT RUN, which is not a failure and must not be
 *    coloured like one. The exact defect already shipped: the old surface recommended
 *    `sonnet-4-5` as the migration target for `sonnet-4-0` after AWS had already marked
 *    sonnet-4-5 LEGACY. A truthiness test (`row.successor_verified ? 'ok' : 'failed'`)
 *    collapses `null` onto `false` and cries wolf; `!== false` collapses it onto `true` and
 *    reprints the original defect. Only `=== true` / `=== false` appear below.
 *
 * 4. **AN EMPTY ANSWER AND A FAILED READ ARE DIFFERENT FINDINGS.** "No model changes
 *    recorded" is a MEASURED ZERO — the log answered and the register is empty, which on
 *    this account is the true state (the decision store holds 0 items). "The change log did
 *    not answer" is NOT a measurement: the history may be long and we cannot see it.
 *    `timelineRead()` returns a discriminated union so the two cannot share a rendering,
 *    and `kind` is what the component branches on.
 *
 * A fifth, smaller one: a `before`/`after` snapshot that was never recorded is not
 * "nothing changed". `stateDiff()` separates `absent` from `identical`.
 *
 * Gated by src/tests/test_model_change_derive.test.ts.
 *
 * ══════════════════════════════ BACKEND PROVENANCE ══════════════════════════════
 *
 * This file was written against an agreed field list BEFORE the backend existed, then
 * RECONCILED by me on 2026-11-04 against the landed
 * `backend/src/models/govern_model_change.py` and `routes/govern_models.py:1194`. What the
 * reconciliation changed is worth naming, because none of it was visible from the field
 * list and three of the four would have shipped as defects:
 *
 *   · the response field is `records`, not `changes`;
 *   · `changes_measured` is a SECOND flag beside `live`, and when it is false every count
 *     on the response is null rather than zero. Checking only `live` would have let a
 *     store that did not answer render as a measured-empty register;
 *   · `scan_truncated` means the rows are a PAGE and every count over them is a FLOOR.
 *     There was no such concept in the field list, and a floor shown as a total is the
 *     quiet version of the fabrication this module replaced;
 *   · `decided_by` is published as a computed field, so the frontend's own mapping can be
 *     CROSS-CHECKED rather than merely duplicated — see `deciderDisagreement`.
 *
 * The six `change_type` values and the tri-state `successor_verified` DID match the field
 * list exactly, and the backend's `SuccessorVerification` turns out to be richer: a
 * four-state verdict over three independently-unknowable legs, with `evidence` lines that
 * carry each leg's denominator. Those legs are rendered verbatim, never paraphrased.
 *
 * THE BACKEND IS THE SOURCE OF TRUTH FOR THE WIRE SHAPE. Reconcile against that file, not
 * against this docblock. The surface still degrades honestly on a 404 — not because the
 * endpoint is missing today, but because a backend older than its UI is a permanent
 * production condition rather than a transient one.
 */

import type {
  ChangeDecidedBy, ModelChangeLog, ModelChangeRecord, SuccessorVerification,
} from '../../../api/client';
import type { IconName } from '../icons';
import type { ReadFailure } from '../operations/readFailure';

// ───────────────────────────── Vocabulary ─────────────────────────────
//
// These strings ARE the honesty contract. The tests pin them, so changing one is a
// deliberate act rather than a typo.

/** Rendered wherever a field was not recorded. Never an empty cell, never a 0. */
export const NOT_RECORDED = 'not recorded';
/** The measured-zero headline. The read ANSWERED and the register is empty. */
export const MEASURED_EMPTY = 'No model changes recorded';
/** The failed-read headline. Must never be mistaken for the line above. */
export const READ_FAILED = 'The change log did not answer — this is not an empty history';
/** `successor_verified === null`, with a successor named. Not a failure. */
export const SUCCESSOR_UNVERIFIED = 'successor not verified';
/** `successor_verified === false`. The shipped defect this surface exists to catch. */
export const SUCCESSOR_FAILED = 'successor FAILED verification';
/** `successor_verified === true`. */
export const SUCCESSOR_VERIFIED = 'successor verified';

/**
 * The closed enum, as the backend is building it.
 *
 * Order is the render order of the filter chips, and it is deliberate: the forced one
 * first, because it is the one with a deadline attached.
 */
export const CHANGE_TYPES = [
  'aws_end_of_life',
  'approved',
  'decommissioned',
  'migrated',
  'routing_changed',
  'threshold_changed',
] as const;

export type ModelChangeType = (typeof CHANGE_TYPES)[number];

/**
 * WHO DECIDED. Three values, not two — see rule 2.
 *
 * `forced`   something outside this account set the date; we only choose our readiness.
 * `elective` a person or policy here decided it, on our timetable, reversible by us.
 * `unknown`  this build does not recognise the token. Neither claim can be made.
 */
export type ChangeDecider = 'forced' | 'elective' | 'unknown';

export interface ChangeVisual {
  /** The canonical type, or null when the token is unrecognised. */
  type: ModelChangeType | null;
  /** Human label for the row and the filter chip. */
  label: string;
  /**
   * Icon from `govern/icons.tsx`. Forced and elective never share one.
   *
   * Typed `IconName`, not `string`, so a typo is a COMPILE error rather than an `<svg>`
   * that renders empty — `PATHS[name]` on an unknown key is `undefined` and React draws
   * nothing at all, which on this surface would silently delete signal 2 of the four that
   * separate a forced change from an elective one.
   */
  icon: IconName;
  decider: ChangeDecider;
  /** Short chip text naming the decider. */
  deciderLabel: string;
  /** The distinction, STATED. Rendered as a `title=` tooltip, not as body copy. */
  deciderDetail: string;
  /** Left rail + background for the row. The at-a-glance half of rule 1. */
  rowClass: string;
  /** Chip classes for the type badge. */
  chipClass: string;
  /** What this change type means, for the type chip's `title=`. */
  meaning: string;
}

const FORCED_DETAIL =
  'AWS DECIDED THIS. The date was set outside this account by the model provider’s '
  + 'lifecycle schedule, so it is not reversible here and the only question it leaves open '
  + 'is whether we are ready before it lands. Elective changes — approvals, '
  + 'decommissions, migrations, routing and threshold edits — are the opposite: '
  + 'somebody here chose them, on our own timetable.';

const ELECTIVE_DETAIL =
  'WE DECIDED THIS. A person or a policy inside this account made the change, on our own '
  + 'timetable, and it can be reversed here. Contrast an AWS end-of-life row, which is a '
  + 'deadline imposed from outside: that one cannot be declined, only prepared for.';

const UNKNOWN_DETAIL =
  'This build does not recognise this change type, so it cannot say whether AWS forced the '
  + 'change or somebody here elected it. It is counted as NEITHER rather than defaulted to '
  + 'elective, because defaulting would assert that we chose something nobody here has seen. '
  + 'A backend newer than this UI is the usual cause.';

/** Forced: amber rail, and the only type that carries the `bolt`. */
const FORCED_ROW = 'border-l-4 border-amber-500 bg-amber-50/70 border-y border-r border-amber-200/60';
/** Elective: neutral rail on the house card background. */
const ELECTIVE_ROW = 'border-l-4 border-slate-300 bg-white/80 border-y border-r border-slate-200/60';
/** Unrecognised: dashed, so it is visibly a question rather than a finding. */
const UNKNOWN_ROW = 'border-l-4 border-dashed border-slate-400 bg-slate-50/80 border-y border-r border-dashed border-slate-300/70';

const FORCED_CHIP = 'bg-amber-100 text-amber-900 border-amber-300';
const UNKNOWN_CHIP = 'bg-slate-100 text-slate-500 border-dashed border-slate-300';

export const CHANGE_VISUALS: Record<ModelChangeType, ChangeVisual> = {
  aws_end_of_life: {
    type: 'aws_end_of_life',
    label: 'AWS end of life',
    icon: 'bolt',
    decider: 'forced',
    deciderLabel: 'AWS decided',
    deciderDetail: FORCED_DETAIL,
    rowClass: FORCED_ROW,
    chipClass: FORCED_CHIP,
    meaning:
      'AWS published a deprecation or end-of-life date for this model. Nothing in this '
      + 'account chose it and nothing here can defer it.',
  },
  approved: {
    type: 'approved',
    label: 'Approved',
    icon: 'check-badge',
    decider: 'elective',
    deciderLabel: 'We decided',
    deciderDetail: ELECTIVE_DETAIL,
    rowClass: ELECTIVE_ROW,
    chipClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    meaning: 'An approver in this account cleared this model for use.',
  },
  decommissioned: {
    type: 'decommissioned',
    label: 'Decommissioned',
    icon: 'archive-box',
    decider: 'elective',
    deciderLabel: 'We decided',
    deciderDetail: ELECTIVE_DETAIL,
    rowClass: ELECTIVE_ROW,
    chipClass: 'bg-slate-100 text-slate-700 border-slate-300',
    meaning:
      'Retired deliberately by this account. The model stays on the record rather than '
      + 'vanishing from the population.',
  },
  migrated: {
    type: 'migrated',
    label: 'Migrated',
    icon: 'arrows-right-left',
    decider: 'elective',
    deciderLabel: 'We decided',
    deciderDetail: ELECTIVE_DETAIL,
    rowClass: ELECTIVE_ROW,
    chipClass: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    meaning: 'Traffic was moved from this model to a named successor by a decision here.',
  },
  routing_changed: {
    type: 'routing_changed',
    label: 'Routing changed',
    icon: 'signal',
    decider: 'elective',
    deciderLabel: 'We decided',
    deciderDetail: ELECTIVE_DETAIL,
    rowClass: ELECTIVE_ROW,
    chipClass: 'bg-sky-50 text-sky-700 border-sky-200',
    meaning:
      'An inference profile or prompt router that carries this model’s traffic was '
      + 'edited here.',
  },
  threshold_changed: {
    type: 'threshold_changed',
    label: 'Threshold changed',
    icon: 'scale',
    decider: 'elective',
    deciderLabel: 'We decided',
    deciderDetail: ELECTIVE_DETAIL,
    rowClass: ELECTIVE_ROW,
    chipClass: 'bg-violet-50 text-violet-700 border-violet-200',
    meaning:
      'A gate or drift threshold applied to this model was edited here. Thresholds are '
      + 'policy, not measurement.',
  },
};

export function isKnownChangeType(raw: unknown): raw is ModelChangeType {
  return typeof raw === 'string' && (CHANGE_TYPES as readonly string[]).includes(raw);
}

/**
 * THE PARTITION. Never returns `'elective'` for a token it does not know — see rule 2.
 */
export function decider(raw: unknown): ChangeDecider {
  if (!isKnownChangeType(raw)) return 'unknown';
  return CHANGE_VISUALS[raw].decider;
}

/** The backend's `decided_by`, mapped onto this file's three-value partition. */
export function deciderOfDecidedBy(raw: ChangeDecidedBy | undefined | null): ChangeDecider {
  if (raw === 'aws') return 'forced';
  if (raw === 'governance') return 'elective';
  return 'unknown';
}

/**
 * CROSS-CHECK, not a substitute.
 *
 * The backend publishes `decided_by` as a `computed_field` off `change_type`, so the two
 * cannot disagree THERE. They can disagree HERE: this build maps six types and a newer
 * backend can serve a seventh, in which case `decided_by` carries a real answer and
 * `decider()` honestly says `unknown`. That is not a defect and is not flagged.
 *
 * What IS flagged is a CONTRADICTION — both sides claim to know and they claim different
 * things. One of two causes, and both matter: the backend reclassified a type without this
 * UI following, or a row was hand-built. Either way the row's amber rail may be attributing
 * an AWS decision to us or the reverse, which is the one direction this surface exists to
 * get right.
 *
 * Returns null when there is nothing to say, so a caller can render it or not.
 */
export function deciderDisagreement(row: ModelChangeRecord): string | null {
  const ours = decider(row.change_type);
  const theirs = deciderOfDecidedBy(row.decided_by);
  if (ours === 'unknown' || theirs === 'unknown') return null;
  if (ours === theirs) return null;
  return (
    `CONTRADICTION: this UI reads change_type "${String(row.change_type).slice(0, 48)}" as `
    + `${ours === 'forced' ? 'AWS-forced' : 'our decision'}, and the backend's decided_by `
    + `says "${row.decided_by}" (${theirs === 'forced' ? 'AWS-forced' : 'our decision'}). `
    + 'One of the two is wrong about WHO DECIDED. Do not act on the colour of this row '
    + 'until it is resolved.'
  );
}

/**
 * The retrospective-snapshot disclosure, surfaced because nobody has to remember to.
 *
 * `before_precedes_change === false` means the "before" snapshot was captured AFTER the
 * change occurred — so it is a reading of the post-change world wearing the label
 * "before". That cannot be fixed (nobody kept the earlier state) and must not be hidden.
 * `=== false` only: null is "not measured" and a missing field is not a finding.
 */
export function retrospectiveNote(row: ModelChangeRecord): string | null {
  if (row.before_precedes_change !== false) return null;
  return (
    'The "before" snapshot on this row was captured AFTER the change occurred, so it '
    + 'describes the POST-change world. The change was recorded after the fact and nobody '
    + 'kept the earlier state. Treat the before column as a label, not as evidence of what '
    + 'was replaced.'
  );
}

/**
 * The visual vocabulary for one row's `change_type`, with a safe arm for an unknown token.
 *
 * The unrecognised arm prints the RAW TOKEN rather than inventing a label for it, so the
 * reader can see what the backend actually said. It is truncated defensively: a wire field
 * is attacker-adjacent data and a 4KB `change_type` must not become a 4KB row label.
 */
export function changeVisual(raw: unknown): ChangeVisual {
  if (isKnownChangeType(raw)) return CHANGE_VISUALS[raw];
  const token = typeof raw === 'string' && raw.length > 0 ? raw.slice(0, 48) : NOT_RECORDED;
  return {
    type: null,
    label: `Unrecognised: ${token}`,
    icon: 'information-circle',
    decider: 'unknown',
    deciderLabel: 'decider unknown',
    deciderDetail: UNKNOWN_DETAIL,
    rowClass: UNKNOWN_ROW,
    chipClass: UNKNOWN_CHIP,
    meaning: UNKNOWN_DETAIL,
  };
}

// ─────────────────────── The tri-state successor verdict ───────────────────────

export type SuccessorState = 'verified' | 'failed' | 'unverified' | 'none';

export interface SuccessorView {
  state: SuccessorState;
  /** The successor id, or null when none was named. */
  successorId: string | null;
  /** Chip text. Empty string for `none` — the chip is not rendered at all. */
  label: string;
  chipClass: string;
  /** The `title=` that carries the method and, for `failed`, the precedent. */
  detail: string;
  /** True only for `failed`. Drives the banner — a `null` must never raise it. */
  alarming: boolean;
}

const VERIFIED_METHOD =
  'VERIFIED: the named successor was checked and came back ACTIVE in AWS, evaluated, and '
  + 'approved in this account. All three had to hold; any one of them absent is a FAILED '
  + 'verdict, not this one.';

const FAILED_METHOD =
  'FAILED VERIFICATION: the named successor was checked and did NOT satisfy '
  + 'ACTIVE + evaluated + approved. Do not migrate onto it on the strength of this row. '
  + 'This exact defect shipped once: the old surface recommended sonnet-4-5 as the '
  + 'migration target for sonnet-4-0 AFTER AWS had marked sonnet-4-5 LEGACY.';

const UNVERIFIED_METHOD =
  'THE CHECK DID NOT RUN. This is NOT a failure and NOT a pass: the successor may be '
  + 'perfectly sound or may be deprecated, and this row cannot tell you which. '
  + '`successor_verified` is null here, which is a third state — reading it as false '
  + 'would cry wolf, and reading it as true would reprint the sonnet-4-5 defect.';

/**
 * The three legs, verbatim, appended to whichever verdict arm is rendering.
 *
 * THE METHOD TRAVELS WITH THE NUMBER. `successor_verification.evidence` is written by the
 * backend as one line per leg carrying its count AND its denominator, precisely so a reader
 * can tell a measured negative from an unread one without reading code. Paraphrasing it
 * would drop the denominators, which is the failure mode this repo keeps paying for; so it
 * is concatenated, never summarised, and it lands in a `title=` rather than on the page.
 *
 * `verified_at` is included because the verdict is a statement about THAT instant and no
 * other — AWS can move a lifecycle afterwards.
 */
export function successorLegLines(v: SuccessorVerification | null | undefined): string[] {
  if (v === null || v === undefined) return [];
  const lines = [
    `Legs at ${v.verified_at ?? NOT_RECORDED} — ACTIVE: ${v.active}, evaluated: `
    + `${v.evaluated}, approved: ${v.approved}. A leg of "unknown" was not measured and is `
    + 'not a failure.',
  ];
  for (const e of v.evidence) lines.push(e);
  return lines;
}

/**
 * Tri-state, plus the `none` arm for a change that names no successor at all.
 *
 * `=== true` and `=== false` ONLY. The two tempting shorthands are both wrong in opposite
 * directions and rule 3 spells out how.
 *
 * `successor_model_id` is read FIRST, as the backend's own docblock instructs: a null
 * `successor_verified` means "could not decide" and NOT "none named", so the id is the only
 * thing that can tell those apart.
 */
export function successorView(
  row: Pick<ModelChangeRecord, 'successor_model_id' | 'successor_verified'>
    & { successor_verification?: SuccessorVerification | null },
): SuccessorView {
  const successorId =
    typeof row.successor_model_id === 'string' && row.successor_model_id.length > 0
      ? row.successor_model_id
      : null;

  if (successorId === null) {
    return {
      state: 'none',
      successorId: null,
      label: '',
      chipClass: '',
      detail: 'No successor named on this change.',
      alarming: false,
    };
  }

  // The legs travel with every verdict, including the null one — where they are the only
  // thing that says WHICH leg could not be measured.
  const legs = successorLegLines(row.successor_verification);
  const withLegs = (method: string) => [method, ...legs].join(' ');

  if (row.successor_verified === true) {
    return {
      state: 'verified',
      successorId,
      label: SUCCESSOR_VERIFIED,
      chipClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      detail: withLegs(VERIFIED_METHOD),
      alarming: false,
    };
  }

  if (row.successor_verified === false) {
    return {
      state: 'failed',
      successorId,
      label: SUCCESSOR_FAILED,
      chipClass: 'bg-rose-100 text-rose-800 border-rose-300 font-semibold',
      detail: withLegs(FAILED_METHOD),
      alarming: true,
    };
  }

  return {
    state: 'unverified',
    successorId,
    label: SUCCESSOR_UNVERIFIED,
    chipClass: 'bg-slate-50 text-slate-500 border-dashed border-slate-300 italic',
    detail: withLegs(UNVERIFIED_METHOD),
    alarming: false,
  };
}

// ─────────────────────── Measured-empty vs failed read ───────────────────────

export type TimelineKind = 'reading' | 'failed' | 'empty' | 'rows';

export interface TimelineRead {
  kind: TimelineKind;
  /** The headline. `empty` and `failed` NEVER share this string. */
  headline: string;
  /** One line of consequence, for the card body or a tooltip. */
  detail: string;
  /** What a `ProvenanceBadge`/`LiveDataBadge` should claim. */
  live: boolean;
  /** Rows to render. Always `[]` unless `kind === 'rows'`. */
  rows: ModelChangeRecord[];
  /**
   * The store's UNFILTERED count, as the denominator for what is on screen. `null` when
   * the store did not answer — which is not zero.
   */
  storedTotal: number | null;
  /**
   * The bounded Scan hit its page budget, so the rows and every count over them are a
   * FLOOR. Non-null here is a disclosure the surface must render, not a log line.
   */
  floorNote: string | null;
}

export interface TimelineInput {
  loading: boolean;
  /** The classified transport failure, or null. */
  failure: ReadFailure | null;
  /** The `GET /govern/models/changes` payload, or null when none landed. */
  payload: ModelChangeLog | null;
}

/** The floor disclosure, or null when the page was complete. */
function floorNoteOf(payload: ModelChangeLog): string | null {
  if (!payload.scan_truncated) return null;
  return (
    'The store scan hit its page budget, so these rows are a PAGE and every count over '
    + 'them is a FLOOR, not a total. This log grows without bound — one row per event, not '
    + 'one per model — so a truncated read is expected here rather than exceptional. '
    + 'Filter by model to narrow the scan.'
  );
}

/**
 * The four arms, as a discriminated union.
 *
 * ORDER MATTERS AND IS TESTED. `loading` wins over everything (a read in flight has no
 * verdict, and `live` is false before a payload exists — the defect `ProvenanceBadge`
 * exists to prevent). A failure wins over a stale payload.
 *
 * TWO FLAGS HAVE TO HOLD, NOT ONE. `live` is the response-level claim; `changes_measured`
 * is the store-level one, and the backend's own field comment says that when it is false
 * EVERY count on the response is null rather than zero. A payload failing either is a
 * DEGRADE and lands on `failed`, never on `empty`: `records: []` under a store that did not
 * answer would otherwise publish "nothing ever changed" on the strength of a read that told
 * us it could not see. Checking only `live` would have let the second case through.
 */
export function timelineRead(input: TimelineInput): TimelineRead {
  const { loading, failure, payload } = input;
  const base = { storedTotal: null, floorNote: null };

  if (loading) {
    return {
      kind: 'reading',
      headline: 'Reading the change record…',
      detail: 'No verdict yet. Nothing below is a measurement until this read settles.',
      live: false,
      rows: [],
      ...base,
    };
  }

  if (failure !== null) {
    return {
      kind: 'failed',
      headline: READ_FAILED,
      detail: failure.message,
      live: false,
      rows: [],
      ...base,
    };
  }

  if (payload === null) {
    return {
      kind: 'failed',
      headline: READ_FAILED,
      detail: 'The change log read produced no payload at all, so the history is unknown.',
      live: false,
      rows: [],
      ...base,
    };
  }

  if (!payload.live || !payload.changes_measured) {
    return {
      kind: 'failed',
      headline: READ_FAILED,
      detail:
        payload.note
        ?? (payload.changes_measured
          ? 'The change log answered but reported itself not live, so its contents are not '
            + 'a measurement of this account.'
          : 'The change store did not answer, so every count on this surface would be '
            + 'null rather than zero. The history is unknown.'),
      live: false,
      rows: [],
      ...base,
    };
  }

  if (payload.records.length === 0) {
    return {
      kind: 'empty',
      headline: MEASURED_EMPTY,
      detail:
        'MEASURED ZERO: the change log answered and holds no rows. The register is empty, '
        + 'which is a finding about this account — not a read that failed. Changes are '
        + 'written when a model is approved or decommissioned, so an empty register means '
        + 'neither has happened through AVA yet.',
      live: true,
      rows: [],
      storedTotal: payload.stored_total,
      floorNote: floorNoteOf(payload),
    };
  }

  return {
    kind: 'rows',
    headline: `${payload.records.length} model change${payload.records.length === 1 ? '' : 's'} recorded`,
    detail: payload.note ?? 'Every row below was written by the control plane at the moment the change was made.',
    live: true,
    rows: payload.records,
    storedTotal: payload.stored_total,
    floorNote: floorNoteOf(payload),
  };
}

// ─────────────────────────── Ordering and time ───────────────────────────

/**
 * Milliseconds, or null for a timestamp that cannot be parsed.
 *
 * `new Date('garbage').getTime()` is NaN, and NaN in a comparator produces an arbitrary
 * order silently. Null is explicit and sorts last.
 */
export function occurredMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** `YYYY-MM-DD`, or NOT_RECORDED. Never an epoch-zero 1970 date for a missing field. */
export function dayOf(iso: string | null | undefined): string {
  const ms = occurredMs(iso);
  if (ms === null) return NOT_RECORDED;
  return new Date(ms).toISOString().slice(0, 10);
}

/** `HH:MMZ`, or an empty string so the row simply omits it. */
export function timeOf(iso: string | null | undefined): string {
  const ms = occurredMs(iso);
  if (ms === null) return '';
  return `${new Date(ms).toISOString().slice(11, 16)}Z`;
}

/** Newest first. Unparseable timestamps sort LAST rather than to 1970. */
export function sortByOccurredDesc(rows: readonly ModelChangeRecord[]): ModelChangeRecord[] {
  return [...rows].sort((a, b) => {
    const am = occurredMs(a.occurred_at);
    const bm = occurredMs(b.occurred_at);
    if (am === null && bm === null) return 0;
    if (am === null) return 1;
    if (bm === null) return -1;
    return bm - am;
  });
}

// ─────────────────────────── Totals and filters ───────────────────────────

export interface ChangeTotals {
  total: number;
  /** Rule 1's headline pair. */
  forced: number;
  elective: number;
  /** Rule 2. A non-zero here means this UI is older than its backend. */
  unrecognised: number;
  successorVerified: number;
  /** Rule 3's alarm. Drives the banner. */
  successorFailed: number;
  successorUnverified: number;
  withoutSuccessor: number;
}

export function changeTotals(rows: readonly ModelChangeRecord[]): ChangeTotals {
  const t: ChangeTotals = {
    total: rows.length,
    forced: 0,
    elective: 0,
    unrecognised: 0,
    successorVerified: 0,
    successorFailed: 0,
    successorUnverified: 0,
    withoutSuccessor: 0,
  };
  for (const row of rows) {
    const d = decider(row.change_type);
    if (d === 'forced') t.forced += 1;
    else if (d === 'elective') t.elective += 1;
    else t.unrecognised += 1;

    const s = successorView(row).state;
    if (s === 'verified') t.successorVerified += 1;
    else if (s === 'failed') t.successorFailed += 1;
    else if (s === 'unverified') t.successorUnverified += 1;
    else t.withoutSuccessor += 1;
  }
  return t;
}

/** One filter chip's worth of state. `count` is over the UNFILTERED rows. */
export interface ChangeFilterChip {
  filter: ChangeFilter;
  label: string;
  count: number;
  /** `title=` for the chip. */
  detail: string;
}

export type ChangeFilter =
  | { kind: 'all' }
  | { kind: 'decider'; decider: ChangeDecider }
  | { kind: 'type'; type: string }
  | { kind: 'model'; modelId: string };

export const FILTER_ALL: ChangeFilter = { kind: 'all' };

export function sameFilter(a: ChangeFilter, b: ChangeFilter): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'decider' && b.kind === 'decider') return a.decider === b.decider;
  if (a.kind === 'type' && b.kind === 'type') return a.type === b.type;
  if (a.kind === 'model' && b.kind === 'model') return a.modelId === b.modelId;
  return true;
}

export function matchesFilter(row: ModelChangeRecord, filter: ChangeFilter): boolean {
  switch (filter.kind) {
    case 'all':
      return true;
    case 'decider':
      return decider(row.change_type) === filter.decider;
    case 'type':
      return row.change_type === filter.type;
    case 'model':
      return row.model_id === filter.modelId;
  }
}

export function applyFilter(
  rows: readonly ModelChangeRecord[],
  filter: ChangeFilter,
): ModelChangeRecord[] {
  return rows.filter((row) => matchesFilter(row, filter));
}

/**
 * The chips.
 *
 * `all`, then the two decider buckets, then `unrecognised` ONLY when it is non-zero (a
 * zero chip for a condition that cannot currently occur is noise), then one chip per type
 * PRESENT in the data — including unknown tokens, which is how a reader discovers that the
 * backend is emitting something this build does not model.
 *
 * `scopeModelId` adds a "this model" chip, and ONLY when at least one row matches it. The
 * selected model comes from a different population (`MODELS`, the mock registry) than
 * `model_id` on the wire, so a chip that matched nothing would look like a filter that
 * hides everything rather than one that applies to nothing.
 */
export function filterChips(
  rows: readonly ModelChangeRecord[],
  scopeModelId?: string | null,
): ChangeFilterChip[] {
  const totals = changeTotals(rows);
  const chips: ChangeFilterChip[] = [
    {
      filter: FILTER_ALL,
      label: `All (${totals.total})`,
      count: totals.total,
      detail: 'Every recorded change, newest first.',
    },
    {
      filter: { kind: 'decider', decider: 'forced' },
      label: `AWS-forced (${totals.forced})`,
      count: totals.forced,
      detail: FORCED_DETAIL,
    },
    {
      filter: { kind: 'decider', decider: 'elective' },
      label: `Our decisions (${totals.elective})`,
      count: totals.elective,
      detail: ELECTIVE_DETAIL,
    },
  ];

  if (totals.unrecognised > 0) {
    chips.push({
      filter: { kind: 'decider', decider: 'unknown' },
      label: `Unrecognised (${totals.unrecognised})`,
      count: totals.unrecognised,
      detail: UNKNOWN_DETAIL,
    });
  }

  const seen = new Map<string, number>();
  for (const row of rows) {
    const key = typeof row.change_type === 'string' ? row.change_type : '';
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const ordered = [
    ...CHANGE_TYPES.filter((t) => seen.has(t)),
    ...[...seen.keys()].filter((k) => !isKnownChangeType(k)).sort(),
  ];
  for (const key of ordered) {
    const visual = changeVisual(key);
    chips.push({
      filter: { kind: 'type', type: key },
      label: `${visual.label} (${seen.get(key) ?? 0})`,
      count: seen.get(key) ?? 0,
      detail: visual.meaning,
    });
  }

  if (typeof scopeModelId === 'string' && scopeModelId.length > 0) {
    const n = rows.filter((r) => r.model_id === scopeModelId).length;
    if (n > 0) {
      chips.push({
        filter: { kind: 'model', modelId: scopeModelId },
        label: `${scopeModelId} (${n})`,
        count: n,
        detail: `Only changes recorded against ${scopeModelId}, the model selected above.`,
      });
    }
  }

  return chips;
}

/**
 * The cap. There is no "show more" anywhere in Govern and inner scroll is not the fix for
 * a tall panel, so the sanctioned shape is `slice` + `Showing n of m` + the filter chips
 * as the onward path.
 */
export const TIMELINE_CAP = 25;

export interface VisibleRows {
  rows: ModelChangeRecord[];
  shown: number;
  /** Rows matching the filter. The denominator for `Showing n of m`. */
  matched: number;
  /** Rows in the whole register, so a narrowed filter still publishes the whole. */
  total: number;
  hidden: number;
  capped: boolean;
  /** `Showing 25 of 90 changes · 65 hidden by the 25-row cap · narrow with a filter` */
  summary: string;
}

export function visibleRows(
  all: readonly ModelChangeRecord[],
  filter: ChangeFilter,
  cap: number = TIMELINE_CAP,
  /**
   * The STORE's unfiltered count, when it answered.
   *
   * Printed whenever it exceeds the rows in hand, because `all` is a page and not the log:
   * the backend bounds its scan and says so on `scan_truncated`, and its own field comment
   * warns that a filtered count with no unfiltered count beside it is how "we have 1 model
   * change" gets read off a log holding 40. `null` prints nothing — an unanswered store
   * has no denominator to offer and inventing one would be the same error in reverse.
   */
  storedTotal: number | null = null,
): VisibleRows {
  const matchedRows = sortByOccurredDesc(applyFilter(all, filter));
  const rows = matchedRows.slice(0, cap);
  const hidden = matchedRows.length - rows.length;
  const filtered = filter.kind !== 'all';
  const summary =
    `Showing ${rows.length} of ${matchedRows.length}`
    + (filtered ? ` matching · ${all.length} recorded in total` : ' changes')
    + (hidden > 0 ? ` · ${hidden} beyond the ${cap}-row cap, narrow with a filter` : '')
    + (storedTotal !== null && storedTotal > all.length
      ? ` · ${storedTotal} in the store, this read returned ${all.length}`
      : '');
  return {
    rows,
    shown: rows.length,
    matched: matchedRows.length,
    total: all.length,
    hidden,
    capped: hidden > 0,
    summary,
  };
}

// ─────────────────────────── before / after snapshots ───────────────────────────

export interface DiffField {
  field: string;
  before: string;
  after: string;
  changed: boolean;
}

export interface StateDiff {
  /**
   * `absent`      neither snapshot was recorded. NOT "nothing changed".
   * `before-only` only the pre-state was recorded.
   * `after-only`  only the post-state was recorded.
   * `identical`   both recorded and every field matches — itself a finding.
   * `changed`     both recorded and at least one field moved.
   */
  kind: 'absent' | 'before-only' | 'after-only' | 'identical' | 'changed';
  fields: DiffField[];
  /** One line naming what the snapshots do and do not prove. */
  note: string;
}

function renderValue(v: unknown): string {
  if (v === null || v === undefined) return NOT_RECORDED;
  if (typeof v === 'string') return v.length === 0 ? '""' : v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v) ?? NOT_RECORDED;
  } catch {
    return NOT_RECORDED;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

/**
 * The field-level diff, with `absent` kept separate from `identical`.
 *
 * A change row whose snapshots were never captured proves nothing about what moved; a row
 * whose snapshots match proves that what WAS captured did not move. Rendering both as an
 * empty table says the second thing about the first, which is a fabricated reassurance.
 */
export function stateDiff(before: unknown, after: unknown): StateDiff {
  const b = asRecord(before);
  const a = asRecord(after);

  if (b === null && a === null) {
    return {
      kind: 'absent',
      fields: [],
      note:
        'No before/after snapshot was recorded for this change, so what moved is UNKNOWN. '
        + 'That is not the same as nothing having moved.',
    };
  }

  const keys = [...new Set([...Object.keys(b ?? {}), ...Object.keys(a ?? {})])].sort();
  const fields: DiffField[] = keys.map((field) => {
    const bv = b === null ? undefined : b[field];
    const av = a === null ? undefined : a[field];
    return {
      field,
      before: renderValue(bv),
      after: renderValue(av),
      changed: renderValue(bv) !== renderValue(av),
    };
  });

  if (b === null) {
    return {
      kind: 'after-only',
      fields,
      note: 'Only the resulting state was recorded. What it replaced is unknown.',
    };
  }
  if (a === null) {
    return {
      kind: 'before-only',
      fields,
      note: 'Only the prior state was recorded. What it became is unknown.',
    };
  }
  if (!fields.some((f) => f.changed)) {
    return {
      kind: 'identical',
      fields,
      note:
        'Both snapshots were recorded and every captured field matches, so nothing the '
        + 'snapshot covers moved. Fields outside the snapshot may still have.',
    };
  }
  return {
    kind: 'changed',
    fields,
    note: `${fields.filter((f) => f.changed).length} of ${fields.length} captured fields moved.`,
  };
}

// ─────────────────────────── Linkage ───────────────────────────

export interface LinkChip {
  label: string;
  value: string;
  present: boolean;
  detail: string;
}

/**
 * The four cross-references, each with a `present: false` arm.
 *
 * An absent link is rendered rather than dropped: "this change cites no approval decision"
 * is a governance finding, and a row that silently omits the field looks identical to one
 * whose link is there. `justified_by_job` is the sharpest of the four — an approval
 * with no evaluation job behind it is an approval nobody measured.
 */
export function linkChips(row: ModelChangeRecord): LinkChip[] {
  const one = (label: string, raw: string | null | undefined, detail: string): LinkChip => ({
    label,
    value: typeof raw === 'string' && raw.length > 0 ? raw : NOT_RECORDED,
    present: typeof raw === 'string' && raw.length > 0,
    detail,
  });
  return [
    one('eval job', row.justified_by_job,
      'The evaluation job that justified this change. Absent means the change cites no '
      + 'measurement — for an approval, that is an approval nobody measured.'),
    one('approval', row.approval_decision_id,
      'The approval decision this change was recorded under, in the decision store.'),
    one('audit event', row.audit_event_id,
      'The audit-trail event written alongside this change. Absent means the change is not '
      + 'cross-referenced in the audit record.'),
    one('rollback to', row.rollback_to,
      'The state this change can be reverted to. Absent means no rollback target was '
      + 'recorded — which does not mean the change is irreversible, only that the '
      + 'record does not say how.'),
  ];
}

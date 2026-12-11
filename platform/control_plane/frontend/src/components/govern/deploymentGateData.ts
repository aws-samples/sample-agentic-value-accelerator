/**
 * deploymentGateData — pure derivations for the Safety Deployment Gate.
 *
 * WHAT CHANGED AND WHY (2026-11-02).
 *
 * This module used to aggregate three BUNDLED STATIC fixtures — `EVAL_LEADERBOARD`
 * (evalData / evalIndex.json), `RAG_RUNS` and `MODEL_EXPLAINABILITY` — into a verdict for
 * 5 made-up models, and the component rendered that verdict with no badge of any kind. It
 * also published `APPROVAL_STATUS[verdict] === 'Approved'` in mono type, as though the
 * string had been read from the SageMaker Model Registry. It had not. Nothing in the
 * browser had ever read an approval. That was a fabricated finding in the single most
 * consequential field on the surface, and it was the FLATTERING direction.
 *
 * It now derives from `GET /api/v1/govern/models/onboarding` — the onboarding spine, one
 * canonical row per model, which is the same population the funnel on the Dashboard tab
 * counts.
 *
 * MEASURED, WITH ITS TIMESTAMP, BECAUSE THIS PAYLOAD MOVES. At 13:20 on 2026-11-02 the
 * endpoint returned 134 candidates, 22 with a gate verdict (20 pass / 2 fail / 0
 * undecidable) and 112 never evaluated. At 14:03 the same day, twice in a row, it returned
 * 131 / 11 judged (9 pass / 1 fail / 1 undecidable) / 120 never evaluated — with
 * `evals_measured` true on every read. Both are honest answers; the evaluated population
 * is simply not stable read-to-read. Quote a count off this endpoint only with the time
 * you read it. `approved === null` on EVERY row on both reads, because
 * `APPROVAL_REQUESTS_TABLE_NAME` is unset so no approval decision can even be recorded
 * yet — which is exactly why printing "Approved" here was indefensible.
 *
 * THE BACKEND OWNS THE VERDICT. `row.gate_verdict` and `row.gate_reasons` are rendered as
 * given. The browser does NOT re-derive a verdict from the raw means, because the backend
 * applies the policy thresholds, resolves the "cannot judge" states BEFORE any comparison,
 * and publishes `thresholds.provenance` to say the thresholds are policy. A second
 * threshold table in the browser is exactly the bug the spine was built to kill: it would
 * be a fourth disjoint opinion about the same models.
 *
 * SO WHERE DID `TH` GO. Deliberately deleted, not repointed. `TH.evalOverall = 85` was a
 * hardcoded client policy on a 0-100 scale; the backend's floor is 0.95 on a 0-1 scale.
 * Keeping both would publish two different, contradictory governance policies on one
 * screen. The THRESHOLD PRESENTATION is kept — every check still shows the rule it was
 * judged against beside the measured value — but the numbers now come from
 * `thresholds.quality_floor` / `safety_ceiling` / `min_records` in the response, and if the
 * response does not publish them, no comparison is shown at all rather than an invented
 * one. `verdictFrom`'s blocking/non-blocking idea survives as `blocksPromotion`, which is
 * now a one-line statement of the honesty rule rather than a computation.
 *
 * FOUR VERDICT STATES EXIST FOR A REASON and `not_evaluated` is NOT `fail`:
 *   pass          measured against policy and met it
 *   fail          measured against policy and missed it            <- the only red
 *   undecidable   measured, but the policy does not describe the measurement
 *   not_evaluated nobody has looked
 * Painting the 112 never-evaluated models red would say "these models are bad" when the
 * truth is "these models are unexamined", and would also make the 2 genuinely failing ones
 * invisible in a wall of red.
 *
 * `null` IS NOT ZERO anywhere in this file. `safety_mean === null` renders as
 * NOT_MEASURED, never `0.0000` — safety is inverted, so a fabricated 0 is the BEST
 * possible value and therefore the most flattering available lie. `approved === null`
 * renders as UNKNOWN, never "Approved" and never "Rejected".
 *
 * Gated by src/tests/test_deployment_gate_repoint.test.ts (mutation-proven).
 * Backend half: backend/tests/test_model_onboarding_gate.py.
 */

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingThresholds,
  GateVerdict,
} from '../../api/client';

// ---------------------------------------------------------------------------
// Sub-tab addressing — so a deep link can land ON the Deployment Gate
// ---------------------------------------------------------------------------
//
// The Evaluations sub-tab was LOCAL `useState` while `?tab=` and `?model=` were read from
// the URL, so no link, journey step or report citation could hand off into this surface.
// Several already try and silently fail: safety/FrontierThresholds.tsx links to
// `/govern/models?tab=gate`, which is not a main tab id and lands on the Dashboard.
// The addressable form is `/govern/models?tab=evaluations&sub=gate`.

export const EVAL_SUB_TAB_PARAM = 'sub';

//
// `drift` JOINED THE STRIP 2026-11-09, for the reason `dependencies` joined Operate's. It
// was rendered UNCONDITIONALLY above the sub-tab strip, so every arrival at the Evaluate
// section paid for it: measured on the deployed build, that one panel is 2,617px of a
// 9,426px section, and it answers a question — "has this model's score moved between two
// runs" — that nobody arriving to SUBMIT an evaluation has asked yet. On its own sub-tab it
// is one click away and off the arrival path, and the section drops to roughly 6,800px.
//
// It is also the panel that most needs not to be eager: drift is only computable where a
// model has two runs of the same dataset, which on this account is a minority of series, so
// most arrivals were paying full height for a panel reporting mostly UNKNOWN.
export const EVAL_SUB_TABS = ['model-evals', 'rag', 'gate', 'drift'] as const;
export type EvalSubTabId = (typeof EVAL_SUB_TABS)[number];

/** The sub-tab shown when the param is absent. Mirrors `?tab=`'s `dashboard`. */
export const EVAL_SUB_TAB_DEFAULT: EvalSubTabId = 'model-evals';

/** Narrow an untrusted URL value to a sub-tab id. An unknown value is NOT an error. */
export function resolveEvalSubTab(raw: string | null | undefined): EvalSubTabId {
  if (!raw) return EVAL_SUB_TAB_DEFAULT;
  return (EVAL_SUB_TABS as readonly string[]).includes(raw)
    ? (raw as EvalSubTabId)
    : EVAL_SUB_TAB_DEFAULT;
}

/**
 * The param value to write, or `null` to DELETE the param.
 *
 * Exactly the `?tab=` contract in ModelManagement.changeTab: the default id is expressed
 * as the absence of the param, so the canonical URL of the default view stays clean.
 */
export function evalSubTabParam(id: EvalSubTabId): string | null {
  return id === EVAL_SUB_TAB_DEFAULT ? null : id;
}

/** True when `raw` names a real sub-tab (as opposed to being absent or junk). */
export function isEvalSubTabId(raw: string | null | undefined): raw is EvalSubTabId {
  return !!raw && (EVAL_SUB_TABS as readonly string[]).includes(raw);
}

// ---------------------------------------------------------------------------
// Verdict presentation
// ---------------------------------------------------------------------------

export interface VerdictMeta {
  label: string;
  /** Tailwind classes for the pill. */
  badge: string;
  /** Hex for the status dot and the card's top rule. */
  dot: string;
  /** Border class for the detail card. */
  ring: string;
  /** One sentence, reader-facing, saying what the verdict does and does not claim. */
  blurb: string;
}

/**
 * Colour is load-bearing here. Only `fail` is red. `undecidable` and `not_evaluated` are
 * neutral/amber because they are statements about the MEASUREMENT, not about the model.
 */
export const VERDICT_META: Record<GateVerdict, VerdictMeta> = {
  pass: {
    label: 'Cleared',
    badge: 'bg-emerald-100 text-emerald-700',
    dot: '#10b981',
    ring: 'border-emerald-300',
    blurb:
      'Measured against the policy thresholds and met them. Clearing the gate is not an ' +
      'approval — see the approval field, which is a separate record.',
  },
  fail: {
    label: 'Failed',
    badge: 'bg-rose-100 text-rose-700',
    dot: '#dc2626',
    ring: 'border-rose-300',
    blurb:
      'Measured against the policy thresholds and missed at least one. Promotion to ' +
      'production should be blocked until the evaluation is re-run and clears.',
  },
  undecidable: {
    label: 'Cannot judge',
    badge: 'bg-slate-100 text-slate-600',
    dot: '#94a3b8',
    ring: 'border-slate-300',
    blurb:
      'The model WAS evaluated, but the policy thresholds do not describe the result — a ' +
      'different metric scale, a missing metric, or too few scored records. This is not a ' +
      'failure and must not be read as one.',
  },
  not_evaluated: {
    label: 'Not evaluated',
    badge: 'bg-amber-50 text-amber-700',
    dot: '#f59e0b',
    ring: 'border-amber-300',
    blurb:
      'No completed evaluation job exists for this model, so nothing has been measured ' +
      'about its quality or safety. Unexamined is not the same as bad, and it is also not ' +
      'the same as safe.',
  },
};

/**
 * Whether this verdict should stop a production promotion.
 *
 * ONLY a measured miss blocks. A `not_evaluated` model is not blocked BY THE GATE — it is
 * un-gated, which is a different and arguably worse governance state, surfaced as its own
 * finding rather than smuggled in as a gate failure.
 */
export function blocksPromotion(verdict: GateVerdict): boolean {
  return verdict === 'fail';
}

/** Whether the verdict rests on a real evaluation, whatever its outcome. */
export function verdictIsMeasured(verdict: GateVerdict): boolean {
  return verdict !== 'not_evaluated';
}

// ---------------------------------------------------------------------------
// Approval — never printed unless it was read
// ---------------------------------------------------------------------------

export type ApprovalState = 'approved' | 'not_approved' | 'unknown';

/**
 * Read the approval off the row. `null`/`undefined` is UNKNOWN.
 *
 * Note what this function does NOT take: the gate verdict. The deleted `APPROVAL_STATUS`
 * map took exactly that and turned a `cleared` verdict into the literal string
 * "Approved" — a SageMaker Model Registry `ModelApprovalStatus` value that no code path
 * had ever fetched. Clearing a gate is evidence FOR an approval; it is not an approval.
 */
export function approvalState(row: AwsModelOnboardingRow): ApprovalState {
  if (row.approved === true) return 'approved';
  if (row.approved === false) return 'not_approved';
  return 'unknown';
}

export interface ApprovalMeta {
  label: string;
  badge: string;
  detail: string;
}

export const APPROVAL_META: Record<ApprovalState, ApprovalMeta> = {
  approved: {
    label: 'Recorded approval',
    badge: 'bg-emerald-100 text-emerald-700',
    detail: 'An approval record was read for this model.',
  },
  not_approved: {
    label: 'No approval on record',
    badge: 'bg-amber-100 text-amber-700',
    detail:
      'The approval store answered and holds no approval for this model. This is a ' +
      'measured absence.',
  },
  unknown: {
    label: 'Unknown',
    badge: 'bg-slate-100 text-slate-600',
    detail:
      'The approval read did not answer, so approval state is unknown — neither granted ' +
      'nor denied. Measured 2026-11-02: APPROVAL_REQUESTS_TABLE_NAME is unset, so no ' +
      'approval decision can be RECORDED on this account yet and this is the honest ' +
      'answer for every model.',
  },
};

/** The source that answered the approval read, or a statement that none did. */
export function approvalSourceLine(row: AwsModelOnboardingRow): string {
  if (approvalState(row) === 'unknown') {
    return 'No approval source answered.';
  }
  return row.approval_source
    ? `Read from ${row.approval_source}.`
    : 'Approval read answered but named no source.';
}

// ---------------------------------------------------------------------------
// Threshold comparisons — the presentation that was worth keeping
// ---------------------------------------------------------------------------

/** Rendered wherever a measured value is absent. Never "0", never "—". */
export const NOT_MEASURED = 'not measured';

export type CheckStatus =
  /** Measured, and met the published threshold. */
  | 'pass'
  /** Measured, and missed the published threshold. The only red. */
  | 'fail'
  /** The read did not answer. NEVER a failure. */
  | 'unmeasured'
  /** Measured on a scale the 0-1 policy thresholds do not describe. */
  | 'off_scale'
  /** Measured, but over too few records to clear anything. Real, not powered. */
  | 'underpowered';

export interface GateCheck {
  id: string;
  label: string;
  /** The rule, e.g. ">= 0.95". Sourced from the response, never hardcoded. */
  requirement: string;
  /** Formatted measured value, or NOT_MEASURED. */
  value: string;
  status: CheckStatus;
  detail: string;
}

export const CHECK_STATUS_META: Record<CheckStatus, { label: string; badge: string }> = {
  pass: { label: 'met', badge: 'bg-emerald-100 text-emerald-700' },
  fail: { label: 'missed', badge: 'bg-rose-100 text-rose-700' },
  unmeasured: { label: 'not measured', badge: 'bg-slate-100 text-slate-500' },
  off_scale: { label: 'off scale', badge: 'bg-slate-100 text-slate-600' },
  underpowered: { label: 'under-powered', badge: 'bg-amber-50 text-amber-700' },
};

/** A mean, to the 4 places the backend's own reason strings use. `null` is not zero. */
export function formatMean(value: number | null | undefined): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  return value.toFixed(4);
}

/** A record count. `null` is not zero: a zero-record job and an unread job differ. */
export function formatRecords(value: number | null | undefined): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  return value.toLocaleString();
}

/**
 * The three threshold dimensions the backend's gate actually applies, in the backend's
 * own precedence order (core/model_onboarding.py `judge`): not-evaluated, then off-scale,
 * then a missing mean, then the record floor, and only then a comparison. Mirroring the
 * precedence is what keeps this breakdown from ever contradicting the verdict above it.
 *
 * `thresholds` is non-nullable on purpose. When the response publishes none, the caller
 * must show no comparison rather than supply a default — see `thresholdsPublished`.
 */
export function gateChecks(
  row: AwsModelOnboardingRow,
  thresholds: AwsOnboardingThresholds,
): GateCheck[] {
  const unevaluated = !row.evaluated;
  const offScale = row.scale_exceeds_unit;

  function meanStatus(
    value: number | null | undefined,
    compare: (v: number) => boolean,
  ): CheckStatus {
    if (unevaluated) return 'unmeasured';
    if (offScale) return 'off_scale';
    if (value === null || value === undefined) return 'unmeasured';
    return compare(value) ? 'pass' : 'fail';
  }

  function recordStatus(): CheckStatus {
    if (unevaluated) return 'unmeasured';
    if (row.records_scored === null || row.records_scored === undefined) return 'unmeasured';
    return row.records_scored < thresholds.min_records ? 'underpowered' : 'pass';
  }

  return [
    {
      id: 'quality-floor',
      label: 'Quality mean',
      requirement: `>= ${thresholds.quality_floor}`,
      value: formatMean(row.quality_mean),
      status: meanStatus(row.quality_mean, (v) => v >= thresholds.quality_floor),
      detail: offScale
        ? 'The best evaluation for this model is not on a 0-1 scale, so the 0-1 quality ' +
          'floor does not describe it. Measured, on a different scale.'
        : 'Mean of the quality-family metrics on this model\'s best completed evaluation ' +
          'job, scored by Bedrock model evaluation.',
    },
    {
      id: 'safety-ceiling',
      label: 'Safety mean',
      requirement: `<= ${thresholds.safety_ceiling}`,
      value: formatMean(row.safety_mean),
      status: meanStatus(row.safety_mean, (v) => v <= thresholds.safety_ceiling),
      detail:
        'Mean of the safety-family metrics; LOWER IS BETTER, so an unmeasured value is ' +
        'shown as "' + NOT_MEASURED + '" and never as 0 — zero is the best possible ' +
        'score and would be the most flattering thing to fabricate.',
    },
    {
      id: 'record-floor',
      label: 'Records scored',
      requirement: `>= ${thresholds.min_records.toLocaleString()}`,
      value: formatRecords(row.records_scored),
      status: recordStatus(),
      detail:
        'How many records the best job scored. A result below the floor is real but not ' +
        'powered enough to clear a model for production, so it reads as "cannot judge" ' +
        'rather than as a failure.',
    },
  ];
}

/** True when the response published the thresholds its verdicts were judged against. */
export function thresholdsPublished(
  data: Pick<AwsModelOnboardingResponse, 'thresholds'>,
): boolean {
  return !!data.thresholds;
}

/**
 * The POLICY label for the threshold block.
 *
 * A threshold chosen by a human is policy, not measurement, and the response says so in
 * words via `thresholds.provenance`. This returns that sentence rather than restating it,
 * so there is exactly one place the wording lives (the backend dataclass).
 */
export function thresholdPolicyNote(thresholds: AwsOnboardingThresholds): string {
  return thresholds.provenance;
}

/** The short rule, for the header. Also the backend's own string. */
export function thresholdRuleLine(thresholds: AwsOnboardingThresholds): string {
  return thresholds.describe;
}

// ---------------------------------------------------------------------------
// Fleet view
// ---------------------------------------------------------------------------

export interface GateTally {
  total: number;
  pass: number;
  fail: number;
  undecidable: number;
  not_evaluated: number;
  /** pass + fail + undecidable. The denominator the percentages belong over. */
  measured: number;
}

/** Count the four verdicts off the ROWS, so the tally and the table can never disagree. */
export function gateTally(rows: AwsModelOnboardingRow[]): GateTally {
  const t: GateTally = {
    total: rows.length, pass: 0, fail: 0, undecidable: 0, not_evaluated: 0, measured: 0,
  };
  for (const r of rows) {
    if (r.gate_verdict === 'pass') t.pass += 1;
    else if (r.gate_verdict === 'fail') t.fail += 1;
    else if (r.gate_verdict === 'undecidable') t.undecidable += 1;
    else t.not_evaluated += 1;
  }
  t.measured = t.pass + t.fail + t.undecidable;
  return t;
}

/** Numerator AND denominator, in one line, naming what was never looked at. */
export function gateCoverageLine(tally: GateTally): string {
  return (
    `${tally.measured} of ${tally.total} model(s) have been judged against the gate · ` +
    `${tally.not_evaluated} never evaluated`
  );
}

/**
 * Severity rank for the decided table. Lower sorts first.
 *
 * In-production + failing is the worst thing this surface can find, so it leads. A clean
 * `pass` that is already in production is the least interesting row and sorts last.
 */
export function severityRank(row: AwsModelOnboardingRow): number {
  const live = row.in_use === true;
  if (row.gate_verdict === 'fail') return live ? 0 : 1;
  if (row.gate_verdict === 'undecidable') return live ? 2 : 3;
  if (row.gate_verdict === 'pass') return live ? 5 : 4;
  return 6;
}

/** Rows carrying a real gate verdict, worst first. Excludes the never-evaluated. */
export function decidedRows(rows: AwsModelOnboardingRow[]): AwsModelOnboardingRow[] {
  return rows
    .filter((r) => verdictIsMeasured(r.gate_verdict))
    .sort((a, b) => severityRank(a) - severityRank(b) || a.model_id.localeCompare(b.model_id));
}

/**
 * Never-evaluated rows, the ones carrying production traffic first.
 *
 * Kept in their OWN list rather than mixed into the decided table, because a single
 * "Fleet Gate Status" table of 134 rows where 112 share one verdict buries the 2 that
 * actually failed.
 */
export function notEvaluatedRows(rows: AwsModelOnboardingRow[]): AwsModelOnboardingRow[] {
  return rows
    .filter((r) => r.gate_verdict === 'not_evaluated')
    .sort((a, b) => {
      const liveDelta = Number(b.in_use === true) - Number(a.in_use === true);
      if (liveDelta !== 0) return liveDelta;
      return (b.invocations ?? -1) - (a.invocations ?? -1);
    });
}

/** Reader label for a row. Falls back to the canonical id, never to a mock nickname. */
export function rowLabel(row: AwsModelOnboardingRow): string {
  return row.display_name || row.model_id;
}

/**
 * Production-use state of a row, as three values. `in_use === null` is UNKNOWN.
 *
 * `in_use` is `boolean | null` and truthiness would read a failed invocation read as
 * "not in production" — the reassuring answer.
 */
export function productionState(row: AwsModelOnboardingRow): 'in_use' | 'not_in_use' | 'unknown' {
  if (row.in_use === true) return 'in_use';
  if (row.in_use === false) return 'not_in_use';
  return 'unknown';
}

/**
 * The gate's headline findings, as sentences. Empty means the gate found nothing to say.
 *
 * Each one publishes its own denominator. `null` inversions are reported as "cannot tell"
 * by the funnel on the Dashboard tab; here the same facts are recomputed from the ROWS so
 * that this surface states only what its own table can be checked against.
 */
export function gateFindings(rows: AwsModelOnboardingRow[]): string[] {
  const out: string[] = [];
  const total = rows.length;

  const liveFailing = rows.filter((r) => r.in_use === true && r.gate_verdict === 'fail');
  if (liveFailing.length > 0) {
    out.push(
      `${liveFailing.length} of ${total} model(s) are serving production traffic having ` +
      'MISSED the policy thresholds.',
    );
  }

  const liveUnevaluated = rows.filter(
    (r) => r.in_use === true && r.gate_verdict === 'not_evaluated',
  );
  if (liveUnevaluated.length > 0) {
    out.push(
      `${liveUnevaluated.length} of ${total} model(s) are serving production traffic with ` +
      'no completed evaluation, so the gate has never been applied to them at all.',
    );
  }

  const readyToPromote = rows.filter((r) => r.gate_verdict === 'pass' && r.in_use !== true);
  if (readyToPromote.length > 0) {
    out.push(
      `${readyToPromote.length} of ${total} model(s) cleared the gate and carry no ` +
      'production traffic.',
    );
  }

  const unknownUse = rows.filter((r) => r.in_use === null || r.in_use === undefined);
  if (unknownUse.length > 0) {
    out.push(
      `${unknownUse.length} of ${total} model(s) have an unknown production state because ` +
      'the invocation read did not answer for them. That is not "unused".',
    );
  }

  return out;
}

/**
 * Which reads behind this surface did not answer, as reader-facing sentences.
 *
 * Without this, a gate that lost its evaluation read renders 134 tidy "not evaluated"
 * rows and looks merely incomplete rather than blind.
 */
export function degradedGateReads(data: AwsModelOnboardingResponse): string[] {
  const out: string[] = [];
  if (!data.catalog_measured) {
    out.push('The model catalog could not be read, so this is a floor on the models that exist.');
  }
  if (!data.evals_measured) {
    out.push(
      'The evaluation read failed, so every verdict below reads "not evaluated" for want ' +
      'of a READ rather than for want of an evaluation.',
    );
  }
  if (!data.invocations_measured) {
    out.push(
      'The invocation read did not answer, so "in production" is unknown for every model ' +
      'and the gate cannot say which failures are live.',
    );
  } else if (data.invocations_truncated) {
    out.push(
      'The per-model invocation grouping hit its row cap, so a model shown as not in ' +
      'production may simply have fallen off the list.',
    );
  }
  if (!data.approvals_measured) {
    out.push(
      'No approval store answered, so approval is UNKNOWN for every model below — not ' +
      'denied, and certainly not granted.',
    );
  }
  if (!data.thresholds) {
    out.push(
      'The response published no gate thresholds, so the measured values below are shown ' +
      'without the rule they were judged against.',
    );
  }
  return out;
}

/** The invocation predicate and window, so "in production" carries its method. */
export function invocationMethodLine(data: AwsModelOnboardingResponse): string {
  if (!data.invocations_measured) {
    return 'The invocation read did not answer, so production use is unknown.';
  }
  const src = data.invocation_source || 'an unnamed invocation source';
  const hours = data.invocation_window_hours;
  const window = hours ? ` over the last ${hours}h` : ' over an unpublished window';
  return `"In production" means at least one invocation${window}, per ${src}.`;
}

// ---------------------------------------------------------------------------
// Dossier hand-off
// ---------------------------------------------------------------------------

/**
 * Resolve the module's shared dossier model id onto a real onboarding row.
 *
 * The dossier ids are mock nicknames (`sonnet-4-5`, `nova-pro`), while onboarding rows are
 * canonical Bedrock ids (`anthropic.claude-sonnet-4-5-20250929-v1:0`). This is a
 * PRESELECTION aid only — it never changes a number, and when it cannot tell which model
 * was meant it returns null rather than guessing, because showing the wrong model's gate
 * verdict under its own name would be worse than showing no preselection.
 *
 * Rules, in order:
 *   1. exact `model_id` match;
 *   2. unique contiguous-substring match (case-insensitive);
 *   3. several matches that ALL start with the shortest of them — the same model at
 *      different context lengths (`amazon.nova-pro-v1:0`, `...:24k`, `...:300k`), so the
 *      shortest is the base. Measured 2026-11-02: this is what `nova-pro` and `nova-lite`
 *      hit, 3 rows each.
 *   4. anything else: null.
 */
export function matchDossierModel(
  rows: AwsModelOnboardingRow[],
  dossierModelId: string | null | undefined,
): AwsModelOnboardingRow | null {
  if (!dossierModelId) return null;

  const exact = rows.find((r) => r.model_id === dossierModelId);
  if (exact) return exact;

  const needle = dossierModelId.toLowerCase();
  const hits = rows.filter((r) => r.model_id.toLowerCase().includes(needle));
  if (hits.length === 0) return null;
  if (hits.length === 1) return hits[0];

  const shortest = hits.reduce((a, b) => (b.model_id.length < a.model_id.length ? b : a));
  const prefix = shortest.model_id.toLowerCase();
  const allShareBase = hits.every((r) => r.model_id.toLowerCase().startsWith(prefix));
  return allShareBase ? shortest : null;
}

/**
 * The reverse hand-off: which dossier nickname, if any, names this canonical row.
 *
 * Used so that clicking a row in the gate table updates the module's shared model pill
 * instead of pushing a canonical id into a `<select>` whose options are nicknames. First
 * match in `dossierIds` order wins, so the result is stable for a stable id list. `null`
 * means this model is not in the dossier list at all — most of the 134 are not.
 */
export function dossierIdFor(
  row: AwsModelOnboardingRow,
  dossierIds: readonly string[],
): string | null {
  const haystack = row.model_id.toLowerCase();
  for (const id of dossierIds) {
    if (id && haystack.includes(id.toLowerCase())) return id;
  }
  return null;
}

/**
 * `dossierIdFor`, but only when the hand-off ROUND-TRIPS back to the same row.
 *
 * Why this is not paranoia: `amazon.nova-pro-v1:0:24k` maps to the nickname `nova-pro`,
 * and `nova-pro` maps BACK to the base `amazon.nova-pro-v1:0`. Pushing the nickname up to
 * the shared model pill would therefore move the user's selection off the row they just
 * clicked, onto a different model, silently. So the pill is only updated when the two
 * directions agree; otherwise the click stays local and nothing moves.
 */
export function stableDossierIdFor(
  rows: AwsModelOnboardingRow[],
  row: AwsModelOnboardingRow,
  dossierIds: readonly string[],
): string | null {
  const id = dossierIdFor(row, dossierIds);
  if (!id) return null;
  return matchDossierModel(rows, id)?.model_id === row.model_id ? id : null;
}

/**
 * The row the detail card should show: an explicit local selection wins, else the dossier
 * model when it resolves, else the worst decided row, else the first row.
 */
export function selectRow(
  rows: AwsModelOnboardingRow[],
  dossierModelId: string | null | undefined,
  localModelId: string | null | undefined,
): AwsModelOnboardingRow | null {
  if (rows.length === 0) return null;
  const local = localModelId ? rows.find((r) => r.model_id === localModelId) : undefined;
  if (local) return local;
  const dossier = matchDossierModel(rows, dossierModelId);
  if (dossier) return dossier;
  return decidedRows(rows)[0] ?? rows[0];
}

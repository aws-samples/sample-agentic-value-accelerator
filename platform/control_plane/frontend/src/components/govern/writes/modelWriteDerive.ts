/**
 * modelWriteDerive — the rules that stand between an operator and a row in a live
 * DynamoDB table.
 *
 * `POST /govern/models/decommission` and `POST /govern/models/change` are the first two
 * calls in the model module that WRITE. They are not billable and they do not stop
 * traffic, so the risk is a different one: each records a DECISION, the store is
 * append-only, and there is no supersede or reinstate path in v1. A retirement recorded
 * against the wrong model, or for the wrong reason, stands as recorded.
 *
 * ══════════════════ THE SIX CLAIMS THIS MODULE REFUSES TO LET THE UI MAKE ══════════════
 *
 *  1. "Applied." — on a 200 that wrote nothing. Both endpoints answer HTTP 200 with
 *     `applied: false` when the plan has a blocking condition, when the row was already
 *     there, and when a concurrent apply won the conditional put (measured by reading
 *     `govern_model_decommission_service.apply`, four such return arms). A surface that
 *     reads the status code reports every one of those as success. `writeStage` therefore
 *     branches on `applied` AND `dry_run`, never on the absence of an exception, and
 *     `'apply-no-op'` is its own stage with its own colour.
 *
 *  2. "Failed." — for a plan that failed and an apply that failed. Those are different
 *     events with different consequences: a failed PLAN wrote nothing and never could
 *     have, a failed APPLY may have left the operator unsure whether the row landed.
 *     THREE stages, three sentences, and `applyFailureAdvice` names the deterministic key
 *     so the operator knows a retry is safe rather than guessing.
 *
 *  3. "Audit event recorded." — on `audit_durable: false`. That is the IN-MEMORY BUFFER,
 *     and the row dies at the next backend restart while the decision itself persists.
 *     A 201 is not a durability claim. `appliedFacts` gives it its own fact with its own
 *     word ("buffered only") and the `defect` tone, never a tick.
 *
 *  4. "Written to DynamoDB." — with no table and no region on screen. This repo has a
 *     documented near-miss: the host exports `AWS_REGION=us-west-2`, which is none of the
 *     three configured tiers, and a wrong-region read there returns a plausible,
 *     self-consistent, completely wrong number. `destination` refuses to produce a
 *     half-address — either both the table and the region are known, or `configured` is
 *     false and nothing can be written at all.
 *
 *  5. "us-east-2." — as if one region were the whole story. The real plan carries TWO:
 *     `table_region` is where the ROW lands (us-east-2) and `item.decided_in_region` is
 *     the region the model estate was READ in (us-east-1). They differ on this host.
 *     `regionSplit` renders both and says which is which.
 *
 *  6. "decided_by: <resolved at apply time>" — as a value. Six fields of the real item are
 *     placeholders the server fills on the write. Printing them verbatim makes the item
 *     look corrupt; dropping them makes the item shown smaller than the item written.
 *     `itemRows` keeps every field and flags the deferred ones.
 *
 * ══════════════════════════════ WHY A DERIVE AND NOT JSX ═══════════════════════════════
 *
 * vitest here has no jsdom, so a component body cannot be rendered and any logic left in
 * markup is untestable. `tsc` cannot tell a null from a false, which is the entire
 * distinction this file exists to hold. Same reason and same shape as
 * `evals/runProbeDerive.ts`, which guards the one billable button in this module.
 *
 * Gated by src/tests/test_model_write_derive.test.ts.
 */

import type {
  ModelChangeRequestBody,
  ModelChangeResult,
  ModelDecommissionPlan,
  ModelDecommissionRequestBody,
  ModelDecommissionResult,
  ModelStateSnapshot,
  SuccessorVerification,
  SuccessorVerdict,
} from '../../../api/client';
import { CHANGE_TYPES, type ModelChangeType } from '../changes/modelChangeDerive';
import type { ReadFailure } from '../operations/readFailure';
import { ROLE } from '../rbacGate';

// ═══════════════════════════════════════════════════════════════════════════════════════
// Role
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Both endpoints are `require_role(Role.OPERATOR)` on BOTH directions — the plan arm
 * writes nothing and a VIEWER is still refused 403 — so the PLAN button is gated too,
 * rather than offered and then rejected.
 *
 * The LEVEL itself is no longer declared here; see the note on the same export in
 * `evals/runProbeDerive.ts`. Two files each transcribing `VIEWER = 0, OPERATOR = 1,
 * ADMIN = 2` out of `core/rbac.py` is two places for that transcription to go wrong, and
 * neither was checked against the Python until `rbacGate.ts` existed.
 */
export const OPERATOR_ROLE_LEVEL: number = ROLE.OPERATOR;

// ═══════════════════════════════════════════════════════════════════════════════════════
// The reason, and the four change types a human may record
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * `REASON_MIN_CHARS` in both backend models, mirrored so the operator is not told off by a
 * 422 after composing a form.
 *
 * MIRRORED, NOT RELAXED. The server validates the same bound on `reason` after stripping,
 * so this is a courtesy check and never the only one.
 */
export const REASON_MIN_CHARS = 12;
export const REASON_MAX_CHARS = 2000;

export interface ReasonState {
  ok: boolean;
  /** Length AFTER stripping, which is what the backend counts. */
  chars: number;
  /** null iff ok. The sentence to render under the field. */
  message: string | null;
}

export function reasonState(raw: string): ReasonState {
  const chars = (raw ?? '').trim().length;
  if (chars === 0) {
    return {
      ok: false,
      chars,
      message:
        'A reason is required. A decision with no readable reason is an audit row nobody '
        + 'can use later, which is worse than no row because it occupies the space where '
        + 'the answer should be.',
    };
  }
  if (chars < REASON_MIN_CHARS) {
    return {
      ok: false,
      chars,
      message:
        `${chars} of ${REASON_MIN_CHARS} characters. The backend enforces the same bound `
        + 'after stripping and answers 422 below it.',
    };
  }
  if (chars > REASON_MAX_CHARS) {
    return {
      ok: false,
      chars,
      message: `${chars} characters; the field accepts at most ${REASON_MAX_CHARS}.`,
    };
  }
  return { ok: true, chars, message: null };
}

/**
 * The change types `POST /govern/models/change` accepts from a human.
 *
 * `as const satisfies readonly ModelChangeType[]` and NOT a free-text array: the element
 * type is checked against the register's own closed union, so a typo here is a compile
 * error rather than a 422 at the end of a filled-in form. Same reasoning as the
 * `as const satisfies` form on `CORE_MODULES` and `TAB_ALIASES`.
 */
export const MANUAL_CHANGE_TYPES = [
  'migrated', 'aws_end_of_life', 'routing_changed', 'threshold_changed',
] as const satisfies readonly ModelChangeType[];

export type ManualChangeType = (typeof MANUAL_CHANGE_TYPES)[number];

/**
 * The complement, DERIVED rather than restated — exactly as the backend derives
 * `AUTO_WRITTEN_CHANGE_TYPES = set(ModelChangeType) - MANUALLY_RECORDABLE_CHANGE_TYPES`.
 *
 * Two lists typed out by hand can be edited into disagreement; a filter cannot. The gate
 * asserts the partition is total and disjoint, so adding a seventh change type to the
 * register without classifying it fails here rather than appearing silently in a picker.
 */
export const AUTO_WRITTEN_CHANGE_TYPES: readonly ModelChangeType[] = CHANGE_TYPES.filter(
  (t) => !(MANUAL_CHANGE_TYPES as readonly ModelChangeType[]).includes(t),
);

/** Why the picker offers four of six. Rendered once, beside the picker. */
export const AUTO_WRITTEN_REFUSAL =
  'Two of the six change types are written only by the decision that causes them and are '
  + 'refused here with a 400 naming the endpoint that produces them: an "approved" change '
  + 'is auto-written when a model row is approved in the approval queue, and a '
  + '"decommissioned" change is auto-written by the retirement action. A hand-written one '
  + 'would be a record of a decision nobody took.';

export interface ChangeTypeOption {
  id: ManualChangeType;
  /** Plain English, for an operator. Never the enum token. */
  label: string;
  /** What this type asserts, and what distinguishes it from its neighbour. */
  meaning: string;
  /** AWS decided, or we did. Drives whether the row draws amber or neutral. */
  decidedBy: 'aws' | 'governance';
}

/**
 * The picker's options, in the order a reader meets them.
 *
 * `aws_end_of_life` is the one type whose decider is AWS, and the distinction is the whole
 * point of the register it writes to: an AWS-forced end-of-life and an elective migration
 * are not the same event and must never render identically. The label says so without the
 * reader having to know the token.
 */
export const CHANGE_TYPE_OPTIONS: readonly ChangeTypeOption[] = [
  {
    id: 'migrated',
    label: 'Migrated a workload off this model',
    meaning:
      'An elective move onto the named successor. Ours, and optional — which is exactly '
      + 'what makes it different from an AWS end-of-life. This is the event the deleted '
      + 'change-management surface pretended to show with eight invented records.',
    decidedBy: 'governance',
  },
  {
    id: 'aws_end_of_life',
    label: 'Acknowledged that AWS end-of-lifed this model',
    meaning:
      'OUR acknowledgement that AWS moved this model lifecycle. The record carries NO AWS '
      + 'dates: modelLifecycle.legacyTime and endOfLifeTime are read live and joined by '
      + 'model id, because a copy here would be a second source for a date AWS can move '
      + 'and the stale copy would win on the one surface that matters. What it records is '
      + 'that we saw it and what our governance posture was at that moment.',
    decidedBy: 'aws',
  },
  {
    id: 'routing_changed',
    label: 'Repointed an inference profile or prompt router',
    meaning:
      'The plumbing moved, not the workload. Distinct from a migration because the revert '
      + 'is a different operation and the revert target can be a third model — which is '
      + 'why "what to revert to" is a separate field and is not inferred from the model.',
    decidedBy: 'governance',
  },
  {
    id: 'threshold_changed',
    label: 'Changed the thresholds that judge this model',
    meaning:
      'The onboarding gate thresholds moved, so the verdict about this model changed while '
      + 'the model itself did not. Recorded because a gate verdict that moved with no '
      + 'evaluation and no deployment is otherwise indistinguishable from a measurement '
      + 'error.',
    decidedBy: 'governance',
  },
];

// ═══════════════════════════════════════════════════════════════════════════════════════
// When the change happened — the field that separates two changes from one
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface OccurredAt {
  /** What to send. null = omit the field, which means "now" to the backend. */
  iso: string | null;
  /** True when the operator typed something that is not a date. */
  invalid: boolean;
  /** The sentence to render. null when there is nothing to say. */
  message: string | null;
}

/**
 * An `<input type="datetime-local">` value, turned into the ISO-8601 UTC instant the
 * endpoint wants.
 *
 * WHY THIS IS NOT A ONE-LINER IN JSX. `occurred_at` is part of the IDEMPOTENCY KEY: two
 * migrations of one model at different times are two changes, and without a distinct
 * instant they collide into one row. So a silently-dropped bad value does not fail — it
 * records the wrong thing under a key that cannot be distinguished later. `new Date(x)`
 * returns an Invalid Date rather than throwing, and `.toISOString()` on that throws a
 * RangeError, which in JSX would be a blank screen.
 *
 * The local value is interpreted in the BROWSER timezone, which is what the control
 * offers, and converted to UTC — so the instant sent is the instant the operator meant
 * rather than their wall clock relabelled as UTC.
 */
export function occurredAtIso(local: string): OccurredAt {
  const raw = (local ?? '').trim();
  if (raw.length === 0) {
    return {
      iso: null,
      invalid: false,
      message:
        'Left blank, this change is recorded as happening now. Supply an instant when '
        + 'recording something that already happened — it is part of the idempotency key, '
        + 'so two changes of one model at different times stay two rows.',
    };
  }
  const ms = new Date(raw).getTime();
  if (!Number.isFinite(ms)) {
    return {
      iso: null,
      invalid: true,
      message: 'That is not a date this browser can read, so nothing would be sent for it.',
    };
  }
  return { iso: new Date(ms).toISOString(), invalid: false, message: null };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// Binding a plan to the inputs it answered for
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * A stable key over everything that changes what would be written.
 *
 * THE BINDING IS THE MECHANISM, not a nicety. A plan holds no copy of the form, so
 * without it a plan reviewed for one model could authorise an apply against another —
 * and comparing the backend-canonicalised `plan.model_id` to the typed id is not a
 * substitute, because canonicalisation is exactly what makes those two differ. Same shape
 * and same reason as `runProbeDerive.requestKey` and `agentKillSwitchDerive.previewKey`.
 *
 * `JSON.stringify` over an explicit field list rather than over the object, so adding a
 * field to the request without adding it here is visible in this file instead of silently
 * leaving the plan bound to a subset of the form.
 */
export function decommissionKey(body: ModelDecommissionRequestBody): string {
  return JSON.stringify([
    'decommission',
    body.model_id ?? '',
    (body.reason ?? '').trim(),
    body.successor_model_id ?? '',
  ]);
}

export function changeKey(body: ModelChangeRequestBody): string {
  return JSON.stringify([
    'change',
    body.model_id ?? '',
    body.change_type ?? '',
    (body.reason ?? '').trim(),
    body.occurred_at ?? '',
    body.successor_model_id ?? '',
    body.rollback_to ?? '',
    body.justified_by_job ?? '',
  ]);
}

/** A result held in state, bound to the inputs it answered for. */
export interface Held<R> {
  requestKey: string;
  result: R;
}

/**
 * The fields of both result models this file branches on.
 *
 * STRUCTURAL ON PURPOSE. `ModelDecommissionResult` and `ModelChangeResult` differ (one
 * carries `change_record_id`, the other does not) but the stage machine and the gate care
 * about exactly these four, so one implementation serves both and cannot drift between
 * them.
 */
export interface WriteResultCore {
  applied: boolean;
  dry_run: boolean;
  live: boolean;
  note?: string | null;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The stage machine — EIGHT stages, and the three that matter most are distinct
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Where the operator is. DERIVED, never stored, so no transition can skip a step.
 *
 *   compose       nothing planned. There is no apply control on screen at all.
 *   planning      the dry run is in flight.
 *   plan-failed   the dry run did not return. NOTHING was written and nothing could be.
 *   review        a plan for THESE inputs is in hand. The confirm control appears here
 *                 and only here, which is why it is its own stage rather than a flag.
 *   applying      the write is in flight.
 *   applied       `applied === true`. A row landed.
 *   apply-no-op   HTTP 200, `applied === false`, `dry_run === false`. The apply ran and
 *                 wrote NOTHING — refused for a blocking condition, or the row was
 *                 already there. Neither a success nor a failure.
 *   apply-failed  the write did not return. The row may or may not have landed, and the
 *                 deterministic key is what makes that recoverable.
 */
export type WriteStage =
  | 'compose'
  | 'planning'
  | 'plan-failed'
  | 'review'
  | 'applying'
  | 'applied'
  | 'apply-no-op'
  | 'apply-failed';

export interface StageInput {
  /** The dry-run result in hand, bound to its inputs. */
  plan: Held<WriteResultCore> | null;
  /** The apply result in hand, bound to its inputs. */
  outcome: Held<WriteResultCore> | null;
  /** The key for what the form says RIGHT NOW. */
  currentKey: string;
  planning: boolean;
  applying: boolean;
  planFailure: ReadFailure | null;
  applyFailure: ReadFailure | null;
}

/**
 * ORDER IS THE CONTRACT, so it is written out rather than left to the reader.
 *
 * In-flight beats everything (a stale panel must not sit under a spinner). An apply
 * failure beats an apply result, because the two cannot both be current and the failure
 * is the more consequential reading. An outcome beats a plan failure and a plan, because
 * once something has been written the plan is history.
 *
 * STALENESS IS CHECKED ON BOTH HELD VALUES. The component also clears them when the form
 * changes, so the key comparison is belt-and-braces — but a gate that depends on a caller
 * remembering to clear state is not a gate.
 */
export function writeStage(input: StageInput): WriteStage {
  if (input.applying) return 'applying';
  if (input.planning) return 'planning';
  if (input.applyFailure !== null) return 'apply-failed';
  if (input.outcome !== null && input.outcome.requestKey === input.currentKey) {
    // `applied` is the ONLY field that answers this. `dry_run` is asserted too so a
    // dry-run response stored in the outcome slot by mistake cannot read as a write.
    if (input.outcome.result.applied === true && input.outcome.result.dry_run === false) {
      return 'applied';
    }
    return 'apply-no-op';
  }
  if (input.planFailure !== null) return 'plan-failed';
  if (input.plan !== null && input.plan.requestKey === input.currentKey) return 'review';
  return 'compose';
}

/** True only on the stage where a row landed. The one place a tick is permitted. */
export function stageWrote(stage: WriteStage): boolean {
  return stage === 'applied';
}

/** True on every stage that must NOT draw as a success. */
export function stageIsBad(stage: WriteStage): boolean {
  return stage === 'plan-failed' || stage === 'apply-failed' || stage === 'apply-no-op';
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The destination — the table, and the TWO regions
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface WriteDestination {
  tableName: string | null;
  tableRegion: string | null;
  /** Both known. False => nothing can be written, and that is a configuration finding. */
  configured: boolean;
  /** The address, or the sentence explaining why there is not one. Never a half-address. */
  headline: string;
  detail: string;
}

const DESTINATION_METHOD =
  'The table and the region come from the plan response, which is the same code path the '
  + 'apply writes through — not from a constant in this UI. An operator who cannot see '
  + 'which table and which region they are writing to cannot consent to it.';

export function destination(
  plan: Pick<ModelDecommissionPlan, 'table_name' | 'table_region'>,
): WriteDestination {
  const name = (plan.table_name ?? '').trim() || null;
  const region = (plan.table_region ?? '').trim() || null;
  if (name === null || region === null) {
    return {
      tableName: name,
      tableRegion: region,
      configured: false,
      headline: 'No decision store is configured, so nothing can be written',
      detail:
        'APPROVAL_REQUESTS_TABLE_NAME or its region is unset on this deployment. This is '
        + 'the same reason the onboarding spine reports approval state as UNKNOWN rather '
        + 'than negative. An apply would be refused; it would not write to a default.',
    };
  }
  return {
    tableName: name,
    tableRegion: region,
    configured: true,
    headline: `${name} in ${region}`,
    detail: DESTINATION_METHOD,
  };
}

export interface RegionSplit {
  /** Where the ROW lands. */
  writeRegion: string | null;
  /** Where the model estate behind this decision was READ. `item.decided_in_region`. */
  observedRegion: string | null;
  /** True when the two differ, which they do on this deployment. */
  differ: boolean;
  headline: string;
  detail: string;
}

/**
 * The two regions, kept apart.
 *
 * MEASURED on this host 2026-11-04 from the live plan arm: `table_region` is `us-east-2`
 * and `item.decided_in_region` is `us-east-1`. Those are not a contradiction and not a
 * misconfiguration — AVA's own control-plane tables and the governed Bedrock estate are
 * deliberately in different regions — but an operator reading one number and assuming it
 * is the other is precisely the mistake this repo has already nearly made in the other
 * direction, where a wrong-region read returned 6,779 invocations instead of 0.
 */
export function regionSplit(
  plan: Pick<ModelDecommissionPlan, 'table_region' | 'item'>,
): RegionSplit {
  const writeRegion = (plan.table_region ?? '').trim() || null;
  const raw = plan.item?.decided_in_region;
  const observedRegion = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  const differ = writeRegion !== null && observedRegion !== null && writeRegion !== observedRegion;

  if (writeRegion === null) {
    return {
      writeRegion: null,
      observedRegion,
      differ: false,
      headline: 'Write region unknown',
      detail:
        'The plan did not report a table region, so there is no address to consent to and '
        + 'an apply would be refused.',
    };
  }
  if (observedRegion === null) {
    return {
      writeRegion,
      observedRegion: null,
      differ: false,
      headline: `Row is written in ${writeRegion}`,
      detail:
        'The item carries no `decided_in_region`, so which region the model estate was '
        + 'read in is NOT recorded on this row. Unknown, not the same as the write region.',
    };
  }
  if (!differ) {
    return {
      writeRegion,
      observedRegion,
      differ: false,
      headline: `Row and estate both in ${writeRegion}`,
      detail:
        'The row lands in the same region the model estate was read in, so there is one '
        + 'region on this decision rather than two.',
    };
  }
  return {
    writeRegion,
    observedRegion,
    differ: true,
    headline: `Row in ${writeRegion}, estate read in ${observedRegion}`,
    detail:
      `The decision row is written to the control-plane table in ${writeRegion}. The `
      + `model estate the decision is ABOUT was read in ${observedRegion}, and the item `
      + 'records that as `decided_in_region`. Two different regions with two different '
      + 'meanings: this is the configured split between AVA own tables and the governed '
      + 'Bedrock estate, not a misconfiguration — but they are not interchangeable and a '
      + 'reader must not take one for the other.',
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The item — the literal bytes, with the deferred fields flagged rather than dropped
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * The two placeholders the backend writes into a plan item for fields it fills on the
 * write. Measured verbatim from the live plan arm; six fields of the real decommission
 * item carry one of them.
 */
export const DEFERRED_MARKERS: readonly string[] = [
  '<resolved at apply time>',
  '<stamped at apply time>',
];

export function isDeferredValue(v: unknown): boolean {
  return typeof v === 'string' && DEFERRED_MARKERS.includes(v);
}

export interface ItemRow {
  /** Dotted path. Nested objects and list elements keep their position. */
  path: string;
  /** Rendered text. Never blank for a value that exists. */
  value: string;
  /** The server fills this field on the write; the plan cannot know it yet. */
  deferred: boolean;
  /** JSON null. Rendered as the word, never as blank and never as 0. */
  isNull: boolean;
}

function renderScalar(v: unknown): string {
  if (v === null) return 'null';
  if (v === undefined) return 'absent';
  if (typeof v === 'string') return v.length === 0 ? '(empty string)' : v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  return JSON.stringify(v);
}

function flatten(prefix: string, value: unknown, out: ItemRow[]): void {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push({ path: prefix, value: '(empty list)', deferred: false, isNull: false });
      return;
    }
    value.forEach((v, i) => flatten(`${prefix}[${i}]`, v, out));
    return;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      out.push({ path: prefix, value: '(empty object)', deferred: false, isNull: false });
      return;
    }
    for (const [k, v] of entries) flatten(prefix === '' ? k : `${prefix}.${k}`, v, out);
    return;
  }
  out.push({
    path: prefix,
    value: renderScalar(value),
    deferred: isDeferredValue(value),
    isNull: value === null,
  });
}

/**
 * Every field of the item an apply would put, flattened, in document order.
 *
 * NOT `Object.entries(item)`. The real item nests `observed_at_decision`, `before` and
 * `successor_verification` objects and a `decisions` LIST, so a flat map renders about a
 * third of the write it claims to be showing — measured against the live plan arm, where
 * the decommission item has 17 top-level keys and 27 leaves.
 *
 * A DEFERRED FIELD IS KEPT, NOT DROPPED. Dropping it makes the item shown smaller than
 * the item written; printing the placeholder as a value makes the item look corrupt. So
 * the row stays and carries the flag, and the renderer says "set on write".
 */
export function itemRows(item: Record<string, unknown> | null | undefined): ItemRow[] {
  if (item === null || item === undefined) return [];
  const out: ItemRow[] = [];
  flatten('', item, out);
  return out;
}

export function deferredCount(rows: readonly ItemRow[]): number {
  return rows.filter((r) => r.deferred).length;
}

/**
 * The item as bytes, for the collapsed block.
 *
 * Both renderings exist on purpose: the table is scannable and the bytes are checkable,
 * and "a reviewer reads the bytes, not a description of them" is the backend own stated
 * reason for returning the item at all.
 */
export function itemBytes(item: Record<string, unknown> | null | undefined): string | null {
  if (item === null || item === undefined) return null;
  return JSON.stringify(item, null, 2);
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// Blocking vs warning
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface PlanIssues {
  /** Conditions that make an apply IMPOSSIBLE. The apply returns 200 and writes nothing. */
  blocking: string[];
  /** Conditions a human must read, which do NOT block. */
  warnings: string[];
  blocked: boolean;
  /** The one-line summary for the header strip. Never "all clear" when nothing was read. */
  headline: string;
}

export function planIssues(
  plan: Pick<ModelDecommissionPlan, 'blocking' | 'warnings' | 'context_measured'>,
): PlanIssues {
  const blocking = [...(plan.blocking ?? [])];
  const warnings = [...(plan.warnings ?? [])];
  const blocked = blocking.length > 0;
  const headline = blocked
    ? `${blocking.length} condition${blocking.length === 1 ? '' : 's'} make this write impossible`
    : plan.context_measured === false
      ? 'The live context read did not answer, so this plan cannot tell you what you are about to retire'
      : warnings.length > 0
        ? `${warnings.length} warning${warnings.length === 1 ? '' : 's'} to read before confirming`
        : 'Nothing blocks this write and the plan raised no warning';
  return { blocking, warnings, blocked, headline };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The live context, rendered without a single `?? 0`
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface ContextRow {
  label: string;
  /** Already a STRING. A nullable number is never handed to markup from here. */
  value: string;
  /** False => the unmeasured treatment. The value is a sentence, not a number. */
  measured: boolean;
  /** The method and the consequence, for the `title=`. */
  hint: string;
}

/** The one string every unmeasured field uses, so none of them can read as a value. */
export const NOT_MEASURED = 'not measured';

/**
 * The live context a retirement plan returns, as rows.
 *
 * EVERY FIELD HERE IS TRI-STATE AND EVERY ONE OF THEM IS INVERTED. `in_use: false` reads
 * as "nothing will be disrupted" and `invocations: 0` reads as "nothing was lost" — the
 * most flattering possible readings of a decision that may have cut off live traffic. So
 * null is rendered as the words and never as the number, and `context_measured: false`
 * makes every row unmeasured at once rather than leaving them looking like negatives.
 *
 * MEASURED SHAPE, from the live plan arm on this host: `invocations` came back NULL while
 * `in_use` came back FALSE and `invocations_measured` inside the stored snapshot came back
 * TRUE. So the two fields disagree about how much is known, and a renderer that printed
 * `invocations ?? 0` would publish a measured-looking zero next to an honest false.
 */
export function decommissionContextRows(
  plan: Pick<
    ModelDecommissionPlan,
    'in_catalog' | 'lifecycle' | 'eol_date' | 'in_use' | 'invocations'
    | 'invocation_window_hours' | 'context_measured'
  >,
): ContextRow[] {
  const measuredAtAll = plan.context_measured === true;
  const unread = (label: string, why: string): ContextRow => ({
    label, value: NOT_MEASURED, measured: false, hint: why,
  });

  const rows: ContextRow[] = [];

  rows.push(
    plan.in_catalog === true
      ? {
        label: 'Still in the AWS catalog',
        value: 'yes',
        measured: true,
        hint:
          'bedrock:ListFoundationModels lists this model in a governed region. Not a '
          + 'defect — a model we stop using generally stays available — but it is what '
          + 'distinguishes "we retired it" from "AWS withdrew it".',
      }
      : plan.in_catalog === false
        ? {
          label: 'Still in the AWS catalog',
          value: 'no',
          measured: true,
          hint:
            'The catalog read answered and lists no row for this model in any governed '
            + 'region. AWS has withdrawn it; retiring it records that we agree.',
        }
        : unread(
          'Still in the AWS catalog',
          'The catalog read did not answer. UNKNOWN, not absent.',
        ),
  );

  rows.push(
    (plan.lifecycle ?? '').trim().length > 0
      ? {
        label: 'AWS lifecycle',
        value: (plan.lifecycle as string).trim(),
        measured: true,
        hint:
          'modelLifecycle.status, read LIVE and never copied onto the record — a copy '
          + 'would be a second source for a value AWS can move, and the stale copy would '
          + 'win on a retirement register.',
      }
      : unread('AWS lifecycle', 'The catalog read did not report a lifecycle status.'),
  );

  rows.push(
    (plan.eol_date ?? '').trim().length > 0
      ? {
        label: 'Stops serving on',
        value: (plan.eol_date as string).trim(),
        measured: true,
        hint:
          'modelLifecycle.endOfLifeTime — the SUNSET. Not legacyTime, which is the '
          + 'announcement and falls 181 to 185 days earlier on the eight LEGACY models '
          + 'measured on this account. Read live.',
      }
      : unread(
        'Stops serving on',
        'AWS reports no endOfLifeTime for this model, which is the normal case for an '
        + 'ACTIVE one.',
      ),
  );

  if (!measuredAtAll) {
    rows.push(unread(
      'In production use',
      'The live context read did not answer, so whether this model is in production use '
      + 'is UNKNOWN. It is NOT known to be unused, and retiring it records a decision '
      + 'without being able to see the consequence.',
    ));
    return rows;
  }

  rows.push(
    plan.in_use === true
      ? {
        label: 'In production use',
        value: 'YES — this model is being invoked',
        measured: true,
        hint:
          'The invocation read answered and this model has traffic in the window. '
          + 'Retiring it RECORDS A DECISION; it does not stop the traffic. The onboarding '
          + 'surface then carries a permanent blocking reason on this row until the '
          + 'traffic stops, which is the enforcement gap made visible rather than assumed '
          + 'away.',
      }
      : plan.in_use === false
        ? {
          label: 'In production use',
          value: 'no',
          measured: true,
          hint:
            'The invocation read answered and found no traffic for this model in the '
            + 'window. A measured negative, not an unread one.',
        }
        : unread(
          'In production use',
          'The invocation read did not answer. UNKNOWN — null, not zero, and not "unused".',
        ),
  );

  const window = plan.invocation_window_hours;
  const denominator = typeof window === 'number'
    ? `over the last ${window} hours`
    : 'over an unreported window';
  rows.push(
    typeof plan.invocations === 'number'
      ? {
        label: 'Invocations',
        value: `${plan.invocations} ${denominator}`,
        measured: true,
        hint:
          'Counted from the /aws/bedrock/model-invocations log group. The window is the '
          + 'denominator and travels with the number.',
      }
      : unread(
        'Invocations',
        'The plan returned no invocation count for this model, so the number is UNKNOWN '
        + `— null, never zero. The read window would have been ${denominator}.`,
      ),
  );

  return rows;
}

/**
 * The pre-change snapshot a change record would store, as rows.
 *
 * `measured` IS INSIDE THE SNAPSHOT, so a snapshot that records only that a capture was
 * ATTEMPTED cannot render as a set of negatives. `safety_mean` is the sharpest field here:
 * zero is the BEST safety value, so a fabricated zero reads as flawless.
 */
export function snapshotRows(s: ModelStateSnapshot | null | undefined): ContextRow[] {
  if (s === null || s === undefined) {
    return [{
      label: 'Pre-change state',
      value: 'no snapshot',
      measured: false,
      hint:
        'No pre-change state would be captured, so this change would not be reversible '
        + 'from the record alone. The absence is named rather than left as a hole.',
    }];
  }
  if (s.measured !== true) {
    return [{
      label: 'Pre-change state',
      value: 'capture attempted, nothing read',
      measured: false,
      hint:
        'The snapshot carries `measured: false`, which means every field in it is null '
        + 'and it records only that a capture was attempted. Not a set of negatives.',
    }];
  }

  const num = (v: number | null, label: string, hint: string): ContextRow =>
    typeof v === 'number'
      ? { label, value: String(v), measured: true, hint }
      : { label, value: NOT_MEASURED, measured: false, hint: `${hint} Null here means not measured, NEVER zero.` };

  const tri = (v: boolean | null, label: string, hint: string): ContextRow =>
    v === true
      ? { label, value: 'yes', measured: true, hint }
      : v === false
        ? { label, value: 'no', measured: true, hint }
        : { label, value: NOT_MEASURED, measured: false, hint: `${hint} Null means the read did not answer, NOT false.` };

  return [
    {
      label: 'Captured',
      value: (s.captured_at ?? '').trim().length > 0 ? (s.captured_at as string) : NOT_MEASURED,
      measured: (s.captured_at ?? '').trim().length > 0,
      hint:
        `Basis: ${s.basis}. "observed" is a reading from the model spine; "composed" is `
        + 'built from the decision by the writer that made it, which is not a measurement '
        + 'and is labelled differently for that reason.',
    },
    {
      label: 'Stage',
      value: (s.stage ?? '').trim().length > 0 ? (s.stage as string) : NOT_MEASURED,
      measured: (s.stage ?? '').trim().length > 0,
      hint: 'The furthest step with EVIDENCE behind it, not an entitlement.',
    },
    {
      label: 'Gate verdict',
      value: (s.gate_verdict ?? '').trim().length > 0 ? (s.gate_verdict as string) : NOT_MEASURED,
      measured: (s.gate_verdict ?? '').trim().length > 0,
      hint: 'pass, fail, undecidable or not_evaluated. Four states — unmeasured is not a fail.',
    },
    tri(s.approved, 'Approved', 'Whether a recorded approval exists for this model.'),
    tri(s.evaluated, 'Evaluated', 'Whether any completed evaluation job exists for it.'),
    num(s.quality_mean, 'Quality mean', 'The score the gate verdict rested on.'),
    num(
      s.safety_mean,
      'Safety mean',
      'INVERTED: zero is the BEST safety value, so a fabricated zero would read as '
      + 'flawless.',
    ),
    tri(s.in_use, 'In production use', 'Whether the invocation read found traffic.'),
    num(
      s.invocations,
      'Invocations',
      typeof s.invocation_window_hours === 'number'
        ? `Over the last ${s.invocation_window_hours} hours, which is its denominator.`
        : 'The window is unreported, so this count has no denominator beside it.',
    ),
  ];
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The successor verdict, on the CHANGE plan
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * The backend `successor_verified` computed field, reproduced for a bare verification.
 *
 * `ModelChangePlan.successor_verification` is the verdict object WITHOUT the record that
 * normally carries the tri-state flag, and the register's `successorView` reads that flag.
 * So this maps the four verdicts onto the same three states the backend does — verified
 * true, failed false, everything else null — and the gate asserts all four verdicts are
 * covered, so a fifth verdict would fail here rather than default to the reassuring arm.
 *
 * REUSED, NOT REIMPLEMENTED: the chip text, the colours and the leg lines all come from
 * `changes/modelChangeDerive.successorView`, which already holds the sonnet-4-5 precedent
 * and is value-gated there.
 */
export function verdictToTriState(
  verdict: SuccessorVerdict | null | undefined,
): boolean | null {
  if (verdict === 'verified') return true;
  if (verdict === 'failed') return false;
  return null;
}

/** The shape `changes/modelChangeDerive.successorView` consumes, built from a plan. */
export function successorViewInput(v: SuccessorVerification | null | undefined): {
  successor_model_id: string | null;
  successor_verified: boolean | null;
  successor_verification: SuccessorVerification | null;
} {
  return {
    successor_model_id: v?.successor_model_id ?? null,
    successor_verified: verdictToTriState(v?.verdict),
    successor_verification: v ?? null,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The gates
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface Gate<B extends string> {
  allowed: boolean;
  /** EVERY reason, not just the first. Fixing one and finding another is worse. */
  blockers: B[];
  /** The sentence to render in place of an enabled control. null iff allowed. */
  reason: string | null;
}

export type PlanBlocker =
  | 'role-unknown'
  | 'role-insufficient'
  | 'no-model'
  | 'reason-too-short'
  | 'in-flight';

const PLAN_BLOCKER_TEXT: Record<PlanBlocker, string> = {
  'role-unknown':
    'Your role could not be read, so planning is disabled. This is UNKNOWN, not a refusal '
    + '— the identity read failed rather than returning VIEWER, and unknown is not '
    + 'permission.',
  'role-insufficient':
    'Recording a model decision needs the OPERATOR role. The endpoint refuses a VIEWER '
    + 'even for a dry run, so this is disabled rather than offered and then rejected.',
  'no-model': 'No model is selected, so there is nothing to record a decision against.',
  'reason-too-short':
    `A reason of at least ${REASON_MIN_CHARS} characters is required, because it is the `
    + 'only part of this row an examiner will actually read.',
  'in-flight': 'A request is already in flight.',
};

export interface PlanGateInput {
  /** From `userApi.getCurrentUser().role_level`. null = the read failed = UNKNOWN. */
  roleLevel: number | null;
  modelId: string;
  reason: string;
  inFlight: boolean;
}

export function planGate(input: PlanGateInput): Gate<PlanBlocker> {
  const blockers: PlanBlocker[] = [];
  if (input.roleLevel === null || input.roleLevel === undefined) blockers.push('role-unknown');
  else if (input.roleLevel < OPERATOR_ROLE_LEVEL) blockers.push('role-insufficient');
  if ((input.modelId ?? '').trim().length === 0) blockers.push('no-model');
  if (!reasonState(input.reason).ok) blockers.push('reason-too-short');
  if (input.inFlight) blockers.push('in-flight');
  return {
    allowed: blockers.length === 0,
    blockers,
    reason: blockers.length ? blockers.map((b) => PLAN_BLOCKER_TEXT[b]).join(' ') : null,
  };
}

export type ApplyBlocker =
  | 'role-unknown'
  | 'role-insufficient'
  | 'no-plan'
  | 'plan-stale'
  | 'plan-blocked'
  | 'no-destination'
  | 'nothing-to-write'
  | 'not-confirmed'
  | 'in-flight'
  | 'already-applied';

const APPLY_BLOCKER_TEXT: Record<ApplyBlocker, string> = {
  'role-unknown':
    'Your role could not be read, so writing is disabled. UNKNOWN is not permission.',
  'role-insufficient': 'Recording a model decision needs the OPERATOR role.',
  'no-plan':
    'Plan first. Nothing may be written until a dry run for these exact inputs has '
    + 'returned the item, the table and the region — there is no apply-without-plan path '
    + 'in this surface.',
  'plan-stale':
    'The form changed after this plan was made, so the item on screen is not the item '
    + 'that would now be written. Re-plan.',
  'plan-blocked':
    'The plan reports a blocking condition, so an apply would be refused and would write '
    + 'nothing. Clear the condition and re-plan.',
  'no-destination':
    'The plan names no table and region, so there is no destination to consent to.',
  'nothing-to-write':
    'The plan would perform zero writes — the decision is already on file, and the record '
    + 'is append-only. The earlier decision stands.',
  'not-confirmed':
    'Type the model id to confirm. Reviewing the plan and authorising the write are two '
    + 'separate acts here, matching the two independent flags the endpoint requires.',
  'in-flight': 'A request is already in flight.',
  'already-applied':
    'This decision has already been recorded in this session. Re-sending would be safe — '
    + 'the key is deterministic and the put is conditional — but it would write nothing, '
    + 'so the control is closed rather than left to look effective.',
};

/**
 * The part of a plan RESPONSE the apply gate reads.
 *
 * Structural and narrow on purpose: both result models satisfy it, so the gate is one
 * implementation rather than two that agree on the day they are written.
 */
export interface PlanCore {
  plan: Pick<ModelDecommissionPlan, 'blocking' | 'table_name' | 'table_region' | 'writes'>;
}

export interface ApplyGateInput {
  /** The dry-run result in hand. null => `no-plan`, whatever else is true. */
  plan: Held<PlanCore> | null;
  /** The apply result in hand, if the write has already run for these inputs. */
  outcome: Held<WriteResultCore> | null;
  currentKey: string;
  /** The operator typed the model id back. */
  confirmed: boolean;
  roleLevel: number | null;
  inFlight: boolean;
}

/**
 * The gate on the write.
 *
 * THE INVARIANT THE GATE PINS: for ANY input whose `plan` is null or whose key no longer
 * matches the form, `allowed` is false — whatever the role and the confirmation say. A
 * cheap plan may not vouch for a different write, and a confirmation typed against one
 * model may not authorise a decision about another.
 */
export function applyGate(input: ApplyGateInput): Gate<ApplyBlocker> {
  const blockers: ApplyBlocker[] = [];
  if (input.roleLevel === null || input.roleLevel === undefined) blockers.push('role-unknown');
  else if (input.roleLevel < OPERATOR_ROLE_LEVEL) blockers.push('role-insufficient');

  if (input.plan === null) {
    blockers.push('no-plan');
  } else {
    if (input.plan.requestKey !== input.currentKey) blockers.push('plan-stale');
    const p = input.plan.result.plan;
    if ((p.blocking ?? []).length > 0) blockers.push('plan-blocked');
    if (!destination(p).configured) blockers.push('no-destination');
    if (p.writes <= 0) blockers.push('nothing-to-write');
  }

  if (input.outcome !== null && input.outcome.requestKey === input.currentKey) {
    blockers.push('already-applied');
  }
  if (!input.confirmed) blockers.push('not-confirmed');
  if (input.inFlight) blockers.push('in-flight');

  return {
    allowed: blockers.length === 0,
    blockers,
    reason: blockers.length ? blockers.map((b) => APPLY_BLOCKER_TEXT[b]).join(' ') : null,
  };
}

/**
 * Confirmation: the operator types the MODEL ID back, exactly.
 *
 * A checkbox is a reflex and a phrase is a habit; the model id is the one string that
 * cannot be typed from muscle memory and that is wrong if the operator is looking at the
 * wrong row. It is also the field whose mistake this surface cannot undo — the store is
 * append-only and there is no reinstate path in v1.
 *
 * Trimmed on both sides, because a trailing space from a copy-paste is not a different
 * decision. Case-sensitive, because model ids are.
 */
export function confirmSatisfied(typed: string, modelId: string): boolean {
  const want = (modelId ?? '').trim();
  if (want.length === 0) return false;
  return (typed ?? '').trim() === want;
}

/** What the confirm field asks for, so the label and the check cannot disagree. */
export function confirmPrompt(modelId: string): string {
  const want = (modelId ?? '').trim();
  return want.length === 0
    ? 'Select a model first'
    : `Type ${want} to confirm`;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The four post-apply facts
// ═══════════════════════════════════════════════════════════════════════════════════════

export type FactKey = 'record' | 'audit-durable' | 'audit-link' | 'change-record';

/**
 * How to colour a fact. FOUR tones, because `false` means four different things here and
 * a single red tick-or-cross would flatten them.
 *
 *   recorded  it happened.
 *   defect    it did NOT happen and that is a real hole in the record.
 *   cosmetic  it did NOT happen and the thing it protects survives another way.
 *   unknown   not reported. Dashed, never a cross.
 */
export type FactTone = 'recorded' | 'defect' | 'cosmetic' | 'unknown';

export interface AppliedFact {
  key: FactKey;
  /** The question, as an operator would ask it. */
  label: string;
  /** The literal answer. TRI-STATE: null = not reported, NEVER false. */
  happened: boolean | null;
  /** The word rendered beside the label. Never a bare yes or no. */
  headline: string;
  tone: FactTone;
  /** The id the response carried, when there is one. */
  value: string | null;
  /** Why, in words, carrying the consequence. */
  detail: string;
}

export type WriteKind = 'decommission' | 'change';

function recordFact(
  applied: boolean,
  recordId: string | null,
  kind: WriteKind,
): AppliedFact {
  const noun = kind === 'decommission' ? 'retirement decision' : 'change record';
  if (applied === true && recordId !== null) {
    return {
      key: 'record',
      label: 'Row written to the decision store',
      happened: true,
      headline: 'recorded',
      tone: 'recorded',
      value: recordId,
      detail:
        `The ${noun} is on file under this id. The key is deterministic and the put was `
        + 'conditional on the row not already existing, so this id is also the thing to '
        + 'quote when checking the row from the store side.',
    };
  }
  if (applied === true) {
    return {
      key: 'record',
      label: 'Row written to the decision store',
      happened: true,
      headline: 'recorded, id not returned',
      tone: 'unknown',
      value: null,
      detail:
        `The response reports the write succeeded but carried no ${noun} back, so the id `
        + 'cannot be shown here. Read the register to recover it.',
    };
  }
  return {
    key: 'record',
    label: 'Row written to the decision store',
    happened: false,
    headline: 'nothing was written',
    tone: 'defect',
    value: recordId,
    detail:
      'The call returned without writing. Read the response note: an apply is refused on '
      + 'a blocking condition and is a no-op when the row was already there, and those '
      + 'are different outcomes with the same `applied: false`.',
  };
}

function auditDurableFact(eventId: string | null, durable: boolean | null): AppliedFact {
  const id = (eventId ?? '').trim() || null;
  if (id === null) {
    return {
      key: 'audit-durable',
      label: 'Audit event durable',
      happened: false,
      headline: 'no event appended',
      tone: 'defect',
      value: null,
      detail:
        'NO audit event was appended for this decision, so it exists in the decision '
        + 'store and is absent from the examiner-facing audit log. The decision itself '
        + 'stands; the audit trail has a hole in it.',
    };
  }
  if (durable === true) {
    return {
      key: 'audit-durable',
      label: 'Audit event durable',
      happened: true,
      headline: 'persisted',
      tone: 'recorded',
      value: id,
      detail:
        'The audit event reached DynamoDB. Source: `GovernAuditService.was_buffered`, '
        + 'which is the non-racy flag for this — a 201 from the audit append is NOT a '
        + 'durability claim on its own.',
    };
  }
  if (durable === false) {
    return {
      key: 'audit-durable',
      label: 'Audit event durable',
      happened: false,
      headline: 'buffered only',
      tone: 'defect',
      value: id,
      detail:
        'The audit event reached the IN-MEMORY BUFFER and not DynamoDB. The decision IS '
        + 'recorded, and its examiner-facing audit row will be LOST on the next backend '
        + 'restart. This is the case a green tick over the whole response would hide, '
        + 'which is why durability is its own fact.',
    };
  }
  return {
    key: 'audit-durable',
    label: 'Audit event durable',
    happened: null,
    headline: 'not reported',
    tone: 'unknown',
    value: id,
    detail:
      'An audit event id came back and durability was not reported, so whether the row '
      + 'reached DynamoDB is UNKNOWN. Not buffered, and not persisted either.',
  };
}

function auditLinkFact(linked: boolean | null, recordId: string | null): AppliedFact {
  if (linked === true) {
    return {
      key: 'audit-link',
      label: 'Back-link from the row to the audit event',
      happened: true,
      headline: 'linked',
      tone: 'recorded',
      value: null,
      detail:
        'The decision row now names its audit event, so the two are joinable from either '
        + 'end.',
    };
  }
  if (linked === false) {
    const ev = recordId === null ? 'the decision id' : `\`${recordId}\``;
    return {
      key: 'audit-link',
      label: 'Back-link from the row to the audit event',
      happened: false,
      headline: 'not linked — cosmetic',
      tone: 'cosmetic',
      value: null,
      detail:
        `The back-link write did not land. This is COSMETIC rather than a hole: the audit `
        + `event itself carries ${ev} in its \`evidence\` field, so the two remain joinable `
        + 'from the audit side, and the register reconciles from that direction anyway.',
    };
  }
  return {
    key: 'audit-link',
    label: 'Back-link from the row to the audit event',
    happened: null,
    headline: 'not reported',
    tone: 'unknown',
    value: null,
    detail:
      'Whether the back-link landed was not reported. Unknown, and not a failure — the '
      + 'audit side carries the id regardless.',
  };
}

function changeRecordFact(changeId: string | null, recorded: boolean | null): AppliedFact {
  const id = (changeId ?? '').trim() || null;
  if (recorded === true) {
    return {
      key: 'change-record',
      label: 'Entry in the model change log',
      happened: true,
      headline: 'recorded',
      tone: 'recorded',
      value: id,
      detail:
        'A retirement is also a CHANGE, and this is the auto-written entry in the change '
        + 'log — the one timeline that answers "what changed, when, in what order". '
        + 'Visible on Evidence then Change record.',
    };
  }
  if (recorded === false) {
    return {
      key: 'change-record',
      label: 'Entry in the model change log',
      happened: false,
      headline: 'not written',
      tone: 'defect',
      value: id,
      detail:
        'The retirement IS recorded and the change log does NOT show it. The register is '
        + 'still correct; the timeline has a hole. This is never raised as an error on '
        + 'purpose — a failed change-log write must not undo a decision that already '
        + 'landed — so the response note is where the reason is.',
    };
  }
  return {
    key: 'change-record',
    label: 'Entry in the model change log',
    happened: null,
    headline: 'not reported',
    tone: 'unknown',
    value: id,
    detail:
      'Whether the change-log entry landed was not reported. Unknown, not zero and not a '
      + 'failure.',
  };
}

/**
 * The independent facts about what an apply actually did, each rendered on its own.
 *
 * FOUR for a retirement and THREE for a change record, and the difference is not an
 * omission: a retirement auto-writes a separate change-log entry, so whether THAT landed
 * is a fourth fact. A change record IS that row, so a "was the change record written"
 * fact beside it would be the same question asked twice and would read as corroboration.
 *
 * A single green tick over all of them would be exactly the fabrication this module
 * exists to avoid: on the measured response shape it is entirely possible for the
 * decision to be recorded, the audit event to be buffered-only, the back-link to have
 * failed and the change-log entry to be missing — four different answers, one call.
 */
export function appliedFacts(
  result: ModelDecommissionResult | ModelChangeResult,
  kind: WriteKind,
): AppliedFact[] {
  const recordId = kind === 'decommission'
    ? ((result as ModelDecommissionResult).record?.decision_id ?? null)
    : ((result as ModelChangeResult).record?.change_id ?? null);

  const facts: AppliedFact[] = [
    recordFact(result.applied, recordId, kind),
    auditDurableFact(result.audit_event_id, result.audit_durable),
    auditLinkFact(result.audit_linked, recordId),
  ];
  if (kind === 'decommission') {
    const d = result as ModelDecommissionResult;
    facts.push(changeRecordFact(d.change_record_id, d.change_recorded));
  }
  return facts;
}

/** How many of the facts are a real hole in the record. Drives the outcome banner. */
export function factDefects(facts: readonly AppliedFact[]): number {
  return facts.filter((f) => f.tone === 'defect').length;
}

/**
 * The outcome headline. NEVER "done" when a fact came back a defect.
 *
 * A write that landed with a buffered audit row is a partial success and says so, because
 * the operator reading this is the person who has to decide whether to chase it.
 */
export function outcomeHeadline(
  facts: readonly AppliedFact[],
  kind: WriteKind,
): { headline: string; clean: boolean } {
  const noun = kind === 'decommission' ? 'retirement' : 'change';
  const defects = factDefects(facts);
  const unknowns = facts.filter((f) => f.tone === 'unknown').length;
  const cosmetic = facts.filter((f) => f.tone === 'cosmetic').length;
  if (defects > 0) {
    return {
      headline:
        `The ${noun} was recorded and ${defects} of ${facts.length} follow-on facts came `
        + 'back negative',
      clean: false,
    };
  }
  if (unknowns > 0) {
    return {
      headline:
        `The ${noun} was recorded; ${unknowns} of ${facts.length} follow-on facts were not `
        + 'reported',
      clean: false,
    };
  }
  // THE ARM THE GATE CAUGHT. A write whose only negative is the audit back-link is still
  // not a write where everything landed, and folding it into the clean arm would print
  // "every follow-on fact came back positive" over a fact that came back FALSE. It is a
  // weaker finding than a buffered audit row, so it gets a weaker sentence — not the same
  // one, and not none.
  if (cosmetic > 0) {
    return {
      headline:
        `The ${noun} was recorded; ${cosmetic} of ${facts.length} follow-on facts did not `
        + 'land, with no consequence for the record itself',
      clean: false,
    };
  }
  return {
    headline: `The ${noun} was recorded and every follow-on fact came back positive`,
    clean: true,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The two failure arms, kept apart
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface FailureView {
  /** The headline. A plan failure and an apply failure NEVER share this string. */
  headline: string;
  /** The classified cause, from `describeReadFailure`. Already masked. */
  cause: string;
  /** What the operator should do, and what the system state is. */
  advice: string;
  /** The masked transport detail, for the small print. */
  detail: string | null;
}

/**
 * A failed PLAN. Nothing was written and nothing could have been.
 *
 * The 400 arm is called out by name because it is the SAFETY FEATURE firing, not a bug:
 * `apply=true` without `confirm=true` is refused with a message naming the deterministic
 * id. This client never produces that shape — `apply()` sets both flags in one place —
 * so seeing it means something else sent the request.
 */
export function planFailureView(failure: ReadFailure, kind: WriteKind): FailureView {
  const noun = kind === 'decommission' ? 'retirement' : 'change';
  return {
    headline: 'The dry run did not return, so there is nothing to confirm',
    cause: failure.message,
    advice:
      'NOTHING WAS WRITTEN, and nothing could have been: the dry run is the arm that sends '
      + `neither flag. No ${noun} has been recorded and the store is untouched. Retry the `
      + 'plan; the model estate read behind it is slow on a cold cache and a client timeout '
      + 'here is not a report about the data.',
    detail: failure.detail,
  };
}

/**
 * A failed APPLY. The consequential one, because the row may or may not have landed.
 *
 * THE DETERMINISTIC KEY IS WHAT MAKES THIS RECOVERABLE, so it is named rather than
 * described: the put is conditional on `attribute_not_exists`, the key is a pure function
 * of the inputs, and a retry therefore cannot create a second row. The operator needs to
 * know that before deciding whether to click again.
 */
export function applyFailureView(
  failure: ReadFailure,
  kind: WriteKind,
  deterministicId: string | null,
): FailureView {
  const noun = kind === 'decommission' ? 'retirement decision' : 'change record';
  const idPart = deterministicId === null
    ? 'the deterministic key the plan showed'
    : `\`${deterministicId}\``;
  const advice =
    failure.kind === 'client-timeout'
      ? 'THE WRITE MAY HAVE LANDED. The browser stopped waiting before the backend '
        + 'answered, which says nothing about whether the row was put. Retrying is SAFE: '
        + `the key is ${idPart}, a pure function of these inputs, and the put is `
        + `conditional on that row not already existing — so a second attempt either `
        + `writes the row or reports the one already on file. Check the register before `
        + 'assuming either way.'
      : failure.kind === 'forbidden'
        ? `The write was REFUSED, so no ${noun} was created. This needs the OPERATOR role; `
          + 'the guard worked.'
        : 'The write did not complete. Whether the row landed is UNKNOWN from here. '
          + `Retrying is SAFE: the key is ${idPart} and the put is conditional on that row `
          + 'not already existing, so a retry cannot create a second one.';
  return {
    headline: `The write did not return, so whether the ${noun} landed is unknown`,
    cause: failure.message,
    advice,
    detail: failure.detail,
  };
}

/**
 * An apply that returned 200 and wrote nothing.
 *
 * NOT A FAILURE AND NOT A SUCCESS, and the response `note` is the only thing that says
 * which of the four arms it was: blocked, already recorded, lost a concurrent put, or the
 * store rejected the write. The note is quoted verbatim rather than classified here,
 * because classifying it would mean matching on backend prose.
 */
export function noOpView(
  result: WriteResultCore,
  kind: WriteKind,
): { headline: string; note: string; advice: string } {
  const noun = kind === 'decommission' ? 'retirement' : 'change';
  return {
    headline: 'The apply ran and wrote nothing',
    note:
      (result.note ?? '').trim().length > 0
        ? (result.note as string)
        : 'The response carried no note, so which of the four no-write arms this was is not '
          + 'stated. Read the register before retrying.',
    advice:
      `This is neither a success nor a failure: HTTP 200 with \`applied: false\`. An apply `
      + `is refused when the plan has a blocking condition, is a no-op when the ${noun} is `
      + 'already on file, and reports the winner when a concurrent write got there first. '
      + 'The store is append-only, so an existing decision stands rather than being '
      + 'overwritten.',
  };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The idempotency statement, said once
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Rendered on the confirm step, because the operator should know a second click is safe
 * BEFORE they are deciding whether to make one.
 *
 * Both endpoints key the row on a pure function of the input and put it conditionally on
 * `attribute_not_exists(request_id)`. For a retirement the key is the canonical model id
 * alone, so there is at most one tombstone per model ever. For a change it is a digest
 * over the payload INCLUDING `occurred_at`, so two genuinely different changes of one
 * model get two rows and an identical retry gets none.
 */
export const RETRY_IS_SAFE =
  'A second click cannot write a second row. The key is a pure function of these inputs '
  + 'and the put is conditional on that row not already existing, so a retry after a '
  + 'timeout either writes the row or returns the one already on file with '
  + '`applied: false`.';

/** The two-flag design, stated where the operator meets it. */
export const TWO_FLAGS =
  'The endpoint requires TWO independent query flags to write, and answers 400 — naming '
  + 'the id — if only one is set. This surface mirrors that: reviewing the plan and '
  + 'authorising the write are separate acts, so no single click can record a decision.';

/** Why there is no undo. Said plainly rather than implied by the absence of a button. */
export const NO_UNDO =
  'There is no supersede and no reinstate path in this version. The store is append-only, '
  + 'so a decision recorded with the wrong reason stands as recorded.';

// ═══════════════════════════════════════════════════════════════════════════════════════
// Whether a LIST ROW may offer a write at all
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * WHETHER A ROW IN A MODEL LIST MAY OFFER AN ACT, and why not when it may not.
 *
 * ADDED 2026-11-05, when the retirement and change drawers were mounted on the inventory
 * table's rows. Both already existed, each on exactly one surface, so this is reuse — but
 * the SURFACE is different in one way that matters, and it is the reason this lives here as
 * a tested value rather than as a ternary in a `.tsx`.
 *
 * THE DEFECT IT PREVENTS. `ModelRegistry` builds its rows from two arms. When the
 * onboarding read answers, a row's `id` is a canonical backend model id. When that read
 * FAILS, the table deliberately falls back to the illustrative `MODELS` register under a
 * Demo badge — and those ids are mock ids. Offering a write on a fallback row would record
 * an APPEND-ONLY governance decision, with an actor and a date, against a model that does
 * not exist in the account. There is no supersede and no reinstate path (`NO_UNDO`), so
 * that row would stand forever.
 *
 * This is the same class of defect the approval picker shipped and had fixed on 2026-11-04,
 * where a display-name match resolved `amazon.nova-pro-v1:0:300k` to `amazon.nova-pro-v1:0`
 * and recorded a decision against a different variant. The lesson generalised: a write
 * target must come from the canonical read or there must be no write control.
 *
 * `reason` is non-null exactly when `canAct` is false, so a blocked row explains itself
 * instead of rendering an empty cell a reader would read as "nothing to do here".
 */
export function rowActGate(row: { id: string; isLive: boolean }): {
  canAct: boolean;
  reason: string | null;
} {
  if (!row.isLive) {
    return {
      canAct: false,
      reason: 'This row comes from the illustrative register, because the model read did '
        + 'not answer. Recording a decision here would write it against an id this account '
        + 'does not have, and the store is append-only.',
    };
  }
  if (!row.id.trim()) {
    return {
      canAct: false,
      reason: 'This row carries no model id, so there is nothing a decision could be '
        + 'recorded against.',
    };
  }
  return { canAct: true, reason: null };
}

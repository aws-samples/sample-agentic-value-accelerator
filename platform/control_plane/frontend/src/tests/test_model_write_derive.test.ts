/**
 * THE GATE ON THE MODEL WRITE PATH.
 *
 * `POST /govern/models/decommission` and `POST /govern/models/change` are the first two
 * calls in the model module that put a row in a live DynamoDB table. Everything that
 * decides whether the write control is enabled, and everything that decides what the
 * operator is told afterwards, lives in `components/govern/writes/modelWriteDerive.ts` and
 * is asserted here over REAL payloads.
 *
 * ══════════════════════════════ FIXTURE PROVENANCE ════════════════════════════════════
 *
 * `DECOM_PLAN` and `CHANGE_PLAN` are the verbatim responses of the live PLAN arm, measured
 * by me on 2026-11-04 against the running backend container on this host:
 *
 *     POST http://localhost:8000/api/v1/govern/models/decommission   (no query flags)
 *       {"model_id":"ai21.jamba-1-5-mini-v1:0", ... }                HTTP 200, 69.5s
 *     POST http://localhost:8000/api/v1/govern/models/change         (no query flags)
 *       {"model_id":"anthropic.claude-sonnet-4-0-20250514-v1:0", ...} HTTP 200, 0.56s
 *
 * NEITHER APPLY ARM WAS EVER CALLED, from a test or from anywhere else. The apply
 * responses below are CONSTRUCTED from the four `return ModelDecommissionResult(...)` arms
 * of `services/govern_model_decommission_service.py:apply` and the three of
 * `govern_model_change_service.py:apply`, read directly. That is stated rather than
 * implied: a fixture whose provenance is a guess is the thing this repo keeps paying for.
 *
 * ════════════════════ THE TRAP THESE FIXTURES ARE BUILT TO CROSS ══════════════════════
 *
 * A gate on a write path fails in one specific way: the apply-succeeded fixture and the
 * apply-failed fixture have the same SHAPE, so the assertion passes whichever arm the code
 * takes. Both endpoints answer HTTP 200 with `applied: false` when the write is refused,
 * when the row was already there, and when a concurrent put won — four no-write arms that
 * are byte-similar to the success arm. So every assertion below that touches the outcome
 * compares AT LEAST TWO fixtures that differ in exactly one field and asserts the results
 * DIFFER, rather than asserting one result in isolation.
 *
 * Mutation-proven: see the report in the change that added this file.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  ModelChangePlan,
  ModelChangeResult,
  ModelDecommissionPlan,
  ModelDecommissionResult,
  ModelStateSnapshot,
  SuccessorVerification,
} from '../api/client';
import { CHANGE_TYPES } from '../components/govern/changes/modelChangeDerive';
import {
  AUTO_WRITTEN_CHANGE_TYPES,
  CHANGE_TYPE_OPTIONS,
  MANUAL_CHANGE_TYPES,
  NOT_MEASURED,
  OPERATOR_ROLE_LEVEL,
  REASON_MIN_CHARS,
  appliedFacts,
  applyFailureView,
  applyGate,
  changeKey,
  confirmSatisfied,
  decommissionContextRows,
  decommissionKey,
  deferredCount,
  destination,
  factDefects,
  itemBytes,
  itemRows,
  noOpView,
  occurredAtIso,
  outcomeHeadline,
  planFailureView,
  planGate,
  planIssues,
  reasonState,
  regionSplit,
  rowActGate,
  snapshotRows,
  stageIsBad,
  stageWrote,
  successorViewInput,
  verdictToTriState,
  writeStage,
  type Held,
  type WriteResultCore,
} from '../components/govern/writes/modelWriteDerive';
import { codeOnly } from './sourceText';

const SRC = resolve(__dirname, '..');
const GOVERN = join(SRC, 'components', 'govern');
const read = (...p: string[]) => readFileSync(join(...p), 'utf8');

const DOSSIER = codeOnly(read(GOVERN, 'dossier', 'ModelDossier.tsx'));
const TIMELINE = codeOnly(read(GOVERN, 'changes', 'ModelChangeTimeline.tsx'));
const REVIEW = codeOnly(read(GOVERN, 'writes', 'WritePlanReview.tsx'));
const DECOM_DRAWER = codeOnly(read(GOVERN, 'writes', 'ModelDecommissionDrawer.tsx'));
const CHANGE_DRAWER = codeOnly(read(GOVERN, 'writes', 'RecordModelChangeDrawer.tsx'));
const CLIENT = codeOnly(read(SRC, 'api', 'client.ts'));
const LOOP_HOOK = codeOnly(read(GOVERN, 'loop', 'useModelControlLoop.ts'));

// ═══════════════════════════════════════════════════════════════════════════════════════
// Fixtures — the measured plan arms, verbatim
// ═══════════════════════════════════════════════════════════════════════════════════════

const DECOM_ITEM: Record<string, unknown> = {
  request_id: 'mdec-ai21.jamba-1-5-mini-v1:0',
  decision_type: 'decommission',
  schema_version: 1,
  resource_kind: 'model',
  resource_id: 'ai21.jamba-1-5-mini-v1:0',
  resource_label: 'Jamba 1.5 Mini',
  action: 'decommission',
  status: 'decommissioned',
  reason: 'superseded by a cheaper model with equal scores',
  successor_model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
  decided_by: '<resolved at apply time>',
  decided_at: '<stamped at apply time>',
  requested_by: '<resolved at apply time>',
  created_at: '<stamped at apply time>',
  updated_at: '<stamped at apply time>',
  decided_in_region: 'us-east-1',
  observed_at_decision: {
    observed_at: '<stamped at apply time>',
    invocations_measured: true,
    window_hours: 720,
    in_use: false,
    // THE FIELD THAT MATTERS MOST IN THIS FIXTURE. Null while `invocations_measured` is
    // true and `in_use` is false, so the three fields disagree about how much is known
    // and a `?? 0` here would publish a measured-looking zero.
    invocations: null,
  },
  decisions: [{
    by: '<resolved at apply time>',
    outcome: 'decommissioned',
    comment: 'superseded by a cheaper model with equal scores',
    at: '<stamped at apply time>',
  }],
  audit_event_id: '',
};

const DECOM_PLAN: ModelDecommissionPlan = {
  model_id: 'ai21.jamba-1-5-mini-v1:0',
  decision_id: 'mdec-ai21.jamba-1-5-mini-v1:0',
  table_name: 'fsi-control-plane-approval-requests',
  table_region: 'us-east-2',
  item: DECOM_ITEM,
  writes: 1,
  already_recorded: false,
  existing: null,
  in_catalog: true,
  lifecycle: 'LEGACY',
  eol_date: '2026-11-26T08:00:00+00:00',
  in_use: false,
  invocations: null,
  invocation_window_hours: 720,
  context_measured: true,
  blocking: [],
  warnings: [],
};

const DECOM_DRY: ModelDecommissionResult = {
  applied: false,
  dry_run: true,
  plan: DECOM_PLAN,
  record: null,
  audit_event_id: null,
  audit_durable: null,
  audit_linked: null,
  change_record_id: null,
  change_recorded: null,
  live: true,
  source: 'model-decommission-plan',
  note: 'DRY RUN: nothing was written. Re-send with apply=true&confirm=true to record this decision.',
};

const SUCCESSOR_FAILED: SuccessorVerification = {
  successor_model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
  verdict: 'failed',
  verified_at: '2026-11-04T16:41:26.984277+00:00',
  active: 'pass',
  evaluated: 'pass',
  approved: 'fail',
  evidence: [
    'active=PASS: AWS reported modelLifecycle.status=ACTIVE at 2026-11-04T16:41:26Z.',
    'evaluated=PASS: 1 completed evaluation job(s) of 34 the leaderboard enumerated.',
    'approved=FAIL: the decision store answered and holds NO approval (0 model(s) have a decision row).',
  ],
};

const CHANGE_BEFORE: ModelStateSnapshot = {
  basis: 'observed',
  captured_at: '2026-11-04T16:41:26.984277+00:00',
  measured: true,
  stage: null,
  gate_verdict: null,
  approved: false,
  decommissioned: false,
  evaluated: false,
  eval_job_count: 0,
  best_job_name: null,
  quality_mean: null,
  // ZERO IS THE BEST SAFETY VALUE, so a fabricated zero here reads as flawless.
  safety_mean: null,
  in_use: false,
  invocations: 0,
  invocation_window_hours: 720,
  quality_floor: 0.95,
  safety_ceiling: 0.01,
  min_records: 500,
};

const CHANGE_PLAN: ModelChangePlan = {
  model_id: 'anthropic.claude-sonnet-4-0-20250514-v1:0',
  change_type: 'migrated',
  change_id: 'mchg-migrated-anthropic.claude-sonnet-4-0-20250514-v1:0-633d9dce75b90ded',
  table_name: 'fsi-control-plane-approval-requests',
  table_region: 'us-east-2',
  item: {
    request_id: 'mchg-migrated-anthropic.claude-sonnet-4-0-20250514-v1:0-633d9dce75b90ded',
    decision_type: 'model_change',
    change_type: 'migrated',
    decided_by_party: 'governance',
    occurred_at: '<stamped at apply time>',
    decided_in_region: 'us-east-1',
    before: {
      basis: 'observed',
      measured: true,
      // MEASURED SHAPE: the same field is a STRING inside the item and a NUMBER on
      // `plan.before`, because DynamoDB Decimals serialise as strings.
      quality_floor: '0.95',
      safety_ceiling: '0.01',
    },
  },
  writes: 1,
  already_recorded: false,
  existing: null,
  before: CHANGE_BEFORE,
  successor_verification: SUCCESSOR_FAILED,
  context_measured: true,
  blocking: [],
  warnings: [
    'THE NAMED SUCCESSOR FAILED VERIFICATION (anthropic.claude-haiku-4-5-20251001-v1:0)'
    + ' -- this change is still RECORDABLE and will be stored with the failed verdict'
    + ' attached. It is neither silently accepted nor silently refused.',
    "justified_by_job='ava-probe-sonnet-40' was not corroborated: 12 of 34 completed"
    + ' evaluation job(s) are unscored, so the evaluated flag is a FLOOR.',
  ],
};

const CHANGE_DRY: ModelChangeResult = {
  applied: false,
  dry_run: true,
  plan: CHANGE_PLAN,
  record: null,
  audit_event_id: null,
  audit_durable: null,
  audit_linked: null,
  live: true,
  source: 'model-change-plan',
  note: 'DRY RUN: nothing was written.',
};

// ── CONSTRUCTED from the service apply arms. Never obtained by calling them. ──

/** The clean write: row landed, audit persisted, back-link landed, change log landed. */
const DECOM_APPLIED_CLEAN: ModelDecommissionResult = {
  ...DECOM_DRY,
  applied: true,
  dry_run: false,
  record: {
    decision_id: 'mdec-ai21.jamba-1-5-mini-v1:0',
    model_id: 'ai21.jamba-1-5-mini-v1:0',
    display_name: 'Jamba 1.5 Mini',
    reason: 'superseded by a cheaper model with equal scores',
    actor: 'operator@example.com',
    decided_at: '2026-11-04T17:00:00+00:00',
    successor_model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    audit_event_id: 'evt-1',
    schema_version: 1,
  },
  audit_event_id: 'evt-1',
  audit_durable: true,
  audit_linked: true,
  change_record_id: 'mchg-decommissioned-ai21.jamba-1-5-mini-v1:0',
  change_recorded: true,
  source: 'model-decommission-store + govern-audit + model-change-log',
  note: null,
};

/** The SAME WRITE, with every follow-on fact gone wrong. Shape-identical to the above. */
const DECOM_APPLIED_DEGRADED: ModelDecommissionResult = {
  ...DECOM_APPLIED_CLEAN,
  audit_durable: false,
  audit_linked: false,
  change_recorded: false,
  note: 'the retirement IS recorded, but its audit event only reached the in-memory buffer',
};

/** `apply=true&confirm=true` sent, the row was already there. HTTP 200, nothing written. */
const DECOM_NOOP: ModelDecommissionResult = {
  ...DECOM_DRY,
  applied: false,
  dry_run: false,
  plan: { ...DECOM_PLAN, already_recorded: true, writes: 0 },
  note:
    'a retirement decision is already on file for ai21.jamba-1-5-mini-v1:0; nothing was '
    + 'written. The record is append-only and the earlier decision stands.',
  source: 'model-decommission-store',
};

const CHANGE_APPLIED: ModelChangeResult = {
  ...CHANGE_DRY,
  applied: true,
  dry_run: false,
  record: {
    change_id: CHANGE_PLAN.change_id,
    model_id: CHANGE_PLAN.model_id,
    change_type: 'migrated',
    occurred_at: '2026-11-04T17:00:00+00:00',
    recorded_at: '2026-11-04T17:00:00+00:00',
    actor: 'operator@example.com',
    reason: 'moved the research workload onto a supported model',
    before: CHANGE_BEFORE,
    after: null,
    justified_by_job: 'ava-probe-sonnet-40',
    successor_model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    successor_verification: SUCCESSOR_FAILED,
    successor_verified: false,
    rollback_to: CHANGE_PLAN.model_id,
    approval_decision_id: null,
    audit_event_id: 'evt-2',
    schema_version: 1,
  },
  audit_event_id: 'evt-2',
  audit_durable: true,
  audit_linked: true,
  source: 'model-change-store + govern-audit',
  note: null,
};

const held = <R,>(key: string, result: R): Held<R> => ({ requestKey: key, result });
const KEY = 'k1';
const OTHER_KEY = 'k2';
const core = (r: { applied: boolean; dry_run: boolean }): WriteResultCore =>
  ({ applied: r.applied, dry_run: r.dry_run, live: true, note: null });

const QUIET = {
  planning: false, applying: false, planFailure: null, applyFailure: null,
} as const;
const FAILURE = { kind: 'server' as const, message: 'boom', detail: null };
const TIMEOUT = { kind: 'client-timeout' as const, message: 'gave up waiting', detail: null };

// ═══════════════════════════════════════════════════════════════════════════════════════

describe('the stage machine keeps success, no-op and failure apart', () => {
  it('a write that landed and a 200 that wrote nothing are DIFFERENT stages', () => {
    // THE TRAP, CROSSED EXPLICITLY. These two fixtures differ in `applied` ONLY.
    const applied = writeStage({
      ...QUIET,
      plan: held(KEY, core(DECOM_DRY)),
      outcome: held(KEY, core(DECOM_APPLIED_CLEAN)),
      currentKey: KEY,
    });
    const noop = writeStage({
      ...QUIET,
      plan: held(KEY, core(DECOM_DRY)),
      outcome: held(KEY, core(DECOM_NOOP)),
      currentKey: KEY,
    });
    expect(applied).toBe('applied');
    expect(noop).toBe('apply-no-op');
    expect(applied).not.toBe(noop);
    // And only one of them is a write.
    expect(stageWrote(applied)).toBe(true);
    expect(stageWrote(noop)).toBe(false);
    expect(stageIsBad(noop)).toBe(true);
    expect(stageIsBad(applied)).toBe(false);
  });

  it('a dry-run payload parked in the outcome slot cannot read as a write', () => {
    // `applied: true, dry_run: true` is impossible from the backend; this asserts the
    // derive requires BOTH rather than trusting `applied` alone.
    expect(writeStage({
      ...QUIET,
      plan: null,
      outcome: held(KEY, { applied: true, dry_run: true, live: true, note: null }),
      currentKey: KEY,
    })).toBe('apply-no-op');
  });

  it('a failed plan and a failed apply are DIFFERENT stages', () => {
    const planFailed = writeStage({
      ...QUIET, plan: null, outcome: null, currentKey: KEY, planFailure: FAILURE,
    });
    const applyFailed = writeStage({
      ...QUIET,
      plan: held(KEY, core(DECOM_DRY)),
      outcome: null,
      currentKey: KEY,
      applyFailure: FAILURE,
    });
    expect(planFailed).toBe('plan-failed');
    expect(applyFailed).toBe('apply-failed');
    expect(planFailed).not.toBe(applyFailed);
    expect(stageIsBad(planFailed)).toBe(true);
    expect(stageIsBad(applyFailed)).toBe(true);
  });

  it('an apply failure outranks a plan failure and an in-flight call outranks both', () => {
    expect(writeStage({
      ...QUIET,
      plan: null, outcome: null, currentKey: KEY,
      planFailure: FAILURE, applyFailure: FAILURE,
    })).toBe('apply-failed');
    expect(writeStage({
      ...QUIET,
      plan: null, outcome: null, currentKey: KEY,
      planFailure: FAILURE, applyFailure: FAILURE, applying: true,
    })).toBe('applying');
    expect(writeStage({
      ...QUIET,
      plan: null, outcome: null, currentKey: KEY, planFailure: FAILURE, planning: true,
    })).toBe('planning');
  });

  it('an in-flight WRITE outranks an in-flight plan', () => {
    // THE FIXTURE THAT WAS MISSING. The first version of this suite tested `applying`
    // alone and `planning` alone, so swapping the two lines in the stage machine left it
    // GREEN — the exact "fixture that does not cross the branch" failure this repo keeps
    // paying for. Setting BOTH is the only input that can tell the order.
    //
    // Applying wins because a write in flight is the more consequential thing to be
    // showing: a stale "Planning…" over a live put is the one label that would make an
    // operator reach for the button again.
    expect(writeStage({
      ...QUIET,
      plan: null, outcome: null, currentKey: KEY, planning: true, applying: true,
    })).toBe('applying');
  });

  it('review requires a plan bound to the CURRENT inputs, and nothing else reaches it', () => {
    expect(writeStage({
      ...QUIET, plan: held(KEY, core(DECOM_DRY)), outcome: null, currentKey: KEY,
    })).toBe('review');
    // Same plan, inputs changed. Back to compose: the item on screen is not the item that
    // would now be written.
    expect(writeStage({
      ...QUIET, plan: held(KEY, core(DECOM_DRY)), outcome: null, currentKey: OTHER_KEY,
    })).toBe('compose');
    // A stale OUTCOME must not report a write against the new inputs either.
    expect(writeStage({
      ...QUIET,
      plan: null,
      outcome: held(KEY, core(DECOM_APPLIED_CLEAN)),
      currentKey: OTHER_KEY,
    })).toBe('compose');
    expect(writeStage({
      ...QUIET, plan: null, outcome: null, currentKey: KEY,
    })).toBe('compose');
  });

  it('every stage is classified as exactly one of wrote / bad / neither', () => {
    const all = [
      'compose', 'planning', 'plan-failed', 'review', 'applying', 'applied',
      'apply-no-op', 'apply-failed',
    ] as const;
    for (const s of all) {
      // A stage can never be both. `applied` is the only one that wrote.
      expect(stageWrote(s) && stageIsBad(s)).toBe(false);
    }
    expect(all.filter(stageWrote)).toEqual(['applied']);
    expect(all.filter(stageIsBad)).toEqual(['plan-failed', 'apply-no-op', 'apply-failed']);
  });
});

describe('the four post-apply facts are independent', () => {
  it('a retirement reports FOUR facts and a change record reports THREE', () => {
    const d = appliedFacts(DECOM_APPLIED_CLEAN, 'decommission');
    const c = appliedFacts(CHANGE_APPLIED, 'change');
    expect(d).toHaveLength(4);
    expect(c).toHaveLength(3);
    expect(d.map((f) => f.key)).toEqual([
      'record', 'audit-durable', 'audit-link', 'change-record',
    ]);
    // The change register IS the change row, so asking whether a change record was
    // written beside it would be the same question twice.
    expect(c.map((f) => f.key)).not.toContain('change-record');
  });

  it('a buffered audit row is NOT reported as a persisted one', () => {
    const clean = appliedFacts(DECOM_APPLIED_CLEAN, 'decommission');
    const degraded = appliedFacts(DECOM_APPLIED_DEGRADED, 'decommission');
    const a = clean.find((f) => f.key === 'audit-durable')!;
    const b = degraded.find((f) => f.key === 'audit-durable')!;
    expect(a.happened).toBe(true);
    expect(a.tone).toBe('recorded');
    expect(b.happened).toBe(false);
    expect(b.tone).toBe('defect');
    // Different words, not just different colours.
    expect(a.headline).not.toBe(b.headline);
    expect(b.headline).toMatch(/buffer/i);
    expect(b.detail).toMatch(/restart/i);
    // Both carry the event id: the event EXISTS in the degraded case.
    expect(a.value).toBe('evt-1');
    expect(b.value).toBe('evt-1');
  });

  it('no audit event at all is a THIRD reading, distinct from buffered', () => {
    const none = appliedFacts(
      { ...DECOM_APPLIED_CLEAN, audit_event_id: null, audit_durable: null },
      'decommission',
    ).find((f) => f.key === 'audit-durable')!;
    const buffered = appliedFacts(DECOM_APPLIED_DEGRADED, 'decommission')
      .find((f) => f.key === 'audit-durable')!;
    const persisted = appliedFacts(DECOM_APPLIED_CLEAN, 'decommission')
      .find((f) => f.key === 'audit-durable')!;
    const headlines = new Set([none.headline, buffered.headline, persisted.headline]);
    expect(headlines.size).toBe(3);
    expect(none.value).toBeNull();
    expect(none.happened).toBe(false);
  });

  it('an unreported durability is UNKNOWN, never false', () => {
    const f = appliedFacts(
      { ...DECOM_APPLIED_CLEAN, audit_durable: null },
      'decommission',
    ).find((x) => x.key === 'audit-durable')!;
    expect(f.happened).toBeNull();
    expect(f.tone).toBe('unknown');
    expect(f.headline).not.toMatch(/buffer/i);
  });

  it('a missing back-link is COSMETIC and a missing change-log entry is a DEFECT', () => {
    const facts = appliedFacts(DECOM_APPLIED_DEGRADED, 'decommission');
    const link = facts.find((f) => f.key === 'audit-link')!;
    const change = facts.find((f) => f.key === 'change-record')!;
    // Both are `false`. They are NOT the same severity, and that is the whole point.
    expect(link.happened).toBe(false);
    expect(change.happened).toBe(false);
    expect(link.tone).toBe('cosmetic');
    expect(change.tone).toBe('defect');
    expect(link.tone).not.toBe(change.tone);
    expect(link.detail).toMatch(/joinable/i);
    // The link detail names the id the audit side carries, so the claim is checkable.
    expect(link.detail).toContain('mdec-ai21.jamba-1-5-mini-v1:0');
  });

  it('a null back-link and a null change flag are UNKNOWN, never false', () => {
    const facts = appliedFacts(
      { ...DECOM_APPLIED_CLEAN, audit_linked: null, change_recorded: null },
      'decommission',
    );
    expect(facts.find((f) => f.key === 'audit-link')!.happened).toBeNull();
    expect(facts.find((f) => f.key === 'change-record')!.happened).toBeNull();
    expect(facts.find((f) => f.key === 'audit-link')!.tone).toBe('unknown');
    expect(facts.find((f) => f.key === 'change-record')!.tone).toBe('unknown');
  });

  it('an apply that wrote nothing never reports the row as recorded', () => {
    const f = appliedFacts(DECOM_NOOP, 'decommission').find((x) => x.key === 'record')!;
    expect(f.happened).toBe(false);
    expect(f.tone).toBe('defect');
    expect(f.headline).toMatch(/nothing was written/i);
  });

  it('the outcome headline is not a tick when any fact came back negative', () => {
    const clean = outcomeHeadline(appliedFacts(DECOM_APPLIED_CLEAN, 'decommission'), 'decommission');
    const bad = outcomeHeadline(appliedFacts(DECOM_APPLIED_DEGRADED, 'decommission'), 'decommission');
    expect(clean.clean).toBe(true);
    expect(bad.clean).toBe(false);
    expect(clean.headline).not.toBe(bad.headline);
    // TWO of the three negatives are defects: the missing back-link is cosmetic, and
    // counting it as a hole would overstate the finding. This assertion was WRONG first
    // time round (it expected 3) and the gate caught it.
    expect(bad.headline).toContain('2 of 4');
    expect(factDefects(appliedFacts(DECOM_APPLIED_DEGRADED, 'decommission'))).toBe(2);
    expect(factDefects(appliedFacts(DECOM_APPLIED_CLEAN, 'decommission'))).toBe(0);
    // An unreported fact is also not a clean result.
    const unknown = outcomeHeadline(
      appliedFacts({ ...DECOM_APPLIED_CLEAN, audit_linked: null }, 'decommission'),
      'decommission',
    );
    expect(unknown.clean).toBe(false);
    expect(unknown.headline).not.toBe(clean.headline);
    expect(unknown.headline).not.toBe(bad.headline);
  });

  it('a write whose ONLY negative is cosmetic is still not reported as all-positive', () => {
    // THE ARM THE FIRST VERSION OF THIS GATE GOT WRONG, and the reason the gate exists:
    // the only false fact here is the audit back-link, which has no consequence for the
    // record — so there are zero defects and zero unknowns, and a headline keyed on those
    // two counts alone would have printed "every follow-on fact came back positive" over
    // a fact that came back FALSE.
    const facts = appliedFacts({ ...DECOM_APPLIED_CLEAN, audit_linked: false }, 'decommission');
    expect(factDefects(facts)).toBe(0);
    expect(facts.filter((f) => f.tone === 'unknown')).toHaveLength(0);
    expect(facts.find((f) => f.key === 'audit-link')!.happened).toBe(false);
    const o = outcomeHeadline(facts, 'decommission');
    expect(o.clean).toBe(false);
    expect(o.headline).not.toMatch(/every follow-on fact came back positive/);
    expect(o.headline).toContain('1 of 4');
    // ...and it is a WEAKER sentence than the two-defect one, not the same.
    const worse = outcomeHeadline(
      appliedFacts(DECOM_APPLIED_DEGRADED, 'decommission'), 'decommission',
    );
    expect(o.headline).not.toBe(worse.headline);
  });
});

describe('the destination is never a half address', () => {
  it('names the table AND the region when both are known', () => {
    const d = destination(DECOM_PLAN);
    expect(d.configured).toBe(true);
    expect(d.headline).toContain('fsi-control-plane-approval-requests');
    expect(d.headline).toContain('us-east-2');
  });

  it('a missing region does NOT leave the table name on screen as an address', () => {
    const d = destination({ ...DECOM_PLAN, table_region: null });
    expect(d.configured).toBe(false);
    // THE PROPERTY: half an address must not render as an address.
    expect(d.headline).not.toContain('fsi-control-plane-approval-requests');
    expect(d.headline).toMatch(/nothing can be written/i);
  });

  it('a missing table is the same finding', () => {
    const d = destination({ ...DECOM_PLAN, table_name: null });
    expect(d.configured).toBe(false);
    expect(d.headline).not.toContain('us-east-2');
  });

  it('an empty string is not a table name', () => {
    expect(destination({ table_name: '   ', table_region: 'us-east-2' }).configured).toBe(false);
  });
});

describe('the two regions are kept apart', () => {
  it('the measured plan has a DIFFERENT write region and observed region', () => {
    const r = regionSplit(DECOM_PLAN);
    expect(r.writeRegion).toBe('us-east-2');
    expect(r.observedRegion).toBe('us-east-1');
    expect(r.differ).toBe(true);
    expect(r.headline).toContain('us-east-2');
    expect(r.headline).toContain('us-east-1');
    expect(r.detail).toMatch(/not interchangeable/i);
  });

  it('one region is reported as one region, not as a disagreement', () => {
    const r = regionSplit({
      table_region: 'us-east-1',
      item: { ...DECOM_ITEM, decided_in_region: 'us-east-1' },
    });
    expect(r.differ).toBe(false);
    expect(r.headline).not.toBe(regionSplit(DECOM_PLAN).headline);
  });

  it('an item with no decided_in_region reports the observed region as UNKNOWN', () => {
    const r = regionSplit({ table_region: 'us-east-2', item: { request_id: 'x' } });
    expect(r.observedRegion).toBeNull();
    expect(r.differ).toBe(false);
    expect(r.detail).toMatch(/NOT recorded/);
  });
});

describe('the item is shown whole, nested fields and all', () => {
  it('flattens the real item to its 26 leaves, not its 19 top-level keys', () => {
    const rows = itemRows(DECOM_ITEM);
    expect(Object.keys(DECOM_ITEM)).toHaveLength(19);
    expect(rows).toHaveLength(26);
    const paths = rows.map((r) => r.path);
    // The nested object and the list element both keep their position.
    expect(paths).toContain('observed_at_decision.in_use');
    expect(paths).toContain('observed_at_decision.invocations');
    expect(paths).toContain('decisions[0].outcome');
  });

  it('a null in the item renders as the word, never as blank and never as zero', () => {
    const row = itemRows(DECOM_ITEM).find((r) => r.path === 'observed_at_decision.invocations')!;
    expect(row.isNull).toBe(true);
    expect(row.value).toBe('null');
    expect(row.value).not.toBe('0');
  });

  it('an empty string is distinguishable from a missing field', () => {
    const row = itemRows(DECOM_ITEM).find((r) => r.path === 'audit_event_id')!;
    expect(row.isNull).toBe(false);
    expect(row.value).toBe('(empty string)');
  });

  it('the 8 deferred fields keep their rows and carry the flag', () => {
    const rows = itemRows(DECOM_ITEM);
    expect(deferredCount(rows)).toBe(8);
    const deferredPaths = rows.filter((r) => r.deferred).map((r) => r.path);
    // Including the ones inside the nested object and the list.
    expect(deferredPaths).toContain('decided_by');
    expect(deferredPaths).toContain('observed_at_decision.observed_at');
    expect(deferredPaths).toContain('decisions[0].at');
    // And a real value is NOT flagged.
    expect(rows.find((r) => r.path === 'resource_id')!.deferred).toBe(false);
  });

  it('a Decimal that arrives as a string still renders, and is not confused for a number', () => {
    const rows = itemRows(CHANGE_PLAN.item);
    const floor = rows.find((r) => r.path === 'before.quality_floor')!;
    expect(floor.value).toBe('0.95');
    expect(floor.isNull).toBe(false);
  });

  it('no item means no rows and no bytes, which is a configuration finding', () => {
    expect(itemRows(null)).toEqual([]);
    expect(itemBytes(null)).toBeNull();
    expect(itemBytes(DECOM_ITEM)).toContain('"request_id"');
  });
});

describe('blocking and warning are not the same thing', () => {
  it('the measured change plan warns twice and blocks nothing', () => {
    const i = planIssues(CHANGE_PLAN);
    expect(i.blocked).toBe(false);
    expect(i.warnings).toHaveLength(2);
    expect(i.headline).toContain('2 warning');
  });

  it('a blocking condition says the write is impossible, not discouraged', () => {
    const i = planIssues({
      ...DECOM_PLAN,
      blocking: ['APPROVAL_REQUESTS_TABLE_NAME is unset, so no decision can be RECORDED.'],
    });
    expect(i.blocked).toBe(true);
    expect(i.headline).toMatch(/impossible/i);
    expect(i.headline).not.toBe(planIssues(CHANGE_PLAN).headline);
  });

  it('an unmeasured context is its own headline, not an all-clear', () => {
    const i = planIssues({ ...DECOM_PLAN, context_measured: false });
    expect(i.blocked).toBe(false);
    expect(i.headline).toMatch(/did not answer/i);
    expect(i.headline).not.toMatch(/Nothing blocks/);
    // And the clean case does say so.
    expect(planIssues(DECOM_PLAN).headline).toMatch(/Nothing blocks/);
  });
});

describe('the apply gate cannot be satisfied without a plan for these inputs', () => {
  const okPlan = held(KEY, DECOM_DRY);

  it('allows the write on the full happy path', () => {
    const g = applyGate({
      plan: okPlan, outcome: null, currentKey: KEY,
      confirmed: true, roleLevel: OPERATOR_ROLE_LEVEL, inFlight: false,
    });
    expect(g.allowed).toBe(true);
    expect(g.blockers).toEqual([]);
    expect(g.reason).toBeNull();
  });

  it('refuses with no plan, whatever the role and the confirmation say', () => {
    const g = applyGate({
      plan: null, outcome: null, currentKey: KEY,
      confirmed: true, roleLevel: 2, inFlight: false,
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('no-plan');
    expect(g.reason).toMatch(/Plan first/);
  });

  it('refuses a plan bound to different inputs', () => {
    const g = applyGate({
      plan: okPlan, outcome: null, currentKey: OTHER_KEY,
      confirmed: true, roleLevel: OPERATOR_ROLE_LEVEL, inFlight: false,
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('plan-stale');
  });

  it('refuses a blocked plan, a plan with no destination, and a zero-write plan', () => {
    const blocked = applyGate({
      plan: held(KEY, { ...DECOM_DRY, plan: { ...DECOM_PLAN, blocking: ['nope'] } }),
      outcome: null, currentKey: KEY, confirmed: true,
      roleLevel: OPERATOR_ROLE_LEVEL, inFlight: false,
    });
    expect(blocked.blockers).toContain('plan-blocked');
    const noDest = applyGate({
      plan: held(KEY, { ...DECOM_DRY, plan: { ...DECOM_PLAN, table_region: null } }),
      outcome: null, currentKey: KEY, confirmed: true,
      roleLevel: OPERATOR_ROLE_LEVEL, inFlight: false,
    });
    expect(noDest.blockers).toContain('no-destination');
    const noWrites = applyGate({
      plan: held(KEY, { ...DECOM_DRY, plan: { ...DECOM_PLAN, writes: 0 } }),
      outcome: null, currentKey: KEY, confirmed: true,
      roleLevel: OPERATOR_ROLE_LEVEL, inFlight: false,
    });
    expect(noWrites.blockers).toContain('nothing-to-write');
    for (const g of [blocked, noDest, noWrites]) expect(g.allowed).toBe(false);
  });

  it('refuses an unconfirmed write, and a VIEWER, and an UNKNOWN role', () => {
    expect(applyGate({
      plan: okPlan, outcome: null, currentKey: KEY,
      confirmed: false, roleLevel: OPERATOR_ROLE_LEVEL, inFlight: false,
    }).blockers).toContain('not-confirmed');
    expect(applyGate({
      plan: okPlan, outcome: null, currentKey: KEY,
      confirmed: true, roleLevel: 0, inFlight: false,
    }).blockers).toContain('role-insufficient');
    const unknownRole = applyGate({
      plan: okPlan, outcome: null, currentKey: KEY,
      confirmed: true, roleLevel: null, inFlight: false,
    });
    expect(unknownRole.blockers).toContain('role-unknown');
    // UNKNOWN is NOT the same finding as a refusal, and not the same sentence.
    expect(unknownRole.reason).toMatch(/UNKNOWN is not permission/);
  });

  it('closes the control once the write has run for these inputs', () => {
    const g = applyGate({
      plan: okPlan,
      outcome: held(KEY, core(DECOM_APPLIED_CLEAN)),
      currentKey: KEY, confirmed: true,
      roleLevel: OPERATOR_ROLE_LEVEL, inFlight: false,
    });
    expect(g.allowed).toBe(false);
    expect(g.blockers).toContain('already-applied');
    // ...and the reason says a retry WOULD have been safe, which is the operator question.
    expect(g.reason).toMatch(/deterministic/);
  });

  it('reports every blocker, not just the first', () => {
    const g = applyGate({
      plan: null, outcome: null, currentKey: KEY,
      confirmed: false, roleLevel: null, inFlight: true,
    });
    expect(g.blockers).toEqual(
      expect.arrayContaining(['role-unknown', 'no-plan', 'not-confirmed', 'in-flight']),
    );
  });
});

describe('the plan gate mirrors the OPERATOR requirement on the dry run', () => {
  it('refuses a VIEWER a free plan, because the endpoint does', () => {
    expect(planGate({ roleLevel: 0, modelId: 'm', reason: 'a'.repeat(20), inFlight: false }).allowed)
      .toBe(false);
    expect(planGate({ roleLevel: 1, modelId: 'm', reason: 'a'.repeat(20), inFlight: false }).allowed)
      .toBe(true);
  });

  it('refuses an UNKNOWN role differently from a VIEWER', () => {
    const unknown = planGate({ roleLevel: null, modelId: 'm', reason: 'a'.repeat(20), inFlight: false });
    const viewer = planGate({ roleLevel: 0, modelId: 'm', reason: 'a'.repeat(20), inFlight: false });
    expect(unknown.blockers).toContain('role-unknown');
    expect(viewer.blockers).toContain('role-insufficient');
    expect(unknown.reason).not.toBe(viewer.reason);
  });

  it('refuses an empty model and a short reason', () => {
    expect(planGate({ roleLevel: 1, modelId: '  ', reason: 'a'.repeat(20), inFlight: false }).blockers)
      .toContain('no-model');
    expect(planGate({ roleLevel: 1, modelId: 'm', reason: 'short', inFlight: false }).blockers)
      .toContain('reason-too-short');
  });
});

describe('confirmation is the model id, typed back', () => {
  const id = 'ai21.jamba-1-5-mini-v1:0';

  it('accepts the exact id and tolerates surrounding whitespace', () => {
    expect(confirmSatisfied(id, id)).toBe(true);
    expect(confirmSatisfied(`  ${id} `, id)).toBe(true);
  });

  it('refuses a different model, a prefix, and the wrong case', () => {
    expect(confirmSatisfied('ai21.jamba-1-5-large-v1:0', id)).toBe(false);
    expect(confirmSatisfied('ai21.jamba', id)).toBe(false);
    expect(confirmSatisfied(id.toUpperCase(), id)).toBe(false);
  });

  it('is never satisfied when there is no model selected', () => {
    expect(confirmSatisfied('', '')).toBe(false);
    expect(confirmSatisfied('  ', '  ')).toBe(false);
    // The prompt says so rather than asking for an empty string.
    expect(confirmSatisfied('anything', '')).toBe(false);
  });
});

describe('the request key binds a plan to every field that changes the write', () => {
  const dBody = {
    model_id: 'ai21.jamba-1-5-mini-v1:0',
    reason: 'superseded by a cheaper model',
    successor_model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
  };
  const cBody = {
    model_id: 'anthropic.claude-sonnet-4-0-20250514-v1:0',
    change_type: 'migrated',
    reason: 'moved the research workload',
    occurred_at: null as string | null,
    successor_model_id: null as string | null,
    rollback_to: null as string | null,
    justified_by_job: null as string | null,
  };

  it('every field of a retirement request moves the key', () => {
    const base = decommissionKey(dBody);
    expect(decommissionKey({ ...dBody, model_id: 'other' })).not.toBe(base);
    expect(decommissionKey({ ...dBody, reason: 'a different reason entirely' })).not.toBe(base);
    expect(decommissionKey({ ...dBody, successor_model_id: null })).not.toBe(base);
    // Stable for the same inputs, or a plan would be stale the instant it returned.
    expect(decommissionKey({ ...dBody })).toBe(base);
    // Whitespace around the reason is not a different decision.
    expect(decommissionKey({ ...dBody, reason: `  ${dBody.reason}  ` })).toBe(base);
  });

  it('every field of a change request moves the key, INCLUDING occurred_at', () => {
    const base = changeKey(cBody);
    // `occurred_at` is part of the BACKEND idempotency key: two migrations of one model at
    // different times are two rows. A client key that ignored it would let a plan for one
    // instant authorise a write at another.
    expect(changeKey({ ...cBody, occurred_at: '2026-10-01T09:30:00.000Z' })).not.toBe(base);
    expect(changeKey({ ...cBody, change_type: 'routing_changed' })).not.toBe(base);
    expect(changeKey({ ...cBody, successor_model_id: 'x' })).not.toBe(base);
    expect(changeKey({ ...cBody, rollback_to: 'x' })).not.toBe(base);
    expect(changeKey({ ...cBody, justified_by_job: 'x' })).not.toBe(base);
    expect(changeKey({ ...cBody })).toBe(base);
  });

  it('the two namespaces cannot collide', () => {
    // A retirement plan must never be able to vouch for a change write, or the reverse.
    expect(decommissionKey({ model_id: 'm', reason: 'r' }))
      .not.toBe(changeKey({ model_id: 'm', change_type: 'migrated', reason: 'r' }));
  });
});

describe('the reason is validated client-side against the backend bound', () => {
  it('mirrors the 12-character floor exactly', () => {
    expect(REASON_MIN_CHARS).toBe(12);
    expect(reasonState('a'.repeat(REASON_MIN_CHARS - 1)).ok).toBe(false);
    expect(reasonState('a'.repeat(REASON_MIN_CHARS)).ok).toBe(true);
    // Stripped, which is what the backend counts.
    expect(reasonState(`   ${'a'.repeat(REASON_MIN_CHARS)}   `).chars).toBe(REASON_MIN_CHARS);
    expect(reasonState(`${' '.repeat(40)}`).ok).toBe(false);
  });

  it('an empty reason and a short one say different things', () => {
    expect(reasonState('').message).not.toBe(reasonState('short').message);
    expect(reasonState('').message).toMatch(/required/i);
  });

  it('refuses an over-long reason too', () => {
    expect(reasonState('a'.repeat(2001)).ok).toBe(false);
  });
});

describe('occurred_at is converted, not guessed', () => {
  it('blank means now, and says why that matters for the key', () => {
    const o = occurredAtIso('');
    expect(o.iso).toBeNull();
    expect(o.invalid).toBe(false);
    expect(o.message).toMatch(/idempotency key/);
  });

  it('a value that is not a date sends nothing and says so', () => {
    const o = occurredAtIso('yesterday-ish');
    expect(o.iso).toBeNull();
    expect(o.invalid).toBe(true);
  });

  it('a real local value round-trips to the same instant in UTC', () => {
    const local = '2026-10-01T09:30';
    const o = occurredAtIso(local);
    expect(o.invalid).toBe(false);
    expect(o.iso).not.toBeNull();
    expect(o.iso!.endsWith('Z')).toBe(true);
    // Timezone-independent: the instant is preserved, whatever the host offset.
    expect(new Date(o.iso!).getTime()).toBe(new Date(local).getTime());
  });
});

describe('the live context never renders a null as a number', () => {
  it('reports the measured negative and the unread count differently', () => {
    const rows = decommissionContextRows(DECOM_PLAN);
    const inUse = rows.find((r) => r.label === 'In production use')!;
    const invocations = rows.find((r) => r.label === 'Invocations')!;
    // `in_use: false` from a read that ANSWERED is a measured negative.
    expect(inUse.measured).toBe(true);
    expect(inUse.value).toBe('no');
    // `invocations: null` from the SAME response is UNKNOWN. Not zero.
    expect(invocations.measured).toBe(false);
    expect(invocations.value).toBe(NOT_MEASURED);
    expect(invocations.value).not.toBe('0');
    // The denominator travels with it even when the number is absent.
    expect(invocations.hint).toContain('720');
  });

  it('in production use reads as a warning when the read says yes', () => {
    const rows = decommissionContextRows({ ...DECOM_PLAN, in_use: true, invocations: 161 });
    const inUse = rows.find((r) => r.label === 'In production use')!;
    expect(inUse.value).toMatch(/YES/);
    expect(inUse.hint).toMatch(/does not stop the traffic/);
    const invocations = rows.find((r) => r.label === 'Invocations')!;
    expect(invocations.value).toBe('161 over the last 720 hours');
  });

  it('an unmeasured context makes production use UNKNOWN, not unused', () => {
    const rows = decommissionContextRows({ ...DECOM_PLAN, context_measured: false });
    const inUse = rows.find((r) => r.label === 'In production use')!;
    expect(inUse.measured).toBe(false);
    expect(inUse.value).toBe(NOT_MEASURED);
    expect(inUse.hint).toMatch(/NOT known to be unused/);
    // And there is no invocation row claiming a count.
    expect(rows.find((r) => r.label === 'Invocations')).toBeUndefined();
  });

  it('a null in_catalog is UNKNOWN and a false one is a measured withdrawal', () => {
    const unread = decommissionContextRows({ ...DECOM_PLAN, in_catalog: null })
      .find((r) => r.label === 'Still in the AWS catalog')!;
    const withdrawn = decommissionContextRows({ ...DECOM_PLAN, in_catalog: false })
      .find((r) => r.label === 'Still in the AWS catalog')!;
    expect(unread.measured).toBe(false);
    expect(withdrawn.measured).toBe(true);
    expect(withdrawn.value).toBe('no');
    expect(unread.value).not.toBe(withdrawn.value);
  });

  it('the sunset date is named as endOfLifeTime, not legacyTime', () => {
    const row = decommissionContextRows(DECOM_PLAN).find((r) => r.label === 'Stops serving on')!;
    expect(row.value).toBe('2026-11-26T08:00:00+00:00');
    expect(row.hint).toContain('endOfLifeTime');
    expect(row.hint).toMatch(/181 to 185 days/);
  });
});

describe('the pre-change snapshot never fabricates a score', () => {
  it('a null safety mean is UNKNOWN, and zero would be the BEST value', () => {
    const rows = snapshotRows(CHANGE_BEFORE);
    const safety = rows.find((r) => r.label === 'Safety mean')!;
    expect(safety.measured).toBe(false);
    expect(safety.value).toBe(NOT_MEASURED);
    expect(safety.value).not.toBe('0');
    expect(safety.hint).toMatch(/INVERTED/);
  });

  it('a measured zero invocation count IS rendered as zero', () => {
    const rows = snapshotRows(CHANGE_BEFORE);
    const inv = rows.find((r) => r.label === 'Invocations')!;
    expect(inv.measured).toBe(true);
    expect(inv.value).toBe('0');
    expect(inv.hint).toContain('720');
  });

  it('an unmeasured snapshot is ONE row, not a set of negatives', () => {
    const rows = snapshotRows({ ...CHANGE_BEFORE, measured: false });
    expect(rows).toHaveLength(1);
    expect(rows[0].measured).toBe(false);
    expect(rows[0].hint).toMatch(/Not a set of negatives/);
    // ...and it is a different finding from no snapshot at all.
    expect(snapshotRows(null)[0].value).not.toBe(rows[0].value);
  });

  it('a false approved from a store that answered is rendered as no, not unknown', () => {
    const approved = snapshotRows(CHANGE_BEFORE).find((r) => r.label === 'Approved')!;
    expect(approved.measured).toBe(true);
    expect(approved.value).toBe('no');
    const unread = snapshotRows({ ...CHANGE_BEFORE, approved: null })
      .find((r) => r.label === 'Approved')!;
    expect(unread.measured).toBe(false);
    expect(unread.value).not.toBe(approved.value);
  });
});

describe('the successor verdict is reused from the register, not reimplemented', () => {
  it('maps all four verdicts onto the register tri-state', () => {
    expect(verdictToTriState('verified')).toBe(true);
    expect(verdictToTriState('failed')).toBe(false);
    expect(verdictToTriState('unknown')).toBeNull();
    expect(verdictToTriState('no_successor')).toBeNull();
    expect(verdictToTriState(null)).toBeNull();
    expect(verdictToTriState(undefined)).toBeNull();
  });

  it('the measured FAILED verdict reaches the register view as `false`', () => {
    const input = successorViewInput(SUCCESSOR_FAILED);
    expect(input.successor_verified).toBe(false);
    expect(input.successor_model_id).toBe('anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(input.successor_verification).toBe(SUCCESSOR_FAILED);
  });

  it('no verification at all is NOT the same as no successor', () => {
    const none = successorViewInput(null);
    expect(none.successor_model_id).toBeNull();
    expect(none.successor_verified).toBeNull();
    const unresolved = successorViewInput({ ...SUCCESSOR_FAILED, verdict: 'unknown' });
    expect(unresolved.successor_model_id).not.toBeNull();
    expect(unresolved.successor_verified).toBeNull();
  });
});

describe('four of six change types, and the partition is derived', () => {
  it('the manual and auto sets partition the register closed union', () => {
    expect(MANUAL_CHANGE_TYPES).toHaveLength(4);
    expect(AUTO_WRITTEN_CHANGE_TYPES).toHaveLength(2);
    const union = new Set<string>([...MANUAL_CHANGE_TYPES, ...AUTO_WRITTEN_CHANGE_TYPES]);
    expect(union).toEqual(new Set<string>(CHANGE_TYPES));
    expect(union.size).toBe(CHANGE_TYPES.length);
    // Disjoint, which a derived complement guarantees and two hand-typed lists do not.
    for (const t of MANUAL_CHANGE_TYPES) {
      expect(AUTO_WRITTEN_CHANGE_TYPES).not.toContain(t);
    }
  });

  it('approved and decommissioned are the two the endpoint refuses', () => {
    expect(AUTO_WRITTEN_CHANGE_TYPES).toContain('approved');
    expect(AUTO_WRITTEN_CHANGE_TYPES).toContain('decommissioned');
  });

  it('every offered option has a label, a meaning and a decider', () => {
    expect(CHANGE_TYPE_OPTIONS.map((o) => o.id)).toEqual([...MANUAL_CHANGE_TYPES]);
    for (const o of CHANGE_TYPE_OPTIONS) {
      expect(o.label.length).toBeGreaterThan(8);
      expect(o.meaning.length).toBeGreaterThan(40);
      // A label an operator reads must not be the enum token.
      expect(o.label).not.toBe(o.id);
    }
    // Exactly one of the four is AWS's decision, and it is the end-of-life one.
    const aws = CHANGE_TYPE_OPTIONS.filter((o) => o.decidedBy === 'aws');
    expect(aws.map((o) => o.id)).toEqual(['aws_end_of_life']);
  });
});

describe('a plan failure, an apply failure and a no-op read differently', () => {
  it('the three headlines are three different sentences', () => {
    const p = planFailureView(FAILURE, 'decommission').headline;
    const a = applyFailureView(FAILURE, 'decommission', 'mdec-x').headline;
    const n = noOpView(core(DECOM_NOOP), 'decommission').headline;
    expect(new Set([p, a, n]).size).toBe(3);
  });

  it('a failed plan states that nothing was written and nothing could have been', () => {
    const v = planFailureView(FAILURE, 'decommission');
    expect(v.advice).toMatch(/NOTHING WAS WRITTEN/);
    expect(v.advice).toMatch(/neither flag/);
  });

  it('a failed apply states the row may have landed and names the deterministic key', () => {
    const v = applyFailureView(TIMEOUT, 'decommission', 'mdec-ai21.jamba-1-5-mini-v1:0');
    expect(v.advice).toMatch(/MAY HAVE LANDED/);
    expect(v.advice).toContain('mdec-ai21.jamba-1-5-mini-v1:0');
    expect(v.advice).toMatch(/Retrying is SAFE/);
    // A client timeout is NOT the same advice as a 403, which wrote nothing for certain.
    const refused = applyFailureView(
      { kind: 'forbidden', message: 'no', detail: null }, 'decommission', 'mdec-x',
    );
    expect(refused.advice).not.toBe(v.advice);
    expect(refused.advice).toMatch(/REFUSED/);
  });

  it('a no-op quotes the backend note rather than classifying it', () => {
    const v = noOpView(
      { applied: false, dry_run: false, live: true, note: DECOM_NOOP.note }, 'decommission',
    );
    expect(v.note).toBe(DECOM_NOOP.note);
    expect(v.advice).toMatch(/neither a success nor a failure/i);
    // A missing note is reported as missing, not as the empty string.
    expect(noOpView({ applied: false, dry_run: false, live: true, note: null }, 'change').note)
      .toMatch(/carried no note/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// Source gates — the mounts, the flags, and the rule that a URL may never ACT
// ═══════════════════════════════════════════════════════════════════════════════════════

/** The body of one method of an api object literal in client.ts, by name. */
function clientMethod(objectName: string, method: string): string {
  const start = CLIENT.indexOf(`export const ${objectName} = {`);
  expect(start).toBeGreaterThan(-1);
  const obj = CLIENT.slice(start, CLIENT.indexOf('\n};', start));
  const mStart = obj.indexOf(`  ${method}: async`);
  expect(mStart).toBeGreaterThan(-1);
  // Up to the next top-level method, or the end of the object.
  const rest = obj.slice(mStart + 4);
  const next = rest.search(/\n {2}[a-zA-Z_]+: async/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe('the client sends both flags together, or neither', () => {
  for (const [obj, name] of [
    ['governModelDecommissionApi', 'decommission'],
    ['governModelChangesApi', 'change'],
  ] as const) {
    it(`${name}: the plan arm sends no query parameters at all`, () => {
      const body = clientMethod(obj, 'plan');
      expect(body).toContain('/api/v1/govern/models/');
      // THE PROPERTY: a plan call cannot acquire a flag.
      expect(body).not.toContain('apply');
      expect(body).not.toContain('confirm');
      expect(body).not.toContain('params');
    });

    it(`${name}: the apply arm sets apply AND confirm in one object`, () => {
      const body = clientMethod(obj, 'apply');
      expect(body).toMatch(/params:\s*\{\s*apply:\s*true,\s*confirm:\s*true\s*\}/);
      // Exactly one params object, so there is no second shape that omits confirm.
      expect(body.split('params:').length - 1).toBe(1);
    });
  }
});

describe('a URL may PRESELECT, a URL may never ACT', () => {
  for (const [name, src] of [
    ['ModelDecommissionDrawer', DECOM_DRAWER],
    ['RecordModelChangeDrawer', CHANGE_DRAWER],
    ['WritePlanReview', REVIEW],
  ] as const) {
    it(`${name} reads no search parameter, hash or location`, () => {
      for (const forbidden of [
        'useSearchParams', 'searchParams', 'URLSearchParams',
        'location.search', 'location.hash', 'window.location',
      ]) {
        expect(src).not.toContain(forbidden);
      }
    });
  }

  it('the drawers open from local state set by a click, not from a prop that acts', () => {
    // `open` arrives as a boolean prop; the OWNERS set it from onClick and nothing else.
    expect(DOSSIER).toMatch(/onClick=\{\(\) => setRetireOpen\(true\)\}/);
    expect(DOSSIER).toMatch(/open=\{retireOpen\}/);
    expect(TIMELINE).toMatch(/onClick=\{\(\) => setRecordOpen\(true\)\}/);
    expect(TIMELINE).toMatch(/open=\{recordOpen\}/);
    // Neither owner derives that state from a URL.
    expect(DOSSIER).not.toMatch(/setRetireOpen\(\s*(?!false|true)/);
    // EXACTLY ONE act affordance per surface. Two buttons opening the same drawer is how
    // a write path acquires a second entry point that nobody reviews.
    expect(DOSSIER.split('setRetireOpen(true)').length - 1).toBe(1);
    expect(TIMELINE.split('setRecordOpen(true)').length - 1).toBe(1);
  });

  it('the write call sites are guarded by the apply gate and nothing else', () => {
    for (const [name, src] of [
      ['decommission', DECOM_DRAWER], ['change', CHANGE_DRAWER],
    ] as const) {
      // One apply call site per drawer.
      expect(src.split('Api.apply(').length - 1, name).toBe(1);
      // ...inside a callback whose first statement is the gate check.
      expect(src, name).toMatch(/const runApply = useCallback\(\(\) => \{\s*if \(!aGate\.allowed\) return;/);
    }
  });
});

describe('the actions are mounted where a model is inspected and where history is read', () => {
  it('the dossier mounts the retirement drawer exactly once', () => {
    expect(DOSSIER.split('<ModelDecommissionDrawer').length - 1).toBe(1);
    expect(DOSSIER).toContain("import ModelDecommissionDrawer from '../writes/ModelDecommissionDrawer'");
    // Subject is the canonical id from the dossier identity, not a free-text field.
    expect(DOSSIER).toMatch(/modelId=\{identity!\.modelId\}/);
  });

  it('the change register mounts the record drawer exactly once', () => {
    expect(TIMELINE.split('<RecordModelChangeDrawer').length - 1).toBe(1);
    expect(TIMELINE).toContain("import RecordModelChangeDrawer from '../writes/RecordModelChangeDrawer'");
  });

  it('both surfaces refresh their own read after a write, and only then', () => {
    // The dossier re-reads the spine, drift and dependencies.
    expect(DOSSIER).toMatch(/onApplied=\{loop\.reload\}/);
    expect(LOOP_HOOK).toContain('reload: () => void');
    expect(LOOP_HOOK).toMatch(/const reload = useCallback\(/);
    // The register re-reads its own log, and the read effect depends on the nonce.
    expect(TIMELINE).toMatch(/onApplied=\{\(\) => setReloadNonce\(\(n\) => n \+ 1\)\}/);
    expect(TIMELINE).toMatch(/\}, \[reloadNonce\]\)/);
    // THE CONDITION, in both drawers: only a write that landed refreshes anything.
    for (const [name, src] of [
      ['decommission', DECOM_DRAWER], ['change', CHANGE_DRAWER],
    ] as const) {
      expect(src, name).toMatch(/settled\.payload\.applied === true && onApplied/);
      // ...and never on truthiness, which `applied: false` would not satisfy anyway but
      // `dry_run` would.
      expect(src, name).not.toMatch(/if \(onApplied\) onApplied\(\)/);
    }
  });

  it('the confirm control exists on exactly two stages, and a block removes it', () => {
    // `review` is the normal path. `apply-failed` is the retry, which has to exist because
    // the failure advice directly above it says a retry is safe. NOTHING ELSE reaches it:
    // not compose, not planning, not applying, not applied, not apply-no-op.
    expect(REVIEW).toMatch(/\(stage === 'review' \|\| stage === 'apply-failed'\) && !issues\.blocked/);
    // One apply button, and its onClick is the injected callback.
    expect(REVIEW.split('onClick={onApply}').length - 1).toBe(1);
    // The four outcome arms each have their own branch, so none can render the other.
    expect(REVIEW).toMatch(/stage === 'applied'/);
    expect(REVIEW).toMatch(/stage === 'apply-no-op'/);
    expect(REVIEW).toMatch(/stage === 'apply-failed' && applyFailure !== null/);
    expect(REVIEW).toMatch(/stage === 'plan-failed' && planFailure !== null/);
  });

  it('the destination comes before the confirm control, and the outcome before the retry', () => {
    // Not a layout assertion: it is the order the reader meets them in, and the point of
    // the whole surface is that consent comes after the address — and that on a failure
    // the failure is read before the control that acts on it.
    const destAt = REVIEW.indexOf('This write goes to');
    const outcomeAt = REVIEW.indexOf("{stage === 'applied' && result !== null");
    const confirmAt = REVIEW.indexOf("(stage === 'review' || stage === 'apply-failed') && !issues.blocked");
    expect(destAt).toBeGreaterThan(-1);
    expect(outcomeAt).toBeGreaterThan(destAt);
    expect(confirmAt).toBeGreaterThan(outcomeAt);
  });

  it('the retry label and heading differ from the first-attempt ones', () => {
    // A retry that reads identically to a first attempt is how an operator loses track of
    // whether anything has already been sent.
    expect(REVIEW).toContain("stage === 'apply-failed'\n                  ? 'Retry the write");
    expect(REVIEW).toMatch(/\$\{applyLabel\} \(retry\)/);
  });
});

describe('an inventory ROW may only act when its id came from the canonical read', () => {
  /**
   * THE DEFECT THIS GATE EXISTS FOR, and it is specific to a LIST.
   *
   * `ModelRegistry` builds rows from two arms. When the onboarding read answers, `id` is a
   * canonical backend model id and `isLive` is true. When it FAILS, the table falls back to
   * the illustrative `MODELS` register under a Demo badge with `isLive: false` — and those
   * are mock ids. A write there records an APPEND-ONLY decision, with an actor and a date,
   * against a model the account does not have, and `NO_UNDO` says there is no reinstate
   * path. The row would stand forever.
   *
   * Same class as the approval picker's display-name match, fixed 2026-11-04, which
   * resolved `amazon.nova-pro-v1:0:300k` to `amazon.nova-pro-v1:0` and would have recorded
   * a decision against a different variant.
   */
  it('a canonical row may act', () => {
    const g = rowActGate({ id: 'anthropic.claude-haiku-4-5', isLive: true });
    expect(g.canAct).toBe(true);
    expect(g.reason).toBeNull();
  });

  it('a FALLBACK row may not, and says why', () => {
    const g = rowActGate({ id: 'gpt-4-turbo-mock', isLive: false });
    expect(g.canAct).toBe(false);
    expect(g.reason).toBeTruthy();
    expect(g.reason).toContain('illustrative register');
    expect(g.reason).toContain('append-only');
  });

  it('an empty id may not act either, with a DIFFERENT reason', () => {
    const g = rowActGate({ id: '   ', isLive: true });
    expect(g.canAct).toBe(false);
    expect(g.reason).toContain('no model id');
    // The two blocked arms must not share a sentence: one is a failed read, the other a
    // malformed row, and they are fixed in different places.
    expect(g.reason).not.toContain('illustrative register');
  });

  it('the registry gates its row acts on that function, not on a local ternary', () => {
    const src = codeOnly(read(GOVERN, 'ModelRegistry.tsx'));
    expect(src).toContain('rowActGate(row)');
    expect(src).toContain('if (!gate.canAct)');
    // The blocked row explains itself rather than rendering an empty cell, which a reader
    // would read as "nothing to do here".
    expect(src).toContain('title={gate.reason ?? \'\'}');
  });

  it('the registry REUSES both drawers rather than reimplementing either', () => {
    const src = codeOnly(read(GOVERN, 'ModelRegistry.tsx'));
    expect(src).toContain("import ModelDecommissionDrawer from './writes/ModelDecommissionDrawer'");
    expect(src).toContain("import RecordModelChangeDrawer from './writes/RecordModelChangeDrawer'");
    expect(src).toContain('<ModelDecommissionDrawer');
    expect(src).toContain('<RecordModelChangeDrawer');
    // And it issues no write of its own: every act goes through a drawer.
    expect(src).not.toContain('governModelDecommissionApi');
    expect(src).not.toContain('governModelChangesApi.record');
  });

  it('a row click and an act click are separate, so acting does not also open the detail', () => {
    const src = codeOnly(read(GOVERN, 'ModelRegistry.tsx'));
    // The row itself is a button (`rowButtonProps`), so without stopPropagation every act
    // would open an unrelated panel behind the drawer. Counted: BOTH buttons need it.
    expect(src.match(/e\.stopPropagation\(\);/g) ?? []).toHaveLength(2);
  });

  it('the table is re-read only when a write actually landed', () => {
    const src = codeOnly(read(GOVERN, 'ModelRegistry.tsx'));
    // `onApplied` is the drawer's applied-only callback - `WritePlanReview` fires it on
    // `applied === true` and not on an already-recorded no-op, asserted earlier in this
    // file. So the nonce is a consequence signal, never a refresh timer.
    expect(src.match(/onApplied=\{\(\) => setWriteNonce\(n => n \+ 1\)\}/g) ?? []).toHaveLength(2);
    expect(src).toContain('}, [writeNonce]);');
    expect(src).not.toContain('setInterval');
  });

  it('a drawer cannot be open without a target', () => {
    const src = codeOnly(read(GOVERN, 'ModelRegistry.tsx'));
    // State is `{ id, name } | null`, not a boolean plus a separate id, so there is no
    // reachable state in which a drawer is open against the previous row's model.
    expect(src).toContain('{retireTarget ? (');
    expect(src).toContain('{recordTarget ? (');
    expect(src).toContain('modelId={retireTarget.id}');
    expect(src).toContain('initialModelId={recordTarget.id}');
  });
});

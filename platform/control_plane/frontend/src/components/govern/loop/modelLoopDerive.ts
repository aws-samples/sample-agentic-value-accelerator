/**
 * modelLoopDerive — pure derivations for the model control-loop landing.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM THE COMPONENT. Every honesty rule this module
 * rests on is invisible to `tsc`. `count ?? 0`, `count || 0`, `if (count)` and
 * `status === 'enabled' ? ok : error` are all perfectly typed, and all four destroy a
 * distinction the loop is built to publish. Only a VALUE assertion catches them, so the
 * logic lives here and the component does nothing but lay it out.
 *
 * ── THE FOUR RULES, AND THE MUTATION EACH ONE ANSWERS ────────────────────────────────
 *
 * 1. ENFORCE DOES NOT EXIST, AND NO INPUT CAN MAKE IT EXIST. The loop's seventh stage is
 *    a real, measured absence: an approval is recorded in the approval store and NOTHING
 *    reads it before `bedrock:InvokeModel`. A denied model is invocable. `enforceStage()`
 *    therefore takes no arguments at all — not the funnel, not the automation payload —
 *    because a stage whose health is a function of data is a stage some future payload
 *    can flip to green. Drawing this loop as closed would assert a control that is not
 *    there, which is the single most misleading thing this module could show.
 *
 * 2. A DISABLED CADENCE IS CORRECT, NOT BROKEN. The backend publishes FOUR cadence
 *    states and the dangerous collapse runs both ways: `no_cadence` painted as merely
 *    paused flatters a control that was never built, and `configured_disabled` painted
 *    red sends a reader to fix a deliberate configuration. `cadenceTone` keeps all four
 *    apart and only `no_cadence` is an error. The disabled state is the CURRENT correct
 *    posture on the reference account: every firing bills Bedrock inference per dataset
 *    record per model plus the judge once per metric, and Bedrock has no dry run.
 *
 * 3. null IS NOT ZERO, AND ON AN INVERTED METRIC IT IS THE FLATTERING LIE. `formatCount`
 *    has no numeric fallback anywhere. `in_use_unevaluated: 0` reads as "no ungoverned
 *    production use"; the same pixels mean "we went blind" when the read failed.
 *
 * 4. NO SECOND IMPLEMENTATION OF A BACKEND VERDICT. `cadence_summary`,
 *    `stale_drift_reason`, `policy_provenance`, `blocking_reason` and
 *    `thresholds.provenance` are rendered VERBATIM, never paraphrased and never
 *    recomputed. Published counts (`funnel.gate_pass`, `funnel.total`, the inversions)
 *    are read, not re-added. The only counts computed here are the two the funnel does
 *    not publish — submitted and scored — and each one carries its predicate.
 *
 * 5. TWO LIFECYCLE DATES, AND ONLY ONE OF THEM IS A DEADLINE. `eol_date` is
 *    `modelLifecycle.endOfLifeTime` (the model stops serving) and `legacy_at` is
 *    `modelLifecycle.legacyTime` (AWS marked it). They are 181-185 days apart, so a
 *    countdown built on the wrong one reads OVERDUE where the truth is "22 days left".
 *    Until 2026-11-03 the backend published the second under the first's name and every
 *    "EOL <date>" string in this module was wrong; see the section note above
 *    `legacyWithEol` for the measurement and for why the sort gate needs a synthetic
 *    fixture. No countdown here has a numeric fallback: `daysUntil` returns null for an
 *    unpublished or unparseable date, because a fabricated "0 days" is the most alarming
 *    possible lie on a retirement field.
 *
 * Gated by src/tests/test_model_loop_derive.test.ts.
 */

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingFunnel,
  AwsOnboardingThresholds,
} from '../../../api/client';
import type { IconName } from '../icons';
import { LOOP_STAGES, type LoopStage } from './useModelControlLoop';

// ─────────────────────────── the automation endpoint, locally typed ───────────────────
// GET /api/v1/govern/evals/automation has no const in api/client.ts and that file belongs
// to another owner. Declared here from backend/src/models/govern_eval_automation.py so the
// four cadence states and the Optional execution counts keep their nullability on the way
// in; a `Record<string, unknown>` would let a null arrive as a zero unnoticed.

/** The four cadence states, verbatim from the backend's CADENCE_* constants. */
export const CADENCE_NONE = 'no_cadence';
export const CADENCE_DISABLED = 'configured_disabled';
export const CADENCE_ENABLED = 'enabled';
export const CADENCE_UNKNOWN = 'unknown';

export interface LoopAutomationSchedule {
  name: string;
  read_ok: boolean;
  exists: boolean;
  /** ENABLED | DISABLED as AWS returned it. null when absent or unread. */
  state?: string | null;
  schedule_expression?: string | null;
  schedule_timezone?: string | null;
  flexible_window_minutes?: number | null;
  group_name?: string | null;
  description?: string | null;
  target_state_machine_name?: string | null;
  target_is_state_machine?: boolean | null;
  read_error?: string | null;
}

export interface LoopAutomationStateMachine {
  name: string;
  read_ok: boolean;
  exists: boolean;
  status?: string | null;
  machine_type?: string | null;
  logging_level?: string | null;
  logging_configured?: boolean | null;
  read_error?: string | null;
}

export interface LoopAutomationExecutions {
  read_ok: boolean;
  /** A CHOSEN bound. `examined` is never the lifetime total. */
  cap: number;
  /** The DENOMINATOR for every count below. null when the read failed. */
  examined?: number | null;
  truncated: boolean;
  succeeded?: number | null;
  /** INVERTED metric — null when unread, NEVER 0. */
  failed?: number | null;
  running?: number | null;
  other?: number | null;
  last_execution_at?: string | null;
  last_execution_status?: string | null;
  /** true only when the read answered and found nothing. null is UNKNOWN, not "never". */
  never_run?: boolean | null;
  read_error?: string | null;
}

export interface LoopAutomationPayload {
  cadence_status: string;
  /** One actionable sentence carrying the method. Rendered verbatim. */
  cadence_summary: string;
  will_fire?: boolean | null;
  stale_drift_expected?: boolean | null;
  stale_drift_reason: string;
  schedule: LoopAutomationSchedule;
  state_machine: LoopAutomationStateMachine;
  executions: LoopAutomationExecutions;
  region: string;
  /** POLICY, not measurement. Rendered verbatim. */
  policy_provenance: string;
  live: boolean;
  source: string;
  note?: string | null;
}

// ─────────────────────────── formatting with no numeric fallback ──────────────────────

/** Rendered wherever a count was not measured. Never "0", never "—" beside real zeros. */
export const NOT_MEASURED = 'not measured';

/** Rendered where a yes/no could not be established. */
export const CANNOT_TELL = 'cannot tell';

/**
 * A count, or `NOT_MEASURED`.
 *
 * There is deliberately NO numeric fallback. `0` is a real and often important finding
 * (0 approved of 134 is the headline of this whole module) and must render as "0";
 * null/undefined means a read did not answer and must render as words no reader can
 * mistake for a quantity.
 */
export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  return value.toLocaleString();
}

/** True when this is a real measured number, INCLUDING a real 0. */
export function isMeasured(value: number | null | undefined): boolean {
  return value !== null && value !== undefined;
}

/**
 * Severity of an inverted count (higher is worse), for tone and ordering.
 *
 * `unknown` is its own arm and does NOT collapse into `none`: not knowing whether you
 * have ungoverned production use is a distinct problem from knowing you have none, and
 * the two must never share a colour.
 */
export function inversionSeverity(
  value: number | null | undefined,
): 'unknown' | 'none' | 'present' {
  if (!isMeasured(value)) return 'unknown';
  return (value as number) > 0 ? 'present' : 'none';
}

export const INVERSION_CLASS: Record<'unknown' | 'none' | 'present', string> = {
  unknown: 'border-slate-200/60 bg-slate-50 text-slate-500',
  none: 'border-emerald-200/70 bg-emerald-50 text-emerald-700',
  present: 'border-rose-200/70 bg-rose-50 text-rose-700',
};

// ─────────────────────────── the cadence, four states kept apart ──────────────────────

export type CadenceTone = 'active' | 'off_by_design' | 'absent' | 'unknown';

/**
 * Map a PUBLISHED cadence status to a UI tone. Four states in, four tones out.
 *
 * This is presentation, not a second verdict: the status itself is computed and validated
 * backend-side (`classify_cadence` plus a response validator that raises on every
 * collapse). What this adds is the one thing the wire cannot carry — whether a human
 * should read the state as a problem — and the answer is NOT the obvious one:
 *
 *   enabled              -> active          the machine fires on its own
 *   configured_disabled  -> off_by_design   CORRECT. A control exists and is held off on
 *                                           purpose because each firing costs inference.
 *   no_cadence           -> absent          the control was never built. A finding.
 *   unknown              -> unknown         the read did not answer. Not "no cadence".
 *
 * Any unrecognised string maps to `unknown` rather than to a tone, because a state AWS or
 * the backend added after this was written is not something to guess the mood of.
 */
export function cadenceTone(status: string | null | undefined): CadenceTone {
  switch (status) {
    case CADENCE_ENABLED:
      return 'active';
    case CADENCE_DISABLED:
      return 'off_by_design';
    case CADENCE_NONE:
      return 'absent';
    default:
      return 'unknown';
  }
}

/**
 * Is this cadence tone a PROBLEM a reader should act on.
 *
 * Only `absent` is. `off_by_design` is the current correct posture and painting it as an
 * error would send someone to fix a deliberate configuration — and, worse, would teach
 * them that the red state here is routine. `unknown` is not an error either: it is an
 * unmeasured control, which is reported separately and never as a failure of the estate.
 */
export function cadenceIsError(tone: CadenceTone): boolean {
  return tone === 'absent';
}

/** Tone classes. `off_by_design` is deliberately SLATE/BLUE and never rose. */
export const CADENCE_TONE_CLASS: Record<CadenceTone, string> = {
  active: 'bg-emerald-50 text-emerald-700 border-emerald-200/70',
  off_by_design: 'bg-sky-50 text-sky-700 border-sky-200/70',
  absent: 'bg-rose-50 text-rose-700 border-rose-200/70',
  unknown: 'bg-slate-50 text-slate-500 border-slate-200/60',
};

export const CADENCE_TONE_LABEL: Record<CadenceTone, string> = {
  active: 'Enabled — fires on its own',
  off_by_design: 'Configured, disabled by design',
  absent: 'No cadence exists',
  unknown: 'Cadence not measured',
};

/**
 * The stale-drift explanation, VERBATIM, or null.
 *
 * Returned only when the backend says a stale series is the EXPECTED consequence of the
 * configuration. Paraphrasing it here would be a second implementation of the backend's
 * own reasoning, and omitting it sends a reader hunting a non-bug: 109 of 139 series have
 * never been evaluated and nothing is adding points, which is configuration, not failure.
 */
export function staleDriftExplanation(
  automation: LoopAutomationPayload | null | undefined,
): string | null {
  if (!automation) return null;
  if (automation.stale_drift_expected !== true) return null;
  return automation.stale_drift_reason || null;
}

// ─────────────────────────── the seven loop stages ────────────────────────────────────

export type StageHealth =
  /** A real number was measured against a published denominator. */
  | 'measured'
  /** The control exists and is deliberately off. CORRECT, not a fault. */
  | 'off_by_design'
  /** The read did not answer. Unknown, never a negative finding. */
  | 'unknown'
  /** The control does not exist. A measured absence, and a finding. */
  | 'broken'
  /**
   * The control EXISTS and declines to run. A finding, and a DIFFERENT one from `broken`.
   *
   * ADDED 2026-11-11, because `enforce` was carrying `broken` and the label for `broken`
   * is "Not built" -- which the module's own ACT lens contradicted on the same screen by
   * declaring `iam:PutRolePolicy` for this stage. Relabelling `broken` was not available:
   * the `schedule` stage reaches it too (`tone === 'absent'`, where "Not built" is the
   * honest word), so the two states needed separating rather than renaming.
   */
  | 'ready_unattached';

export interface LoopStageView {
  stage: LoopStage;
  label: string;
  icon: IconName;
  /** What this stage is, in the loop. Static — a definition, not a measurement. */
  definition: string;
  /** null = NOT MEASURED. Never 0, never an empty list. */
  count: number | null;
  /** The population `count` is out of. null when there is no population to quote. */
  denominator: number | null;
  /** Shown instead of a count where the stage has no model population (the cadence). */
  countLabel: string | null;
  health: StageHealth;
  /** Which API, which window, which predicate. Travels WITH the number, always. */
  method: string;
  /** The stage's live state, in a sentence. Backend text verbatim where one exists. */
  state: string;
  /** True for the stage where the loop does not close. */
  isBreak: boolean;
  /** Clicking through filters the model list to this stage. */
  selectable: boolean;
  /**
   * The drill-through wording. Per-stage rather than one shared string because the
   * destination for `enforce` is a FINDING, not a worklist: Level 2's own preset for it is
   * titled "Running without governance". A generic "see the models" there would read as
   * routine navigation out of a stage that does not exist.
   */
  ctaLabel: string;
}

/** Static per-stage presentation. Separate from state so no measurement can rewrite it. */
export const STAGE_META: Record<LoopStage, { label: string; icon: IconName; definition: string }> = {
  schedule: {
    label: 'Schedule',
    icon: 'calendar',
    definition: 'A recurring probe that re-evaluates models without anyone asking.',
  },
  submit: {
    label: 'Submit',
    icon: 'rocket-launch',
    definition: 'An evaluation job is created against a model and a dataset.',
  },
  score: {
    label: 'Score',
    icon: 'chart-bar',
    definition: 'Completed job output is parsed into quality and safety means.',
  },
  gate: {
    label: 'Gate',
    icon: 'funnel',
    definition: 'Scores are judged against the policy thresholds — four verdicts.',
  },
  approve: {
    label: 'Approve',
    icon: 'check-badge',
    definition: 'A human records a deploy decision for the model.',
  },
  operate: {
    label: 'Operate',
    icon: 'bolt',
    definition: 'The model is actually being invoked in production.',
  },
  enforce: {
    label: 'Enforce',
    icon: 'shield-exclamation',
    definition: 'An unapproved model is PREVENTED from being invoked.',
  },
};

/**
 * THE ENFORCE GAP. Stated once, here, so no rendered string restates it differently.
 *
 * ── SUPERSEDED 2026-11-11: THE CONTROL IS BUILT. THE GAP IS NOW A REFUSAL, NOT AN ABSENCE.
 *
 * This docblock used to open: "This is a measured absence, not a to-do: the approval store
 * is live and holds decisions, and nothing in the invocation path reads one." The second
 * half is still true and still measured. The FIRST half became false when the apply arm
 * shipped, and the stale wording is quoted rather than deleted because this module's own
 * history is a false claim re-introduced by the next author reading the comment that
 * explained the previous fix.
 *
 * WHAT IS TRUE INSTEAD, measured 2026-11-11 by driving the running stack:
 * `POST /govern/enforcement/model-deny-apply` EXISTS. It is ADMIN-gated, `dry_run` defaults
 * TRUE, and it attaches an inline IAM Deny on `bedrock:InvokeModel` through
 * `iam:PutRolePolicy`. It is also REFUSING: the estimate came back `ready_to_confirm: false`
 * with three blocking refusals, and the plan came back `attached: false`, `enforced: false`,
 * `plan_complete: false` and no `idempotency_key`.
 *
 * SO THE LOOP STILL DOES NOT CLOSE, and that is why `isBreak` stays true — but it does not
 * close because the write refuses, not because no write was written. Those are different
 * findings with different remediations, and the module rendered the wrong one on six
 * surfaces while its own ACT lens declared `iam:PutRolePolicy` on the same screen.
 */
/**
 * The enforcement mechanism, its inherent limits, and why an SCP is not available — as DATA.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THESE ARE SEPARATE CONSTANTS AND NOT ONE PARAGRAPH
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `ENFORCE_GAP.why` was a single ~130-word string, and the Enforce tab rendered it as one
 * run-on block beside the ~250-word `method`, also in full. An operator reported the tab as
 * "not fully UI built out", and the measurement backed that up: 3,643 characters of prose,
 * one radio group, one button, and zero tables, zero disclosures and zero provenance badges
 * before anything is clicked. The tab was a document.
 *
 * Splitting the sentence inside the component was the wrong fix — a rendered claim must not
 * depend on where the semicolons fall. So the parts are the source of truth and `why`
 * composes them. The limits are CLAUSES (lowercase, no trailing stop) specifically so the
 * composition needs no re-casing: the first attempt joined display-form sentences through a
 * regex that stripped stops and down-cased leading words, which is the same string surgery
 * relocated. **If a composition has to edit its inputs, the inputs are the wrong shape.**
 */
const ENFORCE_MECHANISM =
  'Enforcement needs a PREVENTIVE control on the principals that invoke, and the one '
  + 'available here is an IAM policy: an explicit Deny on bedrock:InvokeModel attached to '
  + 'the invoking roles. An explicit Deny overrides every Allow, so it prevents rather '
  + 'than warns, and it needs no Organizations. That is measured, not argued: the same '
  + 'statement allowed an invocation before it was attached and produced an explicit '
  + 'deny after, with the evidence in the method note.';

/**
 * The cost of choosing IAM over an SCP — AND HOW EACH ONE SCALES OUT.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY EACH LIMIT CARRIES A MITIGATION, added 2026-11-13 on operator direction
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * These were three bare clauses, and the surface read as three dead ends. The operator's
 * point is the right one and it is an architectural claim, not a reassurance: **a
 * per-principal control scales exactly as far as you control principal creation.** If every
 * invoking role is provisioned through a governed path, "a role created tomorrow is not
 * covered" stops being a hole and becomes a provisioning step. The limit is real; what it
 * costs depends on something the customer controls.
 *
 * THE DISTINCTION THE UI MUST NOT BLUR, which is why `inPlace` exists and is `false` on all
 * three: a mitigation is a PATH, not a STATE. None of these is implemented here. A card
 * that listed mitigations without saying so would read as "handled", which is the exact
 * class of over-claim this module exists to prevent — and it would be worse than the bare
 * limits it replaced, because it would be reassuring AND wrong.
 *
 * `inPlace` is a field rather than a comment so the UI cannot render a mitigation without
 * also rendering whether it is active, and so the day one IS implemented, flipping it is the
 * change rather than editing prose on a card.
 */
const ENFORCE_LIMITS = [
  {
    limit: 'it is per-principal, so a role created tomorrow is not covered',
    mitigation:
      'Scales with control of role creation: if every invoking role is provisioned through '
      + 'a governed path, the Deny is applied at creation and the gap closes. AVA already '
      + 'enumerates the fleet\'s execution roles, so un-denied roles are detectable.',
    inPlace: false,
  },
  {
    limit: 'a principal holding iam:DeleteRolePolicy can remove its own Deny',
    mitigation:
      'Closed by a permissions boundary or an SCP that denies iam:DeleteRolePolicy on this '
      + 'policy name, so the control cannot be removed by the principal it governs.',
    inPlace: false,
  },
  {
    limit: 'it cannot reach callers that are not roles',
    mitigation:
      'Closed by requiring role-based access for workloads — no IAM users and no root for '
      + 'anything that invokes. This deployment is itself a counter-example: AVA runs as an '
      + 'IAM user, which the plan reports as a coverage gap.',
    inPlace: false,
  },
] as const;

/**
 * The SCP is the SCALING mechanism, and that framing is the operator's.
 *
 * It is not merely "the thing that would have been nicer": an SCP is account-wide regardless
 * of principal, applies to principals that do not exist yet, and cannot be removed by anyone
 * inside the account — so it answers all three limits above at once rather than one at a
 * time. That is why it belongs on the surface as the destination, not as a regret.
 *
 * ── RE-MEASURED 2026-11-13 AFTER THE OPERATOR ENABLED SCPs. ONE REASON DIED, ONE LIVES ──
 *
 * This said SCPs were unavailable for two reasons: the management account, and an empty
 * `PolicyTypes` list on the root. `aws organizations list-roots` now returns
 * SERVICE_CONTROL_POLICY **ENABLED** (alongside TAG_POLICY, RESOURCE_CONTROL_POLICY and
 * SECURITYHUB_POLICY), so the second reason is GONE and the text saying so was stale within
 * hours of being written.
 *
 * THE REMAINING BLOCKER IS TOPOLOGY, AND IT IS STRICTER THAN IT SOUNDS. `list-accounts`
 * returns exactly ONE account and `list-organizational-units-for-parent` returns none, and
 * that single account is the management account (`MasterAccountId` == caller). SCPs never
 * apply to the management account, so enabling the type changed nothing about what can be
 * enforced: **no SCP can take effect anywhere in this organization today.** Only
 * `FullAWSAccess` exists.
 *
 * So the honest statement is "capability present, topology absent" — which is a far better
 * position than before and must not be rounded up to "available". A member account is the
 * one thing missing, and that is precisely why the per-principal IAM Deny is the right
 * control to SHIP and the wrong one to STOP at.
 */
const ENFORCE_SCP =
  'The way this scales is an Organizations SCP: account-wide regardless of principal, '
  + 'covering principals that do not exist yet, and unremovable from inside the account — so '
  + 'it answers all three limits at once. The policy type is now ENABLED on this '
  + 'organization root. What blocks it here is topology, not capability: the org holds one '
  + 'account and it is the MANAGEMENT account, which SCPs never apply to, so no SCP can take '
  + 'effect anywhere in it. A member account opens the path.';

export const ENFORCE_GAP = {
  // ── CORRECTED 2026-11-11 (second time this day), AND THE FIRST FIX CAUSED THE SECOND ──
  // This read 'Built but refusing — the loop does not close here', which was true for
  // about an hour. The two guards that made it refuse were then narrowed to what they are
  // actually about: `plan_complete` had been counting measured COVERAGE as a missing
  // input, and one self-sealing role had been vetoing nine clear ones. Re-measured after
  // that change: `plan_complete: true`, `ready_to_confirm: true`, `refusals: []`, and the
  // act was driven against the account (9 roles written, verified with get-role-policy,
  // then reverted).
  //
  // So "refusing" became false, and the loop still does not close -- for a DIFFERENT and
  // weaker reason: nothing is attached because nobody has chosen to attach it. That is an
  // operator decision, not a control gap, and the verdict must not keep claiming the
  // stronger one. A fix that silently invalidates the sentence describing it is exactly
  // the defect this module spent the day removing.
  // ── STRENGTHENED 2026-11-12, and this is the INVERSE of the defect above ──
  // It read 'Built and ready — nothing is attached, so the loop does not close here'.
  // Nothing in it was false. The problem is what it omitted: the comment block above
  // records that the act was DRIVEN against the account (nine roles written, verified with
  // get-role-policy, then reverted), and no rendered string said so. "Built and ready" is
  // exactly how a control that has never been executed also reads, so a reader asking the
  // only question that matters here — does this actually work? — got no answer.
  //
  // Every other correction in this file pushed a too-strong claim down to what was
  // measured. This one pushes a too-WEAK claim up to it, which is the same discipline: the
  // rendered text should match the evidence in both directions. A proof that lives only in
  // a code comment is not published.
  // ── THE ATTACHMENT CLAIM IS GONE FROM THIS CONSTANT, 2026-11-14 ─────────────────────
  //
  // It read 'Proven end to end, then reverted — nothing is attached, so the loop does not
  // close here', and the last clause went FALSE the moment a canary attach landed on
  // 2026-11-13. `iam:GetRolePolicy` shows the Deny on `soc-agent-bedrock-role`, the plan
  // route now measures `attached: true` — and this string kept rendering "nothing is
  // attached" on the Enforce card above the panel that reports the opposite.
  //
  // I CAUSED THIS IN THE SAME SESSION I FIXED ITS BACKEND TWIN. The hardcoded
  // `attached=False` on the plan response was corrected to a measurement in `e97c6bbf`,
  // and this constant — the same claim, one layer up — was left alone. Fixing a duplicated
  // claim in one of its two homes is how the pair goes on disagreeing.
  //
  // WHY THE FIX IS DELETION RATHER THAN DERIVATION. `ENFORCE_GAP` is a static constant
  // rendered by `SectionOpener` at MOUNT, before the deny plan is fetched — the plan is
  // click-gated because it runs a billable Logs Insights query. So this string structurally
  // CANNOT know the attachment state, and any attachment claim it makes is an assumption
  // wearing a verdict's clothes. The panel that measures attachment is the only thing
  // entitled to state it, and it does: `ATTACHED_STATEMENT` names the roles.
  //
  // What survives is what a constant CAN honestly assert: the control exists and has been
  // proven to prevent. Whether it is attached right now is live state, and the card points
  // at the thing that measures it instead of guessing.
  verdict: 'Built and proven to prevent — whether it is attached right now is measured by the plan below',
  what: 'An approval is recorded and nothing stops a denied model being invoked. ' +
    'Every stage before this one observes; none of them prevents.',
  // NOTE ON WHAT THIS DOES AND DOES NOT CLAIM. An earlier draft said "without AWS
  // Organizations there is no SCP to attach". That is an assertion about this ACCOUNT
  // which nothing here measured — and the repo ships an Organizations SCP reader
  // (backend/src/models/govern_governance.py reads organizations:ListPolicies), so the
  // account may well be in an organization. The sentence below names the two mechanisms
  // that could enforce and asserts only that neither is on the path, which is what was
  // actually checked.
  // THE SCP HALF IS NOW MEASURED, so the hedge above it is superseded. Read live
  // 2026-11-03: the account IS in an organization, and that does not help. It is the
  // MANAGEMENT account, which SCPs never apply to, and the root reports
  // `PolicyTypes: []` -- the SCP policy type is not even enabled. So IAM is not "the
  // near-term option until Organizations arrives"; Organizations is already here and
  // SCPs still cannot govern this account. Note `describe-organization` CONTRADICTS
  // `list_roots` on availability: the former is deprecated and reports what the org
  // could support, not what is activated. Trust `list_roots`.
  // The last two clauses were CORRECTED 2026-11-11 with `verdict` above: they said the
  // control "refuses to run" and that the plan "issues no handle to confirm against".
  // Both were true until the two over-broad guards were narrowed; the plan now issues a
  // handle and the apply has been driven end to end. The SCP half is unchanged and still
  // measured.
  // ── REWRITTEN 2026-11-12 FOR ORDER AND LENGTH, and the trigger was a measurement I did
  //    not design: an operator read this card and asked whether an IAM policy could be used
  //    instead, given there are no SCPs. It already IS an IAM policy. That question is the
  //    finding — the card opened with what SCPs cannot do and buried the control that
  //    exists, so its single most important fact did not survive a read. A surface whose
  //    reader cannot locate the mechanism has failed even if every sentence on it is true.
  //
  //    It also triple-stated the stage. Counted across the five rendered fields as they
  //    stood: "nothing is attached" 4x, "attaching it is a decision nobody has taken" 3x,
  //    "the reach is a floor" 3x, in ~400 words on one card. Each field now has ONE job —
  //    `verdict` the state, `what` the gap, `why` the MECHANISM, `plan` what the plan names,
  //    `method` the evidence — so each fact appears once, in the field that owns it.
  //
  //    The superseded text said the control "is built and has been run end to end ...
  //    Readiness here is measured, not asserted". That was true and is now carried by
  //    `method`, which is where evidence belongs; repeating it here was what pushed this
  //    field past readable. The limits below are NOT padding: they are the honest cost of
  //    choosing IAM over an SCP, and they are what `coverage_gaps` measures at runtime.
  // ── STRUCTURED 2026-11-13, so the SURFACE can stop being a paragraph ────────────────
  //
  // `why` used to be one ~130-word string, and the Enforce tab rendered it as a single
  // run-on alongside the ~250-word `method`, also in full. An operator reported the tab as
  // "not fully UI built out", and measured, that was fair: 3,643 characters of prose, one
  // radio group, one button, zero tables, zero disclosures and zero provenance badges
  // before anything is clicked.
  //
  // The fix is NOT string surgery in the view. Splitting a sentence on "; " in a component
  // is how a rendered claim starts depending on punctuation. So the parts are data —
  // `mechanism`, `limits`, `scp` — and `why` is COMPOSED from them below, which keeps every
  // existing consumer and gate that asserts on the whole sentence working while letting the
  // tab render three scannable items instead of one block.
  mechanism: ENFORCE_MECHANISM,
  limits: ENFORCE_LIMITS,
  scp: ENFORCE_SCP,
  /**
   * The whole sentence, COMPOSED from the three parts rather than kept as a fourth copy.
   *
   * A second hand-written copy of a claim is how two surfaces start disagreeing — the defect
   * this module has corrected repeatedly. Several gates assert on `why` as one string (the
   * mechanism-before-SCP order, both SCP reasons, the per-principal limit,
   * `iam:DeleteRolePolicy`, "not roles", and a length ceiling under 900 chars), and all of
   * them pass against the composition. That is the evidence this change altered the SHAPE
   * and not the CONTENT.
   */
  why: `${ENFORCE_MECHANISM} Its limits are inherent rather than incidental: `
    + `${ENFORCE_LIMITS.map((l) => l.limit).join('; ')}. ${ENFORCE_SCP}`,
  // SUPERSEDED 2026-11-11. The old `method` read: "Measured 2026-11-03 two ways.
  // Invocation path: no file under backend/src both reads an approval decision and calls
  // bedrock-runtime invoke_model. Organizations: the account is the management account of
  // its organization and the root reports an empty PolicyTypes list, so no SCP applies to
  // it." Both halves were and remain TRUE -- the invocation-path half was re-verified
  // 2026-11-11 (exactly one file calls invoke_model, services/govern_agentcore_service.py,
  // and it reads no approval) and is carried forward below. What made it the WRONG method
  // statement is that it established an absence, and the claim it was attached to is no
  // longer an absence. A method must establish the claim actually being made.
  // RE-MEASURED later the same day, after the two over-broad guards were narrowed. The
  // superseded half read: "IT IS REFUSING: the estimate returned ready_to_confirm false
  // with three blocking refusals, and the plan returned ... plan_complete false and no
  // idempotency key, so there is nothing to confirm against." That was accurate when
  // written and false within the hour, which is why the method now records the APPLY as
  // the evidence rather than the refusal.
  // ── PREVENTION IS NOW PROVEN, 2026-11-12, and that is a DIFFERENT claim from the write
  //    proof this field used to carry alone. Nine roles written and reverted on 2026-11-11
  //    established that `iam:PutRolePolicy` lands. It established nothing about whether the
  //    resulting policy STOPS an invocation, because all ten in-plan roles have
  //    `invocations: 0` — attaching to any of them produces no observable change — and none
  //    is assumable by this principal (they trust `bedrock.amazonaws.com`), so no
  //    before/after call as an in-plan role is possible at all.
  //
  //    Proven instead on a throwaway canary role, the same discipline as the guardrail
  //    efficacy measurement: `scripts/prove-deny-prevents.sh`, repeatable, self-cleaning.
  //
  //    AND THE SECOND HALF IS THE MORE IMPORTANT FINDING, because it cuts against the
  //    control: the two models the live rule denies are NOT INVOCABLE in this account
  //    (`claude-3-5-sonnet-20240620` -> ResourceNotFoundException,
  //    `claude-opus-5` -> needs an inference profile that does not exist). So attaching the
  //    live plan today would prevent nothing — not because the mechanism is weak, but
  //    because the rule currently selects models nothing could call anyway. A surface that
  //    published the prevention proof WITHOUT that sentence would be inviting exactly the
  //    conflation this field exists to stop.
  //
  //    One method note worth keeping: the first run of the proof scored
  //    BEFORE=SUCCESS AFTER=SUCCESS and read as "the Deny does not work". The cause was
  //    credential plumbing — the extracted keys were empty strings, and an empty
  //    AWS_ACCESS_KEY_ID does not fail, it falls back to the default chain, so all three
  //    calls ran as the host admin. The script now ASSERTS the caller ARN is the canary
  //    role before reporting any result.
  method: 'Measured 2026-11-11 and 2026-11-12 by driving the running stack and AWS. '
    + 'THE WRITE LANDS: POST /govern/enforcement/model-deny-apply is ADMIN-gated, dry_run '
    + 'defaults true, and it attaches an inline IAM Deny via iam:PutRolePolicy. Driven on '
    + 'the narrow rule: 9 roles written, 1 skipped as self-sealing, 0 failed, verified with '
    + 'iam:GetRolePolicy on all 9 and reverted with iam:DeleteRolePolicy, 0 left. '
    + 'AND THE DENY GENUINELY PREVENTS: proven on a throwaway canary role via '
    + 'scripts/prove-deny-prevents.sh, with the caller ARN asserted on every call — the '
    + 'same statement shape gave Converse SUCCESS before the write, AccessDeniedException '
    + '"with an explicit deny in an identity-based policy" after it, and SUCCESS again once '
    + 'removed. BUT ATTACHING THE LIVE PLAN WOULD PREVENT NOTHING TODAY: both models it '
    + 'denies are uninvocable in this account (one ResourceNotFoundException, one missing '
    + 'an inference profile), so the rule currently selects models nothing could call. '
    // CORRECTED 2026-11-14. This read "NOTHING IS ATTACHED: the plan returns attached
    // false and enforced false", which was a true quotation of the response until the plan
    // route started MEASURING attachment and a canary attach landed. A constant that
    // quotes a response field goes stale exactly when that field becomes honest.
    + 'WHETHER ANYTHING IS ATTACHED IS MEASURED BY THE PLAN, not stated here: the response '
    + 'carries attached, attached_roles and a headline naming them, read per in-plan role '
    + 'with iam:GetRolePolicy and null rather than false when that read fails. It does '
    + 'issue an idempotency key. THE INVOCATION PATH IS UNCHANGED: no file under '
    + 'backend/src both reads an approval decision and calls bedrock-runtime invoke_model. '
    + 'ORGANIZATIONS CANNOT HELP, measured not assumed: describe-organization reports this '
    + 'account as its own management account, which SCPs never apply to, and list_roots '
    + 'reports an empty PolicyTypes list, so the SCP policy type is not even enabled. '
    + 'Trust list_roots over describe-organization here: the latter reports what the org '
    + 'could support, not what is activated.',
  // ── WHAT THIS STAGE DOES HOLD, added 2026-11-05. ─────────────────────────────────────
  //
  // A CORRECTION TO A CLAIM THIS FILE USED TO LICENCE -- and SUPERSEDED 2026-11-12 in turn,
  // see the second correction below. Until now the Enforce section
  // rendered only the four fields above, and `ModelManagement.tsx` carried a `title=`
  // asserting enforcement was "the only one with no mechanism behind it at all, which is
  // why this section holds a statement rather than a dashboard". The second half of that
  // became false the moment `GET /govern/enforcement/model-deny-plan` was wired up: the
  // section now holds a measured plan with a blast radius.
  //
  // AND THE FIRST HALF IS NOW FALSE TOO -- CORRECTED 2026-11-12. This comment used to read
  // "The FIRST half is still exactly true", which is why the `title=` it describes kept the
  // claim: a comment licensing a rendered string. There IS a mechanism. `d538cb32` applied
  // `iam:PutRolePolicy` to nine roles on 2026-11-11 and reverted it, each policy read back
  // independently. What is true is narrower and must be said in those words: the control is
  // built, proven, and ATTACHED TO NOTHING -- a choice, not an absence.
  //
  // The distinction that justified this being its own field rather than folded into `what`
  // still holds, and is now the ONLY thing holding it up: a plan is not a control, and a
  // reader shown a document, a model list and a role list could reasonably conclude
  // otherwise.
  //
  // Stated here so no rendered string restates it differently, under the same rule the
  // four fields above were written under. `APPLY_ARM_CLAIM` in
  // `enforce/modelDenyPlanDerive.ts` owns the companion claim -- what the button below the
  // plan is -- and the two are deliberately separate: this one is about the STAGE, that one
  // about the SURFACE.
  //
  // SUPERSEDED 2026-11-11, and this field is the one that was most wrong. It read: "A plan
  // exists and can be read; no control exists and none can be applied. It names the models
  // a stated rule would deny, the roles it would reach and the exact policy document, and
  // attaches none of it: this deployment has no code path that can attach one." The last
  // clause was false from the moment `POST /model-deny-apply` shipped, and the companion
  // constant it points at was named `NO_APPLY_PATH` while the apply arm was already
  // mounted forty lines below the card that rendered it.
  // CORRECTED 2026-11-11 with `verdict`, `why` and `method`. The superseded tail read:
  // "the arm that would write it REFUSES: the plan is a floor, so no handle to confirm
  // against is issued and no model is being blocked." The refusal was removed by
  // narrowing two guards that could never be satisfied, so a handle IS issued now. The
  // floor is still true and still stated -- it is the reach, not a blocker.
  // SHORTENED 2026-11-12. The tail read "and the arm that would write it is READY: a handle
  // to confirm against is issued, and no model is being blocked because attaching it is a
  // decision nobody has taken." Every clause of that is stated by `verdict` or `why`
  // already, and this field restating them is two thirds of the repetition an operator
  // flagged on this card. What only THIS field can say is what the plan NAMES and that its
  // reach is a lower bound — so that is all it says now.
  plan: 'A plan exists and names the models a stated rule would deny, the roles it would '
    + 'reach and the exact policy document. Its reach is a floor, so what it would touch is '
    + 'a lower bound, not a total.',
} as const;

/**
 * The enforce stage. TAKES NO ARGUMENTS, ON PURPOSE.
 *
 * If this read the funnel it would be a stage that some future payload could paint green,
 * and a loop drawn as closed asserts a control that is not in effect. `count` is null
 * because there is nothing being prevented to count — a 0 here would invite the reading
 * "0 violations", which is the exact inversion of the truth.
 *
 * `health` WAS `broken` AND IS NOW `refusing`, changed 2026-11-11. `broken` renders as
 * "Not built", and the apply arm is built: ADMIN-gated, dry-run by default, calling
 * `iam:PutRolePolicy`. `isBreak` STAYS TRUE — the loop genuinely does not close, because
 * nothing is attached and no model is being blocked. What changed is the reason, and the
 * reason is the whole finding: a control that refuses needs its refusal cleared, a control
 * that does not exist needs building.
 */
export function enforceStage(): LoopStageView {
  return {
    stage: 'enforce',
    label: STAGE_META.enforce.label,
    icon: STAGE_META.enforce.icon,
    definition: STAGE_META.enforce.definition,
    count: null,
    denominator: null,
    countLabel: 'not in effect',
    health: 'ready_unattached',
    method: ENFORCE_GAP.method,
    state: ENFORCE_GAP.what,
    isBreak: true,
    // Selectable, because Level 2 HAS an honest destination for it — its preset is
    // "Running without governance: models serving traffic with nothing measured about
    // them. This is what enforcement would have stopped." Linking there does not soften
    // the gap; the wording below is what keeps the drill-through reading as a finding.
    selectable: true,
    ctaLabel: 'See what enforcement would have stopped',
  };
}

export interface LoopStageInput {
  onboarding: AwsModelOnboardingResponse | null;
  spineMeasured: boolean;
  automation: LoopAutomationPayload | null;
  /** False => the automation read did not answer. The cadence is UNKNOWN, not absent. */
  automationMeasured: boolean;
}

/**
 * Models with at least one evaluation job, and the job total.
 *
 * The funnel publishes no "submitted" field, so this is counted here — which means it
 * must carry its predicate: `eval_job_count > 0` per spine row. Returns nulls when the
 * evaluation read did not answer, because then a 0 would say "nobody has ever submitted
 * a job" over an estate AVA could not see.
 */
export function submittedCounts(
  data: AwsModelOnboardingResponse | null,
): { models: number | null; jobs: number | null } {
  if (!data || !data.evals_measured) return { models: null, jobs: null };
  let models = 0;
  let jobs = 0;
  for (const r of data.rows) {
    if (r.eval_job_count > 0) models += 1;
    jobs += r.eval_job_count;
  }
  return { models, jobs };
}

/**
 * Models with a parsed score.
 *
 * Predicate is `records_scored !== null` and NOT `evaluated === true`: a job can complete
 * and its S3 output still fail to parse, and that model has been evaluated without being
 * scored. Counting the flag would quietly promote it.
 */
export function scoredCount(data: AwsModelOnboardingResponse | null): number | null {
  if (!data || !data.evals_measured) return null;
  return data.rows.filter((r) => r.records_scored !== null && r.records_scored !== undefined)
    .length;
}

/**
 * Models with a recorded approval, plus how many are unknown.
 *
 * `approved` is `boolean | null` and the two falsy readings are opposite facts. Keyed on
 * `=== true` / `=== null` and never on truthiness. `count` is null when the approval read
 * did not answer at all; `unknown > 0` with a measured read makes `count` a FLOOR, which
 * the caller must say out loud.
 */
export function approvedCount(
  data: AwsModelOnboardingResponse | null,
): { count: number | null; unknown: number } {
  if (!data || !data.approvals_measured) {
    return { count: null, unknown: data ? data.rows.length : 0 };
  }
  let count = 0;
  let unknown = 0;
  for (const r of data.rows) {
    if (r.approved === true) count += 1;
    else if (r.approved === null || r.approved === undefined) unknown += 1;
  }
  return { count, unknown };
}

/**
 * Models in production, plus how many are unknown.
 *
 * Same shape and the same reason as `approvedCount`: `in_use === null` means the
 * CloudWatch Logs Insights read did not answer for that model, which is not "unused".
 */
export function inProductionCount(
  data: AwsModelOnboardingResponse | null,
): { count: number | null; unknown: number } {
  if (!data || !data.invocations_measured) {
    return { count: null, unknown: data ? data.rows.length : 0 };
  }
  let count = 0;
  let unknown = 0;
  for (const r of data.rows) {
    if (r.in_use === true) count += 1;
    else if (r.in_use === null || r.in_use === undefined) unknown += 1;
  }
  return { count, unknown };
}

/** Models with a gate verdict of any kind — the gate's numerator, from published fields. */
export function gatedCount(funnel: AwsOnboardingFunnel): number {
  return funnel.gate_pass + funnel.gate_fail + funnel.gate_undecidable;
}

/**
 * All seven stages, in `LOOP_STAGES` order, each with its live state and provenance.
 *
 * Every arm defaults to `unknown` with a null count when its read did not answer. The
 * seventh is `enforceStage()` and is spliced in unconditionally — see that function.
 */
/**
 * A raw AWS schedule expression -> plain English, or null if it cannot be read.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────────────
 * The user, looking at the pipeline rail: *"also why is the schedule showing cron"*. It was
 * showing `cron(0 6 ? * MON *)`, because `loopStages()` published
 * `automation.schedule.schedule_expression` VERBATIM into `countLabel` and `countLabel`
 * renders. That is internal AWS syntax in a reader-facing slot - the same defect class the
 * module's own jargon gate polices for words like `population` and `cadence`, except cron
 * is worse: a reader cannot even guess at it.
 *
 * ── AND WHY THE RAW EXPRESSION IS NOT DELETED ─────────────────────────────────────────────
 * It is the only exact statement of when the probe fires, and an operator debugging a
 * schedule needs the literal to compare against the console. So this is a RELOCATION, not a
 * replacement: plain English renders, the expression stays in the `title=`. Same rule this
 * module applies to every method string.
 *
 * ── NULL MEANS "I CANNOT READ THIS", AND THE CALLER MUST SHOW THE RAW VALUE THEN ──────────
 * There are six-field crons, seven-field crons, `rate(...)`, `at(...)`, and AWS accepts
 * forms this does not parse. Returning a GUESS for an unparsed expression would be the
 * worst outcome here - a schedule described as "daily" that actually fires weekly is a
 * fabricated fact about when a billable probe runs. So: null, and the surface falls back to
 * the literal, which is always honest if ugly.
 */
export function cadenceInEnglish(expression: string | null | undefined): string | null {
  if (!expression) return null;
  const text = expression.trim();

  // `rate(5 minutes)` / `rate(1 day)` - EventBridge's other form.
  const rate = /^rate\(\s*(\d+)\s+(minute|minutes|hour|hours|day|days)\s*\)$/i.exec(text);
  if (rate) {
    const n = Number(rate[1]);
    const unit = rate[2].toLowerCase().replace(/s$/, '');
    return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
  }

  const cron = /^cron\(([^)]*)\)$/i.exec(text);
  if (!cron) return null;
  const fields = cron[1].trim().split(/\s+/);
  // AWS EventBridge cron is SIX fields (minute hour day-of-month month day-of-week year).
  // A five-field expression is the unix form, which AWS does not accept here; rather than
  // guess which dialect, decline it.
  if (fields.length !== 6) return null;
  const [minute, hour, dom, month, dow] = fields;

  // Only a fixed time of day is described. A step or list in the minute or hour field
  // ("0/15", "9,17") is a real schedule this cannot summarise in a few words, so it falls
  // back to the literal rather than rounding it into something wrong.
  if (!/^\d{1,2}$/.test(minute) || !/^\d{1,2}$/.test(hour)) return null;
  const at = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')} UTC`;

  const DAYS: Record<string, string> = {
    SUN: 'Sundays', MON: 'Mondays', TUE: 'Tuesdays', WED: 'Wednesdays',
    THU: 'Thursdays', FRI: 'Fridays', SAT: 'Saturdays',
    '1': 'Sundays', '2': 'Mondays', '3': 'Tuesdays', '4': 'Wednesdays',
    '5': 'Thursdays', '6': 'Fridays', '7': 'Saturdays',
  };

  const anyDom = dom === '*' || dom === '?';
  const anyDow = dow === '*' || dow === '?';

  // Weekly: a named or numbered day of week.
  if (anyDom && month === '*') {
    const day = DAYS[dow.toUpperCase()];
    if (day) return `${day} at ${at}`;
    if (dow.toUpperCase() === 'MON-FRI') return `Weekdays at ${at}`;
    if (anyDow) return `Daily at ${at}`;
    return null;
  }

  // Monthly on a fixed date.
  if (/^\d{1,2}$/.test(dom) && month === '*' && anyDow) {
    return `Day ${Number(dom)} of every month at ${at}`;
  }

  return null;
}


export function loopStages(input: LoopStageInput): LoopStageView[] {
  const { onboarding, spineMeasured, automation, automationMeasured } = input;
  const spineOk = spineMeasured && onboarding !== null;
  const funnel = spineOk ? onboarding.funnel : null;
  const total = funnel ? funnel.total : null;

  const tone = automationMeasured && automation ? cadenceTone(automation.cadence_status) : 'unknown';
  const submitted = submittedCounts(spineOk ? onboarding : null);
  const scored = scoredCount(spineOk ? onboarding : null);
  const approval = approvedCount(spineOk ? onboarding : null);
  const production = inProductionCount(spineOk ? onboarding : null);

  const windowHours = onboarding?.invocation_window_hours;
  const invocationMethod = onboarding?.invocation_source
    ? `${onboarding.invocation_source}${isMeasured(windowHours) ? `, ${windowHours}h window` : ''}` +
      `, predicate in_use === true per model`
    : 'The invocation predicate was not published with this response.';

  const scheduleStage: LoopStageView = {
    stage: 'schedule',
    ...STAGE_META.schedule,
    count: null,
    denominator: null,
    // PLAIN ENGLISH, WITH THE LITERAL AS THE FALLBACK. This published
    // `schedule_expression` verbatim, so the rail rendered `cron(0 6 ? * MON *)`. The raw
    // expression is not lost - it is the only exact statement of when the probe fires, so
    // it travels in `method` and reaches the screen through the stage tooltip. When the
    // expression cannot be parsed, the literal renders rather than a guess: a schedule
    // described as "daily" that actually fires weekly is a fabricated fact about when a
    // billable probe runs.
    countLabel:
      automationMeasured && automation
        ? cadenceInEnglish(automation.schedule.schedule_expression)
          ?? automation.schedule.schedule_expression
          ?? CADENCE_TONE_LABEL[tone]
        : CANNOT_TELL,
    health:
      tone === 'active' ? 'measured'
        : tone === 'off_by_design' ? 'off_by_design'
          : tone === 'absent' ? 'broken'
            : 'unknown',
    // THE RAW EXPRESSION LIVES HERE NOW, and that is what makes the label a RELOCATION
    // rather than a loss. `countLabel` renders plain English, so the literal needs a home:
    // it is the only exact statement of when a billable probe fires, and an operator
    // comparing against the AWS console needs the string the console shows. `method` is
    // where this module puts a thing that must be AVAILABLE rather than always visible,
    // and both the rail node and the detail row render it through `stageTooltip`.
    method:
      automationMeasured && automation
        ? `scheduler:GetSchedule('${automation.schedule.name}') + states:DescribeStateMachine `
          + `+ states:ListExecutions (cap ${automation.executions.cap}) in ${automation.region}`
          + (automation.schedule.schedule_expression
            ? `. Schedule expression: ${automation.schedule.schedule_expression}`
            : '. The schedule read returned no expression.')
        : 'GET /govern/evals/automation did not answer, so the cadence is UNKNOWN — not absent.',
    // Verbatim. The backend already wrote the one sentence a reader can act on.
    state:
      automationMeasured && automation
        ? automation.cadence_summary
        : 'The schedule read did not answer. This is not "no schedule": one may exist ' +
          'and be enabled, and nothing here can tell.',
    isBreak: false,
    // Level 2's `schedule` preset is "Models past the policy re-evaluation horizon …
    // It is a queue, not a plan." That is a real and honest destination, so the stage
    // links even though the cadence itself is off.
    selectable: true,
    ctaLabel: 'See which models are overdue',
  };

  const submitStage: LoopStageView = {
    stage: 'submit',
    ...STAGE_META.submit,
    count: submitted.models,
    denominator: total,
    countLabel: null,
    health: isMeasured(submitted.models) ? 'measured' : 'unknown',
    method: 'Spine field eval_job_count > 0 per model, from bedrock:ListEvaluationJobs.',
    state: isMeasured(submitted.jobs)
      ? `${formatCount(submitted.jobs)} evaluation job(s) across ${formatCount(submitted.models)} ` +
        `model(s). Every one was submitted by hand — the cadence has never fired.`
      : 'The evaluation read did not answer, so no model can be shown as submitted or not.',
    isBreak: false,
    selectable: true,
    ctaLabel: 'See the models with a job',
  };

  const scoreStage: LoopStageView = {
    stage: 'score',
    ...STAGE_META.score,
    count: scored,
    denominator: total,
    countLabel: null,
    health: isMeasured(scored) ? 'measured' : 'unknown',
    method: 'Spine field records_scored !== null — a completed job whose S3 output parsed.',
    state: isMeasured(scored)
      ? `${formatCount(scored)} model(s) carry a parsed quality and safety mean. A model ` +
        `with a completed job whose output did not parse is NOT counted here.`
      : 'The evaluation read did not answer, so no score can be claimed for any model.',
    isBreak: false,
    selectable: true,
    ctaLabel: 'See the scored models',
  };

  const gateStage: LoopStageView = {
    stage: 'gate',
    ...STAGE_META.gate,
    count: funnel ? funnel.gate_pass : null,
    denominator: total,
    countLabel: null,
    health: funnel ? 'measured' : 'unknown',
    method: onboarding?.thresholds
      ? `Judged against POLICY thresholds: ${onboarding.thresholds.describe}.`
      : 'The policy thresholds were not published with this response.',
    state: funnel
      ? `${funnel.gate_pass} cleared, ${funnel.gate_fail} failed, ` +
        `${funnel.gate_undecidable} cannot be judged, ${funnel.not_evaluated} never evaluated ` +
        `— ${gatedCount(funnel)} of ${funnel.total} have a verdict at all.`
      : 'The model population could not be read, so no verdict count exists.',
    isBreak: false,
    selectable: true,
    ctaLabel: 'See every verdict',
  };

  const approveStage: LoopStageView = {
    stage: 'approve',
    ...STAGE_META.approve,
    count: approval.count,
    denominator: total,
    countLabel: null,
    health: isMeasured(approval.count) ? 'measured' : 'unknown',
    method: 'Approval store read per model; predicate approved === true. A null is UNKNOWN, ' +
      'never a rejection.',
    state: isMeasured(approval.count)
      ? `${formatCount(approval.count)} model(s) carry a recorded approval` +
        (approval.unknown > 0
          ? `, and ${approval.unknown} could not be read — so this is a floor.`
          : '. The store answered; it holds no deploy decision for any other model.')
      : 'The approval read did not answer. No model is approved AND no model is rejected — ' +
        'approval is simply unknown.',
    isBreak: false,
    selectable: true,
    ctaLabel: 'See what is awaiting sign-off',
  };

  const operateStage: LoopStageView = {
    stage: 'operate',
    ...STAGE_META.operate,
    count: production.count,
    denominator: total,
    countLabel: null,
    health: isMeasured(production.count) ? 'measured' : 'unknown',
    method: invocationMethod,
    state: isMeasured(production.count)
      ? `${formatCount(production.count)} model(s) were actually invoked in the window` +
        (production.unknown > 0
          ? `, and ${production.unknown} could not be read — so this is a floor.`
          : '.') +
        (onboarding?.invocations_truncated
          ? ' The per-model grouping hit its row cap, so a model shown as not in production ' +
            'may simply have fallen off the list.'
          : '')
      : 'The invocation read did not answer, so production use is unknown for every model.',
    isBreak: false,
    selectable: true,
    ctaLabel: 'See what is serving traffic',
  };

  const byStage: Record<LoopStage, LoopStageView> = {
    schedule: scheduleStage,
    submit: submitStage,
    score: scoreStage,
    gate: gateStage,
    approve: approveStage,
    operate: operateStage,
    enforce: enforceStage(),
  };

  return LOOP_STAGES.map((s) => byStage[s]);
}

// ─────────────────────────── the drop-off, and the inversion in it ────────────────────

export interface DropOffStep {
  key: string;
  label: string;
  /** null = NOT MEASURED. Never 0. */
  count: number | null;
  /** Why this number is what it is, with its predicate. */
  method: string;
}

export interface DropOff {
  steps: DropOffStep[];
  /** The population every step is drawn against. null when the spine did not answer. */
  total: number | null;
  /**
   * true  => MORE models are in production than have ever been approved.
   * false => approvals cover production.
   * null  => one of the two reads did not answer, so the comparison cannot be made.
   */
  moreOperatedThanApproved: boolean | null;
  /** The headline sentence, or null when it cannot honestly be asserted. */
  sentence: string | null;
}

/**
 * The drop-off ladder and the inversion inside it.
 *
 * `moreOperatedThanApproved` is TRI-STATE. A `false` would be a claim that approvals cover
 * production, and asserting that from an unread approval store is precisely the flattering
 * error this module exists to prevent — so either read missing yields null and the
 * headline sentence is withheld rather than softened.
 */
export function dropOff(
  data: AwsModelOnboardingResponse | null,
  spineMeasured: boolean,
): DropOff {
  const spineOk = spineMeasured && data !== null;
  if (!spineOk) {
    return {
      steps: [],
      total: null,
      moreOperatedThanApproved: null,
      sentence: null,
    };
  }
  const funnel = data.funnel;
  const submitted = submittedCounts(data);
  const approval = approvedCount(data);
  const production = inProductionCount(data);

  const steps: DropOffStep[] = [
    {
      key: 'candidates',
      label: 'Candidates',
      count: funnel.total,
      method: 'Every model the catalog and the profile list name — the one population.',
    },
    {
      key: 'submitted',
      // "has a job" is in the LABEL and not only the method, because this rung and the
      // spine ladder's `by_stage.evaluated` rung are DIFFERENT AXES and disagree loudly:
      // 25 models have an evaluation job, while `by_stage.evaluated` is 2 (the models that
      // have one and have not yet reached a gate verdict). A reader comparing this chart
      // to a ladder elsewhere would otherwise conclude one of the two is broken.
      // "(has a job)" was explaining our data model in an axis label. The tooltip on the
      // row already says the predicate is a completed evaluation job.
      label: 'Evaluated',
      count: submitted.models,
      method: 'eval_job_count > 0 — at least one evaluation job exists for the model. This ' +
        'is NOT the spine ladder\'s `evaluated` rung, which counts only models that have ' +
        'a job and no gate verdict yet.',
    },
    {
      key: 'cleared',
      label: 'Cleared the gate',
      count: funnel.gate_pass,
      method: 'gate_verdict === pass against the policy thresholds.',
    },
    {
      key: 'approved',
      label: 'Approved',
      count: approval.count,
      method: 'approved === true in the approval store. A null is unknown, not a rejection.',
    },
    {
      key: 'operated',
      label: 'In production',
      count: production.count,
      method: 'in_use === true from the invocation read.',
    },
  ];

  const more =
    isMeasured(approval.count) && isMeasured(production.count)
      ? (production.count as number) > (approval.count as number)
      : null;

  const sentence =
    more === true
      ? `${formatCount(production.count)} model(s) are in production and ` +
        `${formatCount(approval.count)} have ever been approved. More models are running ` +
        `than have been signed off, and nothing in the loop prevents that.`
      : more === false
        ? `Every model in production (${formatCount(production.count)}) is covered by a ` +
          `recorded approval (${formatCount(approval.count)}).`
        : null;

  return { steps, total: funnel.total, moreOperatedThanApproved: more, sentence };
}

// ─────────────────────────── the loop's own health ────────────────────────────────────

export interface InversionView {
  key: string;
  label: string;
  /** null = CANNOT TELL. Never 0. */
  value: number | null;
  denominator: number | null;
  severity: 'unknown' | 'none' | 'present';
  hint: string;
}

/**
 * The two inversions, each with its denominator.
 *
 * Both are nullable in the funnel and null means CANNOT TELL. These are the loop's health
 * in a way the stage counts are not: a tidy ladder hides them completely, because
 * "in production" and "evaluated" are different axes and a model can sit high on one and
 * off the other entirely.
 */
export function inversions(funnel: AwsOnboardingFunnel | null): InversionView[] {
  if (!funnel) return [];
  return [
    {
      key: 'in_use_unevaluated',
      label: 'In production with NO evaluation',
      value: funnel.in_use_unevaluated ?? null,
      denominator: funnel.total,
      severity: inversionSeverity(funnel.in_use_unevaluated),
      hint: 'Being invoked while nothing has been measured about its quality or safety.',
    },
    {
      key: 'evaluated_unused',
      label: 'Evaluated and never used',
      value: funnel.evaluated_unused ?? null,
      denominator: funnel.total,
      severity: inversionSeverity(funnel.evaluated_unused),
      hint: 'Inference was paid for and no workload reads the result. Waste, not risk.',
    },
    {
      key: 'in_use_unapproved',
      label: 'In production with no approval',
      value: funnel.in_use_unapproved ?? null,
      denominator: funnel.total,
      severity: inversionSeverity(funnel.in_use_unapproved),
      hint: 'Running without a recorded deploy decision. This is what Enforce would stop.',
    },
  ];
}

export interface ReadState {
  key: string;
  label: string;
  measured: boolean;
  /** What a false measurement costs the reader, so it is never just a grey dot. */
  consequence: string;
}

/**
 * WHICH READS DID NOT ANSWER, and what each one costs.
 *
 * This is what stops a degraded loop from looking healthy: if the dependency read dies,
 * every panel above still renders and only this says so. For dependencies in particular
 * the stakes are asymmetric — "no dependents" is a green light to retire a model and
 * "we could not look" is the opposite instruction, and an empty list renders identically
 * for both.
 */
export function readStates(input: {
  spineMeasured: boolean;
  driftMeasured: boolean;
  dependenciesMeasured: boolean;
  automationMeasured: boolean;
}): ReadState[] {
  return [
    {
      key: 'spine',
      label: 'The model list',
      measured: input.spineMeasured,
      consequence:
        'The population itself is unknown, so every count on this page is unfounded.',
    },
    {
      key: 'drift',
      label: 'Drift series',
      measured: input.driftMeasured,
      consequence:
        'A model with no drift series is unexplained: it may have no evaluation history, ' +
        'or the read may simply have failed. These are opposite facts.',
    },
    {
      key: 'dependencies',
      label: 'Dependencies',
      measured: input.dependenciesMeasured,
      consequence:
        'Dependents are UNKNOWN, not none. "Nothing uses this model" is a green light to ' +
        'retire it; "we could not look" is the opposite instruction.',
    },
    {
      key: 'automation',
      label: 'Re-evaluation schedule',
      measured: input.automationMeasured,
      consequence:
        'Whether a recurring probe exists cannot be stated. This is not "no schedule".',
    },
  ];
}

/** Reads that did not answer. Empty array means every source answered. */
export function unansweredReads(input: {
  spineMeasured: boolean;
  driftMeasured: boolean;
  dependenciesMeasured: boolean;
  automationMeasured: boolean;
}): ReadState[] {
  return readStates(input).filter((r) => !r.measured);
}

/**
 * The policy-provenance lines to render VERBATIM, in order, deduplicated.
 *
 * A threshold a human chose is POLICY, not measurement. Both payloads carry their own
 * provenance string and both are reproduced word for word — paraphrasing a provenance
 * statement is how "chosen by an operator" becomes "the system determined".
 */
export function policyProvenanceLines(
  thresholds: AwsOnboardingThresholds | null | undefined,
  automation: LoopAutomationPayload | null | undefined,
): string[] {
  const out: string[] = [];
  if (thresholds?.provenance) out.push(thresholds.provenance);
  if (automation?.policy_provenance) out.push(automation.policy_provenance);
  return out.filter((line, i) => out.indexOf(line) === i);
}

/**
 * Models in production with no evaluation, worst first — the rows behind the inversion.
 *
 * Keyed on `in_use === true`, never truthiness. Sorted by invocations with unknown
 * invocations LAST rather than as zero: a model whose invocation count did not parse is
 * not the least-used model, it is an unmeasured one.
 */
export function ungovernedInProduction(
  rows: AwsModelOnboardingRow[],
): AwsModelOnboardingRow[] {
  return rows
    .filter((r) => r.in_use === true && r.gate_verdict === 'not_evaluated')
    .sort((a, b) => {
      const av = isMeasured(a.invocations) ? (a.invocations as number) : -1;
      const bv = isMeasured(b.invocations) ? (b.invocations as number) : -1;
      return bv - av;
    });
}

// ─────────────────────────── the sunset clock, two dates kept apart ───────────────────
//
// THE CORRECTION OF 2026-11-03, AND WHY IT TOUCHED EVERY "EOL" STRING IN THIS MODULE.
// The spine field `eol_date` used to be populated from `modelLifecycle.legacyTime` — the
// date AWS MARKED a model legacy, which is 181-185 days EARLIER than the date it stops
// serving. So every "EOL <date>" on this surface printed a date already in the PAST, and
// the only reason it looked plausible is that nothing counted down from it. The backend
// now publishes both dates under their own names:
//
//   eol_date  = modelLifecycle.endOfLifeTime  the model STOPS SERVING. The ONLY date a
//                                             countdown may use.
//   legacy_at = modelLifecycle.legacyTime     AWS MARKED it legacy. Past by construction
//                                             for every LEGACY model, so it is provenance
//                                             and never a deadline.
//
// MEASURED LIVE 2026-11-03 by the briefing author via `list_foundation_models` in
// us-east-1 and us-east-2: 13 LEGACY catalog rows collapse to 8 canonical models; 0 of
// the 8 lack an `endOfLifeTime`, and 0 of 208 ACTIVE models carry one. The soonest sunset
// is 2026-11-26 and THREE models stop serving in November.
//
// A CORRECTION TO THAT BRIEFING, because it changes how the sort has to be gated. The
// briefing said the legacy-mark order and the sunset order are different permutations of
// the live 8 ("marengo sorts LAST of the three by EOL date"). They are NOT. Every one of
// the 8 gaps is 181-185 days and the smallest inter-model spacing is one day, so the two
// orderings are IDENTICAL on today's estate — marengo is third by both. A regression from
// `eol_date` back to `legacy_at` would therefore be INVISIBLE against live data, which is
// why the sort gate in the test file uses a SYNTHETIC pair whose two orderings disagree.
// Nothing in the AWS contract fixes that gap, so the sort key still matters.
//
// DUPLICATION, DELIBERATE AND NARROW — AND THE TWO ARE NOT INTERCHANGEABLE.
// `dossier/modelDossierDerive.ts` carries its own `wholeDaysUntil`. An earlier version of
// this comment said it had "the same semantics"; that is NOT true and the difference is
// one day on a real input. `wholeDaysUntil` uses `Math.trunc`, `daysUntil` below uses
// `Math.floor`, and both choices are deliberate on their own side:
//
//   future sunset  identical — all 8 live models are in the future, so the two agree
//                  everywhere the surfaces currently overlap
//   PAST sunset    they differ by exactly one. A model 29d 4h dead is -29 under trunc
//                  (toward zero) and -30 under floor, so this file renders "stopped
//                  serving 30 day(s) ago" where the dossier renders 29.
//
// Do NOT "unify" them by swapping one for the other without deciding which direction the
// consuming sentence needs; `floor` is chosen here because every string this module feeds
// is a count of WHOLE days remaining, and rounding a partial day toward zero would hand a
// reader a day they do not have.
//
// These are four-line primitives in files owned separately. Collapsing them into a shared
// util is worth doing when there is a consumer that is not a label site, and it would have
// to resolve the trunc/floor choice first — which is a decision, not a cleanup.

/** Rendered where AWS published no `endOfLifeTime`. Never a date, never a zero. */
export const SUNSET_NOT_PUBLISHED = 'no sunset date published';

/**
 * A day, `YYYY-MM-DD`, or null.
 *
 * `String(x).slice(0, 10)` is what four of these label sites used to do, and it will
 * happily print the first ten characters of anything — `'LEGACY'`, `'null'`, `'None'` —
 * as though it were a date. The shape is checked first so a non-date degrades to null and
 * the caller has to say "not published" rather than print a fragment.
 */
export function isoDay(iso: string | null | undefined): string | null {
  if (iso === null || iso === undefined || iso === '') return null;
  return /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : null;
}

/**
 * Whole days from `nowMs` UNTIL an instant, or null.
 *
 * null for a missing OR unparseable date — never 0 and never NaN. `Date.parse('nonsense')`
 * is NaN, and a NaN under `|| 0` renders as "stops serving within 24 hours": a fabricated
 * alarm on the one field a retirement decision rests on. A MEASURED 0 is real and means
 * the sunset is inside the next day.
 *
 * FLOORED toward now rather than negated from an elapsed count: `-Math.floor(now - t)` is
 * a ceil, so a sunset 22 hours out would come back as 1 whole day you do not have.
 */
export function daysUntil(iso: string | null | undefined, nowMs: number): number | null {
  if (iso === null || iso === undefined || iso === '') return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.floor((t - nowMs) / 86_400_000);
}

/**
 * The countdown as words. FOUR outputs for four distinct facts.
 *
 *   null   -> 'no sunset date published'        nothing was measured to count down from
 *   n < 0  -> 'stopped serving N day(s) ago'    the sunset has passed
 *   0      -> 'stops serving within a day'      a MEASURED zero, and a real emergency
 *   n > 0  -> 'N day(s) left'
 *
 * `days ?? 0` would collapse the first into the third and turn an unpublished date into
 * the most alarming string available.
 */
export function formatDaysLeft(days: number | null): string {
  if (days === null) return SUNSET_NOT_PUBLISHED;
  if (days < 0) return `stopped serving ${Math.abs(days)} day(s) ago`;
  if (days === 0) return 'stops serving within a day';
  return `${days} day(s) left`;
}

/**
 * Both lifecycle dates in one sentence, each labelled with the AWS field it came from.
 *
 * This is the tooltip behind every short "sunsets <day>" string in the module. The short
 * form cannot say WHICH of the two dates it is showing, and before 2026-11-03 it was
 * showing the wrong one — so the long form names the field, says which date is the
 * deadline, and says in words that the other one is not.
 */
export function sunsetDetail(row: AwsModelOnboardingRow, nowMs: number): string {
  const eolDay = isoDay(row.eol_date);
  const legacyDay = isoDay(row.legacy_at);
  const sunset = eolDay
    ? `Stops serving ${eolDay} — ${formatDaysLeft(daysUntil(row.eol_date, nowMs))} ` +
      `(AWS modelLifecycle.endOfLifeTime).`
    : 'AWS published no modelLifecycle.endOfLifeTime for this model, so there is no ' +
      'sunset date to count down to. That is unknown, not "no deadline".';
  const marked = legacyDay
    ? ` AWS marked it ${row.lifecycle ?? 'non-ACTIVE'} on ${legacyDay} ` +
      `(modelLifecycle.legacyTime) — provenance, not a deadline.`
    : ' AWS published no modelLifecycle.legacyTime for this model.';
  return sunset + marked;
}

/**
 * LEGACY models that publish a real sunset date, SOONEST SUNSET FIRST.
 *
 * Sorted on `eol_date`, which since 2026-11-03 is `endOfLifeTime`. Sorting on `legacy_at`
 * would be a different question — the order AWS announced them — and on the live estate it
 * happens to give the same answer, so see the section note above before trusting a green
 * suite on this.
 *
 * THE CONJUNCTION IS KEPT EVEN THOUGH IT IS CURRENTLY REDUNDANT. `eol_date != null` is
 * measured to be exactly equivalent to LEGACY today (0 of 8 LEGACY rows lack a date, 0 of
 * 208 ACTIVE rows carry one), so either half alone would select the same 8 rows. Both stay
 * because each one guards a different half of what the caller RENDERS: the panel heading
 * says "LEGACY model(s)", so dropping the status test would let an ACTIVE model with an
 * announced sunset sit under a LEGACY heading, and the panel's entire content is a date,
 * so dropping the date test would put a LEGACY row with nothing to show into it. The
 * equivalence is also a measurement of one catalog on one day, not an AWS invariant —
 * AWS can announce an end of life before flipping the status.
 */
export function legacyWithEol(rows: AwsModelOnboardingRow[]): AwsModelOnboardingRow[] {
  return rows
    .filter((r) => r.lifecycle === 'LEGACY' && !!r.eol_date)
    .sort((a, b) => String(a.eol_date).localeCompare(String(b.eol_date)));
}

export interface LegacySunset {
  /** The spine row, so a caller can reach the rest of it without a second lookup. */
  row: AwsModelOnboardingRow;
  modelId: string;
  /** `endOfLifeTime` as a day. The date the model STOPS SERVING. */
  eolDay: string | null;
  /** `legacyTime` as a day. PROVENANCE — always in the past, never a countdown. */
  legacyDay: string | null;
  /** Whole days until the sunset. null = not published. NEVER 0 for a missing date. */
  daysLeft: number | null;
  daysLeftText: string;
  /** `in_use === true`, never truthiness. A null in_use is not "idle". */
  inProduction: boolean;
  /** Both dates, each labelled with its AWS field. The tooltip the short form needs. */
  detail: string;
}

/**
 * The sunset queue the loop renders: LEGACY models with a real end-of-life date, soonest
 * first, each carrying its countdown AND the legacy-mark date it is so easily confused
 * with.
 *
 * `nowMs` is injected rather than read from `Date.now()` so the countdown is a pure
 * function of its inputs and a test can stand on a fixed day.
 */
export function legacySunsets(
  rows: AwsModelOnboardingRow[],
  nowMs: number,
): LegacySunset[] {
  return legacyWithEol(rows).map((row) => {
    const daysLeft = daysUntil(row.eol_date, nowMs);
    return {
      row,
      modelId: row.model_id,
      eolDay: isoDay(row.eol_date),
      legacyDay: isoDay(row.legacy_at),
      daysLeft,
      daysLeftText: formatDaysLeft(daysLeft),
      inProduction: row.in_use === true,
      detail: sunsetDetail(row, nowMs),
    };
  });
}

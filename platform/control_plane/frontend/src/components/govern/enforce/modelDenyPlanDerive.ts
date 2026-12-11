/**
 * Pure derivations for the model deny PLAN surface — stage 7 of the model control loop.
 *
 * `GET /govern/enforcement/model-deny-plan` existed with ZERO consumers in `frontend/src`
 * until this file: not a component, not a client wrapper, nothing. The backend had built
 * the one artifact a reviewer needs before authorising a preventive control, and the Enforce
 * section rendered four sentences of prose instead.
 *
 * ## WHAT THIS SURFACE IS, AND WHAT IT IS NOT
 *
 * It is a READ. Nothing is attached and nothing is enforced.
 *
 * CORRECTED 2026-11-11. This paragraph used to continue: "and the deployment has no code
 * path that could attach anything — `apply_plan` raises `NotImplementedError`. So there is
 * no confirm control here and no apply arm to build later without a backend change first."
 * The backend change happened (`ebae48c3`), `apply_plan` no longer exists, and the apply
 * arm is mounted by `ModelDenyPlanPanel` — so every sentence of that was false while this
 * docblock still asserted it. Quoted rather than deleted, because a correction that cannot
 * be compared to what it replaced is how the same claim returns.
 *
 * SUPERSEDED 2026-11-12, and by a line further down THIS FILE rather than by anything new.
 * It read: "The loop still does not close at stage 7 — nothing is attached, and the arm
 * refuses while the plan is a floor."
 *
 * The second clause is false and `applyReadiness` below says so at the `complete` arm: the
 * 2026-11-11 split of `coverage_gaps` out of `plan_incomplete_reasons` means a measured
 * limit on REACH "is not a missing input and no longer refuses an apply". A floor plan is
 * reviewable and appliable. So this docblock asserted a refusal that the function it
 * documents had stopped performing — the two were ~490 lines apart in one file, which is
 * the same distance-within-one-component shape as the `NO_APPLY_PATH` defect quoted above.
 *
 * WHAT IS TRUE: nothing is attached (the 2026-11-11 write to nine roles was reverted and
 * each read back), and the arm refuses on its own published conditions, which are live
 * state and deliberately not restated here. What this file adds is the ability to see
 * exactly WHAT would be denied, WHOSE roles it would reach, and what it would cost in
 * live traffic.
 *
 * ## THE FIVE WAYS THIS SURFACE COULD LIE, EACH WITH THE FUNCTION THAT STOPS IT
 *
 *   1. `models_in_use_denied` is nullable, and `?? 0` turns "we could not tell whether this
 *      stops production traffic" into "this stops no production traffic" — the most
 *      flattering available reading, produced at the exact moment the read went blind.
 *      `productionBlastRadius` has THREE arms and never collapses the null one.
 *   2. `affected_principals` is null — never `[]` — for a failed discovery. An empty list
 *      renders as "nothing would be affected", i.e. safe to apply. `principalPartition`
 *      returns an `unknown` kind and carries the backend's own reason.
 *   3. A ZERO denial count is produced both by a clean estate and by an approval read that
 *      did not answer. `models_undecidable` is what makes the two distinguishable, so
 *      `undecidableFact` renders it as a finding rather than filtering an empty bucket.
 *   4. `idempotency_key` must be absent whenever `plan_complete` is false. If a payload
 *      ever carries both, `applyReadiness` reports the CONTRADICTION instead of the key.
 *   5. `enforced` and `attached` are literal constants on the backend, so a `true` from
 *      either means the contract broke. `attachmentClaim` renders that as a conflict and
 *      never as a reassurance.
 *
 * ## THE RULE IS NOT A DISPLAY PREFERENCE
 *
 * Measured live 2026-11-05 through this endpoint, same account, minutes apart:
 *
 *     gate_verdict_fail        2 of 134 denied    0 in use    document 2 ARNs
 *     no_recorded_approval   133 of 134 denied    7 IN USE    document 133 ARNs, 9.2KB
 *
 * So the narrow rule plans a control that stops nothing, and the wide one plans a control
 * that stops seven models' worth of live traffic. Both are honest; they answer different
 * questions. `RULE_OPTIONS` is ordered narrowest first because that is the backend default
 * and because a wide document is the one a reader might copy.
 *
 * Backend contract: backend/src/models/govern_model_enforcement.py.
 * Gated by src/tests/test_model_deny_plan_derive.test.ts.
 */

import type {
  AwsAffectedPrincipal,
  AwsModelDenyPlanResponse,
  ModelDenyRule,
} from '../../../api/client';

/** Rendered wherever a read did not answer. Never "0", never blank. */
export const NOT_MEASURED = 'not measured';

/** Tone of a fact. `unknown` is its own tone, because it is not a mild `warn`. */
export type DenyTone = 'critical' | 'warn' | 'ok' | 'unknown' | 'neutral';

/** One labelled fact, with its method in `tip` rather than in body copy. */
export interface DenyFact {
  label: string;
  value: string;
  tone: DenyTone;
  tip: string;
}

/**
 * The three rules, NARROWEST FIRST.
 *
 * `hint` is the trade-off a reader needs before switching, not a restatement of the label.
 * The backend's own `rule_describe` and `selection_describe` are longer and are rendered
 * from the response for whichever rule actually ran — these are for the control itself,
 * which has to be readable before a plan exists.
 */
export const RULE_OPTIONS: readonly { id: ModelDenyRule; label: string; hint: string }[] = [
  {
    id: 'gate_verdict_fail',
    label: 'Failed its evaluation',
    hint: 'The narrowest rule, and the default. Only models an evaluation judged to have '
      + 'failed. A model that was never evaluated is NOT selected: that is an absence of '
      + 'evidence, not an adverse finding.',
  },
  {
    id: 'no_recorded_approval',
    label: 'No approval on record',
    hint: 'Much wider here: every model the approval store answered about and holds no '
      + 'approval for. A model whose approval read did not answer is never selected.',
  },
  {
    id: 'no_approval_or_gate_fail',
    label: 'Either of the above',
    hint: 'The union, and the widest. Use it to see the ceiling of what a preventive '
      + 'control could cover, not as a document to act on.',
  },
];

/** Every rule id the control offers, for the gate that asserts none was quietly dropped. */
export const RULE_IDS: readonly ModelDenyRule[] = RULE_OPTIONS.map(r => r.id);

/**
 * THE HEADLINE, and it is deliberately not derived from any count.
 *
 * `enforced` and `attached` are literal `False` constants in the backend model, so there
 * is no input that can flip them. If one ever arrives `true`, the contract this whole
 * surface rests on has broken, and the right rendering is an alarm — not the reassuring
 * statement, which would then be a lie printed over the evidence that it is one.
 */
export function attachmentClaim(plan: AwsModelDenyPlanResponse): {
  kind: 'nothing_attached' | 'contract_conflict';
  tone: DenyTone;
  headline: string;
  detail: string;
} {
  if (plan.enforced || plan.attached) {
    return {
      kind: 'contract_conflict',
      tone: 'critical',
      headline: 'This response contradicts itself — do not read it as a plan',
      detail: `The plan endpoint reported enforced=${plan.enforced} attached=${plan.attached}. `
        + 'Both are constants that no input can change, so one of them arriving true means '
        + 'the response did not come from the plan path this surface knows how to read. '
        + 'Treat the attachment state of this account as unknown until it is checked in IAM.',
    };
  }
  return {
    kind: 'nothing_attached',
    tone: 'neutral',
    headline: 'Nothing is attached and nothing is enforced',
    detail: plan.statement,
  };
}

/**
 * THE NUMBER A REVIEWER ANCHORS ON: would applying this stop live traffic.
 *
 * Three arms, and the third is the whole reason this function exists. `models_in_use_denied`
 * is null when the invocation read did not answer, and `?? 0` would publish "stops no
 * traffic" — on an inverted metric a fabricated zero is the most flattering possible value.
 */
export function productionBlastRadius(plan: AwsModelDenyPlanResponse): {
  kind: 'stops_traffic' | 'stops_nothing' | 'unknown';
  tone: DenyTone;
  value: string;
  headline: string;
  detail: string;
} {
  const n = plan.models_in_use_denied;
  if (n === null || n === undefined) {
    return {
      kind: 'unknown',
      tone: 'unknown',
      value: NOT_MEASURED,
      headline: 'Whether this would stop live traffic is unknown',
      detail: 'The invocation read did not answer, so how many of the selected models are '
        + 'actually being called could not be measured. This is NOT zero, and a plan in '
        + 'this state is not a reviewable blast radius.',
    };
  }
  if (n > 0) {
    return {
      kind: 'stops_traffic',
      tone: 'critical',
      value: String(n),
      headline: `${n} of the selected models are being called right now`,
      detail: 'Applying this would stop live traffic on them. Each is listed below with its '
        + 'own evidence, so the cost of the control can be weighed per model rather than in '
        + 'aggregate.',
    };
  }
  return {
    kind: 'stops_nothing',
    tone: 'ok',
    value: '0',
    headline: 'None of the selected models is being called',
    detail: 'The invocation read answered and found no traffic on any selected model, so '
      + 'applying this would stop nothing that is running today.',
  };
}

/**
 * The model side, as facts rather than a paragraph.
 *
 * `models_total` is the DENOMINATOR and it includes retired models, which the governance
 * funnel's own total excludes — the two differ by exactly the retired count and both sides
 * are published. A null denominator renders as not measured, so a count never floats
 * without the thing it is a count of.
 *
 * ── THE TWO ARRAY-LENGTH FACTS WERE THE ONLY UNGATED FIGURES ON THIS SURFACE. 2026-11-20 ─
 * Every SCALAR here was already three-state (`models_denied_by_rule`,
 * `models_denied_retired_in_use`, `models_total` are all `null` when unmeasured, and each
 * arm checks it). The two LENGTHS were not, because an array cannot be null on the wire:
 * `models_denied` and `models_undecidable` arrive as `[]` on a degrade, so `.length` is a
 * perfectly well-typed 0 that no null check can catch.
 *
 * Measured by reading the service rather than by inference:
 * `govern_model_enforcement_service.py:506` sets `models_measured = spine_live and
 * bool(rows)` and `:521` iterates `rows`, so when the onboarding spine does not answer
 * `rows` is empty and BOTH lists are empty BY CONSTRUCTION. `:909` then computes
 * `live = models_measured and principals_measured`.
 *
 * WHAT THAT PUBLISHED: `Would be denied 0 of not measured` and `Could not be judged 0`,
 * both with `tone: 'ok'`, which `TONE_CLASS` paints EMERALD. Two green zeros asserting a
 * clean estate at the moment the surface lost the ability to see one — and the second is
 * the worse of the two, because `models_undecidable` is the very bucket that exists to
 * make a zero denial count readable. A green "0 could not be judged" says "every model was
 * judged", which is the strongest possible claim and was made from no evidence at all.
 *
 * `undecidableFact` BELOW ALREADY GATED ON `models_measured` and returned
 * "The model read failed, so every model number here is unknown". So the correct test
 * existed in this file, thirty lines away, over the same payload — and the panel rendered
 * that sentence as a chip BESIDE the two emerald zeros it contradicted.
 *
 * `models_measured` is used rather than `live`, deliberately: `live` also folds in
 * `principals_measured`, and the principal half has its own facts. A failed principal
 * discovery must not blank a model count that was genuinely read.
 */
export function modelFacts(plan: AwsModelDenyPlanResponse): DenyFact[] {
  const total = plan.models_total;
  const denied = plan.models_denied.length;
  const undecidable = plan.models_undecidable.length;
  // THE WHOLE SET GOES UNKNOWN TOGETHER, not fact by fact. The spine is the single input
  // behind all four, so a per-fact decision would be four copies of one question — and
  // mixing a measured figure with an unmeasured one inside a four-tile row is how a reader
  // comes to read them all as measured.
  if (!plan.models_measured) {
    // NO INTERNAL VOCABULARY IN A RENDERED STRING. This said "the onboarding spine did not
    // answer", and `test_model_prose_density.test.ts` bans that word from anything a reader
    // sees for a good reason: it names a thing only this codebase has. `undecidableFact`
    // below already says "The model read failed", which is the user-facing phrasing.
    const tip = 'NOT MEASURED. The model inventory read did not answer, so which models the '
      + 'rule selects is unknown rather than none. The 0 this used to show was an empty '
      + 'list, not a measurement, and it was painted emerald.';
    return [
      { label: 'Would be denied', value: NOT_MEASURED, tone: 'unknown', tip },
      { label: 'Selected by the rule', value: NOT_MEASURED, tone: 'unknown', tip },
      { label: 'Retired and still called', value: NOT_MEASURED, tone: 'unknown', tip },
      {
        label: 'Could not be judged',
        value: NOT_MEASURED,
        tone: 'unknown',
        tip: tip + ' This bucket in particular: a green 0 here claimed that every model was '
          + 'judged, which is the strongest statement this surface can make.',
      },
    ];
  }
  const facts: DenyFact[] = [
    {
      label: 'Would be denied',
      value: total === null || total === undefined ? `${denied} of ${NOT_MEASURED}` : `${denied} of ${total}`,
      // `ok` ONLY WHEN THE COUNT IS ALSO COMPLETE. A measured 0 denied is good news; a
      // measured 0 denied WITH unjudged models is a floor, and `undecidableFact` says as
      // much in words. Emerald beside that sentence contradicted it, so the tone follows
      // the same fact: `warn`, not `ok`, while anything is unjudged.
      tone: denied > 0 ? 'warn' : undecidable > 0 ? 'warn' : 'ok',
      tip: 'Models the stated rule or the retirement arm selected, over every model '
        + 'considered — which includes models already retired, so this denominator is '
        + 'larger than the governance funnel total by exactly the retired count.'
        + (denied === 0 && undecidable > 0
          ? ` This 0 is a FLOOR: ${undecidable} model(s) could not be judged, so the rule`
            + ' may well select one of them once the missing evidence arrives.'
          : ''),
    },
    {
      label: 'Selected by the rule',
      value: plan.models_denied_by_rule === null || plan.models_denied_by_rule === undefined
        ? NOT_MEASURED
        : String(plan.models_denied_by_rule),
      tone: 'neutral',
      tip: 'Of the models above, how many the rule you chose selected. The remainder came '
        + 'from the retirement arm, which fires under every rule including the narrowest.',
    },
    {
      label: 'Retired and still called',
      value: plan.models_denied_retired_in_use === null || plan.models_denied_retired_in_use === undefined
        ? NOT_MEASURED
        : String(plan.models_denied_retired_in_use),
      tone: (plan.models_denied_retired_in_use ?? 0) > 0 ? 'critical' : 'neutral',
      tip: 'A model somebody recorded a decision to retire that is still measured in '
        + 'production use — a retirement nobody enforced, and the strongest case for this '
        + 'control existing. Null when either read did not answer, never 0.',
    },
    {
      label: 'Could not be judged',
      // Reachable only on the measured branch now, so this 0 is a real one: the spine
      // answered and the rule decided about every model it listed. That is the only state
      // in which an emerald zero here is a true statement.
      value: String(undecidable),
      tone: undecidable > 0 ? 'warn' : 'ok',
      tip: 'Models the rule could not decide about, because the evidence it needs was not '
        + 'measured. This bucket is what makes a zero denial count readable: without it, an '
        + 'approval read that failed and an estate where everything is approved look the same.',
    },
  ];
  return facts;
}

/**
 * Why a zero denial count can be trusted, or cannot.
 *
 * Returned as a fact rather than a filtered-out empty list, because the EMPTY case is the
 * informative one: it is the only state in which "nothing is denied" means the estate is
 * clean rather than that a read failed.
 */
export function undecidableFact(plan: AwsModelDenyPlanResponse): {
  kind: 'all_judged' | 'some_unjudged' | 'nothing_measured';
  tone: DenyTone;
  headline: string;
} {
  if (!plan.models_measured) {
    return {
      kind: 'nothing_measured',
      tone: 'unknown',
      headline: 'The model read failed, so every model number here is unknown',
    };
  }
  const n = plan.models_undecidable.length;
  if (n > 0) {
    return {
      kind: 'some_unjudged',
      tone: 'warn',
      headline: `${n} ${n === 1 ? 'model' : 'models'} could not be judged, so this denial count is a floor`,
    };
  }
  return {
    kind: 'all_judged',
    tone: 'ok',
    headline: 'Every model was judged, so this denial count is complete for the rule chosen',
  };
}

/**
 * Whether the reasons attached to each denied model can be trusted.
 *
 * `retirements_measured: false` does not invalidate a denial — each rests on its own
 * measured evidence — but it does mean a retired model may be sitting in the list under
 * the WRONG reason. That distinction is too fine for a tone alone, so it gets a sentence.
 */
export function attributionClaim(plan: AwsModelDenyPlanResponse): {
  trustworthy: boolean;
  tone: DenyTone;
  headline: string;
} {
  if (plan.retirements_measured) {
    return {
      trustworthy: true,
      tone: 'ok',
      headline: 'Each denial carries the reason that actually selected it',
    };
  }
  return {
    trustworthy: false,
    tone: 'warn',
    headline: 'The decision store did not answer, so the REASON on each row may be the wrong one',
  };
}

/** Plain-English label for an exclusion reason the backend sends as an enum value. */
export function exclusionLabel(reason: string | null): string {
  switch (reason) {
    case 'never_deny':
      return 'Protected — denying it would break the control itself';
    case 'default_service_role':
      return 'An AWS default role — a deny here is a trap for a later deployment';
    case 'outside_write_grant':
      return 'Out of reach — this deployment could not write a policy to it';
    default:
      return 'Excluded for an unrecognised reason';
  }
}

/**
 * The principal side. FOUR kinds, and `unknown` is not `none`.
 *
 * A null `affected_principals` is the single most dangerous fabrication available here: an
 * empty affected list reads as "safe to apply". So the null case returns `unknown` and
 * carries the backend's own `principals_unknown_reason` rather than a count of zero.
 */
export function principalPartition(plan: AwsModelDenyPlanResponse): {
  kind: 'unknown' | 'none_found' | 'partitioned';
  tone: DenyTone;
  headline: string;
  detail: string;
  inPlan: AwsAffectedPrincipal[];
  excluded: AwsAffectedPrincipal[];
} {
  const principals = plan.affected_principals;
  if (principals === null || principals === undefined) {
    return {
      kind: 'unknown',
      tone: 'unknown',
      headline: 'Who this would affect is unknown',
      detail: plan.principals_unknown_reason
        ?? 'Principal discovery did not answer. This is NOT an empty list: an empty list '
          + 'would mean the read ran and found nobody, which is the difference between '
          + 'safe to apply and not knowing.',
      inPlan: [],
      excluded: [],
    };
  }
  const inPlan = principals.filter(p => p.in_plan);
  const excluded = principals.filter(p => !p.in_plan);
  if (principals.length === 0) {
    return {
      kind: 'none_found',
      tone: 'warn',
      headline: 'Discovery ran and found no principal to attach to',
      detail: 'The reads answered and matched nobody, so this plan has no destination. That '
        + 'is a finding about discovery reach, not a clean estate — nothing stops a model '
        + 'being invoked by a principal no read here can see.',
      inPlan,
      excluded,
    };
  }
  return {
    kind: 'partitioned',
    tone: inPlan.length > 0 ? 'warn' : 'neutral',
    headline: `${inPlan.length} of ${principals.length} discovered roles would be written to`,
    detail: 'The rest were discovered and deliberately left out, each with the reason. They '
      + 'are reported rather than filtered, so the list can be seen to be the smallest '
      + 'correct one instead of an unexplained subset.',
    inPlan,
    excluded,
  };
}

/** Exclusion reasons with their counts, commonest first. Empty when nothing was excluded. */
export function exclusionGroups(plan: AwsModelDenyPlanResponse): { reason: string; label: string; count: number }[] {
  const principals = plan.affected_principals ?? [];
  const counts = new Map<string, number>();
  for (const p of principals) {
    if (p.in_plan) continue;
    const key = p.exclusion_reason ?? 'unknown';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, label: exclusionLabel(reason === 'unknown' ? null : reason), count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/**
 * How many discovered roles this deployment could NOT write a policy to, approval or not.
 *
 * A CAPABILITY measurement, not a choice, and the most useful number on the principal side:
 * it is the set enforcement cannot reach today. Null when discovery did not answer, because
 * a 0 would read as "everything is reachable".
 */
export function unreachableCount(plan: AwsModelDenyPlanResponse): number | null {
  const principals = plan.affected_principals;
  if (principals === null || principals === undefined) return null;
  return principals.filter(p => !p.within_write_grant).length;
}

/**
 * The completeness claim. `floor` is the only value the backend is specified to send.
 *
 * A FLOOR CAN PROVE A BREACH BUT NEVER COMPLIANCE, which is why this is rendered beside the
 * principal count every time rather than filed under a disclosure. If the value ever stops
 * being `floor`, this surface says it does not know what the new value means instead of
 * silently upgrading a floor to a complete blast radius.
 */
export function completenessClaim(plan: AwsModelDenyPlanResponse): {
  kind: 'floor' | 'unrecognised';
  tone: DenyTone;
  headline: string;
} {
  if (plan.principal_completeness === 'floor') {
    return {
      kind: 'floor',
      tone: 'warn',
      headline: 'This list is a floor, not a complete one: a role passed to a service by '
        + 'another principal cannot be discovered by any read here',
    };
  }
  return {
    kind: 'unrecognised',
    tone: 'unknown',
    headline: `The response claims completeness "${plan.principal_completeness}", which this `
      + 'surface has no basis to interpret — read the list as a floor',
  };
}

/**
 * The document. Counted, not just displayed.
 *
 * A reader needs the size before they open it: measured 2026-11-05, the widest rule renders
 * 133 resource ARNs and 9.2KB of JSON, which is not something to drop inline on a page.
 */
export function documentSummary(plan: AwsModelDenyPlanResponse): {
  present: boolean;
  name: string;
  resourceCount: number | null;
  bytes: number | null;
  json: string | null;
  headline: string;
} {
  const doc = plan.policy_document;
  if (!doc) {
    return {
      present: false,
      name: plan.policy_name,
      resourceCount: null,
      bytes: null,
      json: null,
      headline: 'No document, because nothing was selected for denial',
    };
  }
  const json = JSON.stringify(doc, null, 2);
  const statements = Array.isArray((doc as { Statement?: unknown }).Statement)
    ? ((doc as { Statement: unknown[] }).Statement)
    : [];
  let resources = 0;
  for (const s of statements) {
    const r = (s as { Resource?: unknown }).Resource;
    if (Array.isArray(r)) resources += r.length;
    else if (typeof r === 'string') resources += 1;
  }
  return {
    present: true,
    name: plan.policy_name,
    resourceCount: resources,
    bytes: json.length,
    json,
    headline: `${resources} model ARNs, ${json.length} bytes — the exact bytes that would be written`,
  };
}

/**
 * Whether this plan is reviewable as a blast radius, and whether a handle was issued.
 *
 * THE CONTRADICTION ARM IS THE POINT. The backend withholds `idempotency_key` whenever
 * `plan_complete` is false, precisely so an incomplete plan cannot hand out something that
 * looks ready to use. A payload carrying both is a broken contract, and rendering the key
 * anyway would pass that breakage straight through to whoever acts on it.
 */
export function applyReadiness(plan: AwsModelDenyPlanResponse): {
  kind: 'complete' | 'incomplete' | 'contradiction';
  tone: DenyTone;
  headline: string;
  reasons: string[];
  keyIssued: boolean;
} {
  if (!plan.plan_complete && plan.idempotency_key) {
    return {
      kind: 'contradiction',
      tone: 'critical',
      headline: 'This plan is incomplete yet carries a reuse handle — do not use the handle',
      reasons: plan.plan_incomplete_reasons,
      keyIssued: true,
    };
  }
  if (!plan.plan_complete) {
    return {
      kind: 'incomplete',
      tone: 'warn',
      headline: 'Incomplete — not a reviewable blast radius yet',
      reasons: plan.plan_incomplete_reasons,
      keyIssued: false,
    };
  }
  /**
   * COMPLETE DOES NOT MEAN TOTAL, and this arm is where that distinction could have been
   * lost. Added 2026-11-11 with the backend split of `coverage_gaps` out of
   * `plan_incomplete_reasons`: a measured limit on the control's REACH is not a missing
   * input and no longer refuses an apply — but it used to be the only thing keeping those
   * sentences on screen. Returning `reasons: []` here would have traded a permanently
   * refusing control for a silently over-claiming one, which is the worse of the two.
   *
   * So the gaps ride the `complete` arm. The headline deliberately keeps "every input
   * answered" (that is what completeness means) and does NOT say "nothing to worry
   * about": the tone is `ok` because the plan is reviewable, and the reasons beneath it
   * say what the Deny will not reach. `principal_completeness: floor` says the same thing
   * about the principal list and is rendered separately.
   */
  return {
    kind: 'complete',
    tone: 'ok',
    headline: plan.coverage_gaps.length > 0
      ? 'Every input answered — reviewable as written, with limits on what it reaches'
      : 'Every input answered, so this is reviewable as written',
    reasons: plan.coverage_gaps,
    keyIssued: !!plan.idempotency_key,
  };
}

/**
 * WHAT THE BUTTON BELOW IS, stated once so no rendered string invents a different reason.
 *
 * ── RENAMED AND REWRITTEN 2026-11-11. It was `NO_APPLY_PATH`, and it read:
 *   headline: "There is no control here to apply this"
 *   detail:   "This deployment has no code that can attach the policy — not a disabled
 *              button and not a dry-run default, but an absence. [...] so the plan is
 *              reviewed by a person before any apply path is built."
 *
 * That was false, and it was false ON THE SAME COMPONENT that mounted the apply arm:
 * `ModelDenyPlanPanel` rendered this card and then mounted `<ModelDenyApplyArm />` about
 * forty lines below it. The old text is quoted rather than deleted because the next author
 * to read a confident comment is the one who restates it.
 *
 * WHAT IS TRUE INSTEAD. `POST /govern/enforcement/model-deny-apply` exists, requires ADMIN,
 * defaults `dry_run` TRUE, and attaches an inline IAM Deny through `iam:PutRolePolicy`. The
 * half of the old reasoning that was always right — why a human reviews first — is kept
 * verbatim, because it is the argument for the refusals rather than for an absence.
 *
 * THE CURRENT REFUSAL IS DELIBERATELY NOT STATED HERE. Whether the arm can write today is
 * live state: `applyReadiness` derives it from the plan, and the arm publishes the server's
 * own refusal list. A constant asserting "it is refusing now" would be a hardcoded claim
 * about a value that can change, which is the defect this whole file exists to prevent.
 */
export const APPLY_ARM_CLAIM = {
  headline: 'Nothing is attached, and the control that would attach it is below',
  detail: 'This is not an absence and not a disabled button: the apply arm writes an inline '
    + 'IAM Deny on bedrock:InvokeModel through iam:PutRolePolicy, it requires ADMIN, and a '
    + 'dry run is the default. It REFUSES rather than warns while any condition is unclear, '
    + 'and it lists every blocking condition on itself rather than summarising them here. '
    + 'Attaching a deny on model invocation is a write into a governed account\'s identity '
    + 'layer, aimed at the same calls this platform and its evaluation probe depend on, so '
    + 'a person reviews the plan before the arm is armed.',
} as const;

/**
 * Every method and scope string the response carries, in one list.
 *
 * Returned as a complete set rather than rendered ad hoc, so the gate can assert the count
 * and a dropped disclosure fails a test instead of quietly vanishing from a card. The rule
 * this repo keeps re-learning: shrink what you RENDER, never what the derive RETURNS — these
 * belong behind a collapsed block, never deleted.
 */
export function disclosures(plan: AwsModelDenyPlanResponse): { label: string; text: string }[] {
  return [
    { label: 'What this rule selects', text: plan.rule_describe },
    { label: 'How the selection is built', text: plan.selection_describe },
    { label: 'How the roles were found', text: plan.principal_discovery_method },
    { label: 'What the document covers', text: plan.policy_document_note },
    { label: 'Where the reach and the evidence differ', text: plan.scope_note },
    { label: 'Method', text: plan.method },
  ];
}

/** Tailwind classes per tone. One map, so no card invents its own palette. */
export const TONE_CLASS: Record<DenyTone, string> = {
  critical: 'border-rose-200 bg-rose-50 text-rose-800',
  warn: 'border-amber-200 bg-amber-50 text-amber-800',
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  unknown: 'border-slate-300 border-dashed bg-slate-50 text-slate-700',
  neutral: 'border-slate-200 bg-white text-slate-700',
};

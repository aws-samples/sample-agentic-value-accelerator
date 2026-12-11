/**
 * Pure derivations for the model Approval Pipeline.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * The panel it backs replaced a FABRICATION. `ModelDrawer.tsx` used to render
 * "AI Governance Approval Pipeline — 9/9 gates complete" from `MODEL_DETAILS[id].approvalChain`,
 * a hand-typed array in `mockData.ts` (line ~497) whose nine steps are all `'approved'` with
 * dates in January 2026. It carried NO badge of any kind: the drawer's only `LiveDataBadge`s
 * sit on Deployed Inventory and Runtime, so a reader had nothing on screen telling them the
 * approval chain was seeded. A green 9/9 with no provenance marker is the most flattering
 * lie this surface could tell.
 *
 * Every rule below is INVISIBLE TO `tsc`. `approved ?? false`, `approved || false`,
 * `if (approved)` and `matches.length === 0 ? 'approved' : ...` are all perfectly typed and
 * each one destroys the distinction the feature rests on. Only a VALUE assertion catches
 * them, so they live here and are gated by
 * `src/tests/test_model_approval_derive.test.ts`.
 *
 * THE TWO TRAPS, BOTH MEASURED ON THIS ACCOUNT 2026-11-02
 * -------------------------------------------------------
 * 1. THE ENGINE FAILS OPEN. An action with no matching policy is NOT blocked — it proceeds
 *    with no sign-off at all. Measured via `POST /api/v1/approval-policies/match`:
 *    `{"resource_kind":"model","action":"deploy"}` returns one policy
 *    ("AVA Default: Model deploy requires approval"), while `action:"invoke"` returns
 *    `{"matches":[]}`. So model+deploy is governed and model+invoke is not, on the same
 *    account, in the same table. "Auto-approved by policy X" and "auto-approved because
 *    nothing matched" are opposite facts about whether anyone is accountable, so NOTHING
 *    here produces a mode without also producing WHICH POLICY produced it.
 *
 * 2. `matches: []` IS AMBIGUOUS AT THE TRANSPORT. `approval_policies.py:218` returns
 *    `{"matches": []}` with HTTP 200 when `APPROVAL_POLICIES_TABLE_NAME` is unset — byte
 *    identical to "the store was read and nothing matched". A read failure must never become
 *    the negative finding "ungoverned", and an unconfigured store must never become the
 *    reassuring finding "governed". `deriveGovernance` therefore REFUSES to judge on
 *    `matches` alone: it requires a corroborating `storeState`, which the panel obtains from
 *    `GET /approval-policies/list` — that route returns a `warning` key when the table is
 *    unset (`approval_policies.py:122`) and omits it when the table is real. Presence of
 *    `warning` is the only discriminator the HTTP surface offers, so it is the one used.
 *
 * A CORRECTION THIS MODULE ENCODES
 * --------------------------------
 * The live `model`+`deploy` policy carries NO `mode` attribute at all. Measured: 8 of the 9
 * active policies have a `mode` key; the model one does not, so its matched item has keys
 * [action_pattern, created_at, description, name, policy_id, quorum, required_role,
 * resource_kind, resource_pattern, sla_hours, status, updated_at] and nothing else.
 * `describeMode` consequently never defaults an absent mode to `require_approval` — it says
 * the policy does not state one, and the REQUIREMENT is derived from the match itself rather
 * than from a field that is not there. Defaulting would have printed a governance mode this
 * account never authored.
 */

import type { ApprovalPolicy, ApprovalRequest } from '../../approvals/api';

/**
 * A matched policy. Widened from `ApprovalPolicy` because the live table carries `mode` on 8
 * of 9 rows and the shared interface does not declare it. Declared OPTIONAL and nullable so
 * an absent mode stays absent instead of acquiring a default.
 */
export type MatchedPolicy = ApprovalPolicy & { mode?: string | null };

/**
 * Whether the policy STORE answered. Not whether anything matched.
 *   readable     - the store was read; its contents are a measurement.
 *   unconfigured - the backend has no table name, so no policy could match. NOT MEASURED.
 *   unreadable   - the call failed or threw. NOT MEASURED.
 */
export type PolicyStoreState = 'readable' | 'unconfigured' | 'unreadable';

export type GovernanceVerdict =
  /** >= 1 ACTIVE policy matched. An approval is genuinely required, by a nameable rule. */
  | 'governed'
  /** Store read, zero policies matched. The engine fails open: this action needs no sign-off. */
  | 'ungoverned_open'
  /** The store did not answer. Neither governed nor ungoverned — unknown. */
  | 'not_measured';

export interface GovernanceAssessment {
  verdict: GovernanceVerdict;
  /** Names of the policies that produced the verdict. EMPTY for every non-`governed` verdict. */
  policyNames: string[];
  /** The attributed policy when exactly one matched, else null. */
  primary: MatchedPolicy | null;
  /**
   * The sentence a reader sees. For `governed` it ALWAYS contains the policy name; for
   * `ungoverned_open` it ALWAYS says nothing matched. Dropping that attribution is the
   * mutation that makes a fail-open look governed, so it is asserted on.
   */
  attribution: string;
  label: string;
  className: string;
  /** May this verdict sit under a LiveDataBadge? False for `not_measured`. */
  live: boolean;
  /** Which API and predicate decided this. Carried with the number, never separated from it. */
  method: string;
}

export const GOVERNANCE_LABEL: Record<GovernanceVerdict, string> = {
  governed: 'Approval required',
  ungoverned_open: 'No policy matched',
  not_measured: 'Not measured',
};

/**
 * `ungoverned_open` is AMBER, not green and not slate. Green would read as "cleared";
 * slate would read as "nothing to see". The truth is a live gap in coverage.
 * `not_measured` is slate on purpose: an unknown is not a finding in either direction.
 */
export const GOVERNANCE_CLASS: Record<GovernanceVerdict, string> = {
  governed: 'bg-violet-100 text-violet-700',
  ungoverned_open: 'bg-amber-100 text-amber-800',
  not_measured: 'bg-slate-100 text-slate-600',
};

const MATCH_METHOD =
  'POST /api/v1/approval-policies/match, DynamoDB scan of fsi-control-plane-approval-policies, ' +
  'predicate: status==active AND resource_kind in (*, kind) AND fnmatch(resource_id, resource_pattern) ' +
  'AND fnmatch(action, action_pattern)';

/**
 * Decide whether an action on a model is governed.
 *
 * `matches` is NEVER read without `storeState`. See the header: an empty array means two
 * opposite things depending on whether the table exists, and only the caller's `list()` read
 * can tell them apart.
 */
export function deriveGovernance(input: {
  storeState: PolicyStoreState;
  matches: MatchedPolicy[] | null | undefined;
  action: string;
}): GovernanceAssessment {
  const { storeState, matches, action } = input;

  if (storeState !== 'readable' || matches === null || matches === undefined) {
    const why =
      storeState === 'unconfigured'
        ? 'the backend reports APPROVAL_POLICIES_TABLE_NAME is not configured'
        : 'the policy store read did not answer';
    return {
      verdict: 'not_measured',
      policyNames: [],
      primary: null,
      attribution:
        `Whether "${action}" on this model requires approval is NOT MEASURED, because ${why}. ` +
        'That is not the same as ungoverned and not the same as approved.',
      label: GOVERNANCE_LABEL.not_measured,
      className: GOVERNANCE_CLASS.not_measured,
      live: false,
      method: MATCH_METHOD,
    };
  }

  // A disabled policy governs nothing. The backend filters these already; re-filtering here
  // keeps the rule true of any caller that hands over an unfiltered list.
  const active = matches.filter((p) => p.status === 'active');

  if (active.length === 0) {
    return {
      verdict: 'ungoverned_open',
      policyNames: [],
      primary: null,
      attribution:
        `NO active policy matched "${action}" on this model. The approval engine FAILS OPEN, ` +
        'so this action proceeds with no sign-off and no accountable approver. ' +
        'Auto-approved because nothing matched is not approved by a policy.',
      label: GOVERNANCE_LABEL.ungoverned_open,
      className: GOVERNANCE_CLASS.ungoverned_open,
      live: true,
      method: MATCH_METHOD,
    };
  }

  const names = active.map((p) => p.name);
  const primary = active.length === 1 ? active[0] : null;
  const head = active[0];
  const detail = `${head.required_role} x${head.quorum}, ${head.sla_hours}h SLA`;
  const attribution =
    active.length === 1
      ? `Approval required by policy "${head.name}" (${detail}).`
      : `Approval required by ${active.length} policies: ${names.map((n) => `"${n}"`).join(', ')}.`;

  return {
    verdict: 'governed',
    policyNames: names,
    primary,
    attribution,
    label: GOVERNANCE_LABEL.governed,
    className: GOVERNANCE_CLASS.governed,
    live: true,
    method: MATCH_METHOD,
  };
}

/**
 * Describe a matched policy's `mode` WITHOUT inventing one.
 *
 * The live model policy has no `mode` key (see header). Returning `'require_approval'` for an
 * absent field would publish a governance mode nobody authored, so absence is reported as
 * absence. The requirement itself comes from the match, not from this string.
 */
export function describeMode(policy: MatchedPolicy | null | undefined): string {
  if (!policy) return 'no policy matched';
  const mode = policy.mode;
  if (mode === null || mode === undefined || mode === '') {
    return `policy "${policy.name}" does not state a mode; the requirement comes from the match itself`;
  }
  return `${mode} (policy "${policy.name}")`;
}

/**
 * The role the API actually enforces on `POST /approval-requests/{id}/approve` and `/deny`.
 * Measured 2026-11-02 by reading the decorators in `backend/src/api/routes/approval_requests.py`:
 * list/get/summary are VIEWER, create and cancel are OPERATOR, and approve/deny/batch-* are
 * ADMIN.
 */
export const DECISION_ENFORCED_ROLE = 'ADMIN';

/**
 * Disclose a mismatch between the role a policy NAMES as accountable and the role the API
 * actually requires to record the decision.
 *
 * MEASURED: the live model+deploy policy declares `required_role: "OPERATOR"`, but the
 * approve/deny routes are gated on ADMIN. So an OPERATOR is named as the approver by policy
 * and cannot approve. Rendering only the policy's `required_role` would tell a reader an
 * OPERATOR can sign this off, which the system will refuse — a quieter fabrication than a
 * fake ratio, and the kind only a value assertion catches.
 *
 * Returns null when the two agree, so the UI stays quiet unless there is something to say.
 */
export function describeDecisionAuthority(
  policy: MatchedPolicy | null | undefined,
): string | null {
  if (!policy) return null;
  const named = policy.required_role;
  if (!named || named === DECISION_ENFORCED_ROLE) return null;
  return (
    `Policy "${policy.name}" names ${named} as the approver, but recording a decision requires ` +
    `${DECISION_ENFORCED_ROLE}. A ${named} cannot approve this, so the accountable role and the ` +
    'enforced role disagree.'
  );
}

// ─── The approval DECISION on the onboarding spine row ───────────────────────

export type ApprovalDecisionState =
  /** A measured approval exists. */
  | 'approved'
  /** The store was read and holds NO approval for this model. Not a denial by a human. */
  | 'not_approved'
  /** The approval read did not answer. NOT a rejection. */
  | 'no_decision';

export interface ApprovalDecisionAssessment {
  state: ApprovalDecisionState;
  label: string;
  className: string;
  live: boolean;
  method: string;
}

export const DECISION_LABEL: Record<ApprovalDecisionState, string> = {
  approved: 'Approved',
  // NOT "Rejected". A measured `false` means no approval record exists; it does not mean a
  // reviewer decided against the model. Printing "Rejected" would invent a human decision.
  not_approved: 'No approval on record',
  no_decision: 'No decision read',
};

export const DECISION_CLASS: Record<ApprovalDecisionState, string> = {
  approved: 'bg-emerald-100 text-emerald-700',
  not_approved: 'bg-amber-50 text-amber-700',
  no_decision: 'bg-slate-100 text-slate-600',
};

/**
 * Map the spine row's nullable `approved` to a renderable decision.
 *
 * MEASURED 2026-11-02 via `GET /api/v1/govern/models/onboarding`: `approved` is the boolean
 * `false` on all 134 rows with `approvals_measured: true` and `approval_source:
 * "approval-store"`, and `null` on none. (Both `approved` and `in_use` come back as JSON
 * booleans, not the strings `"False"`/`"True"` — worth stating because a string `"False"` is
 * truthy and would render a green Approved badge.) So today's honest answer is a measured
 * "0 of 134 approved".
 *
 * `approvalsMeasured === false` is AUTHORITATIVE over the row. A row-level `false` underneath
 * a failed read is exactly the `approved ?? false` fabrication this module exists to prevent,
 * so the flag wins and the result is `no_decision`.
 */
export function deriveApprovalDecision(input: {
  approved: boolean | null | undefined;
  approvalsMeasured: boolean;
  approvalSource?: string | null;
}): ApprovalDecisionAssessment {
  const { approved, approvalsMeasured, approvalSource } = input;
  const src = approvalSource ? `, source: ${approvalSource}` : '';
  const method = `GET /api/v1/govern/models/onboarding, field: approved${src}`;

  if (!approvalsMeasured || approved === null || approved === undefined) {
    return {
      state: 'no_decision',
      label: DECISION_LABEL.no_decision,
      className: DECISION_CLASS.no_decision,
      live: false,
      method: `${method} (read did not answer — null is not false)`,
    };
  }
  if (approved === true) {
    return {
      state: 'approved',
      label: DECISION_LABEL.approved,
      className: DECISION_CLASS.approved,
      live: true,
      method,
    };
  }
  return {
    state: 'not_approved',
    label: DECISION_LABEL.not_approved,
    className: DECISION_CLASS.not_approved,
    live: true,
    method,
  };
}

// ─── The live request QUEUE ──────────────────────────────────────────────────

export type QueueState =
  /** >= 1 request awaiting a decision. */
  | 'pending'
  /** A real table answered with zero rows. "No pending decisions", NOT "not configured". */
  | 'empty'
  /** The queue read did not answer. */
  | 'not_measured';

export interface QueueAssessment {
  state: QueueState;
  /** Requests in scope. 0 for both `empty` and `not_measured` — read `state`, never this. */
  rows: ApprovalRequest[];
  pendingCount: number;
  /** Total rows the API returned before model scoping. The denominator for `pendingCount`. */
  totalReturned: number;
  label: string;
  live: boolean;
  method: string;
}

/**
 * Classify the approval queue.
 *
 * MEASURED 2026-11-02: `GET /api/v1/approval-requests/list` returns `{"requests":[]}` with NO
 * `warning` key, and `/summary/counts` returns all zeros. That is a REAL empty table, not a
 * 503 and not an unconfigured one, so it must read as "no pending decisions". Rendering it as
 * "not configured" would understate the system; rendering a fabricated backlog would be the
 * old defect in a new place.
 *
 * `warning` presence is the discriminator (`approval_requests.py:96` returns
 * `{"requests": [], "warning": ...}` when the table name is unset, HTTP 200 either way).
 */
export function deriveQueue(input: {
  requests: ApprovalRequest[] | null | undefined;
  warning?: string | null;
  /** When set, scope to this resource_id. Omit for the fleet-wide queue. */
  resourceId?: string | null;
}): QueueAssessment {
  const { requests, warning, resourceId } = input;
  const method =
    'GET /api/v1/approval-requests/list, DynamoDB scan of fsi-control-plane-approval-requests' +
    (resourceId ? `, scoped to resource_id == ${resourceId}` : ', fleet-wide');

  if (requests === null || requests === undefined || (warning !== null && warning !== undefined && warning !== '')) {
    return {
      state: 'not_measured',
      rows: [],
      pendingCount: 0,
      totalReturned: 0,
      label: 'Queue not measured',
      live: false,
      method: `${method} (${warning || 'read did not answer'})`,
    };
  }

  const scoped = resourceId ? requests.filter((r) => r.resource_id === resourceId) : requests;
  const pending = scoped.filter((r) => r.status === 'pending');

  if (pending.length === 0) {
    return {
      state: 'empty',
      rows: [],
      pendingCount: 0,
      totalReturned: requests.length,
      label: 'No pending decisions',
      live: true,
      method,
    };
  }
  return {
    state: 'pending',
    rows: pending,
    pendingCount: pending.length,
    totalReturned: requests.length,
    label: `${pending.length} pending`,
    live: true,
    method,
  };
}

// ─── Matching a seeded drawer model to the canonical spine row ───────────────

/** Normalize an identifier for fuzzy matching. Mirrors `normId` in ModelDrawer.tsx. */
export const normId = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The subset of the onboarding spine row this module needs. Structural, so the real
 *  `AwsModelOnboardingRow` satisfies it without importing the whole response type. */
export interface SpineRowLike {
  model_id: string;
  display_name: string;
  approved?: boolean | null;
  approval_source?: string | null;
  stage?: string;
}

export interface SpineMatch<T extends SpineRowLike> {
  row: T | null;
  /** How many rows matched. > 1 means the catalog holds several variants of one name. */
  candidateCount: number;
  /** Model ids of every candidate, so an ambiguous match can SAY it was ambiguous. */
  candidateIds: string[];
}

/**
 * Resolve a seeded drawer model (id `haiku-4-5`, name `Claude Haiku 4.5`) to its canonical
 * spine row (`anthropic.claude-haiku-4-5-20251001-v1:0`).
 *
 * AMBIGUITY IS REAL AND IS REPORTED, NOT HIDDEN. Measured: `nova-pro` matches THREE catalog
 * rows that share the display name "Nova Pro" (`amazon.nova-pro-v1:0`, `...v1:0:24k`,
 * `...v1:0:300k`) and they do not agree — the first is `stage: in_use`, the other two are
 * `candidate`. Picking one silently would publish one variant's governance state as the
 * model's. The tie-break is the shortest `model_id` (the base, un-suffixed variant) and
 * `candidateCount` is returned so the UI can disclose that it chose.
 *
 * No match returns `row: null`, which the caller must render as NOT MEASURED — a model the
 * spine does not carry has no known approval state, which is not "unapproved".
 */
export function matchSpineRow<T extends SpineRowLike>(
  rows: T[] | null | undefined,
  model: { id: string; name: string },
): SpineMatch<T> {
  if (!rows || rows.length === 0) return { row: null, candidateCount: 0, candidateIds: [] };

  const keys = [normId(model.id), normId(model.name)].filter((k) => k.length >= 4);
  if (keys.length === 0) return { row: null, candidateCount: 0, candidateIds: [] };

  const candidates = rows.filter((r) => {
    const nm = normId(r.model_id);
    const nd = normId(r.display_name);
    return keys.some((k) => nm.includes(k) || nd === k);
  });

  if (candidates.length === 0) return { row: null, candidateCount: 0, candidateIds: [] };

  // Shortest canonical id wins: the base variant, not a context-window suffix.
  const sorted = [...candidates].sort(
    (a, b) => a.model_id.length - b.model_id.length || a.model_id.localeCompare(b.model_id),
  );
  return {
    row: sorted[0],
    candidateCount: candidates.length,
    candidateIds: sorted.map((r) => r.model_id),
  };
}

/**
 * Resolve a selection to a catalog row, EXACTLY FIRST.
 *
 * WHY THIS EXISTS RATHER THAN A SECOND CALL TO `matchSpineRow`. The fuzzy matcher above is
 * built for a SEEDED drawer id (`haiku-4-5`) and it resolves by normalised substring and by
 * display name, with the shortest `model_id` winning the tie. Hand it a CANONICAL id and
 * that tie-break can hand back a DIFFERENT ROW: measured live 2026-11-04, 9 display names
 * are shared by more than one catalog row, and `amazon.nova-pro-v1:0:300k` resolves to
 * `amazon.nova-pro-v1:0` because "Nova Pro" names three rows and the base id is shortest.
 * A picker that lists the 300k variant and then records a decision against the base variant
 * is a silent substitution on a write path, which is the one place this module cannot
 * afford one.
 *
 * So: an exact `model_id` hit short-circuits, and only an id no row carries falls through to
 * the fuzzy path. A seeded drawer id can never collide with a canonical one (`haiku-4-5` is
 * not a Bedrock model id), so the drawer's behaviour is unchanged — and if one ever did
 * collide, exact is the answer the caller wanted anyway.
 */
export interface SpineSelection<T extends SpineRowLike> extends SpineMatch<T> {
  /** True when `model_id` hit a row exactly, so no fuzzy resolution was needed. */
  exact: boolean;
}

export function resolveSpineSelection<T extends SpineRowLike>(
  rows: T[] | null | undefined,
  model: { id: string; name?: string | null },
): SpineSelection<T> {
  if (rows && rows.length > 0 && model.id) {
    const hit = rows.find((r) => r.model_id === model.id);
    if (hit) {
      return { row: hit, candidateCount: 1, candidateIds: [hit.model_id], exact: true };
    }
  }
  return { ...matchSpineRow(rows, { id: model.id, name: model.name ?? model.id }), exact: false };
}

// ─── The model chooser for the fleet-wide panel ──────────────────────────────

/**
 * The fields the chooser reads beyond identity. Structural, like `SpineRowLike`, so the real
 * `AwsModelOnboardingRow` satisfies it without this file importing the whole response type.
 */
export interface PickerRowLike extends SpineRowLike {
  /** null = the invocation read did not answer. NEVER false. */
  in_use?: boolean | null;
  /** null = not counted. A model can be in production with no count. */
  invocations?: number | null;
}

export type PickerGroupKey = 'serving' | 'other';

export interface PickerOption<T> {
  row: T;
  /**
   * The one line a reader chooses from: the name, the decision on record, and the traffic.
   *
   * The canonical id is appended ONLY when the display name is shared by more than one row,
   * because that is the case where two options would otherwise read identically and the
   * decision is recorded against the id rather than the name.
   */
  text: string;
}

export interface PickerGroup<T> {
  key: PickerGroupKey;
  label: string;
  options: PickerOption<T>[];
}

export interface ApprovalPickerView<T> {
  groups: PickerGroup<T>[];
  /**
   * The row to show when the URL names none. `null` means the reader must choose — never a
   * fallback to "the first row", which is how `?model=` on the sub-routes came to open a
   * different model from the one the address bar named.
   */
  preselect: T | null;
  /** Why that row, or why nothing. For a `title=`, never body copy. */
  preselectReason: string;
  /** The urgent count WITH its denominator, or words a reader cannot mistake for a count. */
  urgentText: string;
  /** May `urgentText` sit under a Live badge? False whenever either read did not answer. */
  urgentMeasured: boolean;
  /**
   * Does this screen's own predicate agree with the backend's published count?
   *
   *   true   they agree
   *   false  they DISAGREE, so the chooser's urgent set is a floor and `method` says so
   *   null   one side is unmeasured, so there is nothing to compare
   */
  agreesWithPublished: boolean | null;
  /** The predicate, the backend's count for the same question, and the comparison. */
  method: string;
}

const PICKER_READ = 'GET /api/v1/govern/models/onboarding';

/**
 * Order the catalog for a human taking an approval decision, and preselect the one that
 * cannot wait.
 *
 * MEASURED LIVE 2026-11-04 against this account: 133 rows, 9 with `in_use === true`, and 8
 * of those carry `approved === false`. `funnel.in_use_unapproved` is 8, so this screen's
 * predicate and the backend's agree today — and `agreesWithPublished` is returned rather
 * than assumed, because they are two different implementations of one question and nothing
 * before now compared them. The head of the urgent set is
 * `anthropic.claude-haiku-4-5-20251001-v1:0` at 1,352 invocations.
 *
 * THE TRI-STATE IS NOT COLLAPSED. `approved === false` is the urgent set; `approved == null`
 * is a row whose decision was never read and it is NOT urgent and NOT cleared — it sits in
 * the serving group carrying its own "No decision read" label, which is what
 * `deriveApprovalDecision` already produces. `in_use === true` likewise, never truthiness:
 * with the invocation read unanswered there is no serving group at all and the chooser says
 * so instead of ranking 133 models by a field nobody read.
 */
export function approvalPicker<T extends PickerRowLike>(input: {
  rows: T[] | null | undefined;
  approvalsMeasured: boolean;
  invocationsMeasured: boolean;
  /** `funnel.in_use_unapproved` — the BACKEND's own count for the urgent set. */
  publishedUnapproved?: number | null;
}): ApprovalPickerView<T> {
  const { rows, approvalsMeasured, invocationsMeasured, publishedUnapproved } = input;

  if (!rows || rows.length === 0) {
    return {
      groups: [],
      preselect: null,
      preselectReason:
        'The model list did not answer, so there is nothing to choose from and no model is '
        + 'preselected. That is not an empty catalog.',
      urgentText: 'cannot tell — the model list did not answer',
      urgentMeasured: false,
      agreesWithPublished: null,
      method: `${PICKER_READ} (the read did not answer, so no model could be ranked)`,
    };
  }

  // Disambiguate ONLY where it is ambiguous: 9 display names are shared on this account.
  const nameCounts = new Map<string, number>();
  rows.forEach((r) => nameCounts.set(r.display_name, (nameCounts.get(r.display_name) ?? 0) + 1));

  // `?? 0` here is an ORDERING fallback and is never published as a count: a row whose
  // invocations did not come back sorts last within its group and its own option text reads
  // "call count not measured". The two must not be confused — an unmeasured count rendered
  // as 0 is this repo's most-repeated defect.
  const byTraffic = (a: T, b: T) => (b.invocations ?? 0) - (a.invocations ?? 0);
  const serving = invocationsMeasured ? rows.filter((r) => r.in_use === true) : [];
  const urgent = approvalsMeasured
    ? serving.filter((r) => r.approved === false).sort(byTraffic)
    : [];
  const servingRest = serving
    .filter((r) => !urgent.includes(r))
    .sort(byTraffic);
  const other = rows
    .filter((r) => !serving.includes(r))
    .sort((a, b) => a.display_name.localeCompare(b.display_name));

  const option = (r: T, withTraffic: boolean): PickerOption<T> => {
    const decision = deriveApprovalDecision({
      approved: r.approved,
      approvalsMeasured,
      approvalSource: r.approval_source ?? null,
    });
    const shared = (nameCounts.get(r.display_name) ?? 0) > 1;
    // "1 calls" — found by running this derive over the live payload rather than by
    // reading it: `amazon.nova-2-5-sonic` is serving traffic with exactly one invocation.
    const traffic = !withTraffic
      ? ''
      : r.invocations === null || r.invocations === undefined
        ? ' · call count not measured'
        : ` · ${r.invocations.toLocaleString()} call${r.invocations === 1 ? '' : 's'}`;
    return {
      row: r,
      text: `${r.display_name}${shared ? ` (${r.model_id})` : ''} · ${decision.label}${traffic}`,
    };
  };

  const groups: PickerGroup<T>[] = [];
  const servingOrdered = [...urgent, ...servingRest];
  if (servingOrdered.length > 0) {
    groups.push({
      key: 'serving',
      label: 'Serving traffic — decide these first',
      options: servingOrdered.map((r) => option(r, true)),
    });
  }
  if (other.length > 0) {
    groups.push({
      key: 'other',
      label: servingOrdered.length > 0 ? 'Everything else in the catalog' : 'Every model in the catalog',
      options: other.map((r) => option(r, false)),
    });
  }

  const preselect = urgent.length > 0 ? urgent[0] : null;
  const preselectReason = preselect
    ? `Preselected ${preselect.display_name} (${preselect.model_id}): it is serving traffic, `
      + `carries no approval on record, and has the most calls of the ${urgent.length} like it. `
      + 'The address bar does not name it until you choose one, so this is a starting point '
      + 'rather than a shared link — and nothing is recorded by arriving here.'
    : !invocationsMeasured
      ? 'The invocation read did not answer, so no model could be ranked by traffic and '
        + 'nothing is preselected. Choose the model you are deciding about.'
      : !approvalsMeasured
        ? 'The approval read did not answer, so which models are missing a decision is '
          + 'unknown and nothing is preselected. Choose the model you are deciding about.'
        : 'Every model serving traffic already has a decision read for it, so nothing needs '
          + 'picking for you. Choose any model to see the policy that governs it.';

  const urgentMeasured = approvalsMeasured && invocationsMeasured;
  const urgentText = !invocationsMeasured
    ? 'cannot tell which models are serving traffic — the invocation read did not answer'
    : !approvalsMeasured
      ? `cannot tell of ${serving.length} models serving traffic — the approval read did not answer`
      : `${urgent.length} of ${serving.length} models serving traffic have no approval on record`;

  const comparable = urgentMeasured
    && publishedUnapproved !== null && publishedUnapproved !== undefined;
  const agreesWithPublished = comparable ? publishedUnapproved === urgent.length : null;
  const comparison = !comparable
    ? ' The backend publishes no count for this question here, so there is nothing to compare.'
    : agreesWithPublished === true
      ? ` The backend publishes ${publishedUnapproved} for the same question and the two agree.`
      : ` The backend publishes ${publishedUnapproved} for the same question and the two `
        + 'DISAGREE, so treat this list as a floor: the count is the backend predicate and '
        + 'the list is this screen matching rows itself.';

  return {
    groups,
    preselect,
    preselectReason,
    urgentText,
    urgentMeasured,
    agreesWithPublished,
    method:
      `${PICKER_READ}, matched on this screen by in_use === true and approved === false, `
      + `ordered by invocations over the read's own window.${comparison}`,
  };
}

/**
 * The headline for the panel: approved out of total, with the denominator attached.
 *
 * Returns `null` for `approvedCount` when the approval read did not answer, so the caller
 * cannot print "0 approved" over a blind read. `0 of 134 approved` is a finding;
 * `cannot tell of 134` is a different finding; they must not share a rendering.
 */
export function deriveApprovalCoverage<T extends SpineRowLike>(input: {
  rows: T[] | null | undefined;
  approvalsMeasured: boolean;
}): { approvedCount: number | null; total: number | null; text: string } {
  const { rows, approvalsMeasured } = input;

  // TWO DIFFERENT NULLS, AND THEY HAD COLLAPSED INTO ONE.
  //
  // `total` was `rows?.length ?? 0`, so when the POPULATION read failed the panel
  // rendered "cannot tell of 0 models" -- a fabricated denominator asserting the estate
  // is empty. Browser-verified on the Approve tab 2026-11-03: it read "of 0 models" and
  // stayed there through 40s of polling, against a live spine of 134.
  //
  // The distinction:
  //   rows absent                -> there is NO denominator to publish. Say so.
  //   rows present, approvals not measured
  //                              -> "cannot tell of 134 models" is correct and useful:
  //                                 the population IS known, only the decisions are not.
  //
  // `total` is therefore `number | null`, which makes the caller handle the absent case
  // instead of formatting a zero.
  if (!rows) {
    return {
      approvedCount: null,
      total: null,
      text: 'cannot tell — the model population did not answer',
    };
  }
  const total = rows.length;
  if (!approvalsMeasured) {
    return { approvedCount: null, total, text: `cannot tell of ${total} models` };
  }
  // A row whose own `approved` is null did not answer either; it cannot be counted as
  // not-approved, so it is excluded from the numerator and SAID so by the denominator split.
  const answered = rows.filter((r) => r.approved !== null && r.approved !== undefined);
  if (answered.length === 0) {
    return { approvedCount: null, total, text: `cannot tell of ${total} models` };
  }
  const approvedCount = answered.filter((r) => r.approved === true).length;
  const suffix = answered.length === total ? '' : ` (${total - answered.length} did not answer)`;
  return {
    approvedCount,
    total,
    text: `${approvedCount} of ${answered.length} models approved${suffix}`,
  };
}

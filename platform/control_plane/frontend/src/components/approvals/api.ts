// Shared API client for Approval Policies (Secure) + Approval Requests (Operate).
// Auth interceptor mirrors the pattern used by harness/identity/mcp APIs so the
// Cognito JWT + dev-user-email header are attached to every call.
import axios from 'axios';

const API_BASE = import.meta.env.VITE_API_URL || '';

const httpClient = axios.create({
  // axios has NO default timeout, so without this a hung socket never rejects and
  // every .catch/honest-degrade branch downstream is unreachable - a page sits on a
  // skeleton forever rather than showing its error state. 60s matches api/client.ts;
  // several Govern reads legitimately take tens of seconds, so a tighter value would
  // turn real slow reads into false failures.
  timeout: 60_000,
  baseURL: API_BASE, headers: { 'Content-Type': 'application/json' },
});
httpClient.interceptors.request.use((c) => {
  const t = localStorage.getItem('auth_token');
  if (t) c.headers.Authorization = `Bearer ${t}`;
  const e = localStorage.getItem('dev_user_email');
  if (e) c.headers['x-user-email'] = e;
  return c;
});

async function req<T>(method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: unknown): Promise<T> {
  try {
    const r = await httpClient.request<T>({ url: path, method, data: body });
    return r.data;
  } catch (e) {
    const err = e as { response?: { status?: number; data?: unknown }; message?: string };
    const detail = (err.response?.data as { detail?: string })?.detail || err.message || 'Request failed';
    throw new Error(`${err.response?.status ?? '?'}: ${detail}`);
  }
}

// ─── Approval Policies (Secure) ─────────────────────────────────────────

export interface ApprovalPolicy {
  policy_id: string;
  name: string;
  description: string;
  resource_kind: string;
  resource_pattern: string;
  action_pattern: string;
  required_role: string;
  quorum: number;
  sla_hours: number;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ApprovalPolicyReference {
  resource_kinds: string[];
  action_verbs: string[];
  ava_roles: string[];
}

// ─── Vocabulary — ONE copy on this side of the wire ──────────────────────
// `GET /approval-policies/reference` is the source of truth (it publishes the backend's
// own `RESOURCE_KINDS` / `ACTION_VERBS` / `AVA_ROLES`), and every surface should prefer
// the live response. This literal is the OFFLINE path only: if /reference fails the
// authoring form still has to render something, or clicking "New policy" shows a blank
// panel. It must therefore be a literal, which means it can drift.
//
// It lived in TWO places until 2026-11-15 and both were wrong:
//   * ApprovalPoliciesLanding.tsx carried 7 kinds, omitting `model`.
//   * ApprovalQueueLanding.tsx carried 6 inline in a <select>, omitting `model` AND the
//     three kinds the backend seeds policies for, so a kind the app itself creates
//     requests for (`resource_kind: 'model'`, from the Govern model Approval Pipeline)
//     could not be chosen here at all.
// Drift is now gated rather than hoped for: backend/tests/test_approval_policy_vocabulary.py
// imports the Python lists and parses THIS declaration, asserting both ordered and exact.
// Adding a kind on either side fails until it is added on the other.
export const APPROVAL_POLICY_REFERENCE_FALLBACK: ApprovalPolicyReference = {
  resource_kinds: ['application', 'harness', 'memory', 'mcp', 'a2a', 'identity', 'model', 'agent', 'skill', 'custom', '*'],
  action_verbs:   ['deploy', 'delete', 'invoke', 'update', 'register', '*'],
  ava_roles:      ['ADMIN', 'OPERATOR'],
};

// Kinds a REQUEST can be about. DERIVED from the list above rather than restated, so a
// new kind reaches both pickers. `*` is the one value removed and the reason is not
// stylistic: it is a policy wildcard ("match any kind"), while a request is always about
// one concrete resource, so `resource_kind: '*'` on a request would describe nothing.
export const REQUEST_RESOURCE_KINDS: string[] =
  APPROVAL_POLICY_REFERENCE_FALLBACK.resource_kinds.filter((k) => k !== '*');

export interface ApprovalPolicyCreate {
  name: string;
  description?: string;
  resource_kind: string;
  resource_pattern?: string;
  action_pattern?: string;
  required_role?: string;
  quorum?: number;
  sla_hours?: number;
}

export type ApprovalPolicyUpdate = Partial<ApprovalPolicyCreate> & { status?: 'active' | 'disabled' };

const P = '/api/v1/approval-policies';
export const approvalPoliciesApi = {
  reference: () => req<ApprovalPolicyReference>('get', `${P}/reference`),
  list: () => req<{ policies: ApprovalPolicy[]; warning?: string }>('get', `${P}/list`),
  get: (id: string) => req<ApprovalPolicy>('get', `${P}/${id}`),
  create: (r: ApprovalPolicyCreate) => req<ApprovalPolicy>('post', P, r),
  update: (id: string, r: ApprovalPolicyUpdate) => req<ApprovalPolicy>('patch', `${P}/${id}`, r),
  remove: (id: string) => req<void>('delete', `${P}/${id}`),
  match: (resource_kind: string, resource_id: string, action: string) =>
    req<{ matches: ApprovalPolicy[] }>('post', `${P}/match`, { resource_kind, resource_id, action }),
};

// ─── Approval Requests (Operate) ─────────────────────────────────────────

export interface ApprovalDecision {
  by: string;
  outcome: 'approved' | 'denied' | 'cancelled';
  comment: string;
  at: string;
}

export interface ApprovalRequest {
  request_id: string;
  resource_kind: string;
  resource_id: string;
  resource_label: string;
  action: string;
  justification: string;
  policy_id: string;
  policy_name: string;
  required_role: string;
  quorum: number;
  sla_hours: number;
  requested_by: string;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  decisions: ApprovalDecision[];
  created_at: string;
  updated_at: string;
  expires_at: string;
  /**
   * WHY this row exists, persisted by `enqueue_approval` as of `ee7e2fd9`. All three are
   * OPTIONAL because rows written before that commit do not carry them — and `undefined`
   * must render as "not recorded", never as `false`. A row from before the change is not
   * evidence of an ungoverned decision; it is evidence of nothing.
   *
   * `true` only when a real policy MATCHED. `false` means the store was read and no rule
   * mentioned this resource kind — a governance GAP, which until `62b4c72c` auto-approved.
   */
  governed?: boolean;
  /**
   * Was the policy engine consulted on this path AT ALL? Distinguishes "nobody wired the
   * engine here" (a WIRING gap) from "nobody wrote a rule" (a GOVERNANCE gap). Different
   * problems, different fixes — and the first measurement taken with this field would
   * have been misread without it: all 5 historical rows are `model`, which has no
   * `evaluate()` call site, so their empty `policy_id` meant never-consulted rather than
   * no-rule-matched.
   */
  policy_evaluated?: boolean;
  /** `false` when the policy store could not be READ. Distinct from `governed`. */
  policy_read_ok?: boolean;
  /** The engine's own sentence for this verdict, so the row explains itself. */
  policy_reason?: string;
  /**
   * THE USE CASE THIS APPROVAL IS ABOUT, and it is OPTIONAL rather than nullable.
   *
   * The backend stores this attribute SPARSELY: the key is omitted entirely when the row is
   * not attributed, and its own route comment states why — "never null and never an empty
   * string … a sentinel in a join key is a fabricated join". So the honest TS is `?:`, and
   * `| null` would be wrong twice over: it would invite `scope_use_case_id === null` checks
   * that can never be true, and it would let a component write `''` back over the wire,
   * which is the fabricated join the server refuses.
   *
   * An ABSENT value means UNATTRIBUTED, which is a real state and not a defect: most rows
   * in the table are written by `enqueue_approval` on the registry/deploy path, and a
   * registry record is not a use case, so those callers have no anchor to supply. An
   * unattributed row must therefore render as "cannot be joined to a use case", never as
   * blank — blank is the state an auditor cannot interpret.
   */
  scope_use_case_id?: string;
  /**
   * The committee that reviewed/decided this, when one was named. Sparse for the same
   * reason as the anchor: `''` would read as a decision taken by a body nobody named.
   *
   * SEPARATE from the anchor on purpose. Without it, gate requirements REQ-17 ("MRM
   * committee review completed") and REQ-20 ("Approval decision recorded") become the same
   * question, which the gate table itself names as a defect one row earlier.
   */
  review_body?: string;
  /**
   * Every attribution this row has carried, appended and never overwritten.
   *
   * Append-only is what makes a CORRECTION auditable: re-attributing a decision from one
   * initiative to another moves it on every downstream gate, and with only the current
   * value stored the move leaves no trace. `previous_scope_use_case_id` is itself sparse —
   * omitted on the FIRST attribution, because there was no prior value and `''` would read
   * as "it used to be attributed to nothing in particular".
   */
  attribute_history?: Array<{
    scope_use_case_id: string;
    by: string;
    at: string;
    previous_scope_use_case_id?: string;
    review_body?: string;
  }>;
}

/**
 * `POST /{id}/attribute` returns the updated row PLUS two optional disclosure fields.
 *
 * The bound on `attribute_history` is reported rather than silently applied, so a caller
 * that drops these two fields turns a disclosed truncation into a silent one. Both are
 * `?:` because the server only adds them when the append actually overflowed.
 */
export interface ApprovalAttributionResult extends ApprovalRequest {
  attribute_history_truncated?: boolean;
  attribute_history_note?: string;
}

/**
 * The ONE spelling of the use-case anchor on this side of the wire.
 *
 * `uc-` + exactly 10 LOWERCASE hex. Mirrors `_coerce_scope_use_case_id`, which the backend
 * applies identically on `Incident`, `SLATarget`, `ChangeRecord`, `EvalRun`, `BusinessCase`,
 * the lifecycle store and both approval write paths — it is the platform-wide scope anchor,
 * not a local field, which is exactly why it must not be re-typed per call site. This repo
 * has paid repeatedly for duplicated predicates; every UI site imports this one.
 */
export const UC_ANCHOR_RE = /^uc-[0-9a-f]{10}$/;

/**
 * The anchor, normalised — or `null` when the input is not one.
 *
 * TRIMS AND LOWERCASES FIRST, because the server does: a pasted ` UC-A1B2C3D4E5 ` is a
 * VALID anchor and refusing it client-side would block a write the backend would have
 * accepted. Lowercasing after the regex would be the bug (the pattern is lowercase-only),
 * so the order here is load-bearing.
 *
 * Returns `null` rather than `''` for a reject, so a caller cannot accidentally send the
 * sentinel the sparse-storage rule exists to forbid — and `null` is also what a BLANK
 * input returns, which is correct for the create path (blank means "not attributed", which
 * is legitimate) and must be treated as a REFUSAL by the attribute path (where the anchor
 * is required). Those two callers therefore distinguish blank from malformed themselves;
 * this function only answers "is this an anchor".
 */
export function normalizeUcAnchor(raw: string): string | null {
  const candidate = (raw ?? '').trim().toLowerCase();
  return UC_ANCHOR_RE.test(candidate) ? candidate : null;
}

/**
 * Why an approval row exists, as four states rather than a boolean.
 *
 * `not_recorded` is the one that matters most and is easy to omit: rows written before
 * `ee7e2fd9` carry none of these fields, and an absent field must NOT render as "no policy
 * governed this". That would turn missing data into a finding — the same defect this whole
 * line of work exists to remove.
 */
export type RowProvenance =
  /** A real policy matched and is named. */
  | 'governed'
  /** Store read, nothing matched. A governance GAP. */
  | 'gap_no_rule'
  /** The engine was never consulted on this path. A WIRING gap. */
  | 'gap_not_evaluated'
  /** The store could not be read, so nothing is known either way. */
  | 'store_unreadable'
  /** Row predates the audit fields. Not a finding in either direction. */
  | 'not_recorded';

/**
 * Pure, and exported so it is testable without a render.
 *
 * ORDER MATTERS, AND MY FIRST VERSION HAD IT WRONG — caught by its own test, not by
 * inspection.
 *
 * 1. `not_recorded` first: a row with no fields at all must never fall through to a gap
 *    verdict, because that turns missing data into a governance finding.
 * 2. **`policy_evaluated === false` BEFORE `policy_read_ok === false`.** I had these
 *    reversed on the reasoning that "an unreadable store makes `governed` meaningless", and
 *    that is true but it is not this case. When no verdict was supplied the backend writes
 *    `policy_evaluated: false` AND `policy_read_ok: false` — the latter because
 *    `getattr(None, "policy_read_ok", False)` is `False`, not because any store failed. So
 *    a never-consulted row carries a falsely-alarming `policy_read_ok` and the only honest
 *    discriminator is `policy_evaluated`. Reversed, every WIRING gap rendered as
 *    "policy store unreadable" — pointing an operator at a DynamoDB problem that does not
 *    exist, instead of at the missing call site that does.
 * 3. Then `policy_read_ok === false`: the engine WAS consulted and the store genuinely did
 *    not answer.
 */
export function rowProvenance(r: ApprovalRequest): RowProvenance {
  const hasAny =
    r.governed !== undefined
    || r.policy_evaluated !== undefined
    || r.policy_read_ok !== undefined;
  if (!hasAny) return 'not_recorded';
  if (r.policy_evaluated === false) return 'gap_not_evaluated';
  if (r.policy_read_ok === false) return 'store_unreadable';
  if (r.governed === true) return 'governed';
  if (r.governed === false) return 'gap_no_rule';
  return 'not_recorded';
}

/**
 * `gap_*` are AMBER, not green and not slate — the same choice `modelApprovalDerive.ts`
 * argues for and for the same reason: green would read as "cleared", slate as "nothing to
 * see", and the truth is a live gap in coverage. `not_recorded` IS slate, because an
 * unknown is not a finding in either direction.
 */
export const ROW_PROVENANCE_META: Record<
  RowProvenance,
  { label: string; cls: string; detail: string }
> = {
  governed: {
    label: 'Policy decided',
    cls: 'bg-violet-100 text-violet-700 border-violet-200',
    detail: 'A named approval policy matched this request and set its requirements.',
  },
  gap_no_rule: {
    label: 'No rule matched',
    cls: 'bg-amber-100 text-amber-800 border-amber-200',
    detail:
      'The policy store was read and no rule mentions this resource kind, so no policy is '
      + 'accountable for this decision. Since 62b4c72c this queues for human approval; '
      + 'before that it auto-approved.',
  },
  gap_not_evaluated: {
    label: 'Engine not consulted',
    cls: 'bg-amber-100 text-amber-800 border-amber-200',
    detail:
      'No policy verdict was supplied on this path, so no rule was even looked for. This '
      + 'is a WIRING gap rather than a policy gap — the fix is a call site, not a rule.',
  },
  store_unreadable: {
    label: 'Policy store unreadable',
    cls: 'bg-slate-100 text-slate-600 border-slate-200',
    detail:
      'The policy store did not answer, so whether a rule covers this is UNKNOWN rather '
      + 'than no. The request was queued for a human rather than approved.',
  },
  not_recorded: {
    label: 'Provenance not recorded',
    cls: 'bg-slate-100 text-slate-500 border-slate-200',
    detail:
      'This row predates the audit fields (ee7e2fd9), so why it was approved was never '
      + 'stored. Not evidence of a gap — evidence of nothing.',
  },
};

export interface ApprovalRequestCreate {
  resource_kind: string;
  resource_id: string;
  resource_label?: string;
  action: string;
  justification?: string;
  policy_id?: string;
  policy_name?: string;
  required_role?: string;
  quorum?: number;
  sla_hours?: number;
  /**
   * The use case this request is about. OPTIONAL, and omitted entirely when there is none.
   *
   * SEND IT ONLY WHEN NON-EMPTY. `''` and `null` are both wrong on the wire: the backend's
   * coercion maps them to None and stores nothing, so sending them is at best a no-op — but
   * a MALFORMED value is a 422, which is why every caller validates with
   * `normalizeUcAnchor` before building the body rather than letting the server refuse a
   * whole request over one field a user could have been warned about.
   */
  scope_use_case_id?: string;
  /** The deciding body, free text, max 120 chars. Same "only send when non-empty" rule. */
  review_body?: string;
}

export interface ApprovalSummary {
  pending: number;
  approved: number;
  denied: number;
  expired: number;
  cancelled: number;
  total: number;
}

const R = '/api/v1/approval-requests';
export const approvalRequestsApi = {
  list: (status?: string) =>
    req<{ requests: ApprovalRequest[]; warning?: string }>('get', status ? `${R}/list?status=${status}` : `${R}/list`),
  get: (id: string) => req<ApprovalRequest>('get', `${R}/${id}`),
  create: (r: ApprovalRequestCreate) => req<ApprovalRequest>('post', R, r),
  approve: (id: string, comment?: string) => req<ApprovalRequest>('post', `${R}/${id}/approve`, { comment }),
  deny: (id: string, comment?: string) => req<ApprovalRequest>('post', `${R}/${id}/deny`, { comment }),
  cancel: (id: string, comment?: string) => req<ApprovalRequest>('post', `${R}/${id}/cancel`, { comment }),
  // Batch decision endpoints — process N request_ids in one server call.
  // The backend never fails the whole batch; per-row failures come back
  // in the `failed` array. UI shows a summary toast + refreshes.
  batchApprove: (request_ids: string[], comment?: string) =>
    req<BatchDecisionResult>('post', `${R}/batch-approve`, { request_ids, comment }),
  batchDeny: (request_ids: string[], comment?: string) =>
    req<BatchDecisionResult>('post', `${R}/batch-deny`, { request_ids, comment }),
  /**
   * Attribute an EXISTING queue row to a use case. POST, OPERATOR.
   *
   * THIS IS THE LOAD-BEARING WRITER, not the create field. The create field can only
   * attribute rows opened through this module, and those are the minority: the registry and
   * deploy paths write the queue row for seven registration routes and have no use case in
   * hand. An approval an operator cannot attribute after the fact is a gate signal that
   * only ever covers rows somebody remembered to attribute at creation.
   *
   * ASYMMETRIC — it can SET or CORRECT an attribution and never clear one, which is why
   * `scope_use_case_id` is a required positional rather than an optional field: an omitted
   * value would be ambiguous ("leave it" or "clear it") rather than permissive.
   *
   * `review_body` is added only when non-empty, matching the sparse-storage rule: the
   * server's `_review_body_attrs` drops a blank, so sending `''` would add a `SET #r = :r`
   * clause that writes an empty string over a previously named body.
   */
  attribute: (id: string, scope_use_case_id: string, review_body?: string) =>
    req<ApprovalAttributionResult>('post', `${R}/${id}/attribute`, {
      scope_use_case_id,
      ...(review_body && review_body.trim() ? { review_body: review_body.trim() } : {}),
    }),
  counts: () => req<ApprovalSummary>('get', `${R}/summary/counts`),
};

export interface BatchDecisionResult {
  outcome: 'approved' | 'denied';
  attempted: number;
  succeeded: string[];
  failed: Array<{ request_id: string; error: string }>;
}

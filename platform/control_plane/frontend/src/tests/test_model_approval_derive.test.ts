/**
 * Gate for the model Approval Pipeline derivations.
 *
 * The panel these back replaced a fabrication: `ModelDrawer.tsx` rendered
 * "9/9 gates complete" out of a hand-typed `approvalChain` in `mockData.ts`, with no badge.
 * Every assertion here exists to stop a DIFFERENT fabrication taking its place, and every
 * one is a VALUE assertion because `tsc` cannot tell a null from a false.
 *
 * The two mandated mutations, and where they die:
 *   1. null `approved` rendered as approved or rejected
 *      -> "null approved is NOT approved and NOT rejected"
 *      -> "approvalsMeasured=false is authoritative over a row-level false"
 *   2. which-policy attribution dropped so a fail-open looks governed
 *      -> "a fail-open NAMES no policy and SAYS nothing matched"
 *      -> "governed attribution always names the policy that produced it"
 *      -> "an unconfigured store is not a fail-open"
 *
 * Fixtures are the real shapes measured on this account 2026-11-02 (see
 * modelApprovalDerive.ts header for the commands).
 */

import { describe, it, expect } from 'vitest';
import type { ApprovalPolicy, ApprovalRequest } from '../components/approvals/api';
import {
  deriveGovernance,
  describeMode,
  deriveApprovalDecision,
  deriveQueue,
  describeDecisionAuthority,
  DECISION_ENFORCED_ROLE,
  matchSpineRow,
  normId,
  deriveApprovalCoverage,
  GOVERNANCE_CLASS,
  DECISION_LABEL,
  type MatchedPolicy,
  type SpineRowLike,
} from '../components/govern/approvals/modelApprovalDerive';

// ─── Fixtures: the live `model`+`deploy` policy, verbatim keys ───────────────
// Measured via POST /api/v1/approval-policies/match. NOTE: this object deliberately has NO
// `mode` key, because the live row has none (8 of 9 active policies carry `mode`; the model
// one does not). A fixture that invented one would make describeMode's absence branch
// unreachable.
const MODEL_DEPLOY_POLICY: MatchedPolicy = {
  policy_id: 'p-model-deploy',
  name: 'AVA Default: Model deploy requires approval',
  description:
    'A model entering production is a governed decision. Seeded 2026-11-02 because an ' +
    'unmatched resource kind falls through to auto_approve.',
  resource_kind: 'model',
  resource_pattern: '*',
  action_pattern: 'deploy',
  required_role: 'OPERATOR',
  quorum: 1,
  sla_hours: 48,
  status: 'active',
  created_at: '2026-11-02T22:14:55.113769+00:00',
  updated_at: '2026-11-02T22:14:55.113769+00:00',
};

// A policy that DOES carry a mode, as 8 of the 9 live rows do.
const SKILL_POLICY: MatchedPolicy = {
  ...MODEL_DEPLOY_POLICY,
  policy_id: 'p-skill-register',
  name: 'AVA Default: Skills register requires OPERATOR',
  resource_kind: 'skill',
  action_pattern: 'register',
  mode: 'require_approval',
};

const DISABLED_POLICY: MatchedPolicy = {
  ...MODEL_DEPLOY_POLICY,
  policy_id: 'p-disabled',
  name: 'Retired model policy',
  status: 'disabled',
};

// The 134-row spine, in miniature. Measured: every row has `approved === false` (a JSON
// boolean, not the string "False") with approvals_measured true.
const SPINE: SpineRowLike[] = [
  { model_id: 'anthropic.claude-haiku-4-5-20251001-v1:0', display_name: 'Claude Haiku 4.5', approved: false, approval_source: 'approval-store', stage: 'in_use' },
  { model_id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', display_name: 'Claude Sonnet 4.5', approved: false, approval_source: 'approval-store', stage: 'in_use' },
  { model_id: 'amazon.nova-pro-v1:0', display_name: 'Nova Pro', approved: false, approval_source: 'approval-store', stage: 'in_use' },
  { model_id: 'amazon.nova-pro-v1:0:24k', display_name: 'Nova Pro', approved: false, approval_source: 'approval-store', stage: 'candidate' },
  { model_id: 'amazon.nova-pro-v1:0:300k', display_name: 'Nova Pro', approved: false, approval_source: 'approval-store', stage: 'candidate' },
];

const PENDING_REQUEST: ApprovalRequest = {
  request_id: 'req-1',
  resource_kind: 'model',
  resource_id: 'anthropic.claude-haiku-4-5-20251001-v1:0',
  resource_label: 'Claude Haiku 4.5',
  action: 'deploy',
  justification: 'promote to production',
  policy_id: 'p-model-deploy',
  policy_name: 'AVA Default: Model deploy requires approval',
  required_role: 'OPERATOR',
  quorum: 1,
  sla_hours: 48,
  requested_by: 'operator@example.com',
  status: 'pending',
  decisions: [],
  created_at: '2026-11-02T22:30:00+00:00',
  updated_at: '2026-11-02T22:30:00+00:00',
  expires_at: '2026-11-04T22:30:00+00:00',
};

// ════════════════════════════════════════════════════════════════════════════
describe('deriveGovernance — the fail-open must never look governed', () => {
  it('a matched active policy is governed, and the attribution NAMES it', () => {
    const g = deriveGovernance({
      storeState: 'readable',
      matches: [MODEL_DEPLOY_POLICY],
      action: 'deploy',
    });
    expect(g.verdict).toBe('governed');
    expect(g.live).toBe(true);
    // MUTATION TARGET: drop the policy name from the attribution.
    expect(g.attribution).toContain('AVA Default: Model deploy requires approval');
    expect(g.policyNames).toEqual(['AVA Default: Model deploy requires approval']);
    expect(g.primary?.policy_id).toBe('p-model-deploy');
    // The accountable party and the clock must travel with the verdict.
    expect(g.attribution).toContain('OPERATOR');
    expect(g.attribution).toContain('48h SLA');
  });

  it('MUTATION GATE: zero matches on a readable store is a FAIL-OPEN, not governed', () => {
    // Measured: model+invoke returns {"matches":[]} on the same account where model+deploy
    // returns a policy. This is the exact input the old panel would have shown as complete.
    const g = deriveGovernance({ storeState: 'readable', matches: [], action: 'invoke' });

    expect(g.verdict).toBe('ungoverned_open');
    expect(g.verdict).not.toBe('governed');
    // It NAMES NO POLICY. If a mutation makes a fail-open borrow a policy name, this dies.
    expect(g.policyNames).toEqual([]);
    expect(g.primary).toBeNull();
    // ...and it SAYS nothing matched, in words a reader cannot mistake for approval.
    expect(g.attribution).toContain('NO active policy matched');
    expect(g.attribution).toContain('FAILS OPEN');
    expect(g.attribution).not.toMatch(/\brequired by policy\b/);
    // The gap is amber, not the green of a cleared gate and not the slate of an unknown.
    expect(g.className).toBe(GOVERNANCE_CLASS.ungoverned_open);
    expect(g.className).not.toBe(GOVERNANCE_CLASS.governed);
    // It IS a measurement: we measured that nothing matched.
    expect(g.live).toBe(true);
  });

  it('MUTATION GATE: an UNCONFIGURED store is not measured — and is not a fail-open either', () => {
    // approval_policies.py:218 returns {"matches": []} with HTTP 200 when the table name is
    // unset. Byte-identical to the fail-open case above, so `matches` alone cannot decide.
    // Crossing exactly that boundary: same empty array, different storeState.
    const g = deriveGovernance({ storeState: 'unconfigured', matches: [], action: 'deploy' });

    expect(g.verdict).toBe('not_measured');
    expect(g.verdict).not.toBe('ungoverned_open'); // not a negative finding
    expect(g.verdict).not.toBe('governed'); // not a reassuring one
    expect(g.live).toBe(false); // must NOT sit under a Live badge
    expect(g.attribution).toContain('NOT MEASURED');
    expect(g.attribution).toContain('not configured');
    expect(g.policyNames).toEqual([]);
  });

  it('a failed read is not measured, even when matches came back non-empty', () => {
    const g = deriveGovernance({
      storeState: 'unreadable',
      matches: [MODEL_DEPLOY_POLICY],
      action: 'deploy',
    });
    expect(g.verdict).toBe('not_measured');
    expect(g.live).toBe(false);
    // A stale match must not be laundered into a governance claim.
    expect(g.policyNames).toEqual([]);
  });

  it('null matches on a readable store is not measured, not a fail-open', () => {
    const g = deriveGovernance({ storeState: 'readable', matches: null, action: 'deploy' });
    expect(g.verdict).toBe('not_measured');
    expect(g.live).toBe(false);
  });

  it('a DISABLED policy governs nothing — it degrades to the fail-open, not to governed', () => {
    const g = deriveGovernance({
      storeState: 'readable',
      matches: [DISABLED_POLICY],
      action: 'deploy',
    });
    expect(g.verdict).toBe('ungoverned_open');
    expect(g.policyNames).toEqual([]);
    expect(g.attribution).not.toContain('Retired model policy');
  });

  it('several matches are all named, and no single policy is passed off as THE one', () => {
    const g = deriveGovernance({
      storeState: 'readable',
      matches: [MODEL_DEPLOY_POLICY, SKILL_POLICY],
      action: 'deploy',
    });
    expect(g.verdict).toBe('governed');
    expect(g.policyNames).toHaveLength(2);
    expect(g.primary).toBeNull(); // ambiguous: do not attribute to one
    expect(g.attribution).toContain('2 policies');
    expect(g.attribution).toContain('AVA Default: Model deploy requires approval');
    expect(g.attribution).toContain('AVA Default: Skills register requires OPERATOR');
  });

  it('carries the METHOD — which API and which predicate', () => {
    const g = deriveGovernance({ storeState: 'readable', matches: [], action: 'invoke' });
    expect(g.method).toContain('/api/v1/approval-policies/match');
    expect(g.method).toContain('status==active');
    expect(g.method).toContain('fnmatch');
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('describeMode — never invents a mode the policy does not state', () => {
  it('MUTATION GATE: an absent mode is reported absent, NOT defaulted to require_approval', () => {
    // The live model policy genuinely has no `mode` key. A `?? "require_approval"` here
    // would print a governance mode this account never authored.
    const text = describeMode(MODEL_DEPLOY_POLICY);
    expect(text).toContain('does not state a mode');
    expect(text).not.toContain('require_approval');
    expect(text).toContain('AVA Default: Model deploy requires approval');
  });

  it('a stated mode is rendered WITH the policy that stated it', () => {
    const text = describeMode(SKILL_POLICY);
    expect(text).toContain('require_approval');
    // MUTATION TARGET: render the mode without its policy.
    expect(text).toContain('AVA Default: Skills register requires OPERATOR');
  });

  it('no policy means no mode', () => {
    expect(describeMode(null)).toBe('no policy matched');
    expect(describeMode(undefined)).toBe('no policy matched');
  });

  it('an empty-string mode is absence, not a mode', () => {
    expect(describeMode({ ...SKILL_POLICY, mode: '' })).toContain('does not state a mode');
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('describeDecisionAuthority — the named approver vs the enforced one', () => {
  it('MUTATION GATE: an OPERATOR policy discloses that approving needs ADMIN', () => {
    // Measured: the live model policy says required_role OPERATOR, while
    // POST /approval-requests/{id}/approve is gated on ADMIN. Showing only the policy's
    // role would promise a sign-off the API refuses.
    const note = describeDecisionAuthority(MODEL_DEPLOY_POLICY);
    expect(note).not.toBeNull();
    expect(note).toContain('OPERATOR');
    expect(note).toContain('ADMIN');
    expect(note).toContain('disagree');
    expect(DECISION_ENFORCED_ROLE).toBe('ADMIN');
  });

  it('stays silent when the policy already names the enforced role', () => {
    const admin: MatchedPolicy = { ...MODEL_DEPLOY_POLICY, required_role: 'ADMIN' };
    expect(describeDecisionAuthority(admin)).toBeNull();
  });

  it('no policy means nothing to disclose', () => {
    expect(describeDecisionAuthority(null)).toBeNull();
    expect(describeDecisionAuthority(undefined)).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('deriveApprovalDecision — null is not false, and false is not a denial', () => {
  it('MUTATION GATE: null approved is NOT approved and NOT rejected', () => {
    const d = deriveApprovalDecision({ approved: null, approvalsMeasured: true });
    expect(d.state).toBe('no_decision');
    expect(d.state).not.toBe('approved');
    expect(d.state).not.toBe('not_approved');
    expect(d.live).toBe(false); // never under a Live badge
    expect(d.label).toBe('No decision read');
    // The label must not read as a decision in either direction.
    expect(d.label).not.toMatch(/approved|rejected|denied/i);
    expect(d.method).toContain('null is not false');
  });

  it('undefined approved behaves exactly as null', () => {
    const d = deriveApprovalDecision({ approved: undefined, approvalsMeasured: true });
    expect(d.state).toBe('no_decision');
    expect(d.live).toBe(false);
  });

  it('MUTATION GATE: approvalsMeasured=false is authoritative over a row-level false', () => {
    // Crossing the branch: the row says `false`, but the underlying read did not answer.
    // `approved ?? false` and `approved === false` both yield "not approved" here; only the
    // flag check yields the truth. This is the `x ?? 0` fabrication in boolean clothing.
    const d = deriveApprovalDecision({ approved: false, approvalsMeasured: false });
    expect(d.state).toBe('no_decision');
    expect(d.state).not.toBe('not_approved');
    expect(d.live).toBe(false);
  });

  it('a measured false is "no approval on record" — NOT "rejected"', () => {
    // This is the live state of all 134 rows. It is a real finding and may be badged Live.
    const d = deriveApprovalDecision({
      approved: false,
      approvalsMeasured: true,
      approvalSource: 'approval-store',
    });
    expect(d.state).toBe('not_approved');
    expect(d.live).toBe(true);
    expect(d.label).toBe('No approval on record');
    // "Rejected" would invent a human decision that nobody made.
    expect(d.label).not.toMatch(/reject|den(y|ied)/i);
    expect(DECISION_LABEL.not_approved).not.toMatch(/reject|den(y|ied)/i);
    expect(d.method).toContain('approval-store');
  });

  it('a measured true is approved and may be badged live', () => {
    const d = deriveApprovalDecision({ approved: true, approvalsMeasured: true });
    expect(d.state).toBe('approved');
    expect(d.live).toBe(true);
    expect(d.label).toBe('Approved');
  });

  it('the three states have three distinct labels and classes', () => {
    const states = (['approved', 'not_approved', 'no_decision'] as const).map(
      (s) => DECISION_LABEL[s],
    );
    expect(new Set(states).size).toBe(3);
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('deriveQueue — an empty table is "none pending", not "not configured"', () => {
  it('a real empty queue reads as no pending decisions, and is LIVE', () => {
    // Measured: {"requests":[]} with no warning key, /summary/counts all zeros.
    const q = deriveQueue({ requests: [], warning: undefined });
    expect(q.state).toBe('empty');
    expect(q.state).not.toBe('not_measured'); // not "unconfigured"
    expect(q.pendingCount).toBe(0);
    expect(q.live).toBe(true);
    expect(q.label).toBe('No pending decisions');
    expect(q.label).not.toMatch(/not configured|unavailable|error/i);
  });

  it('MUTATION GATE: a warning means NOT MEASURED, crossing from the same empty array', () => {
    // Identical `requests: []`, one extra key. approval_requests.py:96.
    const q = deriveQueue({ requests: [], warning: 'APPROVAL_REQUESTS_TABLE_NAME not configured' });
    expect(q.state).toBe('not_measured');
    expect(q.state).not.toBe('empty');
    expect(q.live).toBe(false);
    expect(q.label).toBe('Queue not measured');
    expect(q.method).toContain('not configured');
  });

  it('an empty-string warning is no warning', () => {
    expect(deriveQueue({ requests: [], warning: '' }).state).toBe('empty');
  });

  it('null requests is not measured, not empty', () => {
    const q = deriveQueue({ requests: null });
    expect(q.state).toBe('not_measured');
    expect(q.live).toBe(false);
  });

  it('pending rows are counted, with the pre-scoping total as the denominator', () => {
    const other: ApprovalRequest = {
      ...PENDING_REQUEST,
      request_id: 'req-2',
      resource_id: 'amazon.nova-pro-v1:0',
    };
    const q = deriveQueue({
      requests: [PENDING_REQUEST, other],
      resourceId: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    });
    expect(q.state).toBe('pending');
    expect(q.pendingCount).toBe(1);
    expect(q.totalReturned).toBe(2); // the denominator is published, not dropped
    expect(q.rows).toHaveLength(1);
    expect(q.method).toContain('scoped to resource_id');
  });

  it('a decided request is not pending', () => {
    const approved: ApprovalRequest = { ...PENDING_REQUEST, status: 'approved' };
    const q = deriveQueue({ requests: [approved] });
    expect(q.state).toBe('empty');
    expect(q.pendingCount).toBe(0);
    // The row was returned, so the denominator still sees it.
    expect(q.totalReturned).toBe(1);
  });

  it('scoping to a model with no requests is empty, not not_measured', () => {
    const q = deriveQueue({ requests: [PENDING_REQUEST], resourceId: 'amazon.titan-embed-text-v2:0' });
    expect(q.state).toBe('empty');
    expect(q.live).toBe(true);
    expect(q.totalReturned).toBe(1);
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('matchSpineRow — an ambiguous match must say it was ambiguous', () => {
  it('resolves a seeded drawer id to the canonical spine id', () => {
    const m = matchSpineRow(SPINE, { id: 'haiku-4-5', name: 'Claude Haiku 4.5' });
    expect(m.row?.model_id).toBe('anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(m.candidateCount).toBe(1);
  });

  it('MUTATION GATE: three Nova Pro variants are reported as three, and the base wins', () => {
    // The variants DISAGREE: v1:0 is in_use, the two suffixed ones are candidate. Silently
    // picking one would publish a variant's governance state as the model's.
    const m = matchSpineRow(SPINE, { id: 'nova-pro', name: 'Nova Pro' });
    expect(m.candidateCount).toBe(3);
    expect(m.candidateCount).toBeGreaterThan(1); // the UI must be able to disclose this
    expect(m.row?.model_id).toBe('amazon.nova-pro-v1:0'); // shortest = base variant
    expect(m.candidateIds).toEqual([
      'amazon.nova-pro-v1:0',
      'amazon.nova-pro-v1:0:24k',
      'amazon.nova-pro-v1:0:300k',
    ]);
  });

  it('no match returns null — which the caller renders as NOT MEASURED', () => {
    const m = matchSpineRow(SPINE, { id: 'opus-4-7', name: 'Claude Opus 4.7' });
    expect(m.row).toBeNull();
    expect(m.candidateCount).toBe(0);
  });

  it('an empty or missing spine matches nothing', () => {
    expect(matchSpineRow([], { id: 'haiku-4-5', name: 'Claude Haiku 4.5' }).row).toBeNull();
    expect(matchSpineRow(null, { id: 'haiku-4-5', name: 'Claude Haiku 4.5' }).row).toBeNull();
  });

  it('MUTATION GATE: a too-short key does not match by accident', () => {
    // The key must CROSS the >= 4 boundary to prove it. 'no' is a real substring of
    // normId('amazon.nova-pro-v1:0') === 'amazonnovaprov10', so with the length guard
    // relaxed this matches all three Nova rows and silently attributes Nova Pro's
    // governance to a model called "no". An 'ab'/'xy' fixture is a substring of nothing
    // and would pass either way, proving nothing.
    expect(normId('amazon.nova-pro-v1:0')).toContain('no');
    const m = matchSpineRow(SPINE, { id: 'no', name: 'no' });
    expect(m.row).toBeNull();
    expect(m.candidateCount).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('deriveApprovalCoverage — the denominator travels with the numerator', () => {
  it('a measured zero is a real finding and says so with its denominator', () => {
    const c = deriveApprovalCoverage({ rows: SPINE, approvalsMeasured: true });
    expect(c.approvedCount).toBe(0);
    expect(c.total).toBe(5);
    expect(c.text).toBe('0 of 5 models approved');
  });

  it('MUTATION GATE: an unmeasured read yields null, never 0', () => {
    // "0 approved" over a blind read is the most flattering available lie: it looks like a
    // strict regime when in fact nothing was read.
    const c = deriveApprovalCoverage({ rows: SPINE, approvalsMeasured: false });
    expect(c.approvedCount).toBeNull();
    expect(c.approvedCount).not.toBe(0);
    expect(c.total).toBe(5); // the denominator is still known
    expect(c.text).toContain('cannot tell');
    expect(c.text).not.toMatch(/^0 /);
  });

  it('an ABSENT population publishes no denominator at all, not "of 0 models"', () => {
    /**
     * BROWSER-VERIFIED DEFECT, 2026-11-03, on the new Approve tab. The panel rendered
     * "Approval coverage: cannot tell of 0 models" and stayed there through 40s of
     * polling, against a live spine of 134. `total` was `rows?.length ?? 0`, so a FAILED
     * POPULATION READ became a denominator of zero — a fabricated number asserting the
     * estate is empty, sitting inside a sentence that correctly said "cannot tell".
     *
     * WHY IT SHIPPED, and it is the shape this repo keeps paying for: every other test in
     * this describe block passes a real array for `rows`. **Not one crossed the branch
     * where `rows` is null**, so the `?? 0` was unreachable by the suite and no mutation
     * of it could fail.
     *
     * Two nulls that must not share a rendering:
     *   rows absent                      -> no denominator exists. Say that.
     *   rows present, approvals unread    -> "cannot tell of 134 models" (the test above).
     */
    for (const absent of [null, undefined]) {
      const c = deriveApprovalCoverage({ rows: absent, approvalsMeasured: true });
      expect(c.approvedCount).toBeNull();
      // THE ASSERTION THAT MATTERS: no fabricated zero denominator.
      expect(c.total).toBeNull();
      expect(c.total).not.toBe(0);
      expect(c.text).not.toMatch(/of 0 models/);
      expect(c.text).not.toMatch(/\bof \d/);
      expect(c.text).toContain('cannot tell');
      // And it must name WHICH read failed, or the reader cannot act on it.
      expect(c.text).toMatch(/population did not answer/);
    }
  });

  it('an absent population and an unread approval store read differently', () => {
    // The pair, asserted together: collapsing them is the defect, so the gate compares
    // them rather than checking each in isolation.
    const noPopulation = deriveApprovalCoverage({ rows: null, approvalsMeasured: true });
    const noApprovals = deriveApprovalCoverage({ rows: SPINE, approvalsMeasured: false });

    expect(noPopulation.text).not.toBe(noApprovals.text);
    expect(noPopulation.total).toBeNull();
    expect(noApprovals.total).toBe(5);
    // Both are "cannot tell", and that shared prefix is fine — the denominator is what
    // distinguishes them.
    expect(noPopulation.text).toContain('cannot tell');
    expect(noApprovals.text).toContain('cannot tell');
  });

  it('rows whose own approved is null leave the numerator and are declared', () => {
    const mixed: SpineRowLike[] = [
      { model_id: 'a', display_name: 'A', approved: true },
      { model_id: 'b', display_name: 'B', approved: false },
      { model_id: 'c', display_name: 'C', approved: null },
    ];
    const c = deriveApprovalCoverage({ rows: mixed, approvalsMeasured: true });
    expect(c.approvedCount).toBe(1);
    expect(c.total).toBe(3);
    // Denominator is the ANSWERED set, and the shortfall is stated rather than absorbed.
    expect(c.text).toBe('1 of 2 models approved (1 did not answer)');
  });

  it('all rows unanswered yields null, not 0', () => {
    const blind: SpineRowLike[] = [{ model_id: 'a', display_name: 'A', approved: null }];
    const c = deriveApprovalCoverage({ rows: blind, approvalsMeasured: true });
    expect(c.approvedCount).toBeNull();
    expect(c.text).toContain('cannot tell');
  });

  it('a counted approval is reflected', () => {
    const rows: SpineRowLike[] = [
      { model_id: 'a', display_name: 'A', approved: true },
      { model_id: 'b', display_name: 'B', approved: false },
    ];
    const c = deriveApprovalCoverage({ rows, approvalsMeasured: true });
    expect(c.approvedCount).toBe(1);
    expect(c.text).toBe('1 of 2 models approved');
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('the replaced fabrication must not come back', () => {
  it('no derivation can produce a "gates complete" ratio', () => {
    // The old panel printed `9/9 gates complete` from a seeded array. Nothing here counts
    // approved steps out of total steps, because no such measurement exists on this account.
    const all = [
      deriveGovernance({ storeState: 'readable', matches: [MODEL_DEPLOY_POLICY], action: 'deploy' }).attribution,
      deriveGovernance({ storeState: 'readable', matches: [], action: 'invoke' }).attribution,
      deriveApprovalDecision({ approved: null, approvalsMeasured: true }).label,
      deriveQueue({ requests: [] }).label,
      deriveApprovalCoverage({ rows: SPINE, approvalsMeasured: true }).text,
    ].join(' | ');
    expect(all).not.toMatch(/gates complete/i);
  });

  it('every not-measured path reports live=false, so none can sit under a Live badge', () => {
    const unmeasured = [
      deriveGovernance({ storeState: 'unconfigured', matches: [], action: 'deploy' }).live,
      deriveGovernance({ storeState: 'unreadable', matches: [], action: 'deploy' }).live,
      deriveApprovalDecision({ approved: null, approvalsMeasured: true }).live,
      deriveApprovalDecision({ approved: false, approvalsMeasured: false }).live,
      deriveQueue({ requests: [], warning: 'not configured' }).live,
      deriveQueue({ requests: null }).live,
    ];
    expect(unmeasured).toEqual([false, false, false, false, false, false]);
  });

  it('the ApprovalPolicy fixture really is the shared shape', () => {
    // If `components/approvals/api.ts` changes shape under us, this fails rather than the
    // panel silently rendering undefined.
    const p: ApprovalPolicy = MODEL_DEPLOY_POLICY;
    expect(p.required_role).toBe('OPERATOR');
    expect(p.sla_hours).toBe(48);
    expect(p.quorum).toBe(1);
  });
});

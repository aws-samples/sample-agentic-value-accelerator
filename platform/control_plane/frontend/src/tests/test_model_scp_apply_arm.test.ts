/**
 * The SCP apply arm's client-side gate, and the claims its panel is allowed to render.
 *
 * WHY A SEPARATE FILE FROM `test_model_scp_plan*`. Those cover a read. This covers a surface
 * that can issue an organization-wide write, and the properties worth pinning are different:
 * that `null` blocks exactly as `false` does, that the stale "there is no apply arm" claim
 * cannot come back, and that the panel never implies the write has been proven.
 *
 * THE DEFECT THIS FILE EXISTS TO PREVENT, measured twice in this module: a rendered absence
 * claim that outlives the absence. `enforce/ModelDenyPlanPanel.tsx` rendered "There is no
 * control here to apply this" at :190 while mounting the real apply arm at :418 -- one
 * component asserting the absence and rendering the control, 228 lines apart. The SCP panel
 * carried the mirror image ("There is no apply arm for this yet") until the arm shipped.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SCP_REFUSAL_LABEL,
  scpApplyBlockers,
} from '../components/govern/enforce/ModelScpPanel';
import type {
  AwsAllowlistExposure,
  AwsModelScpPlanResponse,
} from '../api/client';

const PANEL = join(
  __dirname, '..', 'components', 'govern', 'enforce', 'ModelScpPanel.tsx',
);
const SRC = readFileSync(PANEL, 'utf-8');

/** Strip block and line comments, so a positive assertion cannot be met by a comment. */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}
const CODE = codeOnly(SRC);

const GOOD_REASON = 'Restricting invocation to the four models approved at the review';

function exposure(over: Partial<AwsAllowlistExposure> = {}): AwsAllowlistExposure {
  return {
    approved: 4, in_use: 4, in_use_unapproved: 0, in_use_unapproved_models: [],
    unmeasured: 0, safe_to_attach: true, note: '', ...over,
  };
}

/** A plan on which NOTHING blocks. Each test flips exactly one field. */
function plan(over: Partial<AwsModelScpPlanResponse> = {}): AwsModelScpPlanResponse {
  return {
    can_take_effect: true,
    cannot_reasons: [],
    topology: {
      policy_type_enabled: true, account_count: 3, is_management_account: false,
      ou_count: 2, measured: true, read_errors: [],
    },
    policy_name: 'AvaModelGovernanceAllowlist',
    policy_document: {},
    approved_models: ['amazon.nova-micro-v1:0'],
    approvals_measured: true,
    budget: {
      size_bytes: 351, size_limit_bytes: 5120, would_exceed: false, entries: 1,
      entries_max_estimate: 68, bytes_per_entry_measured: 69, note: '',
    },
    grants_missing: [],
    attached: false,
    enforced: false,
    statement: '',
    live: true,
    source: '',
    note: null,
    method: '',
    idempotency_key: 'scp-abc',
    exposure: exposure(),
    write_proven: false,
    ...over,
  } as AwsModelScpPlanResponse;
}

describe('scpApplyBlockers', () => {
  // THE BASELINE, WITHOUT WHICH NOTHING BELOW MEANS ANYTHING. A derive that returned a
  // blocker unconditionally would satisfy every negative test in this block -- each would
  // find its expected blocker and never notice the others were spurious. That is the
  // fixture-does-not-cross-the-branch failure this repo has hit five times.
  it('returns NOTHING when every condition is clear', () => {
    expect(scpApplyBlockers(plan(), GOOD_REASON, true)).toEqual([]);
  });

  it('blocks when the plan has not loaded', () => {
    const got = scpApplyBlockers(null, GOOD_REASON, true);
    expect(got.length).toBeGreaterThan(0);
    expect(got.join(' ')).toContain('has not loaded');
  });

  // ── null blocks exactly as false does, which is the discipline ──────────────────────
  //
  // An unread topology is not permission to write. `can_take_effect === false` would let
  // `null` through, and `null` is what an AccessDeniedException on
  // organizations:DescribeOrganization produces.
  it.each([
    ['measured blocker', false],
    ['UNMEASURED topology', null],
  ])('blocks on a %s', (_label, value) => {
    const got = scpApplyBlockers(
      plan({ can_take_effect: value as boolean | null }), GOOD_REASON, true,
    );
    expect(got.join(' ')).toContain('cannot take effect');
  });

  it('blocks when the approved set is unknown', () => {
    expect(scpApplyBlockers(plan({ approvals_measured: false }), GOOD_REASON, true).join(' '))
      .toContain('approved set is unknown');
  });

  it('blocks when the plan issued no idempotency key', () => {
    expect(scpApplyBlockers(plan({ idempotency_key: null }), GOOD_REASON, true).join(' '))
      .toContain('issued no key');
  });

  it('blocks when the document is over the AWS size limit', () => {
    const over = plan();
    over.budget = { ...over.budget, would_exceed: true, size_bytes: 8632 };
    expect(scpApplyBlockers(over, GOOD_REASON, true).join(' '))
      .toContain('over the AWS size limit');
  });

  // ── the exposure, and its fail-closed asymmetry ────────────────────────────────────
  it.each([
    ['an ABSENT exposure', null],
    ['an UNMEASURED exposure', exposure({ safe_to_attach: null, unmeasured: 7 })],
    ['a measured-unsafe exposure', exposure({
      safe_to_attach: false, in_use_unapproved: 9,
      in_use_unapproved_models: ['a.b', 'c.d'],
    })],
  ])('blocks on %s', (_label, exp) => {
    const got = scpApplyBlockers(
      plan({ exposure: exp as AwsAllowlistExposure | null }), GOOD_REASON, true,
    );
    expect(got.join(' ')).toContain('deny models in use');
  });

  it('does NOT block on a measured-safe exposure', () => {
    expect(scpApplyBlockers(plan({ exposure: exposure() }), GOOD_REASON, true)).toEqual([]);
  });

  // ── the reason, which is the only durable record of the write ──────────────────────
  it.each([
    ['empty', ''],
    ['too short', 'too short'],
    ['long but one repeated word', 'aaaa aaaa aaaa aaaa aaaa aaaa'],
    ['long but a single word', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
  ])('blocks on a %s reason', (_label, reason) => {
    expect(scpApplyBlockers(plan(), reason, true).join(' ')).toContain('at least 20');
  });

  it('accepts a reason with 20+ characters and two distinct words', () => {
    expect(scpApplyBlockers(plan(), GOOD_REASON, true)).toEqual([]);
  });

  it('blocks while dry run is still on', () => {
    expect(scpApplyBlockers(plan(), GOOD_REASON, false).join(' ')).toContain('Dry run');
  });

  it('reports EVERY blocker at once, not the first', () => {
    const got = scpApplyBlockers(
      plan({
        can_take_effect: false, approvals_measured: false, idempotency_key: null,
        exposure: null,
      }),
      'x',
      false,
    );
    // SIX independent causes, enumerated rather than counted: a bare `toBe(6)` would be
    // satisfied by six copies of the same blocker, and it was wrong on the first pass (I
    // expected 5 and forgot the trivial reason, which the derive counted correctly).
    expect(got.length).toBe(6);
    for (const fragment of [
      'cannot take effect',
      'approved set is unknown',
      'issued no key',
      'deny models in use',
      'at least 20',
      'Dry run',
    ]) {
      expect(got.join(' '), `missing blocker: ${fragment}`).toContain(fragment);
    }
  });
});

describe('the refusal vocabulary', () => {
  it('labels every refusal code the backend can emit', () => {
    // POPULATION FROM THE BACKEND ENUM, not a hand-kept copy: a code added there without a
    // label here renders as a bare snake_case string to an operator.
    const enumSrc = readFileSync(
      join(
        __dirname, '..', '..', '..', 'backend', 'src', 'models',
        'govern_model_enforcement.py',
      ),
      'utf-8',
    );
    const block = enumSrc.slice(
      enumSrc.indexOf('class ScpApplyRefusal'),
      enumSrc.indexOf('def scp_plan_idempotency_key'),
    );
    expect(block.length).toBeGreaterThan(400);
    const codes = [...block.matchAll(/^\s{4}[A-Z_]+ = "([a-z_]+)"$/gm)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThanOrEqual(8);
    for (const code of codes) {
      expect(SCP_REFUSAL_LABEL[code], `no label for ${code}`).toBeTruthy();
    }
    // And the two SHARED allowlist codes, which live on the other enum.
    for (const code of [
      'allowlist_would_deny_models_in_use', 'allowlist_exposure_unmeasured',
    ]) {
      expect(SCP_REFUSAL_LABEL[code], `no label for shared code ${code}`).toBeTruthy();
    }
  });
});

describe('the panel renders no stale absence claim', () => {
  it('does not RENDER "there is no apply arm" while mounting one', () => {
    // `codeOnly` is correct here and the raw form would be WRONG: the supersession comment
    // quotes the old claim, as a good correction must, so a raw-source `not.toContain`
    // could never pass. This asserts on what RENDERS.
    expect(CODE.toLowerCase()).not.toContain('no apply arm');
    expect(CODE.toLowerCase()).not.toContain('there is no control here');
    // And the arm is genuinely mounted, so the assertion above is not vacuous.
    expect(CODE).toContain('<ModelScpApplyArm plan={plan} />');
    expect(CODE).toContain('function ModelScpApplyArm(');
  });

  it('keeps the superseded claim QUOTED, and after its correction', () => {
    // For a claim that lives in a COMMENT, assert on ORDER -- `codeOnly` strips the comment
    // and the claim alike, so a `not.toContain` over it can never fail.
    const marker = SRC.indexOf('THIS BLOCK USED TO SAY');
    const stale = SRC.indexOf('There is no apply arm for this yet');
    expect(marker).toBeGreaterThan(-1);
    expect(stale).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(stale);
  });

  it('never implies the write has been proven', () => {
    // The distinction between this arm and the IAM sibling. A mounted button implies a
    // working control unless something says otherwise, so the disclaimer must RENDER.
    expect(CODE).toContain('write never exercised');
    for (const forbidden of ['proven to prevent', 'has been applied', 'successfully attached']) {
      expect(CODE.toLowerCase()).not.toContain(forbidden);
    }
  });

  it('gates the write on ADMIN, matching the server', () => {
    expect(CODE).toContain("roleGate(roleRead ? roleLevel : null, 'ADMIN'");
    expect(CODE).not.toContain("'OPERATOR'");
  });

  it('renders the blockers as text rather than only as a tooltip', () => {
    // A `title=` standing in for a dropped guard has already shipped in this module. The
    // button's disabled state is not a statement of why, so the list must render.
    expect(CODE).toContain('{blockers.map((b) => (');
  });

  it('names the in-use models rather than only counting them', () => {
    expect(CODE).toContain('{plan.exposure.in_use_unapproved_models.map((m) => (');
  });

  it('says the orphaned policy was NOT rolled back, and why', () => {
    expect(CODE).toContain('was not rolled back');
    expect(CODE).toContain('already uncertain');
  });
});

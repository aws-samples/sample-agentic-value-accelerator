/**
 * THE ONLY SURFACE IN GOVERN THAT CAN ATTACH AN IAM POLICY. Its invariants, pinned.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS GATES AND WHY IT IS SOURCE-ASSERTED
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * This repo's vitest has no jsdom, so a component's contract is asserted structurally and
 * its wiring by reading the source — which is what every other gate in this module does,
 * and which has caught the real defects (a prop-less mount, a dropped scope) that a
 * snapshot would have recorded happily.
 *
 * The four properties that matter here are not cosmetic:
 *
 *   1. A URL MAY PRESELECT, A URL MAY NEVER ACT. No query parameter reaches the write, and
 *      no effect fires it. Both calls come from a click.
 *   2. NOTHING IS FETCHED ON MOUNT. The plan is 3.65s with no server cache and the estimate
 *      adds an IAM simulation plus several policy reads PER ROLE, so an arrival-path fetch
 *      would bill a Logs Insights query every time someone opened the Enforce section.
 *   3. DRY RUN IS THE DEFAULT, and arming is a SEPARATE act that resets after every run.
 *   4. NULL IS NOT ZERO, and a measured zero is the SAFEST target rather than an unknown.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { codeOnly, openingTags } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

const ARM = read('enforce', 'ModelDenyApplyArm.tsx');
const PANEL = read('enforce', 'ModelDenyPlanPanel.tsx');
const CLIENT = codeOnly(readFileSync(join(__dirname, '..', 'api', 'client.ts'), 'utf8'));

describe('a URL may preselect, a URL may never act', () => {
  it('the arm reads no search params and no route state', () => {
    // The repo-wide invariant, and this is the surface it exists for. A parameter that
    // could flip dry-run would make an IAM write reachable from an address bar.
    expect(ARM).not.toContain('useSearchParams');
    expect(ARM).not.toContain('useParams');
    expect(ARM).not.toContain('useLocation');
    expect(ARM).not.toContain('searchParams');
  });

  it('neither network call fires from an effect', () => {
    // `useEffect` is absent entirely rather than merely unused for the write: an effect
    // that fetched the ESTIMATE would also be a cost defect, so the whole hook is banned
    // and its absence is the simplest thing to keep true.
    expect(ARM).not.toContain('useEffect');
    expect(ARM).not.toContain('useLayoutEffect');
  });

  it('both calls are reached only from an onClick', () => {
    // The estimate and the apply each appear exactly once as a call, and each is inside a
    // click handler. Counted, because a second call site is how one of them acquires a
    // second path that skips the guards around it.
    expect((ARM.match(/modelDenyEstimate\(/g) ?? [])).toHaveLength(1);
    expect((ARM.match(/modelDenyApply\(/g) ?? [])).toHaveLength(1);
    expect(ARM).toContain('onClick={runEstimate}');
    expect(ARM).toContain('onClick={() => runApply(true)}');
    expect(ARM).toContain('onClick={() => runApply(false)}');
  });
});

describe('dry run is the default, and arming is a separate act', () => {
  it('the client method defaults dryRun to TRUE', () => {
    // Defence in depth: the server refuses independently with `dry_run_not_disabled`. But
    // a client default of false would make every forgetful caller a writer.
    expect(CLIENT).toContain('modelDenyApply: async (');
    expect(CLIENT).toMatch(/dryRun = true,/);
    expect(CLIENT).not.toMatch(/dryRun = false/);
  });

  it('the apply is a POST, and the two reads are GETs', () => {
    // A GET that wrote would be reachable by editing a URL, which is the design's stated
    // objection to an `apply` query parameter.
    expect(CLIENT).toMatch(/client\.post\("\/api\/v1\/govern\/enforcement\/model-deny-apply"/);
    expect(CLIENT).toMatch(/client\.get\("\/api\/v1\/govern\/enforcement\/model-deny-estimate"/);
    expect(CLIENT).toMatch(/client\.get\("\/api\/v1\/govern\/enforcement\/model-deny-plan"/);
    // ...and the apply endpoint is never reached by a GET.
    expect(CLIENT).not.toMatch(/client\.get\([^)]*model-deny-apply/);
  });

  it('the write button needs the estimate ready, a real reason, the arm checkbox AND the role', () => {
    /**
     * FOUR CONJUNCTS SINCE 2026-11-12, and it was three. `&& !roleBlocked` was added with
     * the RBAC affordance gating: `POST /govern/enforcement/model-deny-apply` is
     * `require_role(Role.ADMIN)`, and offering the write to a caller the server will refuse
     * is what that change exists to stop.
     *
     * Asserted as the WHOLE expression, which is why updating it here was forced rather than
     * optional — a fragment would have been satisfied by any one conjunct, and the role
     * conjunct would then have been pinned by nothing. Deleting `!roleBlocked` from the
     * component now fails this line.
     */
    expect(ARM).toContain(
      "const canWrite = estimate?.ready_to_confirm === true && !reasonBad && armed && !roleBlocked;",
    );
    expect(ARM).toContain('disabled={busy !== null || !canWrite}');
    // `=== true` rather than truthiness, because `ready_to_confirm` arrives over the wire
    // and an absent field must not read as ready.
    expect(ARM).not.toMatch(/estimate\?\.ready_to_confirm\s*&&/);
  });

  it('arming RESETS after every run, dry or real', () => {
    // A second click must be its own decision. Without this, one real write leaves the
    // control armed and the next dry-run click is a live write.
    expect(ARM).toContain('setArmed(false);');
    expect(ARM).toContain('const [armed, setArmed] = useState(false);');
  });

  it('a successful real write clears the estimate it was taken against', () => {
    // The write changed the estate the estimate described, so its idempotency key no
    // longer describes reality. Forcing a fresh estimate is what stops a second apply
    // keying off a plan that no longer holds.
    expect(ARM).toContain('if (!dryRun && out.roles_written > 0) setEstimate(null);');
  });
});

describe('nothing is fetched on mount', () => {
  it('the arm has no fetch on arrival and the panel mounts it behind a plan', () => {
    // The estimate is MORE expensive than the plan (an IAM simulation plus several policy
    // reads per role), and the plan is already click-to-fetch for cost reasons.
    expect(ARM).not.toContain('useEffect');
    // Mounted inside the `plan ? ... : null` arm, so it cannot appear before a plan exists.
    const tags = openingTags(PANEL, 'ModelDenyApplyArm');
    expect(tags).toHaveLength(1);
    const iPlanGuard = PANEL.indexOf('{plan && derived ?');
    const iArm = PANEL.indexOf('<ModelDenyApplyArm');
    expect(iPlanGuard).toBeGreaterThan(0);
    expect(iArm).toBeGreaterThan(iPlanGuard);
  });

  it('the arm is passed the RULE, not the plan object', () => {
    // The server recomputes the plan from the rule and compares its own key against the
    // submitted one. Handing the arm a plan to trust would defeat the staleness check
    // that is the entire purpose of the key.
    expect(PANEL).toContain('<ModelDenyApplyArm rule={selected} />');
    expect(PANEL).not.toMatch(/<ModelDenyApplyArm[^>]*plan=/);
  });

  it('the submitted key comes from the estimate the reader was shown', () => {
    expect(ARM).toContain('rule, estimate.idempotency_key, reason, dryRun,');
  });
});

describe('null is not zero, and a measured zero is the safest target', () => {
  it('the per-role count branches on === null, never truthiness', () => {
    // `stopped || 'not measured'` would render a measured 0 as unknown, inverting the
    // meaning of the safest possible target.
    expect(ARM).toContain('{stopped === null ? (');
    expect(ARM).not.toMatch(/stopped\s*\?\?\s*0/);
    expect(ARM).not.toMatch(/stopped\s*\|\|/);
    expect(ARM).not.toMatch(/invocations_stopped\s*\|\|/);
    expect(ARM).not.toMatch(/invocations_stopped\s*\?\?\s*0/);
  });

  it('a measured zero says so, in different words from an unanswered read', () => {
    // Three facts, three strings: a count, a measured idle role, and a read that did not
    // answer. Collapsing any two is this module's most repeated defect.
    expect(ARM).toContain('invocations not measured');
    expect(ARM).toContain('MEASURED ZERO');
    expect(ARM).toContain('it is a different fact from an unanswered read');
  });

  it('the WITHHELD total is distinguished from a zero total', () => {
    expect(ARM).toContain('{estimate.invocations_stopped_total === null ? (');
    expect(ARM).toContain('total withheld');
    expect(ARM).not.toMatch(/invocations_stopped_total\s*\|\|/);
  });

  /**
   * RE-POINTED 2026-11-20, AND IT WAS GREEN OVER A PHANTOM.
   *
   * This asserted `target.invocations_floor === true`, which is the name the TS interface
   * carried and NOT the name the backend sends. `ApplyTargetEstimate` declares
   * `invocations_stopped_is_floor`
   * (`backend/src/models/govern_model_enforcement.py:1992`) with no alias; `invocations_floor`
   * belongs to a DIFFERENT model on a DIFFERENT response (`AffectedPrincipal`, `:1199`),
   * which is how the wrong name looked plausible. Because the field was declared optional,
   * `tsc` never complained and `undefined === true` was always false — so the floor chip was
   * unreachable for the whole life of this file and this test passed over it.
   *
   * It also covered only the per-TARGET flag while the TOTAL's was a phantom of the same
   * kind, under a tooltip claiming "Every target answered". Both are asserted now, and both
   * against the WIRE name, so renaming the field back breaks the test rather than the UI.
   */
  it('a FLOOR is marked, because the real figure is higher', () => {
    expect(ARM).toContain('target.invocations_stopped_is_floor === true');
    expect(ARM).toContain('A FLOOR, not a total');
    // The total's flag, which this test used to leave entirely unguarded.
    expect(ARM).toContain('estimate.invocations_stopped_total_is_floor === true');
    // The phantom names must not come back. Asserted over comment-stripped source
    // because this file's own docblock above quotes both of them.
    const armCode = ARM
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map(l => l.replace(/\/\/.*$/, ''))
      .join('\n');
    expect(armCode).not.toContain('invocations_floor');
    expect(armCode).not.toContain('invocations_stopped_total_floor');
  });
});

describe('the refusals are the product, not an error state', () => {
  it('every refusal renders, not just the first', () => {
    expect(ARM).toContain('codes.map((code, i) => (');
    expect(ARM).toContain('{details[i] ?? \'No detail published.\'}');
    // A code with no sentence is a refusal an operator cannot act on, so the fallback is
    // explicit rather than an empty string.
    expect(ARM).not.toMatch(/details\[i\]\s*\?\?\s*''/);
  });

  it('refusals render on BOTH the estimate and the apply result', () => {
    // Counted: the dry-run result's refusals are the ones that say why nothing happened,
    // and dropping that copy would make an all-`would_write` result look like an apply.
    // TWO SITES, measured: the estimate's refusals and the apply result's. (The third
    // `RefusalList` occurrence is its `function` declaration, which is not a `<` tag -
    // my first version asserted 3 and was simply wrong about the file.)
    expect((ARM.match(/<RefusalList/g) ?? [])).toHaveLength(2);
    const iEstimate = ARM.indexOf('<RefusalList codes={estimate.refusals}');
    const iApplied = ARM.indexOf('<RefusalList codes={applied.refusals}');
    expect(iEstimate).toBeGreaterThan(0);
    expect(iApplied).toBeGreaterThan(iEstimate);
  });

  it('the outcome renders the STATE, not the written boolean alone', () => {
    // `written: false` covers a dry run, a refusal and a failure - three things an
    // operator must act on differently.
    expect(ARM).toContain('{outcome.state}');
    expect(ARM).toContain("outcome.state === 'written'");
    expect(ARM).toContain("outcome.state === 'failed'");
  });

  it('there is NO rollback button, and the instruction travels with the failure', () => {
    // Design 6.3: rollback is a HUMAN sequence. An automatic un-write issued in response
    // to a failed write means more writes into an identity layer already in doubt.
    expect(ARM).not.toMatch(/DeleteRolePolicy\(/);
    expect(ARM).not.toContain('modelDenyRollback');
    // THE INSTRUCTION RENDERS, which is the half that matters, and it comes from the
    // SERVER rather than being retyped here: each failed outcome's `detail` carries the
    // `iam:DeleteRolePolicy` line, and `statement` carries it on a successful write.
    //
    // My first version asserted the phrase "rollback is a human sequence" over `ARM`,
    // which is `codeOnly(...)` - so it stripped the comment the phrase lives in and could
    // never pass. Assert what RENDERS, not what the file says about itself.
    expect(ARM).toContain('{outcome.detail}');
    expect(ARM).toContain('{applied.statement}');
  });
});

describe('the arm states what it is, honestly', () => {
  it('it uses PendingDataBadge before the estimate and a live badge after', () => {
    // A `LiveDataBadge` over an absent read would be the worst badge in this module.
    expect(ARM).toContain('<PendingDataBadge api="govern/enforcement/model-deny-estimate" />');
    expect(ARM).toContain('live={estimate.live}');
  });

  it('a failed call is distinguished from a refusal', () => {
    // A network error means nothing is KNOWN about whether the write would be allowed.
    // Rendering it as a refusal would publish a verdict from no evidence.
    expect(ARM).toContain('This is a failed call, not a refusal');
  });

  it('renders no paragraph tags, per the module prose rule', () => {
    expect(ARM).not.toMatch(/<p[ >]/);
  });
});

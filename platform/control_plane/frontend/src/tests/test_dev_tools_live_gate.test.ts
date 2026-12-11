/**
 * `live` IS A STATEMENT ABOUT THE READ, SO A NUMBER MAY NOT OUTLIVE IT.
 *
 * Three surfaces — `DevToolsGovernance.tsx`, `marketplace/MarketplaceAdmin.tsx` and
 * `marketplace/MarketplaceLanding.tsx` — rendered figures off payloads whose own `live`
 * flag was consulted only by the badge beside them. On a server-side degrade those
 * payloads still arrive with HTTP 200 and well-typed ZEROS in every numeric field, because
 * the Pydantic models default them. Each construction site was read before this file was
 * written; the citations are in the fixtures below, one per arm.
 *
 * ## WHY THE BADGE WAS NOT ENOUGH, which is the belief this file exists to break
 *
 * `<LiveDataBadge live={false}/>` degrades to a Demo pill, so provenance IS labelled — and
 * that is where the reasoning stopped on all three screens. A label says where a number
 * came from. It does not stop `$0.00` reading as "nothing was spent", `0` as "nothing was
 * found", `0%` as a measured failure rate, or an emerald tick as a cleared queue. Those are
 * measurements nobody took, and this repo's standing rule is that a derived or fabricated
 * number must never render under a provenance claim at all.
 *
 * ## WHAT IS DRIVEN VS WHAT IS SCANNED, and why both
 *
 * The predicates are PURE and exported, so the rules above are executed rather than
 * pattern-matched: `devToolsReadState` / `measured` / `unmeasuredReason` out of
 * `DevToolsGovernance.tsx`, and `marketplaceProvenance` / `mayRenderNumber` /
 * `marketplaceUnmeasuredReason` out of `MarketplaceLanding.tsx`. Those tests are the load
 * bearing half.
 *
 * The CALL SITES still need a source scan, because vitest here runs with no jsdom and no
 * React Testing Library, so no component body can be rendered. Two rules this repo paid
 * for apply to that half and are followed throughout:
 *
 *   - assert over `codeOnly(...)`, never raw source. A positive assertion over raw text is
 *     satisfied by the COMMENT that describes the line — and every fix in these three files
 *     is commented with the construct it replaced, so the raw form would pass over a
 *     reverted fix.
 *   - a negative assertion (`not.toContain`) over `codeOnly` is the right shape for a CODE
 *     construct and the wrong one for a claim that lives in a comment, since `codeOnly`
 *     strips comments and the assertion then cannot fail. Every `not.toContain` here names
 *     a code construct.
 *
 * Mutation-proven: `.scratch_livegate_devtools/mutate.py` at the repo root, which replaces
 * EVERY occurrence of its anchor (a first-occurrence replace can hit an identically named
 * field elsewhere and produce an ineffective mutation that reads exactly like a gate hole),
 * grades on the parsed vitest summary line rather than the return code, and records a
 * missing anchor as a SURVIVOR.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';
import {
  devToolsReadState,
  measured,
  unmeasuredReason,
} from '../components/govern/DevToolsGovernance';
import {
  NOT_MEASURED,
  SEEDED_MARKETPLACE_SOURCES,
  marketplaceProvenance,
  marketplaceUnmeasuredReason,
  mayRenderNumber,
} from '../components/govern/marketplace/MarketplaceLanding';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const devTools = codeOnly(readFileSync(join(GOVERN, 'DevToolsGovernance.tsx'), 'utf8'));
const admin = codeOnly(readFileSync(join(GOVERN, 'marketplace', 'MarketplaceAdmin.tsx'), 'utf8'));
const landing = codeOnly(readFileSync(join(GOVERN, 'marketplace', 'MarketplaceLanding.tsx'), 'utf8'));

// ═══════════════════════════════════════════════════════════════════════════════════════
// THE REAL DEGRADE PAYLOADS, each copied from the constructor that emits it
// ═══════════════════════════════════════════════════════════════════════════════════════

/** `govern_developer_ai_service.py:4264` — the CloudTrail read raised. Four `= 0` defaults
 *  from `models/govern_developer_ai.py:848-851`, and the reason in `note`. */
const POLICY_EVAL_FAILED = {
  policy_id: 'unknown',
  policy_name: 'Unknown',
  total_evaluated: 0,
  approved_count: 0,
  blocked_count: 0,
  review_count: 0,
  violations: [] as unknown[],
  live: false,
  source: 'unavailable',
  note: 'CloudTrail access failed: An error occurred (AccessDeniedException)',
};

/** `govern_developer_ai_service.py:4241` — the measured arm, with a genuine zero in it.
 *  A quiet week is a measurement and must still print. */
const POLICY_EVAL_MEASURED_ZERO = {
  ...POLICY_EVAL_FAILED,
  live: true,
  source: 'cloudtrail',
  note: null as string | null,
};

/** `govern_developer_ai_service.py:4784` — `period_days` is the ONLY honest field on this
 *  arm, because that constructor sets it explicitly from the request. */
const COST_FAILED = {
  period_days: 7,
  total_requests: 0,
  total_estimated_cost_usd: 0.0,
  by_tool: [] as unknown[],
  by_user: [] as unknown[],
  by_model: [] as unknown[],
  trend: [] as unknown[],
  live: false,
  source: 'unavailable',
  note: 'CloudTrail access failed: ThrottlingException',
};

/** `govern_developer_ai_service.py:3305` / `:3868` — both scanners' failure arms. */
const LOCAL_AGENTS_FAILED = {
  agents: [] as unknown[],
  total_found: 0,
  by_tool: [] as unknown[],
  critical_count: 0,
  high_count: 0,
  medium_count: 0,
  live: false,
  source: 'codecommit-unavailable',
  note: 'CodeCommit access failed: RepositoryDoesNotExistException',
};

/** `govern_marketplace_service.py:1398` — the scan raised. Five `= 0` defaults. */
const ADMIN_SUBS_FAILED = {
  subscriptions: [] as unknown[],
  total: 0,
  active_count: 0,
  pending_count: 0,
  revoked_count: 0,
  expired_count: 0,
  denied_count: 0,
  live: false,
  source: 'error',
  note: 'An error occurred (ResourceNotFoundException) calling the Scan operation',
};

/** `govern_marketplace_service.py:1359` — the table is absent, so seeded rows are
 *  substituted. The counts are REAL and non-zero; a Demo badge over them is honest. */
const ADMIN_SUBS_SEEDED = {
  ...ADMIN_SUBS_FAILED,
  total: 3,
  active_count: 2,
  pending_count: 1,
  source: 'demo',
  note: null as string | null,
};

// ═══════════════════════════════════════════════════════════════════════════════════════
// 1. THE PURE PREDICATES — driven, not scanned
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('devToolsReadState separates the four states a read can be in', () => {
  it('distinguishes "no answer yet" from "the server said not live"', () => {
    // The whole defect in one assertion: these two must not collapse, because only the
    // second is a statement the server actually made.
    expect(devToolsReadState(true, null)).toBe('reading');
    expect(devToolsReadState(false, null)).toBe('no-answer');
    expect(devToolsReadState(false, POLICY_EVAL_FAILED)).toBe('degraded');
    expect(devToolsReadState(false, POLICY_EVAL_MEASURED_ZERO)).toBe('measured');
  });

  it('lets a payload that has already answered survive a refresh', () => {
    // `loading` wins only while there is nothing to show. Blanking figures that are about
    // to be replaced is the "told the customer they were disconnected for 30s" defect.
    expect(devToolsReadState(true, POLICY_EVAL_MEASURED_ZERO)).toBe('measured');
    expect(devToolsReadState(true, POLICY_EVAL_FAILED)).toBe('degraded');
  });

  it('treats undefined exactly as null, because an absent field is not a verdict', () => {
    expect(devToolsReadState(false, undefined)).toBe('no-answer');
  });
});

describe('measured() is the only route from a payload to a number', () => {
  it('passes a measured ZERO through — a quiet window is a measurement', () => {
    const m = measured(POLICY_EVAL_MEASURED_ZERO);
    expect(m).not.toBeNull();
    // Paired with a positive assertion deliberately: `not.toBeNull()` alone PASSES over a
    // deleted field in the installed vitest, which is the documented blind matcher.
    expect(m?.total_evaluated).toBe(0);
    expect(m?.live).toBe(true);
  });

  it('withholds the payload on the degraded arm even though every number is present', () => {
    // `total_evaluated` is 0, not absent. A null check cannot see this.
    expect(POLICY_EVAL_FAILED.total_evaluated).toBe(0);
    expect(measured(POLICY_EVAL_FAILED)).toBeNull();
    expect(measured(COST_FAILED)).toBeNull();
    expect(measured(LOCAL_AGENTS_FAILED)).toBeNull();
  });

  it('withholds on no answer at all', () => {
    expect(measured(null)).toBeNull();
    expect(measured(undefined)).toBeNull();
  });
});

describe('unmeasuredReason carries the server\'s own words, not a paraphrase', () => {
  it('quotes the note, because the note names the AWS call that failed', () => {
    const reason = unmeasuredReason('degraded', POLICY_EVAL_FAILED, 'policy evaluation');
    expect(reason).toContain('CloudTrail access failed');
    expect(reason).toContain('AccessDeniedException');
    // And the source, so the reader can tell which of two degrade arms they are on.
    expect(reason).toContain('unavailable');
  });

  it('still says "not zero" when the server offers no note', () => {
    // `unmeasuredReason` takes only what it READS (`note`, `source`), deliberately — the
    // liveness verdict is already settled by `devToolsReadState` and passed in as `state`,
    // so the two cannot disagree about one payload. Hence no `live` here.
    const reason = unmeasuredReason('degraded', { source: 'cloudtrail-unavailable' }, 'cost attribution');
    expect(reason).toMatch(/not zero/i);
    expect(reason).toContain('cost attribution');
    expect(reason).toContain('cloudtrail-unavailable');
  });

  it('names the subject when nothing answered, rather than claiming a server verdict', () => {
    const reason = unmeasuredReason('no-answer', null, 'harness discovery');
    expect(reason).toContain('harness discovery');
    expect(reason).toMatch(/not zero/i);
    expect(reason).not.toMatch(/reported itself not live/);
  });
});

describe('marketplaceProvenance separates SEEDED data from a FAILED read', () => {
  it('calls the demo arm seeded and the error arm unmeasured', () => {
    // Both are `live: false`. One has real numbers worth showing under a Demo badge; the
    // other has five zeros. A single boolean cannot tell them apart, which is why the
    // marketplace screens needed three states rather than two.
    expect(ADMIN_SUBS_SEEDED.live).toBe(false);
    expect(ADMIN_SUBS_FAILED.live).toBe(false);
    expect(marketplaceProvenance(ADMIN_SUBS_SEEDED)).toBe('seeded');
    expect(marketplaceProvenance(ADMIN_SUBS_FAILED)).toBe('unmeasured');
  });

  it('calls a live read measured, including one that measured zero rows', () => {
    expect(marketplaceProvenance({ ...ADMIN_SUBS_FAILED, live: true, source: 'dynamodb' })).toBe('measured');
  });

  it('calls no answer unmeasured', () => {
    expect(marketplaceProvenance(null)).toBe('unmeasured');
    expect(marketplaceProvenance(undefined)).toBe('unmeasured');
  });

  it('FAILS CLOSED on a source it does not recognise', () => {
    // The direction that matters. An allowlist degrades an unknown source to the em dash;
    // a denylist (`source !== 'error'`) would resume rendering five zeros the day the
    // backend renames that arm, with nothing red anywhere in this repo.
    expect(marketplaceProvenance({ live: false, source: 'some-future-failure-arm' })).toBe('unmeasured');
    expect(marketplaceProvenance({ live: false })).toBe('unmeasured');
    expect(marketplaceProvenance({ live: false, source: '' })).toBe('unmeasured');
  });

  it('pins the exact membership of the seeded allowlist', () => {
    // A CARDINALITY PIN, because no independent population exists: this set is a reading of
    // another repository's constructors, so nothing in this tree can regenerate it. Pinning
    // the exact keys means widening it (which would let a failure arm render numbers) or
    // shrinking it (which would blank seeded data) shows up in a diff rather than silently.
    expect([...SEEDED_MARKETPLACE_SOURCES.keys()].sort()).toEqual(['aggregation', 'demo']);
    for (const [source, why] of SEEDED_MARKETPLACE_SOURCES) {
      // Every entry must carry a REASON a user can read, not just a key. The badge renders
      // this string, so an empty one would put an anonymous "Demo" pill on screen.
      expect(why.length).toBeGreaterThan(20);
      expect(marketplaceProvenance({ live: false, source })).toBe('seeded');
    }
  });
});

describe('mayRenderNumber is the single test both marketplace screens share', () => {
  it('is true for measured and seeded, false for unmeasured', () => {
    expect(mayRenderNumber({ ...ADMIN_SUBS_FAILED, live: true })).toBe(true);
    expect(mayRenderNumber(ADMIN_SUBS_SEEDED)).toBe(true);
    expect(mayRenderNumber(ADMIN_SUBS_FAILED)).toBe(false);
    expect(mayRenderNumber(null)).toBe(false);
  });

  it('agrees with marketplaceProvenance on every arm, so the two cannot drift', () => {
    const arms = [
      { ...ADMIN_SUBS_FAILED, live: true },
      ADMIN_SUBS_SEEDED,
      ADMIN_SUBS_FAILED,
      { live: false, source: 'unknown-arm' },
      null,
      undefined,
    ];
    for (const arm of arms) {
      expect(mayRenderNumber(arm)).toBe(marketplaceProvenance(arm) !== 'unmeasured');
    }
  });
});

describe('marketplaceUnmeasuredReason surfaces the boto exception the handler caught', () => {
  it('quotes the note and the source', () => {
    const reason = marketplaceUnmeasuredReason(ADMIN_SUBS_FAILED, 'subscriptions');
    expect(reason).toContain('ResourceNotFoundException');
    expect(reason).toContain('error');
  });

  it('says "not zero" when there is no payload at all', () => {
    expect(marketplaceUnmeasuredReason(null, 'subscriptions')).toMatch(/not zero/i);
  });
});

describe('NOT_MEASURED is the em dash and never a zero', () => {
  it('is a dash', () => {
    expect(NOT_MEASURED).toBe('—');
    expect(NOT_MEASURED).not.toBe('0');
    expect(NOT_MEASURED).not.toBe('');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 2. THE CALL SITES — the figures that actually reach the screen
//
// Each `it()` below names the defect it pins rather than the code shape, because the shape
// is what changes when someone refactors and the defect is what must not come back.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('DevToolsGovernance: no figure is reachable without its own live flag', () => {
  it('declares the gated handles once, so no render site re-derives liveness', () => {
    // Four reads, four handles. A per-site gate is a hand-kept list: the next figure added
    // to one of these panels would be ungated by default and nothing would go red.
    for (const handle of [
      'const policyMeasured = measured(policyEvaluation)',
      'const costMeasured = measured(costData)',
      'const localAgentsMeasured = measured(localAgentsData)',
      'const harnessesMeasured = measured(aidlcHarnesses)',
    ]) {
      expect(devTools).toContain(handle);
    }
  });

  it('never reads a policy-evaluation count off the raw payload again', () => {
    // THE DEFECT: `{policyEvaluation && (` opened a block that rendered four counts and a
    // percentage with `live` consulted only by the badge — and the badge's false arm was
    // `{policyEvaluation?.live && <badge/>}`, i.e. NOTHING, so a degraded read published
    // "0 evaluated / 0 approved / 0% / 0 review / 0 blocked" with no provenance mark at all.
    for (const field of ['total_evaluated', 'approved_count', 'review_count', 'blocked_count']) {
      expect(devTools).not.toContain(`policyEvaluation.${field}`);
    }
    // And the badge can no longer vanish.
    expect(devTools).toContain('<LiveDataBadge live={policyEvaluation?.live === true} source="CloudTrail" />');
    expect(devTools).not.toContain('{policyEvaluation?.live && <LiveDataBadge');
  });

  it('does not state a 0% approval rate over a population of nothing', () => {
    // `: '0%'` was the fallback for a zero denominator. A share of nothing is not 0%.
    const approvalShare = /total_evaluated > 0[\s\S]{0,220}?'0%'/.test(devTools);
    expect(approvalShare).toBe(false);
  });

  it('never reads a cost-attribution figure off the raw payload again', () => {
    for (const expr of [
      'costData.total_requests',
      'costData.by_tool.length',
      'costData.by_user.length',
      'costData.by_model.length',
      'formatUsd(costData?.total_estimated_cost_usd)',
      'costData?.trend?.map',
    ]) {
      expect(devTools).not.toContain(expr);
    }
    // `period_days` is the exception and stays, because the failure constructor sets it
    // explicitly from the request rather than defaulting it.
    expect(devTools).toContain('costData.period_days');
  });

  it('never reads a local-agent count off the raw payload again', () => {
    for (const field of ['total_found', 'critical_count', 'high_count', 'medium_count']) {
      expect(devTools).not.toContain(`localAgentsData.${field}`);
    }
    expect(devTools).toContain('localAgentsMeasured.total_found');
  });

  it('does not publish "0 active users" or "0 policies" from a degraded read', () => {
    expect(devTools).not.toContain('aidlcHarnesses ? aidlcHarnesses.total_users');
    expect(devTools).toContain('harnessesMeasured ? harnessesMeasured.total_users');
    // ASSERTED AS AN ABSENCE OF THE RAW READ, NOT A PRESENCE OF THE GUARD. A MUTATION
    // SURVIVED THE FIRST VERSION OF THIS LINE: it was
    // `toContain('harnessPolicies?.live === true')`, which the `title=` attribute three
    // lines below the figure also satisfies — so reverting the RENDERED expression to a
    // bare `harnessPolicies ?` left this green. The component now reads through a
    // `harnessPoliciesMeasured` handle, and `harnessPolicies.total` appearing anywhere in
    // code is the defect itself, which no sibling line can stand in for.
    expect(devTools).not.toContain('harnessPolicies.total');
    expect(devTools).toContain('harnessPoliciesMeasured.total');
    expect(devTools).toContain('const harnessPoliciesMeasured = measured(harnessPolicies);');
  });

  it('withholds the COLOUR with the number, not just the number', () => {
    // Colouring an unmeasured value rose or emerald is the same assertion by another means.
    // The rose "N Found" pill and the emerald "Detected via userAgent" pulse both sit
    // behind their gate now.
    expect(devTools).toContain('localAgentsMeasured ? (');
    expect(devTools).toContain('{costMeasured ? (');
    expect(devTools).toContain('userAgent detection not measured');
  });

  it('makes the "no bar" branch reachable by testing the DENOMINATOR where it is known', () => {
    // THE DEFECT: `barWidthPct(withRequests, principals || null)` returns `null` only when
    // the VALUE is nullish, and `withRequests` is an `Array.length`. So the dashed
    // "nothing to scale against" track was unreachable and a 0%-filled blue bar rendered
    // in its place — which reads as a measured zero share.
    expect(devTools).toContain('principals > 0 ? barWidthPct(withRequests, principals) : null');
    expect(devTools).toContain('periodDays > 0 ? barWidthPct(activeDays, periodDays) : null');
    expect(devTools).not.toContain('barWidthPct(withRequests, principals || null)');
    expect(devTools).not.toContain('barWidthPct(activeDays, periodDays || null)');
    // The branches they feed must still exist, or the fix is pointless.
    expect(devTools).toContain('requestShare == null ? (');
    expect(devTools).toContain('activeDayShare == null ? (');
  });

  it('surfaces the server\'s note rather than a guess at the cause', () => {
    // "CodeCommit not accessible — check AWS credentials" was a GUESS; the two failure
    // notes name different services with different remedies.
    expect(devTools).not.toContain('check AWS credentials');
    const calls = devTools.match(/unmeasuredReason\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(6);
    // AND THE CONDITION IS PINNED, NOT JUST THE CALL. A MUTATION SURVIVED THE FIRST
    // VERSION OF THIS TEST: replacing the local-agent empty state's condition with
    // `{false` leaves the `unmeasuredReason(` call on the dead arm, so the count above is
    // unchanged and `check AWS credentials` is still absent — while every unmeasured read
    // once again renders "No local agent configs found", a fabricated measured negative.
    // A call that cannot be reached is not a disclosure, so the reach is asserted too.
    expect(devTools).toContain('{localAgentsData != null && !localAgentsMeasured');
    const measuredNegativeAt = devTools.indexOf('No local agent configs found');
    const guardAt = devTools.indexOf('{localAgentsData != null && !localAgentsMeasured');
    expect(measuredNegativeAt).toBeGreaterThan(-1);
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(measuredNegativeAt);
  });

  it('gives the shadow-usage badge a derived source instead of crediting Bedrock always', () => {
    // `shadow_ai.live` is the invocation-log TOKEN read; the count beside it is CloudTrail,
    // which cannot have failed or the block would be absent. So the count stays and only
    // the attribution narrows.
    expect(devTools).toContain('shadowTokensMeasured');
    expect(devTools).toContain("'CloudTrail shadow-AI detection'");
    expect(devTools).not.toContain('source="Bedrock invocation logs + CloudTrail shadow-AI detection"');
  });
});

describe('MarketplaceAdmin: the five status tiles and the approval queue', () => {
  it('no longer gates a subscription count on the response merely existing', () => {
    // THE DEFECT: `subscriptions == null ? '—' : subscriptions.<count>` closed the
    // fetch-failed arm only. The arm AWS actually produces is HTTP 200 with
    // `source="error"` and five zeros, so "Revoked: 0" read as nothing-has-been-revoked.
    for (const field of ['total', 'active_count', 'pending_count', 'revoked_count', 'expired_count']) {
      expect(admin).not.toContain(`subscriptions == null ? '—' : subscriptions.${field}`);
    }
    expect(admin).toContain('mayRenderNumber(subscriptions)');
  });

  it('does not render an emerald all-clear over an approval queue that failed to read', () => {
    // `approvals?.total === 0` was TRUE on the failure arm, so a raised scan drew a green
    // check-circle and "No pending approvals" — the strongest claim this tab can make.
    expect(admin).toContain('{!mayRenderNumber(approvals) ? (');
    expect(admin).toContain('approvals?.total === 0 ? (');
    // ORDER IS THE PROPERTY, not the presence of the two branches. A ternary chain picks
    // the first true arm, so an unmeasured arm written AFTER `approvals?.total === 0`
    // would never be reached and the green tick would still win.
    //
    // BOTH INDEXES ARE PINNED ABOVE -1 FIRST, because `indexOf` returns -1 for an absent
    // needle and `-1 < anything` is true — so deleting the unmeasured arm would satisfy
    // this comparison VACUOUSLY. (The `toContain` above also catches that, but an ordering
    // assertion that passes on absence is the shape this repo has been burned by, so it is
    // closed here rather than left to a sibling line in the same `it()`.)
    const unmeasuredAt = admin.indexOf('!mayRenderNumber(approvals)');
    const allClearAt = admin.indexOf('approvals?.total === 0 ? (');
    expect(unmeasuredAt).toBeGreaterThan(-1);
    expect(allClearAt).toBeGreaterThan(-1);
    expect(unmeasuredAt).toBeLessThan(allClearAt);
  });

  it('gates the pending counter on the same test as the panel below it', () => {
    expect(admin).not.toContain("approvals == null ? '—' : approvals.total");
    expect(admin).toContain('mayRenderNumber(approvals) && approvals != null ? approvals.total : NOT_MEASURED');
  });

  it('gates the listings counter too, so the property is enforced not inherited', () => {
    expect(admin).not.toContain("listings == null ? '—' : listings.total");
    expect(admin).toContain('mayRenderNumber(listings) && listings != null ? listings.total : NOT_MEASURED');
  });

  it('tells the user WHICH not-live state they are in, on every badge', () => {
    // A bare `<MockDataBadge/>` renders "Demo data for illustration", which is true of the
    // seeded arm and false of the failure arm — the failure arm has no data at all.
    expect(admin).not.toContain('<span className="ml-2"><MockDataBadge /></span>');
    expect(admin).not.toContain('{analytics?.live ? <LiveDataBadge /> : <MockDataBadge />}');
    const named = admin.match(/MockDataBadge integration=/g) ?? [];
    expect(named.length).toBeGreaterThanOrEqual(4);
  });

  it('renders the reason, which was previously on screen nowhere on two of four tabs', () => {
    const reasons = admin.match(/marketplaceUnmeasuredReason\(/g) ?? [];
    expect(reasons.length).toBeGreaterThanOrEqual(6);
  });

  it('imports the predicate rather than copying it', () => {
    // Two copies drift, and the way they drift is that one screen keeps rendering a zero
    // the other has already stopped rendering — visible by clicking between the two.
    expect(admin).toContain("} from './MarketplaceLanding';");
    expect(admin).not.toMatch(/function\s+marketplaceProvenance/);
    expect(admin).not.toMatch(/const\s+SEEDED_MARKETPLACE_SOURCES/);
  });
});

describe('MarketplaceLanding: a row count was standing in for a liveness test', () => {
  it('does not tell a user they have no subscriptions when the query raised', () => {
    // THE DEFECT: `!subscriptions?.subscriptions?.length` was the whole gate, and
    // `get_my_subscriptions`'s failure arm returns `subscriptions=[]` — so a failed
    // DynamoDB query rendered "You don't have any subscriptions yet" plus a Browse Catalog
    // button, a measured claim about the user's own entitlements.
    expect(landing).toContain("if (provenance === 'unmeasured')");
    expect(landing).toContain('Your subscriptions could not be read');
    // Order is the property: the unmeasured arm must return BEFORE the empty-state arm.
    // Both indexes pinned above -1 first — see the identical note in the admin suite; an
    // ordering assertion over `indexOf` passes vacuously when the needle is deleted.
    const unmeasuredAt = landing.indexOf("provenance === 'unmeasured'");
    const emptyAt = landing.indexOf("You don't have any subscriptions yet");
    expect(unmeasuredAt).toBeGreaterThan(-1);
    expect(emptyAt).toBeGreaterThan(-1);
    expect(unmeasuredAt).toBeLessThan(emptyAt);
  });

  it('puts a provenance badge on the subscriptions panel, which had none at all', () => {
    // The only badge in this file was on the catalog counter, so a 30-day DOLLAR figure
    // rendered identically whether it came from DynamoDB or from `_demo_subscriptions()`.
    const subsPanel = landing.slice(landing.indexOf("const provenance = marketplaceProvenance(subscriptions)"));
    expect(subsPanel).toContain("provenance === 'measured' ? (");
    expect(subsPanel).toContain('<MockDataBadge integration=');
    expect(subsPanel).toContain('total_cost_30d');
  });

  it('gates the catalog counter on the predicate, not on the response existing', () => {
    expect(landing).toContain('{mayRenderNumber(catalog) ? catalog.total : NOT_MEASURED} resources available');
    expect(landing).toContain('{!mayRenderNumber(catalog) ? (');
  });

  it('exports the predicates so they can be driven rather than scanned', () => {
    for (const decl of [
      'export function marketplaceProvenance',
      'export function mayRenderNumber',
      'export function marketplaceUnmeasuredReason',
      'export const SEEDED_MARKETPLACE_SOURCES',
      'export const NOT_MEASURED',
    ]) {
      expect(landing).toContain(decl);
    }
  });
});

describe('the comment stripper is doing its job, or every negative above is vacuous', () => {
  it('leaves real code and removes the docblocks that quote the old constructs', () => {
    // Without this, `not.toContain('costData.total_requests')` could pass simply because
    // `codeOnly` returned an empty string, and every negative assertion in this file would
    // be green over a full revert.
    expect(devTools.length).toBeGreaterThan(50_000);
    expect(admin.length).toBeGreaterThan(20_000);
    expect(landing.length).toBeGreaterThan(10_000);
    // AND THE PROOF IS A STRING THAT EXISTS IN EXACTLY ONE OF THE TWO. A good correction
    // quotes what it supersedes, so these two phrases live in the fixes' own docblocks and
    // nowhere in the code. The raw source contains them; the stripped text must not — which
    // is the only thing that makes `not.toContain('check AWS credentials')` above a gate on
    // the rendered string rather than a gate on the comment that explains it.
    const rawDevTools = readFileSync(join(GOVERN, 'DevToolsGovernance.tsx'), 'utf8');
    for (const commentOnly of ['check AWS credentials', 'policyEvaluation.live']) {
      expect(rawDevTools).toContain(commentOnly);
      expect(devTools).not.toContain(commentOnly);
    }
  });
});

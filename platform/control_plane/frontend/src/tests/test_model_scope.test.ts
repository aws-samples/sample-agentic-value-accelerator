/**
 * THE ROWS A FINDING WAS ABOUT MUST TRAVEL TO THE SECTION THAT CAN ACT ON THEM.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT WAS MEASURED, IN THE RUNNING APP, BEFORE ANY OF THIS WAS WRITTEN
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * The overview publishes five findings, each with an act. Driven against the deployed build
 * on 2026-11-05, those five acts had THREE DIFFERENT BEHAVIOURS:
 *
 *     Submit an evaluation                 -> /govern/models/evaluate          no scope
 *     Record approvals                     -> /govern/models/approve           no scope
 *     Plan the retirement                  -> ?model=...   (stays on overview) scope
 *     Promote or stop paying               -> ?stage=score (stays on overview) scope
 *     list the models awaiting a decision  -> ?stage=approve (stays)           scope
 *
 * So "7 in production with no approval -> Record approvals" arrived at a screen listing all
 * 134 models with no indication of which seven, and the operator had to re-derive them. The
 * panel's own ranking preselected one OF the seven, which looks like carried context and is
 * two independent orderings agreeing — the kind of coincidence that reads as a working
 * feature until the orderings diverge.
 *
 * The code already said this should not be so. `in_use_unapproved` publishes `rows: null`
 * with the stated reason that "the models are named by the filtered list the act opens
 * rather than guessed at here". The act opened no filtered list.
 *
 * ── WHY THE SCOPE VOCABULARY IS `AttentionKey` AND NOT A NEW FILTER LANGUAGE ──────────────
 * A sixth navigation mechanism was the thing to avoid. The finding already has a canonical
 * id, the ids are already exhaustive over the published list, and `section` + `scope` is the
 * mechanism that already existed — now carrying what it always should have. The accounting
 * test below asserts the vocabulary cannot drift from `ATTENTION_ORDER`.
 *
 * ── THE ARM THAT MATTERS, and why the fixtures are built the way they are ─────────────────
 * Four of the five predicates test a TRI-STATE field (`in_use`, `approved`). When the
 * underlying read fails, every row's value is null, a plain filter matches nothing, and the
 * section would render an empty list under a banner naming a count of seven. "No models
 * match" and "we cannot tell which models match" have IDENTICAL row counts and opposite
 * meanings.
 *
 * So `resolveScope` checks the measured flags BEFORE it filters, every consumer branches on
 * `kind` and never on `rows.length`, and the two fixtures below differ ONLY in a measured
 * flag — same rows, same predicate — so a mutation that drops the flag check cannot pass by
 * construction. That is the boundary this module's gates keep failing to cross.
 *
 * ── A URL MAY PRESELECT, A URL MAY NEVER ACT ─────────────────────────────────────────────
 * `scope` selects rows for a READ, exactly as `?model=` and `?stage=` already do. The last
 * describe block asserts the panel acquired no write path along with the filter.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
  AwsOnboardingFunnel,
} from '../api/client';
import {
  ATTENTION_ORDER,
  SCOPE_LABEL,
  attentionItems,
  failingInProduction,
  isScopeKey,
  resolveScope,
  scopeRows,
  ungovernedInProduction,
} from '../components/govern/onboarding/modelOnboardingDerive';
import { codeOnly } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

/** The module shell, at file scope: four describes read it. */
const CODE = read('ModelManagement.tsx');

function row(over: Partial<AwsModelOnboardingRow> = {}): AwsModelOnboardingRow {
  return {
    model_id: 'vendor.model-v1:0', display_name: 'model', provider: 'Vendor',
    in_catalog: true, profile_only: false, evaluated_but_delisted: false,
    lifecycle: 'ACTIVE', eol_date: null,
    evaluated: true, eval_job_count: 1, best_job_name: 'job',
    quality_mean: 0.99, safety_mean: 0.0, records_scored: 596, metric_set_size: 12,
    scale_exceeds_unit: false,
    gate_verdict: 'pass', gate_reasons: [],
    approved: false, approval_source: 'approval-store',
    in_use: false, invocations: 0,
    stage: 'gated', blocking_reason: null,
    ...over,
  };
}

function funnel(over: Partial<AwsOnboardingFunnel> = {}): AwsOnboardingFunnel {
  return {
    total: 134, by_stage: { candidate: 106, evaluated: 2, gated: 17, approved: 0, in_use: 9 },
    gate_pass: 20, gate_fail: 2, gate_undecidable: 0, not_evaluated: 112,
    in_use_unevaluated: 6, in_use_failing: 0, in_use_unapproved: 7, evaluated_unused: 19,
    ...over,
  };
}

function response(over: Partial<AwsModelOnboardingResponse> = {}): AwsModelOnboardingResponse {
  return {
    rows: [], funnel: funnel(), thresholds: null,
    catalog_measured: true, evals_measured: true,
    invocations_measured: true, approvals_measured: true,
    invocations_truncated: false, invocation_window_hours: 720,
    invocation_source: 'cloudwatch-logs-insights:/aws/bedrock/model-invocations',
    live: true, source: 'bedrock-catalog + bedrock-eval-s3', note: null,
    ...over,
  };
}

const UNAPPROVED_IN_USE = row({
  model_id: 'a.in-use-unapproved', in_use: true, approved: false, invocations: 1352,
});
const APPROVED_IN_USE = row({
  model_id: 'b.in-use-approved', in_use: true, approved: true, invocations: 900,
});
/** `approved: null` — the store did not answer FOR THIS ROW. Not the same as unapproved. */
const APPROVAL_UNKNOWN = row({
  model_id: 'c.in-use-approval-unknown', in_use: true, approved: null, invocations: 50,
});

const THREE_ROWS = [UNAPPROVED_IN_USE, APPROVED_IN_USE, APPROVAL_UNKNOWN];

describe('resolveScope — the five arms', () => {
  const measured = response({ rows: THREE_ROWS });

  it('no scope asked for leaves the section unscoped, and still publishes the denominator', () => {
    const v = resolveScope(null, measured);
    expect(v.kind).toBe('none');
    expect(v.headline).toBeNull();
    expect(v.key).toBeNull();
    expect(v.total).toBe(3);
  });

  it('an empty string is NO scope, not an unrecognised one', () => {
    expect(resolveScope('', measured).kind).toBe('none');
    expect(resolveScope(undefined, measured).kind).toBe('none');
  });

  it('a recognised scope selects its rows, names the finding, and keeps the FULL denominator', () => {
    const v = resolveScope('in_use_unapproved', measured);
    expect(v.kind).toBe('applied');
    expect(v.key).toBe('in_use_unapproved');
    expect(v.rows.map((r) => r.model_id)).toEqual(['a.in-use-unapproved']);
    expect(v.headline).toBe('1 of 3 models — in production with no approval on record');
    // The denominator is the whole list. "1 of 1" would make the filter invisible.
    expect(v.total).toBe(3);
  });

  it('`approved === null` is NOT unapproved — the tri-state rule, over truthiness', () => {
    const v = resolveScope('in_use_unapproved', measured);
    // `!r.approved` would select `c` too, and the reader would be asked to decide about a
    // model that may already carry an approval.
    expect(v.rows.map((r) => r.model_id)).not.toContain('c.in-use-approval-unknown');
    expect(v.rows).toHaveLength(1);
  });

  it('THE ARM THAT MATTERS: an unanswered read is `unmeasured`, never an empty match', () => {
    // SAME ROWS, SAME PREDICATE as the `applied` case above. Only the measured flag differs,
    // so a mutation that drops the flag check changes a VALUE here and cannot pass.
    const blind = response({ rows: THREE_ROWS, approvals_measured: false });
    const v = resolveScope('in_use_unapproved', blind);
    expect(v.kind).toBe('unmeasured');
    expect(v.rows).toEqual([]);
    expect(v.headline).toContain('the approval read did not answer');
    expect(v.headline).toContain('not an empty result');
    // The two readings it must never collapse into.
    expect(v.kind).not.toBe('matched_none');
    expect(v.kind).not.toBe('applied');
  });

  it('names EVERY read the predicate needed, not just the first missing one', () => {
    const blind = response({
      rows: [UNAPPROVED_IN_USE], approvals_measured: false, invocations_measured: false,
    });
    const v = resolveScope('in_use_unapproved', blind);
    expect(v.headline).toContain('the invocation read');
    expect(v.headline).toContain('the approval read');
  });

  it('a MEASURED all-clear is distinguishable from a blind one, at the same row count', () => {
    const clean = response({ rows: [APPROVED_IN_USE] });
    const cleanView = resolveScope('in_use_unapproved', clean);
    expect(cleanView.kind).toBe('matched_none');
    expect(cleanView.rows).toEqual([]);
    expect(cleanView.headline).toContain('measured all-clear');
    expect(cleanView.kind).not.toBe('unmeasured');

    // THE PAIR, stated as an assertion: identical `rows.length`, opposite `kind`. This is
    // why every consumer must branch on `kind` — and why a gate that checked only the row
    // count would pass over the collapse.
    const blindView = resolveScope(
      'in_use_unapproved',
      response({ rows: [APPROVED_IN_USE], approvals_measured: false }),
    );
    expect(blindView.rows.length).toBe(cleanView.rows.length);
    expect(blindView.kind).not.toBe(cleanView.kind);
  });

  it('a null response is `unmeasured`, not an empty catalog', () => {
    const v = resolveScope('in_use_unapproved', null);
    expect(v.kind).toBe('unmeasured');
    expect(v.headline).toContain('did not answer');
    expect(v.total).toBe(0);
  });

  it('an unrecognised token says so, names itself, and fails OPEN', () => {
    const v = resolveScope('totally_made_up', measured);
    expect(v.kind).toBe('unrecognised');
    expect(v.key).toBeNull();
    // The token is echoed, so a reader can see what the link asked for.
    expect(v.headline).toContain('totally_made_up');
    expect(v.headline).toContain('not a finding this module publishes');
    // Fails open: the consumer falls back to the full list, because a reader who cannot
    // select a model cannot act at all.
    expect(v.rows).toEqual([]);
    expect(v.total).toBe(3);
  });
});

describe('the scope vocabulary cannot drift from the findings', () => {
  it('every finding has a label, a predicate and a recognised key', () => {
    // The accounting identity. A finding added to `ATTENTION_ORDER` without a label would
    // render a blank banner; without a predicate it would hit the switch's `never` arm.
    const rows = THREE_ROWS;
    for (const key of ATTENTION_ORDER) {
      expect(SCOPE_LABEL[key], key).toBeTruthy();
      expect(isScopeKey(key), key).toBe(true);
      expect(() => scopeRows(key, rows), key).not.toThrow();
    }
    expect(Object.keys(SCOPE_LABEL).sort()).toEqual([...ATTENTION_ORDER].sort());
  });

  it('isScopeKey rejects anything that is not a published finding', () => {
    expect(isScopeKey('in_use_unapproved')).toBe(true);
    expect(isScopeKey('not_a_key')).toBe(false);
    expect(isScopeKey(null)).toBe(false);
    expect(isScopeKey(undefined)).toBe(false);
    expect(isScopeKey('')).toBe(false);
  });

  it('no two findings share a label, or the banner cannot say which one filtered', () => {
    const labels = Object.values(SCOPE_LABEL);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('scopeRows routes through the predicate that already owns each finding', () => {
  it('reuses `ungovernedInProduction` and `failingInProduction` verbatim', () => {
    // ONE implementation per finding, so the overview row and the scoped section cannot
    // disagree about what "in production without an evaluation" means.
    const rows = [
      row({ model_id: 'x', in_use: true, gate_verdict: 'not_evaluated' }),
      row({ model_id: 'y', in_use: true, gate_verdict: 'pass' }),
      row({ model_id: 'z', in_use: true, gate_verdict: 'fail' }),
    ];
    expect(scopeRows('in_use_unevaluated', rows)).toEqual(ungovernedInProduction(rows));
    expect(scopeRows('in_use_failing', rows)).toEqual(failingInProduction(rows));
    // Non-vacuity: those two predicates select DIFFERENT rows, so the equality above is a
    // real agreement rather than two empty lists matching.
    expect(scopeRows('in_use_unevaluated', rows).map((r) => r.model_id)).toEqual(['x']);
    expect(scopeRows('in_use_failing', rows).map((r) => r.model_id)).toEqual(['z']);
  });

  it('legacy_in_use keys on a non-ACTIVE lifecycle and a null one is UNKNOWN', () => {
    const rows = [
      row({ model_id: 'legacy', in_use: true, lifecycle: 'LEGACY' }),
      row({ model_id: 'active', in_use: true, lifecycle: 'ACTIVE' }),
      // AWS published no lifecycle. Unknown is not deprecated.
      row({ model_id: 'unknown', in_use: true, lifecycle: null }),
      // Deprecated but NOT in use - context, not exposure.
      row({ model_id: 'legacy-idle', in_use: false, lifecycle: 'LEGACY' }),
    ];
    expect(scopeRows('legacy_in_use', rows).map((r) => r.model_id)).toEqual(['legacy']);
  });

  it('evaluated_unused excludes a row whose usage is UNKNOWN', () => {
    const rows = [
      row({ model_id: 'unused', evaluated: true, in_use: false }),
      row({ model_id: 'used', evaluated: true, in_use: true }),
      // A model whose usage read did not come back is not KNOWN to be unused, and a
      // "stop paying for this" act must not be offered against it.
      row({ model_id: 'usage-unknown', evaluated: true, in_use: null }),
      row({ model_id: 'never-evaluated', evaluated: false, in_use: false }),
    ];
    const ids = scopeRows('evaluated_unused', rows).map((r) => r.model_id);
    expect(ids).toContain('unused');
    expect(ids).not.toContain('used');
    expect(ids).not.toContain('never-evaluated');
    // THE ASSERTION THAT WAS MISSING, and its absence hid a real bug. The predicate was
    // `in_use !== true`, which INCLUDES null, under a comment claiming it excluded it.
    // Tightening the code to `=== false` left this test green — the tell that the boundary
    // was never crossed. This scope backs "Promote or stop paying", so a model whose usage
    // read did not answer must never appear in a list offered as "nothing uses these".
    expect(ids).not.toContain('usage-unknown');
    expect(ids).toEqual(['unused']);
  });

  it('a scoped list is ordered by the thing that makes a row urgent', () => {
    const rows = [
      row({ model_id: 'quiet', in_use: true, approved: false, invocations: 10 }),
      row({ model_id: 'loud', in_use: true, approved: false, invocations: 5000 }),
    ];
    // Traffic first: the model being called most is the one whose missing approval costs
    // most. An unmeasured count sorts last rather than being published as 0.
    expect(scopeRows('in_use_unapproved', rows).map((r) => r.model_id)).toEqual(['loud', 'quiet']);
  });
});

describe('the overview carries the finding, and the section reads it', () => {
  const PANEL = read('approvals', 'ModelApprovalPanel.tsx');

  it('both section acts name the finding they came from', () => {
    const data = response({
      rows: [
        row({ model_id: 'u', in_use: true, gate_verdict: 'not_evaluated' }),
        UNAPPROVED_IN_USE,
      ],
      funnel: funnel({ in_use_unevaluated: 1, in_use_unapproved: 1 }),
    });
    // A fixed clock: `attentionItems` uses it for the sunset countdowns, and a test that
    // passed `Date.now()` would change its own inputs between runs.
    const items = attentionItems(data, Date.UTC(2026, 10, 5));
    const sectionActs = items
      .map((i) => i.act)
      .filter((a): a is NonNullable<typeof a> => a !== null)
      .filter((a) => a.target.to === 'section');
    // Both of them, and neither with a null scope: a section act that dropped its finding
    // is the defect this whole file exists for.
    expect(sectionActs.length).toBeGreaterThanOrEqual(2);
    for (const act of sectionActs) {
      if (act.target.to !== 'section') continue;
      expect(act.target.scope, act.label).not.toBeNull();
      expect(isScopeKey(act.target.scope), act.label).toBe(true);
    }
  });

  it('the shell writes the scope on a hop and CLEARS it otherwise', () => {
    // Set-or-clear, never merely preserved: a scope names rows of ONE finding, so carrying
    // it from Approve onto Operate would hand that section a filter for a question it is
    // not answering and the reader would see a short list with no reason given.
    //
    // THE EXACT EXPRESSION, not the fragment. A `toContain("next.delete('scope')")` was
    // SATISFIED BY `clearScope`'s own identical line, so a mutation that dropped the clear
    // from the hop stayed green — the "count the matches" trap, which I had written into
    // CLAUDE.md the same day and then walked into. Both occurrences are required and
    // counted, and the ternary is asserted whole.
    expect(CODE).toContain(
      "if (scope === null || scope === undefined || scope === '') next.delete('scope');",
    );
    expect(CODE).toContain("else next.set('scope', scope);");
    expect(CODE.match(/next\.delete\('scope'\)/g) ?? []).toHaveLength(2);
    expect(CODE).toContain('onSeeSection(target.section, target.sub, target.scope)');
  });

  it('the shell passes the token UNPARSED, so an unknown one can be reported', () => {
    expect(CODE).toContain("const scopeFromUrl = searchParams.get('scope')");
    expect(CODE).toContain('scope={scopeFromUrl}');
    // Parsing in the shell would need a second copy of the model list, or a second request.
    expect(CODE).not.toContain('resolveScope(scopeFromUrl');
  });

  it('the panel resolves the scope against rows it ALREADY read — no second request', () => {
    expect(PANEL).toContain('resolveScope(scope ?? null, spine)');
    // The chooser is scoped only on the `applied` arm; every other arm shows everything.
    expect(PANEL).toContain("scopeView.kind === 'applied' ? scopeView.rows : (spine?.rows ?? null)");
    // Branch on `kind`, never on the row count.
    expect(PANEL).not.toMatch(/scopeView\.rows\.length\s*(?:>|===|!==)/);
    // And no extra fetch was added for it.
    expect(PANEL.match(/governModelOnboardingApi\.get\(/g) ?? []).toHaveLength(1);
  });

  it('the published count stays the denominator for the agreement check', () => {
    // Swapping `funnel.in_use_unapproved` for the filtered length would make the picker's
    // own "agrees with the backend" check compare a number against itself.
    expect(PANEL).toContain('publishedUnapproved: spine?.funnel?.in_use_unapproved ?? null');
  });

  it('a filter did not become a write path', () => {
    // A URL MAY PRESELECT, A URL MAY NEVER ACT. `scope` selects rows for a read; it must
    // not appear anywhere near an apply.
    expect(PANEL).not.toMatch(/scope[^\n]*apply/i);
    expect(PANEL).not.toMatch(/apply[^\n]*scope/i);
    // Clearing the scope is its own callback, so widening the list cannot also move the
    // selection out from under the act the reader came to perform.
    //
    // THE DECLARATION, not the identifier. `toContain('onClearScope')` was satisfied by the
    // destructuring and the JSX usage, so deleting the prop from `Props` left it green —
    // the same substring trap as the hop assertion above.
    expect(PANEL).toContain('onClearScope?: () => void;');
    expect(PANEL).toContain('onClick={() => onClearScope?.()}');
  });
});


// ════════════════════════════════════════════════════════════════════════════════
// THE EVALUATE SECTION — the other half of the act model, which was half-wired
// ════════════════════════════════════════════════════════════════════════════════
//
// The overview's "2 in production with NO evaluation -> Submit an evaluation" act has
// carried `in_use_unevaluated` since the scope model landed, and the Evaluate section was
// DROPPING IT: `<RunProbeAction />` took no props at all. The URL claimed a filter the
// screen did not apply, which is worse than no filter — a reader who trusts the address bar
// is told these are the two models and shown all 134.
//
// AND IT HELD A THIRD COPY OF THE PREDICATE. The preselect read
// `row.in_use === true && !row.evaluated`, while the derive that owns this finding uses
// `in_use === true && gate_verdict === 'not_evaluated'`. `evaluated` and `gate_verdict` are
// INDEPENDENT fields, so a model the leaderboard scored but whose verdict has not been read
// back carries `evaluated: true` with `gate_verdict: 'not_evaluated'` — counted by the
// overview row and missed by this control. The overview could say "2 need evaluating" while
// the control preselected a different two. One predicate now, in the derive.

describe('the Evaluate section consumes the scope it is handed', () => {
  const PROBE = read('evals', 'RunProbeAction.tsx');

  it('the section passes the scope down, rather than dropping it', () => {
    expect(CODE).toContain('<RunProbeAction scope={scope} onClearScope={onClearScope} />');
  });

  it('resolves it against the rows it already read — no second request', () => {
    expect(PROBE).toContain('resolveScope(scope ?? null, spine)');
    // ONE onboarding read in the file. A scope must not cost a second.
    expect((PROBE.match(/governModelOnboardingApi\s*\n?\s*\.get\(/g) ?? []).length).toBe(1);
  });

  it('passes the REAL response, not a synthesised one', () => {
    // `resolveScope` needs the measured flags. Building `{ rows }` around them would mean
    // inventing `evals_measured` / `invocations_measured`, and a constant `true` there makes
    // an unmeasured scope resolve as `matched_none` — the collapse the resolver exists to
    // prevent. So the whole response is stored beside the rows.
    expect(PROBE).toContain('useState<AwsModelOnboardingResponse | null>(null)');
    expect(PROBE).toContain('setSpine(r);');
    expect(PROBE).not.toMatch(/resolveScope\([^)]*\{\s*rows\s*\}/);
  });

  it('scopes ONLY on the applied arm, and branches on kind not on a row count', () => {
    expect(PROBE).toContain("const base = scopeView.kind === 'applied' ? scopeView.rows : rows;");
    // A row-count branch would make `unmeasured` and `matched_none` behave identically.
    expect(PROBE).not.toMatch(/scopeView\.rows\.length\s*(?:>|===|!==)/);
  });

  it('the preselect routes through the derive, so there is ONE predicate', () => {
    expect(PROBE).toContain("scopeRows('in_use_unevaluated', r.rows ?? [])");
    // The third copy, gone. `!row.evaluated` is NOT `gate_verdict === 'not_evaluated'`.
    expect(PROBE).not.toContain('row.in_use === true && !row.evaluated');
  });

  it('and it offers the same clear affordance the Approve chooser does', () => {
    expect(PROBE).toContain('onClearScope');
    expect(PROBE).toContain('Show all {scopeView.total}');
  });
});

describe('drift is off the Evaluate arrival path', () => {
  it('is NOT rendered unconditionally above the sub-tab strip', () => {
    // 2,617px of a 9,426px section, answering "has this score moved between two runs" —
    // which nobody arriving to SUBMIT an evaluation has asked yet. Same reasoning that put
    // `dependencies` on its own sub-tab under Operate.
    const evaluateCase = (() => {
      const start = CODE.indexOf("case 'evaluate':");
      const next = CODE.indexOf("case 'approve':", start);
      return CODE.slice(start, next === -1 ? start + 4000 : next);
    })();
    expect(evaluateCase.length).toBeGreaterThan(200);
    expect(evaluateCase).toContain('<RunProbeAction');
    // The act stays on the path; the comparison does not.
    expect(evaluateCase).not.toContain('<ModelDriftPanel />');
  });

  it('has its own sub-tab panel, so the strip entry is not dead', () => {
    expect(CODE).toContain("{subTab === 'drift' && <div id=\"panel-drift\" role=\"tabpanel\"><ModelDriftPanel /></div>}");
    expect(CODE).toContain("onClick={() => onSubTabChange('drift')}");
    // Mounted exactly once — two copies would each own the read.
    expect((CODE.match(/<ModelDriftPanel \/>/g) ?? []).length).toBe(1);
  });
});

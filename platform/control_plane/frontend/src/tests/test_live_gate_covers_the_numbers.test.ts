/**
 * ════════════════════════════════════════════════════════════════════════════════════════
 * A BADGE GATES PROVENANCE. IT DOES NOT GATE A NUMBER.
 * ════════════════════════════════════════════════════════════════════════════════════════
 *
 * Added 2026-11-20 with the fixes it defends. Seven surfaces rendered a figure out of
 * `payload.someNumber` while gating only the BADGE on `payload.live`:
 *
 *   LivePromptTelemetry.tsx        the guardrail strip's five tiles opened on `data ?`
 *   PromptAnalytics.tsx            `intervention_rate_pct` labelled "Block Rate"
 *   HallucinationDetection.tsx     five figures rendered TWICE under two different rules
 *   enforce/modelDenyPlanDerive.ts two array-length facts with `tone: 'ok'` → EMERALD
 *   enforce/ModelDenyPlanPanel.tsx the panel that renders those facts
 *   enforce/ModelDenyApplyArm.tsx  two phantom floor flags + an unprovenanced write result
 *   ModelMonitoring.tsx            three runtime tiles and the drift violations count
 *
 * ── WHY THE BADGE IS NOT ENOUGH, which is the property every test here defends ──────────
 * `live` is a statement about the READ, never about the row count. A measured zero is
 * `live: true, total: 0` and must still render as 0. On a FAILED read the response still
 * carries well-typed ZEROS, because every one of these services constructs its degrade arm
 * with the count fields left at their Pydantic defaults — verified by reading them:
 *
 *   govern_guardrails_service.py:178   live=False source="no-guardrails"
 *   govern_guardrails_service.py:231   live=False source="unavailable-fallback"
 *   govern_invocation_safety_service.py:166 live=False source="logging-disabled"
 *   govern_invocation_safety_service.py:369 live=False source="unavailable-fallback"
 *   govern_models_service.py:439       live=False source="no-data"
 *   govern_models_service.py:663       live=False source="unavailable-fallback"
 *   govern_sagemaker_service.py:915/928/941 live=False, violations_count=0 on all three
 *   govern_model_enforcement_service.py:506/909 models_measured gates `live`
 *
 * So `0.0%` reads as "nothing was blocked", `0 failed` as "every containment worked", and
 * an emerald `0` as an all-clear. `test_no_fabricated_guardrail_validation.test.ts` deleted
 * a fabricated `passRate24h: 97.7` because 0 reads as total control failure and 100 as
 * flawless; several figures here are that same number in the opposite direction.
 *
 * ── AND A ROW COUNT IS NOT A LIVENESS PROXY ────────────────────────────────────────────
 * `total > 0` says nothing about whether the read happened. It masked the Hallucination
 * intervention rate only because the degrade's total happened to be 0 as well.
 *
 * ── HOW THESE TESTS ARE BUILT, and why not as a source scan ────────────────────────────
 * Every rule that CAN be a function IS one, and the test drives it over real response
 * shapes — `telemetryGate`, `guardrailTelemetryArm`, `modelFacts`, `applyOutcomeCensus`.
 * This repo's record is that a `toContain` over raw source is satisfied by the comment
 * describing the line, and that one such gate passed with the call it guarded mutated to
 * the opposite value. Source assertions appear only where the rule lives in JSX, and those
 * run over `codeOnly(...)` with the match COUNT pinned, because a single `toContain` is
 * satisfied by either of two copies.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { codeOnly } from './sourceText';
import { telemetryGate } from '../components/govern/LivePromptTelemetry';
import { guardrailTelemetryArm } from '../components/govern/HallucinationDetection';
import { modelFacts } from '../components/govern/enforce/modelDenyPlanDerive';
import { applyOutcomeCensus } from '../components/govern/enforce/ModelDenyApplyArm';
import type { AwsModelDenyPlanResponse, AwsApplyResponse } from '../api/client';

const GOVERN = join(process.cwd(), 'src', 'components', 'govern');
const read = (p: string) => readFileSync(p, 'utf8');

const TELEMETRY = read(join(GOVERN, 'LivePromptTelemetry.tsx'));
const ANALYTICS = read(join(GOVERN, 'PromptAnalytics.tsx'));
const HALLUCINATION = read(join(GOVERN, 'HallucinationDetection.tsx'));
const MONITORING = read(join(GOVERN, 'ModelMonitoring.tsx'));
const APPLY_ARM = read(join(GOVERN, 'enforce', 'ModelDenyApplyArm.tsx'));
const PLAN_PANEL = read(join(GOVERN, 'enforce', 'ModelDenyPlanPanel.tsx'));
const CLIENT = read(join(process.cwd(), 'src', 'api', 'client.ts'));

/**
 * Comment-stripped source for each file.
 *
 * NOT OPTIONAL HERE: every file below documents the defect it fixed, which means quoting
 * the broken expression verbatim. A negative assertion over raw source would be RED for
 * documenting its own fix, and a positive one would be GREEN over a comment.
 */
const code = {
  telemetry: codeOnly(TELEMETRY),
  analytics: codeOnly(ANALYTICS),
  hallucination: codeOnly(HALLUCINATION),
  monitoring: codeOnly(MONITORING),
  applyArm: codeOnly(APPLY_ARM),
  planPanel: codeOnly(PLAN_PANEL),
  client: codeOnly(CLIENT),
};

/** Occurrences of `needle`, so a rule needed in two places cannot be met by one copy. */
const count = (src: string, needle: string) => src.split(needle).length - 1;

describe('the stripper leaves real code, so nothing below is vacuous', () => {
  /**
   * THE GUARD ON THE GUARD. If `codeOnly` ever returned '' every negative assertion in
   * this file would pass over a fully reintroduced defect, and the report would look
   * perfect. Each floor is well under the file's real size and well over zero.
   */
  it('each file still has substantial code after comment stripping', () => {
    expect(code.telemetry.length).toBeGreaterThan(8000);
    expect(code.analytics.length).toBeGreaterThan(20000);
    expect(code.hallucination.length).toBeGreaterThan(20000);
    expect(code.monitoring.length).toBeGreaterThan(30000);
    expect(code.applyArm.length).toBeGreaterThan(6000);
    expect(code.planPanel.length).toBeGreaterThan(8000);
    expect(code.client.length).toBeGreaterThan(50000);
  });

  it('and the stripper really does remove comments', () => {
    // A string this file's docblock contains and no file's code does.
    expect(codeOnly('/* live={false} */ const a = 1;')).not.toContain('live={false}');
    expect(codeOnly('/* x */ const a = 1;')).toContain('const a = 1;');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 1. THE TELEMETRY PREDICATE — driven, not scanned
// ════════════════════════════════════════════════════════════════════════════════════════

describe('telemetryGate: live is about the READ, and the REASON is the server\'s', () => {
  it('a measured zero is publishable — the whole point of the rule', () => {
    // THE DIRECTION EVERY OVER-EAGER FIX GETS WRONG. If this ever fails, someone has
    // started hiding real zeros, which destroys a measurement rather than protecting one.
    expect(telemetryGate({ live: true, note: null }, false, 'x')).toEqual({ kind: 'measured' });
  });

  it('an in-flight read is not a failed one', () => {
    expect(telemetryGate(null, true, 'x').kind).toBe('pending');
    // Loading WINS over a stale payload: both `.catch()` handlers in the component set the
    // state back to null, so `data === null` alone cannot tell the two apart.
    expect(telemetryGate({ live: true }, true, 'x').kind).toBe('pending');
  });

  it('a client-side failure carries NO provenance claim at all', () => {
    const g = telemetryGate(null, false, 'guardrail telemetry');
    expect(g.kind).toBe('client_failed');
    // The headline names what failed rather than asserting a server statement.
    expect(g.kind === 'client_failed' && g.headline).toContain('guardrail telemetry');
    expect(g.kind === 'client_failed' && g.reason).toContain('unknown rather than zero');
  });

  it('the degrade QUOTES the server note — the real wire sentence, verbatim', () => {
    // The real merged shape: `combine_notes` (core/multiregion.py:125) prefixes each
    // region's own service note with the region name, which is the ONLY place the cause
    // survives the region merge.
    const g = telemetryGate(
      { live: false, note: 'us-east-1: No Bedrock guardrails configured in this account/region.' },
      false,
      'guardrail metrics',
    );
    expect(g.kind).toBe('not_measured');
    expect(g.kind === 'not_measured' && g.reason)
      .toBe('us-east-1: No Bedrock guardrails configured in this account/region.');
    // The other cause, carried the same way — the surface does not need to tell them
    // apart because the server already did.
    const failed = telemetryGate(
      { live: false, note: 'us-east-1: Bedrock/CloudWatch unreachable or bedrock:ListGuardrails not granted.' },
      false,
      'guardrail metrics',
    );
    expect(failed.kind === 'not_measured' && failed.reason).toContain('not granted');
  });

  /**
   * THE PHANTOM-BRANCH GATE. The first version of this fix split the degrade on
   * `source: 'no-guardrails'` vs `'unavailable-fallback'`. Those are SERVICE-internal
   * tokens: `api/routes/govern_guardrails.py:154` rewrites `source` to
   * `bedrock-guardrails+cloudwatch (N region(s))` on every arm before returning at `:165`,
   * and `govern_invocation_safety.py:174`/`:230` do the same. So the branch was dead code
   * that read as a feature — the same class as the two phantom floor flags in
   * `ModelDenyApplyArm`.
   *
   * This pins the predicate's SHAPE, not just its output: the function must not take
   * `source` into account at all, so re-adding a source-keyed branch fails here.
   */
  it('the predicate does NOT branch on `source`, which the route overwrites', () => {
    const base = { live: false, note: 'reason' };
    const sources = ['no-guardrails', 'logging-disabled', 'unavailable-fallback',
      'bedrock-guardrails+cloudwatch (2 region(s))', 'bedrock-invocation-logs (2 region(s))',
      'something-new-in-2027', undefined];
    const verdicts = new Set(
      sources.map(s => JSON.stringify(telemetryGate({ ...base, source: s } as never, false, 'x'))),
    );
    // ONE verdict across every source, including the two real merged ones.
    expect(verdicts.size).toBe(1);
    expect([...verdicts][0]).toContain('not_measured');
  });

  it('a missing note does not produce an empty reason, and claims nothing it cannot', () => {
    const g = telemetryGate({ live: false }, false, 'x');
    expect(g.kind).toBe('not_measured');
    const reason = g.kind === 'not_measured' ? g.reason : '';
    expect(reason.length).toBeGreaterThan(40);
    // It must NOT assert the read failed: the invocation-safety response sets
    // `live = total_calls > 0` (service:363, route:173), so a SUCCESSFUL query that found
    // zero calls also lands here. Saying "the read did not answer" would be false there.
    expect(reason).not.toContain('did not answer, so these figures');
    expect(reason).toContain('whether the read failed or answered with nothing');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 2. THE DELIBERATE DUPLICATE, AND THE GATE THAT STOPS IT DRIFTING
// ════════════════════════════════════════════════════════════════════════════════════════

describe('guardrailTelemetryArm agrees with telemetryGate, case for case', () => {
  /**
   * `HallucinationDetection` carries its own copy of this rule on purpose: importing
   * `telemetryGate` would add `LivePromptTelemetry.tsx` and its transitive deps to the
   * import closure of `ModelManagement.tsx`, which is the POPULATION of
   * `test_model_prose_density.test.ts`. A honesty fix must not silently re-scope another
   * gate.
   *
   * The cost of a duplicate is drift, and this is the only way to close it: ONE table,
   * BOTH functions, asserted equal. Changing either file's rule without the other goes red.
   */
  const CASES: { data: { live?: boolean | null; note?: string | null } | null; expect: string | null }[] = [
    { data: { live: true, note: null }, expect: 'measured' },
    { data: { live: false, note: 'us-east-1: No Bedrock guardrails configured in this account/region.' }, expect: 'not_measured' },
    { data: { live: false, note: 'us-east-1: Bedrock/CloudWatch unreachable or bedrock:ListGuardrails not granted.' }, expect: 'not_measured' },
    { data: { live: false, note: null }, expect: 'not_measured' },
    // `live` absent entirely — a payload shape neither function may read as measured.
    { data: {}, expect: 'not_measured' },
    { data: null, expect: null },
  ];

  it('both functions classify every case identically', () => {
    for (const c of CASES) {
      const arm = guardrailTelemetryArm(c.data);
      expect(arm).toBe(c.expect);
      // `telemetryGate` distinguishes `pending` from `client_failed` where the other
      // returns a single `null`, which is a difference in what each surface KNOWS rather
      // than in the rule. Compare only where both are defined.
      if (c.data !== null) {
        expect(telemetryGate(c.data, false, 'x').kind).toBe(c.expect);
      }
    }
  });

  it('the table actually exercises every arm, so the loop is not vacuous', () => {
    // An accounting identity over the table rather than a trusted length: a case silently
    // deleted would otherwise shrink the sweep and still pass 1/1.
    const arms = new Set(CASES.map(c => c.expect));
    expect(arms).toEqual(new Set(['measured', 'not_measured', null]));
    expect(CASES).toHaveLength(6);
    // Both NOT-measured causes are present as distinct notes, so the equivalence really is
    // exercised over the two facts the server distinguishes and the client does not.
    expect(CASES.filter(c => c.expect === 'not_measured')).toHaveLength(4);
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 3. THE DENY-PLAN FACTS — two array lengths that no null check could catch
// ════════════════════════════════════════════════════════════════════════════════════════

/** A plan payload, defaulted to the DEGRADE shape the service really sends. */
function plan(over: Partial<AwsModelDenyPlanResponse> = {}): AwsModelDenyPlanResponse {
  return {
    models_denied: [],
    models_undecidable: [],
    models_denied_by_rule: null,
    models_denied_retired_in_use: null,
    models_total: null,
    models_measured: false,
    ...over,
  } as unknown as AwsModelDenyPlanResponse;
}

describe('modelFacts withholds the model counts when the spine did not answer', () => {
  it('an unmeasured plan yields FOUR dashes and not one `ok` tone', () => {
    const facts = modelFacts(plan());
    expect(facts).toHaveLength(4);
    // THE CROSSING OF THE BRANCH, asserted on values: the old code returned '0 of not
    // measured' and '0' here, both with tone 'ok', which TONE_CLASS paints emerald.
    for (const f of facts) {
      expect(f.value).toBe('not measured');
      expect(f.tone).toBe('unknown');
      // Positive assertion alongside, because `not.toBe('ok')` PASSES over a deleted field.
      expect(f.tip).toContain('NOT MEASURED');
    }
    expect(facts.map(f => f.tone)).not.toContain('ok');
  });

  it('every label survives the unmeasured arm, so no tile silently disappears', () => {
    // A degrade that dropped a tile would make the row narrower rather than honest, and the
    // panel maps over whatever it gets.
    expect(modelFacts(plan()).map(f => f.label))
      .toEqual(modelFacts(plan({ models_measured: true })).map(f => f.label));
  });

  it('a MEASURED zero still renders as 0 and may be emerald', () => {
    const facts = modelFacts(plan({
      models_measured: true,
      models_total: 134,
      models_denied_by_rule: 0,
      models_denied_retired_in_use: 0,
    }));
    expect(facts[0].value).toBe('0 of 134');
    expect(facts[0].tone).toBe('ok');
    expect(facts[3].value).toBe('0');
    expect(facts[3].tone).toBe('ok');
  });

  it('a measured zero denial count with unjudged models is a FLOOR, not an all-clear', () => {
    // The emerald used to sit beside `undecidableFact`'s own sentence saying this count is
    // a floor — the card contradicted itself.
    const facts = modelFacts(plan({
      models_measured: true,
      models_total: 134,
      models_undecidable: [{ model_id: 'm' }] as never,
    }));
    expect(facts[0].tone).toBe('warn');
    expect(facts[0].tip).toContain('FLOOR');
    expect(facts[3].value).toBe('1');
    expect(facts[3].tone).toBe('warn');
  });

  it('a real denial count is reported with its denominator', () => {
    const facts = modelFacts(plan({
      models_measured: true,
      models_total: 134,
      models_denied: [{ model_id: 'a' }, { model_id: 'b' }] as never,
      models_denied_by_rule: 2,
    }));
    expect(facts[0].value).toBe('2 of 134');
    expect(facts[0].tone).toBe('warn');
    expect(facts[1].value).toBe('2');
  });
});

describe('the panel renders the derive, and says so where it is cut off', () => {
  it('the tiles take their value AND their tone from modelFacts', () => {
    expect(code.planPanel).toContain('{derived.facts.map(f => (');
    expect(code.planPanel).toContain('TONE_CLASS[f.tone]');
    expect(code.planPanel).toContain('{f.value}');
    // No local recomputation beside the derive: a second opinion here is how the tone and
    // the number come to disagree.
    expect(code.planPanel).not.toContain('plan.models_undecidable.length > 0 ?');
  });

  it('the unmeasured arm gets an UNCLAMPED sentence, not only the clamped chip', () => {
    // The chip carrying the same sentence is `line-clamp-1 max-w-xs`, so the words that
    // matter most could be the ones cut. Both ends are asserted: the condition AND the text.
    expect(code.planPanel).toContain("derived.judged.kind === 'nothing_measured'");
    expect(code.planPanel).toContain('dashes rather than zeros');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 4. THE APPLY ARM — the one place a number must NOT be withheld
// ════════════════════════════════════════════════════════════════════════════════════════

function applied(over: Partial<AwsApplyResponse> = {}): AwsApplyResponse {
  return {
    dry_run: false,
    enforced: true,
    rule: 'gate_verdict_fail',
    idempotency_key: 'k',
    outcomes: [],
    refusals: [],
    refusal_detail: [],
    roles_written: 0,
    roles_failed: 0,
    statement: 's',
    live: true,
    source: 'iam:PutRolePolicy',
    // `...over` LAST, and this spread was MISSING in the first version of this file:
    // every override was silently discarded, so five of these tests ran against the empty
    // default and failed loudly. A fixture that does not cross the branch is this repo's
    // commonest unfailable-gate shape — it failed here rather than passing only because
    // the defaults are zeros and the assertions name real numbers.
    ...over,
  } as unknown as AwsApplyResponse;
}

describe('applyOutcomeCensus reconciles the headline against the per-role outcomes', () => {
  it('the real 2026-11-11 shape reconciles: 9 written, 1 skipped, 10 reported', () => {
    // The measured apply: `enforced: true, roles_written: 9, roles_failed: 0` with
    // AmazonBedrockExecutionRoleForAgents_Governance excluded and reported as `skipped`.
    const census = applyOutcomeCensus(applied({
      roles_written: 9,
      roles_failed: 0,
      outcomes: [
        ...Array.from({ length: 9 }, (_, i) => ({ role: `r${i}`, written: true, state: 'written', detail: 'd' })),
        { role: 'excluded', written: false, state: 'skipped', detail: 'self-sealing' },
      ] as never,
    }));
    expect(census.reconciles).toBe(true);
    expect(census.written).toBe(9);
    expect(census.skipped).toBe(1);
    // THE DENOMINATOR THE HEADLINE OMITTED. `9 written · 0 failed` accounts for nine of
    // ten roles, and the tenth is the one a reader most needs to know about.
    expect(census.total).toBe(10);
    expect(census.written + census.failed).not.toBe(census.total);
  });

  it('a divergence between the headline and the outcomes is REPORTED', () => {
    // The identity is real, not tautological: the service increments written/failed inside
    // the PutRolePolicy loop and appends outcomes from three separate places.
    const census = applyOutcomeCensus(applied({
      roles_written: 9,
      roles_failed: 0,
      outcomes: [{ role: 'r0', written: true, state: 'written', detail: 'd' }] as never,
    }));
    expect(census.reconciles).toBe(false);
    expect(census.written).toBe(1);
  });

  it('a mis-stated FAILURE count is caught too, not only a mis-stated write count', () => {
    // Both directions, because only checking `written` would let a lost failure through —
    // and a failed containment means the agent is still running.
    const census = applyOutcomeCensus(applied({
      roles_written: 1,
      roles_failed: 0,
      outcomes: [
        { role: 'a', written: true, state: 'written', detail: 'd' },
        { role: 'b', written: false, state: 'failed', error_code: 'ClientError', detail: 'd' },
      ] as never,
    }));
    expect(census.failed).toBe(1);
    expect(census.reconciles).toBe(false);
  });

  it('a dry run reconciles at zero and counts its would_write rows as untouched', () => {
    const census = applyOutcomeCensus(applied({
      dry_run: true,
      enforced: false,
      roles_written: 0,
      roles_failed: 0,
      outcomes: [
        { role: 'a', written: false, state: 'would_write', detail: 'd' },
        { role: 'b', written: false, state: 'would_write', detail: 'd' },
      ] as never,
    }));
    expect(census.reconciles).toBe(true);
    expect(census.untouched).toBe(2);
    expect(census.written).toBe(0);
  });

  it('every outcome lands in exactly one bucket', () => {
    // An accounting identity, and NOT vacuous here: the fixture carries one row of each of
    // the five states the backend documents, so a bucket that stopped counting shows up.
    const census = applyOutcomeCensus(applied({
      roles_written: 1,
      roles_failed: 1,
      outcomes: [
        { role: 'a', written: true, state: 'written', detail: 'd' },
        { role: 'b', written: false, state: 'failed', detail: 'd' },
        { role: 'c', written: false, state: 'skipped', detail: 'd' },
        { role: 'd', written: false, state: 'would_write', detail: 'd' },
        { role: 'e', written: false, state: 'refused', detail: 'd' },
      ] as never,
    }));
    expect(census.written + census.failed + census.skipped + census.untouched)
      .toBe(census.total);
    expect(census.total).toBe(5);
    expect([census.written, census.failed, census.skipped, census.untouched]).toEqual([1, 1, 1, 2]);
  });
});

describe('the write result keeps its counts and gains its provenance', () => {
  /**
   * THE ONE DOCUMENTED EXCEPTION TO THE WITHHOLD RULE, and it must stay an exception.
   *
   * `ApplyResponse.live` is `estimate.live` at all three construction sites
   * (`govern_model_enforcement_service.py:1464`, `:1480`, `:1550` — the last one being the
   * REAL WRITE arm), so it describes the ESTIMATE'S READS and not the write.
   * `roles_written` / `roles_failed` are counted in the `iam:PutRolePolicy` loop itself.
   *
   * Hiding "9 written" because the estimate degraded would conceal nine real IAM Deny
   * policies now attached to a governed account. Under-reporting a written role is as bad
   * as over-reporting one.
   */
  it('the counts are NOT gated on applied.live — asserted so a later sweep cannot "fix" it', () => {
    const counts = '{applied.roles_written} written · {applied.roles_failed} failed';
    expect(code.applyArm).toContain(counts);
    expect(code.applyArm).not.toContain('appliedMeasured');

    /**
     * ── MUTATION-DRIVEN HARDENING, 2026-11-20. THIS TEST LET ONE THROUGH. ──────────────
     * The forbidden "fix" was a regex:
     *     not.toMatch(/applied\.live\s*(===\s*true\s*)?&&\s*\{?\s*applied\.roles_written/)
     * and `arm-hides-the-write-counts-behind-live` SURVIVED it. The mutant wrapped the
     * counts as
     *     {applied.live === true && <>{applied.roles_written} written · …</>}
     * — a JSX FRAGMENT between the `&&` and the field, which the `\{?\s*` in the pattern
     * cannot span. The positive `toContain` passed too, because the mutation preserved the
     * inner text verbatim and only wrapped it.
     *
     * So a pattern guessing at the shape of a wrapper is the wrong device. The property is
     * POSITIONAL — nothing may condition this render on `applied.live` — and it is now
     * checked positionally: the 300 characters of code preceding the counts must not
     * mention `applied.live` at all. Any wrapper, fragment or not, lands in that window.
     */
    const i = code.applyArm.indexOf(counts);
    expect(i).toBeGreaterThan(0);
    const preceding = code.applyArm.slice(Math.max(0, i - 300), i);
    expect(preceding).not.toContain('applied.live');
    // Paired positive, so the window is not passing because the slice came back empty.
    expect(preceding).toContain('span');
  });

  it('`source` is rendered, and `live` is NOT dressed as a Live badge on the write result', () => {
    expect(code.applyArm).toContain('{applied.source}');
    // A green pill over a write result would read as corroboration of the write.
    expect(code.applyArm).not.toContain('<LiveDataBadge live={applied.live}');
    // And the flag's real scope is stated where a reader meets the counts.
    expect(APPLY_ARM).toContain('inherited from the ESTIMATE');
  });

  it('a degraded estimate is disclosed as a TARGET-SELECTION limit, not as a bad write', () => {
    expect(code.applyArm).toContain('applied.live === false');
    expect(code.applyArm).toContain('target selection was not fully measured');
  });

  it('the census is actually called by the component, not merely exported', () => {
    // A derive nothing renders is a tested function with no user-visible effect, which is
    // this module's recorded "the pure function is covered while the call site is not".
    expect(code.applyArm).toContain('applyOutcomeCensus(applied)');
    expect(code.applyArm).toContain('counts do not reconcile');
  });
});

describe('the two floor flags use the WIRE names, which they never did before', () => {
  /**
   * Both were phantoms. The backend sends `invocations_stopped_is_floor` (target,
   * `govern_model_enforcement.py:1992`) and `invocations_stopped_total_is_floor` (total,
   * `:2046`); the interface declared `invocations_floor` and
   * `invocations_stopped_total_floor`, both OPTIONAL — so `tsc` was silent and
   * `undefined === true` was always false. Neither floor chip could ever render, and the
   * total's tooltip asserted "Every target answered", which is exactly the state in which a
   * target can answer with a floor.
   */
  it('the interface declares the wire names, and declares them REQUIRED', () => {
    expect(code.client).toContain('invocations_stopped_is_floor: boolean;');
    expect(code.client).toContain('invocations_stopped_total_is_floor: boolean;');
    // Required, not optional: a missing flag is a contract break and should not compile.
    expect(code.client).not.toContain('invocations_stopped_is_floor?');
    expect(code.client).not.toContain('invocations_stopped_total_is_floor?');
  });

  it('the phantom names are gone from the interface and the component', () => {
    expect(code.client).not.toContain('invocations_stopped_total_floor');
    expect(code.applyArm).not.toContain('invocations_stopped_total_floor');
    // `invocations_floor` is NOT a substring of `invocations_stopped_is_floor`, so this is
    // a real test of the old name rather than of the new one.
    expect(code.applyArm).not.toContain('invocations_floor');
  });

  it('BOTH chips branch on their own flag — counted, so one copy cannot satisfy both', () => {
    expect(count(code.applyArm, 'target.invocations_stopped_is_floor === true')).toBe(1);
    // Three sites for the total: the tooltip arm, the "at least" prefix and the suffix.
    expect(count(code.applyArm, 'estimate.invocations_stopped_total_is_floor === true')).toBe(3);
  });

  it('the total says "at least" when it is a floor', () => {
    expect(code.applyArm).toContain("'at least '");
    expect(APPLY_ARM).toContain('the real figure is HIGHER than this');
  });
});

// ════════════════════════════════════════════════════════════════════════════════════════
// 5. THE JSX CALL SITES — where the rule cannot be a function
// ════════════════════════════════════════════════════════════════════════════════════════

describe('LivePromptTelemetry: the tiles hang off `measured`, never off arrival', () => {
  it('the guardrail strip opens on the measured payload', () => {
    // The defect was literally `) : data ? (`. Asserting the FIXED condition and the
    // absence of the broken one, over stripped source, because the file quotes the old one.
    expect(code.telemetry).toContain(') : measured ? (');
    expect(code.telemetry).not.toContain(') : data ? (');
  });

  it('no count in either strip reads `data.` directly', () => {
    // The whole-file form of the rule: the state variable is only ever consulted for the
    // gate and the `logging_enabled` banner, never for a figure.
    for (const field of [
      'data.total_guardrails', 'data.total_invocations', 'data.total_interventions',
      'data.intervention_rate_pct', 'data.guardrails_with_metrics', 'data.total_calls',
      'data.input_tokens', 'data.output_tokens', 'data.guardrail_intervened',
    ]) {
      expect(code.telemetry).not.toContain(field);
    }
    // And the measured forms ARE present, so the loop above is not passing by deletion.
    expect(code.telemetry).toContain('measured.total_interventions');
    expect(code.telemetry).toContain('measured.intervention_rate_pct');

    /**
     * ── MUTATION-DRIVEN HARDENING, 2026-11-20. THIS TEST LET ONE THROUGH. ──────────────
     * `telemetry-total-calls-back-to-raw-payload` replaced
     * `formatNumber(measured.total_calls)` with `formatNumber(data!.total_calls)` and
     * SURVIVED, for two independent reasons that each defeat one half of the check above:
     *
     *   1. the forbidden list named `data.total_calls`; the mutant wrote `data!.total_calls`
     *      — a NON-NULL ASSERTION, which is the escape hatch that re-opens this whole
     *      defect and was not in the pattern;
     *   2. `toContain('measured.total_calls')` was satisfied by a SECOND, unmutated
     *      occurrence — the `{measured.total_calls === 0 && (` empty-state check 119 lines
     *      below the tile. One `toContain` is met by either copy.
     *
     * Fixed the way CLAUDE.md prescribes for both: assert the WHOLE construct, PIN THE
     * COUNT, and ban the escape hatch outright (this file carries zero legitimate `data!`
     * now that `measured` does the narrowing, so the ban costs nothing).
     */
    expect(code.telemetry).toContain('formatNumber(measured.total_calls)');
    expect(count(code.telemetry, 'measured.total_calls')).toBe(2);
    expect(code.telemetry).not.toContain('data!');
  });

  it('three sub-components now share ONE gate', () => {
    // Counted: the guardrail strip, the invocation strip and the agent-metrics strip.
    expect(count(code.telemetry, 'telemetryGate(data, loading,')).toBe(3);
  });

  it('the degrade block shows no number and no judging colour', () => {
    expect(code.telemetry).toContain('function TelemetryDegrade(');
    expect(code.telemetry).toContain('a 0 here would read as a measurement nobody took');
    // A client failure gets NO badge: it is not a statement the server made.
    expect(code.telemetry).toContain("gate.kind !== 'client_failed' && (");
  });

  it('the wrong remedy is no longer given to every non-measured arm', () => {
    // "Check AWS credentials and CloudWatch permissions" was the ONLY not-live arm, so an
    // estate with zero guardrails was sent to debug a permission that was fine.
    expect(code.telemetry).not.toContain('Check AWS credentials and CloudWatch permissions');
    expect(code.telemetry).not.toContain('Check AWS credentials and CloudWatch Logs permissions');
  });
});

describe('PromptAnalytics: the Block Rate is the sharpest instance of the defect', () => {
  it('all four guardrail tiles are behind `guardrailMeasured`', () => {
    expect(code.analytics).toContain('{guardrailMeasured ? (');
    for (const field of [
      'guardrailData.total_guardrails', 'guardrailData.total_invocations',
      'guardrailData.total_interventions', 'guardrailData.intervention_rate_pct',
    ]) {
      expect(code.analytics).not.toContain(field);
    }
    expect(code.analytics).toContain('guardrailMeasured.intervention_rate_pct.toFixed(1)');
  });

  it('the degrade arm states the consequence and leaves the CAUSE to the server', () => {
    expect(code.analytics).toContain('Whether anything was blocked is unknown.');
    expect(ANALYTICS).toContain('nothing needed blocking');
    // The panel already renders the server's sentence, so the block must not duplicate it
    // — and must not invent one either. BOTH ends: the note is rendered, and the gate's
    // own reason only appears as a fallback when the response carried no note.
    expect(code.analytics).toContain('{guardrailData.note}');
    expect(code.analytics).toContain('!guardrailData.note && guardrailGate.kind === \'not_measured\'');
    // The phantom branch must not return. `source` is overwritten by the route.
    expect(code.analytics).not.toContain("'no-guardrails'");
    expect(code.analytics).not.toContain('There is nothing to block with');
  });

  it('`total_calls` joins its three null-gated siblings', () => {
    expect(code.analytics).not.toContain('formatNum(invocationData.total_calls)');
    expect(code.analytics).toContain('formatNum(invocationMeasured.total_calls)');
  });

  it('it imports the ONE predicate rather than keeping a local copy', () => {
    expect(code.analytics).toContain("import { telemetryGate } from './LivePromptTelemetry';");
    expect(code.analytics).not.toContain('function telemetryGate');
  });
});

describe('HallucinationDetection: the same five figures, now under ONE rule', () => {
  it('the strip is gated on `guardrailsMeasured`, like the card 140 lines below it', () => {
    for (const field of [
      'guardrailsData.total.toLocaleString', 'guardrailsData.total_interventions.toLocaleString',
      'guardrailsData.grounding_failures.toLocaleString', 'guardrailsData.content_filter.toLocaleString',
      'guardrailsData.pii_filter.toLocaleString',
    ]) {
      expect(code.hallucination).not.toContain(field);
    }
    /**
     * CARDINALITY PINNED, because there are genuinely TWO copies of three of these
     * figures — the Overview strip and the "Guardrail Interventions" card — and a single
     * `toContain` is satisfied by either. The card was always gated correctly; it is
     * re-pointed at the same variable so the two cannot drift into two spellings of one
     * rule, which is how the strip acquired a third. If a copy is added or deleted, this
     * goes red and someone has to decide which it was.
     */
    expect(count(code.hallucination, 'guardrailsMeasured.total.toLocaleString()')).toBe(2);
    expect(count(code.hallucination, 'guardrailsMeasured.total_interventions.toLocaleString()')).toBe(2);
    expect(count(code.hallucination, 'guardrailsMeasured.grounding_failures.toLocaleString()')).toBe(2);
    expect(count(code.hallucination, 'guardrailsMeasured.content_filter.toLocaleString()')).toBe(1);
    expect(count(code.hallucination, 'guardrailsMeasured.pii_filter.toLocaleString()')).toBe(1);
  });

  it('the row-count liveness proxy is gone from the intervention-rate line', () => {
    expect(code.hallucination).not.toContain('{guardrailsData && guardrailsData.total > 0 && (');
    // `total > 0` SURVIVES, as the division guard it always was.
    expect(code.hallucination).toContain('{guardrailsMeasured && guardrailsMeasured.total > 0 && (');
  });

  it('nothing is left gated on the bare payload', () => {
    // Every surviving `guardrailsData` reference must be the gate itself, the note, the
    // loading check or the arm disclosure — never a `.length` or a count.
    expect(code.hallucination).not.toContain('guardrailsData.by_policy.length');
    expect(code.hallucination).not.toContain('guardrailsData.guardrails.length');
    expect(code.hallucination).toContain('guardrailTelemetryArm(guardrailsData)');
  });

  it('the degrade states the consequence, and the colours are withheld with the numbers', () => {
    expect(code.hallucination).toContain("guardrailArm !== 'measured'");
    expect(code.hallucination).toContain('Intervention counts were not measured');
    // The CAUSE is the server's and is already rendered above; the block points at it
    // rather than restating or inventing one.
    expect(code.hallucination).toContain('{guardrailsData.note}');
    expect(code.hallucination).toContain('see the reason above');
    // The phantom arm must not come back — `source` never arrives with that value.
    expect(code.hallucination).not.toContain("'no-guardrails'");
    expect(code.hallucination).not.toContain('nothing to intervene with');
    // An amber or rose em dash still says "this is the bad-news tile and it reads zero".
    expect(code.hallucination).toContain("guardrailsMeasured ? 'text-amber-600' : 'text-slate-300'");
    expect(code.hallucination).toContain("guardrailsMeasured ? 'text-rose-600' : 'text-slate-300'");
  });

  it('a MEASURED estate with no guarded calls gets no rate at all, not 0.0%', () => {
    // A separate defect on the card that was already live-gated: `total > 0 ? rate : '0.0'`
    // with a trailing `%`, so a real zero denominator published "0.0% of guarded calls".
    // 0/0 is not 0%. No liveness gate could have caught this — the read succeeded.
    expect(code.hallucination).toContain('no guarded calls in the window, so there is no rate');

    /**
     * ── MUTATION-DRIVEN HARDENING, 2026-11-20. THIS ASSERTION MATCHED NOTHING. ─────────
     * It was `not.toContain("* 100).toFixed(1) : '0.0'")`, which describes the OLD
     * single-line shape of the expression. The fix split that expression across three
     * lines, so the forbidden string stopped existing in any form — and a pattern that
     * matches nothing is free to delete, which is this repo's own stated rule.
     *
     * `hallucination-zero-denominator-back-to-0.0pct` proved it: restoring the `'0.0%'`
     * fallback left this file GREEN. (It took two goes to even observe — the first run
     * scored the mutation as a no-op because this component is CRLF in the worktree and
     * the anchor used `\n`. The harness called that a SURVIVOR rather than a skip, which
     * is the only reason it was not silently dropped from the sweep.)
     *
     * Checked POSITIONALLY now, which is line-ending agnostic and shape agnostic: the
     * false arm of THAT ternary must be `NOT_MEASURED` and must not be a zero literal.
     */
    // THE TEMPLATE-LITERAL FORM, which is unique to the card's tile. The bare
    // `a / b` substring is NOT: it also appears in the summary line's tone expression
    // 200 lines earlier, and anchoring there made this assertion fail for the wrong
    // reason — a false RED is as much a defect in a gate as a false green.
    const rate = '? `${((guardrailsMeasured.total_interventions';
    expect(count(code.hallucination, rate)).toBe(1);
    const i = code.hallucination.indexOf(rate);
    expect(i).toBeGreaterThan(0);
    const falseArm = code.hallucination.slice(i, i + 180);
    expect(falseArm).toContain('NOT_MEASURED');
    expect(falseArm).not.toContain('0.0');
    // And no zero-percent literal survives anywhere in this component's CODE. The only
    // occurrence in the file is the docblock quoting the defect, which `codeOnly` strips.
    expect(code.hallucination).not.toContain("'0.0");
  });
});

describe('ModelMonitoring: an emerald zero is an all-clear nobody observed', () => {
  it('the drift violations count is gated on `live`, not on arrival', () => {
    // The previous fix tested `data == null`, which the three `live: false` arms walk
    // straight through because they send a fully-formed response with violations_count=0.
    expect(code.monitoring).not.toContain("data == null ? 'text-slate-400'");
    expect(code.monitoring).not.toContain('data.violations_count > 0 ?');
    expect(code.monitoring).toContain("!monitorMeasured ? 'text-slate-400' : monitorMeasured.violations_count > 0 ? 'text-rose-600' : 'text-emerald-600'");
    expect(code.monitoring).toContain('{monitorMeasured ? monitorMeasured.violations_count : NOT_MEASURED}');
    // The narrowing itself, so a later edit cannot go back to a boolean-only gate.
    expect(code.monitoring).toContain('const monitorMeasured = live ? data : null;');
  });

  it('a measured zero is STILL emerald — the rule protects a measurement too', () => {
    // If this inverts, someone has started hiding real zeros on a drift control.
    expect(code.monitoring).toContain("'text-emerald-600'");
    expect(MONITORING).toContain('a measured 0 still renders emerald');
  });

  it('the three runtime tiles follow `metricsLive`, which only the badge used to', () => {
    expect(code.monitoring).not.toContain('{liveMetrics ? liveMetrics.total_invocations.toLocaleString()');
    expect(code.monitoring).not.toContain('{liveMetrics ? liveMetrics.by_model.length');
    expect(code.monitoring).toContain('const runtimeMeasured = metricsLive ? liveMetrics : null;');
    expect(code.monitoring).toContain('{runtimeMeasured ? runtimeMeasured.total_invocations.toLocaleString() : NOT_MEASURED}');
    expect(code.monitoring).toContain('{runtimeMeasured ? runtimeMeasured.by_model.length : NOT_MEASURED}');
    expect(code.monitoring).toContain('{runtimeMeasured ? `${(runtimeMeasured.avg_latency_ms / 1000).toFixed(1)}s` : NOT_MEASURED}');
  });

  it('the runtime strip states its own degrade reason from the server note', () => {
    expect(code.monitoring).toContain('{!metricsLive && (');
    expect(code.monitoring).toContain('liveMetrics?.note');
  });

  it('`baseline_features` is treated DIFFERENTLY, and the difference is the measured one', () => {
    // Two of three not-live arms pass the real count read from constraints.json; only the
    // exception arm hard-codes 0. A positive count can only come from a read, so it shows;
    // a 0 under `live: false` is the value the failure arm fabricates, so it is withheld.
    expect(code.monitoring).toContain('data !== null && data.baseline_features > 0 ? data.baseline_features');
    expect(code.monitoring).toContain('monitorMeasured ? monitorMeasured.baseline_features');
    expect(code.monitoring).toContain('{baselineFeatures === null ? NOT_MEASURED : baselineFeatures}');
    expect(code.monitoring).not.toContain('{data ? data.baseline_features :');
  });

  it('the shared em dash is imported rather than a fourth spelling invented', () => {
    expect(code.monitoring).toContain("import { NOT_MEASURED } from './KpiProvenance';");
  });
});

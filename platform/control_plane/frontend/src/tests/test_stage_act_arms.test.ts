/**
 * THE TWO NEW STAGE ACTS — stage 1 (the schedule) and stage 4 (the gate policy).
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THESE TWO CLOSED
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The user: *"we need all steps fully functional and built out"*. Measured by enumerating
 * `app.routes` on 2026-11-10, five of seven pipeline stages had a write and two had none —
 * and both gaps were in the BACKEND, not just the UI:
 *
 *   stage 1  `/govern/evals/automation` was GET-only, `grep -rln "update_schedule"` over
 *            `src/` returned nothing, and the IAM template granted `scheduler:GetSchedule`
 *            alone. The schedule could be read and never changed.
 *   stage 4  thresholds came from `GOVERN_ONBOARD_*` environment config, so changing the
 *            gate meant a redeploy.
 *
 * ── THE ASYMMETRY THAT MATTERS MOST ───────────────────────────────────────────────────────
 * Enabling the schedule starts a RECURRING BILL; disabling it stops one. Those are not
 * mirror images and the UI must not treat them as such — making both equally hard trains an
 * operator to click through the guard that matters. So the arm step is on the enable
 * direction only, and that is asserted here rather than left to a reviewer to notice.
 *
 * ── AND THE ONE THE GATE POLICY MUST NOT BREAK ────────────────────────────────────────────
 * A threshold change re-judges the estate. The preview therefore publishes FOUR buckets, not
 * two: pass, fail, undecidable and not-evaluated. Two numbers would invite
 * `total - would_pass` to be read as the failures, folding 110 never-evaluated models on
 * this account into a failure bucket the gate refuses to put them in. UNMEASURED IS NOT
 * FAIL is this module's oldest rule, and a threshold change is the easiest place to break
 * it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { codeOnly } from './sourceText';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const read = (...p: string[]) => codeOnly(readFileSync(join(GOVERN, ...p), 'utf8'));

const CADENCE = read('loop', 'CadenceApplyArm.tsx');
const GATE = read('evals', 'GateThresholdArm.tsx');
const CLIENT = codeOnly(readFileSync(join(__dirname, '..', 'api', 'client.ts'), 'utf8'));

describe('stage 1: enabling spends money, disabling stops it', () => {
  it('the ARM STEP is on the enable direction only', () => {
    // THE PROPERTY THIS FILE EXISTS FOR. Both directions behind the same checkbox would
    // make the guard a habit rather than a decision.
    expect(CADENCE).toContain('{enabling && (');
    const iArmGuard = CADENCE.indexOf('{enabling && (');
    const iCheckbox = CADENCE.indexOf('checked={armed}');
    expect(iArmGuard).toBeGreaterThan(0);
    expect(iCheckbox).toBeGreaterThan(iArmGuard);
    // ...and the write guard only demands readiness + arming when enabling.
    expect(CADENCE).toContain(
      "&& (enabling ? plan?.ready_to_confirm === true && armed : true)",
    );
  });

  it('`ready_to_confirm` is read with === true, never truthiness', () => {
    // It arrives over the wire. An absent field must not read as ready.
    expect(CADENCE).toContain('plan?.ready_to_confirm === true');
    expect(CADENCE).not.toMatch(/ready_to_confirm\s*&&/);
  });

  it('a null schedule state offers NEITHER direction', () => {
    // `enabled === null` is a read that did not answer: neither on nor off. Offering a
    // direction would mean acting without knowing what is being changed.
    expect(CADENCE).toContain('const isOn = plan?.enabled === true;');
    expect(CADENCE).toContain('const isOff = plan?.enabled === false;');
    expect(CADENCE).toContain('&& (isOn || isOff)');
    expect(CADENCE).not.toMatch(/plan\?\.enabled\s*\?\?\s*false/);
  });

  it('the state renders in THREE forms, so null is not off', () => {
    expect(CADENCE).toContain('{plan.enabled === null ? (');
    expect(CADENCE).toContain('state not measured');
    expect(CADENCE).toContain('configured, off by design');
  });

  it('the cost is never a partial sum shown as a total, and a BOUND is never shown as one', () => {
    /**
     * ── WIDENED 2026-11-10: THREE STATES, NOT TWO ──────────────────────────────────────
     *
     * This pinned the two-arm ternary `{plan.estimated_cost_usd_per_firing === null ? (`.
     * The surface now has three arms — an ESTIMATE, an upper BOUND, or genuinely unknown —
     * because `us.anthropic.claude-haiku-5-5` has no published rate anywhere to find, so
     * "not estimable" was permanent and this stage of the pipeline was unreachable.
     *
     * The original property is UNCHANGED and still asserted first: an unpriced model never
     * produces a figure in the estimate slot. What is added is the second half of the same
     * rule — a bound must not be rendered AS an estimate, because "at most $5.43" and
     * "$5.43" are different claims and only one of them is true.
     */
    // THE ESTIMATE ARM still only renders when the estimate is non-null.
    expect(CADENCE).toContain('{plan.estimated_cost_usd_per_firing !== null ? (');
    expect(CADENCE).toContain('${plan.estimated_cost_usd_per_firing.toFixed(2)}');
    // THE BOUND ARM is reached only when the estimate is null, and is LABELLED.
    expect(CADENCE).toContain('plan.max_cost_usd_per_firing !== null ? (');
    expect(CADENCE).toMatch(/at most \$\{plan\.max_cost_usd_per_firing\.toFixed\(2\)\}/);
    // THE UNKNOWN ARM survives: no estimate and no bound is still a real state, and it is
    // the one the refusal depends on.
    expect(CADENCE).toContain('not estimable');
    // THE WORD IS IN THE RENDERED TEXT, not only in a tooltip. A bound whose "at most"
    // lives in a `title=` reads as a price to anyone who does not hover.
    expect(CADENCE).toMatch(/>\s*at most \$/);
    expect(CADENCE).toContain('{plan.cost_basis}');
    // Neither field may be coerced. `?? 0` on a bound is as wrong as on an estimate.
    expect(CADENCE).not.toMatch(/estimated_cost_usd_per_firing\s*\?\?\s*0/);
    expect(CADENCE).not.toMatch(/max_cost_usd_per_firing\s*\?\?\s*0/);
  });

  it('`enabled_after` is rendered as a READ-BACK, not as what was asked for', () => {
    // null after a successful write means the verify read failed, which is a different
    // fact from "unchanged". Echoing the request would make the field decorative.
    expect(CADENCE).toContain("applied.enabled_after === null ? 'not re-read'");
  });

  it('no URL can act, and the plan read is the only thing on mount', () => {
    expect(CADENCE).not.toContain('useSearchParams');
    expect(CADENCE).not.toContain('useParams');
    // One effect, and it loads the PLAN - a read. The write is only in a click handler.
    expect((CADENCE.match(/useEffect\(/g) ?? [])).toHaveLength(1);
    expect(CADENCE).toContain('useEffect(() => { void load(); }, [load]);');
    expect((CADENCE.match(/governEvalsApi\.automationApply\(/g) ?? [])).toHaveLength(1);
  });

  it('the client defaults dryRun TRUE for the schedule write', () => {
    expect(CLIENT).toContain('automationApply: async (');
    expect(CLIENT).toMatch(/desiredState: 'ENABLED' \| 'DISABLED',\s*\n\s*reason: string,\s*\n\s*dryRun = true,/);
  });
});

describe('stage 4: a threshold change re-judges the estate', () => {
  it('the preview publishes FOUR buckets, not two', () => {
    // The whole point. Two would invite subtraction and fold never-evaluated models into
    // failures.
    for (const field of [
      'would_pass', 'would_fail', 'would_undecidable', 'would_not_evaluated',
    ]) {
      expect(GATE, field).toContain(`p.${field}`);
    }
  });

  it('each bucket explains itself, and not-evaluated says it is not a failure', () => {
    expect(GATE).toContain('UNMEASURED IS NOT FAIL');
    // The undecidable bucket names the real cause rather than being a mystery state: an
    // off-scale metric set, where a 14-20 score is not a fraction.
    expect(GATE).toMatch(/off-scale metric set/);
  });

  it('a null bucket renders as unmeasured, never as 0', () => {
    // A 0 here would read as "none would fail" from a preview that could not be computed.
    expect(GATE).toContain('{value === null ?');
    expect(GATE).not.toMatch(/would_fail\s*\?\?\s*0/);
    expect(GATE).not.toMatch(/would_pass\s*\|\|\s*0/);
  });

  it('`source` distinguishes a chosen policy from a deployment default', () => {
    expect(GATE).toContain("current.source === 'stored'");
    expect(GATE).toContain('deployment default');
    expect(GATE).toContain('chosen');
  });

  it('the THIRD case is rendered: a policy store that did not answer', () => {
    // `source: "env"` is true there - the resolver did fall back - but it is NOT evidence
    // that no stored policy exists. Two values cannot carry three facts.
    expect(GATE).toContain('current?.source_measured === false');
    expect(GATE).toContain('store not read');
  });

  it('an empty history is distinguished from an unread one', () => {
    expect(GATE).toContain('current?.history_measured === false');
    expect(GATE).toMatch(/an empty list here would not mean there/);
  });

  it('an unchanged proposal cannot be recorded', () => {
    // Recording a no-op would log a decision nobody made, and the server refuses it too.
    expect(GATE).toContain('const unchanged = current !== null');
    expect(GATE).toContain('&& !unchanged && armed');
  });

  it('no URL can act, and the preview is NOT on the arrival path', () => {
    expect(GATE).not.toContain('useSearchParams');
    // One effect, and it reads WITHOUT the preview - the preview costs the whole model
    // population read, so it is fetched from an explicit control.
    expect((GATE.match(/useEffect\(/g) ?? [])).toHaveLength(1);
    expect(GATE).toContain('useEffect(() => { void load(false); }, [load]);');
    expect(GATE).toContain('onClick={() => load(true)}');
    expect((GATE.match(/governModelsApi\.setGateThresholds\(/g) ?? [])).toHaveLength(1);
  });

  it('the client defaults dryRun TRUE for the threshold write', () => {
    expect(CLIENT).toContain('setGateThresholds: async (');
    expect(CLIENT).toMatch(/reason: string,\s*\n\s*dryRun = true,\s*\n\s*\): Promise<AwsGateThresholdsWriteResponse>/);
  });
});

describe('both arms render no paragraph tags and no fabricated numbers', () => {
  it('zero `<p>` tags, per the module prose rule', () => {
    expect(CADENCE).not.toMatch(/<p[ >]/);
    expect(GATE).not.toMatch(/<p[ >]/);
  });

  it('neither arm says `cadence` to a reader', () => {
    /**
     * `cadence` IS ON THE MODULE'S BANNED VOCABULARY LIST, and the jargon gate caught me
     * using it in rendered text — "the cadence is UNKNOWN, not off" and "Enable the
     * cadence". A reader does not know what a cadence is; the AWS console calls it a
     * schedule.
     *
     * Asserted over `codeOnly` so the COMPONENT NAME and the docblocks (which discuss the
     * word deliberately) do not satisfy or fail it. The component is still called
     * `CadenceApplyArm` — a file name is not rendered.
     */
    const rendered = [
      ...(CADENCE.match(/title="([^"]+)"/g) ?? []),
      ...(CADENCE.match(/>\s*([A-Za-z][^<>{}]{8,})\s*</g) ?? []),
      ...(GATE.match(/title="([^"]+)"/g) ?? []),
      ...(GATE.match(/>\s*([A-Za-z][^<>{}]{8,})\s*</g) ?? []),
    ].join(' ');
    expect(rendered.length).toBeGreaterThan(200);
    expect(rendered.toLowerCase()).not.toContain('cadence');
  });

  it('a failed call is distinguished from a verdict, on both arms', () => {
    // A network error means the state is UNKNOWN. Rendering it as "off" or as "the
    // default" would publish a verdict from no evidence.
    expect(CADENCE).toContain('This is a failed call, not a verdict');
    expect(GATE).toContain('This is a failed call');
    expect(GATE).toMatch(/the policy in force is UNKNOWN, not the default/);
  });

  it('both use PendingDataBadge before their first read', () => {
    expect(CADENCE).toContain('<PendingDataBadge api="govern/evals/automation-plan" />');
    expect(GATE).toContain('<PendingDataBadge api="govern/models/gate-thresholds" />');
  });
});

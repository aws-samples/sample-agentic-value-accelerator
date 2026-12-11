/**
 * THE REGISTER'S APPROVAL QUEUE IS LIVE, AND THE FABRICATED CHAIN CANNOT COME BACK.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS DEFENDS, AND WHY IT IS WORTH A FILE
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * `ModelRegistry.tsx` rendered an "Approval Pipeline — Pending Models" panel built from
 * `MODEL_DETAILS[...].approvalChain` in `mockData.ts`: invented multi-step chains with
 * invented approver names, drawn as a populated pipeline.
 *
 * It was not merely seeded, it was seeded IN THE WORST POSSIBLE PLACE. It sat directly below
 * two panels that measure the real thing, and both measure ZERO on this account — verified
 * by driving the API on 2026-11-10, `sagemaker:ListModelPackages` and `ListModelCards` each
 * answering `live: true, total: 0`. A reader saw "0 registered packages" and a busy approval
 * pipeline underneath it, and the only conclusion available to them was the wrong one.
 *
 * The replacement asks the same question of real data: models that cleared the policy gate
 * and carry no recorded approval, taken from the model list the component already fetched.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { codeOnly } from './sourceText';

const SRC = resolve(__dirname, '..');
const REGISTRY = codeOnly(
  readFileSync(join(SRC, 'components', 'govern', 'ModelRegistry.tsx'), 'utf8'),
);

describe('the approval queue is measured, not illustrated', () => {
  it('the fabricated approval chain is gone and cannot be reinstated', () => {
    /**
     * `approvalChain` is the field in `mockData.ts` that held the invented steps and the
     * invented approver names. Asserted as ZERO occurrences over `codeOnly`, so the
     * docblock that RECORDS the removal does not satisfy a ban on the thing it describes —
     * the trap this repo has hit three times in one day.
     */
    expect((REGISTRY.match(/approvalChain/g) ?? [])).toHaveLength(0);

    // NON-VACUITY, and it is the half that makes the ban mean something: the file really is
    // being read, and `mockData` is still imported for the OTHER panels that legitimately
    // use it. A ban that passed because the slice was empty would prove nothing.
    expect(REGISTRY.length).toBeGreaterThan(5000);
    expect(REGISTRY).toContain("from './mockData'");
  });

  it('the queue reads the gate verdict and the TRI-STATE approval, never truthiness', () => {
    /**
     * `approved` is a tri-state: `true`, `false`, or `null` meaning the approval read did
     * not answer for that model. `!r.approved` would sweep the nulls in, so a reviewer
     * would be handed models whose approval state nobody knows, presented as models they
     * have not approved. That is the shape of defect this module has fixed repeatedly, and
     * it is invisible in a screenshot.
     */
    expect(REGISTRY).toContain("(r) => r.gate_verdict === 'pass' && r.approved === false,");
    // The nulls are COUNTED AND HELD OUT rather than dropped silently - an unknown that
    // vanishes is indistinguishable from an unknown that does not exist.
    expect(REGISTRY).toContain(
      "(r) => r.gate_verdict === 'pass' && r.approved !== true && r.approved !== false,",
    );
    expect(REGISTRY).toContain('unknown, held out');
    // Truthiness forms banned explicitly, because the positive assertions above would all
    // still pass beside an additional loose filter.
    expect(REGISTRY).not.toContain('!r.approved');
    expect(REGISTRY).not.toContain('r.approved ?');
  });

  it('a score is guarded by `typeof === number`, because `!== null` lets undefined through', () => {
    /**
     * CAUGHT BY TSC ON MY OWN FIRST VERSION (TS18048), and it is the tri-state trap one
     * level down from the one the queue's filter already avoids.
     *
     * `quality_mean` and `records_scored` are `number | null | undefined`. `!== null` reads
     * like a null check and leaves `undefined` in, so `(r.quality_mean * 100)` would have
     * been `NaN` and rendered as "NaN%" beside a model name. An absent field and a measured
     * null are both "no score" and neither may reach the arithmetic.
     *
     * Pinned because the loose form is what anyone would write, and on a field that is
     * usually populated it would survive every screenshot.
     */
    expect(REGISTRY).toContain("typeof r.quality_mean === 'number'");
    expect(REGISTRY).toContain("typeof r.records_scored === 'number'");
    expect(REGISTRY).not.toContain('r.quality_mean !== null');
    expect(REGISTRY).not.toContain('r.records_scored !== null');

    // AND THE OFF-SCALE GUARD SURVIVES. A metric set that does not run 0-1 (a 14-20
    // Robustness scale, for instance) is not a fraction of anything, so rendering it as a
    // percentage overstates it by a factor of five.
    expect(REGISTRY).toContain('!r.scale_exceeds_unit');
  });

  it('the count carries its denominator and the empty case is a MEASURED zero', () => {
    // A bare numerator is the claim shape this module keeps retracting.
    expect(REGISTRY).toContain('{awaiting.length} of {spine.rows.length} models cleared the gate');
    // AND THE TWO ZEROS ARE DIFFERENT SURFACES. A measured zero says so and names the
    // denominator it was measured over; an unread list says UNKNOWN. They must never be
    // pixel-identical, which is this module's oldest rule.
    expect(REGISTRY).toContain('Measured: no model has cleared the gate while carrying no approval');
    // WHITESPACE-INSENSITIVE, because JSX text wraps across lines and this file is CRLF.
    // My first version pinned `'over\n                  all {spine...'` and failed on its
    // own line breaks - a brittle assertion that would also have failed on any reformat it
    // has no opinion about. Collapsing runs of whitespace keeps the CLAIM (the empty state
    // names the denominator it was measured over) without pinning the layout.
    const flat = REGISTRY.replace(/\s+/g, ' ');
    expect(flat).toContain('over all {spine.rows.length} models in the list.');
    expect(REGISTRY).toContain('the review queue is UNKNOWN rather than');
  });

  it('the panel badges the read it actually used, and never hardcodes live', () => {
    // The spine's OWN live/source/note travel to the badge. A hardcoded `live={true}` is
    // how a degraded read comes to wear a Live badge.
    expect(REGISTRY).toContain('live={spine.live}');
    expect(REGISTRY).toContain('source={spine.source}');
    expect(REGISTRY).toContain('<PendingDataBadge api="govern/models/onboarding" />');
    // In-flight is NOT "answered with nothing": the pending arm is keyed on the response
    // being ABSENT, and the unknown arm on it answering `live: false`. Two conditions, two
    // meanings — collapsing them would make a slow read look like a failed one.
    //
    // Whitespace-collapsed for the same reason as above: my first version pinned
    // `'{spine === null\n'` and failed on its own line break.
    const flat = REGISTRY.replace(/\s+/g, ' ');
    expect(flat).toContain('{spine === null ? <PendingDataBadge');
    expect(REGISTRY).toContain('spine === null || !spine.live ?');
  });

  it('it adds NO network read: the queue reuses the list the register already holds', () => {
    /**
     * THE PROPERTY THAT MAKES THIS AFFORDABLE. `/govern/models/onboarding` is this module's
     * most expensive read - 40.3s cold against a 60s client timeout - and the register above
     * already issues it. A second fetch for this panel would have doubled the slowest call
     * on the page AND risked two different model lists on one screen, which is the original
     * defect this module was rebuilt to remove.
     *
     * Counted, not merely located: one `toContain` of the API name is satisfied by any of
     * several copies, so the assertion is on the number of call sites.
     */
    expect((REGISTRY.match(/governModelOnboardingApi\.\w+\(/g) ?? [])).toHaveLength(1);
    // ...and the panel consumes `spine.rows`, the same binding the register renders, rather
    // than a second derive of its own.
    expect(REGISTRY).toContain('spine.rows.filter(');
  });

  it('the two SageMaker panels still distinguish an empty estate from an unread one', () => {
    /**
     * NOT CHANGED BY THIS WORK, AND ASSERTED SO IT STAYS THAT WAY. These two were already
     * correct and are the reason the fabricated panel below them was indefensible: they
     * render a measured zero under a Live badge with no invented rows.
     *
     * Measured 2026-11-10: both endpoints answer `live: true, total: 0`. So the arm a
     * reader sees on this account is the measured-zero one, and the mock badge beside it
     * fires only when `live` is false - where "API unavailable" is the right reading.
     */
    expect(REGISTRY).toContain('No model packages registered in SageMaker Model Registry.');
    expect(REGISTRY).toContain('smRegistry && smRegistry.total > 0 ?');
    expect(REGISTRY).toContain('const smRegistryLive = !!smRegistry?.live;');
    expect(REGISTRY).toContain('const smCardsLive = !!smCards?.live;');
  });
});

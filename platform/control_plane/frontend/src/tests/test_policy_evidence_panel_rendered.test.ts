/**
 * THE RENDERED HONESTY OF THE POLICY-EVIDENCE CENSUS.
 *
 * The backend already refuses to publish a rate over an empty denominator - `field_gap_rate`
 * is null when no row carries the tri-state fields, and `PolicyEvidenceCensus` raises on a
 * 0.0 in that position. That protects the RESPONSE. It does not protect the SCREEN: a display
 * site that does `(rate ?? 0) * 100` turns the null straight back into "0.0%", and an
 * operator reads that as "no governance gaps" over a signal that measured nothing at all.
 *
 * That is the whole reason this file exists. The two zeros in this census mean opposite
 * things:
 *
 *   evidence_absent_rate = 0.0   a real measurement - rows exist and all carry evidence
 *   field_gap_rate = null        NOT MEASURED - no row carries the fields to derive it from
 *
 * MEASURED 2026-12-02 against the deployed store, the live state is the second one: 0 of 94
 * approval rows carry `policy_evaluated`, while 54 of 89 carry no policy evidence at all. So
 * the panel must render 60.7% in one place and "not measured" in the other, on the same
 * screen, from the same read.
 *
 * RENDERED, NOT SOURCE-SCANNED. `renderToStaticMarkup` runs in plain node - `vitest.config.ts`
 * sets no `environment` and neither `jsdom` nor `@testing-library/react` is installed - and
 * `react-dom` ships with the app. A `.test.ts` cannot contain JSX, so the tree is built with
 * `createElement`. This is the pattern `test_rbac_role_affordance_rendered.test.ts`
 * established, for the same reason: a source gate proves an expression is written, not that a
 * sentence reaches the page.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import PolicyEvidencePanel from '../components/govern/portfolio/PolicyEvidencePanel';
import type { ApprovalScopeCoverage, PolicyEvidenceCensus } from '../api/client';

/** The census as the deployed store actually reads it, 2026-12-02. */
const DEPLOYED: PolicyEvidenceCensus = {
  store_total: 89,
  fields_governed: 0,
  fields_policy_gap: 0,
  fields_wiring_gap: 0,
  fields_absent: 89,
  fields_store_unreadable: 0,
  evidence_complete: 35,
  evidence_absent: 54,
  evidence_partial: 0,
  approved_without_evidence: 54,
  fields_coverage_rate: 0.0,
  field_gap_rate: null,
  evidence_absent_rate: 0.6067,
};

function coverageOf(ev: PolicyEvidenceCensus | null, over: Partial<ApprovalScopeCoverage> = {}): ApprovalScopeCoverage {
  return {
    by_use_case: {},
    store_total: ev?.store_total ?? 0,
    attributed_total: 0,
    unattributed_total: ev?.store_total ?? 0,
    unattributed_decided: 0,
    attribution_rate: null,
    policy_evidence: ev,
    truncated: false,
    live: true,
    source: 'dynamodb',
    note: null,
    ...over,
  };
}

function render(coverage: ApprovalScopeCoverage | null, coverageError: string | null = null): string {
  return renderToStaticMarkup(
    createElement(PolicyEvidencePanel, { coverage, coverageError })
  );
}

describe('the policy-evidence panel', () => {
  it('renders a NULL gap rate as "not measured" and never as a percentage', () => {
    const html = render(coverageOf(DEPLOYED));

    expect(html).toContain('not measured');
    // THE DEFECT THIS GATE EXISTS FOR. `(rate ?? 0) * 100` renders "0.0%" here, which tells
    // an operator there are no governance gaps over a signal that measured nothing.
    expect(html).not.toContain('0.0%');
  });

  it('renders the measured evidence rate as a percentage on the SAME screen', () => {
    const html = render(coverageOf(DEPLOYED));

    // Paired with the assertion above on purpose: a panel that rendered "not measured" for
    // EVERYTHING would satisfy that test while publishing nothing. 60.7% is a real
    // measurement over a real denominator and must appear as a number.
    expect(html).toContain('60.7%');
    expect(html).toContain('89');
  });

  it('names the approved-without-evidence count, which is the sharp number', () => {
    const html = render(coverageOf(DEPLOYED));
    expect(html).toContain('54');
    expect(html).toContain('unable to name the approving policy');
  });

  it('says WHY the gap rate is unmeasured rather than leaving a bare dash', () => {
    const html = render(coverageOf(DEPLOYED));
    // The cause here IS measurable - the writer sets the fields on every row, so an
    // all-absent population means no stored row came from it. Stating it is the difference
    // between "we cannot tell you" and "we can tell you why we cannot tell you".
    expect(html).toContain('forward-looking');
    expect(html).toContain('measured on');
  });

  it('a 0.0 evidence rate IS rendered as a percentage, because that one is measured', () => {
    // THE DISCRIMINATING CASE. Without it the panel could pass every test above by rendering
    // "not measured" for any zero, which would hide a genuinely clean store behind a hedge.
    const clean: PolicyEvidenceCensus = {
      ...DEPLOYED,
      evidence_complete: 89,
      evidence_absent: 0,
      approved_without_evidence: 0,
      evidence_absent_rate: 0.0,
    };
    const html = render(coverageOf(clean));
    expect(html).toContain('0.0%');
  });

  it('a FAILED read says unknown rather than rendering zeros', () => {
    const html = render(null, 'ResourceNotFoundException');

    expect(html).toContain('unknown rather than empty');
    expect(html).toContain('ResourceNotFoundException');
    // A failed read must not produce a census at all. Zeros here would read as "no
    // governance gaps", which is the reassuring direction and therefore the one that must
    // never be guessed.
    expect(html).not.toContain('60.7%');
    expect(html).not.toContain('not measured');
  });

  it('a NON-LIVE read publishes no census and says the question is unanswered', () => {
    const html = render(coverageOf(null, { live: false, source: 'unavailable' }));
    expect(html).toContain('unanswered');
    expect(html).not.toContain('60.7%');
  });

  it('renders NOTHING before the read answers, rather than an empty census', () => {
    // `coverage: null` with no error is the pre-request state. An empty panel claiming zero
    // gaps would be a measurement nobody took - the same not-yet-read vs unavailable
    // distinction the portfolio hook keeps with SOURCE_NOT_YET_READ.
    expect(render(null, null)).toBe('');
  });

  it('counts PARTIAL evidence apart from both, and only when present', () => {
    const withPartial: PolicyEvidenceCensus = {
      ...DEPLOYED,
      evidence_absent: 52,
      approved_without_evidence: 52,
      evidence_partial: 2,
    };
    const html = render(coverageOf(withPartial));
    expect(html).toContain('exactly one of policy id');

    // Absent when zero: a sentence about 0 rows is noise that trains a reader to skip the
    // place a real finding would appear.
    expect(render(coverageOf(DEPLOYED))).not.toContain('exactly one of policy id');
  });

  it('surfaces the store-unreadable OVERLAY as a third state, not as a gap', () => {
    const unreadable: PolicyEvidenceCensus = { ...DEPLOYED, fields_store_unreadable: 3 };
    const html = render(coverageOf(unreadable));
    expect(html).toContain('could not be read');
    expect(html).toContain('neither governed nor a gap');
  });

  it('declares a truncated scan a FLOOR', () => {
    const html = render(coverageOf(DEPLOYED, { truncated: true }));
    expect(html).toContain('floor');
  });
});

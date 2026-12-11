/**
 * The 6 AWS governance dimensions: no verdict without an input.
 *
 * THE DEFECT THIS GATES, found by audit 2026-10-31. The card's footer rendered
 * "N/6 dimensions fully covered" and N was structurally >= 2 on EVERY estate:
 *
 *   identity-context   prop defaulted `true` AND the only call site passed literal
 *                      `true` -> emerald "Full", from nothing
 *   audit-logging      same -> emerald "Full", from nothing
 *   orchestration      `controlCount = 1; level = 'partial'` hardcoded, no input at all
 *
 * and the card rendered neither a Live nor a Mock badge. So two thirds of a trust
 * signal was input-independent, and the fix had to move the component AND the call site
 * in the same commit — changing either alone is a no-op.
 *
 * `tsc` cannot gate this: `auditEnabled = true` is valid TypeScript. Only an assertion
 * about the VALUE catches it coming back, which is why `deriveDimensionCoverage` is
 * exported as a pure function.
 *
 * THE PROPERTY THAT MATTERS MOST is the last block: with NO inputs at all, zero
 * dimensions may report `full` or `partial`. If a future edit reintroduces any
 * input-independent verdict, that block fails.
 */

import { describe, expect, it } from 'vitest';

import { deriveDimensionCoverage } from '../components/govern/GovernanceDimensionsCard';

const byId = (rows: ReturnType<typeof deriveDimensionCoverage>) =>
  Object.fromEntries(rows.map(r => [r.dimensionId, r]));

describe('with no inputs, nothing is claimed', () => {
  it('reports every dimension unmeasured when no prop is supplied', () => {
    // THE regression. Previously this returned 2 full + 1 partial.
    const rows = deriveDimensionCoverage({});
    expect(rows).toHaveLength(6);
    expect(rows.every(r => r.coverageLevel === 'unmeasured')).toBe(true);
  });

  it('claims no coverage at all with no inputs', () => {
    const rows = deriveDimensionCoverage({});
    expect(rows.filter(r => r.coverageLevel === 'full')).toHaveLength(0);
    expect(rows.filter(r => r.coverageLevel === 'partial')).toHaveLength(0);
  });

  it('reports a null control count, never 0, for an unmeasured dimension', () => {
    // 0 is a finding ("we looked, found none"); null is the absence of one.
    for (const r of deriveDimensionCoverage({})) expect(r.controlCount).toBeNull();
  });

  it('gives every unmeasured dimension a reason', () => {
    // A slate tile with no explanation is indistinguishable from a bug.
    for (const r of deriveDimensionCoverage({})) {
      expect(r.unmeasuredReason.length).toBeGreaterThan(20);
    }
  });
});

describe('identity-context and audit-logging need a real input', () => {
  it('is unmeasured when the prop is absent', () => {
    const rows = byId(deriveDimensionCoverage({}));
    expect(rows['identity-context'].coverageLevel).toBe('unmeasured');
    expect(rows['audit-logging'].coverageLevel).toBe('unmeasured');
  });

  it('is unmeasured when the prop is explicitly null', () => {
    const rows = byId(deriveDimensionCoverage({ identityConfigured: null, auditEnabled: null }));
    expect(rows['identity-context'].coverageLevel).toBe('unmeasured');
    expect(rows['audit-logging'].coverageLevel).toBe('unmeasured');
  });

  it('reports a measured gap when the input says false', () => {
    const rows = byId(deriveDimensionCoverage({ identityConfigured: false, auditEnabled: false }));
    expect(rows['identity-context'].coverageLevel).toBe('none');
    expect(rows['identity-context'].controlCount).toBe(0);
    expect(rows['audit-logging'].coverageLevel).toBe('none');
  });

  it('reports PARTIAL and never FULL from a boolean', () => {
    // A boolean cannot establish that every control in a dimension is covered. Both of
    // these claimed 'full' before, which is how a literal `true` became emerald.
    const rows = byId(deriveDimensionCoverage({ identityConfigured: true, auditEnabled: true }));
    expect(rows['identity-context'].coverageLevel).toBe('partial');
    expect(rows['audit-logging'].coverageLevel).toBe('partial');
    expect(rows['identity-context'].coverageLevel).not.toBe('full');
    expect(rows['audit-logging'].coverageLevel).not.toBe('full');
  });
});

describe('orchestration has no input and must say so', () => {
  it('is unmeasured no matter what else is supplied', () => {
    const rows = byId(deriveDimensionCoverage({
      guardrailsActive: 99, policiesActive: 99, auditEnabled: true, identityConfigured: true,
    }));
    expect(rows['orchestration'].coverageLevel).toBe('unmeasured');
    expect(rows['orchestration'].controlCount).toBeNull();
  });

  it('explains that it previously reported a hardcoded partial', () => {
    const rows = byId(deriveDimensionCoverage({}));
    expect(rows['orchestration'].unmeasuredReason).toContain('hardcoded');
  });
});

describe('guardrail and policy counts distinguish a failed read from a measured zero', () => {
  it('is unmeasured when the guardrail read did not answer', () => {
    // The call-site bug: `effectiveGuardrailsActive = guardrailError ? 0 : …` turned a
    // failed read into a measured 0, painting "0 controls found" as a finding.
    const rows = byId(deriveDimensionCoverage({ guardrailsActive: null }));
    expect(rows['data-memory-state'].coverageLevel).toBe('unmeasured');
    expect(rows['agent-fm-controls'].coverageLevel).toBe('unmeasured');
  });

  it('reports a measured zero as a gap, with a real 0', () => {
    const rows = byId(deriveDimensionCoverage({ guardrailsActive: 0, policiesActive: 0 }));
    expect(rows['data-memory-state'].coverageLevel).toBe('none');
    expect(rows['data-memory-state'].controlCount).toBe(0);
    expect(rows['agency-boundaries'].coverageLevel).toBe('none');
  });

  it('keeps the measured thresholds for the dimensions that have real counts', () => {
    const three = byId(deriveDimensionCoverage({ guardrailsActive: 3, policiesActive: 2 }));
    expect(three['agent-fm-controls'].coverageLevel).toBe('full');
    expect(three['agent-fm-controls'].controlCount).toBe(3);
    expect(three['agency-boundaries'].coverageLevel).toBe('full');

    const one = byId(deriveDimensionCoverage({ guardrailsActive: 1, policiesActive: 1 }));
    expect(one['agent-fm-controls'].coverageLevel).toBe('partial');
    expect(one['agency-boundaries'].coverageLevel).toBe('partial');
  });

  it('a policy read that did not answer is unmeasured, not a gap', () => {
    const rows = byId(deriveDimensionCoverage({ policiesActive: null }));
    expect(rows['agency-boundaries'].coverageLevel).toBe('unmeasured');
  });
});

describe('the denominator a user sees', () => {
  it('counts only measured dimensions, so 6 is never the denominator by default', () => {
    const rows = deriveDimensionCoverage({ guardrailsActive: 7, policiesActive: 0 });
    const measured = rows.filter(r => r.coverageLevel !== 'unmeasured').length;
    // guardrails feeds 2 dimensions, policies feeds 1. identity/audit/orchestration have
    // no input on the fleet surface, so 3 of 6 are measured — not 6.
    expect(measured).toBe(3);
    expect(rows.filter(r => r.coverageLevel === 'unmeasured')).toHaveLength(3);
  });

  it('matches the live fleet shape measured on 2026-10-31', () => {
    // FleetOverview passes guardrails (7 active in this account) and policies (0 rows,
    // measured). identity/audit are no longer passed at all.
    const rows = byId(deriveDimensionCoverage({ guardrailsActive: 7, policiesActive: 0 }));
    expect(rows['agent-fm-controls'].coverageLevel).toBe('full');
    expect(rows['data-memory-state'].coverageLevel).toBe('partial');
    expect(rows['agency-boundaries'].coverageLevel).toBe('none');
    expect(rows['identity-context'].coverageLevel).toBe('unmeasured');
    expect(rows['audit-logging'].coverageLevel).toBe('unmeasured');
    expect(rows['orchestration'].coverageLevel).toBe('unmeasured');
    // So the honest footer is "1 of 3 measured dimensions fully covered · 3 not
    // measured", where the old card said "3/6 dimensions fully covered".
    const full = Object.values(rows).filter(r => r.coverageLevel === 'full').length;
    expect(full).toBe(1);
  });
});

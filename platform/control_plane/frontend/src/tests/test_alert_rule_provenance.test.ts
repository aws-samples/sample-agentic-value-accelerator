/**
 * Gates on `alertRuleProvenance` - the classifier that stops a seeded alert rule
 * rendering under a Live badge.
 *
 * The defect being pinned: both rule badges on the Alert Center were bound to the
 * payload's own `live` flag, so two seeded demo rules in an otherwise empty
 * `pk=ALERT_RULE` partition rendered a green `Live` badge over a store containing
 * nothing but plants.
 */

import { describe, it, expect } from 'vitest';
import {
  alertRuleProvenance,
  isSeededAlertRule,
  DEMO_SEED_MARKER,
  DEMO_TITLE_PREFIX,
} from '../components/govern/operations/alertRuleProvenance';

/** Shaped exactly as `seed_demo_environment.py` writes them. */
const SEEDED = [
  {
    name: `${DEMO_TITLE_PREFIX}AgentCore runtime error rate above 5 in 5 minutes`,
    description:
      'Rule catalog entry for the fleet failure mode that dominates today. '
      + `[${DEMO_SEED_MARKER}:runtime-error-rate]`,
  },
  {
    name: `${DEMO_TITLE_PREFIX}Guardrail intervention spike above 20 in 15 minutes`,
    description:
      'Rule catalog entry for a sudden rise in guardrail blocks. '
      + `[${DEMO_SEED_MARKER}:guardrail-intervention-spike]`,
  },
];

const OPERATOR_AUTHORED = {
  name: 'Runtime p99 latency above 2000ms',
  description: 'Authored by the platform team during onboarding.',
};

describe('isSeededAlertRule - BOTH markers required', () => {
  it('classifies a fully marked rule as seeded', () => {
    for (const rule of SEEDED) expect(isSeededAlertRule(rule)).toBe(true);
  });

  it('does NOT classify an operator-authored rule as seeded', () => {
    expect(isSeededAlertRule(OPERATOR_AUTHORED)).toBe(false);
  });

  it('rejects a rule carrying ONLY the token', () => {
    // This is the case measured on the audit table the same day: 16 genuine
    // attestation-update rows picked up the token because the route quotes the
    // attestation notes into decision_context. A token-only test would have called
    // all 16 plants.
    expect(
      isSeededAlertRule({
        name: 'Runtime error rate above 5 in 5 minutes',
        description: `Operator rule that happens to cite ${DEMO_SEED_MARKER}:runtime-error-rate`,
      })
    ).toBe(false);
  });

  it('rejects a rule carrying ONLY the prefix', () => {
    // The prefix is user-editable, so it cannot carry the claim on its own.
    expect(
      isSeededAlertRule({
        name: `${DEMO_TITLE_PREFIX}Someone typed this prefix by hand`,
        description: 'No marker token here.',
      })
    ).toBe(false);
  });

  it('tolerates an empty or missing description without throwing', () => {
    expect(isSeededAlertRule({ name: `${DEMO_TITLE_PREFIX}x`, description: '' })).toBe(false);
    expect(
      isSeededAlertRule({ name: undefined as unknown as string, description: undefined as unknown as string })
    ).toBe(false);
  });
});

describe('alertRuleProvenance - three buckets, never two', () => {
  it('keeps seeded + measured === total in every case', () => {
    for (const rules of [[], SEEDED, [OPERATOR_AUTHORED], [...SEEDED, OPERATOR_AUTHORED]]) {
      for (const live of [true, false]) {
        const p = alertRuleProvenance(rules, live, 'dynamodb');
        expect(p.seeded + p.measured).toBe(p.total);
        expect(p.total).toBe(rules.length);
      }
    }
  });

  it('is NOT live when every rule is seeded, even though the store answered', () => {
    const p = alertRuleProvenance(SEEDED, true, 'dynamodb');
    expect(p.total).toBe(2);
    expect(p.seeded).toBe(2);
    expect(p.measured).toBe(0);
    expect(p.badgeLive).toBe(false);
    expect(p.detail).toContain('ALL 2 rule(s) are seeded demo data');
    // It must also say the rules arm nothing - a reader of this tooltip is being
    // told what a recorded rule is not.
    expect(p.detail).toContain('arms a CloudWatch alarm');
    expect(p.detail).toContain('none of them');
  });

  it('is NOT live for a MIXED list', () => {
    // A Live badge over a mixed list would make the real rules indistinguishable
    // from the plants, which is worse than badging the whole list Demo.
    const p = alertRuleProvenance([...SEEDED, OPERATOR_AUTHORED], true, 'dynamodb');
    expect(p.seeded).toBe(2);
    expect(p.measured).toBe(1);
    expect(p.badgeLive).toBe(false);
    expect(p.detail).toContain('2 seeded demo, 1 not');
  });

  it('IS live when the store answered and no rule is seeded', () => {
    const p = alertRuleProvenance([OPERATOR_AUTHORED], true, 'dynamodb');
    expect(p.badgeLive).toBe(true);
    expect(p.detail).toContain('none marked as seeded');
  });

  it('IS live for a reachable EMPTY store - a measured zero survives', () => {
    // Load-bearing. AlertCenter renders `0` rather than an em dash for an empty
    // rule store precisely because the read succeeded, and this must not be
    // "tidied" into requiring total > 0.
    const p = alertRuleProvenance([], true, 'dynamodb');
    expect(p.total).toBe(0);
    expect(p.seeded).toBe(0);
    expect(p.badgeLive).toBe(true);
    expect(p.detail).toContain('A measured zero');
  });

  it('is never live when the store did not answer, whatever the rows say', () => {
    for (const rules of [[], SEEDED, [OPERATOR_AUTHORED]]) {
      const p = alertRuleProvenance(rules, false, 'unreachable');
      expect(p.badgeLive).toBe(false);
      expect(p.detail).toContain('did not report live data');
    }
  });

  it('names the source in every detail branch', () => {
    for (const rules of [[], SEEDED, [OPERATOR_AUTHORED], [...SEEDED, OPERATOR_AUTHORED]]) {
      for (const live of [true, false]) {
        expect(alertRuleProvenance(rules, live, 'SENTINEL-SRC').detail)
          .toContain('SENTINEL-SRC');
      }
    }
  });

  it('an unclassifiable row is not upgraded - it cannot make a dead store Live', () => {
    const weird = { name: 'no markers at all', description: '' };
    expect(alertRuleProvenance([weird], false, 'unreachable').badgeLive).toBe(false);
  });
});

describe('the marker constants are shared, not restated', () => {
  it('re-exports the same literals the incident classifier uses', async () => {
    const incident = await import('../components/govern/operations/incidentProvenance');
    expect(DEMO_SEED_MARKER).toBe(incident.DEMO_SEED_MARKER);
    expect(DEMO_TITLE_PREFIX).toBe(incident.DEMO_TITLE_PREFIX);
    // And they are what the seeder actually writes.
    expect(DEMO_SEED_MARKER).toBe('AVA-DEMO-SEED');
    expect(DEMO_TITLE_PREFIX).toBe('[DEMO] ');
  });
});

/**
 * THE RULE EDITOR MUST NOT TURN A REFUSAL INTO A REPORTED WRITE, AND MUST NOT RENDER
 * "YOU HAVE NO RULES" OVER A STORE IT COULD NOT READ.
 *
 * Both are defects this repo has already shipped:
 *  - three "Emergency Intervention" buttons reported executing a circuit breaker and wrote
 *    nothing, which is worse than any wrong number;
 *  - a DENIED tag read was counted as an untagged agent, i.e. unknown rendered as absent.
 *
 * The write route returns HTTP 200 with `written: false` for an invalid pattern, a missing
 * author, an unreadable existing rule set, or the rule cap. So the status code is not the
 * answer and `written` is.
 *
 * CONTEXT FOR ANYONE TEMPTED TO EXPAND THIS PANEL: measured 2026-11-18, $1.65 of $2,273.82
 * of apportioned Bedrock spend sits in a principal kind a rule may legitimately claim.
 * 97.1% is one human IAM user. The panel says so on screen, and that sentence is gated
 * below — it is what stops an operator mapping 677 eval sessions to use cases that never
 * ran them.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';
import {
  ruleStoreState,
  writeOutcome,
} from '../components/govern/finops/CallerRulesPanel';
import type { AwsCallerRuleWriteResponse } from '../api/client';

const SRC = join(
  process.cwd(), 'src', 'components', 'govern', 'finops', 'CallerRulesPanel.tsx',
);
const code = codeOnly(readFileSync(SRC, 'utf8'));

const wrote: AwsCallerRuleWriteResponse = {
  written: true, rule_id: 'r1', message: "rule 'r1' stored",
  live: true, source: 'caller-rule-store',
};
const refused: AwsCallerRuleWriteResponse = {
  written: false, rule_id: 'r1',
  message: 'a pattern that matches every caller would claim the whole estate',
  live: true, source: 'caller-rule-store',
};

describe('a refusal is a 200 that changed nothing', () => {
  it('reports a real write as written', () => {
    expect(writeOutcome(wrote)).toBe('written');
  });

  it('reports a refusal as REFUSED, not as a write', () => {
    // The whole point: the request succeeded and the estate did not change.
    expect(writeOutcome(refused)).toBe('refused');
    expect(writeOutcome(refused)).not.toBe('written');
  });

  it('distinguishes "nothing attempted" from both', () => {
    expect(writeOutcome(null)).toBe('none');
  });

  it('renders the refusal as "Nothing was written" with the server reason', () => {
    expect(code).toContain('Nothing was written');
    expect(code).toContain('outcome.message');
  });

  it('branches on `written`, never on a status code', () => {
    expect(code).toContain("writeOutcome(outcome) === 'refused'");
    expect(code).toContain("writeOutcome(outcome) === 'written'");
    expect(code).not.toMatch(/status\s*===\s*200/);
  });
});

describe('the three store states are not interchangeable', () => {
  it('an unreadable store is UNKNOWN, not empty', () => {
    expect(ruleStoreState({ live: false, provisioned: true })).toBe('unreadable');
  });

  it('an unprovisioned table is a MEASUREMENT of no rules', () => {
    // Terraform has not applied. No rules CAN exist, which is a fact rather than a failure.
    expect(ruleStoreState({ live: true, provisioned: false })).toBe('unprovisioned');
  });

  it('a readable store is readable', () => {
    expect(ruleStoreState({ live: true, provisioned: true })).toBe('readable');
  });

  it('nothing loaded yet is its own state, not "empty"', () => {
    expect(ruleStoreState(null)).toBe('unread');
  });

  it('renders a DIFFERENT sentence for unreadable than for unprovisioned', () => {
    // Collapsing these is the "unknown rendered as absent" defect. Both sentences must
    // exist, and the unreadable one must say the word.
    expect(code).toContain("state === 'unreadable'");
    expect(code).toContain("state === 'unprovisioned'");
    expect(code).toContain('a measurement, not a failed read');
    expect(code).toContain('no rules can exist');
    expect(code).toMatch(/unknown<\/strong>/);
  });

  it('says a failed read is not a finding of zero rules', () => {
    expect(code).toContain('not</strong> a finding that you have no rules');
  });
});

describe('the write is role-gated for real, not by tooltip', () => {
  it('derives the gate from the caller role and requires ADMIN', () => {
    // A rule reassigns real money between use cases, so it is ADMIN like the other writes
    // in this module.
    expect(code).toContain('useCallerRole()');
    expect(code).toContain("roleGate(roleRead ? roleLevel : null, 'ADMIN'");
  });

  it('puts roleBlocked on EVERY control, each asserted by its own expression', () => {
    // A LOOSE COUNT IS NOT A GATE. This was `roleBlocked` occurrences >= 6 plus two
    // `toMatch`es, and mutation showed that removing the gate from the submit button OR
    // from the pattern input left it green: the remaining copies satisfied both the count
    // and the patterns. Five controls can each lose their gate independently, so each one
    // is pinned independently.
    //
    // The three inputs share one expression, so that one is COUNTED exactly — three
    // inputs, three copies. Dropping any single input's gate changes the count.
    const inputGates = code.match(/disabled=\{roleBlocked \|\| busy\}/g) ?? [];
    expect(inputGates).toHaveLength(3);

    // The submit button additionally requires a complete form; the remove button does not.
    expect(code).toContain('disabled={roleBlocked || busy || !formReady}');
    expect(code).toContain('disabled={busy || roleBlocked}');
  });

  it('blocks on an UNREAD role without accusing the user of lacking one', () => {
    // `roleRead ? roleLevel : null` is the load-bearing part: during the first paint the
    // role is unknown, and unknown is not permission — but it is also not "you lack a
    // role", which an admin must never be shown.
    expect(code).toContain('roleRead ? roleLevel : null');
  });
});

describe('the panel states what rules are worth on this estate', () => {
  it('renders the measured claimable share rather than implying rules govern the bill', () => {
    // Without this, a rule editor sitting under a table of 677 "unmapped" callers invites
    // an afternoon of mapping eval jobs to business use cases that never ran them.
    expect(code).toContain('$1.65 of $2,273.82');
    expect(code).toContain('rules will govern very little here');
  });

  it('names the Terraform-created table so "unprovisioned" is actionable', () => {
    expect(code).toContain('fsi-control-plane-govern-caller-rules');
  });

  it('explains the specificity conflict rule where the number is rendered', () => {
    // Equal specificity naming different use cases is REFUSED, not resolved by order.
    // A reader seeing a bare integer cannot know that.
    expect(code).toContain('refused rather than resolved by order');
  });
});

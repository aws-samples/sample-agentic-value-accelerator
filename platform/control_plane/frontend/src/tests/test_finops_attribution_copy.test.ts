/**
 * No FinOps rendered string may state a profile count or recommend a cost-allocation tag.
 *
 * THE DEFECT: ONE CORRECTION APPLIED MID-STRING AND ABANDONED
 * -----------------------------------------------------------
 * The advice to "activate the `agent` cost-allocation tag" was retracted in a backend code
 * comment, at length and with the measurement behind it — and survived WHOLE in two
 * rendered strings:
 *
 *   * the `$/Invocation` tooltip in `FinOps.tsx`, reachable on EVERY row of the Agent
 *     Costs table because every row is pro-rata; and
 *   * the `/agent-costs` note ("tag Bedrock resources with the agent name").
 *
 * Meanwhile the `/agentcore-costs` note carried the amputated stump of the same sentence —
 * "...Activating the Bedrock spend is not tag-bearing..." — a subject replaced mid-string
 * with the rest of the old clause left behind, and a hardcoded "(0 exist)" for APPLICATION
 * inference profiles that measured 99 total / 16 APPLICATION in us-east-1 on 2026-10-31.
 *
 * The advice is wrong, not merely stale: an `InvokeModel` call is NOT a tagged resource.
 * 100% of 30 days of Bedrock spend lands in the empty-tag group under `agent`, `project`
 * AND `agentcore:project-name`, and the `agent` key is not in `ListCostAllocationTags`
 * because nothing carries it. Following the advice would change nothing while reading as a
 * configuration step somebody forgot.
 *
 * TWO LAYERS, DELIBERATELY
 * ------------------------
 * 1. VALUE tests on `recommendsCostAllocationTag` / `statesLiteralProfileCount`, so the
 *    predicates themselves cannot rot into `() => false`. A source scan whose predicate
 *    always returns false is the archetypal unfailable gate.
 * 2. A source scan applying those predicates to `FinOps.tsx`'s string literals. Comments
 *    are stripped with `codeOnly` first — the explanation of this very defect has to quote
 *    the retracted sentence, and a raw-text scan would fire on the explanation while a
 *    future reintroduction in a string would look identical to it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  PRO_RATA_SHORT,
  PRO_RATA_UNIT_COST_TOOLTIP,
  recommendsCostAllocationTag,
  statesLiteralProfileCount,
} from '../components/govern/finopsAttributionCopy';
import { codeOnly } from './sourceText';

const GOVERN = join(process.cwd(), 'src', 'components', 'govern');
const finopsSrc = () => codeOnly(readFileSync(join(GOVERN, 'FinOps.tsx'), 'utf8'));

describe('the retracted-advice detector can actually fire', () => {
  it('fires on the exact sentence that shipped', () => {
    expect(
      recommendsCostAllocationTag(
        'Activating the "agent" cost-allocation tag in Billing makes it measurable.',
      ),
    ).toBe(true);
  });

  it('fires on the other shipped phrasing, from the /agent-costs note', () => {
    expect(
      recommendsCostAllocationTag(
        'tag Bedrock resources with the agent name for per-agent token attribution',
      ),
    ).toBe(true);
  });

  it('does not fire on an honest statement that no tag can attribute the spend', () => {
    expect(recommendsCostAllocationTag(PRO_RATA_UNIT_COST_TOOLTIP)).toBe(false);
    expect(recommendsCostAllocationTag(PRO_RATA_SHORT)).toBe(false);
  });

  it('does not fire on unrelated FinOps copy that merely mentions tags', () => {
    expect(recommendsCostAllocationTag('Cost by tag — grouped by the selected tag key.')).toBe(
      false,
    );
    expect(recommendsCostAllocationTag('Showing configured tag keys.')).toBe(false);
  });
});

describe('the literal-profile-count detector can actually fire', () => {
  it('fires on the exact shape that shipped', () => {
    expect(
      statesLiteralProfileCount(
        'attribution needs APPLICATION inference profiles (0 exist) or the LiteLLM metadata',
      ),
    ).toBe(true);
  });

  it('fires on a count written the other way round', () => {
    expect(statesLiteralProfileCount('16 application inference profiles exist')).toBe(true);
    expect(statesLiteralProfileCount('99 profiles in this account')).toBe(true);
  });

  it('does not fire on a statement that names no count', () => {
    expect(statesLiteralProfileCount(PRO_RATA_UNIT_COST_TOOLTIP)).toBe(false);
    expect(
      statesLiteralProfileCount(
        'APPLICATION-type inference profiles are the only application-level path.',
      ),
    ).toBe(false);
  });
});

describe('FinOps.tsx carries neither defect in a rendered string', () => {
  /**
   * String and template literals from the stripped source. Not the whole file: a JSX
   * attribute name or an identifier is not a rendered string, and scanning raw code would
   * make any identifier containing a digit look like a count.
   */
  function literals(src: string): string[] {
    const out: string[] = [];
    const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
    for (const m of src.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
    return out;
  }

  it('finds literals at all, so the two scans below are not vacuous', () => {
    const found = literals(finopsSrc());
    // The file is thousands of lines of JSX; a parser returning a handful means it broke.
    expect(found.length).toBeGreaterThan(500);
    // A known rendered STRING LITERAL (not JSX text, which this parser deliberately does
    // not collect — JSX text cannot contain a tag recommendation without also containing
    // the quotes this file's defects used).
    expect(found.some((s) => s.includes('Cost Explorer unavailable'))).toBe(true);
    expect(found.some((s) => s.includes('Enable resource-level granularity'))).toBe(true);
  });

  it('recommends no cost-allocation tag anywhere', () => {
    const offenders = literals(finopsSrc()).filter(recommendsCostAllocationTag);
    expect(offenders).toEqual([]);
  });

  it('states no literal inference-profile count anywhere', () => {
    const offenders = literals(finopsSrc()).filter(statesLiteralProfileCount);
    expect(offenders).toEqual([]);
  });

  it('routes the pro-rata explanation through the shared module', () => {
    // Positive half: the tooltip must COME FROM the single-source module, not be retyped.
    // Asserted on stripped source so a comment mentioning the name cannot satisfy it.
    const src = finopsSrc();
    expect(src).toContain("from './finopsAttributionCopy'");
    expect(src).toContain('PRO_RATA_UNIT_COST_TOOLTIP');
  });
});

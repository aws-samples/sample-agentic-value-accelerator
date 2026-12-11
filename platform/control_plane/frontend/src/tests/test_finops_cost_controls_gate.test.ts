/**
 * The apply gate on `POST /govern/cost/controls`, and the resource-cost floor rendering.
 *
 * WHY VALUE ASSERTIONS AND NOT A TYPECHECK
 * ----------------------------------------
 * `tsc` cannot catch `!flag`, `x || 0`, or a gate that returns the wrong boolean, and this
 * one guards the ONLY write on a surface of 30 reads. So `applyEnabled` and its two
 * validators are pure functions in `finopsCostControls.ts`, asserted here by value.
 *
 * `limit_usd` has NO DEFAULT on either side of the wire, deliberately: the right figure is
 * what the organisation agreed to spend, and a budget at a number nobody chose produces
 * notifications nobody trusts. Omitting it is a LEGAL request whose answer is the skip
 * reason, so the dry run must work without one — only apply is gated. That asymmetry is
 * the thing most likely to be "simplified" away, which is why both halves are pinned.
 *
 * The truncation half covers the other direction of the same honesty rule: a floor must
 * not be rendered as a total. `=== true` is the only safe test for `truncated`, because
 * `undefined` from a server that predates the field must not read as "complete".
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  applyEnabled,
  costControlsKey,
  limitProblem,
  parsedLimit,
  subscriberProblem,
} from '../components/govern/finopsCostControls';
import { codeOnly } from './sourceText';

const FINOPS = join(process.cwd(), 'src', 'components', 'govern', 'FinOps.tsx');

describe('limitProblem', () => {
  it('rejects an empty limit and says there is no default', () => {
    const msg = limitProblem('');
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/no default/i);
    expect(limitProblem('   ')).not.toBeNull();
  });

  /**
   * `toMatch` ON THE MESSAGE, NOT JUST `not.toBeNull()`, added 2026-11-05.
   *
   * `not.toBeNull()` passes against `undefined` — measured against vitest 4.1.2 — and it
   * READS as "a problem was returned" while checking nothing of the kind. Every assertion
   * in the four `it()`s below was that matcher alone, so a `limitProblem` that returned
   * `undefined` for every input would have satisfied all of them. The sibling `it()` above
   * already had the right shape (`expect(msg).toMatch(/no default/i)`); these did not.
   *
   * A message, not a truthiness: this is the text an operator reads before a budget is
   * created, so asserting WHICH complaint came back also stops the two rejections from
   * collapsing into one generic string.
   */
  it('rejects zero and negative — a $0 budget is breached by the first cent', () => {
    // The ACTUAL message, read from `finopsCostControls.ts`, not a loose alternation: a
    // pattern with branches the source cannot produce would let the wording drift silently.
    expect(limitProblem('0')).toMatch(/greater than zero/i);
    expect(limitProblem('-5')).toMatch(/greater than zero/i);
    // ...and the two rejections must not collapse into one generic complaint.
    expect(limitProblem('0')).not.toMatch(/Enter a number/i);
  });

  it('rejects non-numeric text', () => {
    expect(limitProblem('eight thousand')).toMatch(/Enter a number/i);
    expect(limitProblem('8000usd')).toMatch(/Enter a number/i);
    expect(limitProblem('eight thousand')).not.toMatch(/greater than zero/i);
  });

  it('accepts a positive number', () => {
    expect(limitProblem('8000')).toBeNull();
    expect(limitProblem(' 8000.50 ')).toBeNull();
  });
});

describe('subscriberProblem', () => {
  it('rejects an empty address, because a budget with no subscriber notifies nobody', () => {
    const msg = subscriberProblem('');
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/notify nobody/i);
  });

  it('rejects something that is not an address', () => {
    expect(subscriberProblem('finops')).toMatch(/does not look like an email address/i);
    expect(subscriberProblem('finops@example')).toMatch(/does not look like an email address/i);
    // Not the empty-address complaint: these inputs are present but malformed, and the two
    // are different operator mistakes.
    expect(subscriberProblem('finops')).not.toMatch(/notify nobody/i);
  });

  it('accepts an address', () => {
    expect(subscriberProblem('finops@example.com')).toBeNull();
  });
});

describe('parsedLimit', () => {
  it('returns null — never 0 and never NaN — for an unusable value', () => {
    // 0 would be SENT, creating a budget breached by the first cent of spend; the client
    // omits the param entirely for null, and the backend then skips with its reason.
    expect(parsedLimit('')).toBeNull();
    expect(parsedLimit('0')).toBeNull();
    expect(parsedLimit('nope')).toBeNull();
  });

  it('returns the number for a usable value', () => {
    expect(parsedLimit('8000')).toBe(8000);
    expect(parsedLimit(' 1234.5 ')).toBe(1234.5);
  });
});

describe('applyEnabled', () => {
  const ok = { limitRaw: '8000', subscriberRaw: 'finops@example.com' };

  it('is true only after a dry run over these exact inputs', () => {
    expect(
      applyEnabled({ ...ok, previewedKey: costControlsKey(ok.limitRaw, ok.subscriberRaw) }),
    ).toBe(true);
  });

  it('is false with no preview at all', () => {
    expect(applyEnabled({ ...ok, previewedKey: null })).toBe(false);
  });

  it('is false when the limit changed after the preview', () => {
    const previewedKey = costControlsKey('8000', ok.subscriberRaw);
    expect(applyEnabled({ ...ok, limitRaw: '80000', previewedKey })).toBe(false);
  });

  it('is false when the recipient changed after the preview', () => {
    const previewedKey = costControlsKey(ok.limitRaw, 'finops@example.com');
    expect(
      applyEnabled({ ...ok, subscriberRaw: 'someone-else@example.com', previewedKey }),
    ).toBe(false);
  });

  it('is false when either field is unusable, however good the preview key looks', () => {
    expect(
      applyEnabled({ limitRaw: '', subscriberRaw: ok.subscriberRaw, previewedKey: costControlsKey('', ok.subscriberRaw) }),
    ).toBe(false);
    expect(
      applyEnabled({ limitRaw: ok.limitRaw, subscriberRaw: '', previewedKey: costControlsKey(ok.limitRaw, '') }),
    ).toBe(false);
    expect(
      applyEnabled({ limitRaw: '0', subscriberRaw: ok.subscriberRaw, previewedKey: costControlsKey('0', ok.subscriberRaw) }),
    ).toBe(false);
  });

  it('ignores surrounding whitespace, so a trailing space does not silently invalidate', () => {
    const previewedKey = costControlsKey('8000', 'finops@example.com');
    expect(
      applyEnabled({ limitRaw: ' 8000 ', subscriberRaw: ' finops@example.com ', previewedKey }),
    ).toBe(true);
  });
});

describe('FinOps.tsx wires the write path at all', () => {
  const src = () => codeOnly(readFileSync(FINOPS, 'utf8'));

  it('calls the client write method', () => {
    // The route existed with NO client method and NO caller, so "the planner is sound"
    // was true and irrelevant. Asserted on stripped source: a comment naming the method
    // must not satisfy this.
    expect(src()).toContain('governCostApi.planCostControls');
  });

  it('renders the panel on the Planning tab', () => {
    expect(src()).toContain('<CostControlsPanel />');
  });

  it('gates the apply button on the shared pure predicate', () => {
    const s = src();
    expect(s).toContain("from './finopsCostControls'");
    expect(s).toContain('applyEnabled(');
  });
});

describe('FinOps.tsx renders a truncated resource enumeration as a floor', () => {
  const src = () => codeOnly(readFileSync(FINOPS, 'utf8'));

  it('tests truncated with === true, never truthiness', () => {
    const s = src();
    expect(s).toContain('data?.truncated === true');
    // `undefined` from an older server must not read as complete, so the loose form is
    // banned outright rather than merely absent today.
    expect(s).not.toMatch(/\{\s*data\?\.truncated\s*&&/);
    expect(s).not.toMatch(/if\s*\(\s*data\?\.truncated\s*\)/);
  });

  it('changes the WORDS, not just a badge, when the figure is a floor', () => {
    // "Total $X" and "At least $X" are different claims. A badge beside an unchanged
    // "Total" would leave the number itself asserting something false.
    expect(src()).toContain("'At least '");
  });
});

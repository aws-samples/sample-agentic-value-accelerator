/**
 * Agent attribution: three buckets, the right denominator, and a measured zero that lives.
 *
 * `governInventoryGateApi` sat in `api/client.ts` with a fully and correctly typed response
 * — every count already `number | null`, "THE NULL IS THE POINT" written on the fields —
 * and NO component rendered it. `operations/AgentAttribution.tsx` is that consumer.
 *
 * THE BUG THIS SHAPE EXISTS TO PREVENT
 * ------------------------------------
 * An UNREADABLE tag is not an ABSENT tag. Folding the third bucket into the second turns an
 * IAM denial or a resolver gap into a governance finding, and it does so in the alarming
 * direction: a deployed agent gets reported as shadow AI because nobody could read its
 * tags. Measured on this estate 2026-10-26 there were 7 such agents (all classic
 * `bedrock-agent` rows with `scope_source: "tags-no-arn"` — a missing ARN, not a denial).
 *
 * AND THE SUBTLER ONE: WHICH DENOMINATOR
 * -------------------------------------
 * `total` includes the agents nothing could look at. Dividing the unattributed count by
 * `total` therefore counts every unreadable agent as attributed — it puts them in the
 * denominator and not the numerator. `scope_measured` (in_inventory + measured_absence) is
 * the only honest denominator, and when `unreadable > 0` the first two counts are FLOORS.
 *
 * Vitest here has no jsdom and no RTL, so the arithmetic lives in `attributionDerive.ts`
 * and is tested directly; the render-level properties are source gates.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  UNMEASURED,
  completeness,
  denominator,
  fmtOpt,
  partitions,
  share,
  type AttributionCounts,
} from '../components/govern/operations/attributionDerive';
import { codeOnly, openingTags } from './sourceText';

const PANEL = join(
  __dirname, '..', 'components', 'govern', 'operations', 'AgentAttribution.tsx',
);
/**
 * COMMENTS STRIPPED. The panel's docblock records the live measurement AND the stated
 * 30/8/0 target, so a raw-text assertion that the target is not hard-coded failed on the
 * paragraph explaining that it deliberately is not. See `sourceText.codeOnly`.
 */
const panelSource = codeOnly(readFileSync(PANEL, 'utf-8'));

/** The live shape measured 2026-10-26 in us-east-1, the governed region. */
const LIVE: AttributionCounts = {
  total: 38,
  in_inventory: 23,
  measured_absence: 8,
  unreadable: 7,
  scope_measured: 31,
};

/** The stated target for after the tag-read path lands. Asserted as ARITHMETIC only. */
const TARGET: AttributionCounts = {
  total: 38,
  in_inventory: 30,
  measured_absence: 8,
  unreadable: 0,
  scope_measured: 38,
};

// ───────────────────────── counts: both halves ─────────────────────────

describe('a nullable count', () => {
  it('an UNMEASURED count is an em dash, never 0', () => {
    expect(fmtOpt(null)).toBe(UNMEASURED);
    expect(fmtOpt(undefined)).toBe(UNMEASURED);
    expect(fmtOpt(null)).not.toContain('0');
  });

  it('A MEASURED ZERO SURVIVES and still reads as 0 — the forgotten half', () => {
    // `measured_absence: 0` is the best news this payload can carry (no shadow agent) and
    // `unreadable: 0` means every agent was established. Both must print `0`.
    expect(fmtOpt(0)).toBe('0');
    expect(fmtOpt(0)).not.toBe(UNMEASURED);
  });

  it('distinguishes the two', () => {
    expect(fmtOpt(0)).not.toBe(fmtOpt(null));
  });

  it('the truthiness trap is real', () => {
    const naive = (n: number | null) => n || UNMEASURED;
    expect(naive(0)).toBe(UNMEASURED); // destroyed
    expect(fmtOpt(0)).toBe('0');       // preserved
  });
});

// ───────────────────────── partition ─────────────────────────

describe('the three buckets partition the fleet', () => {
  it('holds on the live payload', () => {
    expect(LIVE.in_inventory! + LIVE.measured_absence! + LIVE.unreadable!).toBe(LIVE.total);
    expect(partitions(LIVE)).toBe(true);
  });

  it('holds on the stated target too, so the target is at least coherent', () => {
    expect(partitions(TARGET)).toBe(true);
    // 23 attributed + 7 unreadable === 30, which is why the target is 30/8/0: those 7
    // already carry the tag and only the READ is missing.
    expect(LIVE.in_inventory! + LIVE.unreadable!).toBe(TARGET.in_inventory);
  });

  it('a mismatch is detected', () => {
    expect(partitions({ ...LIVE, unreadable: 6 })).toBe(false);
  });

  it('is FALSE — never true — when the counts were not measured', () => {
    // THE NULL-ARITHMETIC TRAP: in JS `null + null + null === 0`, so a naive sum would
    // compare `0 === 0` and report a perfect partition over a read that measured nothing.
    const unmeasured: AttributionCounts = {
      total: 0, in_inventory: null, measured_absence: null, unreadable: null,
      scope_measured: null,
    };
    expect(partitions(unmeasured)).toBe(false);
    // Proof the trap is real rather than hypothetical:
    const naive = (c: AttributionCounts) =>
      (c.in_inventory as number) + (c.measured_absence as number) + (c.unreadable as number)
      === c.total;
    expect(naive(unmeasured)).toBe(true); // ...which is why the guard exists
  });

  it('is FALSE when only one count is missing', () => {
    expect(partitions({ ...LIVE, unreadable: null })).toBe(false);
  });
});

// ───────────────────────── completeness: three states ─────────────────────────

describe('completeness is three-valued, not a boolean', () => {
  it('unreadable > 0 is a FLOOR', () => {
    expect(completeness(7)).toBe('floor');
  });

  it('unreadable === 0 is COMPLETE — a measured zero, and the good state', () => {
    expect(completeness(0)).toBe('complete');
  });

  it('unreadable === null is UNKNOWN and must NOT read as complete', () => {
    expect(completeness(null)).toBe('unknown');
    expect(completeness(undefined)).toBe('unknown');
    expect(completeness(null)).not.toBe('complete');
  });

  it('a boolean would merge complete with unknown, which is the bug', () => {
    // `null > 0` is FALSE in JS, so `!(unreadable > 0)` claims completeness for a read
    // that never happened.
    const naive = (u: number | null) => !((u as number) > 0);
    expect(naive(0)).toBe(true);
    expect(naive(null)).toBe(true);     // ...identical, and wrong
    expect(completeness(0)).not.toBe(completeness(null));
  });
});

// ───────────────────────── the denominator ─────────────────────────

describe('shares are taken over scope_measured, not total', () => {
  it('the live unattributed share uses 31, not 38', () => {
    // 8/31 = 25.8%, not 8/38 = 21.1%. Using `total` understates the finding by treating
    // all 7 unreadable agents as attributed.
    expect(share(LIVE.measured_absence, LIVE.scope_measured)).toBe('25.8%');
    expect(share(LIVE.measured_absence, LIVE.total)).toBe('21.1%');
    expect(share(LIVE.measured_absence, LIVE.scope_measured))
      .not.toBe(share(LIVE.measured_absence, LIVE.total));
  });

  it('denominator() returns scope_measured and never falls back to total', () => {
    expect(denominator(LIVE).value).toBe(31);
    // Unmeasured -> null, NOT `total`. Substituting the fleet total would inflate the
    // denominator and deflate the finding: an error in the reassuring direction.
    const d = denominator({ ...LIVE, scope_measured: null });
    expect(d.value).toBeNull();
    expect(d.value).not.toBe(38);
    expect(d.label).toContain('not measured');
  });

  it('an unmeasured numerator or denominator is an em dash', () => {
    expect(share(null, 31)).toBe(UNMEASURED);
    expect(share(8, null)).toBe(UNMEASURED);
  });

  it('a ZERO DENOMINATOR is an em dash, not NaN or Infinity', () => {
    // `0/0` is NaN and `NaN.toFixed(1)` renders the literal string "NaN"; `8/0` is
    // Infinity. Neither belongs on a governance screen and a null check misses both.
    expect(share(0, 0)).toBe(UNMEASURED);
    expect(share(8, 0)).toBe(UNMEASURED);
    expect(share(0, 0)).not.toContain('NaN');
    expect(share(8, 0)).not.toContain('Infinity');
  });

  it('a MEASURED ZERO numerator over a real denominator is 0.0%, not an em dash', () => {
    // The other half: no shadow agents at all is a real, excellent measurement.
    expect(share(0, 31)).toBe('0.0%');
    expect(share(0, 31)).not.toBe(UNMEASURED);
  });

  it('on the target payload, scope_measured equals total so shares are fleet-wide', () => {
    expect(TARGET.scope_measured).toBe(TARGET.total);
    expect(share(TARGET.measured_absence, TARGET.scope_measured)).toBe('21.1%');
  });
});

// ─────────────────── render-level properties, as source gates ───────────────────

describe('the panel renders three buckets and names the third honestly', () => {
  it('has a distinct test anchor per bucket', () => {
    // The anchors are passed as a `testId` prop and forwarded to `data-testid` by
    // `BucketCard`, so both halves are asserted: the three distinct values exist, AND the
    // component actually forwards them. Checking only for the literal
    // `data-testid="bucket-..."` found nothing and the gate was wrong, not the panel.
    for (const id of ['bucket-in-inventory', 'bucket-measured-absence', 'bucket-unreadable']) {
      expect(panelSource, `missing anchor ${id}`).toContain(`testId="${id}"`);
    }
    expect(panelSource).toContain('data-testid={testId}');
  });

  it('states that an unreadable tag is not an absent tag', () => {
    expect(panelSource).toContain('not</span> an absent tag');
  });

  it('labels the measured-absence bucket as THE finding', () => {
    expect(panelSource).toContain('the finding');
  });

  it('renders the denominator statement', () => {
    expect(panelSource).toContain('data-testid="attribution-denominator"');
    expect(panelSource).toContain('FLOORS');
  });

  it('does NOT hard-code the 30/8/0 target anywhere', () => {
    // The surface must render what the backend currently returns. A hard-coded target
    // would show the number someone hoped for and would not move when the backend did.
    for (const literal of ['30 attributed', '= 30', '30 / 8 / 0', '30/8/0']) {
      expect(panelSource).not.toContain(literal);
    }
  });
});

describe('the panel does not fall through to a verdict', () => {
  it('uses `loading && !data`, never bare `loading`', () => {
    expect(panelSource).toContain('loading && !data');
  });

  it('a failed read is neither an empty inventory nor a clean one', () => {
    expect(panelSource).toContain('data-testid="agent-attribution-error"');
    expect(panelSource).toContain('not an empty inventory');
  });

  it('a null use_case_id is read WITH membership, never alone', () => {
    // A null there means two different facts: no tag (a finding) or no readable tag
    // (unknown). The renderer must branch on membership to tell them apart.
    expect(panelSource).toContain("agent.membership === 'measured-absence'");
  });

  it('binds its badge to the payload it describes, and leaves none unwired', () => {
    const tags = openingTags(panelSource, 'LiveDataBadge');
    expect(tags.length).toBeGreaterThanOrEqual(1);
    for (const tag of tags) {
      expect(tag, `unwired badge: ${tag}`).toContain('live={data.live}');
    }
  });
});

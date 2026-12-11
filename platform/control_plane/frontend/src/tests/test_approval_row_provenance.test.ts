/**
 * An approval row must say WHY it exists, and an absent field must not become a finding.
 *
 * WHY THIS EXISTS. `acd77a6c` added a `governed` field whose stated purpose was to make an
 * ungoverned approval "legible to an auditor reading a queue row". `ee7e2fd9` finally
 * persisted it. Until this change nothing RENDERED it: `ApprovalQueueLanding.tsx` showed
 * `via <policy_name>` when a policy matched and **nothing at all** when none did, so a row
 * approved because no rule covered it was visually identical to one awaiting a lookup.
 *
 * THE TRAP THIS FILE GUARDS. Rows written before `ee7e2fd9` carry none of these fields.
 * `undefined` must render as "not recorded", NEVER as `false` — otherwise missing data
 * becomes a governance finding, which is the exact defect class this line of work exists to
 * remove. `not_recorded` is therefore a first-class state with its own slate styling, not a
 * fallthrough.
 *
 * Note the vitest matcher hazard recorded in CLAUDE.md: `not.toBe('x')`, `not.toBeNull()`
 * and `not.toEqual('x')` all PASS on `undefined`, so every negative assertion here is
 * paired with a positive one on the same value.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ROW_PROVENANCE_META,
  rowProvenance,
  type ApprovalRequest,
  type RowProvenance,
} from '../components/approvals/api';

/** A row with no provenance fields at all — the pre-`ee7e2fd9` shape. */
function row(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    request_id: 'req-1',
    resource_kind: 'agent',
    resource_id: 'r-1',
    resource_label: 'Thing',
    action: 'register',
    justification: 'because',
    policy_id: '',
    policy_name: '',
    required_role: 'ADMIN',
    quorum: 1,
    sla_hours: 48,
    requested_by: 'alice@example.com',
    status: 'pending',
    decisions: [],
    created_at: '2026-11-16T00:00:00Z',
    updated_at: '2026-11-16T00:00:00Z',
    expires_at: '2026-11-18T00:00:00Z',
    ...over,
  } as ApprovalRequest;
}

describe('rowProvenance', () => {
  it('reports NOT RECORDED for a row predating the audit fields', () => {
    // The single most important case. A legacy row is evidence of NOTHING, and reading it
    // as `gap_no_rule` would manufacture a governance finding out of missing data.
    expect(rowProvenance(row())).toBe('not_recorded');
  });

  it('reports GOVERNED only when a policy actually matched', () => {
    expect(rowProvenance(row({
      governed: true, policy_evaluated: true, policy_read_ok: true,
      policy_name: 'prod-allow', policy_id: 'pol-1',
    }))).toBe('governed');
  });

  it('reports a GOVERNANCE gap when the store was read and nothing matched', () => {
    expect(rowProvenance(row({
      governed: false, policy_evaluated: true, policy_read_ok: true,
    }))).toBe('gap_no_rule');
  });

  it('reports a WIRING gap when the engine was never consulted', () => {
    // Distinct from the above and the distinction is load-bearing: the first measurement
    // taken with this field would have been MISREAD without it. All 5 historical rows are
    // `model`, which has no `evaluate()` call site, so their empty `policy_id` meant
    // never-consulted rather than no-rule-matched.
    expect(rowProvenance(row({
      governed: false, policy_evaluated: false, policy_read_ok: false,
    }))).toBe('gap_not_evaluated');
  });

  it('reports an UNREADABLE store only when the engine WAS consulted', () => {
    // Ordering: an unreadable store makes `governed` meaningless rather than false, so it
    // must win over `gap_no_rule` -- but NOT over `gap_not_evaluated`. `policy_evaluated`
    // is true here, which is what makes this a real read failure.
    expect(rowProvenance(row({
      governed: false, policy_evaluated: true, policy_read_ok: false,
    }))).toBe('store_unreadable');
  });

  it('does NOT mistake a never-consulted row for an unreadable store', () => {
    // THE ORDERING BUG THIS TEST FOUND, and it was mine. A never-consulted row carries
    // `policy_read_ok: false` too -- not because a store failed, but because the backend
    // computes it as `getattr(None, "policy_read_ok", False)`. With the two checks
    // reversed, every WIRING gap rendered as "policy store unreadable", pointing an
    // operator at a DynamoDB problem that does not exist instead of the missing call site
    // that does.
    //
    // This is the exact shape the backend writes for `verdict=None`: all three false.
    const neverConsulted = row({
      governed: false, policy_evaluated: false, policy_read_ok: false,
    });
    expect(rowProvenance(neverConsulted)).toBe('gap_not_evaluated');
    expect(rowProvenance(neverConsulted)).not.toBe('store_unreadable');
    // And the real read-failure shape still reports as one, so the pair is failable.
    expect(rowProvenance(row({
      governed: false, policy_evaluated: true, policy_read_ok: false,
    }))).toBe('store_unreadable');
  });

  it('does NOT let a partially-populated row fall through to a gap', () => {
    // Only `policy_read_ok` present, and it is true: the store answered but we know
    // nothing about matching. Must not claim a gap.
    const got = rowProvenance(row({ policy_read_ok: true }));
    expect(got).toBe('not_recorded');
    // Paired positive assertion, per the blind-matcher rule.
    expect(typeof got).toBe('string');
  });

  it.each([
    ['policy_evaluated only', { policy_evaluated: false } as Partial<ApprovalRequest>,
      'gap_not_evaluated'],
    ['policy_read_ok only', { policy_read_ok: false } as Partial<ApprovalRequest>,
      'store_unreadable'],
    ['governed only', { governed: true } as Partial<ApprovalRequest>, 'governed'],
  ])('detects a row carrying ONLY %s', (_label, fields, expected) => {
    // THE HOLE A MUTATION FOUND: narrowing `hasAny` to `r.governed !== undefined` alone
    // SURVIVED the whole file, because every other fixture sets all three fields together
    // so the branch was never crossed. A row with only `policy_evaluated` would then have
    // reported `not_recorded` -- silently downgrading a real WIRING gap to "nothing was
    // recorded", which is the fail-quiet direction.
    //
    // Each case here supplies exactly ONE field, so every disjunct in `hasAny` is
    // individually load-bearing.
    expect(rowProvenance(row(fields))).toBe(expected);
  });

  it('treats governed:false as a REAL measured negative, not as missing', () => {
    // The pair that makes the `not_recorded` test above failable: `false` and `undefined`
    // must produce different verdicts. A derive that collapsed them would pass the legacy
    // test and silently hide every real gap.
    expect(rowProvenance(row({ governed: false, policy_evaluated: true })))
      .not.toBe(rowProvenance(row()));
    expect(rowProvenance(row({ governed: false, policy_evaluated: true }))).toBe('gap_no_rule');
    expect(rowProvenance(row())).toBe('not_recorded');
  });
});

describe('ROW_PROVENANCE_META', () => {
  it('covers every verdict the derive can return', () => {
    const all: RowProvenance[] = [
      'governed', 'gap_no_rule', 'gap_not_evaluated', 'store_unreadable', 'not_recorded',
    ];
    for (const v of all) {
      expect(ROW_PROVENANCE_META[v], v).toBeTruthy();
      expect(ROW_PROVENANCE_META[v].label.length).toBeGreaterThan(3);
      // The detail must say what the state MEANS, not restate the label.
      expect(ROW_PROVENANCE_META[v].detail.length).toBeGreaterThan(40);
    }
    // Total: the Record's own keys must be exactly these five, so a new verdict cannot be
    // added to the union without a label appearing here.
    expect(Object.keys(ROW_PROVENANCE_META).sort()).toEqual([...all].sort());
  });

  it('styles both GAP states AMBER and not_recorded SLATE', () => {
    // Green would read as "cleared", slate as "nothing to see". A live coverage gap is
    // neither -- the same argument `modelApprovalDerive.ts` makes for its own verdicts.
    expect(ROW_PROVENANCE_META.gap_no_rule.cls).toContain('amber');
    expect(ROW_PROVENANCE_META.gap_not_evaluated.cls).toContain('amber');
    expect(ROW_PROVENANCE_META.governed.cls).toContain('violet');
    // An unknown is not a finding in either direction.
    expect(ROW_PROVENANCE_META.not_recorded.cls).toContain('slate');
    expect(ROW_PROVENANCE_META.store_unreadable.cls).toContain('slate');
    // And no gap state may be green.
    for (const v of ['gap_no_rule', 'gap_not_evaluated'] as RowProvenance[]) {
      expect(ROW_PROVENANCE_META[v].cls).not.toContain('emerald');
      expect(ROW_PROVENANCE_META[v].cls).not.toContain('green');
    }
  });
});

describe('the queue renders it UNCONDITIONALLY', () => {
  const SRC = readFileSync(
    join(__dirname, '..', 'components', 'approvals', 'ApprovalQueueLanding.tsx'),
    'utf-8',
  );
  const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('calls the derive and renders a chip for every row', () => {
    expect(CODE).toContain('rowProvenance(r)');
    expect(CODE).toContain('ROW_PROVENANCE_META[prov]');
  });

  it('renders the chip UNCONDITIONALLY, not behind any policy_name guard', () => {
    // THE ORIGINAL DEFECT: `{r.policy_name && <div>via ...</div>}` rendered NOTHING when no
    // policy matched, so the ungoverned case was silence. A conditional chip reproduces it
    // in a new place -- the absence of a badge is precisely what an auditor cannot
    // interpret.
    //
    // ASSERTED AS A POSITIVE ON THE WHOLE CONSTRUCT, not as `not.toContain` of the old
    // text. My first version was `not.toContain('{r.policy_name && <div')` and a mutation
    // SURVIVED it by re-introducing the guard in a different shape
    // (`{r.policy_name && (() => {`). Pinning the exact string I had deleted tested my
    // memory of the old code, not the property.
    expect(CODE).toMatch(/\{\(\(\) => \{\s*const prov = rowProvenance\(r\);/);
    // Belt, and the cardinality here is TWO, not one -- the governed-arm guard and the
    // display inside it. My first attempt pinned 1 and went red on correct code, which is
    // the "a cardinality pin of 4 was the wrong fix where 2 of the 4 matches render"
    // lesson in a new place. Pin the real number AND the real property.
    const nameUses = CODE.match(/r\.policy_name/g) ?? [];
    expect(nameUses).toHaveLength(2);
    expect(CODE).toContain("prov === 'governed' && r.policy_name");
    // THE PROPERTY THAT ACTUALLY MATTERS: no use of `r.policy_name` may PRECEDE the
    // derive, because a preceding use is a guard around the chip. A later one is inside
    // the governed arm and is fine. This is what the mutation re-introducing
    // `{r.policy_name && (() => {` violates, and what a text pin of the old line missed.
    expect(CODE.indexOf('r.policy_name')).toBeGreaterThan(CODE.indexOf('rowProvenance(r)'));
  });

  it('keeps the superseded claim quoted, after its correction', () => {
    // For a claim that lives in a COMMENT, assert on ORDER -- `codeOnly` strips the comment
    // and the claim alike, so a `not.toContain` over it can never fail.
    const marker = SRC.indexOf('WHY THIS ROW EXISTS');
    const stale = SRC.indexOf('rendered nothing at all');
    expect(marker).toBeGreaterThan(-1);
    expect(stale).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(stale);
  });
});

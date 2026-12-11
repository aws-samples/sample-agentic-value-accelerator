/**
 * Honesty gates for the use-case TIER panel and the use-case EVIDENCE panel.
 *
 * Both surfaces publish a claim that is easy to make falsely and expensive to make falsely:
 * a risk tier without saying which rule produced it, and an evidence gap without saying who
 * can close it. Every property below defends one of those.
 *
 * ── GATE STYLE, AND THE TWO WAYS A GATE HERE HAS DIED BEFORE ─────────────────────────────
 * These are text assertions over component source, which is this module's established style
 * (see `test_use_case_portfolio_honesty` and `test_ops_hub_defect_gates`). Two recorded
 * failure modes shape how they are written:
 *
 *   1. A POSITIVE assertion over RAW source is satisfied by the comment that describes the
 *      line - `toContain('apply: true')` once passed over a call mutated to `apply: false`,
 *      because the docblock said "the only call that passes `apply: true`". So every
 *      positive assertion here runs over `codeOnly(...)`.
 *   2. A PRESENCE assertion is satisfied by a SIBLING occurrence of the same string. The
 *      sharpest instance in this repo: `toContain('__ungoverned__')` survived replacing
 *      `s ?? '__ungoverned__'` with `s ?? 'Ideation'`, because the string still appeared in
 *      a `.get('__ungoverned__')` a few lines later. So the gates below either COUNT the
 *      matches or assert the whole construct, never a fragment that a neighbour also holds.
 *
 * And for a claim that lives in a COMMENT, the only assertion that can fail is an ORDER
 * comparison: `codeOnly` strips comments, so a `not.toContain` over it can never go red,
 * while the raw-source form is red for quoting what it supersedes. See the mount-order gate.
 *
 * ── THE FIELD NAMES ARE PINNED AGAINST THE SERVER'S OWN, NOT AGAINST A DOCSTRING ─────────
 * The Approvals list in this same module shipped with every row blank: the client declared
 * `requirement_id` / `requirement` / `unmeasurable_reason` while the server sends `id` /
 * `name` / `reason`. TypeScript could not catch it, because both sides are hand-written and
 * each agreed with itself. The field sets below were read out of
 * `backend/src/models/govern_use_case_tiering.py` and `govern_use_case_evidence.py` via
 * `model_fields`, and cross-checked against live responses from
 * `GET /api/v1/govern/use-case-portfolio/{id}/tier`, `/tiering/methodology`,
 * `/{id}/evidence` and `/evidence/taxonomy` on 2026-11-25. They are pinned as EXACT SETS,
 * so a typo, a rename or a dropped field is a red test rather than a blank row.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

/** Strips block and line comments, so a positive assertion cannot be met by prose. */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const DIR = join(__dirname, '..', 'components', 'govern', 'portfolio');
const raw = (f: string) => readFileSync(join(DIR, f), 'utf8');

const TIER_RAW = raw('UseCaseTierPanel.tsx');
const EVID_RAW = raw('UseCaseEvidencePanel.tsx');
const DETAIL_RAW = raw('UseCaseDetail.tsx');

const TIER = codeOnly(TIER_RAW);
const EVID = codeOnly(EVID_RAW);
const DETAIL = codeOnly(DETAIL_RAW);

const CLIENT_RAW = readFileSync(join(__dirname, '..', 'api', 'client.ts'), 'utf8');

/** How many times `needle` occurs. Counting is the defence a `toContain` cannot give. */
function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

/**
 * The declared field names of one exported interface, in declaration order.
 *
 * Reads the brace body only and strips comments first, so the long docblocks above these
 * interfaces - which name the WRONG field names on purpose, as a warning - cannot be
 * mistaken for declarations.
 */
function interfaceFields(src: string, name: string): string[] {
  const start = src.indexOf(`export interface ${name} {`);
  if (start < 0) throw new Error(`no exported interface ${name} in client.ts`);
  const end = src.indexOf('\n}', start);
  if (end < 0) throw new Error(`unterminated interface ${name}`);
  const body = codeOnly(src.slice(start, end));
  return [...body.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]);
}

/**
 * The `{ ... }` body of a top-level `const NAME: ... = { ... };` object literal.
 *
 * Anchored on `= {`, NOT on the first `{` after the name. `STATUS` is annotated
 * `Record<UseCaseEvidenceStatus, { icon: …; rowCls: … }>`, whose type literal opens a brace
 * first - and slicing from there made a key scan return `icon`, `label` and `meaning` as if
 * they were states. That bug inflated a three-key assertion to six and was found only by
 * running it; a looser matcher would have passed and the gate would have proved nothing.
 */
function objectLiteral(src: string, name: string): string {
  const start = src.indexOf(`const ${name}`);
  if (start < 0) throw new Error(`no const ${name}`);
  const open = src.indexOf('= {', start);
  if (open < 0) throw new Error(`no assignment literal for ${name}`);
  const end = src.indexOf('\n};', open);
  if (end < 0) throw new Error(`unterminated literal ${name}`);
  return src.slice(open + 2, end);
}

// ═════════════════════════════════════════════════════════════════════════════════════════
// The wire contract: the client's field names are the server's field names
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('the client declares the field names the server actually sends', () => {
  // EXACT SETS, not supersets. A `toContain`-style check would pass over a client that
  // declared `requirement_id` beside `id` - which is precisely how the Approvals list
  // rendered blank while every type-check stayed green.
  const EXPECTED: Record<string, string[]> = {
    UseCaseTierResponse: [
      'use_case_id', 'recorded', 'recorded_tier', 'approved', 'computed', 'computed_tier',
      'delta', 'methodology', 'live', 'source', 'note',
    ],
    UseCaseComputedTier: [
      'tier', 'tier_label', 'determined_by', 'max_factor_score', 'driving_factors',
      'scored_count', 'unscored_factors', 'provisional', 'tier_4_predicate', 'rule_note',
      'controls',
    ],
    UseCaseTierDelta: [
      'agree', 'recorded_tier', 'computed_tier', 'factor_set_changed_since_signing', 'reason',
    ],
    UseCaseTierRecord: [
      'use_case_id', 'tier', 'tier_label', 'factor_scores', 'approver', 'recorded_at',
      'recorded_by', 'rationale', 'determined_by', 'provisional', 'unscored_factors',
      'factor_set_fingerprint', 'factor_set_status',
    ],
    // THE UNSIGNED PROPOSAL. Pinned as an exact set for the same reason as the record, plus
    // one of its own: the single most consequential property of this model is a field it
    // does NOT have. See the dedicated assertion below.
    UseCaseTierProposal: [
      'use_case_id', 'tier', 'tier_label', 'factor_scores', 'proposed_at', 'proposed_by',
      'rationale', 'determined_by', 'provisional', 'unscored_factors',
      'factor_set_fingerprint', 'factor_set_status', 'proposed_from',
    ],
    Tier4ConditionResult: [
      'factor_id', 'factor_name', 'condition', 'qualifying_score', 'score', 'met',
    ],
    TierControlSet: [
      'tier', 'tier_label', 'approver', 'oversight', 'revalidation', 'policies', 'testing',
      'policies_added_at_this_tier', 'testing_added_at_this_tier', 'calibration_examples',
      'cumulative_dimensions',
    ],
    TierFactorSetProvenance: [
      'status', 'confirmed_by_operator', 'factor_count', 'factor_set_fingerprint',
      'confirmed', 'not_confirmed', 'factors_considered_and_not_seeded',
      'calibration_invitation',
    ],
    UseCaseEvidenceItem: [
      'id', 'domain', 'name', 'description', 'status', 'gap_kind', 'reason', 'scope',
      'provenance', 'collector', 'provenance_label', 'source', 'observed', 'expectation',
      'expectation_reason', 'first_expected_at', 'narrowed_from',
    ],
    UseCaseEvidenceDomain: [
      'domain', 'clauses', 'definition', 'items', 'collected_count', 'collectable_count',
      'not_collectable_count', 'total_count', 'expected_count', 'not_expected_yet_count',
      'expectation_unknown_count', 'gap_count', 'platform_gap_count', 'coverage_note',
    ],
    UseCaseEvidenceResponse: [
      'use_case_id', 'name', 'current_stage', 'band', 'evidence_expected_at_stage',
      'no_evidence_expected_reason', 'domains', 'collected_count', 'collectable_count',
      'not_collectable_count', 'total_count', 'gap_count', 'platform_gap_count',
      'content_sha256', 'live', 'source', 'note',
    ],
    EvidenceTaxonomySignal: [
      'id', 'name', 'description', 'first_expected_at', 'scope', 'collectable_in_principle',
      'source', 'provenance', 'collector', 'provenance_label', 'needs_live_signals',
      'gap_reason', 'narrowed_from',
    ],
  };

  for (const [name, fields] of Object.entries(EXPECTED)) {
    it(`${name} matches the server model exactly`, () => {
      expect(interfaceFields(CLIENT_RAW, name)).toEqual(fields);
    });
  }

  it('the evidence item carries `reason`, and `gap_reason` belongs only to the taxonomy', () => {
    // THE TWO ARE DIFFERENT FIELDS ON DIFFERENT MODELS, and swapping them is the exact
    // Approvals defect in a new costume: the per-use-case item's explanation is `reason`,
    // the platform catalog's is `gap_reason`. Either name on the wrong model renders blank.
    expect(interfaceFields(CLIENT_RAW, 'UseCaseEvidenceItem')).toContain('reason');
    expect(interfaceFields(CLIENT_RAW, 'UseCaseEvidenceItem')).not.toContain('gap_reason');
    expect(interfaceFields(CLIENT_RAW, 'EvidenceTaxonomySignal')).toContain('gap_reason');
    expect(interfaceFields(CLIENT_RAW, 'EvidenceTaxonomySignal')).not.toContain('reason');
  });

  it('the recording body declares no tier under any of the five refused names', () => {
    // The server refuses `tier` / `risk_tier` / `tier_label` / `computed_tier` /
    // `recorded_tier` by NAME with a 422. Declaring any of them here would make every
    // submission a 422 - so the type is the first of the two guards, and this is its gate.
    const fields = interfaceFields(CLIENT_RAW, 'TierAssignmentRequest');
    expect(fields).toEqual(['factor_scores', 'approver', 'rationale', 'actor']);
    for (const refused of ['tier', 'risk_tier', 'tier_label', 'computed_tier', 'recorded_tier']) {
      expect(fields).not.toContain(refused);
    }
  });

  it('the proposal body declares NO approver, which is the whole distinction', () => {
    // A proposal cannot carry an approver: the server refuses one by name with a 422 rather
    // than dropping it silently. `UseCaseTierProposal` carries `proposed_by` - who SCORED
    // it - and the signed `UseCaseTierRecord` is the only model with `approver`. Asserted in
    // BOTH directions, because the defect that matters is the day somebody "helpfully" adds
    // an approver to the proposal so the two models look alike.
    expect(interfaceFields(CLIENT_RAW, 'TierProposalRequest'))
      .toEqual(['factor_scores', 'rationale', 'actor']);
    const proposal = interfaceFields(CLIENT_RAW, 'UseCaseTierProposal');
    expect(proposal).toContain('proposed_by');
    for (const signed of ['approver', 'approved_by', 'signed_by', 'recorded_by']) {
      expect(proposal).not.toContain(signed);
    }
    expect(interfaceFields(CLIENT_RAW, 'UseCaseTierRecord')).toContain('approver');
  });

  it('both panels reach their endpoints through the client, at the paths the server serves', () => {
    const client = codeOnly(CLIENT_RAW);
    expect(client).toContain('"/api/v1/govern/use-case-portfolio/tiering/methodology"');
    expect(client).toContain('"/api/v1/govern/use-case-portfolio/evidence/taxonomy"');
    expect(client).toContain('/api/v1/govern/use-case-portfolio/${useCaseId}/tier');
    expect(client).toContain('/api/v1/govern/use-case-portfolio/${useCaseId}/evidence');
    // The tier path is used TWICE - a GET and the POST - and one `toContain` is satisfied
    // by either, so the write is counted rather than assumed.
    //
    // ANCHORED ON THE CLOSING BACKTICK, because `/tier` is a PREFIX of `/tier/proposal`. A
    // plain substring count said 2 until the proposal endpoints landed and then said 4,
    // which is the gate going red for a reason that has nothing to do with the property it
    // defends - the GET and the POST are still exactly one each. Both paths are counted so
    // that neither pair can grow unnoticed.
    const tierPathUses = [...client.matchAll(/use-case-portfolio\/\$\{useCaseId\}\/tier`/g)];
    expect(tierPathUses).toHaveLength(2);
    const proposalPathUses =
      [...client.matchAll(/use-case-portfolio\/\$\{useCaseId\}\/tier\/proposal`/g)];
    expect(proposalPathUses).toHaveLength(2);
    expect(client).toContain('client.post<UseCaseTierResponse>(');
    expect(client).toContain('client.get<UseCaseTierProposal | null>(');
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// The tier panel
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('a null tier never renders as Tier 1', () => {
  it('both tier chips are reached only through an explicit null branch', () => {
    expect(TIER).toContain('{tier.recorded_tier === null ? (');
    expect(TIER).toContain('{computed.tier === null ? (');
    expect(TIER).toContain('TIER_TONE[tier.recorded_tier]');
    expect(TIER).toContain('TIER_TONE[computed.tier]');
    // CARDINALITY. The tone table is indexed exactly twice - once per chip - and both
    // indexings sit inside a null branch. A third would be a chip rendered outside one,
    // which a presence check could not see.
    expect(count(TIER, 'TIER_TONE[')).toBe(2);
  });

  it('no default, coalesce or fall back to the axis head anywhere', () => {
    expect(TIER).not.toMatch(/\btier\b[\w.]*\s*(\?\?|\|\|)\s*1\b/);
    expect(TIER).not.toMatch(/recorded_tier\s*(\?\?|\|\|)/);
    expect(TIER).not.toMatch(/computed\.tier\s*(\?\?|\|\|)/);
    expect(TIER).not.toMatch(/TIER_TONE\[[^\]]*(\?\?|\|\|)/);
  });

  it('an unscored form is described as unscored rather than given a tier', () => {
    expect(TIER).toContain('Nobody has signed a tier for this use case');
    expect(TIER).toContain('factors scored');
    // The tone table is TOTAL over the four real tiers and holds no entry for a null.
    const tones = objectLiteral(TIER, 'TIER_TONE');
    expect([...tones.matchAll(/^\s{2}(\d):/gm)].map((m) => m[1])).toEqual(['1', '2', '3', '4']);
  });
});

describe('which rule produced the tier is a headline, not a footnote', () => {
  it('the rule label map is total over the three values the server emits', () => {
    // `compute_tier` sets exactly these three, at
    // `backend/src/models/govern_use_case_tiering.py:988/997/1007`. A fourth value added
    // server-side must land here rather than rendering as a blank label.
    const keys = [...objectLiteral(TIER, 'RULE_LABEL').matchAll(/^\s{2}'?([a-z0-9-]+)'?:/gm)]
      .map((m) => m[1]);
    expect(keys.sort()).toEqual(['max-of-factors', 'tier-4-predicate', 'unscored']);
  });

  it('the rule, its reason and the server note are all rendered', () => {
    expect(TIER).toContain('const rule = RULE_LABEL[computed.determined_by];');
    expect(TIER).toContain('{rule?.headline ?? `Rule not recognised: ${computed.determined_by}`}');
    expect(TIER).toContain('{computed.rule_note}');
    // The driving factors are named, and named by NAME rather than by factor id.
    expect(TIER).toContain('{computed.driving_factors.map(factorName).join(\', \')}');
  });

  it('the max rule is described as a max, and the Tier 4 rule as a predicate', () => {
    const labels = objectLiteral(TIER, 'RULE_LABEL');
    expect(labels).toMatch(/A MAX over the scored factors, not a mean/);
    expect(labels).toMatch(/tops off|tops out/);
    expect(labels).toMatch(/A qualifying predicate rather than a score/);
    // AND NOT THE INVERSION. A threshold framing for Tier 4 is the single wrong sentence
    // this panel exists to prevent, so it is excluded over `codeOnly` where it would render.
    expect(labels).not.toMatch(/Tier 4 threshold|score threshold of|cutoff on the max/i);
  });
});

describe('the Tier 4 predicate is three-valued, and unscored is not a failure', () => {
  it('a null condition renders as neither met nor ruled out', () => {
    expect(TIER).toContain("name={c.met === null ? 'minus-circle' : c.met ? 'check-circle' : 'x-circle'}");
    expect(TIER).toContain('Unscored, so this condition is neither met nor ruled out');
    // `met === null` is tested in three places - icon, tone and sentence - and all three
    // must branch, or one renders a measured verdict beside two honest ones.
    expect(count(TIER, 'c.met === null')).toBe(3);
  });

  it('UNDETERMINED is checked before QUALIFIES, so it cannot be overwritten', () => {
    expect(TIER).toContain('UNDETERMINED — Tier 4 is still reachable.');
    expect(TIER).toContain('QUALIFIES — this use case is Tier 4.');
    expect(TIER).toContain('Ruled out — a condition was measured and does not hold.');
    // ORDER. `undetermined` must be the first test: a use case with an unscored condition
    // has `qualifies: false`, so testing `qualifies` first would print "ruled out" for
    // something nobody ruled out.
    //
    // THE FIRST VERSION OF THIS GATE WAS UNFAILABLE, AND ONLY MUTATION FOUND IT. It did
    // `TIER.slice(TIER.indexOf('result.undetermined'))` and then compared indices WITHIN
    // that slice - where the needle it sliced on sits at 0 by construction, so the
    // assertion was `0 < n` and could not go red. Swapping the two conjuncts in the source
    // passed 80/80. Two fixes, because each catches what the other misses:
    //   1. ABSOLUTE first-occurrence indices, which catch a swap in the FIRST ternary.
    //   2. Both whole ternaries pinned, which catch a swap in either one - the index
    //      comparison alone is blind to a swap in the second, since the first still
    //      orders correctly.
    expect(TIER.indexOf('result.undetermined')).toBeLessThan(TIER.indexOf('result.qualifies'));
    expect(TIER).toContain(
      "          result.undetermined\n"
      + "            ? 'border-slate-200 text-slate-600'\n"
      + "            : result.qualifies\n",
    );
    expect(TIER).toContain(
      "          {result.undetermined\n"
      + "            ? 'UNDETERMINED — Tier 4 is still reachable.'\n"
      + "            : result.qualifies\n",
    );
  });

  it('a predicate condition holding is toned as risk, not as a pass', () => {
    // A green tick on "acts on money" would read as a control satisfied. The condition
    // holding is what PUSHES a use case to Tier 4, so it is rose and the negative is
    // emerald - inverted relative to every other check on this surface, deliberately.
    expect(TIER).toContain("c.met === null ? 'text-slate-400' : c.met ? 'text-rose-600' : 'text-emerald-600'");
  });
});

describe('policies and testing are cumulative, and the source table mark is not reproduced', () => {
  it('inherited and added items are split on introduced_at_tier', () => {
    expect(TIER).toContain('const inherited = items.filter(i => i.introduced_at_tier < tier);');
    expect(TIER).toContain('const added = items.filter(i => i.introduced_at_tier === tier);');
  });

  it('each item says WHICH tier it came in at, so the two groups are not merely styled', () => {
    expect(TIER).toContain('new at Tier {i.introduced_at_tier}');
    expect(TIER).toContain('inherited from Tier {i.introduced_at_tier}');
    // Both chips interpolate the field. A static "inherited" label would survive a
    // presence check while losing the only fact a reader needs.
    expect(count(TIER, '{i.introduced_at_tier}')).toBe(2);
  });

  it('no leading plus sign is rendered, in text or as an icon', () => {
    // The source table writes additions with a leading plus. Reproduced on a per-tier
    // panel it reads as part of the control's name, and it cannot say which tier an
    // inherited item came in at - which is the fact `introduced_at_tier` carries.
    expect(TIER).not.toMatch(/\{'\+'\}|\{"\+"\}|'\+ '|"\+ "|>\s*\+\s*\{i\.item\}/);
    expect(TIER).not.toContain('name="plus"');
    expect(TIER).not.toContain("name='plus'");
    expect(TIER).not.toMatch(/`\+\s*\$\{i\.item\}`/);
  });

  it('the three replacing dimensions are labelled as replacing and the two adding as adding', () => {
    expect(count(TIER, '<Replaced')).toBe(3);
    expect(count(TIER, '<CumulativeList')).toBe(2);
    expect(TIER).toContain('Replaces, not adds.');
    expect(TIER).toContain('— cumulative');
    // The dimension notes come from the server's own `control_dimensions`, never from a
    // local table of which ones accumulate.
    expect(TIER).toContain('methodology.control_dimensions.find(d => d.dimension === name)');
  });

  it('the two published statements of what this tier adds are reconciled, not trusted', () => {
    // The server publishes the additions twice - as `*_added_at_this_tier` strings and via
    // `introduced_at_tier`. If they disagree one is wrong, and the reader should not have
    // to guess which.
    expect(TIER).toContain('added.length !== addedHere.length');
    expect(TIER).toContain('these do not reconcile, so one of the two is wrong');
  });

  it('no control set is published when there is no tier', () => {
    expect(TIER).toContain('{computed.controls === null ? (');
    expect(TIER).toContain('Publishing the Tier 1 column here would hand this use case the lightest control');
  });
});

describe('provisional means FLOOR, and the missing factors are named', () => {
  it('the floor claim and the unscored factor names are both rendered', () => {
    expect(TIER).toContain('PROVISIONAL — this tier is a FLOOR, not a measurement');
    expect(TIER).toContain('An unscored factor is NOT a zero');
    expect(TIER).toContain('{computed.unscored_factors.map(id => (');
    expect(TIER).toContain('{factorName(id)}');
  });

  it('the factor names come from the methodology, never from the ids', () => {
    expect(TIER).toContain('for (const f of methodology?.factors ?? []) map.set(f.id, f.name);');
    // The fall back to the id is explicit and is the LAST resort, not the default path.
    expect(TIER).toContain('map.get(id) ?? id');
  });

  it('the provisional block is gated on the read, so a failed read is not a work list', () => {
    expect(TIER).toContain('{computed.provisional && tierWasRead && (');
  });
});

describe('`live` is about the read, and a badge does not stop a count asserting a fact', () => {
  it('the panel consults live outside the badge prop', () => {
    expect(TIER).toContain('const tierWasRead = tier.live;');
    const total = (TIER_RAW.match(/\.live\b/g) ?? []).length;
    const badgeProp = (TIER_RAW.match(/\blive=\{[^}]*\.live\b[^}]*\}/g) ?? []).length;
    expect(badgeProp).toBe(1);
    expect(total).toBeGreaterThan(badgeProp);
  });

  it('a failed store read withholds the scored count rather than publishing a zero', () => {
    expect(TIER).toContain('the store did not answer, so how many factors have been scored is unknown rather than zero');
    expect(TIER).toContain("const storeUnreadable = tier.source === 'unavailable';");
    expect(TIER).toContain('The tier store could not be read, so this use');
    // UNKNOWN AND UN-TIERED ARE DIFFERENT ANSWERS, and the panel says so in the arm where
    // the mistake would be made.
    expect(TIER).toContain('That is not the same as un-tiered');
  });

  it('a malformed anchor is reported as no-lookup-attempted, not as not-found', () => {
    expect(TIER).toContain("const invalidId = tier.source === 'invalid-id';");
  });
});

describe('recorded and computed are two fields, and the delta is shown with them', () => {
  it('both tiers and the delta reason are rendered', () => {
    expect(TIER).toContain('Recorded — signed');
    expect(TIER).toContain("Computed — today's rules");
    expect(TIER).toContain('{tier.delta.reason}');
    expect(TIER).toContain('{tier.delta.recorded_tier === null ?');
    expect(TIER).toContain('{tier.delta.computed_tier === null ?');
  });

  it('agreement is three-valued: null is "nothing to compare", not "they disagree"', () => {
    expect(TIER).toMatch(/tier\.delta\.agree === null\s*\?\s*'nothing to compare'/);
    expect(TIER).toMatch(/tier\.delta\.agree \? 'they agree' : 'they disagree'/);
    expect(TIER).not.toMatch(/delta\.agree\s*(\?\?|\|\|)\s*(true|false)/);
  });

  it('factor_set_changed_since_signing is rendered, both ways, and only where a signature exists', () => {
    expect(count(TIER, 'tier.delta.factor_set_changed_since_signing')).toBe(1);
    expect(TIER).toContain('has been RECALIBRATED since this was signed');
    expect(TIER).toContain('The factor set has not changed since this was signed');
    // GUARDED. "The factor set has not changed since signing" is a claim ABOUT a signature,
    // so rendering it where none exists asserts an approval nobody gave. The guard must
    // open before the field is read.
    expect(TIER).toContain('{tier.recorded !== null && (');
    expect(TIER.indexOf('{tier.recorded !== null && ('))
      .toBeLessThan(TIER.indexOf('tier.delta.factor_set_changed_since_signing'));
  });
});

describe('the factor set is provisional and the verbatim/inferred split is derived', () => {
  it('the provisional status is rendered from the response, not asserted locally', () => {
    expect(TIER).toContain('{p.confirmed_by_operator');
    expect(TIER).toContain('`The factor set is ${p.status}`');
    expect(TIER).toContain('{p.factor_set_fingerprint}');
  });

  it('three verbatim and seven inferred are COUNTED, never typed as literals', () => {
    expect(TIER).toContain('const verbatim = methodology.factors.filter(f => f.tier_4_component);');
    expect(TIER).toContain('const inferred = methodology.factors.filter(f => !f.tier_4_component);');
    expect(TIER).toContain('{verbatim.length} of {p.factor_count} factors are verbatim');
    expect(TIER).toContain('the other {inferred.length} were inferred');
    // A hard-coded count rots the moment a factor moves between the groups.
    expect(TIER).not.toMatch(/\b(?:3|three) of (?:10|ten) factors are verbatim/i);
    expect(TIER).not.toMatch(/the other (?:7|seven) (?:were|are) inferred/i);
  });

  it('what is NOT confirmed is rendered beside what is, not folded into it', () => {
    expect(TIER).toContain('{p.confirmed.map(c => (');
    expect(TIER).toContain('{p.not_confirmed.map(c => (');
    expect(TIER).toContain('NOT confirmed ({p.not_confirmed.length})');
    expect(TIER).toContain('{p.factors_considered_and_not_seeded.map(c => (');
    expect(TIER).toContain('a starting point, not signed methodology');
  });
});

describe('the recording form derives the tier server-side and is role-gated', () => {
  it('the body is annotated with the request type, which is what makes a tier field impossible', () => {
    expect(TIER).toContain('const body: TierAssignmentRequest = {');
    expect(TIER).toContain('factor_scores: scores,');
    expect(TIER).toContain('approver: approver.trim(),');
    // No tier under any name, anywhere in the form's own code. Scoped to the form, because
    // `setTier` at module scope is the SETTER FOR THE FETCHED RESPONSE - a legitimate name
    // that a file-wide pattern flags, and flagging it would have been exactly the
    // false-positive this repo records as the worst kind of gate defect.
    const form = TIER.slice(TIER.indexOf('function TierRecordingForm('));
    expect(form.length).toBeGreaterThan(500);
    expect(form).not.toMatch(/\b(?:risk_tier|tier_label|recorded_tier|computed_tier)\s*:/);
    expect(form).not.toMatch(/selectedTier\b|chosenTier\b|setChosenTier\b|tierInput\b/);
    expect(form).not.toMatch(/useState[^;]*\btier\b[^;]*=\s*useState/);
  });

  it('the only selects in the form are the ten factor scores', () => {
    // CARDINALITY, because a hand-added tier picker would be a second `<select>` that a
    // presence assertion about the factor map could not see.
    expect(count(TIER, '<select')).toBe(1);
    expect(TIER).toContain('{factors.map(f => (');
    expect(TIER).toContain('{f.scale.map(lv => (');
  });

  it('an empty selection is null, never the bottom of the scale', () => {
    expect(TIER).toContain("[f.id]: e.target.value === '' ? null : Number(e.target.value),");
    expect(TIER).toContain('<option value="">not scored</option>');
    expect(TIER).not.toMatch(/scores\[f\.id\]\s*\?\?\s*(?:1|scale\.min)/);
    expect(TIER).not.toMatch(/useState<Record<string, number \| null>>\(\{\s*\w/);
  });

  it('the gate is built at OPERATOR and passed to the child WHOLE', () => {
    expect(TIER).toContain("const gate = roleGate(roleLevel, 'OPERATOR', 'Recording a risk tier');");
    expect(count(TIER, 'roleGate(')).toBe(1);
    // THE WHOLE OBJECT. A derived boolean satisfies an RBAC census while the blocker
    // sentence - the only thing that tells a read-only user why the control is dead -
    // never reaches the component that renders it.
    expect(TIER).toContain('gate={gate}');
    expect(TIER).toContain('gate: RoleGate;');
    expect(TIER).not.toMatch(/gate=\{gate\.allowed\}|allowed=\{gate\.allowed\}|gate=\{!?\w*gate\.\w+\}/);
    expect(TIER).not.toMatch(/gate:\s*boolean/);
  });

  it('the gate feeds every control in the form, and the blocker sentence is rendered', () => {
    // CARDINALITY over the four controls the form owns: the factor select, the approver
    // input, the rationale input and the submit button. One `toContain` is satisfied by
    // any single one of them.
    expect(count(TIER, 'disabled={!gate.allowed')).toBe(4);
    expect(TIER).toContain('{gate.reason}');
    expect(TIER).toContain('{!gate.allowed && gate.reason && (');
  });

  it('the write goes through the client method, in the same file that grades the role', () => {
    expect(TIER).toContain('await useCasePortfolioApi.recordTier(useCaseId, body);');
    expect(count(TIER, 'recordTier(')).toBe(1);
  });

  it('a non-durable write is reported as non-durable rather than as success', () => {
    // `source: "memory"` means the tier table refused the write and the record lives in
    // one process. Reporting that as "recorded" would present a lost record as evidence
    // of an approval.
    expect(TIER).toContain("res.source === 'memory'");
    expect(TIER).toContain('NOT PERSISTED');
  });

  it('a partial scoring is offered rather than refused', () => {
    expect(TIER).toContain('Score what you can and leave the rest unscored');
    // The submit is enabled on the approver alone - NOT on all ten factors being scored.
    expect(TIER).toContain('disabled={!gate.allowed || submitting || !approver.trim()}');
    expect(TIER).not.toMatch(/scoredCount\s*(?:<|!==|<=)\s*(?:10|factors\.length)[^)]*\)\s*\|\|/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// The unsigned proposal: pre-filling without signing
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('an unsigned proposal is read, and it is never rendered as an assignment', () => {
  it('the proposal is fetched alongside the tier and the methodology', () => {
    expect(TIER).toContain('useCasePortfolioApi.tierProposal(useCaseId)');
    expect(count(TIER, 'tierProposal(')).toBe(1);
  });

  it('a failed proposal read degrades on its own instead of blanking the signed tier', () => {
    // The rejection is folded into a VALUE inside the Promise.all, so a 500 on the UNSIGNED
    // artefact cannot take the SIGNED one off screen with it - and the signed record is the
    // more important of the two. Asserted on the second argument to `.then`, which is the
    // construct that does it; a `.catch()` after the Promise.all would not.
    expect(TIER).toContain('useCasePortfolioApi.tierProposal(useCaseId).then(');
    expect(TIER).toContain("readError: null as string | null");
    expect(TIER).toContain("readError: e instanceof Error ? e.message : 'The proposal read failed.',");
    expect(TIER).toContain('setProposalReadError(p.readError);');
  });

  it('no claim of absence is rendered, because a null proposal is ambiguous', () => {
    // `tierProposal` returns null both when nobody proposed one and when the store did not
    // answer, so the only honest thing to do with a null is NOTHING: the block is gated on a
    // proposal being in hand, and the failure NOTICE is gated on a read that threw.
    expect(TIER).toContain('{proposal !== null && proposalStance !== null && (');
    expect(TIER).toContain('{proposalReadError !== null && (');
    expect(TIER).toContain('a read that failed and an assessment that was never made are different');
    // THE FORBIDDEN SENTENCES, in the shapes a well-meaning author reaches for. These run
    // over `codeOnly`, so they grade what RENDERS - a docblock may discuss them, and this
    // file's own does.
    expect(TIER).not.toMatch(/no (?:unsigned )?proposal (?:exists|was made|has been made|was found)/i);
    expect(TIER).not.toMatch(/nobody has (?:proposed|scored)/i);
    expect(TIER).not.toMatch(/there is no proposal/i);
  });

  it('the stance is a total record over the four ways a proposal reads', () => {
    const keys = [...objectLiteral(TIER, 'PROPOSAL_STANCE').matchAll(/^\s{2}'?([a-z-]+)'?:/gm)]
      .map((m) => m[1]);
    expect(keys.sort())
      .toEqual(['prefill', 'provenance-for-record', 'recalibrated', 'record-unknown']);
    // The UNION is what makes it total: a fifth arm does not compile until somebody decides
    // what it says, and a key that is not a stance does not compile either. That is stronger
    // than `RULE_LABEL`'s `Record<string, …>`, whose keys the server owns.
    expect(TIER).toContain('const PROPOSAL_STANCE: Record<ProposalStance, {');
    expect(TIER).toContain(
      "type ProposalStance = 'prefill' | 'recalibrated' | 'provenance-for-record' | 'record-unknown';",
    );
    // Every arm says something different. A copy-paste between two of them goes red.
    const lit = objectLiteral(TIER, 'PROPOSAL_STANCE');
    const headings = [...lit.matchAll(/heading:\s*'([^']*)'/g)].map((m) => m[1]);
    expect(headings).toHaveLength(4);
    expect(new Set(headings).size).toBe(4);
  });

  it('ONE of the four stances produces a pre-fill, and the ORDER of the tests is the point', () => {
    const fn = TIER.slice(TIER.indexOf('function proposalStanceOf('));
    expect(fn.length).toBeGreaterThan(300);
    /**
     * THE ORDER, AND BOTH HALVES OF IT ARE LOAD-BEARING IN OPPOSITE DIRECTIONS.
     *
     * A SIGNATURE IN HAND FIRST. `live` is about the READ, and a read can be un-live while
     * still carrying a record - a `source: "memory"` tier is a real signature the table
     * refused to persist. Testing liveness first reports "whether anybody has signed is
     * unknown" on the same screen as that record's own approver and date. This gate was
     * written the other way round first and pinned exactly that defect, which is the
     * recorded hazard of writing the gate from the same belief as the code.
     *
     * `tierWasRead` STILL BEFORE THE FINGERPRINT. Once `recorded` is null, whether that
     * null means "nobody signed" or "the read failed" is what `live` answers, and
     * pre-filling on the strength of a failed read is the thing being prevented.
     */
    const signed = fn.indexOf("if (recorded !== null) return 'provenance-for-record';");
    const unknown = fn.indexOf("if (!tierWasRead) return 'record-unknown';");
    const moved = fn.indexOf("return 'recalibrated';");
    const prefill = fn.indexOf("return 'prefill';");
    expect(signed).toBeGreaterThan(-1);
    expect(unknown).toBeGreaterThan(-1);
    expect(signed).toBeLessThan(unknown);
    expect(unknown).toBeLessThan(moved);
    expect(moved).toBeLessThan(prefill);
    // And the pre-fill is built from that one arm, never from the proposal alone.
    expect(TIER).toContain("const prefill = proposal !== null && proposalStance === 'prefill'");
    expect(TIER).not.toMatch(/prefill\s*=\s*proposal\.factor_scores/);
  });

  it('the fingerprint is compared against the methodology, and a mismatch names BOTH', () => {
    expect(TIER).toContain('proposal.factor_set_fingerprint !== methodologyFingerprint');
    expect(TIER).toContain('methodology.provenance.factor_set_fingerprint,');
    expect(TIER).toContain('FINGERPRINT MISMATCH.');
    expect(TIER).toContain('The scores were given for DIFFERENT factor names, so they are shown and not');
    // BOTH SIDES ARE NAMED, in both arms. "Something changed" without saying what leaves the
    // approver nothing to check, and the agreeing arm has to be as explicit as the other or
    // a reader cannot tell a checked fingerprint from an unchecked one.
    expect(count(TIER, '{proposal.factor_set_fingerprint}')).toBe(2);
    expect(TIER).toContain('{methodology.provenance.factor_set_fingerprint}');
    expect(TIER).toContain('Scored against the factor set in force today');
  });

  it('a score whose factor id no longer exists is named, never silently dropped', () => {
    expect(TIER).toContain("typeof v === 'number' && !currentFactorIds.has(id)");
    expect(TIER).toContain('two server facts do not reconcile: {droppedScoredIds.join(\', \')}.');
    expect(TIER).toContain("' · not a factor today'");
  });

  it('the approver is never pre-filled, from the proposal or from anything else', () => {
    const form = TIER.slice(TIER.indexOf('function TierRecordingForm('));
    expect(form.length).toBeGreaterThan(500);
    expect(form).toContain("const [approver, setApprover] = useState('');");
    expect(form).not.toMatch(/useState\(\s*prefill/);
    expect(form).not.toMatch(/setApprover\(\s*prefill/);
    expect(form).not.toMatch(/approver[^\n]*proposed_?[Bb]y/);
    expect(form).toContain('cannot carry an approver, so this field is the signature and it is yours');
    // The body still carries the TYPED approver and nothing else.
    expect(form).toContain('approver: approver.trim(),');
  });

  it('`proposed_by` is rendered as the scorer, and there is still exactly one approver line', () => {
    expect(TIER).toContain(
      'Scored by <span className="font-medium text-slate-800">{proposal.proposed_by}</span>',
    );
    expect(TIER).toContain('That is who ASSESSED it —');
    expect(count(TIER, '{proposal.proposed_by}')).toBe(1);
    // THE ONE "Approved by" ON THE PANEL IS FED BY THE RECORD. Counting it is what stops a
    // second one appearing over `proposed_by`, which is the single worst thing this feature
    // could do: a proposal has no approver, so any "Approved by" over it is invented.
    expect(count(TIER, 'Approved by')).toBe(1);
    expect(TIER).toContain(
      'Approved by <span className="font-medium text-slate-700">{tier.recorded.approver}</span>',
    );
  });

  it('the pre-filled scores are labelled as somebody else\'s, in total and per factor', () => {
    expect(TIER).toContain('{factors.length} factor selects below were PRE-FILLED from an unsigned');
    expect(TIER).toContain('{prefill.proposedBy}');
    expect(TIER).toContain('{new Date(prefill.proposedAt).toLocaleString()}');
    // A LITERAL COUNT ROTS the first time a factor is added or removed.
    expect(TIER).not.toMatch(/\bten (?:factor )?selects\b/i);
    // The per-factor half: a signer needs to see WHICH numbers are still somebody else's.
    expect(TIER).toContain('const stillProposed = (id: string) =>');
    expect(TIER).toContain('stillProposed(f.id)');
    expect(TIER).toContain("? 'border-amber-400 bg-amber-50 ring-1 ring-amber-200'");
    // Still ONE select and FOUR gated controls: this feature adds no control of its own, so
    // the form's own census must not have moved.
    expect(count(TIER, '<select')).toBe(1);
    expect(count(TIER, 'disabled={!gate.allowed')).toBe(4);
  });

  it('changing a proposed score is reported as changing it', () => {
    expect(TIER).toContain('const changedFromProposal = prefill === null');
    expect(TIER).toContain('changedFromProposal === 0');
    expect(TIER).toContain('what you record will be your assessment, not the one proposed.');
    expect(TIER).toContain('Every select still holds the score that was proposed');
  });

  it('the proposed tier is labelled PROPOSED and does not borrow the signed tier\'s tone', () => {
    expect(TIER).toContain('Proposed: {proposal.tier_label ?? `Tier ${proposal.tier}`}');
    // THE CARDINALITY PIN THAT CARRIES THIS: `TIER_TONE` still has exactly its two call
    // sites, the recorded chip and the computed chip. A proposed Tier 4 wearing the signed
    // Tier 4's rose chip is the blur this whole panel exists to prevent, and it would be one
    // character to introduce.
    expect(count(TIER, 'TIER_TONE[')).toBe(2);
    expect(TIER).toContain('{proposal.tier === null ? (');
    expect(TIER).toContain('No proposed tier — not one factor was scored');
    expect(TIER).not.toMatch(/proposal\.tier\s*(\?\?|\|\|)\s*1\b/);
    // NO TIER IS COMPUTED HERE. The server derived `tier` with the same `compute_tier` the
    // signed path uses; a second implementation in TypeScript would drift.
    expect(TIER).toContain('derived when the proposal was made, stored rather than recomputed on read');
  });

  it('the proposed tier never appears without the rule that produced it', () => {
    expect(TIER).toContain('const proposalRule = RULE_LABEL[proposal.determined_by];');
    expect(TIER).toContain('{proposalRule?.headline');
    expect(TIER).toContain('`Rule not recognised: ${proposal.determined_by}`');
  });

  it('a provisional proposal is a FLOOR, with the unscored factors named', () => {
    expect(TIER).toContain('{proposal.provisional && (');
    expect(TIER).toContain('PROVISIONAL — the proposed tier is a FLOOR');
    expect(TIER).toContain('only RAISE the proposed tier, never lower it');
    expect(TIER).toContain('{proposal.unscored_factors.map(id => (');
    // The count is derived from the list, not typed.
    expect(TIER).toContain('{proposal.unscored_factors.length} factor(s) carried no score');
  });

  it('a signed record makes the proposal provenance, and the ordering is not assumed', () => {
    expect(TIER).toContain('Unsigned proposal, kept as PROVENANCE for the signature above');
    expect(TIER).toContain('It does not override the recorded');
    // A proposal made AFTER a signature is a later re-assessment, not the provenance of it,
    // and the claim is only made when BOTH timestamps parse. `Date.parse` of a malformed
    // string is NaN, and NaN comparisons are silently false - which would publish "scored
    // after the signature" for a date nobody could read.
    expect(TIER).toContain(
      'const datesComparable = !Number.isNaN(proposedAtMs) && !Number.isNaN(recordedAtMs);',
    );
    expect(TIER).toContain('const proposedBeforeSignature = datesComparable && proposedAtMs <= recordedAtMs;');
    expect(TIER).toContain('{!datesComparable ? (');
    expect(TIER).toContain('so no ordering is claimed');
    expect(TIER).toContain('Scored BEFORE the signature above, so it is the assessment that signature was');
    expect(TIER).toContain('Scored AFTER the signature above, so it is NOT the provenance of that');
    // And the pre-fill cannot be reached with a record in hand.
    expect(TIER).toContain("if (recorded !== null) return 'provenance-for-record';");
  });

  it('the gate verdict is stated where the proposal is unsigned, and not where it is not', () => {
    expect(TIER).toContain("{stance !== 'provenance-for-record' && (");
    expect(TIER).toContain('unmeasurable:tier-unsigned — a distinct verdict class, not a pass');
    expect(TIER).toContain('an approver AND a date; this has two of the three');
  });

  it('the block claiming the form below is pre-filled is actually ABOVE the form', () => {
    // A POSITIONAL CLAIM, so an order comparison is the only assertion that can fail: a
    // `toContain` on either mount is satisfied with the two swapped and the sentence left
    // behind, which is exactly how a true sentence becomes a false one.
    const block = TIER.indexOf('<TierProposalBlock');
    const form = TIER.indexOf('<TierRecordingForm');
    expect(block).toBeGreaterThan(-1);
    expect(form).toBeGreaterThan(-1);
    expect(block).toBeLessThan(form);
    expect(TIER).toContain('factor selects below were PRE-FILLED');
  });

  it('nothing re-applies a pre-fill after mount, which would overwrite a signer\'s edit', () => {
    const form = TIER.slice(TIER.indexOf('function TierRecordingForm('));
    // LAZY INITIAL STATE, not an effect. The panel returns a loading card until all three
    // reads resolve, so the form is only ever mounted with the proposal already in hand - and
    // an effect that re-applied the pre-fill later could overwrite a score the signer had
    // just changed, which is the one thing a pre-fill must never do.
    expect(form).toContain('useState<Record<string, number | null>>(');
    expect(form).toContain('() => ({ ...(prefill?.scores ?? {}) }),');
    // NESTED-PAREN-AWARE, because the old form could never have fired on a real effect and
    // so this "must never" was unenforced from the day it was written. It was
    // /useEffect\([^)]*setScores/, and `[^)]*` cannot cross the `)` in `() =>`. Measured by
    // running three strings past it: `useEffect(fn, [setScores])` is CAUGHT - and nobody
    // writes that - while BOTH realistic offenders evade it,
    // `useEffect(() => { setScores(prefill.scores); }, [prefill])` and
    // `useEffect(() => setScores(p), [p])`. The widened pattern catches all three, and is
    // clean against the current source (counted: one `useEffect(` in this panel, which is
    // not this one).
    expect(form).not.toMatch(
      /useEffect\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*setScores/,
    );
    expect(form).not.toMatch(/setScores\(\s*prefill/);
    // And the no-1-default property the form has always had is untouched.
    expect(form).not.toMatch(/useState<Record<string, number \| null>>\(\{\s*\w/);
    expect(form).not.toMatch(/scores\[f\.id\]\s*\?\?\s*(?:1|scale\.min)/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// The evidence panel
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('three evidence states, and the third is visually distinct from the second', () => {
  it('the status map is total over the three the server emits and nothing else', () => {
    const keys = [...objectLiteral(EVID, 'STATUS').matchAll(/^\s{2}'?([a-z-]+)'?:/gm)]
      .map((m) => m[1]);
    expect(keys.sort()).toEqual(['collectable', 'collected', 'not-collectable']);
  });

  it('not-collectable and collectable differ in border, background AND icon', () => {
    // THE PROPERTY, NOT A SUBSTRING. `collectable` is outstanding work; `not-collectable`
    // is a platform gap no work on the use case will close. The source platform renders
    // them as one state, which makes every platform gap look like somebody's unfinished
    // task - so these three style fields are asserted PAIRWISE DISTINCT rather than merely
    // present, and a copy-paste between the two arms goes red.
    const lit = objectLiteral(EVID, 'STATUS');
    const read = (key: string, field: string) => {
      const at = lit.indexOf(`'${key}': {`) >= 0 ? lit.indexOf(`'${key}': {`) : lit.indexOf(`${key}: {`);
      expect(at).toBeGreaterThan(-1);
      const block = lit.slice(at, lit.indexOf('\n  }', at));
      const m = block.match(new RegExp(`${field}:\\s*'([^']*)'`));
      expect(m, `${key}.${field} must be a string literal`).toBeTruthy();
      return m![1];
    };
    for (const field of ['rowCls', 'chipCls', 'icon', 'iconCls']) {
      const values = ['collected', 'collectable', 'not-collectable'].map((k) => read(k, field));
      expect(new Set(values).size, `${field} must differ across all three states`).toBe(3);
    }
    // And the specific discriminator a reader sees at a glance.
    expect(read('not-collectable', 'rowCls')).toContain('border-dashed');
    expect(read('collectable', 'rowCls')).not.toContain('border-dashed');
    expect(read('not-collectable', 'icon')).toBe('no-symbol');
    expect(read('collectable', 'icon')).toBe('clock');
  });

  it('a platform gap is never rose: it is not a failure somebody committed', () => {
    const lit = objectLiteral(EVID, 'STATUS');
    const at = lit.indexOf("'not-collectable': {");
    const block = lit.slice(at, lit.indexOf('\n  }', at));
    expect(block).not.toMatch(/rose|red-/);
    expect(block).toContain('platform gap');
    expect(block).toContain('no work on this use case will close');
  });

  it('the not-collectable row carries an explicit platform-gap label as well as a style', () => {
    // A colour alone is not a claim. Both the package row and the catalog row say it.
    expect(count(EVID, 'platform gap\n              </span>')).toBe(2);
    expect(EVID).toContain("{item.status === 'not-collectable' && (");
    expect(EVID).toContain("{state === 'product-gap' && (");
  });
});

describe('the reason is rendered, because it is the most useful text on the panel', () => {
  it('the per-item reason and the catalog gap reason are both rendered, once each', () => {
    expect(count(EVID, '{item.reason}')).toBe(1);
    expect(count(EVID, '{signal.gap_reason}')).toBe(1);
  });

  it('the gap kind is named and translated into who closes it', () => {
    expect(EVID).toContain('{item.gap_kind}');
    const kinds = [...objectLiteral(EVID, 'GAP_KIND_NOTE').matchAll(/^\s{2}'?([a-z-]+)'?:/gm)]
      .map((m) => m[1]);
    // TOTAL over the server's `EvidenceGapKind` enum, so a new kind cannot render bare.
    //
    // RE-POINTED 2026-12-02, 7 -> 12, AND THE OLD PIN WAS NOT MERELY STALE - IT WAS PINNING
    // A DEFECT. This list said seven while `EvidenceGapKind` held ten: `not-applicable`,
    // `not-tiered` and `tier-unsigned` were added to the server on 2026-12-01 and never
    // reached the map, so three kinds the wire could already send rendered as bare tokens
    // and this gate asserted that that was correct. Its own comment claimed totality over
    // the server enum, which is the claim it stopped being able to make. Now also carries
    // `not-declared` and `not-durable`, added to `UnmeasurableKind` (and mirrored into
    // `EvidenceGapKind`) on 2026-12-02.
    expect(kinds.sort()).toEqual([
      'join-not-wired', 'no-population', 'no-signal', 'not-applicable', 'not-declared',
      'not-durable', 'not-requested', 'not-tiered', 'partial-coverage', 'read-failed',
      'tier-unsigned', 'unscored-defaults',
    ]);
    // THE LOAD-BEARING DISTINCTION, asserted rather than left to a reviewer's eye.
    // `not-declared` is an OMISSION whose read SUCCEEDED. Collapsing it into
    // `no-population` lets an unanswered question read as a finished assessment - the
    // source platform's defect recorded as "the absence of the mapping is read as the
    // absence of the obligation" - and collapsing it into `read-failed` sends an engineer
    // to a store that is working.
    const notes = objectLiteral(EVID, 'GAP_KIND_NOTE');
    const noteFor = (k: string) => {
      const m = notes.match(new RegExp(`'${k}':\\s*'([^']*)'`));
      // A missing entry must FAIL here rather than read as an empty string that then
      // satisfies every `not.toEqual` below - the blind-negative hole this repo's gates
      // keep tripping over.
      expect(m, `GAP_KIND_NOTE['${k}'] must be a single-quoted string literal`).toBeTruthy();
      return m![1];
    };
    expect(noteFor('not-declared')).toContain('the read succeeded');
    expect(noteFor('not-declared')).toMatch(/declar/);
    expect(noteFor('not-declared')).not.toEqual(noteFor('no-population'));
    expect(noteFor('not-declared')).not.toEqual(noteFor('read-failed'));
    // And `not-durable` must say the thing IS satisfied, or it reads as a failure of the
    // use case when what failed is the durability of where the evidence was written.
    expect(noteFor('not-durable')).toMatch(/satisfied/i);
    expect(noteFor('not-durable')).toMatch(/memory|re-read/);
    // RE-POINTED 2026-11-29, and the reason matters more than the string. This asserted
    // `.toContain('both sides are readable and nothing joins them')`, which was the whole
    // definition of `join-not-wired` when there were two such items and both had no join
    // written anywhere. `EV-OVS-03` and `EV-CTL-04` were then re-pointed into this kind in
    // `backend/src/models/govern_use_case_evidence.py` and their joins ALREADY EXIST and are
    // read by other surfaces - what is missing is a collector. So the old gloss was false of
    // half the items carrying the kind, and this gate was PINNING it there. A gate asserting
    // a false statement is worse than no gate, which is why this is re-pointed rather than
    // deleted: the kind must still translate into who closes it.
    const joinNote = objectLiteral(EVID, 'GAP_KIND_NOTE');
    expect(joinNote).toContain('the signal exists and nothing joins or collects it here');
    // BOTH SHAPES, asserted as a property rather than as a sentence. "joins" alone describes
    // the missing-hop items; "collects" alone describes the missing-collector items. A gloss
    // that drops either word goes back to describing half the population.
    expect(joinNote).toMatch(/joins or collects/);
    // And the superseded gloss must not come back. Safe over `objectLiteral` because that
    // slices the LITERAL, not the docblock above it that quotes the old wording - so this
    // cannot be satisfied or broken by the comment recording the correction.
    expect(joinNote).not.toContain('both sides are readable and nothing joins them');
    expect(objectLiteral(EVID, 'GAP_KIND_NOTE'))
      .toContain('an unknown, not a measured absence');
  });

  it('what was READ is rendered for a collected item, so the claim is auditable', () => {
    expect(EVID).toContain('{item.observed && (');
    expect(EVID).toContain('Read: {item.observed}');
  });
});

describe('the two gap figures are a pair and are never summed', () => {
  it('both are rendered, separately labelled', () => {
    expect(EVID).toContain('{pkg.gap_count}');
    expect(EVID).toContain('{pkg.platform_gap_count}');
    expect(EVID).toContain('Read as a pair, never summed.');
    expect(EVID).toContain('{domain.gap_count} work · {domain.platform_gap_count} platform');
  });

  it('nothing adds them together', () => {
    // A "total gaps" figure is unactionable and would shrink on a platform change being
    // mistaken for progress on the use case.
    expect(EVID).not.toMatch(/gap_count\s*\+\s*[\w.]*platform_gap_count/);
    expect(EVID).not.toMatch(/platform_gap_count\s*\+\s*[\w.]*gap_count/);
    expect(EVID).not.toMatch(/total_gaps|totalGaps/);
  });
});

describe('a pre-governance stage expecting no evidence is not a gap, and not a failed read', () => {
  it('the two empty-looking answers are computed as separate predicates', () => {
    expect(EVID).toContain('const registryUnreadable = !pkg.live;');
    expect(EVID).toContain('const notExpectedYet = pkg.live && !pkg.evidence_expected_at_stage;');
    // THE `pkg.live &&` CONJUNCT IS THE WHOLE GATE. Without it an unreadable registry -
    // which also reports `evidence_expected_at_stage: false` - renders as the correct
    // "nothing is asked of this use case yet", turning a failed read into a clean answer.
    expect(EVID).not.toMatch(/const notExpectedYet = !pkg\.evidence_expected_at_stage/);
  });

  it('each arm renders its own sentence, and they do not share one', () => {
    expect(EVID).toContain('{registryUnreadable && (');
    expect(EVID).toContain('{notExpectedYet && (');
    expect(EVID).toContain('every item\'s state is\n              UNKNOWN for it');
    expect(EVID).toContain('No evidence is expected of this use case yet, and that is a measured answer');
    expect(EVID).toContain('Nothing here is a gap, and nothing is outstanding.');
    // The unreadable arm explicitly denies BOTH of the other readings.
    expect(EVID).toContain('That is not "nothing has been collected", and it is not "no evidence is expected"');
  });

  it('a not-yet-expected item says so instead of being styled as a gap', () => {
    expect(EVID).toContain("{item.expectation !== 'expected' && (");
    expect(EVID).toContain("item.expectation === 'not-expected-yet'");
    expect(EVID).toContain('so this is not a gap');
    expect(EVID).toContain('{item.expectation_reason}');
    // The third expectation value is its own arm, not folded into either.
    expect(EVID).toContain('Whether this is expected is UNKNOWN, so it is counted in neither gap figure.');
  });
});

describe('a failed read withholds the counts rather than publishing zeros', () => {
  it('all three state counts are withheld together', () => {
    // CARDINALITY over the three. Dropping the guard on one would leave a single
    // authoritative-looking zero beside two honest unknowns.
    expect(count(EVID, 'registryUnreadable ? null : pkg.')).toBe(3);
    expect(EVID).toContain('value={registryUnreadable ? null : pkg.collected_count}');
    expect(EVID).toContain('value={registryUnreadable ? null : pkg.collectable_count}');
    expect(EVID).toContain('value={registryUnreadable ? null : pkg.not_collectable_count}');
  });

  it('null renders as a word, never as a number', () => {
    expect(EVID).toContain("{value === null ? 'unknown' : value}");
    expect(EVID).not.toMatch(/value\s*(\?\?|\|\|)\s*0/);
    expect(EVID).toContain("{registryUnreadable ? 'unknown' : (");
  });

  it('live is consulted outside the badge prop', () => {
    const total = (EVID_RAW.match(/\.live\b/g) ?? []).length;
    const badgeProp = (EVID_RAW.match(/\blive=\{[^}]*\.live\b[^}]*\}/g) ?? []).length;
    expect(badgeProp).toBe(1);
    expect(total).toBeGreaterThan(badgeProp);
  });

  it('a live read that returns no domains is distinguished from a failed one', () => {
    expect(EVID).toContain('That is a measured empty package, not a\n          failed read');
  });
});

describe('scope and provenance are stated, because an account-level tick says nothing about one use case', () => {
  it('account scope is chipped on both the package and the catalog row', () => {
    expect(count(EVID, '<ScopeChip')).toBe(2);
    expect(EVID).toContain("if (scope === 'use-case') return null;");
    expect(EVID).toContain('account-level');
    expect(EVID).toContain('this is true of the whole account and region, not of this use case');
    expect(EVID).toContain('Every use case in this account gets the same answer');
  });

  it('provenance names the engine that collects it, rather than just saying "auto"', () => {
    expect(count(EVID, '<ProvenanceChip')).toBe(2);
    expect(EVID).toMatch(/`auto — \$\{collector \?\? 'collector not named'\}`/);
    expect(EVID).toContain("'manual — a person attests this'");
    // A null provenance is its own state: nothing collects it, which is why there is a gap.
    expect(EVID).toContain('if (provenance === null) {');
    expect(EVID).toContain('no collector');
  });

  it('the slow and billable reads are opt-in and their cost is stated', () => {
    expect(EVID).toContain('const [includeLive, setIncludeLive] = useState(false);');
    expect(EVID).toContain('useCasePortfolioApi.evidence(useCaseId, includeLive)');
    expect(EVID).toContain('{taxonomy.billable_count} of {taxonomy.available_count}');
    expect(EVID).toContain('which is an UNKNOWN and not a');
    expect(EVID).toContain('understates what has been\n            collected rather than overstating it');
  });
});

describe('the digest is surfaced without an integrity claim', () => {
  it('the digest block states what the hash does NOT establish', () => {
    expect(EVID).toContain('{pkg.content_sha256 && (');
    const at = EVID.indexOf('{pkg.content_sha256 && (');
    const block = EVID.slice(at, at + 1400);
    expect(block).toContain('It is NOT tamper-evidence and is not an integrity guarantee');
    expect(block).toContain('the same unsigned document as the content it covers');
    // THE FORBIDDEN LABELS, checked inside the block that renders the value - the source
    // platform shipped `crypto.getRandomValues()` under "Integrity Hash (SHA-256)" with
    // the claim "this document is tamper-evident".
    expect(block).not.toMatch(/Integrity Hash/i);
    expect(block).not.toMatch(/tamper-evident\b/);
    expect(block).not.toMatch(/\bproves\b|\bguarantees\b|verified integrity/i);
  });

  it('the digest is guarded, so a null never renders as an empty hash', () => {
    expect(EVID).not.toMatch(/content_sha256\s*(\?\?|\|\|)/);
    expect(EVID).toContain('{pkg.content_sha256.slice(0, 16)}');
  });
});

describe('the catalog describes the platform and cannot claim an artifact exists', () => {
  it('the catalog cannot claim `collected`, because that is a per-use-case fact', () => {
    const at = EVID.indexOf('function CatalogItem(');
    const body = EVID.slice(at);
    expect(body.length).toBeGreaterThan(500);
    expect(body).not.toContain('STATUS.collected');
    expect(body).not.toContain("STATUS['collected']");
    expect(body).not.toContain('STATUS[');
    // It uses its own three-state table, which has no `collected` key at all.
    expect(body).toContain('const state = catalogState(signal, available);');
    expect(body).toContain('const s = CATALOG_STATE[state];');
  });

  it('the catalog state comes from the BUCKET, never from collectable_in_principle alone', () => {
    // THE DEFECT THIS PINS WAS REAL AND WAS FOUND BY DRIVING THE APP, not by inspection.
    // Several of the unavailable items carry `collectable_in_principle: true`, so reading the
    // row's state off that field rendered them as readable - extra "AVA can read this" rows
    // under a header reporting fewer. The row and the header now read the same arrays.
    // This comment said "Two of the 18 unavailable items" and was measured 2026-11-25; as of
    // 2026-11-29 it is FOUR, after `EV-OVS-03` and `EV-CTL-04` were re-pointed from
    // `NO_SIGNAL` to `JOIN_NOT_WIRED`. The count is deliberately no longer stated here: this
    // test asserts the MECHANISM (bucket, not field), which is independent of how many items
    // are in each bucket, and a figure in this comment only ever went stale.
    expect(EVID).toContain('{domain.signals_available.map(s => (');
    expect(EVID).toContain('<CatalogItem key={s.id} signal={s} available={true} />');
    expect(EVID).toContain('{domain.signals_unavailable.map(s => (');
    expect(EVID).toContain('<CatalogItem key={s.id} signal={s} available={false} />');
    expect(EVID).toContain('function catalogState(signal: EvidenceTaxonomySignal, available: boolean): CatalogState {');
    expect(EVID).toContain('  if (available) return \'readable\';');
    expect(EVID).toContain("  return signal.collectable_in_principle ? 'join-gap' : 'product-gap';");
  });

  it('the three catalog states are total and pairwise distinct in style', () => {
    const keys = [...objectLiteral(EVID, 'CATALOG_STATE').matchAll(/^\s{2}'?([a-z-]+)'?:/gm)]
      .map((m) => m[1]);
    expect(keys.sort()).toEqual(['join-gap', 'product-gap', 'readable']);
    const lit = objectLiteral(EVID, 'CATALOG_STATE');
    const read = (key: string, field: string) => {
      const at = lit.indexOf(`'${key}': {`) >= 0 ? lit.indexOf(`'${key}': {`) : lit.indexOf(`${key}: {`);
      expect(at).toBeGreaterThan(-1);
      const block = lit.slice(at, lit.indexOf('\n  }', at));
      const m = block.match(new RegExp(`${field}:\\s*'([^']*)'`));
      expect(m, `${key}.${field} must be a string literal`).toBeTruthy();
      return m![1];
    };
    for (const field of ['rowCls', 'chipCls', 'icon', 'label']) {
      const values = ['readable', 'join-gap', 'product-gap'].map((k) => read(k, field));
      expect(new Set(values).size, `${field} must differ across all three catalog states`).toBe(3);
    }
    // A join gap closes with a code change; a product gap does not. The labels say so.
    expect(read('join-gap', 'label')).toBe('not wired — join gap');
    expect(read('product-gap', 'label')).toBe('NOT COLLECTABLE');
  });

  it('the join-gap / platform-gap split is counted from the response, not typed', () => {
    expect(EVID).toContain('const unavailable = taxonomy.domains.flatMap(d => d.signals_unavailable);');
    expect(EVID).toContain('const joinGaps = unavailable.filter(s => s.collectable_in_principle).length;');
    expect(EVID).toContain('const productGaps = unavailable.length - joinGaps;');
    expect(EVID).toContain('{joinGaps} are JOIN GAPS');
    expect(EVID).toContain('Counted apart rather than summed, because they go to different');
    // THE LITERAL THESE BAN HAS MOVED ONCE ALREADY, WHICH IS THE ARGUMENT FOR BANNING THE
    // SHAPE AND NOT JUST THE DAY'S VALUE. `2 and 16` was the split on 2026-11-25; on
    // 2026-11-29 it is `4 and 14`, after two items were re-pointed from `NO_SIGNAL` to
    // `JOIN_NOT_WIRED`. A gate that only banned the old pair would have gone green on
    // somebody typing the new one. Any integer in that slot is now red, so the figures stay
    // derived whatever the catalog does next.
    expect(EVID).not.toMatch(/\b\d+ are JOIN GAPS\b/);
    expect(EVID).not.toMatch(/\b\d+ are platform gaps\b/);
  });

  it('the catalog says it is about AVA, not about this use case', () => {
    expect(EVID).toContain('Platform catalog — what AVA can and cannot read.');
    expect(EVID).toContain('Whether any of it has been collected FOR THIS USE CASE is unknown');
    expect(EVID).toContain('neither is a claim that an artifact exists');
  });

  it('the catalog coverage figures are derived, not typed as literals', () => {
    expect(EVID).toContain('{taxonomy.available_count} of {taxonomy.item_count} catalog items');
    expect(EVID).toContain('{taxonomy.unavailable_count} do not, and each states why');
    expect(EVID).not.toMatch(/\b13 of 31\b/);
    expect(EVID).not.toMatch(/\b31 catalog items\b/);
    expect(EVID).toContain('An item listed as\n          readable is one AVA knows how to read, not one that has been read');
  });

  it('the six domains carry the operator\'s own clause numbers', () => {
    expect(EVID).toContain('{clauses.join(\', \')}');
    expect(EVID).toContain('{definition}');
    expect(count(EVID, '<DomainHeader')).toBe(2);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════
// The mount
// ═════════════════════════════════════════════════════════════════════════════════════════

describe('both panels are mounted on the detail page', () => {
  it('the detail page renders each one exactly once, with the use-case id', () => {
    expect(DETAIL).toContain('<UseCaseTierPanel useCaseId={useCaseId} />');
    expect(DETAIL).toContain('<UseCaseEvidencePanel useCaseId={useCaseId} />');
    expect(count(DETAIL, '<UseCaseTierPanel')).toBe(1);
    expect(count(DETAIL, '<UseCaseEvidencePanel')).toBe(1);
    expect(DETAIL).toContain("import UseCaseTierPanel from './UseCaseTierPanel';");
    expect(DETAIL).toContain("import UseCaseEvidencePanel from './UseCaseEvidencePanel';");
  });

  it('the comment claiming the tier renders above the package is true of the ORDER', () => {
    // ASSERTED ON ORDER, NOT PRESENCE. The claim lives in a comment: `codeOnly` strips it,
    // so a `not.toContain` over the stripped source can never fail, and a `toContain` over
    // the raw source is satisfied by the comment restating itself. An `indexOf` comparison
    // is the only form that goes red when somebody swaps the two mounts and leaves the
    // comment behind - which is exactly how a true comment becomes a false one.
    const claim = DETAIL_RAW.indexOf('on screen before the package that cites it');
    const tierMount = DETAIL_RAW.indexOf('<UseCaseTierPanel');
    const evidenceMount = DETAIL_RAW.indexOf('<UseCaseEvidencePanel');
    expect(claim).toBeGreaterThan(-1);
    expect(tierMount).toBeGreaterThan(-1);
    expect(evidenceMount).toBeGreaterThan(-1);
    expect(tierMount).toBeLessThan(evidenceMount);
    expect(claim).toBeLessThan(evidenceMount);
  });

  it('the detail page does not grow a second role gate for the tier write', () => {
    // The tier write is graded inside `UseCaseTierPanel`, which is the file that issues it.
    // A second gate here would pass a role the page's own calls do not require.
    expect(count(DETAIL, 'roleGate(')).toBe(1);
    expect(DETAIL).toContain("roleGate(roleLevel, 'OPERATOR', 'Recording a stage change')");
  });
});

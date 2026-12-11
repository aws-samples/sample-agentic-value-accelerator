/**
 * A DERIVED DOLLAR FIGURE MUST NEVER RENDER WHERE A READER TAKES IT FOR A METERED ONE.
 *
 * `/govern/cost/attribution` apportions a measured Cost Explorer total across measured
 * callers by token share. It is the only attribution path that returns anything on an
 * unmodified estate -- an `InvokeModel` call is not a taggable resource, so no
 * cost-allocation tag can reach model spend, and a customer without the LLM gateway has no
 * metered rows. Measured on the reference account 2026-11-17: Tier 1 and Tier 2 both
 * returned ZERO rows against $2,199.36 of real 30-day spend; Tier 3 returned 99.8%.
 *
 * So the surface is useful precisely because the figure is approximate, and that makes
 * mislabelling it the main risk rather than a cosmetic one. These gates defend four
 * properties, each earned by a defect this repo has already shipped:
 *
 *   1. THE ACCOUNTING IDENTITY IS A GATE. A response the server declined to vouch for is
 *      withheld, not rendered with a caveat.
 *   2. null IS NOT ZERO. A caller whose cost was never computed must not read as free.
 *   3. COVERAGE IS COUNTED FROM THE POPULATION. Region chips iterate the regions that
 *      BILL, not the ones that answered, or the gap hides itself.
 *   4. THE SHARE COMES FROM THE SERVER'S TOTALS, not from the truncated row list.
 *
 * METHOD NOTE. The predicates are exported pure functions and these tests DRIVE them.
 * This repo's record is that a `toContain` over raw source is satisfied by the docblock
 * describing the line -- one such gate passed with the call it guarded mutated to the
 * opposite value. Source scanning is used here only for the render-only claims (the tier
 * label, the no-auto-fetch property), and then over `codeOnly` so a comment cannot satisfy
 * it.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { codeOnly } from './sourceText';
import type { AwsCallerAttributionResponse } from '../api/client';
import {
  attributionWasRead,
  mayPublishAttribution,
  coverageShare,
  costCellKind,
  regionCoverage,
  claimableShare,
  BASIS_LABEL,
} from '../components/govern/finops/CallerAttribution';

const SRC = join(
  process.cwd(), 'src', 'components', 'govern', 'finops', 'CallerAttribution.tsx',
);
const raw = readFileSync(SRC, 'utf8');
const code = codeOnly(raw);

/**
 * A complete, balanced response. Numbers chosen so coverage is not a round 100%.
 *
 * `live: true` WAS MISSING FROM THIS FIXTURE until 2026-11-20, and its absence is the
 * whole reason the defect below survived: the fixture never crossed the `live` branch, so
 * no assertion here could ever have noticed that `mayPublishAttribution` did not test it.
 * That is this repo's most repeated gate failure — a fixture that does not cross the
 * boundary the code branches on.
 */
const ok = {
  live: true,
  reconciles: true,
  measured_usd: 2199.36,
  apportioned_usd: 2195.16,
  unapportionable_usd: 4.2,
  regions_with_spend: ['us-east-1', 'us-west-2'],
  regions_read: ['us-east-1', 'us-west-2'],
};

/**
 * THE DEGRADE, AND THE REASON `reconciles` CANNOT DOUBLE AS A LIVENESS CHECK.
 *
 * Measured against `platform/control_plane/backend/src/core/caller_attribution.py`
 * (`reconcile()`): on a failed read the service publishes three zeros, and the identity
 * computes `delta = |0 - (0 + 0)| = 0`, which is `< 0.01` — so **`reconciles` is TRUE on
 * every failed read**. This shape is what the old predicate waved through, publishing nine
 * figures including a `$0.00` headline, a `0.0%` coverage rate, and an empty-table message
 * reading "The reads succeeded and returned no callers".
 */
const degraded = {
  live: false,
  reconciles: true,
  measured_usd: 0,
  apportioned_usd: 0,
  unapportionable_usd: 0,
  regions_with_spend: [],
  regions_read: [],
};

describe('the accounting identity gates the render', () => {
  it('publishes a response that reconciles', () => {
    expect(mayPublishAttribution(ok)).toBe(true);
  });

  it('WITHHOLDS a response the server says does not reconcile', () => {
    // Money went missing between the measurement and the split. Rendering the table with
    // a warning beside it would still publish the attribution.
    expect(mayPublishAttribution({ ...ok, reconciles: false })).toBe(false);
  });

  it('WITHHOLDS a failed read even though its identity holds vacuously', () => {
    // The defect, pinned as a value. An identity over three zeros is satisfied, so this
    // must be refused on liveness and nothing else.
    expect(degraded.reconciles, 'the fixture must reproduce the trap, not dodge it').toBe(true);
    expect(mayPublishAttribution(degraded)).toBe(false);
  });

  it('separates the two questions, so each failure can state its own reason', () => {
    // `live` and `reconciles` are independent. Reporting a failed read as "does not
    // reconcile" sends an operator to debug arithmetic instead of IAM.
    //
    // BOUND TO A CONST rather than passed as a fresh object literal: `attributionWasRead`
    // takes the narrower `Pick<…, 'live'>`, and TypeScript's excess-property check fires
    // on a literal (TS2353) while a variable of a wider type is assignable. The inline
    // `{ ...ok, reconciles: false }` form broke the typecheck.
    const readButUnbalanced = { ...ok, reconciles: false };
    expect(attributionWasRead(degraded)).toBe(false);
    expect(attributionWasRead(ok)).toBe(true);
    expect(attributionWasRead(readButUnbalanced)).toBe(true);
    expect(attributionWasRead(null)).toBe(false);
    // …and the pair together: read, but not publishable. This is the arm that must get
    // the reconciliation message rather than the failed-read one.
    expect(mayPublishAttribution(readButUnbalanced)).toBe(false);
  });

  it('treats an absent response as unpublishable, distinctly from a failed one', () => {
    expect(mayPublishAttribution(null)).toBe(false);
  });

  it('renders the withheld states and the table under MUTUALLY EXCLUSIVE conditions', () => {
    // THREE arms now, not two, and they must partition the space: a failed read, a
    // non-reconciling read, and a publishable one. Counted rather than `toContain`-ed,
    // because one `toContain` is satisfied by any single copy.
    const publish = code.match(/mayPublishAttribution\(data\)/g) ?? [];
    expect(publish).toHaveLength(2);
    expect(code).toContain('!mayPublishAttribution(data)');

    // THE WHOLE OPENING EXPRESSION, NOT A FRAGMENT. A first version asserted the bare
    // substring `!attributionWasRead(data)` and a mutation SURVIVED it: prefixing the arm
    // with `{false && …}` disables it while leaving that substring present. Pinning the
    // expression from its opening brace means a short-circuit cannot hide inside it.
    expect(code).toContain('{data !== null && attributionWasRead(data) && !mayPublishAttribution(data) && (');
    expect(code).toContain('{data !== null && !attributionWasRead(data) && (');

    // And no arm may be short-circuited off. `{false &&` anywhere in this file is either a
    // disabled render path or a mutation someone forgot to revert; neither belongs here.
    expect(code).not.toMatch(/\{\s*false\s*&&/);
  });

  it('the failed-read arm denies a zero rather than reporting one', () => {
    // This RENDERS, so asserting over `codeOnly` is correct: the claim is in JSX text.
    expect(code).toContain('Not measured: one of the two reads did not answer');
    expect(code).toMatch(/not<\/strong>\{' '\}\s*a\s*$|is <strong>not<\/strong>/);
  });
});

describe('null is not zero, applied to money', () => {
  it('a cost that was never computed does NOT render as an amount', () => {
    expect(costCellKind({ cost_usd: null })).toBe('unapportioned');
  });

  it('a cost that WAS computed and came out zero renders as an amount', () => {
    // Crosses the branch. $0.00 here is a measurement: this caller was apportioned and
    // owes nothing. Collapsing it into "not apportioned" would discard a real finding.
    expect(costCellKind({ cost_usd: 0 })).toBe('amount');
  });

  it('a normal cost renders as an amount', () => {
    expect(costCellKind({ cost_usd: 2129.81 })).toBe('amount');
  });

  it('an absent field is treated as not-computed rather than as zero', () => {
    expect(costCellKind({} as { cost_usd: number | null })).toBe('unapportioned');
  });
});

describe('coverage is derived from the server totals', () => {
  it('is the apportioned share of measured spend', () => {
    expect(coverageShare(ok)).toBeCloseTo(99.809, 2);
  });

  it('is null rather than 0 when nothing was measured', () => {
    // 0% coverage of $0.00 is not a finding, and rendering "0.0%" would read as one.
    expect(coverageShare({ measured_usd: 0, apportioned_usd: 0 })).toBeNull();
  });

  it('does not come from summing the rendered rows', () => {
    // The table truncates to 25 by default, so a row-sum would make coverage look better
    // the fewer rows were shown. Asserted on the source because it is an absence.
    expect(code).not.toMatch(/rows\s*\.\s*reduce/);
    expect(code).toContain('coverageShare(data)');
  });
});

describe('region coverage iterates the regions that BILL', () => {
  it('marks a region whose log answered as read', () => {
    expect(regionCoverage(ok)).toEqual([
      { region: 'us-east-1', read: true },
      { region: 'us-west-2', read: true },
    ]);
  });

  it('STILL LISTS a region that bills but whose log could not be read', () => {
    // THE WHOLE POINT. Measured 2026-11-17: reading only us-east-1 while 96.8% of spend
    // was in us-west-2 reported 97% of the bill as unattributable and blamed absent
    // logging. A chip list built from `regions_read` would hide exactly that gap.
    expect(regionCoverage({ ...ok, regions_read: ['us-east-1'] })).toEqual([
      { region: 'us-east-1', read: true },
      { region: 'us-west-2', read: false },
    ]);
  });

  it('reports nothing read when no region answered', () => {
    expect(regionCoverage({ ...ok, regions_read: [] })).toEqual([
      { region: 'us-east-1', read: false },
      { region: 'us-west-2', read: false },
    ]);
  });
});

describe('the claimable share reframes "677 unmapped" from a backlog into a finding', () => {
  /** The live shape, 2026-11-18: one human at 97.1%, and $1.65 claimable of $2,273.82.
   *
   *  ANNOTATED `AwsCallerKindRow[]` on purpose. Left to inference, TypeScript builds a
   *  union of seven object literals whose `basis_mix` keys each become optional-undefined,
   *  which is not assignable to the real type -- so the fixture would compile only because
   *  nothing checked it against the interface it claims to represent. The annotation makes
   *  the fixture itself a check: a field renamed on the wire breaks this file. */
  const kinds: Pick<AwsCallerAttributionResponse, 'apportioned_usd' | 'by_kind'> = {
    apportioned_usd: 2273.82,
    by_kind: [
      { kind: 'human', label: 'Human (IAM user)', claimable: false, why: 'w',
        callers: 1, invocations: 19234, tokens: 11017478, cost_usd: 2208.47,
        basis_mix: { 'arn-structure': 1 } },
      { kind: 'eval-job', label: 'Evaluation job', claimable: false, why: 'w',
        callers: 46, invocations: 9825, tokens: 2555318, cost_usd: 49.64,
        basis_mix: { 'naming-convention': 46 } },
      { kind: 'platform-tooling', label: 'Platform tooling', claimable: false, why: 'w',
        callers: 3, invocations: 7802, tokens: 7546840, cost_usd: 8.23,
        basis_mix: { 'naming-convention': 3 } },
      { kind: 'service-role', label: 'AWS service / console role', claimable: false, why: 'w',
        callers: 590, invocations: 5366, tokens: 5887164, cost_usd: 5.84,
        basis_mix: { 'naming-convention': 590 } },
      { kind: 'workload', label: 'Application workload', claimable: true, why: 'w',
        callers: 2, invocations: 600, tokens: 622840, cost_usd: 1.23,
        basis_mix: { 'naming-convention': 2 } },
      { kind: 'agent-runtime', label: 'Agent runtime', claimable: true, why: 'w',
        callers: 13, invocations: 13, tokens: 8196, cost_usd: 0.21,
        basis_mix: { 'naming-convention': 13 } },
      { kind: 'unknown', label: 'Unrecognised principal', claimable: true, why: 'w',
        callers: 27, invocations: 4, tokens: 83791, cost_usd: 0.21,
        basis_mix: { unclassified: 27 } },
    ],
  };

  it('sums only the kinds a use case may claim', () => {
    const cs = claimableShare(kinds);
    expect(cs).not.toBeNull();
    // 1.23 + 0.21 + 0.21 = 1.65, and NOT the 2273.82 total.
    expect(cs!.claimable).toBeCloseTo(1.65, 2);
    expect(cs!.pct).toBeCloseTo(0.0726, 3);
  });

  it('puts the rest in unclaimable, losing nothing', () => {
    // The two halves must still add to the apportioned total -- a "99.9% is not a use
    // case" claim is only honest if the arithmetic closes.
    const cs = claimableShare(kinds)!;
    expect(cs.claimable + cs.unclaimable).toBeCloseTo(kinds.apportioned_usd, 2);
  });

  it('EXCLUDES the human, the eval jobs, the tooling and the console role', () => {
    // The whole point. If any of these became claimable, a use case would be charged for a
    // developer's own experimentation.
    const cs = claimableShare(kinds)!;
    expect(cs.claimable).toBeLessThan(10);
    expect(cs.unclaimable).toBeGreaterThan(2000);
  });

  it('is null rather than 0% when there is nothing apportioned', () => {
    expect(claimableShare({ by_kind: kinds.by_kind, apportioned_usd: 0 })).toBeNull();
    expect(claimableShare({ by_kind: [], apportioned_usd: 100 })).toBeNull();
  });

  it('renders the kind breakdown and labels it as inferred, not measured', () => {
    expect(code).toContain('What kind of principal is spending?');
    expect(code).toContain('inferred, not measured');
    expect(code).toContain('data.by_kind');
    expect(code).toContain('claimableShare(data)');
  });

  it('renders each kind basis with an explanation of what it rests on', () => {
    // A bucket built from ARN grammar and one built from our own naming must be
    // distinguishable on screen, or the label implies uniform confidence.
    expect(BASIS_LABEL['arn-structure']).toMatch(/rename cannot change/i);
    expect(BASIS_LABEL['naming-convention']).toMatch(/breaks it silently/i);
    expect(BASIS_LABEL['unclassified']).toMatch(/rather than guessed/i);
    expect(code).toContain('basis_mix');
    expect(code).toContain('BASIS_LABEL');
  });

  it("says the unclaimed callers are NOT a backlog, AND says why", () => {
    // The sentence is the deliverable: rendering 677 unmapped callers without it invents
    // 677 chores for an operator.
    expect(code).toContain('not a backlog of mapping work');
    // BOTH CLAUSES, found by mutation: asserting only the phrase above left the
    // EXPLANATORY sentence unguarded, so deleting the half that says *why* it is not a
    // backlog passed 32/32. A claim without its reason is the thing a reader distrusts
    // first, so it is the half most worth keeping.
    expect(code).toContain('driven by business use cases');
  });

  it('renders the kind ON each caller row, not only in the summary panel', () => {
    expect(code).toContain('row.principal_kind');
    expect(code).toContain('row.kind_basis');
  });
});

describe('the tier is published, not implied', () => {
  it('renders the derived tier on the header', () => {
    // A rendered string, so `codeOnly` is the right scope: this must reach the screen, and
    // a docblock mentioning "Tier 3" must not satisfy it.
    expect(code).toContain('Tier 3 · Derived');
  });

  it('states in the tooltip that this is not a per-caller meter reading', () => {
    expect(code).toContain("caller's bill");
  });

  it('renders the server token-basis note rather than restating the method locally', () => {
    // The imprecision travels with the figures from the server, so the two cannot drift.
    expect(code).toContain('data.token_basis_note');
  });

  it('renders the server reconcile statement verbatim IN BOTH ARMS', () => {
    // COUNTED, NOT `toContain`. A single `toContain` survived deleting the footer copy,
    // because the withheld arm's copy satisfied it -- this repo's "when a guard must exist
    // in two places, count the matches" rule, caught here by mutation.
    //
    // Both sites are load-bearing and they serve different readers: the WITHHELD arm needs
    // it to explain why the table is absent, and the method footer needs it so an operator
    // reading a published figure can see the identity it rests on.
    const hits = code.match(/data\.reconcile_statement/g) ?? [];
    expect(hits).toHaveLength(2);
  });

  it('names the unapportionable total on screen', () => {
    // $27,613 of measured spend once rendered as $0.00 because untagged Cost Explorer
    // groups were skipped. This figure is that defect's memorial and must be visible.
    expect(code).toContain('data.unapportionable_usd');
    expect(code).toContain('Unapportionable');
  });
});

describe('the expensive read is operator-triggered', () => {
  it('does not fetch on mount', () => {
    // One Cost Explorer call plus one Logs Insights query PER REGION WITH SPEND. This
    // module's history includes a page firing 75 concurrent requests and killing the ASGI
    // server, so an effect that runs the read unconditionally on arrival is a regression.
    // The only effect present must be guarded by `hasRun`.
    expect(code).toContain('if (hasRun)');
    expect(code).not.toMatch(/useEffect\(\s*\(\)\s*=>\s*\{\s*void run\(/);
  });

  it('says what the read costs before running it', () => {
    expect(code).toContain('logs:StartQuery');
    expect(code).toContain('Not run yet');
  });

  it('a failed read is reported as unread, not as zero spend per caller', () => {
    expect(code).toContain('not</strong> a finding of zero spend per caller');
  });
});

describe('the mapping vocabulary keeps UNKNOWN apart from unattributed', () => {
  it('styles rules-unreadable differently from no-rule-matched', () => {
    // An amber "unknown" must not read like a grey "nobody claimed it": the operator's
    // next action differs (fix a permission vs. write a rule). This is the same
    // measured/unmeasured split the backend's MAP_* vocabulary enforces.
    const unreadable = code.indexOf("'rules-unreadable'");
    const unmapped = code.indexOf("'no-rule-matched'");
    expect(unreadable).toBeGreaterThan(-1);
    expect(unmapped).toBeGreaterThan(-1);
    expect(code).toContain('Unknown');
    expect(code).toContain('amber');
  });

  it('renders the census as three counted buckets', () => {
    expect(code).toContain('data.attributed_count');
    expect(code).toContain('data.unmapped_count');
    expect(code).toContain('data.unknown_count');
  });
});


// ═══════════════════════════════════════════════════════════════════════════════
// The Kubernetes sub-rollup and the two new vocabulary values
// ═══════════════════════════════════════════════════════════════════════════════
//
// All three reached the response before anything rendered them, which is Class 3 of this
// module's own honesty taxonomy -- a backend field the surface drops. These pin the
// surface so the backend and the UI cannot drift apart again.

describe('Kubernetes spend by namespace and service account', () => {
  const code = codeOnly(raw);

  it('renders the sub-rollup, and only when there is Kubernetes spend', () => {
    expect(code).toContain('kubernetes_by_workload');
    // Guarded on length, so an estate with no EKS shows nothing rather than an empty
    // table -- which would read as a gap in AVA instead of an absence of pods.
    expect(code).toMatch(/kubernetes_by_workload\?\.length > 0/);
  });

  it('keys the undetermined caveat off `determined`, never off the label text', () => {
    // The backend owns that bucket's label. A consumer string-matching it would break the
    // moment it is reworded, and would silently stop caveating a row that needs it.
    expect(code).toMatch(/!w\.determined/);
    expect(code).not.toContain('namespace undetermined');
  });

  it('shows an em dash rather than $0.00 for an unapportioned row', () => {
    // A workload nobody has costed and one that cost nothing are different facts; $0.00
    // on a chargeback line claims the workload was free.
    expect(code).toMatch(/w\.cost_usd === null \? '—' : usd\(w\.cost_usd\)/);
  });

  it('explains that a large undetermined share is expected', () => {
    // Without this an operator reads the biggest line as a defect in AVA. It is a
    // property of how EKS mints identities.
    expect(raw).toMatch(/truncates/);
  });
});

describe('new classification vocabulary is rendered, not left as a raw slug', () => {
  const code = codeOnly(raw);

  it('labels kind-not-claimable, and in AMBER rather than grey', () => {
    // This file's own header says an amber "unknown" must not read like a grey "nobody
    // claimed it", because the operator's next action differs. A refused rule has a
    // specific action -- reclassify the caller, or set claims_overhead -- so grey would
    // send them to write a rule that already exists.
    expect(code).toContain("'kind-not-claimable'");
    const idx = code.indexOf("'kind-not-claimable'");
    const block = code.slice(idx, idx + 400);
    expect(block).toContain('amber');
    expect(block).not.toContain('slate-50 text-slate-600');
  });

  it('labels operator-declared and does not colour it as unclassified', () => {
    // A declaration is neither inference. Falling through to the grey "unclassified"
    // bucket would render a deliberate assertion as "nothing classified it".
    expect(code).toContain("'operator-declared'");
    // Sliced rather than matched across lines: the colour sits on the next line after the
    // comparison, and a regex spanning that newline is both brittle and easy to get wrong.
    const decl = code.lastIndexOf("'operator-declared'");
    expect(code.slice(decl, decl + 200)).toContain('bg-sky');
  });
});

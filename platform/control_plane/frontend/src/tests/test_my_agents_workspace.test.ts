/**
 * Gates for the BUILDER workspace ("My Agents"), added 2026-10-27.
 *
 * Two halves:
 *
 *  1. `myAgentsDerive` — every number that reaches the screen. These are the honesty rules
 *     that need a test rather than a comment: an unmeasured input is EXCLUDED, a MEASURED
 *     ZERO survives, three buckets never two, and a share names its denominator.
 *
 *  2. The workspace's STRUCTURAL contract, read off the source: the toggle navigates rather
 *     than hiding panels with CSS, only the active workspace's panels are mounted, and the
 *     chooser is still rendered.
 *
 * EVERY FIXTURE BELOW CROSSES THE BOUNDARY ITS FUNCTION BRANCHES ON. That is the point of
 * the `0` / `1` and `null` / `0` pairs that look redundant: a fixture that never crosses the
 * branch makes a gate that cannot fail, and five of those were found in one night across
 * four agents — every one by mutation, none by inspection.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  UNMEASURED,
  NOT_DETERMINED_SENTINEL,
  textOrAbsent,
  fmtCount,
  sharePct,
  buckets,
  bucketsPartition,
  coverage,
  rowBucket,
  rowBucketCounts,
  fieldCensus,
  policyCensus,
  fleetOriginDenominator,
  invocationAttributionState,
  AGENT_FIELDS,
  type AgentRowLike,
  type SummaryLike,
  type OriginLike,
} from '../components/govern/operations/myAgentsDerive';
import { TABS, WORKSPACES, viewsOf, hubHref, isOpsView } from '../components/govern/OperationsLanding';

const SRC = join(__dirname, '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');
/** Source with block and line comments stripped, so a gate cannot be satisfied by prose. */
const code = (rel: string) =>
  read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// The live shape, measured 2026-10-27 against the running stack:
//   /govern/fleet/summary      in_inventory 30, not_in_inventory 8, inventory_unreadable 0,
//                              inventory_measured 38, total 38, use_case_resolution_measured true
//   /govern/fleet/exceptions   38 rows; 30 carry use_case_id/owner/environment, 8 carry none;
//                              has_policy = 7 false + 31 null + 0 true; risk_score = 7 of 38;
//                              business_unit = 27 x "not determined"
const LIVE_SUMMARY: SummaryLike = {
  total: 38,
  in_inventory: 30,
  not_in_inventory: 8,
  inventory_unreadable: 0,
  inventory_measured: 38,
  use_case_resolution_measured: true,
};

function row(over: Partial<AgentRowLike> = {}): AgentRowLike {
  return {
    id: 'agentcore-x',
    name: 'x',
    business_unit: NOT_DETERMINED_SENTINEL,
    environment: null,
    scope_level: null,
    risk_score: null,
    open_incidents: null,
    has_policy: null,
    ...over,
  };
}

describe('textOrAbsent: the string sentinel is NOT a value', () => {
  it('maps the backend sentinel to null, and a real team name to itself', () => {
    // THE BOUNDARY: the sentinel is TRUTHY, so `if (v)` passes it through. 27 of 38 agents
    // carry it, so treating it as a value prints "not determined" as a team name on 71% of
    // the fleet. The paired positive case is what stops the function being `() => null`.
    expect(textOrAbsent(NOT_DETERMINED_SENTINEL)).toBeNull();
    expect(textOrAbsent('  Not Determined  ')).toBeNull(); // trimmed + case-insensitive
    expect(textOrAbsent('soc')).toBe('soc');
    expect(textOrAbsent('')).toBeNull();
    expect(textOrAbsent('   ')).toBeNull();
    expect(textOrAbsent(null)).toBeNull();
    expect(textOrAbsent(undefined)).toBeNull();
    // A sentinel-like string that is NOT the sentinel must survive, or the predicate is too
    // wide — 'not determined yet' is a different string and would be a real value.
    expect(textOrAbsent('not determined yet')).toBe('not determined yet');
  });
});

describe('fmtCount / sharePct: a measured zero survives, an unmeasured one is excluded', () => {
  it('prints a measured 0 as "0" and an unmeasured one as the em dash', () => {
    // THE BOUNDARY: `0` is falsy. `n || UNMEASURED` passes the second case and FAILS the
    // first, and the first is the one that matters — `inventory_unreadable: 0` is the best
    // news on this page.
    expect(fmtCount(0)).toBe('0');
    expect(fmtCount(null)).toBe(UNMEASURED);
    expect(fmtCount(undefined)).toBe(UNMEASURED);
    expect(fmtCount(16158)).toBe((16158).toLocaleString());
  });

  it('a zero numerator is a real 0.0%, a zero DENOMINATOR is unmeasured', () => {
    // Two different zeros, and merging them is the bug: 0/38 is a measured 0.0%, while
    // 30/0 is Infinity and 0/0 is NaN — `NaN.toFixed(1)` renders the literal "NaN".
    expect(sharePct(0, 38)).toBe('0.0%');
    expect(sharePct(30, 38)).toBe('78.9%');
    expect(sharePct(8, 38)).toBe('21.1%');
    expect(sharePct(30, 0)).toBe(UNMEASURED);
    expect(sharePct(0, 0)).toBe(UNMEASURED);
    expect(sharePct(null, 38)).toBe(UNMEASURED);
    expect(sharePct(30, null)).toBe(UNMEASURED);
  });
});

describe('the three inventory buckets', () => {
  it('lifts the live payload, and an absent summary is all-null not all-zero', () => {
    const b = buckets(LIVE_SUMMARY);
    expect(b).toEqual({ attributable: 30, untagged: 8, unreadable: 0, measured: 38, total: 38 });
    // THE BOUNDARY: a failed fleet read and a fleet of zero agents are opposite conditions.
    // An all-zero fallback would render "0 untagged agents", which is a clean bill of health
    // taken from a read that never happened.
    expect(buckets(null)).toEqual({
      attributable: null, untagged: null, unreadable: null, measured: null, total: null,
    });
  });

  it('partitions over `measured`, and NEVER returns true by arithmetic over nulls', () => {
    expect(bucketsPartition(buckets(LIVE_SUMMARY))).toBe(true);
    // THE BOUNDARY, and the trap: in JS `null + null === 0`, so a naive sum has `0 === 0`
    // evaluate TRUE for a read that measured nothing. This fixture crosses exactly that.
    expect(
      bucketsPartition({ attributable: null, untagged: null, unreadable: null, measured: 0, total: 0 }),
      'all-null counts must never report a perfect partition over an empty measurement',
    ).toBe(false);
    // A genuinely broken partition is false too, so the gate is not just a null check.
    expect(bucketsPartition({ attributable: 30, untagged: 8, unreadable: 0, measured: 37, total: 38 }))
      .toBe(false);
    // And one unmeasured member is enough to refuse.
    expect(bucketsPartition({ attributable: 30, untagged: 8, unreadable: null, measured: 38, total: 38 }))
      .toBe(false);
  });

  it('coverage is THREE-valued: complete and unknown must never merge', () => {
    // THE BOUNDARY the boolean version gets wrong. `!hasUnreadable` is TRUE both for a
    // measured 0 and for null, because `null > 0` is FALSE in JS — so a boolean hands a
    // green "complete" to a read where nobody looked.
    expect(coverage(0)).toBe('complete');
    expect(coverage(null)).toBe('unknown');
    expect(coverage(undefined)).toBe('unknown');
    expect(coverage(1)).toBe('floor');
    expect(coverage(7)).toBe('floor');
  });
});

describe('rowBucket: a null use_case_id is only a FINDING when the fleet read was complete', () => {
  it('is attributable whenever the row carries a tag, whatever the fleet count says', () => {
    expect(rowBucket('uc-24120035db', 0)).toBe('attributable');
    expect(rowBucket('uc-24120035db', 7)).toBe('attributable');
    expect(rowBucket('uc-24120035db', null)).toBe('attributable');
    // The sentinel is not a use-case id.
    expect(rowBucket(NOT_DETERMINED_SENTINEL, 0)).toBe('untagged');
    expect(rowBucket('', 0)).toBe('untagged');
  });

  it('untagged ONLY on a measured-zero fleet unreadable count', () => {
    // THE BOUNDARY, and the whole reason this function takes a second argument.
    // `/govern/fleet/exceptions` rows carry no per-row `scope_source`, so a null
    // `use_case_id` is ambiguous. `inventory_unreadable === 0` is the ONLY value that
    // resolves it, because it says no agent in the fleet was unreadable.
    expect(rowBucket(null, 0)).toBe('untagged');
    // 0 -> 1 is the crossing. Not hypothetical: `/govern/inventory-gate/status` reports 7
    // unreadable over the SAME estate where `/govern/fleet/summary` reports 0, because it
    // reads `ListAgents` summaries that carry no ARN (both measured 2026-10-27).
    expect(rowBucket(null, 1)).toBe('indeterminate');
    expect(rowBucket(null, 7)).toBe('indeterminate');
    // And an UNMEASURED fleet count is not a zero.
    expect(rowBucket(null, null)).toBe('indeterminate');
    expect(rowBucket(null, undefined)).toBe('indeterminate');
  });

  it('counts the live roster into 30 / 8 / 0 and the three always partition', () => {
    const roster = [
      ...Array.from({ length: 30 }, (_, i) => row({ id: `a${i}`, use_case_id: `uc-${i}` })),
      ...Array.from({ length: 8 }, (_, i) => row({ id: `b${i}`, use_case_id: null })),
    ];
    const c = rowBucketCounts(roster, 0);
    expect(c).toEqual({ attributable: 30, untagged: 8, indeterminate: 0, total: 38 });
    expect(c.attributable + c.untagged + c.indeterminate).toBe(c.total);

    // THE BOUNDARY: the SAME roster against a non-zero fleet unreadable count moves all 8
    // out of the finding bucket and into the unknown one. A gate that only ran the first
    // case would pass with the second argument ignored entirely.
    const d = rowBucketCounts(roster, 7);
    expect(d).toEqual({ attributable: 30, untagged: 0, indeterminate: 8, total: 38 });
    expect(d.attributable + d.untagged + d.indeterminate).toBe(d.total);
  });
});

describe('policyCensus: existence is not coverage, and false is not null', () => {
  it('splits true / false / null into three, never two', () => {
    const roster = [
      ...Array.from({ length: 7 }, (_, i) => row({ id: `f${i}`, has_policy: false })),
      ...Array.from({ length: 31 }, (_, i) => row({ id: `n${i}`, has_policy: null })),
    ];
    // The live estate: 7 measured-absent, 31 unreadable, ZERO attached.
    expect(policyCensus(roster)).toEqual({ attached: 0, absent: 7, unmeasured: 31, total: 38 });

    // THE BOUNDARY: `null` is falsy, so an `if (r.has_policy) ... else` files all 31
    // unreadable agents as measured-absent — a governance finding manufactured from an IAM
    // gap, in the alarming direction. This fixture crosses true/false/null in one roster, so
    // collapsing ANY pair changes the result.
    const mixed = [row({ has_policy: true }), row({ has_policy: false }), row({ has_policy: null })];
    expect(policyCensus(mixed)).toEqual({ attached: 1, absent: 1, unmeasured: 1, total: 3 });
  });
});

describe('fieldCensus: an unavailable field is an explicit measurement, not a blank', () => {
  it('counts false and 0 as MEASURED, and the sentinel as unmeasured', () => {
    // THE BOUNDARY, three ways in one row:
    //   has_policy === false  -> measured (a read that found nothing attached)
    //   scope_level === 0     -> measured (0 is a value; `|| 0` would hide an unscored agent)
    //   risk_score === 0      -> measured (0 is the LOWEST risk tier, not "unknown")
    //   business_unit sentinel-> UNmeasured, despite being a truthy string
    const r = row({
      has_policy: false,
      scope_level: 0,
      risk_score: 0,
      open_incidents: 0,
      business_unit: NOT_DETERMINED_SENTINEL,
    });
    const c = fieldCensus([r]);
    const by = (k: string) => c.find((f) => f.key === k)!;
    expect(by('has_policy').measured, 'has_policy=false is a MEASURED absence').toBe(1);
    expect(by('scope_level').measured, 'scope_level=0 is a measured value').toBe(1);
    expect(by('risk_score').measured, 'risk_score=0 is the lowest tier, not unknown').toBe(1);
    expect(by('open_incidents').measured).toBe(1);
    expect(by('business_unit').measured, 'the "not determined" sentinel is UNmeasured').toBe(0);
    expect(by('business_unit').unmeasured).toBe(1);
    // A real team name crosses back.
    expect(fieldCensus([row({ business_unit: 'soc' })]).find((f) => f.key === 'business_unit')!.measured)
      .toBe(1);
  });

  it('measured + unmeasured === total for every field, on a mixed roster', () => {
    const roster = [
      row({ use_case_id: 'uc-1', owner: 'Head of SecOps', environment: 'prod', scope_level: 3 }),
      row({ use_case_id: null, owner: null, environment: null, scope_level: null }),
    ];
    for (const f of fieldCensus(roster)) {
      expect(f.measured + f.unmeasured, `${f.key} must partition the roster`).toBe(f.total);
      expect(f.total).toBe(2);
    }
  });

  it('every field names the method behind it, so no number appears without its detector', () => {
    for (const f of AGENT_FIELDS) {
      expect(f.method.length, `${String(f.key)} has no method string`).toBeGreaterThan(10);
    }
    // The four inherited fields must SAY they are the use case's, not the agent's — "owner"
    // on an agent row otherwise reads as someone who owns that runtime.
    for (const k of ['owner', 'technical_owner'] as const) {
      expect(
        AGENT_FIELDS.find((f) => f.key === k)!.method.toLowerCase(),
        `${k} must declare that it is declared on the use case, not the agent`,
      ).toContain('use case');
    }
  });
});

describe('invocation attribution: the denominator rule, made executable', () => {
  const measuredZero: OriginLike = {
    total: 332, fleet_origin: 0, measured: true,
    predicate: "STS session name begins 'BedrockAgentCore-'",
  };

  it('refuses a denominator of zero, of unmeasured, and of absent', () => {
    // THE BOUNDARY: 0 -> 1. The live state is the measured zero (0 of 332 fleet-origin over
    // 24h, 2026-10-27), and a share over it is UNDEFINED rather than 0% — which is why this
    // returns null and the screen renders no per-agent figure at all.
    expect(fleetOriginDenominator(measuredZero)).toBeNull();
    expect(fleetOriginDenominator({ ...measuredZero, fleet_origin: 1 })).toBe(1);
    expect(fleetOriginDenominator({ ...measuredZero, fleet_origin: 15 })).toBe(15);
    // `measured: false` carries no information even with a positive count.
    expect(fleetOriginDenominator({ ...measuredZero, fleet_origin: 15, measured: false })).toBeNull();
    expect(fleetOriginDenominator(null)).toBeNull();
    expect(fleetOriginDenominator(undefined)).toBeNull();
  });

  it('the four states are distinct — unread and measured-zero must never merge', () => {
    // These two are opposite conditions: "we could not read invocation origin" and "we read
    // it and nothing came from the fleet". A fall-through onto either a reassuring verdict
    // ("no unattributed traffic") or an alarming one ("the fleet is dark") is wrong about one.
    expect(invocationAttributionState(null)).toBe('unread');
    expect(invocationAttributionState(undefined)).toBe('unread');
    expect(invocationAttributionState({ ...measuredZero, measured: false })).toBe('unmeasured');
    expect(invocationAttributionState(measuredZero)).toBe('measured-zero');
    expect(invocationAttributionState({ ...measuredZero, fleet_origin: 15 })).toBe('scopeable');
    // All four are different, which is what stops a 4-arm function degenerating to 2.
    expect(new Set([
      invocationAttributionState(null),
      invocationAttributionState({ ...measuredZero, measured: false }),
      invocationAttributionState(measuredZero),
      invocationAttributionState({ ...measuredZero, fleet_origin: 15 }),
    ]).size).toBe(4);
  });

  it('the derive module quotes NO invocation figure of its own', () => {
    // The authoritative sentence is `AGENT_ATTRIBUTION_NOTE`
    // (backend/src/services/govern_invocations_service.py:225), fetched and rendered
    // verbatim by MyAgents.tsx. A second copy of its figures in frontend source is the
    // thing that rots — a false claim once reached SIX rendered strings and SIX code
    // comments this way. So the numbers must appear in NEITHER file as a rendered string.
    //
    // Anchored on the DIGITS, not on a word: the prose in both files legitimately discusses
    // attribution, and a word match would be satisfied by a comment.
    const derive = code('components/govern/operations/myAgentsDerive.ts');
    const view = code('components/govern/operations/MyAgents.tsx');
    /**
     * WIDENED after mutation: the first versions were `/16[,_]?158/` and `/0\.09\s*%/`, and
     * `/0\.09\s*%/` SURVIVED both `".09%"` (no leading zero — reads identically) and
     * `"0.09 percent"` (spelled out). A negative pinned to one spelling forbids almost
     * nothing while reading as coverage.
     *
     * So the match is on the DIGITS ALONE, with no assumption about what follows them.
     * `/0?\.09\b/` covers `0.09` and `.09` in any surrounding prose or punctuation.
     */
    for (const [name, src] of [['myAgentsDerive.ts', derive], ['MyAgents.tsx', view]] as const) {
      expect(src, `${name} must not hardcode the 16,158 invocation total`)
        .not.toMatch(/16[,_\s]?158/);
      expect(src, `${name} must not hardcode the 0.09 attribution share, in any spelling`)
        .not.toMatch(/0?\.09\b/);
    }
    // PRESENCE, paired with the absence above: the view must actually READ the note from the
    // payload, or "no hardcoded figure" would be satisfied by having no caveat at all.
    expect(view, 'MyAgents must read the backend attribution note off the wire')
      .toContain('usage_concentration?.agent_attribution');
  });
});

describe('the builder workspace is wired, and the toggle still mounts only one workspace', () => {
  /**
   * THE HUB IS TWO FILES SINCE 2026-12-10, so its source population is both of them.
   *
   * The nav metadata (`TABS`, `WORKSPACES`, the `icon: IconName` typing, the accent classes)
   * moved to `operations/opsHubNav.ts`; the renderer stayed in `OperationsLanding.tsx`. The
   * symbol imports above still resolve, because the old module re-exports everything — so
   * only the SOURCE-TEXT reads broke, and they broke by finding an empty population rather
   * than by finding a defect. Two of this file's assertions went red that way.
   *
   * Concatenated rather than re-pointed at the new file alone: these assertions span the nav
   * data AND the renderer that consumes it, and a gate that reads only one of the two would
   * go quietly vacuous the next time something moves between them.
   *
   * **ORDER MATTERS AND IT IS NOT COSMETIC: THE NAV FILE MUST COME FIRST.** One assertion
   * below slices the WORKSPACES registry between two anchors, `WORKSPACES: WorkspaceConfig[]
   * =` and `WORKSPACE_BY_ID`. With the renderer first, the start anchor resolved inside the
   * nav half while the END anchor matched the re-export/import list at the top of the
   * renderer — a LOWER index — so `slice(high, low)` returned an empty string and the
   * registry was never examined. Its own "the anchor moved" guard caught that; without it
   * the accent checks would have run over an empty set and passed, which is the
   * empty-population failure this file's other docblock already warns about.
   */
  const hub = read('components/govern/operations/opsHubNav.ts')
    + '\n' + read('components/govern/OperationsLanding.tsx');
  const hubCode = code('components/govern/operations/opsHubNav.ts')
    + '\n' + code('components/govern/OperationsLanding.tsx');
  const app = code('App.tsx');

  it('routes, canonical home and the chooser all agree', () => {
    expect(isOpsView('my-agents')).toBe(true);
    expect(hubHref('my-agents')).toBe('/govern/operations/builder?tab=my-agents');
    // The route must EXIST, or the toggle's fourth segment is a dead link.
    expect(app, 'App.tsx must serve /govern/operations/builder')
      .toContain('<Route path="/govern/operations/builder" element={<GovernWrapper><OpsWorkspace workspace="builder" /></GovernWrapper>} />');
    // The chooser is KEPT and now renders four cards, because it maps WORKSPACES.
    expect(WORKSPACES).toHaveLength(4);
    expect(WORKSPACES.map(w => w.id)).toEqual(['operator', 'assurance', 'builder', 'executive']);
    expect(hubCode, 'the chooser must still render a card per workspace')
      .toContain('data-ops-workspace-card={w.id}');
    // Every workspace in the toggle must be a workspace some TAB actually calls home, or a
    // segment would lead to a tab row assembled from nothing.
    const homes = new Set(TABS.map(t => t.workspace));
    for (const w of WORKSPACES) {
      expect(homes, `no TABS entry calls ${w.id} home`).toContain(w.id);
    }
  });

  it('the toggle is always visible, NAVIGATES, and carries no ?tab=', () => {
    /**
     * ANCHORED INSIDE THE TABLIST, which a mutation run proved is necessary. The first
     * version of this gate asserted `/WORKSPACES\.map\(\(w\) => \(\s*<Link/` and SURVIVED
     * deleting the toggle outright — because the CHOOSER at the bottom of this same file
     * maps `WORKSPACES` into `<Link>` with a byte-identical opening. A sibling's identical
     * line satisfied it, which is the exact failure mode these gates exist to avoid.
     *
     * So the window is the tablist container itself. `aria-label="AI Ops workspace"` is
     * unique to the toggle; the chooser's cards carry `data-ops-workspace-card` instead.
     */
    const toggle = hubCode.match(
      /aria-label="AI Ops workspace"[\s\S]*?<\/div>/,
    )?.[0];
    expect(toggle, 'the workspace tablist container is gone from the header').toBeTruthy();
    // `\b` is load-bearing on a POSITIVE assertion about an identifier: without it,
    // `/WORKSPACES\.map/` also matches `AUDIT_WORKSPACES.map` (verified: it does), so
    // iterating some OTHER module's registry here would pass a gate about this one.
    // The negative assertions further down deliberately keep NO anchor — for a
    // `.not.toMatch`, a wider pattern is the strict direction, so an unanchored `TABS\.map`
    // correctly also rejects `AUDIT_TABS.map`.
    expect(toggle!, 'the toggle must iterate WORKSPACES, so a fifth cannot be missed')
      .toMatch(/\bWORKSPACES\.map\(\(w\) => \(/);
    expect(toggle!, 'each segment must NAVIGATE to its workspace route')
      .toMatch(/to=\{`\/govern\/operations\/\$\{w\.id\}`\}/);
    expect(toggle!, 'each segment must be tagged for the DOM harness')
      .toContain('data-ops-workspace={w.id}');
    expect(toggle!).toContain("aria-current={w.id === workspace ? 'page' : undefined}");
    // No `?tab=` on the hop: a switch lands on the target's own default, which is by
    // construction its cheapest read. Carrying a tab across would either trip the
    // cross-workspace guard or land the reader on a panel they did not ask for.
    expect(toggle!, 'the toggle must not carry a ?tab= across workspaces')
      .not.toMatch(/\?tab=/);
  });

  it('no two workspaces share an accent, so the distinction is real and not just claimed', () => {
    /**
     * The EXECUTABLE form of a rule that was previously only prose — and the prose went
     * stale: a comment in `OperationsLanding.tsx` called executive blue "a DELIBERATE third
     * accent" and enumerated the personas it was distinguishing from, and adding `builder`
     * silently falsified both. The same mistake was live in SIX places in
     * `AuditIncidents.tsx`, which describes this module's accents from the outside.
     *
     * An ordinal claim about a registry cannot be type-checked and no test can see it. A
     * UNIQUENESS claim can be, so that is what this asserts. It fails the moment a fifth
     * workspace reuses an existing colour, which is the defect the prose was trying to
     * prevent.
     */
    const active = WORKSPACES.map(w => w.activeClass);
    const card = WORKSPACES.map(w => w.cardIconClass);
    expect(new Set(active).size, `two workspaces share an activeClass: ${active.join(' / ')}`)
      .toBe(WORKSPACES.length);
    expect(new Set(card).size, `two workspaces share a cardIconClass: ${card.join(' / ')}`)
      .toBe(WORKSPACES.length);
    /**
     * And every accent must be a LITERAL in SOURCE, not a constructed string — Tailwind
     * scans source text, so `border-${accent}-600` is never emitted into the stylesheet and
     * the tab renders with no active styling at all.
     *
     * CHECKED AGAINST THE SOURCE, not against `w.activeClass`. The first version of this
     * assertion read the runtime value and SURVIVED mutating the config to
     * `` `border-${'sky'}-600 text-sky-600` `` — because a template literal has already
     * EVALUATED by the time a test sees it, so the value never contains `${` no matter how
     * it was built. A runtime check for a build-time problem cannot fail.
     */
    /**
     * SCOPED TO THE REGISTRY BLOCK, then classified in three steps. Three collection traps
     * are avoided here deliberately, and two of them were real defects found by mutation in
     * the sibling gate over `AUDIT_WORKSPACES`:
     *
     *  1. OVER-COLLECTION. A file-wide scan can pick up styles that are not persona accents
     *     at all — the sibling's first version matched 5 assignments for 2 workspaces, the
     *     fifth being the INACTIVE tab style. Measured here: a file-wide scan collects
     *     exactly 8 for 4 workspaces and does NOT pick up this file's inactive style
     *     (`border-transparent …`), because that is inline in a ternary and carries no
     *     `activeClass:` prefix. So this file was never affected — but slicing to the
     *     registry makes the count an invariant instead of a coincidence.
     *
     *  2. TYPE DECLARATIONS. `activeClass: string;` / `cardIconClass: string;` in
     *     `WorkspaceConfig` match any `name:`-prefixed pattern. Slicing to the registry
     *     excludes them structurally rather than by requiring a quote.
     *
     *  3. A QUOTE-BALANCED VALUE PATTERN CANNOT MATCH WHAT IT CHECKS FOR. A collector like
     *     `(['"`])([^'"`]*)\1` excludes quote characters from the value — but a constructed
     *     class `` `border-${'sky'}-600` `` CONTAINS single quotes, so it is never
     *     collected, the interpolation assertion runs over an empty set, and the mutation it
     *     exists to catch PASSES. That is what happened in the sibling gate. This collector
     *     is deliberately NOT quote-balanced: it takes the right-hand side RAW to
     *     end-of-line and classifies afterwards.
     */
    const block = hubCode.slice(
      hubCode.search(/\bWORKSPACES:\s*WorkspaceConfig\[\]\s*=/),
      hubCode.search(/\bWORKSPACE_BY_ID\b/),
    );
    expect(block.length, 'the WORKSPACES registry block was not found — the anchor moved')
      .toBeGreaterThan(500);
    // RHS captured raw to end of line. No quote balancing, no value whitelist.
    const rhs = [...block.matchAll(/^\s*(?:activeClass|cardIconClass):\s*(.*)$/gm)].map(m => m[1]);
    expect(rhs.length, 'one activeClass + one cardIconClass per workspace')
      .toBe(WORKSPACES.length * 2);
    for (const v of rhs) {
      // (a) must OPEN with a quote character at all — catches a bare identifier.
      expect(v, `accent must be a quoted string literal: ${v}`).toMatch(/^['"`]/);
      // (b) must contain no interpolation — Tailwind never emits a constructed class.
      expect(v, `accent must not be a constructed class Tailwind cannot scan: ${v}`)
        .not.toMatch(/\$\{/);
      // (c) must carry a real Tailwind shade, so a truncated `border-sky-` cannot pass (a)
      //     and (b) while emitting nothing.
      expect(v, `accent must name a Tailwind shade (e.g. -600): ${v}`).toMatch(/-\d{2,3}\b/);
    }
  });

  it('every workspace lands on the FIRST view it lists, which is its cheapest read', () => {
    // Added after a mutation reordered the builder's views to put the 8.12s `attribution`
    // first while leaving `defaultView` correct, and SURVIVED. The tab row is the reading
    // order, so a reader scanning left-to-right would meet the expensive surface first even
    // though the page landed on the cheap one.
    //
    // All four workspaces already satisfy this, so it is an invariant and not a new rule.
    for (const w of WORKSPACES) {
      expect(
        viewsOf(w.id)[0],
        `${w.id} lists ${viewsOf(w.id)[0]} first but defaults to ${w.defaultView} — the tab order is the reading order and must lead with the default`,
      ).toBe(w.defaultView);
    }
  });

  it('ONLY the active workspace is mounted — no hidden-panel rendering', () => {
    // THE RULE THIS GATE EXISTS FOR, and it is measured rather than stylistic: a
    // hidden-but-mounted panel still runs its data hooks, so every workspace would pay every
    // workspace's reads, and one slow read poisons every later click in the hub via
    // threadpool saturation.
    //
    // `ViewBody` takes ONE view and switches on it, so exactly one body can exist. Asserted
    // on the signature, because that is the thing that would have to change.
    expect(hubCode).toMatch(/function ViewBody\(\{ view \}: \{ view: OpsView \}\)/);
    expect(hubCode).toContain('<ViewBody view={activeView} />');
    // ABSENCE, paired with the presence above: the two shapes that would break it are
    // rendering every view and hiding all but one. `hidden` and a `display: none` style on
    // the panel container are both ruled out.
    expect(hubCode, 'panels must not be rendered-then-hidden')
      .not.toMatch(/ViewBody[\s\S]{0,200}?\b(hidden|display:\s*['"]?none)\b/);
    expect(hubCode, 'the hub must not map every view into the panel area')
      .not.toMatch(/TABS\.map\([^)]*\)\s*=>\s*<ViewBody/);
  });

  it('the stale "nothing writes the use-case tag" claim is GONE from the file', () => {
    // The rule this enforces: a correction that lands only in a chat reply gets
    // re-introduced. The claim was in the docblock AND in a rendered string on the chooser
    // card, and each had been written as the explanation of a previous decision — so the
    // next author restating it was doing what the file said was true.
    //
    // Matched on the CLAIM, not on a shared keyword. `use-case tag` appears legitimately all
    // over this file (it is the thing the page is about), so the predicate is the specific
    // assertion that nothing writes it.
    expect(hub, 'the "nothing writes the use-case tag" claim must not survive anywhere in the file')
      .not.toMatch(/nothing writes the\s+(\*\s+)?use-case tag/i);
    expect(hub, 'the "the page would ship empty" conclusion must not survive either')
      .not.toMatch(/page would (ship|be) empty/i);
    // PRESENCE, paired with both absences: the correction has to be stated, not just the
    // false claim removed. Removing the whole section would otherwise pass.
    expect(hub, 'the docblock must record WHY the decision changed')
      .toMatch(/use_case_resolution_measured/);
    expect(hub, 'the docblock must record that invocation-level attribution is still poor')
      .toMatch(/invocation-level attribution is (still )?poor/i);
  });

  it('icon names stay TYPE-CHECKED, with no cast to re-open the blank-glyph defect', () => {
    // NOT a "does this icon exist" check. `PATHS` is declared
    // `Record<IconName, React.ReactNode>` (icons.tsx:152), so TypeScript already proves
    // every union member has a path — a gate asserting that could never fail, and an
    // unfailable gate is worse than none.
    //
    // The failable thing is the CAST, which is the shape the defect actually took: `icon`
    // was typed as a bare `string` and the renderer did `tab.icon as any`, so
    // `presentation-chart-line` compiled, `PATHS[name]` resolved to `undefined`, and the
    // Metrics tab shipped an empty <svg>. Nothing could report it. Three group headers
    // elsewhere went blank the same way on `'cpu'`, `'chart'` and `'currency'`.
    //
    // `[^}]*` and NOT `[\s\S]*?`. A mutation widening `TabConfig.icon` to `string` SURVIVED
    // the lazy version, because the match simply ran past TabConfig's closing brace and
    // found `icon: IconName;` inside the sibling `WorkspaceConfig`. The character class is
    // what keeps each assertion inside the interface it names.
    expect(hubCode, 'TabConfig.icon must be IconName, not a bare string')
      .toMatch(/interface TabConfig \{[^}]*icon: IconName;/);
    expect(hubCode, 'WorkspaceConfig.icon must be IconName, not a bare string')
      .toMatch(/interface WorkspaceConfig \{[^}]*icon: IconName;/);
    // ABSENCE, paired with the two presences: no cast may smuggle an unchecked name back in.
    // `\s+`, not a literal space: `/as any/` SURVIVED both `as  any` (two spaces, a hand-edit
    // or formatter artefact) and `as\n        any` (prettier wrapping a long line). In JS
    // `\s` already matches a newline, so one pattern covers both.
    expect(hubCode, 'no `as any` may re-open the blank-glyph defect')
      .not.toMatch(/\bas\s+any\b/);
    expect(hubCode, 'no cast to IconName either — that defeats the union just as well')
      .not.toMatch(/\bas\s+IconName\b/);
    // And the toggle must actually RENDER the typed field, or typing it proves nothing.
    expect(hubCode).toMatch(/<Icon name=\{w\.icon\}/);
  });

  it('MyAgents reads fleet/exceptions and NOT the endpoint that fabricates a 100% success rate', () => {
    const view = code('components/govern/operations/MyAgents.tsx');
    // Whitespace-tolerant: the calls are chained across lines (`governFleetApi\n.summary()`),
    // so an exact substring would fail on a formatting change that altered nothing real.
    // This is the mirror of the over-narrow NEGATIVES fixed above — a positive pinned to one
    // spelling is just as brittle, it merely fails loudly instead of passing silently.
    expect(view).toMatch(/governFleetApi\s*\.\s*exceptions\s*\(\)/);
    expect(view).toMatch(/governFleetApi\s*\.\s*summary\s*\(\)/);
    expect(view).toMatch(/governModelsApi\s*\.\s*invocations\s*\(\)/);
    /**
     * THE REFUSAL, as a gate. `/govern/operations/fleet/agents` emits `success_rate_pct:
     * 100.0` and `health_score: 50` for an agent that was never invoked, from non-optional
     * Pydantic fields a null cannot travel through — bit-identical whether the agent is idle
     * or the CloudWatch call threw.
     *
     * WIDENED after mutation: the first version was pinned to ONE accessor spelling on ONE
     * imported object, and it SURVIVED all three plausible ways the endpoint actually gets
     * called — `client.get("/api/v1/govern/operations/fleet/agents")`, an aliased
     * `opsApi.fleetAgents()`, and the interpolated per-agent detail path. It forbade almost
     * nothing while reading as coverage.
     *
     * Now TWO independent predicates, because neither alone covers both shapes: the PATH
     * (catches every raw, templated and detail-route form regardless of client object) and
     * the ACCESSOR NAME with any receiver (catches a typed call that never spells the path).
     */
    expect(view, 'MyAgents must not read the defaulted per-agent health endpoint, by path')
      .not.toMatch(/operations\/fleet\/agents/);
    expect(view, 'nor by any accessor named for it, whatever object it hangs off')
      .not.toMatch(/\.\s*(fleetAgents|agentDetail)\s*\(/);
    expect(view, 'and must not render a success rate from it')
      .not.toMatch(/success_rate_pct|health_score/);
    /**
     * Three independent reads must keep three independent liveness flags — `live` is never
     * borrowed across payloads. Checked PER READ ARM, which is the property itself.
     *
     * Two earlier versions of this gate were both wrong, and each failed differently:
     *
     *  1. It checked each setter NAME was present anywhere in the file, and SURVIVED
     *     replacing the `setRowsLive(...)` call with `setSummaryLive(...)` — the name still
     *     appeared in its `useState` destructuring line. A declaration satisfied a gate
     *     about a call.
     *  2. It then pinned each setter to a textual argument (`s.value.summary.live === true`).
     *     That worked only while one `Promise.allSettled` gave the three payloads distinct
     *     names. Removing the barrier gave each `.then((r) => …)` arm its own `r`, so two
     *     correct calls are now textually IDENTICAL (`setRowsLive(r.live === true)` and
     *     `setInvLive(r.live === true)`) and the pairing became meaningless.
     *
     * So: slice `load()` into one segment per read, and require each segment to set EXACTLY
     * ONE liveness flag — with all three set across the whole body. That holds regardless of
     * how the promises are named or chained, and it fails if any arm sets two flags, or if
     * two arms set the same one.
     */
    const loadBody = view.slice(
      view.indexOf('const load = useCallback'),
      view.indexOf('useEffect('),
    );
    expect(loadBody.length, 'the load() body was not found — the anchor moved')
      .toBeGreaterThan(400);
    const LIVE_SETTERS = ['setSummaryLive', 'setRowsLive', 'setInvLive'] as const;
    const segments = loadBody.split(/\bgovern(?:Fleet|Models)Api\b/).slice(1);
    expect(segments.length, 'expected exactly one read segment per panel').toBe(3);
    for (const [idx, seg] of segments.entries()) {
      const set = LIVE_SETTERS.filter(s => seg.includes(s));
      expect(
        set.length,
        `read #${idx + 1} sets ${set.length} liveness flags (${set.join(', ') || 'none'}) — each read must set exactly its own`,
      ).toBe(1);
    }
    // PRESENCE across the whole body, paired with the per-segment uniqueness above: without
    // this, two arms both setting `setSummaryLive` would still give "exactly one each".
    for (const s of LIVE_SETTERS) {
      expect(loadBody, `${s} is never called — one panel's liveness is unset or borrowed`)
        .toContain(s);
    }
    /**
     * NO BARRIER: the three reads must settle INDEPENDENTLY.
     *
     * This gate used to assert `toContain('Promise.allSettled')`, which was gating the
     * DEFECT rather than the property. `allSettled` resolves only when the slowest member
     * does, so with `fleet/summary` at 37.1s cold against `fleet/exceptions` at 0.19s and
     * `models/invocations` at 1.67s (measured 2026-10-27), the roster and the attribution
     * note were held on Pending for 68s after their own data had arrived. The identical
     * shape was fixed in `CapacityManagement.tsx` behind a 70s quotas read.
     *
     * The virtue that assertion was reaching for — one failed read must not blank the other
     * panels — comes from handling each REJECTION separately, not from awaiting together.
     * So: forbid the barrier, and require a per-read `.catch()` for each of the three.
     */
    expect(view, 'awaiting all three together holds every panel behind the slowest read')
      .not.toMatch(/Promise\.(all|allSettled|any|race)\s*\(/);
    // Each read must have its own terminal arms, or a failure in one blanks or hangs another.
    const arms = view.match(/\.catch\(\(\)\s*=>\s*\{/g) ?? [];
    expect(arms.length, 'each of the three reads needs its OWN catch arm')
      .toBe(3);
    const settles = view.match(/\.finally\(\(\)\s*=>\s*set\w+Loading\(false\)\)/g) ?? [];
    expect(settles.length, 'each read must clear only its OWN loading flag')
      .toBe(3);
  });
});

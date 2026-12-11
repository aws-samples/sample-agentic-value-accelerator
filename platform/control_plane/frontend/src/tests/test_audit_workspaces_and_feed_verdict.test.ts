/**
 * Audit & Incidents — the persona-workspace restructure, and the badge defect it uncovered.
 *
 * D5  ONE FEED STILL CARRIED TWO VERDICTS, IN THE ONE FILE THE EARLIER FIX DID NOT REACH.
 *     `AuditMetricsPanel` and the old page header were both moved onto the shared tested rule
 *     `auditBadgeState` (`live && seeded === 0`) after they rendered "Live · 21 live events"
 *     and "Demo · 4 of 21 are seed" about the same payload. The gate written for that fix
 *     (D4, in test_audit_trail_persisted_and_art73_restatement.test.ts) reads ONLY
 *     `metrics/AuditMetricsPanel.tsx`. `AuditIncidents.tsx` carried the identical construct —
 *     `{isLive ? (<LiveDataBadge ...`, on the Event Trend card — and no gate looked at it.
 *
 *     MEASURED in the real UI on 2026-10-27 (Playwright, 1440x1000, host Vite on :3000,
 *     `/govern/audit?tab=trail`), with the live feed returning
 *     `{live: true, seeded: 4, measured: 17, total: 21}`:
 *         "Demo"              at y=75    (page header, via auditBadgeState)
 *         "Live (Audit API)"  at y=2854  (Event Trend card, via bare isLive)
 *     2,779px apart in one 4250px scroll container, both describing the same 21 rows, and the
 *     Live badge's own detail text counted all 21 as measured.
 *
 *     The fix is structural rather than another copy of the condition: there is now exactly
 *     ONE feed-verdict component in the file (`AuditFeedBadge`), so a second verdict cannot be
 *     written by adding a second panel. These gates pin that there is one, that it selects
 *     from `auditBadgeState`, and that the old construct is gone from BOTH files.
 *
 * D6  THE WORKSPACE REGISTRY HAS TO BE INTERNALLY CONSISTENT OR DEEP LINKS ROT SILENTLY.
 *     Every surface declares a canonical `workspace`, and `auditHubHref` is the only place
 *     the view-to-path mapping is written. If a view is in `TABS` but in no workspace's
 *     `groups`, it is unreachable by click while still being a valid `?tab=` target — a URL
 *     that resolves to a workspace that does not mount it. The cross-workspace guard then
 *     redirects it forever. These gates make that state a test failure.
 *
 * D7  THE LATENCY CONTRACT DECIDES WHAT THE EXECUTIVE WORKSPACE MOUNTS, AND IT IS A LEDGER.
 *     The leadership workspace is sub-second reads only. `EXECUTIVE_RULINGS` carries ONE ROW
 *     PER SURFACE — admitted or not, each with a measured figure and the method behind it —
 *     and `executiveAdmissions()` derives the admitted set from it. The gates below pin the
 *     two halves of that contract against each other: the workspace must mount exactly the
 *     admitted set, so a surface cannot be promoted onto a sub-second page without a ruling
 *     that admits it, and cannot be admitted without being mounted.
 *
 *     THIS GATE USED TO ASSERT THE OPPOSITE: it pinned the workspace's ABSENCE, forbade its
 *     route, and required the chooser to render a card arguing for that absence. The retracted
 *     wording is deliberately not reproduced anywhere — a verbatim copy of a withdrawn claim
 *     is what the next author finds and restates, and a gate below now forbids it in the
 *     source. That verdict was reached from COLD figures for endpoints the backend PRE-WARMS,
 *     which is a real effect, but it discarded the one surface that clears the bar
 *     unconditionally:
 *     `govern/audit/events/feed` is absent from the pre-warm plan entirely and measured
 *     27ms-516ms across 17 host curls on 2026-10-27. The corrected position is encoded in
 *     three places on purpose — the registry, this gate, and the rendered ledger — because a
 *     correction that lands in only one of them gets re-introduced by the next author reading
 *     another.
 *
 *     The pre-warm exclusion rule is NOT a guess either. On 2026-10-27 the pre-warmer logged
 *     `cycle 334s (sweep 184.1s + interval 150s) >= the 300s TTL floor` at ERROR, two further
 *     sweeps at `thin` (97% and 82%), and named `govern/audit/posture` its slowest member at
 *     62.5s. A host curl of that endpoint then returned 11.914s cold. So a pre-warmed read is
 *     not a sub-second read; it is a read that is usually fast.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import {
  TABS,
  AUDIT_WORKSPACES,
  AUDIT_VIEWS,
  EXECUTIVE_RULINGS,
  executiveAdmissions,
  auditViewsOf,
  auditHubHref,
  isAuditView,
  resolveAuditView,
  type AuditView,
} from '../components/govern/AuditIncidents';
import { auditBadgeState } from '../components/govern/auditLog';
import { codeOnly } from './sourceText';

const SRC = join(__dirname, '..');

/**
 * COMMENTS STRIPPED. Not optional: this file's docblocks QUOTE the constructs the negative
 * assertions below forbid — `{isLive ? (<LiveDataBadge` appears verbatim in the explanation of
 * what was removed, and `seeded === 0` appears in the sentence naming the shared rule. Read
 * raw, every negative gate here would fail on its own explanation, which is the trap
 * CLAUDE.md warns about: a guard broad enough to match the fix pressures the next author to
 * delete the explanation.
 */
const auditSrc = codeOnly(
  readFileSync(join(SRC, 'components', 'govern', 'AuditIncidents.tsx'), 'utf-8'),
);
const metricsSrc = codeOnly(
  readFileSync(join(SRC, 'components', 'govern', 'metrics', 'AuditMetricsPanel.tsx'), 'utf-8'),
);
const appSrc = codeOnly(readFileSync(join(SRC, 'App.tsx'), 'utf-8'));

/**
 * `AuditIncidents.tsx` with COMMENTS KEPT and comment wrapping folded away.
 *
 * ONE definition, used by both the leftover gate and its anti-vacuity canary, and that is the
 * point rather than tidiness. Written as two separate `.replace(...)` calls it SURVIVED its own
 * mutation test: breaking the fold in the gate left the canary's private copy intact, so the
 * canary passed over a correct fold while the gate ran over an empty string. A second copy of a
 * correctness-critical expression is one careless edit from false — which is the same lesson
 * `auditBadgeState` exists to encode, applied to a test helper.
 *
 * The fold is required because the phrases below are RETRACTED CLAIMS in prose, and prose in
 * this file is wrapped. The unfolded version missed a real leftover: `is not\n * built`.
 */
const auditRawFolded = readFileSync(
  join(SRC, 'components', 'govern', 'AuditIncidents.tsx'),
  'utf-8',
).replace(/\s*\n\s*\*?\s*/g, ' ');
const iconsSrc = readFileSync(join(SRC, 'components', 'govern', 'icons.tsx'), 'utf-8');

/** Every name `Icon` can actually render. `Icon` does `PATHS[name]` with NO fallback, so a
 *  name outside this set renders an EMPTY <svg> and nothing reports it. */
const REAL_ICON_NAMES: ReadonlySet<string> = new Set(
  [...iconsSrc.matchAll(/^\s{2}'?([a-z][\w-]*)'?:\s/gm)].map((m) => m[1]),
);

// ──────────────── D5: one feed, one verdict, in every file that renders it ────────────────

describe('D5 the audit feed has exactly one verdict, and it comes from the shared rule', () => {
  it('AuditIncidents selects its feed badge from auditBadgeState, not from bare isLive', () => {
    expect(auditSrc).toMatch(/auditBadgeState/);
    expect(auditSrc).toMatch(/badgeState === 'live'/);
    expect(auditSrc).toMatch(/badgeState === 'seeded'/);
  });

  it('REGRESSION: the bare-isLive badge construct is gone from BOTH files', () => {
    // This is the assertion that did not exist for AuditIncidents.tsx, which is the entire
    // reason the defect shipped. D4 asserted it over AuditMetricsPanel.tsx only. Both files
    // are checked here so the pair cannot drift apart again.
    for (const [name, src] of [
      ['AuditIncidents.tsx', auditSrc],
      ['AuditMetricsPanel.tsx', metricsSrc],
    ] as const) {
      expect(src, `${name} must not key a LiveDataBadge off bare isLive`).not.toMatch(
        /\{isLive \? \(\s*<LiveDataBadge/,
      );
      // The single-line form of the same mistake.
      expect(src, `${name} must not key a LiveDataBadge off bare isLive`).not.toMatch(
        /isLive \? <LiveDataBadge/,
      );
    }
  });

  it('does not re-implement the live-and-not-seeded rule locally', () => {
    // A second copy of a correctness-critical condition is one careless edit from false.
    expect(auditSrc).not.toMatch(/seeded\s*===\s*0/);
  });

  it('declares exactly ONE feed-verdict component, so a second panel cannot add a verdict', () => {
    // The structural half of the fix. Two panels rendering `<AuditFeedBadge/>` agree by
    // construction; two panels each writing their own ternary do not.
    const declarations = auditSrc.match(/function AuditFeedBadge\b/g) ?? [];
    expect(declarations.length).toBe(1);
    // And it is actually used more than once — otherwise extracting it bought nothing and
    // the next panel will write its own.
    const uses = auditSrc.match(/<AuditFeedBadge\b/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(2);
  });

  it('ANTI-VACUITY: the shared rule really does call measured-and-seeded not-live', () => {
    // If auditBadgeState returned 'live' for seeded data, importing it would be WORSE than
    // the inline ternary. This crosses the boundary the code branches on: seeded 0 vs 4.
    expect(auditBadgeState({ live: true, seeded: 4, total: 21, measured: 17 } as never)).toBe('seeded');
    expect(auditBadgeState({ live: true, seeded: 1, total: 21, measured: 20 } as never)).toBe('seeded');
    expect(auditBadgeState({ live: true, seeded: 0, total: 21, measured: 21 } as never)).toBe('live');
    // A MEASURED ZERO on a live table stays live — an empty audit table is not a failed read.
    expect(auditBadgeState({ live: true, seeded: 0, total: 0, measured: 0 } as never)).toBe('live');
    // A failed read is neither, and a seeded count on it does not promote it.
    expect(auditBadgeState(null)).toBe('unmeasured');
    expect(auditBadgeState({ live: false, seeded: 4, total: 21, measured: 17 } as never)).toBe('unmeasured');
  });

  it('keeps isLive as the gate for WHETHER to compute over the feed', () => {
    // The fix must not throw away the live flag: it is the right gate for data, just not for
    // the pill. A live feed with some seeded rows still has rows worth rendering — badged Demo.
    expect(auditSrc).toMatch(/useIsAuditLive\(\)/);
  });
});

// ──────────────── D5b: the four unpersisted-row guards survive the split ────────────────

describe('D5b an unpersisted row stays marked after the restructure', () => {
  it('consults the row predicate at the trail, the drawer and the export', () => {
    // A rendered marker is the only thing that makes this visible to a reader, so the call
    // sites are pinned. The feed's `live` flag at any of these sites is the defect returning.
    const calls = auditSrc.match(/isUnpersistedAuditEvent\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it('still renders the row marker and the drawer warning', () => {
    expect(auditSrc).toMatch(/Not persisted/);
    // The drawer's longer warning, which is a separate string from the row chip.
    expect(auditSrc).toMatch(/Not persisted to the audit log/);
  });

  it('still passes the row-level persisted state to the export, not the feed flag', () => {
    expect(auditSrc).toMatch(/!isUnpersistedAuditEvent\(selected\.id, unpersistedIds\)/);
  });
});

// ──────────────── D6: the registry is internally consistent ────────────────

describe('D6 the workspace registry cannot strand a surface or a deep link', () => {
  /**
   * Views mounted in MORE THAN ONE workspace, listed explicitly.
   *
   * This gate used to require every view to be mounted exactly once, which was true when the
   * module had two workspaces and is not the contract — AI Ops has always mounted `oncall`,
   * `changes` and `attribution` in two workspaces each, keeping ONE canonical home for the
   * bare `?tab=` deep link. `trail` now does the same: the operator workspace owns it (the
   * filterable, searchable, drill-into-a-row view is an operator's) and the executive
   * workspace mounts it as a second point because it is the only sub-second read in the
   * module.
   *
   * Relaxing "exactly once" to "at least once" on its own would be a weaker gate, so the
   * dual-mount set is PINNED here instead: a view that silently acquires a second mount is
   * still a failure, it just has to be declared when it is intended.
   */
  const DUAL_MOUNTED: readonly AuditView[] = ['trail'];

  it('every TABS entry is mounted, and only the declared views are mounted twice', () => {
    const mounted = AUDIT_WORKSPACES.flatMap((w) => auditViewsOf(w.id));
    for (const t of TABS) {
      const count = mounted.filter((v) => v === t.id).length;
      const expected = DUAL_MOUNTED.includes(t.id) ? 2 : 1;
      expect(
        count,
        `view '${t.id}' is mounted ${count} times across all workspaces, expected ${expected}`,
      ).toBe(expected);
    }
    // And nothing is mounted that is not a declared surface.
    for (const v of mounted) {
      expect(TABS.some((t) => t.id === v), `mounted view '${v}' is not in TABS`).toBe(true);
    }
  });

  it('ANTI-VACUITY: the dual-mount list names views that really are mounted twice', () => {
    // Without this, padding DUAL_MOUNTED with every id would make the gate above pass for a
    // registry that mounts nothing twice — the pinned set has to describe reality, not permit
    // anything.
    const mounted = AUDIT_WORKSPACES.flatMap((w) => auditViewsOf(w.id));
    for (const v of DUAL_MOUNTED) {
      expect(
        mounted.filter((m) => m === v).length,
        `'${v}' is declared dual-mounted but is not`,
      ).toBe(2);
    }
  });

  it("every view's canonical workspace actually mounts it", () => {
    // The failure this catches: a view whose `workspace` says 'assurance' while only the
    // operator groups list it. `auditHubHref` would then send every deep link to a workspace
    // that does not mount it, and the cross-workspace guard would redirect it straight back.
    for (const t of TABS) {
      expect(
        auditViewsOf(t.workspace).includes(t.id),
        `'${t.id}' declares workspace '${t.workspace}' which does not mount it`,
      ).toBe(true);
    }
  });

  it('auditHubHref round-trips every view to a URL that resolves back to it', () => {
    for (const t of TABS) {
      const href = auditHubHref(t.id);
      expect(href).toBe(`/govern/audit/${t.workspace}?tab=${t.id}`);
      const tab = new URL(href, 'http://x').searchParams.get('tab');
      expect(resolveAuditView(tab)).toBe(t.id);
    }
  });

  it('every workspace default is a view that workspace mounts', () => {
    for (const w of AUDIT_WORKSPACES) {
      expect(
        auditViewsOf(w.id).includes(w.defaultView),
        `workspace '${w.id}' defaults to '${w.defaultView}', which it does not mount`,
      ).toBe(true);
    }
  });

  it('every icon is a name Icon can actually render', () => {
    // `Icon` renders PATHS[name] with no fallback, so a wrong name emits an EMPTY <svg>.
    // Three AI Ops group headers shipped blank this way ('cpu'/'chart'/'currency' instead of
    // 'cpu-chip'/'chart-bar'/'currency-dollar'). Nothing on screen reports it.
    expect(REAL_ICON_NAMES.size).toBeGreaterThan(50); // anti-vacuity on the parse itself
    for (const t of TABS) {
      expect(REAL_ICON_NAMES.has(t.icon), `tab '${t.id}' icon '${t.icon}' is not a real name`).toBe(true);
    }
    for (const w of AUDIT_WORKSPACES) {
      expect(REAL_ICON_NAMES.has(w.icon), `workspace '${w.id}' icon '${w.icon}' is not a real name`).toBe(true);
    }
  });

  it('AUDIT_VIEWS is derived from TABS, so the ?tab= allowlist cannot drift', () => {
    expect([...AUDIT_VIEWS]).toEqual(TABS.map((t) => t.id));
    for (const t of TABS) expect(isAuditView(t.id)).toBe(true);
  });

  it('rejects a value that names no view, which is how ?tab=reports became a dead link', () => {
    for (const bogus of ['reports', '', 'TRAIL', 'posture ', 'operator', null, undefined]) {
      expect(isAuditView(bogus as string | null | undefined)).toBe(false);
      if (typeof bogus === 'string') expect(resolveAuditView(bogus)).toBeNull();
    }
    expect(resolveAuditView(null)).toBeNull();
  });

  it('every surface carries a cost sentence that names its measurement method', () => {
    // A number without its method is how `audit/posture` read as the cheapest surface in the
    // module at 25ms while being 12.9s cold. Each entry must name a source, not just a figure.
    //
    // `zero-fetch` is in the alternation for `readiness`, which has no timing to report. That
    // is an added METHOD ("verified by source: no useEffect, no Api call, no fetch"), not a
    // loosening: a row claiming zero-fetch is checked against the source below.
    for (const t of TABS) {
      expect(t.cost.length, `'${t.id}' has no cost sentence`).toBeGreaterThan(30);
      expect(
        /isolated|sweep|cache_prewarm|pre-warm|uncached|TTL|host curl|zero-fetch/i.test(t.cost),
        `'${t.id}' cost "${t.cost}" does not name a method`,
      ).toBe(true);
    }
  });
});

// ──────────────── D6b: the routes exist and do not shadow each other ────────────────

describe('D6b App.tsx serves every workspace and still serves the standalone routes', () => {
  it('declares a literal route for each workspace', () => {
    for (const w of AUDIT_WORKSPACES) {
      expect(appSrc).toContain(`path="/govern/audit/${w.id}"`);
      expect(appSrc).toContain(`workspace="${w.id}"`);
    }
  });

  it('keeps the three standalone AGENTSEC05 routes, which are linked from elsewhere', () => {
    for (const p of ['posture', 'conformance', 'traces']) {
      expect(appSrc).toContain(`path="/govern/audit/${p}"`);
    }
  });

  it('uses NO dynamic segment under /govern/audit, which would shadow those three', () => {
    // `/govern/audit/:workspace` would swallow /govern/audit/posture and break three links.
    expect(appSrc).not.toMatch(/path="\/govern\/audit\/:/);
  });

  it('ANTI-VACUITY: a workspace id that is NOT routed is detectable', () => {
    // Proves the first gate above tests the route table rather than merely finding the
    // substring somewhere. This slot used to forbid `/govern/audit/executive`, on the premise
    // that the workspace could never be built. It is built, so the negative moved to a
    // workspace id that genuinely is not routed — `builder`, which audit deliberately has no
    // persona for (a scope decision, not a latency one; see the registry docblock).
    //
    // DELIBERATELY WIDER THAN THE POSITIVE ASSERTION ABOVE. For a NEGATIVE, a broader pattern
    // is the STRICT direction: a narrow `toContain('path="/govern/audit/builder"')` would pass
    // a trailing slash, single quotes, a JSX expression, or any whitespace — i.e. every
    // plausible way the route would actually get added.
    expect(appSrc).not.toMatch(/\/govern\/audit\/builder/);
    // And the positive half, so this cannot become a gate over a string nobody would write:
    // the workspace that IS built is routed.
    expect(appSrc).toMatch(/path="\/govern\/audit\/executive"/);
  });
});

// ─────── D7: the executive workspace, and the admission ledger that decides it ───────

describe('D7 the executive workspace mounts exactly what the ledger admits', () => {
  it('ships the three personas the measurements support', () => {
    expect(AUDIT_WORKSPACES.map((w) => w.id)).toEqual(['operator', 'assurance', 'executive']);
  });

  it('rules on EVERY surface — no view may be silently unruled', () => {
    // Totality is the property. The previous constant listed only the six worst exclusions,
    // which left four surfaces with no recorded ruling at all and the admitted set implicit.
    const ruled = EXECUTIVE_RULINGS.map((r) => r.view);
    expect([...ruled].sort()).toEqual(TABS.map((t) => t.id).sort());
    expect(new Set(ruled).size, 'a surface is ruled on twice').toBe(ruled.length);
  });

  it('every ruling carries a figure WITH its method', () => {
    for (const r of EXECUTIVE_RULINGS) {
      expect(
        /cache_prewarm|isolated|sweep|pre-warm|uncached|curl|runtime log|log|TTL|source inspection/i
          .test(r.method),
        `'${r.view}' method does not name how the figure was obtained: ${r.method}`,
      ).toBe(true);
      expect(r.method.length, `'${r.view}' method is too short to be one`).toBeGreaterThan(60);
      // A row with a READ must state a time. The exemption is driven by `reads === null`, the
      // data, rather than by naming a view id — so a second zero-fetch surface would be
      // handled, and a surface that quietly loses its figure would NOT be excused.
      // `=== null` explicitly: `!r.reads` would also exempt an empty string, which is the same
      // class of bug as `?? 0`.
      if (r.reads === null) {
        expect(r.measured, `'${r.view}' reads nothing, so it must say so`).toMatch(/no read/i);
      } else {
        expect(r.reads.length, `'${r.view}' names no endpoint`).toBeGreaterThan(5);
        expect(r.measured, `'${r.view}' measured is not a figure`).toMatch(/\d/);
        expect(r.measured, `'${r.view}' measured has no time unit`).toMatch(/m?s\b/);
      }
    }
  });

  it('THREE BUCKETS, and they close: admitted-with-a-read + zero-fetch + excluded == total', () => {
    // The split exists because "2 are admitted" read as "two surfaces are fast enough" when
    // only ONE is — the other is the ledger, admitted because it fetches nothing. Reporting
    // one number there inflated the honest answer by 100%.
    const { admitted, admittedReads, admittedNoRead, excluded, total } = executiveAdmissions();
    expect(admittedReads.length + admittedNoRead.length + excluded.length).toBe(total);
    expect(admittedReads.length + admittedNoRead.length).toBe(admitted.length);
    // Non-vacuous in all three directions: each bucket is populated, so no assertion above
    // passes over an empty list.
    expect(admittedReads.length, 'no surface has a qualifying read').toBeGreaterThan(0);
    expect(admittedNoRead.length, 'no zero-fetch surface, so the split is pointless')
      .toBeGreaterThan(0);
    expect(excluded.length, 'nothing is excluded, so the contract decides nothing')
      .toBeGreaterThan(0);
    // And the buckets are disjoint by construction — a row cannot be in two.
    for (const r of admittedReads) expect(r.reads).not.toBeNull();
    for (const r of admittedNoRead) expect(r.reads).toBeNull();
  });

  it('a zero-fetch ruling uses null, never an empty string', () => {
    // `''` would make "reads nothing" indistinguishable from "nobody recorded the endpoint",
    // and `!r.reads` in any consumer would then silently treat the second as the first.
    for (const r of EXECUTIVE_RULINGS) {
      expect(r.reads, `'${r.view}' uses '' instead of null`).not.toBe('');
    }
  });

  it('every ruled endpoint is one the code actually calls', () => {
    // Guards against a ledger that measures an endpoint nothing reads — which is how a
    // latency argument detaches from the code it is about. Checked against client.ts rather
    // than trusted. `policies/observability/events` is deliberately NOT under /govern/, which
    // is why the path is stored whole rather than reconstructed from a prefix.
    const client = readFileSync(join(SRC, 'api', 'client.ts'), 'utf-8');
    for (const r of EXECUTIVE_RULINGS) {
      if (r.reads === null) continue;
      expect(client, `nothing in client.ts calls '${r.reads}' (ruled for '${r.view}')`)
        .toContain(r.reads);
    }
  });

  it('THE CONTRACT: the workspace mounts exactly the admitted set, and nothing else', () => {
    // The load-bearing gate. Both directions, because each catches a different mistake:
    // promoting a slow surface onto a sub-second page, and admitting one in the ledger while
    // leaving it unreachable.
    const { admitted, excluded, total } = executiveAdmissions();
    const mounted = auditViewsOf('executive');
    expect([...mounted].sort()).toEqual(admitted.map((r) => r.view).sort());
    for (const r of excluded) {
      expect(
        mounted,
        `'${r.view}' is excluded (${r.measured}) but is mounted on the executive workspace`,
      ).not.toContain(r.view);
    }
    // Three buckets, and they close: admitted + excluded == total.
    expect(admitted.length + excluded.length).toBe(total);
    expect(total).toBe(TABS.length);
  });

  it('ANTI-VACUITY: the split really splits — both halves are non-empty', () => {
    // A ledger that admitted everything, or nothing, would satisfy the equality above while
    // meaning nothing. This crosses the boundary the function branches on.
    const { admitted, excluded } = executiveAdmissions();
    expect(admitted.length).toBeGreaterThan(0);
    expect(excluded.length).toBeGreaterThan(0);
    // And the function is a real filter, not a passthrough: a hand-built pair of rows splits.
    const probe = executiveAdmissions([
      { view: 'trail', admitted: true, reads: 'e', measured: 'x', method: 'y' },
      { view: 'readiness', admitted: true, reads: null, measured: 'x', method: 'y' },
      { view: 'posture', admitted: false, reads: 'e', measured: 'x', method: 'y' },
    ]);
    expect(probe.admitted.map((r) => r.view)).toEqual(['trail', 'readiness']);
    expect(probe.admittedReads.map((r) => r.view)).toEqual(['trail']);
    expect(probe.admittedNoRead.map((r) => r.view)).toEqual(['readiness']);
    expect(probe.excluded.map((r) => r.view)).toEqual(['posture']);
    expect(probe.total).toBe(3);
  });

  it('the one unconditionally sub-second read is the admitted one, and it is the default', () => {
    // `govern/audit/events/feed` is ABSENT from the backend pre-warm plan, so its 27-516ms
    // over 17 host curls is a true cold cost rather than a warm entry. Every other audit read
    // is multi-second cold, pre-warmed (and so only usually fast), or billed.
    const admitted = executiveAdmissions().admitted.map((r) => r.view);
    expect(admitted).toContain('trail');
    expect(
      AUDIT_WORKSPACES.find((w) => w.id === 'executive')?.defaultView,
      'the executive workspace must land on its cheapest read',
    ).toBe('trail');
  });

  it('the zero-fetch ledger view really issues no read', () => {
    // `readiness` is admitted on the grounds that it fetches nothing, so that claim is checked
    // rather than trusted. Scoped to the component, because the rest of the file legitimately
    // fetches. A cold miss cannot be inherited from a sibling here because there is no sibling
    // read: the workspace's only read is `auditLog.ts` loadRemote(), a single call.
    const start = auditSrc.indexOf('function ExecutiveReadinessView');
    expect(start, 'ExecutiveReadinessView not found').toBeGreaterThan(-1);
    const body = auditSrc.slice(start, auditSrc.indexOf('\nfunction AuditViewBody', start));
    expect(body.length, 'the readiness component body did not terminate').toBeGreaterThan(200);
    for (const forbidden of [/useEffect\(/, /\bfetch\(/, /Api\./, /use[A-Z]\w*Query/]) {
      expect(body, `the readiness view must issue no read (${forbidden})`).not.toMatch(forbidden);
    }
    // And it renders the ledger rather than a hand-typed copy of it.
    expect(body).toMatch(/executiveAdmissions\(\)/);
  });

  it('the stated-absence verdict is GONE from the source, not just from the screen', () => {
    // The standing rule: a correction that lands in one place gets re-introduced from
    // another. These forbid the retracted claim in BOTH rendered strings and comments, which
    // is why `auditSrc` is NOT comment-stripped for this one assertion set.
    //
    // Reads `auditRawFolded`, the SHARED fold defined at the top of this file. See its
    // docblock for why it is shared rather than inlined here: inlined, this gate survived the
    // mutation that broke its own fold.
    const raw = auditRawFolded;
    for (const gone of [
      /NO_EXECUTIVE_WORKSPACE/,
      /There is no Executive workspace/i,
      /no executive workspace/i,
      /one-tab workspace/i,
      /is not built/i,
      /padding it would break/i,
    ]) {
      expect(raw, `retracted stated-absence language survives: ${gone}`).not.toMatch(gone);
    }
  });

  it('ANTI-VACUITY: the shared fold still carries the text the gate above searches', () => {
    // Proves the fold did not destroy what it searches. Without this, a `.replace` that
    // collapsed the file to whitespace would make every assertion above pass — which is
    // exactly the mutation that this gate SURVIVED while the fold was duplicated.
    const raw = auditRawFolded;
    expect(raw.length, 'the fold emptied the file').toBeGreaterThan(10000);
    expect(raw.trim().length, 'the fold reduced the file to whitespace').toBeGreaterThan(10000);
    expect(raw, 'the fold destroyed identifiers').toMatch(/EXECUTIVE_RULINGS/);
    // And a phrase that IS wrapped in the source is findable after folding — which is the
    // capability the gate above depends on.
    expect(raw, 'the fold does not join wrapped sentences').toMatch(
      /sub-second reads only/i,
    );
  });

  it('AGENTSEC05 maturity is NOT restated here — it is measured and rendered elsewhere', () => {
    // The level is 2, measured by the backend. Anything in this file asserting a level would
    // be a second copy of a regulator-facing fact, and the standing rule is one place only.
    expect(auditSrc).not.toMatch(/Level\s*[0-9]/);
    expect(auditSrc).not.toMatch(/maturity_level\s*[:=]\s*[0-9]/);
  });
});

// ──────────────── D7b: the landing issues no fetch and makes no claim ────────────────

describe('D7b the chooser is zero-fetch and verdict-free', () => {
  it('mounts no data-fetching panel in the chooser body', () => {
    // The measured defect: the old landing fired four of this module's reads before the
    // reader had chosen anything, including a 1.55s uncached policy read and a billed
    // CloudTrail Lake query. The four panels responsible are now views, not landing content.
    const chooser = auditSrc.slice(auditSrc.indexOf('export default function AuditIncidents'));
    for (const panel of [
      'LiveAiActivity',
      'LiveCtLakeActivity',
      'CandidateIncidents',
      'PolicyObservability',
      'DataSourceIndicator',
      'AuditMetricsPanel',
    ]) {
      expect(chooser, `chooser must not mount ${panel}`).not.toMatch(
        new RegExp(`<${panel}\\b`),
      );
    }
  });

  it('ANTI-VACUITY: those panels ARE still mounted, by the view switch', () => {
    // Without this, deleting every panel from the file would satisfy the gate above.
    for (const panel of [
      'LiveAiActivity',
      'LiveCtLakeActivity',
      'CandidateIncidents',
      'PolicyObservability',
      'DataSourceIndicator',
      'AuditMetricsPanel',
    ]) {
      expect(auditSrc, `${panel} must still be rendered somewhere`).toMatch(
        new RegExp(`<${panel}\\b`),
      );
    }
  });

  it('renders no liveness badge of its own at the workspace level', () => {
    // A single badge spanning nine AWS services cannot be truthful in either direction.
    expect(auditSrc).toMatch(/Source varies by view/);
  });
});

// ──────────────── D7c: the embeddable wrapper keeps what the tabs need ────────────────

describe('D7c the three AGENTSEC05 pages keep their controls when embedded as tabs', () => {
  const embedSrc = codeOnly(
    readFileSync(join(SRC, 'components', 'govern', 'audit', 'AuditEmbedLayout.tsx'), 'utf-8'),
  );

  it('renders badge and actions, which carry the liveness pill and the Re-read control', () => {
    // Dropping `actions` would silently remove the trace explorer's only window selector and
    // both posture pages' Re-read button. Dropping `badge` would strip the tab's only honest
    // provenance statement.
    expect(embedSrc).toMatch(/\{badge\}/);
    expect(embedSrc).toMatch(/\{actions\}/);
    expect(embedSrc).toMatch(/\{children\}/);
  });

  it('renders an h2, never a second h1', () => {
    // The workspace header owns the page's single h1. An h1 here would nest one inside another.
    expect(embedSrc).toMatch(/<h2\b/);
    expect(embedSrc).not.toMatch(/<h1\b/);
  });

  it('each of the three pages swaps only the WRAPPER on embed', () => {
    for (const f of ['NonRepudiationPosture', 'AgentSec05Conformance', 'AgentTraceExplorer']) {
      const src = codeOnly(
        readFileSync(join(SRC, 'components', 'govern', 'audit', `${f}.tsx`), 'utf-8'),
      );
      // One Shell selection, used for both the open and the close tag.
      expect(src, `${f} must select its shell from the embedded prop`).toMatch(
        /const Shell = embedded \? AuditEmbedLayout : GovernPageLayout/,
      );
      expect(src, `${f} must render through Shell`).toMatch(/<Shell\b/);
      expect(src, `${f} must close Shell`).toMatch(/<\/Shell>/);
      // And the standalone route still gets the full page layout: the import survives.
      expect(src).toMatch(/import GovernPageLayout from/);
      // The data hook must NOT be conditional on how the component is mounted — two mount
      // points that measure differently can state two different maturity levels.
      expect(src, `${f} must not branch its data on embedded`).not.toMatch(
        /embedded \?\s*use[A-Z]/,
      );
    }
  });

  it('the view switch mounts all three with embedded set', () => {
    for (const c of ['NonRepudiationPosture', 'AgentSec05Conformance', 'AgentTraceExplorer']) {
      expect(auditSrc).toMatch(new RegExp(`<${c} embedded />`));
    }
  });
});

/**
 * ACCENTS: DISTINCT, AND LITERAL RATHER THAN CONSTRUCTED.
 *
 * Borrowed from the equivalent gate in `OperationsLanding.tsx`, including both defects that
 * agent found by mutation. Worth restating because each one produces a gate that CANNOT FAIL,
 * which this repo has shipped before (a typecheck over zero files; a pytest summary that
 * could not print a count).
 *
 * (1) A RUNTIME CHECK CANNOT SEE A BUILD-TIME PROBLEM. The hazard is a constructed Tailwind
 *     class: Tailwind scans source TEXT, so `` `border-${hue}-600` `` emits no CSS and the
 *     accent silently renders unstyled. But by the time a test reads `w.activeClass` the
 *     template literal has already evaluated, so the value never contains `${` however it was
 *     written. The check must read the SOURCE.
 *
 * (2) THE OBVIOUS SOURCE REGEX ALSO MATCHES THE TYPE DECLARATIONS. `WorkspaceConfig` declares
 *     `activeClass: string;` and `cardIconClass: string;` (AuditIncidents.tsx:641,643), and a
 *     pattern like `/^\s*(activeClass|cardIconClass):.*$/` matches those too — two lines that
 *     can never be quoted literals, so the gate fails on correct code. Requiring a quote
 *     immediately after the colon separates assignments from annotations.
 *
 * Distinctness is near-trivial at two workspaces, so it is pinned for the fifth author rather
 * than for today: the property that matters is "each persona's accent is deliberate", and
 * reusing one is how that silently stops being true.
 */
describe('workspace accents', () => {
  /**
   * SCOPED TO THE REGISTRY, and the RHS captured RAW.
   *
   * Two further traps, both of which I hit writing this gate, so they are recorded rather
   * than just avoided:
   *
   * (3) SCANNING THE WHOLE FILE OVER-COLLECTS. There is a FIFTH `activeClass` assignment in
   *     this file — `border-transparent text-slate-500 …`, the INACTIVE tab style — which is
   *     not a persona accent. A file-wide match returns 5 for 2 workspaces, so the match is
   *     scoped to the `AUDIT_WORKSPACES` array.
   *
   * (4) A QUOTE-BALANCED REGEX CANNOT MATCH THE VERY THING IT IS CHECKING FOR. The first
   *     version of this used `(['"`])([^'"`]*)\2`, which excludes quote characters from the
   *     value — and `` `border-${'emerald'}-600` `` CONTAINS single quotes, so a constructed
   *     class was not collected at all and the interpolation assertion ran over nothing. It
   *     passed the mutation it existed to catch. The RHS is therefore captured raw to
   *     end-of-line and classified afterwards.
   */
  /**
   * (5) `indexOf('AUDIT_WORKSPACES')` ALSO MATCHES `AUDIT_WORKSPACES_RENAMED`, because it is
   *     a prefix — so the "did we find the registry" canary could not detect a rename and
   *     passed the mutation that renamed it. Anchored on the declaration with a non-word
   *     boundary after the name instead. (A rename would also break this file's import and
   *     fail typecheck, so this is belt-and-braces — but a canary that cannot fire is worse
   *     than no canary, because it is read as coverage.)
   */
  const wsDecl = /\bAUDIT_WORKSPACES\b\s*(?::|=)/.exec(auditSrc);
  const wsStart = wsDecl ? wsDecl.index : -1;
  const wsBlock = wsStart < 0 ? '' : auditSrc.slice(wsStart, auditSrc.indexOf('\n];', wsStart));

  /** `[field, rawRhs]`, RHS captured raw so a constructed class is still collected. */
  const assignments = [...wsBlock.matchAll(/\b(activeClass|cardIconClass)\s*:\s*([^\n]+)/g)].map(
    (m) => [m[1], m[2].replace(/,\s*$/, '').trim()] as const,
  );

  it('the registry block and its accent assignments are found, so this gate is not vacuous', () => {
    expect(wsStart, 'AUDIT_WORKSPACES not found in source').toBeGreaterThan(-1);
    expect(wsBlock.length, 'registry block did not terminate').toBeGreaterThan(100);
    // 2 workspaces x 2 accent fields. Any other number means the regex or the scope drifted
    // and every assertion below would pass over the wrong set.
    expect(assignments.length).toBe(AUDIT_WORKSPACES.length * 2);
  });

  it('the WorkspaceConfig type declarations are outside the scanned block', () => {
    // Proof that (2) is handled: both lines exist in the file, neither is collected.
    expect(auditSrc).toMatch(/activeClass:\s*string;/);
    expect(assignments.every(([, rhs]) => rhs !== 'string;')).toBe(true);
  });

  it('every accent is a quoted literal, never a constructed class', () => {
    // Read from SOURCE, per (1), and over a RAW RHS, per (4).
    for (const [field, rhs] of assignments) {
      expect(rhs, `${field} must be a quoted literal`).toMatch(/^['"`]/);
      expect(rhs, `${field} must not interpolate`).not.toMatch(/\$\{/);
      expect(rhs, `${field} must carry a real Tailwind token`).toMatch(/-\d{2,3}\b/);
    }
  });

  it('no two workspaces share an accent', () => {
    for (const field of ['activeClass', 'cardIconClass'] as const) {
      const values = AUDIT_WORKSPACES.map((w) => w[field]);
      expect(new Set(values).size, `${field} reused across personas`).toBe(values.length);
    }
  });

  it('audit claims AI Ops\' accent for the persona it shares, and not for the one it does not', () => {
    // Audit mounts operator, assurance and executive. Executive BLUE is claimed, because it
    // means the same persona in both modules and a reader should not have to relearn it.
    // Builder SKY stays unclaimed: audit has no builder persona, so sky must still mean the
    // workspace it means in AI Ops. Stated by name, never by index — an ordinal about another
    // module's registry goes stale silently, and this file carried six such claims before
    // 2026-10-27.
    const claimed = AUDIT_WORKSPACES.flatMap((w) => [w.activeClass, w.cardIconClass]).join(' ');
    expect(claimed, 'audit must not claim AI Ops\' builder sky accent').not.toContain('-sky-');
    const exec = AUDIT_WORKSPACES.find((w) => w.id === 'executive');
    expect(exec?.activeClass, 'the executive workspace must use leadership blue').toContain(
      '-blue-',
    );
    expect(exec?.cardIconClass).toContain('-blue-');
  });
});

// ──────────────── helpers ────────────────

/** Compile-time proof that `AuditView` still covers every id in `TABS`. */
const _exhaustive: readonly AuditView[] = TABS.map((t) => t.id);
void _exhaustive;

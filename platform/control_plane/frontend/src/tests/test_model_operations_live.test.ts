/**
 * Model Operations: the badges that CAN be measured are measured off their own payload,
 * and the badges that cannot be are still there.
 *
 * WHAT CHANGED, AND WHAT WAS MEASURED TO JUSTIFY IT
 * -------------------------------------------------
 * `ModelOperations.tsx` carried eight fixture-backed panels, each naming the integration
 * that would have to be wired for it to become measured. Four of those names turned out to
 * be LIVE ALREADY. Probed 2026-11-10 by HTTP against the running backend on localhost:8000,
 * not recalled:
 *
 *   GET /govern/audit/events/feed?limit=50   200  live:true  source "dynamodb"
 *                                                 total 50, measured 50, seeded 0,
 *                                                 truncated true
 *   GET /govern/trail/ai-activity?hours=24   200  live:true  source "cloudtrail"
 *                                                 total 50, errors 4, 2 event sources
 *   GET /govern/evals/leaderboard            200  live:true  source "bedrock-eval-s3"
 *                                                 35 of 35 completed jobs scored, 5 sets
 *   GET /govern/cost/trend?days=30           200  live:true  source "cost-explorer"
 *   GET /govern/cost/by-model                200  live:true  16 rows, $26,876.03,
 *                                                 2026-06-01 to 2026-12-01
 *
 * `/govern/audit` ITSELF IS A 404, and that is the trap worth recording. It is a router
 * PREFIX (`backend/src/api/routes/govern_audit.py:27`), not a route, so the badge naming it
 * read as "no such thing exists" when the real route was two segments further down. The
 * sibling `/events` is also live and must still NOT be used: the service serves its
 * in-memory buffer at HTTP 200 when DynamoDB fails, so a successful fetch is true in the
 * measured AND the degraded case. Only `/events/feed` carries the `live` flag.
 *
 * WHAT DELIBERATELY DID NOT CHANGE, because this is the half that is easy to get wrong
 * ------------------------------------------------------------------------------------
 * Three panels name things with NO BACKEND AT ALL - the issue tracker (ServiceNow / Jira),
 * the collaboration store behind the discussion threads, and the connector health checks.
 * The `INTEGRATIONS` fixture is ServiceNow, Jira, Slack, email, Power BI, Splunk and a
 * custom webhook; none is deployed and no endpoint on this backend probes any of them.
 * `/govern/data-sources/status` was considered and REJECTED for the connector panel: it
 * probes AWS data sources, which is a different subject, and substituting it would put
 * AWS reachability under a heading that says "ServiceNow". A wrong number is worse than a
 * labelled absence, so all three badges stay and this file gates their survival.
 *
 * WHAT THIS SUITE IS CAREFUL ABOUT
 * --------------------------------
 *   - The badge/payload pairing is an ACCOUNTING IDENTITY parsed back out of the source,
 *     not a hand-kept list: every `ProvenanceBadge` must take its `loading` and its `live`
 *     from the SAME payload, and no two badges may share one. That is the assertion that
 *     catches two reads collapsed onto one flag, which is how one failing read falsifies
 *     another's badge.
 *   - A hardcoded `live={true}` cannot satisfy the pairing regex, so it fails as a PARSE
 *     failure rather than as a missing substring.
 *   - Every assertion over source uses `codeOnly`, because a positive `toContain` over raw
 *     text is satisfied by the comment that describes the line. This file's own component
 *     docblocks quote several of the constructs asserted below.
 *   - Cost figures are asserted together with their PERIOD as one construct, because the
 *     two cost reads cover DIFFERENT windows (30 days and six months) and either total
 *     without its window invites the reader to reconcile them.
 *
 * Mutation-proved: see `.scratch_dash/mutate_model_operations_live.py`.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * 2026-11-12: THE PER-MODEL MAP, AND TWO DISCLOSURES THAT HAD GONE FALSE
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * The dependency tab rendered a FIXTURE per-model map while the measured per-model
 * breakdown was already on the wire and being thrown away: the totals card above it summed
 * `by_model` and discarded the rows, and counted the knowledge bases while discarding their
 * embedding models. So the map below is built from those two payloads and issues NO new
 * request. Measured against the running backend at 12:2x on 2026-11-12:
 *
 *   GET /govern/fleet/inventory    200  live:true   by_model 2 rows summing to 7,
 *                                                   model_not_determined 31
 *   GET /govern/knowledge-bases    200  live:true   total 6, two embedding models
 *                                                   (titan-embed-text-v2:0 5, -v1 1),
 *                                                   0 declaring none
 *
 * THE SLOW GRAPH READ IS STILL BANNED HERE and the ban below is unchanged. `GET
 * /govern/model-dependencies` is 13.8s warm and 213s cold, it is already rendered by
 * `dependencies/ModelDependencyPanel.tsx` on the SIBLING `?tab=operate&sub=dependencies`
 * sub-tab, and it was deliberately moved off every arrival path for that cost
 * (`ModelManagement.tsx:271-277`). A second renderer here would duplicate it and re-create
 * the hazard, so the card points at that sub-tab instead of fetching.
 *
 * TWO DISCLOSURES WERE FALSE WHEN THIS CHANGE STARTED, both in the under-claiming
 * direction, and one of them was PINNED BY THIS FILE:
 *
 *   - "This surface is a demonstration fixture", with a `MockDataBadge` beside it, over a
 *     surface where four measured substrates render and one of them shows a `LiveDataBadge`.
 *   - the surface note said "THREE panels are measured" when there were four. Probed
 *     2026-11-12: `GET /govern/evals/leaderboard` -> 200, live:true, source
 *     "bedrock-eval-s3 (1 region(s))", 36 scored. `LiveModelEvalLeaderboard` renders
 *     `<LiveDataBadge source={data.source} />` and is mounted on the Comparison tab.
 *
 * The note's own docblock had claimed this could not happen: "adding a fourth measured
 * panel without naming it here fails rather than silently making this stale again." The
 * gate was one-directional, so it did not. Both directions are asserted now, the reverse
 * one off a DERIVED set (badge payloads plus imported components that badge themselves).
 *
 * Mutation-proved 2026-11-12, 17 source mutations, 17 killed, 0 survivors:
 * `.scratch_modelops_mut/mutate.py` (grades each mutation alone, reverts it, and compares
 * md5 before and after). The ones worth naming, because each defends a rule rather than a
 * string: reverting the headline; pointing either re-scoped badge back at the dependency
 * string; deleting the fourth substrate from the published list; UNMOUNTING the leaderboard
 * (the reverse direction, which nothing caught before); collapsing an unread map to `[]`;
 * trusting a `live:false` payload because it carries rows; collapsing a measured-empty map
 * to `null`; joining the two key spaces; adding a third fetch to the card; and adding a
 * second `ProvenanceBadge` over an already-badged payload.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { codeOnly, openingTags } from './sourceText';
import {
  MEASURED_SUBSTRATE_NAMES,
  MODEL_OPERATIONS_SURFACE_HEADLINE,
  MODEL_OPERATIONS_SURFACE_NOTE,
  SEEDED_DEPENDENCY_INTEGRATION,
  SEEDED_REPORT_TEMPLATE_INTEGRATION,
  SEEDED_SURFACE_INTEGRATION,
  formatMeasuredEdgeCount,
  summariseDependencyEdges,
} from '../components/govern/modelOperationsProvenance';

const GOVERN = join(__dirname, '..', 'components', 'govern');
const RAW = readFileSync(join(GOVERN, 'ModelOperations.tsx'), 'utf8');
const SRC = codeOnly(RAW);

/** The source between two markers, so an assertion cannot be satisfied from another card. */
function section(from: string, to: string): string {
  const a = SRC.indexOf(from);
  const b = SRC.indexOf(to, a + from.length);
  // A marker that stopped existing must FAIL, not silently return the whole file (which
  // would make every assertion below pass against any card).
  expect(a, `section start marker absent: ${from}`).toBeGreaterThan(-1);
  expect(b, `section end marker absent: ${to}`).toBeGreaterThan(a);
  return SRC.slice(a, b);
}

// ───────────────────────── The badge / payload accounting identity ─────────────────────

/**
 * Both supported `live` spellings, and nothing else.
 *
 * `Boolean(x?.live)` is the two existing edge badges; `x?.live === true` is the four added
 * here and is the stricter form (it cannot be satisfied by a truthy non-boolean). A new
 * badge must use one of the two, so `live={true}`, `live={someFlag}` and
 * `live={a.live || b.live}` all fail to parse rather than passing quietly.
 */
const LIVE_FORMS = [
  /^Boolean\((\w+)\?\.live\)$/,
  /^(\w+)\?\.live === true$/,
  // ───────────────────────────────────────────────────────────────────────────────────
  // ADDED 2026-11-16: A CENSUS FORM, because for one payload the envelope `live` flag is
  // DOCUMENTED AS UNSAFE TO BADGE and this gate was requiring exactly that.
  //
  // `GET /govern/multicloud/status` carries six independent providers.
  // `MultiCloudConnectorsResponse.live` is a FLOOR -- its own docblock says "at least one
  // provider actually returned data ... `live` alone cannot tell 1 of 6 from 6 of 6, so
  // anything badging this envelope must render `counts` instead". So the two rules were in
  // direct conflict: satisfying this gate meant badging a 1-of-6 estate as Live.
  //
  // THE RULE'S PURPOSE IS PRESERVED, WHICH IS WHY THIS IS AN EXTENSION AND NOT A LOOSENING.
  // What the gate exists to stop is a badge fed something OTHER than its own payload's
  // measured state: a bare flag, a literal, or an OR across two payloads. A census computed
  // from ONE payload is still that payload's own measured state -- read at a finer grain
  // than the envelope, because the envelope cannot express it. The identifier is captured
  // the same way, so the one-badge-per-payload identity below still holds over it.
  //
  // Deliberately NARROW: the `> 0` is required, so `live={!!census}` (a presence check
  // dressed as a liveness check) still fails to parse. Mutation-proven in
  // test_integrations_tab_is_measured: swapping this expression for `connectors?.live`
  // goes red THERE, so the two gates now disagree in opposite directions and both must
  // be satisfied.
  /^!!(\w+) && \1\.\w+ > 0$/,
  // A per-ROW badge. One connector's own `connected` is the measured outcome of ITS token
  // exchange; the envelope's `live` would say "some other provider answered", which is the
  // exact substitution this gate was written to catch. The row is the payload here.
  /^(\w+)\.connected$/,
];

interface Badge { tag: string; loadingFlag: string; payload: string; livePayload: string }

function badges(): Badge[] {
  return openingTags(SRC, 'ProvenanceBadge').map((tag) => {
    const loading = tag.match(/loading=\{(\w+) && !(\w+)\}/);
    expect(loading, `loading= must be \`<flag> && !<payload>\` in: ${tag}`).not.toBeNull();
    const liveExpr = tag.match(/live=\{([\s\S]*?)\}\s*\n/);
    expect(liveExpr, `live= must be present in: ${tag}`).not.toBeNull();
    const expr = (liveExpr as RegExpMatchArray)[1].trim();
    const hit = LIVE_FORMS.map((r) => expr.match(r)).find((m) => m !== null);
    expect(hit, `live= must read one payload's own .live, got \`${expr}\``).toBeTruthy();
    return {
      tag,
      loadingFlag: (loading as RegExpMatchArray)[1],
      payload: (loading as RegExpMatchArray)[2],
      livePayload: (hit as RegExpMatchArray)[1],
    };
  });
}

describe('every provenance badge on Model Operations reads its OWN payload', () => {
  it('finds six badges, which is the measured-read count after this change', () => {
    // A cardinality pin, per CLAUDE.md: there is no independent population for "how many
    // reads should this surface have", so the number is pinned and a seventh read (or a
    // deleted sixth) shows up as a diff here rather than as silence.
    //
    // 2 dependency reads (pre-existing) + 2 activity reads + 2 cost reads = 6.
    //
    // RAISED 6 -> 8 on 2026-11-16: the Integrations tab's connector census, and the
    // per-connector Details modal. Both are new MEASURED reads, so the count moving is the
    // intended signal -- the number is the measured-read count, and two reads were added.
    expect(openingTags(SRC, 'ProvenanceBadge')).toHaveLength(8);
  });

  it('pairs loading and live on the SAME payload, every badge', () => {
    // THE ASSERTION THAT CATCHES TWO READS COLLAPSED ONTO ONE. If the by-model badge is
    // pointed at `costTrend`, a Cost Explorer failure on ONE of the two requests would
    // publish the other's verdict over both numbers. `tsc` cannot see that: both are
    // objects with a `live` boolean.
    const parsed = badges();
    expect(parsed).toHaveLength(8);
    for (const b of parsed) {
      expect(b.livePayload, `badge pairs ${b.loadingFlag}/!${b.payload} with ${b.livePayload}.live`)
        .toBe(b.payload);
    }
  });

  it('gives every read its own badge, so no payload is badged twice', () => {
    const payloads = badges().map((b) => b.payload);
    expect(new Set(payloads).size).toBe(payloads.length);
    // Positive, paired with the uniqueness check above: these are the six, by name. A
    // renamed state variable must be renamed here too, which is the point.
    expect(payloads.sort()).toEqual([
      // `connectorCensus` is the Integrations tab's census and `selectedConnector` is one
      // connector ROW in the Details modal. They are DIFFERENT payloads at different
      // grains, which is why the uniqueness check above still holds: badging a row with
      // the envelope's liveness would say "some other provider answered".
      'auditFeed', 'connectorCensus', 'costByModel', 'costTrend', 'fleetInventory',
      'knowledgeBases', 'selectedConnector', 'trailActivity',
    ]);
  });

  it('pairs loading with the ABSENCE of a payload, never with a bare flag', () => {
    // `live={x?.live === true}` reads false before `x` exists, which tells the customer
    // their account is not connected for the first seconds of every visit. The badge's
    // Pending arm exists for exactly that window, and `loading && !payload` is what
    // selects it without pinning it there once the payload lands.
    for (const b of badges()) expect(b.tag).toContain(`loading={${b.loadingFlag} && !${b.payload}}`);
    // Three independent in-flight flags, one per request batch, so the Activity tab's
    // spinner cannot describe the Trends tab's read.
    expect(new Set(badges().map((b) => b.loadingFlag))).toEqual(
      // `connectorsLoading` added 2026-11-16. Four in-flight flags, one per request batch:
      // the Integrations read is its own batch precisely because it must not be triggered
      // by another tab's arrival -- it authenticates outbound.
      new Set(['edgesLoading', 'activityLoading', 'spendLoading', 'connectorsLoading']),
    );
  });

  it('never hardcodes a Live arm anywhere on this surface', () => {
    expect(SRC).not.toContain('live={true}');
    // Paired positive: the Live arm is only reachable through ProvenanceBadge, and a bare
    // LiveDataBadge (whose default arm is Live when `live` is omitted) is not used at all.
    expect(openingTags(SRC, 'LiveDataBadge')).toHaveLength(0);
    expect(openingTags(SRC, 'ProvenanceBadge').length).toBeGreaterThan(0);
  });

  it('carries each payload OWN note into the badge tooltip, not a shared string', () => {
    // The note is the read's method and its caveats ("counts are a floor, not a total").
    // Dropping it leaves a Live pill with no way to find out what it measured.
    for (const b of badges().filter((x) => x.tag.includes('detail='))) {
      expect(b.tag).toContain(`detail={${b.payload}?.note}`);
    }
    // Positive on the count, so deleting every `detail=` cannot pass vacuously.
    expect(badges().filter((x) => x.tag.includes('detail=')).length).toBe(4);
  });
});

// ───────────────────────── The reads themselves ─────────────────────────

describe('the measured reads degrade independently', () => {
  it('uses allSettled for all three batches, never all()', () => {
    // `Promise.all` rejects the whole batch on the first failure, so one unreadable source
    // would blank the other's panel - which is the same defect as a shared badge, arriving
    // through the fetch instead of the render.
    expect((SRC.match(/Promise\.allSettled\(/g) ?? [])).toHaveLength(3);
    expect(SRC).not.toContain('Promise.all(');
  });

  it('commits each arm of a batch separately, so a rejection cannot discard its sibling', () => {
    expect(SRC).toContain("if (feed.status === 'fulfilled') setAuditFeed(feed.value);");
    expect(SRC).toContain("if (trail.status === 'fulfilled') setTrailActivity(trail.value);");
    expect(SRC).toContain("if (trend.status === 'fulfilled') setCostTrend(trend.value);");
    expect(SRC).toContain("if (byModel.status === 'fulfilled') setCostByModel(byModel.value);");
  });

  it('reads the audit FEED route, not the bare-array sibling that 200s when degraded', () => {
    expect(SRC).toContain('governAuditApi.listFeed(undefined, 50)');
    // `GET /events` serves an in-memory buffer at HTTP 200 when the DynamoDB read fails, so
    // it cannot answer the question a Live badge claims to answer.
    expect(SRC).not.toContain('governAuditApi.list(');
    // And the dead prefix the old badge named is not resurrected as a path anywhere.
    expect(SRC).not.toContain("'/govern/audit'");
  });

  it('reads CloudTrail through the typed client, with its window stated', () => {
    expect(SRC).toContain('governTrailApi.aiActivity(24)');
  });

  it('keeps the once-only activity flag OUT of the effect deps', () => {
    // A `useState` once-flag in the deps tears the effect down the moment it is set, which
    // cancels the in-flight read and pins both activity badges on Pending forever.
    expect(SRC).toContain('const activityRequested = useRef(false)');
    expect(SRC).toContain('if (activeTab !== \'activity\' || activityRequested.current) return;');
    expect(SRC).not.toContain('[activeTab, activityRequested]');
    expect(SRC).not.toContain('setActivityRequested');
  });
});

describe('the billable reads are behind a click, not a mount or a tab switch', () => {
  it('calls Cost Explorer only from inside the click handler', () => {
    const open = SRC.indexOf('const loadMeasuredSpend = useCallback(');
    const close = SRC.indexOf('}, [spendRequested]);', open);
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(open);

    const calls = [...SRC.matchAll(/governCostApi\.\w+\(/g)];
    // Positive: both reads exist. Negative alone would pass if Cost Explorer were deleted.
    expect(calls.map((m) => m[0])).toEqual(['governCostApi.trend(', 'governCostApi.byModel(']);
    for (const m of calls) {
      expect(m.index, `${m[0]} must sit inside loadMeasuredSpend`).toBeGreaterThan(open);
      expect(m.index).toBeLessThan(close);
    }
  });

  it('fires the handler from an onClick, and shows the charge before it is pressed', () => {
    const card = section('Measured AWS spend', 'Illustrative fleet trend charts');
    expect(card).toContain('onClick={loadMeasuredSpend}');
    expect(card).toContain('billed by AWS at roughly one US cent');
    expect(card).toContain('Nothing is read until this button is pressed.');
    // The button is the ONLY path in: a `useEffect` that also fetched would make the
    // disclosure decorative.
    expect(card).not.toContain('useEffect');
  });

  it('does not reach for the two reads this module has measured as expensive', () => {
    // 213s cold, and the data-source sweep bills ~$0.04 for its Cost Explorer probes.
    expect(SRC).not.toContain('model-dependencies');
    expect(SRC).not.toContain('governDataSourcesApi');
    expect(SRC).not.toContain('data-sources/status');
  });
});

// ───────────── The per-model map: measured, free, and three-armed ─────────────

describe('the per-model dependency map costs no new read', () => {
  /**
   * ANCHORED ON THE CARD'S OPENING, NOT ON ITS HEADING TEXT.
   *
   * `section('Measured edges by model', ...)` looked right and silently excluded the
   * heading's own `title=`, because a JSX attribute precedes the text node it sits beside.
   * Two assertions below passed over the wrong window before this was fixed. The class
   * string is unique to this card and `section` fails loudly if it ever stops existing, so
   * a restyle turns this red rather than quietly widening the window.
   */
  const map = () =>
    section('text-sm font-semibold text-slate-900 cursor-help', 'Illustrative dependency fixture');

  it('issues NO request of its own: it regroups the two payloads already fetched', () => {
    /**
     * THE PERFORMANCE CONSTRAINT, ASSERTED RATHER THAN INTENDED.
     *
     * The per-model declared-and-observed graph is one route away and is the most expensive
     * read in the module (13.8s warm, 213s cold, measured and recorded at
     * `ModelManagement.tsx:271-277`). It is already rendered by its own panel on the
     * Dependencies sub-tab, which was moved off every arrival path for exactly that cost. So
     * this map is built from `by_model` and the knowledge-base rows the totals card above it
     * had already fetched and was discarding.
     *
     * Asserted as an ABSENCE OF CALLS inside the card, plus the whole-file ban below, so a
     * later edit cannot quietly add a third fetch to this tab.
     */
    expect(map()).not.toContain('governFleetApi');
    expect(map()).not.toContain('governKnowledgeBasesApi');
    expect(map()).not.toContain('useEffect');
    expect(map()).not.toContain('Promise.');
    // Paired positive: the card is really there and really reads the derive, so the four
    // negatives above are not clean merely because the section is empty.
    expect(map()).toContain('rows={edges.agentModelRows}');
    expect(map()).toContain('rows={edges.kbModelRows}');

    // Exactly two fetch batches remain on the dependency path (the pre-existing pair), and
    // they are still issued once, from the one lazy effect.
    expect((SRC.match(/governFleetApi\.inventory\(\)/g) ?? [])).toHaveLength(1);
    expect((SRC.match(/governKnowledgeBasesApi\.list\(\)/g) ?? [])).toHaveLength(1);
  });

  it('carries no provenance badge of its own, because its payloads are badged once', () => {
    // Two badges over `fleetInventory` would let one read publish two verdicts, which is
    // the defect the badge/payload identity at the top of this file exists to catch. The
    // method moves into the heading tooltip instead.
    expect(map()).not.toContain('ProvenanceBadge');
    expect(map()).not.toContain('MockDataBadge');
    expect(map()).toContain('Grouped from the two reads badged on the card above this one.');
  });

  it('sits ABOVE the fixture map, and the two no longer share a name', () => {
    // Order is the disclosure: the reader meets the measured map first. And the fixture
    // panel was literally called "Dependency Map by Model" until this change, which is the
    // measured card's subject - two panels with one name is how provenance gets borrowed.
    expect(SRC.indexOf('Measured edges by model'))
      .toBeLessThan(SRC.indexOf('<SeededPanel title="Illustrative dependency map by model"'));
    expect(SRC).not.toContain('title="Dependency Map by Model"');
  });

  it('tells IN FLIGHT apart from NOT MEASURED, which it cannot borrow a badge for', () => {
    /**
     * For the first second of every visit `rows` is null because nothing has answered yet.
     * Printing "not measured" then tells the customer their account is unreadable when it is
     * merely slow — the same lie the `ProvenanceBadge` Pending arm exists to prevent two
     * cards up. This card deliberately has no badge of its own, so it cannot borrow that arm
     * and has to make the distinction in its own body.
     *
     * Each list pairs the shared in-flight flag with the ABSENCE OF ITS OWN payload, exactly
     * as the badges do, so the knowledge-base list cannot report the fleet read's progress.
     */
    expect(map()).toContain('loading={edgesLoading && !fleetInventory}');
    expect(map()).toContain('loading={edgesLoading && !knowledgeBases}');
    // Counted, so one list keeping the guard cannot cover for the other losing it.
    expect((map().match(/loading=\{edgesLoading && !\w+\}/g) ?? [])).toHaveLength(2);

    // And the two arms say different things. One string for both would compile and would
    // re-merge the states this test exists to keep apart. Asserted over the whole component
    // rather than the card, because the arms live in `MeasuredModelEdgeList` above it.
    expect(SRC).toContain('rows === null && loading ?');
    expect(SRC).toContain('Still reading, so no models are listed yet.');
    expect(SRC).toContain('Not measured, so no models are listed here.');
    // Four arms, so a falsiness collapse fails: the empty-measured arm is tested by LENGTH
    // and the two unread arms by `=== null`, never by `!rows` or `rows?.length`.
    expect(SRC).toContain('rows.length === 0 ?');
    expect(SRC).not.toMatch(/rows\?\.length/);
    expect(SRC).not.toContain('!rows ?');
  });

  it('keeps the declared/observed distinction instead of flattening it', () => {
    // Both reads return CONFIGURATION, so every edge here is `declared`. Calling the card
    // "measured edges" without that word would let a config count be read as traffic.
    expect(map()).toContain('declared only');
    expect(map()).toContain('title={DECLARED_ONLY_EDGE_NOTE}');
  });

  it('states the two key spaces and refuses to join them', () => {
    // The agent list keys on the raw `foundationModel` string (verified: `canonical_model_id`
    // appears nowhere in `govern_fleet_service.py`), the knowledge-base list on a canonical
    // model id. A join would attribute one model's edges to another's label.
    expect(map()).toContain('headingTitle={AGENT_MODEL_KEY_SPACE}');
    expect(map()).toContain('headingTitle={KB_MODEL_KEY_SPACE}');
    expect(map()).toContain('title={EDGE_KEY_SPACES_NOT_JOINED}');
    expect(map()).toContain('Two lists, deliberately not joined into one row per model.');
  });
});

describe('summariseDependencyEdges: an unread map is null, a read empty one is a finding', () => {
  const fleet = (live: boolean, rows: Array<{ key: string; count: number }>) => ({
    by_model: rows,
    model_not_determined: 2,
    live,
  });
  const kbs = (live: boolean, models: Array<string | null>) => ({
    knowledge_bases: models.map((m) => ({ embedding_model_arn: m })),
    live,
  });
  const run = (
    f: ReturnType<typeof fleet> | null,
    k: ReturnType<typeof kbs> | null,
  ) => summariseDependencyEdges({ fleetInventory: f, knowledgeBases: k, seededEdges: 16 });

  it('returns null for a read that never landed, on BOTH lists', () => {
    const e = run(null, null);
    expect(e.agentModelRows).toBeNull();
    expect(e.kbModelRows).toBeNull();
  });

  it('returns null for a payload that arrived carrying rows and live:false', () => {
    // CROSSES THE BRANCH THAT MATTERS. A cached or fallback shape can carry rows AND
    // `live: false`, and trusting the rows because they are present is how a fallback
    // becomes a measurement. These fixtures are deliberately NON-EMPTY.
    const e = run(fleet(false, [{ key: 'm-1', count: 3 }]), kbs(false, ['embed-1']));
    expect(e.agentModelRows).toBeNull();
    expect(e.kbModelRows).toBeNull();
  });

  it('returns an EMPTY ARRAY, never null, when the read landed and found nothing', () => {
    // The finding arm. `[]` and `null` are different answers and the component renders
    // different sentences for them; collapsing the two is the whole defect class.
    const e = run(fleet(true, []), kbs(true, []));
    expect(e.agentModelRows).toEqual([]);
    expect(e.kbModelRows).toEqual([]);
    expect(e.agentModelRows).not.toBeNull();
    expect(e.kbModelRows).not.toBeNull();
    // And the totals that go with it are a measured 0, not "not measured".
    expect(formatMeasuredEdgeCount(e.agentModelEdges)).toBe('0');
    expect(formatMeasuredEdgeCount(e.kbEmbeddingEdges, e.kbTotal)).toBe('0 of 0');
  });

  it('groups a knowledge-base list by model and drops the ones declaring none', () => {
    const e = run(null, kbs(true, ['embed-a', 'embed-a', 'embed-b', null, '  ']));
    expect(e.kbModelRows).toEqual([
      { modelKey: 'embed-a', edges: 2 },
      { modelKey: 'embed-b', edges: 1 },
    ]);
    // The ones declaring no model are a separate published count, not a row.
    expect(e.kbTotal).toBe(5);
    expect(e.kbEmbeddingEdges).toBe(3);
    expect(e.kbWithoutEmbeddingModel).toBe(2);
  });

  it('the map and the total it sits under are the SAME number, both arms', () => {
    // AN ACCOUNTING IDENTITY, not two independent reads of one payload. A regrouping bug
    // would otherwise put a map beside a total that contradicts it, with both labelled
    // measured and nothing to say which is wrong.
    const e = run(
      fleet(true, [{ key: 'm-1', count: 3 }, { key: 'm-2', count: 5 }]),
      kbs(true, ['embed-a', 'embed-a', 'embed-b']),
    );
    const sum = (rows: typeof e.agentModelRows) =>
      rows === null ? null : rows.reduce((t, r) => t + r.edges, 0);
    expect(sum(e.agentModelRows)).toBe(e.agentModelEdges);
    expect(sum(e.kbModelRows)).toBe(e.kbEmbeddingEdges);
    expect(e.agentModelEdges).toBe(8);
  });

  it('never merges the two key spaces, even when a key appears in both', () => {
    // The same string in both reads does NOT prove the two spellings name one model, and
    // the component shows two lists for that reason. Asserted with a colliding key so a
    // future "helpful" merge fails here.
    const e = run(fleet(true, [{ key: 'shared-id', count: 4 }]), kbs(true, ['shared-id']));
    expect(e.agentModelRows).toEqual([{ modelKey: 'shared-id', edges: 4 }]);
    expect(e.kbModelRows).toEqual([{ modelKey: 'shared-id', edges: 1 }]);
    expect(e.measuredTotal).toBe(5);
  });

  it('degrades the two lists INDEPENDENTLY, so one refusal does not blank the other', () => {
    const fleetOnly = run(fleet(true, [{ key: 'm-1', count: 2 }]), null);
    expect(fleetOnly.agentModelRows).toEqual([{ modelKey: 'm-1', edges: 2 }]);
    expect(fleetOnly.kbModelRows).toBeNull();
    // A total over a partly-read estate stays null: it would be an undercount otherwise.
    expect(fleetOnly.measuredTotal).toBeNull();

    const kbOnly = run(null, kbs(true, ['embed-a']));
    expect(kbOnly.agentModelRows).toBeNull();
    expect(kbOnly.kbModelRows).toEqual([{ modelKey: 'embed-a', edges: 1 }]);
    expect(kbOnly.measuredTotal).toBeNull();
  });

  it('orders rows by edge count, so the biggest consumer is first', () => {
    const e = run(
      fleet(true, [{ key: 'b', count: 1 }, { key: 'a', count: 9 }, { key: 'c', count: 9 }]),
      null,
    );
    // Ties break on the key, so the order is stable rather than read-order dependent.
    expect(e.agentModelRows?.map((r) => r.modelKey)).toEqual(['a', 'c', 'b']);
  });
});

// ───────────────────────── Null is never zero ─────────────────────────

describe('a failed read renders an absence, never a zero', () => {
  it('routes every measured activity count through the null-safe formatter', () => {
    // `?? null` and not `?? 0`: an unreadable audit log is not an empty one, and an
    // unreadable CloudTrail window is not a quiet account. The whole call is asserted, not
    // the fragment, so swapping either argument's fallback is visible.
    const wanted = [
      'formatMeasuredEdgeCount(auditFeed?.measured ?? null, auditFeed?.total ?? null)',
      'formatMeasuredEdgeCount(auditFeed?.seeded ?? null)',
      'formatMeasuredEdgeCount(trailActivity?.total ?? null)',
      'formatMeasuredEdgeCount(trailActivity?.errors ?? null, trailActivity?.total ?? null)',
    ];
    for (const w of wanted) expect(SRC).toContain(w);
  });

  it('coerces no measured quantity to zero in the panels added here', () => {
    // Scoped to the measured cards: the fixture comparison table legitimately carries
    // `|| 0` over invented numbers, so a file-wide ban would be a false failure and would
    // get this gate deleted.
    const activity = section('Control-plane audit log', '<SeededPanel title="Illustrative activity feed"');
    const spend = section('Measured AWS spend', 'Illustrative fleet trend charts');
    // Same anchor as the describe above, and for the same reason: the heading text starts
    // AFTER its own `title=`, so anchoring on it leaves the tooltip outside the window.
    const map = section(
      'text-sm font-semibold text-slate-900 cursor-help', 'Illustrative dependency fixture',
    );
    for (const [name, card] of [
      ['activity', activity], ['spend', spend], ['per-model map', map],
    ] as const) {
      expect(card, `${name} card must not coerce a measured null to 0`).not.toContain('?? 0');
      expect(card, `${name} card must not coerce a measured null to 0`).not.toContain('|| 0');
    }
    // Paired positive, so the three sections are not vacuously clean because they are empty.
    expect(activity).toContain('formatMeasuredEdgeCount(');
    expect(spend).toContain('?.live === true');
    expect(map).toContain('rows={edges.agentModelRows}');
  });

  it('the formatter it leans on actually distinguishes null from zero', () => {
    // A VALUE assertion, because the source assertions above are only as good as this.
    // `=== null` and falsiness agree on every input EXCEPT 0, and 0 is the whole point.
    expect(formatMeasuredEdgeCount(null)).toBe('not measured');
    expect(formatMeasuredEdgeCount(0)).toBe('0');
    expect(formatMeasuredEdgeCount(0, 50)).toBe('0 of 50');
    expect(formatMeasuredEdgeCount(null, 50)).toBe('not measured');
    expect(formatMeasuredEdgeCount(4, null)).toBe('4');
  });

  it('tests the tri-state fields by identity, never by truthiness', () => {
    const activity = section('Control-plane audit log', '<SeededPanel title="Illustrative activity feed"');
    // `truncated` is optional on the wire: a server that cannot answer sends neither true
    // nor false, and `undefined` must not read as "the whole store was returned".
    expect(activity).toContain('auditFeed?.truncated === true');
    expect(activity).toContain('auditFeed?.truncated === false');
    expect(activity).toContain('Not measured');
    expect(activity).not.toMatch(/truncated\s*\?/);
    expect(activity).not.toContain('!auditFeed.truncated');
    // The seeded share is a COUNT, so 0 is a real measured answer and must be told apart
    // from "not measured" rather than folded into it.
    expect(activity).toContain('auditFeed?.seeded === 0');
    expect(activity).toContain("typeof auditFeed?.seeded === 'number'");
  });

  it('never renders rows from a payload whose own read is not live', () => {
    const activity = section('Control-plane audit log', '<SeededPanel title="Illustrative activity feed"');
    expect(activity).toContain('auditFeed?.live === true && auditFeed.events.length > 0');
    expect(activity).toContain('trailActivity?.live === true && trailActivity.events.length > 0');
  });
});

// ───────────────────────── Every cost carries its period ─────────────────────────

describe('no cost reaches the screen without the window it covers', () => {
  const spend = () => section('Measured AWS spend', 'Illustrative fleet trend charts');

  it('states the six-month breakdown period beside its total', () => {
    // ONE construct, not two assertions that could drift: the period and the denominator
    // travel with the number. The two cost reads cover DIFFERENT windows - 30 days against
    // six months - so a total without its window invites a reconciliation that is wrong.
    expect(spend()).toContain(
      '`${costByModel.period_start} to ${costByModel.period_end}, over ${costByModel.by_model.length} usage type(s).',
    );
    expect(spend()).toContain('A LONGER window than the tile to the left, so the two totals are not comparable.');
  });

  it('states the daily trend window, by its own first and last day', () => {
    expect(spend()).toContain('`Over ${costTrend.days.length} day(s), ${costTrend.days[0]?.date');
    expect(spend()).toContain('costTrend.days[costTrend.days.length - 1]?.date');
  });

  it('repeats the period on the per-row list, which is the part that gets screenshotted', () => {
    expect(spend()).toContain(
      '`Highest usage types, ${costByModel.period_start} to ${costByModel.period_end}`',
    );
  });

  it('shows no total at all when the period could not be read', () => {
    // The alternative - a total under "period unknown" - is the shape that gets quoted.
    expect((spend().match(/Period not measured, so no total is shown\./g) ?? [])).toHaveLength(2);
    expect(spend()).toContain("costTrend?.live === true && typeof costTrend.total === 'number'");
    expect(spend()).toContain("costByModel?.live === true && typeof costByModel.total === 'number'");
  });

  it('says the account trend is NOT model spend, because it carries no service filter', () => {
    // Measured 2026-11-10: `/govern/cost/trend` groups by day with no service dimension, so
    // its total is every AWS service in the account. Under a heading on a MODEL surface that
    // is the single most available misreading, so it is said on screen and in the tooltip.
    expect(spend()).toContain('Whole-account spend, recent window');
    expect(spend()).toContain('No service filter, so this is every AWS service and not model spend.');
    expect(spend()).toContain('This is the WHOLE ACCOUNT with no service filter applied');
  });
});

// ───────────────────── The trend charts: one wired, two deleted ────────────────────────

describe('no chart on the Trends tab draws a generated series', () => {
  /**
   * THREE CHARTS WERE FED BY `getFleetTrendData(30)`, WHICH IS A TRIGONOMETRY FUNCTION.
   *
   *     avgCost:       380 + Math.sin(i / 4) * 40 + (days - i) * 2
   *     avgRisk:       45 - (days - i) * 0.15 + Math.sin(i / 8) * 5
   *     avgCompliance: 75 + (days - i) * 0.2
   *
   * on dates counted back from a hardcoded `2026-05-28`. The cost one was labelled
   * "Daily Cost ($)" and the compliance one "Fleet Compliance Trend (30d)" on an axis from
   * 60 to 100, so it filled the card with a rising line.
   *
   * A PLAUSIBLE LINE IS THE HARDEST FIXTURE TO SPOT, which is why these went unnoticed while
   * the numbers around them were being corrected: nothing about a smooth 30-day series looks
   * wrong, and the real cost answer was sitting in the same component's state the whole time.
   */
  it('the cost chart reads the MEASURED series, not the generator', () => {
    expect(SRC).toContain('<LineChart data={costTrend.days}>');
    expect(SRC).toContain('dataKey="amount"');
    // The generator must not reach any chart. `fleetTrends` still feeds the safety/quality
    // chart, which remains fixture-backed and badged -- so this bans it for COST only,
    // scoped to the card, rather than pretending the whole tab is measured.
    const card = section('Daily AWS cost', "activeTab === 'integrations'");
    expect(card).not.toContain('fleetTrends');
    expect(card).not.toContain('avgCost');
  });

  it('draws nothing at all when the series has not been read', () => {
    // An axis with no line reads as "spend was zero" -- the null-rendered-as-measured-zero
    // defect in chart form. So the arm is a SENTENCE, not an empty chart.
    const card = section('Daily AWS cost', "activeTab === 'integrations'");
    expect(card).toContain("costTrend?.live === true && Array.isArray(costTrend.days)");
    expect(card).toContain('No cost series is drawn because none has been read');
  });

  it('derives the window from the response instead of asserting 30d in the title', () => {
    const card = section('Daily AWS cost', "activeTab === 'integrations'");
    expect(card).toContain('{costTrend.days.length} measured day(s)');
    expect(card).toContain('costTrend.days[costTrend.days.length - 1]?.date');
    // The caveat that matters on a MODEL surface: this is every AWS service.
    expect(card).toContain('WHOLE\n                      ACCOUNT');
  });

  it('the risk and compliance series are GONE, not badged', () => {
    /**
     * Neither can be measured on this account. `GET /govern/posture-score/history` returns
     * `entries: []` with `live: false` and its own note says it is held in PROCESS MEMORY
     * only, so "two identical requests can report different trends".
     *
     * Deleted rather than badged because of the SHAPE: a rising 30-day compliance line is
     * the most board-pack-ready image on this surface, and a Demo pill does not travel with
     * a screenshot. That argument does not generalise to every fixture -- it is specific to
     * a chart whose misreading is both easy and consequential.
     */
    expect(SRC).not.toContain('avgRisk');
    expect(SRC).not.toContain('avgCompliance');
    expect(SRC).not.toContain('Fleet Compliance Trend');
    expect(SRC).not.toContain('Cost & Risk');
    // NON-VACUITY: the generator is still imported and still feeds one chart, so these bans
    // are not passing merely because `getFleetTrendData` left the file.
    expect(SRC).toContain('getFleetTrendData(30)');
    expect(SRC).toContain('avgSafety');
  });
});

// ───────────────────────── The badges that must NOT be cleared ─────────────────────────

describe('a badge that cannot honestly be replaced is still there', () => {
  /**
   * THE THREE WITH NO BACKEND AT ALL, asserted as whole constructs.
   *
   * Each names a system that is not deployed and that no endpoint on this backend probes.
   * `toContain` on the whole tag rather than on the integration string alone, so a panel
   * cannot keep its label while losing its badge.
   */
  /**
   * THE INTEGRATIONS ENTRY WAS REMOVED FROM THIS LIST ON 2026-11-16, AND THAT IS A GATE
   * PINNING A CONCLUSION THAT HAS STOPPED BEING TRUE.
   *
   * It used to read:
   *
   *     '<SeededPanel title="Integrations" integration="Connector health checks (no live
   *      probe is performed here)" />',
   *
   * under a `describe` titled "a badge that cannot honestly be replaced is still there" and
   * an `it` titled "because nothing live can replace it". That was a correct reading of the
   * repo at the time -- and `GET /govern/multicloud/status` does replace it. The tab now
   * reads that endpoint and renders a measured census (0 of 6 connected, 2 holding
   * credentials the provider rejected), so the premise "nothing live can replace it" is
   * false for this panel.
   *
   * THE OTHER TWO STAY, and the distinction is the point of keeping this list at all:
   * `Issues & Findings` needs an issue tracker (ServiceNow/Jira) that is NOT connected, and
   * `Discussions` needs a collaboration store that does not exist in this backend at all
   * (a grep for `discussion|comment_thread` over `backend/src` finds zero files). Removing
   * one entry because its premise expired is not a licence to remove the others.
   */
  const NO_BACKEND = [
    '<SeededPanel title="Issues & Findings" integration="Issue tracker (ServiceNow / Jira) + model validation pipeline" />',
    '<SeededPanel title="Discussions" integration="Collaboration store (comments are not persisted)" />',
  ];

  for (const tag of NO_BACKEND) {
    const label = (tag.match(/title="([^"]+)"/) as RegExpMatchArray)[1];
    it(`keeps the ${label} panel badged, because nothing live can replace it`, () => {
      expect(SRC).toContain(tag);
    });
  }

  it('reads the RELATED source for connectors, and still not an unrelated one', () => {
    /**
     * RE-POINTED 2026-11-16, in the direction that makes it stronger rather than weaker.
     *
     * It used to assert `card).toContain('INTEGRATIONS.map(integration =>')` and
     * `not.toContain('ProvenanceBadge')` -- i.e. it REQUIRED the fixture and FORBADE a
     * badge, because at the time the only candidate substitute was an unrelated source.
     *
     * The ban that still matters is the original one and it is kept verbatim:
     * `/govern/data-sources/status` probes AWS data SOURCES, bills ~$0.04, and its
     * reachability says nothing about whether ServiceNow answers. Clearing a connector
     * badge with it would be substituting a different question's answer.
     *
     * What changed is that the RIGHT source exists and is now read. So the assertion
     * inverts: the related endpoint is required, the unrelated one is still banned.
     */
    const card = section("activeTab === 'integrations'", "activeTab === 'reports'");
    // The TAB does not call the API directly -- it invokes the callback, which is correct:
    // the read must be reachable from exactly one place. My first version asserted
    // `card).toContain('multicloudApi')` and failed, because the call lives in
    // `readConnectors` near the top of the component. Assert what is true at each level.
    expect(card).toContain('readConnectors');
    expect(SRC).toContain('multicloudApi.status()');
    expect(card).not.toContain('INTEGRATIONS.map(integration =>');
    // The original ban, unchanged. Reachability of AWS data sources is not connector health.
    expect(card).not.toContain('governDataSources');
  });

  it('still badges every fixture-backed panel, all eight of them', () => {
    // Was nine. Integrations left the fixture set on 2026-11-16 when it became measured;
    // the remaining eight are findings, the dependency fixture, the dependency map,
    // activity, comparison, trends, reports, discussions. Making a panel live means
    // mounting a measured panel BESIDE it, never deleting its badge -- the Integrations tab
    // is the one case where the fixture was REPLACED rather than supplemented, because its
    // population was the thing that was wrong.
    expect(openingTags(SRC, 'SeededPanel')).toHaveLength(8);
    expect(openingTags(SRC, 'MockDataBadge').length).toBeGreaterThan(0);
  });

  it('keeps the surface-wide fixture disclosure above the tabs', () => {
    /**
     * THE ONE MUTATION THAT SURVIVED THE FIRST SWEEP, and it is the trap CLAUDE.md names:
     * a `toContain` is satisfied by a SIBLING COPY. This was
     *
     *     expect(SRC).toContain('<MockDataBadge integration={SEEDED_DEPENDENCY_INTEGRATION} />');
     *
     * and deleting the surface-wide disclosure at the top of the page left it GREEN,
     * because the identical tag also appears on the dependency tiles and inside the export
     * modal. The guard has to exist in a PARTICULAR place, so it is asserted two ways that
     * fail independently: scoped to the card it belongs to, and counted.
     */
    const card = section(
      'rounded-xl border border-dashed border-amber-300 bg-amber-50/60',
      'role="tablist"',
    );
    expect(card).toContain('<MockDataBadge integration={SEEDED_SURFACE_INTEGRATION} />');
    expect(card).toContain('MODEL_OPERATIONS_SURFACE_NOTE');
    expect(card).toContain('MODEL_OPERATIONS_SURFACE_HEADLINE');
    expect(openingTags(SRC, 'MockDataBadge')).toHaveLength(4);
  });

  it('no longer calls the WHOLE surface a fixture, because four panels on it are measured', () => {
    /**
     * CORRECTED 2026-11-12, and this gate used to PIN THE DEFECT. It asserted
     *
     *     expect(card).toContain('This surface is a demonstration fixture');
     *
     * which had been false since 2026-11-10: four measured substrates render on this
     * surface, one of them (`LiveModelEvalLeaderboard`) behind a `LiveDataBadge`. A blanket
     * "demonstration fixture" headline with a `MockDataBadge` beside it, over measured AWS
     * data, is this repo's honesty rule run backwards, and the note rendered two lines below
     * it already contradicted it by naming the measured panels.
     *
     * Over `codeOnly`, which is the right side of that trade here: the claim RENDERS, so a
     * docblock quoting the superseded sentence (as this one does) must not satisfy it.
     */
    expect(SRC).not.toContain('This surface is a demonstration fixture');
    // Paired positive, so deleting the headline entirely cannot pass the negative above.
    expect(MODEL_OPERATIONS_SURFACE_HEADLINE).toContain('demonstration fixture');
    expect(MODEL_OPERATIONS_SURFACE_HEADLINE).toContain('measured');
  });

  it('points each fixture badge at what ITS OWN panel is missing, not at one shared gap', () => {
    /**
     * The dependency integration string was on FIVE sites, two of which are not dependency
     * panels: the surface-wide disclosure above the tabs, and the report-template panel plus
     * its export modal. On a report template it said "wire a CMDB and these rows become
     * measured", which is false - what those rows lack is a model registry and an
     * attestation store.
     *
     * Counted, not `toContain`ed: one `toContain` on the dependency tag is satisfied by any
     * single surviving copy, which is exactly how the surface-wide mutation survived the
     * first sweep of this file (see the test above).
     */
    expect((SRC.match(/<MockDataBadge integration=\{SEEDED_DEPENDENCY_INTEGRATION\} \/>/g) ?? []))
      .toHaveLength(1);
    expect((SRC.match(/<MockDataBadge integration=\{SEEDED_SURFACE_INTEGRATION\} \/>/g) ?? []))
      .toHaveLength(1);
    expect((SRC.match(/\{SEEDED_REPORT_TEMPLATE_INTEGRATION\}/g) ?? [])).toHaveLength(2);

    // AND THE STRINGS THEMSELVES SAY DIFFERENT THINGS. Three constants that happened to
    // hold the same text would satisfy every count above while re-creating the defect.
    const strings = [
      SEEDED_DEPENDENCY_INTEGRATION,
      SEEDED_REPORT_TEMPLATE_INTEGRATION,
      MODEL_OPERATIONS_SURFACE_HEADLINE,
    ];
    expect(new Set(strings).size).toBe(strings.length);
    // The dependency one names the edge class it is really about, and says the AWS-resource
    // edges ARE measured - it used to read as though no dependency was obtainable at all.
    expect(SEEDED_DEPENDENCY_INTEGRATION).toContain('business-application');
    expect(SEEDED_DEPENDENCY_INTEGRATION).toContain('are measured');
    // And the report one does NOT name a service catalog, which is the wrong substrate.
    expect(SEEDED_REPORT_TEMPLATE_INTEGRATION).toContain('Model registry');
    expect(SEEDED_REPORT_TEMPLATE_INTEGRATION).not.toMatch(/CMDB|service catalog/i);
  });

  it('the surface note names EVERY measured panel, and each named one is really badged', () => {
    /**
     * GATED AT BOTH ENDS, which is what was missing. The only previous assertion about
     * this constant was that `ModelOperations.tsx` REFERENCES it — a cross-reference whose
     * destination nothing checked — and the note had gone stale underneath it: it said
     * "the two measured panels below" when there are THREE. The spend panel was added
     * later, behind a button because Cost Explorer bills, and the count was not updated.
     *
     * So: the note must NAME each measured substrate, AND each substrate must carry a
     * `ProvenanceBadge` naming the API it read.
     *
     * THE NAMES ARE NO LONGER TYPED HERE. They were a literal array in this test, which is
     * the hand-kept-list shape CLAUDE.md names: deleting an entry passed. They come from
     * `MEASURED_SUBSTRATE_NAMES` now, which the note is checked against and which the
     * reverse-direction test below checks against the real set.
     */
    for (const named of MEASURED_SUBSTRATE_NAMES) {
      expect(MODEL_OPERATIONS_SURFACE_NOTE, `the note must name the ${named} panel`)
        .toContain(named);
    }
    // Non-empty, so an emptied list cannot satisfy the loop above vacuously.
    expect(MEASURED_SUBSTRATE_NAMES.length).toBeGreaterThan(3);
    // It must NOT carry a bare count any more: a number is what went stale TWICE, and a
    // name cannot drift without the assertions here noticing.
    expect(MODEL_OPERATIONS_SURFACE_NOTE).not.toMatch(/\btwo measured panels\b/i);
    expect(MODEL_OPERATIONS_SURFACE_NOTE).not.toMatch(/\bTHREE panels are measured\b/);

    // THE OTHER END. Each named substrate's API must actually be cited on the surface.
    // These are the real `ProvenanceBadge` sources, so a panel that loses its badge — or
    // a note that names a panel which was never measured — fails.
    for (const api of [
      'bedrock-agent:GetAgent',
      'bedrock-agent:ListKnowledgeBases',
      'cloudtrail:LookupEvents',
      '/govern/audit/events/feed',
      'Cost Explorer (daily trend)',
      'Cost Explorer (grouped by usage type)',
      // Added 2026-11-16 with `connector status`. This is the OTHER END of the identity:
      // naming a panel in the note is not enough, the surface must actually cite the API
      // it read. Both badges for this panel cite the same source because both read the
      // same endpoint -- the census and one of its rows.
      'multicloud-connectors',
    ]) {
      expect(SRC, `a ProvenanceBadge must cite ${api}`).toContain(api);
    }
    // Counted, so a measured panel cannot lose its provenance label and leave the note
    // claiming it is labelled. RAISED 6 -> 8 on 2026-11-16 with the connector census and
    // its per-row modal.
    expect(openingTags(SRC, 'ProvenanceBadge')).toHaveLength(8);
  });

  it('the surface-level GAP list never names something the surface now measures', () => {
    /**
     * THE RELATION NOBODY WAS CHECKING, added 2026-11-16 after driving the page.
     *
     * Three accountings already existed here and all three were GREEN while the surface
     * badge was wrong: the measured-name list, the badge count, and the note's two-way
     * identity. What none of them related was `SEEDED_SURFACE_INTEGRATION` -- the
     * surface-wide "Integration needed: ..." tooltip -- to `MEASURED_SUBSTRATE_NAMES`.
     *
     * So when the Integrations tab became measured, the badge above the tabs went on
     * listing "connector health probes" among the integrations this surface still NEEDS,
     * two lines above a panel that reads them. A gap claim about something you measure is
     * the same defect class as a Live badge over a fixture, pointing the other way: it
     * understates rather than overstates, and it tells a customer to go buy something they
     * already have.
     *
     * Found by LOOKING AT THE SCREEN. That is the standing argument for driving the app
     * rather than reading it -- a defect can sit in the gap between two gates.
     */
    const gaps = SEEDED_SURFACE_INTEGRATION.toLowerCase();
    for (const measured of MEASURED_SUBSTRATE_NAMES) {
      // Compare on the distinctive HEAD NOUN, because the two lists phrase the same thing
      // differently ("connector status" vs "connector health probes"). A whole-phrase
      // compare would never match and the test would pass vacuously -- which is exactly how
      // the original defect survived three other accountings.
      const head = measured.split(' ')[0];
      expect(gaps, `the gap list still names "${head}", which this surface measures`)
        .not.toContain(head);
    }
    // NON-VACUITY: the gap list must still name the things that really ARE missing, or an
    // empty string would satisfy the loop above.
    for (const stillMissing of ['issue tracker', 'collaboration store', 'report substrate']) {
      expect(gaps).toContain(stillMissing);
    }
  });

  it('and the REVERSE: every measured panel on the surface is named in the note', () => {
    /**
     * THE DIRECTION THAT WAS MISSING, AND IT HAD ALREADY LET THE NOTE GO STALE AGAIN.
     *
     * The test above checks that each NAMED panel is really badged. Nothing checked that
     * each BADGED panel is named — and the note's own docblock claimed otherwise, in the
     * same words a reader would rely on: "the gate asserts each named substrate actually
     * carries a `ProvenanceBadge` naming its API, so adding a fourth measured panel without
     * naming it here fails rather than silently making this stale again."
     *
     * It did not fail. `LiveModelEvalLeaderboard` was mounted on the Comparison tab in that
     * same series of changes, reads `GET /govern/evals/leaderboard` and renders its own
     * `<LiveDataBadge source={data.source} />` — a fourth measured substrate. The note still
     * said "THREE panels are measured" and every test in this file stayed green. A
     * correction's own comment asserting a guarantee it did not implement is the exact shape
     * CLAUDE.md rule 4 is about.
     *
     * So the real set is DERIVED, two ways, and the mapping to names must cover it exactly:
     *
     *   1. the `ProvenanceBadge` payloads in this component, grouped by their loading flag
     *      (one flag per read batch, which is one panel);
     *   2. every component this file imports from the govern tree that renders a liveness
     *      badge of its own, found by reading those files.
     *
     * A fifth measured panel therefore fails HERE, by name, rather than silently.
     */

    // ── (1) the badges in this component, grouped by read batch ──
    const BATCH_TO_NAME: Record<string, string> = {
      edgesLoading: 'dependency edges',
      activityLoading: 'activity',
      spendLoading: 'spend',
      // Added 2026-11-16 with the Integrations tab's measured census. This identity is why
      // the entry could not be forgotten: the derived batch set gained `connectorsLoading`
      // and the test named it, rather than the note silently going stale for a fifth time.
      connectorsLoading: 'connector status',
    };
    const batches = [...new Set(badges().map((b) => b.loadingFlag))].sort();
    // The map must cover the DERIVED set exactly: a new read batch with no entry fails.
    expect(batches, 'every read batch must map to a name in the surface note')
      .toEqual(Object.keys(BATCH_TO_NAME).sort());

    // ── (2) the imported components that badge their own liveness ──
    // Local imports only, resolved against the govern tree and actually read. A component
    // that renders a live-capable badge is a measured panel on this surface even though its
    // badge is not in this file, which is precisely how the leaderboard slipped through.
    const localImports = [...RAW.matchAll(/from '(\.\/[^']+)'/g)].map((m) => m[1]);
    expect(localImports.length).toBeGreaterThan(3);
    const selfBadging: string[] = [];
    for (const rel of localImports) {
      // `DataSourceIndicator` DEFINES the badges; it is not a panel that uses one.
      if (rel.endsWith('DataSourceIndicator')) continue;
      const path = ['.tsx', '.ts'].map((ext) => join(GOVERN, `${rel}${ext}`)).find(existsSync);
      if (!path) continue;
      const body = codeOnly(readFileSync(path, 'utf8'));
      if (/<(?:LiveDataBadge|ProvenanceBadge)\b/.test(body)) {
        selfBadging.push(rel.split('/').pop() as string);
      }
    }
    const COMPONENT_TO_NAME: Record<string, string> = {
      LiveModelEvalLeaderboard: 'evaluation scores',
    };
    expect(selfBadging.sort(), 'a mounted self-badging component must map to a name')
      .toEqual(Object.keys(COMPONENT_TO_NAME).sort());
    // Positive on the walk itself: if the resolution broke, `selfBadging` would be empty
    // and the equality above would only pass by also emptying the map.
    expect(selfBadging.length).toBeGreaterThan(0);

    // ── and the two derived sets together must BE the published list ──
    const derived = [
      ...Object.values(BATCH_TO_NAME),
      ...Object.values(COMPONENT_TO_NAME),
    ].sort();
    expect(derived, 'MEASURED_SUBSTRATE_NAMES must equal the measured panels that exist')
      .toEqual([...MEASURED_SUBSTRATE_NAMES].sort());
  });

  it('no longer names a wired route as the missing integration', () => {
    // A badge that says "`/govern/audit` would have to be wired" on a screen that is
    // reading `/govern/audit/events/feed` three inches above it is a stale claim, and the
    // kind that gets restated by the next author because the file says it.
    const stale = [
      'integration="Govern audit trail (/govern/audit) + CloudTrail"',
      'integration="Model evaluation jobs (/govern/evals/leaderboard) + CloudWatch"',
      'integration="CloudWatch GetMetricData + Cost Explorer + /govern/compliance"',
    ];
    for (const s of stale) expect(SRC).not.toContain(s);
    // Paired positives: each was REPLACED by a statement of what is genuinely absent, not
    // simply deleted. A panel that lost its badge would pass the negatives above.
    expect(SRC).toContain('integration="Model-governance workflow feed (no system of record holds these actors, roles or approval narratives)"');
    expect(SRC).toContain('Per-model operational telemetry (CloudWatch GetMetricData for uptime and latency');
    expect(SRC).toContain('CloudWatch GetMetricData for the safety, quality and risk series');
  });
});

// ───────────────────────── Reuse, and the join that was NOT made ─────────────────────────

describe('the live leaderboard is reused, not rebuilt or merged', () => {
  it('mounts the existing component instead of fetching the leaderboard again', () => {
    expect(SRC).toContain("import LiveModelEvalLeaderboard from './safety/LiveModelEvalLeaderboard';");
    expect(openingTags(SRC, 'LiveModelEvalLeaderboard')).toHaveLength(1);
    // A second renderer over the same payload is a second place for its null-is-not-zero
    // rule to be got wrong - and for safety scores, 0 is the BEST value, so a null shown
    // as 0 publishes an unmeasured job as flawless.
    expect(SRC).not.toContain('governEvalsApi');
  });

  it('does not project real eval scores onto the fixture comparison table', () => {
    // The leaderboard keys on EVALUATION JOB and carries its own models; the table keys on
    // the `MODELS` fixture id. Joining them would put a measured score against a model
    // nobody measured, under a Live badge. The jobs also span five metric sets on
    // different scales, so there is no overall rank to join on in the first place.
    const table = section('COMPARISON_METRICS.map(metric', "activeTab === 'trends'");
    expect(table).toContain('comparisonData[id]?.[metric.metric]');
    expect(table).not.toContain('LiveModelEvalLeaderboard');
    expect(table).not.toContain('leaderboard');
    expect(table).not.toContain('quality_mean');
    expect(table).not.toContain('safety_mean');
  });

  it('puts the measured leaderboard ABOVE the fixture it supersedes', () => {
    // Order is the disclosure: the reader meets the real scores first, and the fixture
    // below is then read as an illustration rather than as the substrate.
    expect(SRC.indexOf('<LiveModelEvalLeaderboard />'))
      .toBeLessThan(SRC.indexOf('<SeededPanel title="Illustrative model comparison"'));
    expect(SRC.indexOf('Control-plane audit log'))
      .toBeLessThan(SRC.indexOf('<SeededPanel title="Illustrative activity feed"'));
    expect(SRC.indexOf('Measured AWS spend'))
      .toBeLessThan(SRC.indexOf('<SeededPanel title="Illustrative fleet trend charts"'));
  });
});

// ───────────────────────── House rules this surface is held to ─────────────────────────

describe('the added panels obey the module house style', () => {
  it('adds no rendered paragraph, against a ceiling of zero', () => {
    // Asserted here as well as in `test_model_prose_density.test.ts` so this change is
    // defended by a gate inside its own diff. Captions in this module are `div`/`span`.
    expect((SRC.match(/<p[ >]/g) ?? [])).toHaveLength(0);
  });

  it('renders no banned module vocabulary and no em dash', () => {
    const jargon = /\b(inversions?|the ladder|rungs?|population|cadence|spine|tombstones?)\b/i;
    // Over `codeOnly`, matching how the module's own scan reads these files: the words are
    // banned from what a reader sees, not from the comments that explain the code.
    const rendered = [
      ...SRC.matchAll(/\b(?:title|subtitle|placeholder|aria-label|detail)="([^"]{4,})"/g),
      ...SRC.matchAll(/>\s*([A-Za-z][^<>{}]{8,})\s*</g),
    ].map((m) => m[1]);
    expect(rendered.length).toBeGreaterThan(10);
    expect(rendered.filter((s) => jargon.test(s))).toEqual([]);
    expect(rendered.filter((s) => s.includes('—'))).toEqual([]);
  });

  it('uses the Icon component and no emoji in the added panels', () => {
    const activity = section('Control-plane audit log', '<SeededPanel title="Illustrative activity feed"');
    const spend = section('Measured AWS spend', 'Illustrative fleet trend charts');
    for (const card of [activity, spend]) {
      expect(card).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2700}-\u{27BF}]/u);
    }
  });
});

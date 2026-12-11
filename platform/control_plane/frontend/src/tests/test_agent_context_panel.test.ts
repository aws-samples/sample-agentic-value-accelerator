/**
 * Gates for `AgentContextPanel.tsx` — four places the RENDERER claimed more than its data.
 *
 * `test_registry_agents_expand.test.ts` gates `agentContextDerive.ts`, and every rule it
 * asserts was already correct. The defects this file closes were all in the panel: rules the
 * derive module exports and the renderer either never called or actively bypassed.
 *
 * WHY THIS FILE IS `.test.ts` AND NOT `.test.tsx`
 * ----------------------------------------------
 * `vitest.config.ts:5` is `include: ['src/**\/*.test.ts']`. Measured, not assumed: a probe
 * file at `src/tests/tmp_probe_ext.test.tsx` containing a deliberately failing assertion was
 * run as `npx vitest run src/tests/tmp_probe_ext.test.tsx` and vitest answered
 * "No test files found, exiting with code 1" and echoed `include: src/**\/*.test.ts`. A gate
 * in a `.tsx` file is therefore not a weak gate, it is NO gate — it never executes, and
 * `npm test` stays green whatever it asserts. There is also no jsdom and no
 * react-testing-library in this project, so a mounting test could not run even if collected.
 *
 * So this follows the established precedent instead, which is two-layered and is what the
 * rest of `src/tests/` does (`test_measured_counts_reach_the_surface.test.ts` is the closest
 * model):
 *
 *   LAYER 1 — BEHAVIOUR. The derive predicates, exercised on the exact fixtures the panel
 *     receives, including the shape of the real degraded 200. These prove the predicates say
 *     what the fix assumes they say, and they prove the defect was real: the template-literal
 *     and literal-`true` tests both demonstrate the FALSE claim the old code produced.
 *   LAYER 2 — SOURCE. Comment-stripped assertions that the panel actually calls those
 *     predicates. A behaviour test on a derive function cannot fail because a renderer
 *     ignores it — that is precisely how `occupancyRenderable` came to exist, be correct, and
 *     be referenced nowhere outside its own file. Only a source gate binds the renderer here.
 *
 * `codeOnly` is mandatory for both directions: the panel's docblock now explains each defect,
 * and explaining them requires writing `fieldView(true,` and the composite template literal
 * in prose. A raw-text gate would fail on the explanation and the explanation is the more
 * valuable artefact. A vacuity guard below keeps a broken stripper from passing everything.
 *
 * Every test names the mutation that reddens it; each was applied and observed, not reasoned
 * about. See the final report for the per-mutation results.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

import { codeOnly } from './sourceText';
import {
  ROLE_OCCUPANCY_MAX_AGE_SEC,
  blastRadiusText,
  fieldView,
  hasSectionData,
  measuredSections,
  occupancyAge,
  occupancyRenderable,
} from '../components/agents/agentContextDerive';

const PANEL_PATH = join(__dirname, '..', 'components', 'agents', 'AgentContextPanel.tsx');
const panel = codeOnly(readFileSync(PANEL_PATH, 'utf-8'));

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

const SECTION_IDS = [
  'identity',
  'ava_control_metadata',
  'join',
  'runtime',
  'network',
  'control',
  'role_occupancy',
  'gateway_cedar',
  'discovery',
] as const;

/**
 * The REAL degraded 200, transcribed from `agent_context_service.py:598-615`.
 *
 * `GetRegistryRecord` throws → the envelope is returned with `live: false`, a note, an empty
 * `sections_measured`, all nine names in `sections_unmeasured`, and — the part that mattered
 * — NO section keys at all. HTTP 200. Neither `error` nor `!ctx`, so the old guard let it
 * through to the nine-section grid.
 */
const DEGRADED_200 = {
  record_id: 'NOSUCHRECORD1',
  read_at: '2026-10-29T12:00:00+00:00',
  live: false,
  source: 'agent-registry-control:GetRegistryRecord',
  note:
    'Not measured: the registry record could not be read (ValidationException). Every '
    + 'section is therefore absent; this is not a statement about the agent.',
  sections_measured: [],
  sections_unmeasured: [...SECTION_IDS],
} as never;

/** The partial degrade that must KEEP rendering: the record read, eight sections did not. */
const PARTIAL_DEGRADE = {
  record_id: 'r',
  read_at: '2026-10-29T12:00:00+00:00',
  live: true,
  source: 'agent-registry-control:GetRegistryRecord',
  sections_measured: ['identity'],
  identity: { live: true, source: 'agent-registry-control:GetRegistryRecord', record_id: 'r' },
  join: { live: false, source: 'registry', note: 'Not measured: AccessDenied.' },
  runtime: { live: false, source: 'n/a', note: 'Not measured: AccessDenied.' },
  network: { live: false, source: 'n/a', note: 'Not measured: AccessDenied.' },
  control: { live: false, source: 'iam', note: 'Not measured: AccessDenied.' },
  role_occupancy: { live: false, source: 'iam', note: 'Not measured: AccessDenied.' },
  gateway_cedar: { live: false, source: 'gw', note: 'Not measured: AccessDenied.' },
  discovery: { live: false, source: 'reg', note: 'Not measured: AccessDenied.' },
  ava_control_metadata: { live: false, source: 'registry', note: 'Not measured: AccessDenied.' },
} as never;

// ───────────────────────── 1. the degraded 200 ─────────────────────────

describe('a degraded 200 must not reach the confident grid', () => {
  it('reports ZERO measured sections for the real total-degrade envelope', () => {
    // THE PREDICATE THE PANEL'S NEW GUARD USES. Derived from the nine triples, not from
    // `sections_measured` — the envelope's self-report is the backend's summary of its own
    // work, and the triples are the work.
    expect(measuredSections(DEGRADED_200)).toEqual([]);
  });

  it('does NOT fire on a partial degrade, where one real reading exists', () => {
    // THE BOUNDARY. Without this arm, a guard of `measured.length <= 9` would pass the test
    // above and would blank the panel for a response that measured the record perfectly
    // well — trading a surface that over-claims for one that under-claims. A successful
    // record read always makes `identity` live, so 1 is the floor for any non-degraded 200.
    expect(measuredSections(PARTIAL_DEGRADE)).toEqual(['identity']);
    expect(measuredSections(PARTIAL_DEGRADE).length).toBeGreaterThan(0);
  });

  it('takes the amber arm on nothing-measured, not only on error or a null body', () => {
    // Mutation: delete `|| nothingMeasured` from the guard. The degraded 200 then renders
    // nine sections of absence vocabulary as though nine reads had been attempted.
    expect(panel).toContain('const measured = ctx ? measuredSections(ctx) : [];');
    expect(panel).toContain('const nothingMeasured = !!ctx && measured.length === 0;');
    expect(panel).toContain('if (error || !ctx || nothingMeasured) {');
  });

  it('prints the envelope note in BOTH arms, instead of discarding it', () => {
    // The backend writes "this is not a statement about the agent" into `note` on the total
    // degrade and enumerates the dead sections BY NAME on a partial one. The panel rendered
    // neither. Mutation: delete either render — each is asserted separately because the two
    // arms are reached by different responses and one is not cover for the other.
    expect(panel).toContain('{ctx?.note}');
    expect(panel).toContain('{ctx.note}');
    expect(DEGRADED_200).toHaveProperty('note');
  });
});

// ──────────────── 2. no literal liveness flag at any call site ────────────────

describe('liveness comes from the section, never from a literal', () => {
  it('shows what the literal actually claimed — the defect, reproduced', () => {
    // With the section absent entirely, `fieldView(true, undefined, {absence:'not-assessed'})`
    // asserted "declared in the registry schema and never written". Nobody had read the
    // registry. `hasSectionData` turns that into the honest "not measured".
    const absentSection = undefined;
    expect(fieldView(true, undefined, { absence: 'not-assessed' }).state).toBe('not-assessed');
    expect(
      fieldView(hasSectionData(absentSection), undefined, { absence: 'not-assessed' }).state,
    ).toBe('not-measured');
  });

  it('still reports not-assessed for a declared field on a section that DID read', () => {
    // THE POSITIVE CONTROL, and the one that matters: `hasSectionData` must not flatten the
    // genuine "declared and never written" case into "not measured". A section carrying any
    // payload beyond its triple answered, so presence checks apply to every row in it.
    const declared = {
      live: false,
      source: 'registry customMetadata',
      avaKillSwitch: 'verified_available',
      avaLastReconciledAt: '2026-10-28T17:09:34Z',
    } as never;
    expect(hasSectionData(declared)).toBe(true);
    expect(fieldView(hasSectionData(declared), (declared as Record<string, unknown>).avaRestrictRole, {
      absence: 'not-assessed',
    }).state).toBe('not-assessed');
    expect(fieldView(hasSectionData(declared), (declared as Record<string, unknown>).avaKillSwitch, {
      absence: 'not-assessed',
    }).state).toBe('measured');
  });

  it('carries no hard-coded liveness argument anywhere in the panel', () => {
    // Mutation: change any one of the nine rows back to `fieldView(true, ...)`.
    expect(panel).not.toMatch(/fieldView\(\s*true\s*,/);
    expect(panel).not.toMatch(/fieldView\(\s*false\s*,/);
  });

  it('passes hasSectionData at all nine row sites that used to pass true', () => {
    // Counted, not merely present: deleting the literal without replacing the predicate is
    // a compile error, but SWAPPING one row to another section's flag is not, and a bare
    // `toContain` would survive it. Three join rows, six ava_control_metadata rows.
    expect(count(panel, 'fieldView(hasSectionData(join)')).toBe(3);
    expect(count(panel, 'fieldView(hasSectionData(meta)')).toBe(6);
  });
});

// ──────────────── 3. the occupancy clock and its ceiling ────────────────

describe('the blast radius is gated on its own staleness ceiling', () => {
  const NOW = Date.parse('2026-10-29T12:00:00Z');
  const occAt = (iso: string | null) =>
    ({
      live: true,
      source: 'iam',
      role_name: 'AvaAgentRuntime-example',
      agents_on_this_role: 1,
      dedicated: true,
      fleet_agents_read: 31,
      fleet_agents_total: 31,
      ...(iso === null ? {} : { measured_at: iso }),
    }) as never;

  it('confirms the auditor claim: the reassuring sentence survives a 2020 timestamp', () => {
    // INDEPENDENTLY VERIFIED HERE rather than taken on report. `blastRadiusText` takes no
    // clock at all, so it cannot police its own age — which is why the GATE has to be in
    // the renderer and why this test exists beside the source gate below.
    const ancient = occAt('2020-01-01T00:00:00Z');
    expect(blastRadiusText(ancient)).toContain('stops 1 agent');
    expect(occupancyRenderable(ancient, NOW)).toBe(false);
    expect(occupancyAge(ancient, NOW).stale).toBe(true);
  });

  it('withholds on a missing timestamp and publishes on a fresh one', () => {
    // Three independent disqualifiers, and the positive control. Without the last line a
    // gate that always returned false would pass everything above.
    expect(occupancyRenderable(occAt(null), NOW)).toBe(false);
    expect(occupancyRenderable({ live: false, source: 'iam' } as never, NOW)).toBe(false);
    const fresh = occAt(new Date(NOW - 5_000).toISOString());
    expect(occupancyRenderable(fresh, NOW)).toBe(true);
    expect(occupancyAge(fresh, NOW).ageSec).toBe(5);
    expect(blastRadiusText(fresh)).toContain('stops 1 agent');
  });

  it('crosses the ceiling boundary in both directions', () => {
    // A fixture one second either side of the ceiling. A test written at 5s and 3600s could
    // not tell a ceiling of 60 from a ceiling of 600.
    //
    // The ceiling is also asserted ABSOLUTELY, which is the point of the first line. Deriving
    // both fixtures from the constant makes them move with it, so a ceiling silently relaxed
    // to 600s would keep this test green — the self-referential-fixture shape that has
    // produced unfailable gates in this repo before. 60s is the measured contract: 12 agents
    // changed execution role in one day and the occupancy count moved again DURING the probes
    // that measured it.
    expect(ROLE_OCCUPANCY_MAX_AGE_SEC).toBe(60);
    const justInside = occAt(new Date(NOW - 59_000).toISOString());
    const onTheLine = occAt(new Date(NOW - 60_000).toISOString());
    const justOutside = occAt(new Date(NOW - 61_000).toISOString());
    expect(occupancyRenderable(justInside, NOW)).toBe(true);
    expect(occupancyRenderable(onTheLine, NOW)).toBe(true);
    expect(occupancyRenderable(justOutside, NOW)).toBe(false);
    // Clock skew is not staleness: a backend 9s ahead of the browser must not blank the
    // number. `occupancyAge` allows a negative age by design.
    const future = occAt(new Date(NOW + 9_000).toISOString());
    expect(occupancyAge(future, NOW).ageSec).toBe(-9);
    expect(occupancyRenderable(future, NOW)).toBe(true);
  });

  it('calls the staleness check and gates the sentence on it', () => {
    // Mutation: replace `occFresh &&` with nothing in the publishing arm. The 2020 fixture
    // then prints "Denying this role stops 1 agent — this one" over a five-year-old reading.
    expect(panel).toContain('const occFresh = occupancyRenderable(occ, nowMs);');
    expect(panel).toContain('const occAge = occupancyAge(occ, nowMs);');
    expect(panel).toContain('{occFresh && blastRadius && (');
    // The withheld arm is its own assertion: a panel that renders NOTHING when the reading
    // is stale is honest but silent, and silence beside a populated role row reads as "no
    // blast radius" rather than "withheld".
    expect(panel).toContain('{!occFresh && (');
    expect(panel).toContain('{ROLE_OCCUPANCY_MAX_AGE_SEC}s old');
  });

  it('surfaces measured_at and the reading age as their own rows', () => {
    // Mutation: delete the `occ?.measured_at` row. The header's single `read_at` then stands
    // for a reading that can be 45s older than it (service-side cache) or 9s newer.
    expect(panel).toContain('occ?.measured_at');
    expect(panel).toContain('occAge.ageSec');
    expect(panel).toContain('Occupancy measured at');
    // The header must not keep implying one clock covers everything.
    expect(panel).toContain('Envelope read at {ctx.read_at');
  });
});

// ──────────────── 4. no composite template strings ────────────────

describe('a composite display string is always "measured", so composites are banned', () => {
  it('shows what the template actually published — the defect, reproduced', () => {
    // `fieldView` branches on undefined/null/'' and a template literal is none of them.
    const read = undefined as number | undefined;
    const total = undefined as number | undefined;
    const composite = fieldView(true, `${read} / ${total}`);
    expect(composite.state).toBe('measured');
    expect(composite.text).toBe('undefined / undefined');
    // Per value, the same absence is expressible.
    expect(fieldView(true, read).state).toBe('not-reported');
    expect(fieldView(true, total).state).toBe('not-reported');
  });

  it('keeps a measured zero measured after the split — the positive control', () => {
    // The split must not become a truthiness test. `policy_count: 0` on an attached engine
    // is a real finding, and 0 of 31 authorizers is the archetype of this whole surface.
    expect(fieldView(true, 0).state).toBe('measured');
    expect(fieldView(true, 0).text).toBe('0');
  });

  it('interpolates no section field anywhere in the panel', () => {
    // Mutation: restore either composite row. Covers both the occupancy pair and the Cedar
    // pair, and any future one — the eight section aliases plus the envelope are all named.
    expect(panel).not.toMatch(/\$\{\s*(occ|cedar|identity|runtime|network|control|disc|meta|join|ctx)\s*[.?]/);
  });

  it('renders each half of both composites as its own row', () => {
    // The positive control for the negative above: deleting the rows outright would satisfy
    // "no interpolation" while losing the data entirely.
    expect(panel).toContain('fieldView(occ?.live, occ?.fleet_agents_read)');
    expect(panel).toContain('fieldView(occ?.live, occ?.fleet_agents_total)');
    expect(panel).toContain('fieldView(cedar?.live, cedar?.policy_count)');
    expect(panel).toContain('fieldView(cedar?.live, cedar?.enforcing_policy_count)');
  });
});

// ──────────────── the gate's own guards ────────────────

describe('this file cannot pass vacuously', () => {
  it('reads a real, substantial, comment-stripped panel source', () => {
    // Every negative assertion above passes on an empty string. `codeOnly` is shared and
    // regex-based; if it ever starts returning '' the four `not.toMatch` gates all go green
    // on a file that could contain anything. These two lines are the floor.
    expect(panel.length).toBeGreaterThan(4000);
    expect(panel).toContain('export function AgentContextPanel(');
    expect(panel).toContain('<SectionShell id="role_occupancy"');
  });

  it('strips the docblock that deliberately quotes the old broken code', () => {
    // The panel's docblock explains each defect, which means naming it. If `codeOnly` stopped
    // stripping block comments, the literal-liveness and interpolation gates would fail on
    // the explanation — a false failure, which is how a gate ends up deleted.
    const raw = readFileSync(PANEL_PATH, 'utf-8');
    expect(raw).toMatch(/fieldView\(\s*true\s*,/);
    expect(panel).not.toMatch(/fieldView\(\s*true\s*,/);
  });
});

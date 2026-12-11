/**
 * A FIXTURE MUST NEVER REACH THE SCREEN UNDISCLOSED. Reference-implementation rule.
 *
 * This repo seeds demo data deliberately and that is fine — the decision to keep seeded
 * rows but make them visually separable was taken on 2026-10-24. What is not fine is a
 * surface that renders fixture values with no provenance affordance at all, and that is
 * sharper here than in a normal product: AVA is a reference implementation, so a customer
 * who sees eight columns of governance posture with no disclaimer carries that shape
 * forward believing it was measured. They will have copied it from us.
 *
 * TWO REAL GAPS THIS GATE WAS WRITTEN FOR, both found on 2026-11-12 and both now closed:
 *
 *  1. `AgentRegistry.tsx` rendered the entire Tools tab and the PermissionsMatrix tool axis
 *     from `TOOL_REGISTRY` — risk level, authorized-agent count, human-approval flag, data
 *     domains — with NO badge of any kind. The PermissionsMatrix case was the worse of the
 *     two because the sentence directly above it promises the grids "make those
 *     authorization boundaries auditable", which is exactly the claim a seeded tool axis
 *     cannot support.
 *  2. `AgentDrawer.tsx` read `getAgentReliability` / `getAgentDriftEvents` from
 *     `safety/agentSafetyControls.ts` unconditionally and guarded the render on PRESENCE
 *     only, inside a drawer badged `LiveDataBadge source="Bedrock Agents / AgentCore
 *     discovery"`. The only thing keeping a fabricated success rate off a live agent was
 *     that the fixture keys on seeded ids while live rows are `live-<platform>-<id>` —
 *     id-space disjointness, i.e. luck. A protection nobody wrote down is not a protection
 *     a customer can keep.
 *
 * THE POPULATION IS DERIVED FROM THE IMPORT GRAPH, not hand-listed. That is the whole
 * point: a hand-kept list of "surfaces that render fixtures" cannot catch a NEW surface
 * that starts importing one, because nothing would add it to the list. Deriving it from
 * import statements means the gate grows by itself — and it immediately earned that when
 * it surfaced `AttackSurfaceView` and `MultiCloudGovernance` as consumers I had not
 * checked (both already disclose correctly, which is the answer I wanted and not the one
 * I assumed).
 *
 * Import statements specifically, not any mention of the identifier: `GoLiveGuide.tsx` and
 * `UnifiedGuide.tsx` both contain the string "Swap the mock AGENT_REGISTRY / TOOL_REGISTRY
 * …" inside a prose array, and `codeOnly` does not strip string literals, so a
 * mention-based population would enrol two guides that render no fixture data at all and
 * then demand a badge from them.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

const COMPONENTS = join(process.cwd(), 'src/components');

/** Every `.tsx` under src/components, recursively. */
function walkTsx(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walkTsx(p, out);
    else if (entry.endsWith('.tsx')) out.push(p);
  }
  return out;
}

/**
 * Fixture exports whose appearance in an IMPORT means this file renders seeded values.
 *
 * Deliberately a short, explicit list of SOURCES rather than a list of consuming files:
 * the consumers are derived, the fixtures themselves are a decision. Adding a fixture here
 * widens the gate; a new consumer needs no edit at all.
 */
const FIXTURE_IMPORTS = [
  'TOOL_REGISTRY',
  'AGENT_REGISTRY',
  'getAgentReliability',
  'getAgentDriftEvents',
  'agentSafetyControls',
];

/** The import block of a file: everything up to the first non-import top-level statement. */
function importSection(src: string): string {
  const lines = src.split('\n');
  const out: string[] = [];
  let inImport = false;
  for (const line of lines) {
    if (/^\s*import\b/.test(line)) inImport = true;
    if (inImport) out.push(line);
    if (inImport && /from\s+['"][^'"]+['"];?\s*$/.test(line)) inImport = false;
  }
  return out.join('\n');
}

const FILES = walkTsx(COMPONENTS);

/** Files that IMPORT at least one fixture export. */
const consumers = FILES.filter(f => {
  const imports = importSection(readFileSync(f, 'utf8'));
  return FIXTURE_IMPORTS.some(name => new RegExp(`\\b${name}\\b`).test(imports));
}).map(f => f.replace(/\\/g, '/'));

describe('every surface that imports a fixture discloses it', () => {
  it('found a real population to grade', () => {
    // Non-vacuity floor. Without this, a broken walk or a regex typo yields zero
    // consumers and the suite below passes by having nothing to check — the exact shape
    // of the `what=` scan this repo records, which went green because its pattern had
    // stopped matching anything.
    expect(FILES.length).toBeGreaterThan(100);
    expect(consumers.length).toBeGreaterThanOrEqual(4);
  });

  it('names the consumers, so shrinking the population shows up in a diff', () => {
    // A cardinality + membership pin. The population is derived, but if a surface STOPS
    // importing a fixture that is a real change worth seeing, and if a new one starts
    // importing one it must be graded below rather than silently joining a passing set.
    const names = consumers.map(p => p.split('/components/')[1]).sort();
    // Measured 2026-11-12 over 451 `.tsx` files under src/components. Pinned exactly and
    // with NO filtering against `names` — an earlier draft of this assertion wrote
    // `.filter(n => names.includes(n))` on the expected side, which derives the expectation
    // from the actual value and can therefore never fail. That is the self-referential
    // anti-pattern this repo has found 29 times; it is embarrassing to have written it in
    // the gate meant to catch that class, and it is pinned here as the worked example.
    expect(names).toEqual([
      'govern/AgentDrawer.tsx',
      'govern/AgentRegistry.tsx',
      'govern/AttackSurfaceView.tsx',
      'govern/MultiCloudGovernance.tsx',
      'govern/risk/ConcentrationRiskCard.tsx',
      'govern/safety/RuntimeSafetyControls.tsx',
    ]);
    expect(names.length).toBe(new Set(names).size);
  });

  for (const file of consumers) {
    const short = file.split('/components/')[1];
    it(`${short} either badges the fixture or gates it on liveness`, () => {
      const src = readFileSync(file, 'utf8');
      // Either disclosure mechanism is acceptable and they are not equivalent:
      //  - MockDataBadge SAYS the values are seeded (right when seeded rows are shown);
      //  - an isLive/isDemo gate WITHHOLDS them from measured rows (right when the
      //    fixture would otherwise sit under a Live badge, as in AgentDrawer).
      const badges = /MockDataBadge/.test(src);
      const gates = /\b(isLive|isDemo)\b/.test(src);
      expect(
        badges || gates,
        `${short} imports a fixture but neither renders a MockDataBadge nor gates on `
        + `isLive/isDemo. A fixture that reaches the screen with no provenance affordance `
        + `is indistinguishable from a measurement — and in a reference implementation a `
        + `customer will copy it.`,
      ).toBe(true);
    });
  }
});

describe('the two specific regressions that motivated this gate', () => {
  const REGISTRY = readFileSync(join(COMPONENTS, 'govern/AgentRegistry.tsx'), 'utf8');
  const DRAWER = readFileSync(join(COMPONENTS, 'govern/AgentDrawer.tsx'), 'utf8');

  it('the Tools tab and the PermissionsMatrix tool axis each carry a MockDataBadge', () => {
    // COUNT the occurrences. There are two distinct surfaces rendering TOOL_REGISTRY in
    // this file, and a single `toContain` would be satisfied by either one — the repo's
    // documented "when a guard must exist in two places, count the matches" rule.
    const gatewayBadges = REGISTRY.match(/MockDataBadge integration="AgentCore Gateway target listings/g) ?? [];
    expect(gatewayBadges).toHaveLength(2);
  });

  it('AgentDrawer withholds BOTH fixture reads from a live agent', () => {
    // Both, not one: `reliability` and `driftEvents` are separate calls and gating only
    // the first would still publish a fabricated drift timeline under the Live badge.
    expect(DRAWER).toContain('const reliability = agent && !isLive ? getAgentReliability(agent.id) : undefined;');
    expect(DRAWER).toContain('const driftEvents = agent && !isLive ? getAgentDriftEvents(agent.id) : [];');
  });

  it('AgentDrawer states the absence for a live agent rather than rendering nothing', () => {
    // Suppressing the fixture silently is only half a fix: on these four metrics the
    // fabricated value is the flattering one, so an empty section reads as health.
    expect(DRAWER).toContain('Not measured for a discovered agent');
  });
});

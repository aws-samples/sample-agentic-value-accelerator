/**
 * THE MODEL DEPENDENCY GRAPH NOW DRAWS A MEASURED READ, AND FIVE THINGS CAN DESTROY IT
 * SILENTLY. `tsc` sees none of them.
 *
 * `ModelDependencyGraph.tsx` used to draw its whole topology out of `mockData.ts`. It now
 * has a second graph, built from `GET /api/v1/govern/model-dependencies` (probed by hand
 * 2026-11-10, HTTP 200, 136 rows, all nine measured flags true, `window_hours: 720`,
 * `region: us-east-1`). Each rule below is one character or one deletion away from being
 * destroyed, so each gets a VALUE assertion that pins the string the right code produces
 * alongside the one the wrong code would, plus a SOURCE assertion over `codeOnly(...)`
 * that the value actually reaches the screen.
 *
 *   1. DECLARED AND OBSERVED ARE TWO QUESTIONS. `declared_count` is what a configuration
 *      field claims and it survives a quiet period; `observed_count` is what traffic
 *      showed inside a 720h window and it goes stale. Mutation: sum them. The fixture is
 *      built with 11 declared and 8 observed so the sum (19) is a value no honest string
 *      can contain, and the gate asserts that.
 *
 *   2. `agents_ambiguous` IS A DISCLOSURE, NOT A REMAINDER. The live payload's own note
 *      says six agents sit behind a shared execution role, so attribution to an individual
 *      agent is impossible for those. Including them in the certain count fabricates
 *      dependencies; dropping them leaves those models looking safe to retire. Mutation:
 *      delete the ambiguous half. Two rows differing ONLY in `agents_ambiguous` must
 *      produce different text, which a dropped field cannot do.
 *
 *   3. NINE INDEPENDENT READS, NINE INDEPENDENT DEGRADES. Not eight: the brief that
 *      commissioned the file said eight twice and listed nine. The nine names are parsed
 *      back out of `AwsModelDependenciesResponse` in `api/client.ts` AND out of the backend
 *      pydantic model, so the component's table is checked against two independent
 *      populations rather than against itself. Mutation: ignore one flag. Each one is
 *      flipped individually and the layer it blinds must stop claiming a measured zero.
 *
 *   4. THE READ IS 12s WARM AND 213s COLD. Mutation: move it onto a mount path. Every
 *      `useEffect` body in the file is extracted and asserted to be free of the API, and
 *      the single call site is pinned to the `useCallback` that the button's `onClick`
 *      names.
 *
 *   5. A COUNT WITHOUT ITS DENOMINATOR IS NOT A COUNT, and a null is never a zero.
 *      Mutation: strip a denominator, or coerce an unmeasured number with `?? 0`.
 *
 * EVERY FIXTURE CROSSES THE BRANCH IT TESTS. The degraded fixtures flip exactly one flag
 * at a time and leave the counts non-zero, so "blind" and "measured zero" are genuinely
 * distinguishable rather than equal by construction. And every negative assertion is
 * paired with a positive one on the same value, because `not.toBe`, `not.toBeNull` and
 * `not.toEqual` all PASS against `undefined` in vitest 4.1.2.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  AwsDependencyWorkloadRef,
  AwsModelDependenciesResponse,
  AwsModelDependencyEdge,
  AwsModelDependencyRow,
} from '../api/client';
import {
  DEPENDENCY_READ_FLAGS,
  DEPENDENCY_READ_FLAG_KEYS,
  READ_COST_TITLE,
  ambiguityLine,
  bandTruncation,
  blindLayerReads,
  dependencyColumns,
  nodeLayerProvenance,
  observedWindowTitle,
  unreadDependencyLayers,
} from '../components/govern/ModelDependencyGraph';
import { codeOnly } from './sourceText';

const GOVERN = resolve(__dirname, '..', 'components', 'govern');
const RAW = readFileSync(resolve(GOVERN, 'ModelDependencyGraph.tsx'), 'utf8');
const SRC = codeOnly(RAW);
const CLIENT = readFileSync(resolve(__dirname, '..', 'api', 'client.ts'), 'utf8');
const BACKEND_MODEL = readFileSync(
  resolve(
    __dirname,
    '..',
    '..',
    '..',
    'backend',
    'src',
    'models',
    'govern_model_dependencies.py',
  ),
  'utf8',
);

// ---------------------------------------------------------------------------
// Fixtures, from the payload measured 2026-11-10 against us-east-1.
// ---------------------------------------------------------------------------

const DECLARED_METHOD =
  'bedrock-agent:GetAgent agent.foundationModel; a configuration field, not traffic';
const OBSERVED_METHOD =
  'CloudWatch Logs Insights over /aws/bedrock/model-invocations, 720h, grouped by ' +
  'modelId x identity.arn. INFERRED FROM TRAFFIC, not declared';

function declaredEdge(over: Partial<AwsModelDependencyEdge> = {}): AwsModelDependencyEdge {
  return {
    model_id: 'amazon.nova-pro-v1:0',
    provenance: 'declared',
    dependent_kind: 'bedrock_agent',
    dependent_id: 'AGENTID1',
    dependent_name: 'AI-Governance-Platform-Agent',
    method: DECLARED_METHOD,
    attribution: null,
    ambiguous: false,
    candidates: [],
    candidate_count: null,
    invocations: null,
    window_hours: null,
    fleet_session: null,
    workloads: [],
    ...over,
  };
}

function observedEdge(over: Partial<AwsModelDependencyEdge> = {}): AwsModelDependencyEdge {
  return {
    model_id: 'amazon.nova-pro-v1:0',
    provenance: 'observed',
    dependent_kind: 'execution_role',
    dependent_id: 'AmazonBedrockAgentCoreSDKRuntime-us-east-1-abc',
    dependent_name: 'AmazonBedrockAgentCoreSDKRuntime-us-east-1-abc',
    method: OBSERVED_METHOD,
    attribution: 'ambiguous',
    ambiguous: true,
    candidates: ['fleet-agent-a', 'fleet-agent-b', 'fleet-agent-c'],
    candidate_count: 3,
    invocations: 8940,
    window_hours: 720,
    fleet_session: true,
    workloads: [],
    ...over,
  };
}

function workload(over: Partial<AwsDependencyWorkloadRef> = {}): AwsDependencyWorkloadRef {
  return {
    use_case_id: 'uc-d6a7dff028',
    use_case_name: 'GRC: Continuous Compliance Monitoring',
    owner: 'Head of Compliance Assurance',
    resolved: true,
    agents: 5,
    ...over,
  };
}

/** The heaviest live row: 11 declared, 8 observed, 5 certain, 6 unnarrowed, 16,890 calls. */
function novaRow(over: Partial<AwsModelDependencyRow> = {}): AwsModelDependencyRow {
  return {
    model_id: 'amazon.nova-pro-v1:0',
    display_name: 'Nova Pro',
    declared_edges: Array.from({ length: 11 }, (_, i) =>
      declaredEdge({ dependent_id: `DECLARED${i}`, dependent_name: `declared-dependent-${i}` }),
    ),
    observed_edges: Array.from({ length: 8 }, (_, i) =>
      observedEdge({ dependent_id: `ROLE${i}`, dependent_name: `role-${i}` }),
    ),
    declared_count: 11,
    observed_count: 8,
    agents_unique: 5,
    agents_ambiguous: 6,
    observed_invocations: 16890,
    workloads: [workload()],
    retirement_signal: 'has_dependents',
    retirement_reason:
      'Declared by 11 configuration fields and observed in traffic 8 times; every read answered.',
    ...over,
  };
}

/**
 * The model list is 136 long and only 11 rows carry an edge, so `rows.length` is the model
 * list size and NOT the number of rows with dependents. A fixture of one row would make
 * those two numbers equal by construction, which is exactly the shape that lets a
 * denominator mutation pass.
 */
function modelList(): AwsModelDependencyRow[] {
  const quiet = Array.from({ length: 135 }, (_, i) =>
    novaRow({
      model_id: `quiet.model-${i}`,
      display_name: `Quiet model ${i}`,
      declared_edges: [],
      observed_edges: [],
      declared_count: 0,
      observed_count: 0,
      agents_unique: 0,
      agents_ambiguous: 0,
      observed_invocations: 0,
      workloads: [],
      retirement_signal: 'no_dependents_measured',
      retirement_reason: 'Every dependency read answered and named nothing.',
    }),
  );
  return [novaRow(), ...quiet];
}

function response(over: Partial<AwsModelDependenciesResponse> = {}): AwsModelDependenciesResponse {
  return {
    rows: modelList(),
    coverage: {
      models_total: 136,
      models_with_any_edge: 11,
      fleet_agents_total: 38,
      fleet_agents_with_model_edge: 20,
      fleet_agents_attributed_ambiguously: 6,
      invocations_in_window: 20148,
      invocations_with_a_role: 20144,
    },
    absent_declared_classes: [
      {
        provenance: 'absent',
        dependent_kind: 'agentcore_runtime',
        population: 38,
        declared_edges_found: 0,
        probe: 'every GetAgentRuntime response walked recursively for a model-ish string',
        reason: 'AgentCore exposes no model field at all, so a declared edge cannot exist.',
      },
    ],
    fan_out: {
      agents_cap: 400,
      workers: 8,
      deadline_seconds: 60,
      hit_agents_cap: false,
      hit_deadline: false,
      observed_rows_truncated: false,
    },
    classic_agents_measured: true,
    knowledge_bases_measured: true,
    profiles_measured: true,
    observed_measured: true,
    fleet_measured: true,
    fleet_roles_measured: true,
    workloads_measured: true,
    workload_registry_measured: true,
    population_measured: true,
    population_source: 'govern-model-onboarding-spine',
    window_hours: 720,
    region: 'us-east-1',
    live: true,
    source: 'bedrock-agent:GetAgent + bedrock-agent:GetKnowledgeBase + cloudwatch-logs-insights',
    note: '6 agent(s) sit behind an execution role shared by several fleet agents.',
    ...over,
  };
}

/** Every string this file's helpers can put on a screen, for the hygiene sweep. */
function everyRenderedString(): string[] {
  const resp = response();
  const degraded = response({
    knowledge_bases_measured: false,
    observed_measured: false,
    fleet_measured: false,
    fleet_roles_measured: false,
    workloads_measured: false,
    workload_registry_measured: false,
    population_measured: false,
    classic_agents_measured: false,
    profiles_measured: false,
  });
  const row = novaRow();
  const out: string[] = [READ_COST_TITLE, observedWindowTitle(resp), observedWindowTitle(degraded)];
  for (const r of [resp, degraded]) {
    const cols = dependencyColumns(row, r);
    const amb = ambiguityLine(row, r);
    out.push(
      cols.declaredText,
      cols.observedText,
      cols.declaredTitle,
      cols.observedTitle,
      amb.certainText,
      amb.ambiguousText,
      amb.certainTitle,
      amb.ambiguousTitle,
    );
    if (cols.finding) out.push(cols.finding);
  }
  for (const f of DEPENDENCY_READ_FLAGS) out.push(f.label, f.absence);
  out.push(bandTruncation(6, 11) as string);
  // The node layer's measured arm. Its `label` reaches the screen as JSX text and its
  // `detail` is the tooltip `LiveDataBadge` renders, so both are as visible as a `title=`
  // and both belong in this sweep. The seeded arm renders a literal in the JSX and is
  // covered by the source assertion instead.
  const nodeLayer = nodeLayerProvenance(true, resp);
  // Thrown rather than coerced. `String(undefined)` is the 9-character word "undefined",
  // which carries no banned vocabulary and no em dash, so a null arm would sweep two
  // placeholder strings and the cardinality pin below would still read 42.
  if (nodeLayer === null) throw new Error('the measured node-layer arm must exist to be swept');
  out.push(nodeLayer.label, nodeLayer.detail);
  // Both findings, explicitly: neither fires on the fixtures above, so a sweep built only
  // from them would never look at the two strings a reader is most likely to act on.
  out.push(
    dependencyColumns(
      novaRow({ declared_count: 0, declared_edges: [], observed_count: 2 }),
      resp,
    ).finding as string,
    dependencyColumns(
      novaRow({ observed_count: 0, observed_edges: [], observed_invocations: 0 }),
      resp,
    ).finding as string,
  );
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 1. NINE READS. THE POPULATION IS PARSED OUT OF THE CONTRACT, NOT HAND-KEPT.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('the degrade table is the response contract, not a list somebody typed', () => {
  /**
   * A hand-kept list of a response's own fields is the exact shape CLAUDE.md records as
   * "not a gate": deleting an entry deletes its own test. So the population comes from the
   * TypeScript interface the component is typed against, parsed out of `api/client.ts`.
   */
  function flagsInClientType(): string[] {
    const block = CLIENT.match(
      /export interface AwsModelDependenciesResponse \{([\s\S]*?)\n\}/,
    );
    expect(block, 'AwsModelDependenciesResponse must be findable in api/client.ts').toBeTruthy();
    const body = (block as RegExpMatchArray)[1];
    expect(body.length).toBeGreaterThan(400);
    return [...body.matchAll(/^\s{2}(\w+_measured)\s*:/gm)].map(m => m[1]).sort();
  }

  /** A SECOND, fully independent population: the pydantic model the route serialises. */
  function flagsInBackendModel(): string[] {
    const block = BACKEND_MODEL.match(/class ModelDependenciesResponse\b[\s\S]*$/);
    expect(block, 'ModelDependenciesResponse must be findable in the backend model').toBeTruthy();
    const body = (block as RegExpMatchArray)[0];
    return [...new Set([...body.matchAll(/^\s{4}(\w+_measured)\s*:\s*bool/gm)].map(m => m[1]))].sort();
  }

  it('there are NINE measured flags, and the client type says so', () => {
    const fromType = flagsInClientType();
    // Cardinality pinned exactly. A `>= 8` floor is what let the brief's own "eight"
    // survive; a floor with slack in it is not a gate.
    expect(fromType).toHaveLength(9);
    expect(fromType).toEqual([
      'classic_agents_measured',
      'fleet_measured',
      'fleet_roles_measured',
      'knowledge_bases_measured',
      'observed_measured',
      'population_measured',
      'profiles_measured',
      'workload_registry_measured',
      'workloads_measured',
    ]);
  });

  it('the backend pydantic model independently agrees on the same nine', () => {
    expect(flagsInBackendModel()).toEqual(flagsInClientType());
  });

  it('the component enrols every one of the nine, exactly once', () => {
    const keys = [...DEPENDENCY_READ_FLAG_KEYS].sort();
    expect(keys).toEqual(flagsInClientType());
    expect(DEPENDENCY_READ_FLAGS).toHaveLength(9);
    // Nothing listed twice, and every entry carries a layer, a label and an absence
    // sentence. An entry with an empty absence string is an entry that renders nothing.
    expect(new Set(keys).size).toBe(9);
    for (const flag of DEPENDENCY_READ_FLAGS) {
      expect(flag.label.length, String(flag.key)).toBeGreaterThan(8);
      expect(flag.absence.length, String(flag.key)).toBeGreaterThan(60);
      expect(['model-list', 'declared', 'observed', 'use-case']).toContain(flag.layer);
    }
  });

  it('every one of the nine covers a drawn layer, and all four layers are covered', () => {
    const byLayer = new Map<string, number>();
    for (const f of DEPENDENCY_READ_FLAGS) byLayer.set(f.layer, (byLayer.get(f.layer) ?? 0) + 1);
    // An accounting identity: the four layer counts must sum to nine, so a flag cannot be
    // parked on a layer nothing renders.
    expect([...byLayer.entries()].sort()).toEqual([
      ['declared', 3],
      ['model-list', 1],
      ['observed', 3],
      ['use-case', 2],
    ]);
    expect([...byLayer.values()].reduce((a, b) => a + b, 0)).toBe(9);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 2. EACH FLAG IS READ INDEPENDENTLY, AND ITS ABSENCE NEVER READS AS A ZERO.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('one failed read does not get to look like a measured zero', () => {
  it('all nine answering means nothing is reported unread', () => {
    const resp = response();
    expect(unreadDependencyLayers(resp)).toEqual([]);
    // Paired positive: the function really does see the nine, so the empty result above is
    // not an empty result from a broken filter.
    expect(DEPENDENCY_READ_FLAGS.length).toBe(9);
    expect(unreadDependencyLayers(response({ observed_measured: false }))).toHaveLength(1);
  });

  it.each(DEPENDENCY_READ_FLAGS.map(f => [String(f.key), f.layer] as const))(
    'flipping %s alone reports exactly that read, on the %s layer',
    (key, layer) => {
      const resp = response({ [key]: false } as Partial<AwsModelDependenciesResponse>);
      const unread = unreadDependencyLayers(resp);
      expect(unread.map(f => String(f.key))).toEqual([key]);
      // And it lands on the layer whose emptiness it would otherwise explain.
      expect(blindLayerReads(resp, layer).map(f => String(f.key))).toEqual([key]);
      // Every OTHER layer still answers. This is the whole claim: nine independent
      // degrades, not one payload-wide `live` check.
      for (const other of ['model-list', 'declared', 'observed', 'use-case'] as const) {
        if (other === layer) continue;
        expect(blindLayerReads(resp, other), `${key} must not blind ${other}`).toEqual([]);
      }
    },
  );

  it('an absent field is NOT a failed read: the flags are compared === false', () => {
    // A truthiness check (`!resp.observed_measured`) cannot tell these two apart, and the
    // difference matters: a field the backend stopped sending is a contract change, while
    // `false` is a measured outcome.
    const missing = response();
    delete (missing as unknown as Record<string, unknown>).observed_measured;
    expect(unreadDependencyLayers(missing)).toEqual([]);
    expect(unreadDependencyLayers(response({ observed_measured: false }))).toHaveLength(1);
    expect(SRC).toContain('resp[f.key] === false');
  });

  it('the knowledge-base read is the one that must never read as "no KB depends on this"', () => {
    const blind = response({ knowledge_bases_measured: false });
    const cols = dependencyColumns(novaRow(), blind);
    // The declared column is a FLOOR, and it says so on screen rather than only in a tip.
    expect(cols.declaredMeasured).toBe(false);
    expect(cols.declaredText).toBe('11 declared, a floor');
    expect(cols.declaredTitle).toContain('A floor, not a count.');
    expect(cols.declaredTitle).toContain('MISSING rather than absent');
    // And it is NOT allowed to produce a finding, because the read that would contradict
    // the finding is the read that failed.
    expect(cols.finding).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 3. DECLARED AND OBSERVED ARE NEVER SUMMED AND NEVER CONFLATED.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('two questions, two answers, no total', () => {
  it('the two counts render as two strings with two different words', () => {
    const cols = dependencyColumns(novaRow(), response());
    expect(cols.declaredText).toBe('11 declared');
    expect(cols.observedText).toBe('8 observed');
    expect(cols.declaredText).not.toBe(cols.observedText);
    // The fixture is 11 + 8 so the sum is 19: a value no honest string here can contain.
    // This is the assertion that kills `declared_count + observed_count`.
    for (const s of [
      cols.declaredText,
      cols.observedText,
      cols.declaredTitle,
      cols.observedTitle,
    ]) {
      expect(typeof s).toBe('string');
      expect(s, 'a summed total reached a rendered string').not.toContain('19');
    }
  });

  it('the two words carry two different reliabilities, in their own tooltips', () => {
    const cols = dependencyColumns(novaRow(), response());
    expect(cols.declaredTitle).toContain('configuration field');
    expect(cols.declaredTitle).toContain('whether or not the model has run');
    expect(cols.observedTitle).toContain('goes stale');
    expect(cols.observedTitle).toContain('IAM role rather than one agent');
    expect(cols.declaredTitle).not.toBe(cols.observedTitle);
  });

  it('observed with zero declared is a FINDING, and the other direction is a different one', () => {
    const used = dependencyColumns(
      novaRow({ declared_count: 0, declared_edges: [], observed_count: 2 }),
      response(),
    );
    expect(used.finding).toBe(
      'In use and undocumented: traffic names this model and no configuration does',
    );
    const configured = dependencyColumns(
      novaRow({ observed_count: 0, observed_edges: [], observed_invocations: 0 }),
      response(),
    );
    expect(configured.finding).toBe(
      'Configured and unused: configuration names this model and no traffic did',
    );
    // The two findings are distinct strings, so one cannot be rendered for the other.
    expect(used.finding).not.toBe(configured.finding);
    // And a model with both kinds is neither finding.
    expect(dependencyColumns(novaRow(), response()).finding).toBeNull();
  });

  it('an unread traffic join yields "not measured", never "0 observed"', () => {
    const cols = dependencyColumns(
      novaRow({ observed_count: 0, observed_edges: [], observed_invocations: null }),
      response({ observed_measured: false }),
    );
    expect(cols.observedMeasured).toBe(false);
    expect(cols.observedText).toBe('observed not measured');
    expect(cols.observedText).not.toContain('0');
    expect(cols.observedTitle).toContain('FOR WANT OF A READ');
    expect(cols.observedTitle).toContain('unknown, not zero');
    // Still no finding: a blind read is not evidence of anything.
    expect(cols.finding).toBeNull();
  });

  it('the component renders both columns separately and sums nothing', () => {
    expect(SRC).toContain('dependencyColumns(depRow, depData).declaredText');
    expect(SRC).toContain('dependencyColumns(depRow, depData).observedText');
    // Two tiles, two titles. Counted, because one `toContain` is satisfied by either copy.
    expect(SRC.match(/dependencyColumns\(depRow, depData\)\.declaredTitle/g)).toHaveLength(1);
    expect(SRC.match(/dependencyColumns\(depRow, depData\)\.observedTitle/g)).toHaveLength(1);
    // No arithmetic over the pair anywhere in the code.
    expect(SRC).not.toMatch(/declared_count\s*\+\s*/);
    expect(SRC).not.toMatch(/observed_count\s*\+\s*/);
    expect(SRC).not.toMatch(/\+\s*\w*\.?observed_count/);
    // Paired positive, so the three negatives above are not holding this up alone.
    expect(SRC).toContain('depRow.declared_count');
    expect(SRC).toContain('depRow.observed_count');
  });

  it('declared and observed are separate edge types with separate colours', () => {
    // One edge colour for both would make a configuration field and a log join the same
    // line, which is the same collapse in the drawing rather than in the numbers.
    expect(SRC).toContain("type: 'declared'");
    expect(SRC).toContain("type: 'observed'");
    expect(SRC).toContain("declared: '#38bdf8'");
    expect(SRC).toContain("observed: '#e879f9'");
    expect(SRC).toContain("'declared-dependent'");
    expect(SRC).toContain("'observed-dependent'");
    // Two legend rows, each with its own reliability sentence.
    expect(SRC).toContain('declared (dependent → model)');
    expect(SRC).toContain('observed (dependent → model)');
    expect(SRC).toContain('Exact. A configuration field named the model');
    expect(SRC).toContain('Inferential. The invocation log recorded an execution role');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 4. THE AMBIGUOUS COUNT IS PUBLISHED BESIDE THE CERTAIN ONE.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('six agents behind a shared role are disclosed, not resolved and not dropped', () => {
  it('both numbers render, each with the fleet denominator', () => {
    const amb = ambiguityLine(novaRow(), response());
    expect(amb.fleetTotal).toBe(38);
    expect(amb.certainText).toBe('5 of 38 fleet agents named with certainty');
    expect(amb.ambiguousText).toBe('6 of 38 fleet agents cannot be narrowed to one agent');
    expect(amb.ambiguous).toBe(6);
    // Both carry a denominator. This regex is what a stripped denominator fails.
    expect(amb.certainText).toMatch(/^\d+ of \d+ fleet agents /);
    expect(amb.ambiguousText).toMatch(/^\d+ of \d+ fleet agents /);
  });

  it('the ambiguous number is READ from the row, so dropping the field changes the text', () => {
    // Two rows differing ONLY in `agents_ambiguous`. A dropped field, a hardcoded literal
    // or a value borrowed from `agents_unique` all collapse these two into one string.
    const six = ambiguityLine(novaRow({ agents_ambiguous: 6 }), response());
    const zero = ambiguityLine(novaRow({ agents_ambiguous: 0 }), response());
    expect(six.ambiguousText).not.toBe(zero.ambiguousText);
    expect(six.ambiguousText).toContain('6 of 38');
    expect(zero.ambiguousText).toContain('0 of 38');
    expect(six.ambiguous).toBe(6);
    expect(zero.ambiguous).toBe(0);
    // And it is not silently folded into the certain count either direction.
    expect(six.certainText).toBe(zero.certainText);
    expect(six.certainText).toContain('5 of 38');
    expect(six.certainText).not.toContain('11 of 38');
  });

  it('the tooltip says WHY naming one candidate would be wrong twice over', () => {
    const amb = ambiguityLine(novaRow(), response());
    expect(amb.ambiguousTitle).toContain('share an execution role');
    expect(amb.ambiguousTitle).toContain('none is chosen');
    expect(amb.ambiguousTitle).toContain('looking');
    expect(amb.ambiguousTitle).toContain('safe to retire');
    expect(amb.ambiguousTitle).toContain('a disclosure, not a remainder to ignore');
    expect(amb.ambiguousTitle).not.toBe(amb.certainTitle);
  });

  it('with execution roles unresolved, NEITHER number is published as a figure', () => {
    // The dangerous shape is publishing `0 cannot be narrowed` when attribution was never
    // possible: that reads as "all attributions are certain".
    const amb = ambiguityLine(novaRow(), response({ fleet_roles_measured: false }));
    expect(amb.certainText).toBe('agents named not measured');
    expect(amb.ambiguousText).toBe('cannot be narrowed not measured');
    expect(amb.certainText).not.toMatch(/\d/);
    expect(amb.ambiguousText).not.toMatch(/\d/);
    expect(amb.ambiguousTitle).toContain('Execution roles were not resolved');
  });

  it('with the fleet walk unread there is no denominator, and it is not 0', () => {
    const amb = ambiguityLine(novaRow(), response({ fleet_measured: false }));
    expect(amb.fleetTotal).toBeNull();
    expect(amb.certainText).toBe('5 of a fleet total that is not measured named with certainty');
    expect(amb.ambiguousText).toContain('of a fleet total that is not measured');
    expect(amb.certainText).not.toContain('of 0');
    expect(amb.ambiguousText).not.toContain('of 0');
  });

  it('a measured total that is absent also degrades, rather than coercing to 0', () => {
    const amb = ambiguityLine(
      novaRow(),
      response({ coverage: { fleet_agents_total: null, models_total: 136 } }),
    );
    expect(amb.fleetTotal).toBeNull();
    expect(amb.certainText).toContain('a fleet total that is not measured');
  });

  it('both chips reach the screen, and every candidate reaches the node', () => {
    expect(SRC.match(/ambiguityLine\(depRow, depData\)\.ambiguousText/g)).toHaveLength(1);
    expect(SRC.match(/ambiguityLine\(depRow, depData\)\.certainText/g)).toHaveLength(1);
    expect(SRC).toContain('ambiguityLine(depRow, depData).ambiguousTitle');
    // Candidates, all of them, never `candidates[0]`.
    expect(SRC).toContain('candidates: attribution.candidates');
    expect(SRC).toContain('Candidates, none chosen:');
    expect(SRC).toContain('edgeAttribution(edge).candidates.join');
    expect(SRC).not.toContain('candidates[0]');
    // Paired positive on the same construct, so the negative is not alone.
    expect(SRC).toContain('edgeAttribution(edge).ambiguous');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 5. A 12s READ MAY NOT SIT ON A MOUNT PATH.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('the expensive read runs when asked, never on arrival', () => {
  /** Every `useEffect(...)` body in the file, brace-matched. */
  function effectBodies(src: string): string[] {
    const out: string[] = [];
    const re = /useEffect\(\s*\(\)\s*=>\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      let depth = 1;
      let i = m.index + m[0].length;
      const start = i;
      while (i < src.length && depth > 0) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') depth -= 1;
        i += 1;
      }
      out.push(src.slice(start, i - 1));
    }
    return out;
  }

  it('there is exactly one useEffect and it is the Escape key handler', () => {
    const bodies = effectBodies(SRC);
    // Cardinality pinned: a second effect appearing is the thing to notice.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("e.key === 'Escape'");
    expect(bodies[0]).toContain('addEventListener');
  });

  it('no effect fetches the dependency read, and no effect names the reader', () => {
    for (const body of effectBodies(SRC)) {
      expect(body).not.toContain('governModelDependenciesApi');
      expect(body).not.toContain('readDependencies');
      expect(body).not.toContain('setDepData');
    }
    // Paired positives: the API and the reader both exist, so the three negatives above
    // are statements about WHERE they are, not about whether the file has them at all.
    expect(SRC).toContain('governModelDependenciesApi');
    expect(SRC).toContain('const readDependencies = useCallback');
    expect(SRC).toContain('setDepData(resp)');
  });

  it('the API has exactly one call site and it is inside the useCallback the button names', () => {
    expect(SRC.match(/governModelDependenciesApi\s*\n?\s*\.get\(\)/g)).toHaveLength(1);
    const cb = SRC.slice(
      SRC.indexOf('const readDependencies = useCallback'),
      SRC.indexOf('/** Measured mode requires a payload'),
    );
    expect(cb.length).toBeGreaterThan(200);
    expect(cb).toContain('governModelDependenciesApi');
    expect(SRC.match(/onClick=\{readDependencies\}/g)).toHaveLength(1);
  });

  it('the button says it is slow, how slow, and why it is slow', () => {
    // 12s warm and 213s cold are the measured numbers; both reach the reader, and so does
    // the reason (a billed log query), because "slow" without a cause reads as a defect.
    expect(READ_COST_TITLE).toContain('12 seconds');
    expect(READ_COST_TITLE).toContain('213 seconds');
    expect(READ_COST_TITLE).toContain('warm');
    expect(READ_COST_TITLE).toContain('cold');
    expect(READ_COST_TITLE).toContain('bills a log query');
    expect(READ_COST_TITLE).toContain('when you ask for it rather than when this window opens');
    expect(READ_COST_TITLE).toContain('reads only; nothing is written');
    // And it is the BUTTON's tooltip, in both places the cost is claimed. One `toContain`
    // would be satisfied by either copy, so the matches are counted.
    expect(SRC.match(/title=\{READ_COST_TITLE\}/g)).toHaveLength(2);
    expect(SRC).toContain('Read measured dependencies');
  });

  it('switching the view or the model costs no second read', () => {
    // `setGraphView` and `setDepModelId` must not be anywhere near the API: re-reading on
    // a dropdown change would bill a log query per keystroke of a select.
    const viewSwitch = SRC.slice(SRC.indexOf("onClick={() => { setGraphView(v.id)"));
    expect(viewSwitch.length).toBeGreaterThan(50);
    expect(SRC).toContain('setDepModelId(e.target.value || null)');
    expect(SRC).not.toMatch(/setDepModelId\([^)]*\)\s*;\s*readDependencies/);
    expect(SRC).not.toMatch(/setGraphView\([^)]*\)\s*;\s*readDependencies/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 6. NULL IS NEVER ZERO, AND A COUNT ALWAYS CARRIES ITS DENOMINATOR.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('no measured quantity is coerced, and no count stands alone', () => {
  it('the file contains no numeric fallback on a measured quantity', () => {
    expect(SRC).not.toMatch(/\?\?\s*0\b/);
    expect(SRC).not.toMatch(/\|\|\s*0\b/);
    // Paired positive: the nullable fields ARE read, through helpers with no fallback.
    expect(SRC).toContain('observedInvocationsLabel(depRow, depData.window_hours)');
    expect(SRC).toContain('isMeasured(depData.coverage?.fleet_agents_total)');
    expect(SRC).toContain('NOT_MEASURED');
  });

  it('an unmeasured invocation total renders as text, not as a zero', () => {
    const blind = response({ observed_measured: false });
    const row = novaRow({ observed_invocations: null });
    // Routed through the gated derive, but asserted here because THIS surface is the one
    // that would otherwise print "0 observed invocations" under a Live badge.
    const cols = dependencyColumns(row, blind);
    expect(cols.observedText).toContain('not measured');
    expect(cols.observedText).not.toMatch(/\b0\b/);
  });

  it('every count this file produces renders beside a denominator', () => {
    const amb = ambiguityLine(novaRow(), response());
    expect(amb.certainText).toMatch(/of \d+ fleet agents/);
    expect(amb.ambiguousText).toMatch(/of \d+ fleet agents/);
    // And in the markup: the model tile, the reads tile and both edge headings.
    expect(SRC).toContain('of {depData.rows.length} models');
    expect(SRC).toContain('of {DEPENDENCY_READ_FLAGS.length} reads');
    expect(SRC).toContain('{depRow.declared_count} counted');
    expect(SRC).toContain('{depRow.observed_count} counted');
    expect(SRC).toContain('fleet agents');
  });

  it('a capped band says it is capped, and an uncapped one says nothing', () => {
    expect(bandTruncation(6, 11)).toBe('6 of 11 drawn');
    expect(bandTruncation(6, 6)).toBeNull();
    // A drawn count above the total is a bug, not a truncation; it must not claim one.
    expect(bandTruncation(7, 6)).toBeNull();
    expect(bandTruncation(0, 3)).toBe('0 of 3 drawn');
    // Three bands, three caps, three disclosures.
    expect(SRC).toContain('bandTruncation(declaredDrawn.length, declaredAll.length)');
    expect(SRC).toContain('bandTruncation(observedDrawn.length, observedAll.length)');
    expect(SRC).toContain('bandTruncation(workloadsDrawn.length, depRow.workloads.length)');
  });

  it('the method statements are tooltips, with the window and the region in them', () => {
    const t = observedWindowTitle(response());
    expect(t).toContain('the last 720 hours (30 days)');
    expect(t).toContain('us-east-1');
    expect(t).toContain('single region on purpose');
    expect(t).toContain('136 models were read');
    // Unpublished window and region degrade rather than inventing a default.
    const bare = observedWindowTitle(response({ window_hours: null, region: null }));
    expect(bare).toContain('a window that was not published');
    expect(bare).toContain('a region that was not published');
    expect(bare).not.toContain('720');
    // And an unread model list says the rows are not the whole list.
    const partial = observedWindowTitle(response({ population_measured: false }));
    expect(partial).toContain('covering only models that an edge named');
    expect(partial).not.toContain('were read from the model onboarding record');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 7. THE BADGES CARRY THE PAYLOAD'S OWN VERDICT, AND THE SEEDED ONE STAYS.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('liveness is read from the response, never asserted', () => {
  it('no badge in this file hardcodes its own verdict', () => {
    expect(SRC).not.toContain('live={true}');
    expect(SRC).not.toContain('live={false}');
    // Paired positives on the same prop: every live badge reads a payload field, and the
    // count is pinned so a fourth hardcoded one cannot hide beside them.
    //
    // RAISED 2 -> 3 on 2026-11-12, and the argument the house rule asks for: the node layer
    // gained a measured arm, so there is a third badge and it is the dependency payload's own
    // flag routed through `nodeLayerProvenance`. Each expression is pinned BY COUNT as well
    // as by presence, because one `toContain` is satisfied by either of two identical copies
    // and `live={depData.live}` already appears once.
    expect(SRC).toContain('live={depData?.live === true}');
    expect(SRC).toContain('live={depData.live}');
    expect(SRC).toContain('live={nodeLayer.live}');
    expect(SRC.match(/live=\{depData\?\.live === true\}/g)).toHaveLength(1);
    expect(SRC.match(/live=\{depData\.live\}/g)).toHaveLength(1);
    expect(SRC.match(/live=\{nodeLayer\.live\}/g)).toHaveLength(1);
    expect(SRC.match(/live=\{/g)).toHaveLength(3);
    // Source and detail are the response's own, not a sentence this file wrote.
    expect(SRC).toContain('source={depData.source}');
    expect(SRC).toContain('detail={depData.note ?? depData.source}');
  });

  it('in flight is a third state, and not-yet-asked is a fourth', () => {
    // `ProvenanceBadge` covers pending / live / not-live, but it renders a Demo pill when
    // `live` is false - and a read nobody has requested is not seeded data. So the badge
    // only appears once the read has been asked for.
    expect(SRC).toContain('<ProvenanceBadge');
    expect(SRC).toContain('loading={depLoading && !depData}');
    expect(SRC).toContain('{depLoading || depData ? (');
    expect(SRC).toContain('has not been read. Not yet asked for is not zero');
    expect(SRC).toContain('<PendingDataBadge api={DEP_ENDPOINT} />');
  });

  it('an error leaves the seeded graph badged, and never flips to the measured view', () => {
    // The WHOLE construct, not a prefix: `&& depRow !== null` is the half that stops the
    // seeded catalog graph rendering underneath a header saying a read answered.
    expect(SRC).toContain(
      "const measuredView = graphView === 'measured' && depData !== null && depRow !== null;",
    );
    expect(SRC).toContain('The dependency read did not answer.');
    expect(SRC).toContain('A failed read is');
    expect(SRC).toContain('not an empty dependency list.');
    // The verbatim error reaches the reader rather than a house sentence about it.
    expect(SRC).toContain('{depError}');
  });

  it('a payload that names no model gets its own arm, and still reports its unread reads', () => {
    // An empty model list is most likely an unread model list, so the nine-read notice has
    // to survive into this arm. Gating it on `measuredView` alone would silence the one
    // sentence that explains the emptiness.
    expect(SRC).toContain(
      "const measuredButEmpty = graphView === 'measured' && depData !== null && depRow === null;",
    );
    expect(SRC).toContain(
      '{(measuredView || measuredButEmpty) && depData && unreadDependencyLayers(depData).length > 0 && (',
    );
    expect(SRC).toContain('The read answered and named no model this view can open.');
    expect(SRC).toContain('returned {depData.rows.length} model(s)');
    // And the model select can never render blank while the document beside it names a row.
    expect(SRC).toContain('!depRowsRanked.some(r => r.model_id === depRow.model_id)');
  });

  it('the seeded badges that have no live counterpart are still there', () => {
    // The data-input lineage and the guardrail protects layer are NOT in this read. Their
    // badges stay rather than being cleared by substituting a different layer under them.
    expect(SRC).toContain(
      '<MockDataBadge integration="Model catalog, use-case list and data lineage (mockData.ts MODELS + MODEL_DETAILS)" />',
    );
    expect(SRC).toContain('Not in this read:');
    expect(SRC).toContain('the data-input lineage and the');
    expect(SRC).toContain('guardrail protects layer');
    expect(SRC).toContain('No API returns which data feeds a model');
    expect(SRC).toContain('holds no guardrail-to-model attachment table');
    // And the reason a join would be dishonest: the two views do not share model ids.
    expect(SRC).toContain('Model identifiers also differ between');
  });

  it('the "edges are illustrative" claim cannot render over measured edges', () => {
    // That sentence is TRUE of the catalog graph and FALSE of the measured one. A rendered
    // string that goes false when a mode changes is the defect this file's header records.
    const guard = SRC.indexOf('{!measuredView ? (');
    const claim = SRC.indexOf('Edges are illustrative, not an attachment record');
    expect(guard).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(guard);
    expect(SRC).toContain('Every edge here was read or joined, none is illustrative');
    // The guardrail notices are catalog-only for the same reason.
    expect(SRC.match(/\{!measuredView && guardrailState/g)).toHaveLength(3);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 7b. THE NODE LAYER IS BADGED PER VIEW. ITS BADGE USED TO BE UNGATED.
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * THE DEFECT, measured by reading the component on 2026-11-12.
 *
 * The badge row rendered `<MockDataBadge integration="Model catalog, use-case list and data
 * lineage (mockData.ts MODELS + MODEL_DETAILS)" />` with nothing gating it. That row is in the
 * HEADER, outside every `measuredView` conditional in the file, so in the measured view it
 * told a reader that the nodes in front of them were seeded. All three limbs are false there:
 * the model node is `depRow`, the use case nodes are `depRow.workloads`, and the data lineage
 * is not drawn at all because the measured arm of the graph builder returns before the seeded
 * layers are reached.
 *
 * It is the mirror of the defect section 7 already defends: that one catches a claim that goes
 * false over MEASURED edges, this one catches a seeded claim over MEASURED nodes. The row's
 * other two badges were already per-view or per-source; this was the one with no arm.
 *
 * WHY THE CATALOG VIEW'S MODEL BAND IS STILL SEEDED, and it is a measurement rather than an
 * omission. Probed against `GET /api/v1/govern/models/catalog` on 2026-11-12 (HTTP 200,
 * 0.05s warm, 126 models, 118 ACTIVE, 8 LEGACY, `live: true`): the intersection of the five
 * seeded `MODELS` ids and the 126 live `model_id`s is EMPTY, and every edge in the catalog
 * graph terminates on a seeded model node (`feeds` and `uses` are keyed on
 * `MODEL_DETAILS[model.id]`, the illustrative `protects` edges on `modelsToShow.slice(0, 3)`).
 * So a live band detaches every edge, and the display-name join that would reattach them is
 * one-to-many: `Nova Pro` and `Nova Lite` each resolve to 3 model ids, and 9 of 114 distinct
 * catalog names map to more than one id.
 */
describe('the node layer is badged per view, not seeded unconditionally', () => {
  it('the catalog view gets no measured badge, and the measured view gets a value', () => {
    // `null` is the seeded arm. Asserted with `toBeNull`, which FAILS on `undefined` - unlike
    // `not.toBeNull`, which passes on it and is the matcher CLAUDE.md records as the worst.
    expect(nodeLayerProvenance(false, response())).toBeNull();
    expect(nodeLayerProvenance(false, null)).toBeNull();
    expect(nodeLayerProvenance(true, null)).toBeNull();
    // The paired positive, as a value rather than as `not.toBeNull()`: the derive really does
    // produce a measured arm, so the three nulls above are a decision and not a dead function.
    expect(nodeLayerProvenance(true, response())?.label).toBe('Model / use-case layer');
  });

  it('the measured arm badges the two layers it draws and names the third as not drawn', () => {
    const n = nodeLayerProvenance(true, response());
    // The WHOLE object, so a deleted field fails rather than reading as `undefined` under a
    // negative matcher. `layers` is pinned in order because `blind` is derived from it.
    expect(n).toEqual({
      live: true,
      label: 'Model / use-case layer',
      source: response().source,
      detail: expect.stringContaining('came from the dependency read'),
      layers: ['model-list', 'use-case'],
      blind: [],
    });
    // The label must not claim the layer that is not drawn. The seeded arm's label does.
    expect(n?.label).not.toContain('data');
    expect(n?.label).toContain('use-case');
    // And the tooltip says which layer is missing and why the badge is narrower than the
    // seeded one it replaces, because a live node layer must not imply a measured graph.
    expect(n?.detail).toContain('The data input lineage is not in this read');
    expect(n?.detail).toContain('no data source node is drawn in this view');
    expect(n?.detail).toContain('two of the three layers');
    expect(n?.detail).toContain('not from the seeded catalog');
  });

  it('the GUARDRAIL badge is gated on the view too, because that layer is not drawn when measured', () => {
    // ── A DEFECT NO GATE IN THIS FILE CAUGHT, found and fixed 2026-11-12 ───────────────
    //
    // All four guardrail badge arms rendered in BOTH views, so the measured view showed
    // "Guardrail layer · Live" while the graph in front of the reader contained ZERO
    // guardrail nodes. Verified in the component: the measured branch of the graph
    // `useMemo` returns at its `bands:` object BEFORE the `guardrailsToShow` block, so
    // guardrail nodes are only ever placed on the catalog path.
    //
    // WHY IT SURVIVED, and why the fix is a gate on the VIEW rather than on the badge:
    // the badge was not lying about the DATA. The guardrail read is genuinely live and the
    // count in its tooltip is real, so every assertion anyone would think to write about
    // the badge's own correctness passed. What was false was the IMPLICATION that the
    // layer is present in the graph being displayed — a provenance badge inherits the
    // reader's assumption that it describes what is on screen, so a TRUE statement about
    // an off-screen layer still misinforms. This file's sibling test two above
    // ("...names the third as not drawn") makes exactly that distinction for the data
    // layer; nobody had made it for the guardrail layer.
    //
    // Asserted on ORDER, not on a substring: the view gate must come BEFORE the live
    // badge in the guardrail block. A bare `toContain('measuredView')` would be satisfied
    // by any of the ~20 other uses in this component, and a bare
    // `not.toContain('LiveDataBadge')` would fail for the legitimate catalog-view arm.
    const guardrailHeading = SRC.indexOf('>Guardrail layer<');
    expect(guardrailHeading, 'the guardrail heading moved; re-anchor this test').toBeGreaterThan(0);
    const block = SRC.slice(guardrailHeading, guardrailHeading + 2600);

    const viewGate = block.indexOf('measuredView ?');
    const liveBadge = block.indexOf('source="Bedrock guardrails"');
    expect(viewGate, 'the guardrail badges are no longer gated on the view').toBeGreaterThan(-1);
    expect(liveBadge, 'the guardrail live badge moved; re-anchor this test').toBeGreaterThan(-1);
    expect(
      viewGate,
      'the guardrail Live badge must sit INSIDE the view gate, not before it — otherwise '
      + 'the measured view badges a layer it does not draw',
    ).toBeLessThan(liveBadge);

    // And the measured arm must say the layer is absent HERE rather than silently omitting
    // it: an absent badge is indistinguishable from an unread one.
    expect(block).toContain('Not drawn in this view');
    expect(block).toContain('switch to the catalog view');
  });

  it('a payload that denies liveness degrades the badge rather than greening it', () => {
    // `LiveDataBadge live={false}` renders the Demo badge, so this field IS the degrade.
    expect(nodeLayerProvenance(true, response({ live: false }))?.live).toBe(false);
    expect(nodeLayerProvenance(true, response())?.live).toBe(true);
    // An ABSENT flag is not a true one. `=== true` is what makes that hold; a truthiness
    // check would read a dropped field as not-live too, but `resp.live` typed as boolean
    // means only an explicit comparison survives the field going missing on the wire.
    const missing = response();
    delete (missing as unknown as Record<string, unknown>).live;
    expect(nodeLayerProvenance(true, missing)?.live).toBe(false);
  });

  it('an unread model-list or use-case read is named BESIDE the live badge', () => {
    // Three reads bear on the two layers this badge speaks for. Each is flipped alone, with
    // the counts left non-zero, so "blind" and "measured zero" cross a real branch.
    for (const key of [
      'population_measured',
      'workloads_measured',
      'workload_registry_measured',
    ] as const) {
      const n = nodeLayerProvenance(true, response({ [key]: false }));
      expect(n?.blind.map(f => String(f.key)), key).toEqual([key]);
      // ...and a blind use case read does NOT un-measure the model node. One badge per layer
      // is the whole point; collapsing them would be the single `live` check the nine-read
      // table exists to refuse.
      expect(n?.live, key).toBe(true);
      // The chip the component renders is this label and this sentence, so an entry with an
      // empty absence string would render an empty tooltip.
      expect(n?.blind[0].absence.length, key).toBeGreaterThan(60);
      expect(n?.blind[0].label.length, key).toBeGreaterThan(8);
    }
    // Two at once produce two chips, in layer order, so the chips are not a single flag.
    const both = nodeLayerProvenance(
      true,
      response({ population_measured: false, workloads_measured: false }),
    );
    expect(both?.blind.map(f => String(f.key))).toEqual([
      'population_measured',
      'workloads_measured',
    ]);
  });

  it('a read on a layer this badge does NOT speak for adds no chip', () => {
    // THE BOUNDARY. `declared` and `observed` are the EDGE layer's reads and the edge layer
    // has its own badge in the same row. Folding them in here would make one badge speak for
    // four layers; leaving them out is why `layers` is a field rather than a hardcoded filter.
    for (const key of [
      'classic_agents_measured',
      'knowledge_bases_measured',
      'profiles_measured',
      'observed_measured',
      'fleet_measured',
      'fleet_roles_measured',
    ] as const) {
      expect(nodeLayerProvenance(true, response({ [key]: false }))?.blind, key).toEqual([]);
    }
    // Paired positive of the identical shape, so the six empties above are not an empty
    // derive: the same call with a use-case read flipped produces exactly one chip.
    expect(
      nodeLayerProvenance(true, response({ workloads_measured: false }))?.blind,
    ).toHaveLength(1);
    // And the two populations are disjoint by construction: every flag is on exactly one
    // layer, and the badge's layers are two of the four.
    const covered = DEPENDENCY_READ_FLAGS.filter(f =>
      (nodeLayerProvenance(true, response()) as { layers: string[] }).layers.includes(f.layer),
    );
    expect(covered).toHaveLength(3);
    expect(DEPENDENCY_READ_FLAGS).toHaveLength(9);
  });

  it('the seeded arm still renders the old disclosure, word for word', () => {
    // Rule: a disclosure that is still TRUE is not cleared by wiring a different view. The
    // catalog view's nodes really are MODELS + MODEL_DETAILS, so its badge is untouched.
    expect(SRC).toContain(
      '<MockDataBadge integration="Model catalog, use-case list and data lineage (mockData.ts MODELS + MODEL_DETAILS)" />',
    );
    expect(SRC).toContain('Model / use-case / data layer');
    // Counted: exactly one copy of each, so the seeded badge cannot also be rendering on the
    // measured arm, which is the defect this whole section is about.
    expect(SRC.match(/<MockDataBadge integration="Model catalog, use-case list/g)).toHaveLength(1);
    expect(SRC.match(/Model \/ use-case \/ data layer/g)).toHaveLength(1);
  });

  it('both arms reach the screen, and the measured one is gated on the VIEW', () => {
    // Gated on `measuredView`, not on `depData`: a payload that landed while the reader is on
    // the seeded catalog view does not make the seeded nodes measured.
    expect(SRC).toContain('const nodeLayer = nodeLayerProvenance(measuredView, depData);');
    expect(SRC).not.toContain('nodeLayerProvenance(depData !== null');
    expect(SRC).toContain('{nodeLayer === null ? (');
    expect(SRC).toContain('{nodeLayer.label}');
    expect(SRC).toContain('source={nodeLayer.source}');
    expect(SRC).toContain('detail={nodeLayer.detail}');
    // Every chip the derive returns is rendered, not just the first.
    expect(SRC).toContain('{nodeLayer.blind.map(flag => (');
    expect(SRC).toContain('title={`${flag.label}: ${flag.absence}`}');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════════
// 8. HOUSE RULES ON THE STRINGS THIS FILE PUTS ON A SCREEN.
// ═══════════════════════════════════════════════════════════════════════════════════════

describe('the rendered strings obey the house rules', () => {
  it('no banned vocabulary in anything this file can render', () => {
    const banned = [
      'population',
      'spine',
      'cadence',
      'rung',
      'rungs',
      'inversion',
      'inversions',
      'ladder',
      'tombstone',
      'tombstones',
    ];
    const strings = everyRenderedString();
    // Cardinality pinned so the sweep cannot shrink to nothing and still pass.
    // 40 -> 42 on 2026-11-12 with the node layer's measured label and its badge tooltip.
    expect(strings).toHaveLength(42);
    for (const s of strings) {
      expect(typeof s).toBe('string');
      expect(s.length).toBeGreaterThan(3);
      for (const word of banned) {
        const hits = s.match(new RegExp(`(?<![A-Za-z])${word}(?![A-Za-z])`, 'gi')) ?? [];
        expect(hits, `"${word}" reaches the screen in: ${s.slice(0, 70)}`).toHaveLength(0);
      }
    }
  });

  it('the model list identifier is never rendered verbatim, because it carries a banned word', () => {
    // `population_source` is literally "govern-model-onboarding-spine" on this account.
    // Rendering it would put a banned word on screen, so the method is stated in words.
    expect(response().population_source).toContain('spine');
    expect(observedWindowTitle(response())).not.toContain('govern-model-onboarding');
    expect(observedWindowTitle(response())).toContain('the model onboarding record');
    expect(SRC).not.toContain('{depData.population_source}');
    // Paired positive: the FLAG is read even though the identifier is not rendered.
    expect(SRC).toContain('population_measured');
  });

  it('no em dash in any string this change introduces', () => {
    for (const s of everyRenderedString()) expect(s).not.toContain('—');
  });

  it('this surface still renders zero paragraph tags', () => {
    // Ceiling is 0 in test_model_prose_density's CEILINGS list. Captions are div/span in
    // this module's house style, and this gate is here so a future edit trips locally.
    expect(RAW.replace(/\/\*[\s\S]*?\*\//g, '').match(/<p[\s>]/g)).toBeNull();
  });
});

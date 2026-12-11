/**
 * THE MODEL DEPENDENCY SURFACE MUST NOT COLLAPSE ITS THREE DISTINCTIONS.
 *
 * Each of the three is one character away from being destroyed, and `tsc` is blind to all
 * three. So each gets a VALUE assertion that pins the string the right code produces
 * ALONGSIDE the one the wrong code would:
 *
 *   1. PROVENANCE. `declared` is a config read; `observed` is a traffic inference; `absent`
 *      means there is no field to read. Collapsing any two into one word makes a config
 *      fact and a stale log join indistinguishable, which is the first thing an auditor
 *      asks about. Mutation: give two words the same label / the same reliability note.
 *
 *   2. AMBIGUITY. An observed edge names the execution ROLE. Two roles on this account hold
 *      three fleet agents each, so 6 attributions are genuinely uncertain. Mutation:
 *      `resolvedAgent: candidates[0]`. That one index fabricates a dependency AND leaves
 *      its two co-occupants looking retirement-safe, so it is wrong twice.
 *
 *   3. A FAILED READ IS NOT "NO DEPENDENCIES". `no_dependents_measured` is a retire signal;
 *      `unknown` means a read did not answer. Mutation: `safeToRetire: true` for unknown,
 *      or filter the shortlist on `edges.length === 0`. Note the DIRECTION that matters —
 *      the dangerous mutation makes the shortlist GROW as visibility drops, so a blind
 *      system recommends retiring the whole estate.
 *
 * Fixtures are the live shape measured 2026-11-02 against us-east-1 via
 * `GET /api/v1/govern/model-dependencies` (HTTP 200, 90,817 bytes): 134 models, 11 with an
 * edge, 123 `no_dependents_measured`, 0 unknown; 29 declared edges (7 bedrock_agent, 6
 * knowledge_base, 16 inference_profile) and 25 observed (9 unique, 2 ambiguous with 3
 * candidates each, 14 no_fleet_occupant); 38 fleet agents, 22 with a model edge; 20,282
 * invocations in a 720h window, 49 with no parseable role; 38 AgentCore runtimes in
 * `absent_declared_classes`.
 *
 * Every fixture below CROSSES the branch the code tests. The `unknown` row is built with a
 * false `observed_measured`, not with an empty edge list under all-true flags, because the
 * latter would be `no_dependents_measured` by construction and the gate would pass under
 * the mutation.
 */

import { describe, expect, it } from 'vitest';

import type {
  AwsDependencyWorkloadRef,
  AwsModelDependenciesResponse,
  AwsModelDependencyEdge,
  AwsModelDependencyRow,
} from '../api/client';
import {
  NOT_MEASURED,
  NOT_NARROWED,
  PROVENANCE_LABEL,
  PROVENANCE_MEANING,
  PROVENANCE_RELIABILITY,
  PROVENANCE_VALUES,
  absentDisclosures,
  ambiguousEdges,
  coverageLines,
  defaultSelectedModelId,
  degradedReads,
  dependentKindLabel,
  edgeAttribution,
  edgeMix,
  fanOutWarnings,
  formatCount,
  impactSummary,
  observedInvocationsLabel,
  provenanceLabel,
  retirementBuckets,
  retirementShortlist,
  retirementVerdict,
  roleWalkFloor,
  rowsWithEdges,
  shortlistComputable,
  unknownRetirementRows,
  workloadLabel,
} from '../components/govern/dependencies/modelDependencyDerive';

// ---------------------------------------------------------------------------
// Fixtures, from the live payload.
// ---------------------------------------------------------------------------

const DECLARED_METHOD =
  'bedrock-agent:GetAgent.agent.foundationModel — a config field, so this edge holds whether or not the agent has run';
const OBSERVED_METHOD =
  'CloudWatch Logs Insights over /aws/bedrock/model-invocations, 720h, grouped by modelId x identity.arn; the role is parsed from assumed-role/<role>/<session> and joined to GetAgentRuntime.roleArn / GetAgent.agentResourceRoleArn. INFERRED FROM TRAFFIC, not declared';

/** The 3 occupants of one shared AgentCore SDK role, measured. */
const SHARED_ROLE_OCCUPANTS = [
  'agentcore-customer_care_teammate-SNcDQsFq43',
  'agentcore-customer_simulator-XDbY6U6waV',
  'agentcore-trust_stack_assessment-ztiVHX5wq3',
];

function declaredEdge(over: Partial<AwsModelDependencyEdge> = {}): AwsModelDependencyEdge {
  return {
    model_id: 'amazon.nova-pro-v1:0',
    provenance: 'declared',
    dependent_kind: 'bedrock_agent',
    dependent_id: 'bedrock-I80VGPSASJ',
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
    dependent_id: 'AmazonBedrockAgentCoreSDKRuntime-us-east-1-48612cf6fd',
    dependent_name: 'AmazonBedrockAgentCoreSDKRuntime-us-east-1-48612cf6fd',
    method: OBSERVED_METHOD,
    attribution: 'unique',
    ambiguous: false,
    candidates: ['agentcore-regulatory_qa-sJki5c7F4j'],
    candidate_count: 1,
    invocations: 4,
    window_hours: 720,
    fleet_session: false,
    workloads: [],
    ...over,
  };
}

/** The measured ambiguous edge: a role holding three fleet agents. */
function ambiguousEdgeFixture(): AwsModelDependencyEdge {
  return observedEdge({
    dependent_id: 'AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c',
    dependent_name: 'AmazonBedrockAgentCoreSDKRuntime-us-east-1-eddbd7097c',
    attribution: 'ambiguous',
    ambiguous: true,
    candidates: [...SHARED_ROLE_OCCUPANTS],
    candidate_count: 3,
    invocations: 9,
  });
}

/**
 * A row. `declared_count` / `observed_count` default to the edge-array lengths but can be
 * overridden INDEPENDENTLY, because the live payload does exactly that: the Nova Pro row
 * carries 11 declared and 8 observed counts while this fixture lists a representative
 * subset of the edges themselves.
 */
function row(over: Partial<AwsModelDependencyRow> = {}): AwsModelDependencyRow {
  const declaredEdges = over.declared_edges ?? [];
  const observedEdges = over.observed_edges ?? [];
  return {
    model_id: 'amazon.nova-pro-v1:0',
    display_name: 'Nova Pro',
    agents_unique: 0,
    agents_ambiguous: 0,
    observed_invocations: 0,
    workloads: [],
    retirement_signal: 'no_dependents_measured',
    retirement_reason:
      'every dependency read answered and named nothing, so zero dependents is a MEASURED finding',
    ...over,
    declared_edges: declaredEdges,
    observed_edges: observedEdges,
    declared_count: over.declared_count ?? declaredEdges.length,
    observed_count: over.observed_count ?? observedEdges.length,
  };
}

/** The live row: 11 declared, 8 observed, 5 certain agents, 6 possible, 16,906 invocations. */
function novaProRow(): AwsModelDependencyRow {
  return row({
    model_id: 'amazon.nova-pro-v1:0',
    display_name: 'Nova Pro',
    declared_edges: [declaredEdge()],
    observed_edges: [observedEdge(), ambiguousEdgeFixture()],
    declared_count: 11,
    observed_count: 8,
    agents_unique: 5,
    agents_ambiguous: 6,
    observed_invocations: 16906,
    retirement_signal: 'has_dependents',
    retirement_reason:
      '11 declared and 8 observed edge(s) found; a found edge stands whether or not the other reads answered',
    workloads: [
      {
        use_case_id: 'uc-d6a7dff028',
        use_case_name: 'GRC: Continuous Compliance Monitoring',
        owner: 'Head of Compliance Assurance',
        resolved: true,
        agents: 5,
      },
    ],
  });
}

/** Edge-free, every read answered: the only legitimate retire signal. */
function measuredNoneRow(modelId = 'ai21.jamba-1-5-large-v1:0'): AwsModelDependencyRow {
  return row({
    model_id: modelId,
    display_name: 'Jamba 1.5 Large',
    retirement_signal: 'no_dependents_measured',
    observed_invocations: 0,
  });
}

/**
 * Edge-free because a read FAILED. Note `observed_invocations: null`, which is what the
 * backend publishes when `observed_measured` is false, and which a `?? 0` would erase.
 */
function unknownRow(modelId = 'cohere.command-r-v1:0'): AwsModelDependencyRow {
  return row({
    model_id: modelId,
    display_name: 'Command R',
    retirement_signal: 'unknown',
    observed_invocations: null,
    retirement_reason:
      "no edges found, but the observed read did not answer, so this is 'we could not look', NOT 'no dependents'",
  });
}

function response(over: Partial<AwsModelDependenciesResponse> = {}): AwsModelDependenciesResponse {
  return {
    rows: [novaProRow(), measuredNoneRow(), measuredNoneRow('meta.llama3-70b-instruct-v1:0')],
    coverage: {
      models_total: 134,
      models_with_any_edge: 11,
      models_without_any_edge: 123,
      fleet_agents_total: 38,
      fleet_agents_with_model_edge: 22,
      fleet_agents_without_model_edge: 16,
      fleet_agents_attributed_uniquely: 16,
      fleet_agents_attributed_ambiguously: 6,
      fleet_agents_role_unresolved: 0,
      role_walk_agents_discovered: 38,
      classic_agents_total: 7,
      classic_agents_with_declared_model: 7,
      knowledge_bases_total: 6,
      knowledge_bases_with_declared_model: 6,
      application_profiles_total: 16,
      observed_role_groups_total: 25,
      observed_role_groups_matched_to_fleet: 11,
      observed_role_groups_unmatched: 14,
      invocations_in_window: 20282,
      invocations_with_a_role: 20233,
      invocations_without_a_role: 49,
      workload_tagged_agents: 30,
      workload_resolved_agents: 30,
      workload_dangling_agents: 0,
    },
    absent_declared_classes: [
      {
        provenance: 'absent',
        dependent_kind: 'agentcore_runtime',
        population: 38,
        declared_edges_found: 0,
        probe:
          "every GetAgentRuntime response walked recursively for a vendor-prefix / foundation-model / inference-profile pattern over every string at every depth, and for any key containing 'model'",
        reason:
          'AgentCore exposes no model field at all - the model choice lives inside the runtime S3 code artifact, which no control-plane API returns.',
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
    source: 'bedrock-agent:GetAgent + cloudwatch-logs-insights',
    note: null,
    ...over,
  };
}

// ===========================================================================
// 1. THE THREE WORDS MUST NOT CONVERGE
// ===========================================================================

describe('provenance vocabulary', () => {
  it('publishes exactly three words and they are pairwise distinct', () => {
    expect(PROVENANCE_VALUES).toEqual(['declared', 'observed', 'absent']);

    const labels = PROVENANCE_VALUES.map((p) => PROVENANCE_LABEL[p]);
    expect(new Set(labels).size).toBe(3);
    expect(labels).toEqual(['Declared', 'Observed', 'Absent']);

    // The collapse mutation: declared and observed rendered with one word.
    expect(PROVENANCE_LABEL.declared).not.toBe(PROVENANCE_LABEL.observed);
    expect(PROVENANCE_LABEL.absent).not.toBe(PROVENANCE_LABEL.declared);
    expect(PROVENANCE_LABEL.absent).not.toBe(PROVENANCE_LABEL.observed);
  });

  it('gives each word its own MEANING and its own RELIABILITY, which are different questions', () => {
    const meanings = PROVENANCE_VALUES.map((p) => PROVENANCE_MEANING[p]);
    expect(new Set(meanings).size).toBe(3);
    const reliabilities = PROVENANCE_VALUES.map((p) => PROVENANCE_RELIABILITY[p]);
    expect(new Set(reliabilities).size).toBe(3);

    // The distinction is not decorative: each word's text has to say the load-bearing thing.
    expect(PROVENANCE_MEANING.declared).toMatch(/config/i);
    expect(PROVENANCE_MEANING.observed).toMatch(/traffic/i);
    expect(PROVENANCE_MEANING.absent).toMatch(/no model field|nothing to read/i);

    expect(PROVENANCE_RELIABILITY.declared).toMatch(/exact/i);
    expect(PROVENANCE_RELIABILITY.observed).toMatch(/window|infer/i);
    // An observed edge names a role, and that is the sentence that stops it reading as an agent.
    expect(PROVENANCE_RELIABILITY.observed).toMatch(/role/i);
  });

  it('does not invent one of the three words for an unrecognised provenance', () => {
    expect(provenanceLabel('declared')).toBe('Declared');
    expect(provenanceLabel('observed')).toBe('Observed');
    expect(provenanceLabel('inferred')).toMatch(/unrecognised/i);
    expect(provenanceLabel('inferred')).not.toBe('Declared');
    expect(provenanceLabel('inferred')).not.toBe('Observed');
    expect(provenanceLabel('inferred')).not.toBe('Absent');
  });

  it('keeps declared and observed counts as two numbers, never one total', () => {
    const mix = edgeMix(novaProRow());
    expect(mix.declared).toBe(11);
    expect(mix.observed).toBe(8);
    expect(mix.label).toBe('11 declared · 8 observed');
    // The summed mutation would produce "19" somewhere in the label.
    expect(mix.label).not.toContain('19');
  });

  it('renders an unknown dependent kind as itself rather than blank', () => {
    expect(dependentKindLabel('execution_role')).toBe('Execution role');
    expect(dependentKindLabel('bedrock_agent')).toBe('Bedrock agent');
    expect(dependentKindLabel('something_new')).toBe('something_new');
    expect(dependentKindLabel('something_new')).not.toBe('');
  });
});

// ===========================================================================
// 2. AN AMBIGUOUS EDGE IS NEVER RESOLVED TO A CANDIDATE
// ===========================================================================

describe('observed-edge attribution', () => {
  it('names the single occupant ONLY when the log identifies exactly one', () => {
    const a = edgeAttribution(observedEdge());
    expect(a.kind).toBe('unique');
    expect(a.resolvedAgent).toBe('agentcore-regulatory_qa-sJki5c7F4j');
    expect(a.ambiguous).toBe(false);
    expect(a.label).toBe('agentcore-regulatory_qa-sJki5c7F4j');
  });

  it('REFUSES to resolve a 3-occupant role to its first candidate', () => {
    const edge = ambiguousEdgeFixture();
    const a = edgeAttribution(edge);

    // The mutation under test is `resolvedAgent: candidates[0]`.
    expect(a.resolvedAgent).toBeNull();
    expect(a.kind).toBe('ambiguous');
    expect(a.ambiguous).toBe(true);

    // Every candidate survives, in payload order, none dropped and none promoted.
    expect(a.candidates).toEqual(SHARED_ROLE_OCCUPANTS);
    expect(a.candidateCount).toBe(3);

    // The rendered label must not read as an answer. If it contained the first candidate
    // a reader would take it as THE dependent, which is exactly the fabrication.
    expect(a.label).toContain(NOT_NARROWED);
    for (const c of SHARED_ROLE_OCCUPANTS) {
      expect(a.label).not.toContain(c);
    }
    expect(a.detail).toMatch(/fabricate|none is chosen/i);
  });

  it('degrades a self-contradicting "unique" verdict to uncertain instead of guessing', () => {
    const a = edgeAttribution(
      observedEdge({ attribution: 'unique', candidates: [...SHARED_ROLE_OCCUPANTS], candidate_count: 3 }),
    );
    expect(a.resolvedAgent).toBeNull();
    expect(a.ambiguous).toBe(true);
    expect(a.label).not.toContain(SHARED_ROLE_OCCUPANTS[0]);
  });

  it('treats a non-fleet principal as a real dependent, not a failure and not an absence', () => {
    const a = edgeAttribution(
      observedEdge({
        dependent_id: 'ai-trust-platform-api-lambda-role',
        dependent_name: 'ai-trust-platform-api-lambda-role',
        attribution: 'no_fleet_occupant',
        candidates: [],
        candidate_count: 0,
        invocations: 8955,
      }),
    );
    expect(a.kind).toBe('no_fleet_occupant');
    expect(a.resolvedAgent).toBeNull();
    expect(a.ambiguous).toBe(false);
    expect(a.candidateCount).toBe(0);
    expect(a.detail).toMatch(/NOT a failed read/i);
  });

  it('a declared edge needs no attribution step and claims no agent', () => {
    const a = edgeAttribution(declaredEdge());
    expect(a.kind).toBe('declared_direct');
    expect(a.resolvedAgent).toBeNull();
    expect(a.ambiguous).toBe(false);
    expect(a.label).toBe('AI-Governance-Platform-Agent');
  });

  it('an observed edge with no recorded verdict is unmeasured, not unique', () => {
    const a = edgeAttribution(observedEdge({ attribution: null, candidates: [], candidate_count: null }));
    expect(a.kind).toBe('unrecorded');
    expect(a.label).toBe(NOT_MEASURED);
    expect(a.resolvedAgent).toBeNull();
    expect(a.ambiguous).toBe(true);
  });

  it('collects every ambiguous edge across rows so the count can be published', () => {
    const found = ambiguousEdges([novaProRow(), measuredNoneRow()]);
    expect(found).toHaveLength(1);
    expect(found[0].modelId).toBe('amazon.nova-pro-v1:0');
    expect(found[0].attribution.candidates).toEqual(SHARED_ROLE_OCCUPANTS);
    expect(found[0].attribution.resolvedAgent).toBeNull();
  });
});

// ===========================================================================
// 3. A FAILED READ IS NOT "NO DEPENDENCIES"
// ===========================================================================

describe('retirement signal', () => {
  it('calls a measured empty result safe, and says why', () => {
    const v = retirementVerdict(measuredNoneRow());
    expect(v.signal).toBe('no_dependents_measured');
    expect(v.safeToRetire).toBe(true);
    expect(v.label).toBe('No dependents (measured)');
    expect(v.guidance).toMatch(/retire signal/i);
  });

  it('calls an UNREAD empty result unsafe, with a label that cannot be mistaken for the above', () => {
    const v = retirementVerdict(unknownRow());

    // The mutation under test: unknown treated as "no dependents" / safe.
    expect(v.safeToRetire).toBe(false);
    expect(v.signal).toBe('unknown');
    expect(v.label).not.toBe('No dependents (measured)');
    expect(v.label).toMatch(/could not look/i);
    expect(v.guidance).toMatch(/NOT "no dependents"/);
    expect(v.guidance).toMatch(/unsafe/i);

    // And it must not share the measured arm's colour, or the two look identical on screen.
    expect(v.className).not.toBe(retirementVerdict(measuredNoneRow()).className);
  });

  it('never calls a model with dependents retirable', () => {
    const v = retirementVerdict(novaProRow());
    expect(v.signal).toBe('has_dependents');
    expect(v.safeToRetire).toBe(false);
    expect(v.guidance).toMatch(/breaks/i);
  });

  it('counts the three buckets separately and never folds unknown into the retire bucket', () => {
    const rows = [novaProRow(), measuredNoneRow(), unknownRow(), unknownRow('mistral.mistral-large-2402-v1:0')];
    const b = retirementBuckets(rows);
    expect(b).toEqual({ hasDependents: 1, noneMeasured: 1, unknown: 2, total: 4 });
    // The three must account for every row, or something was silently dropped.
    expect(b.hasDependents + b.noneMeasured + b.unknown).toBe(b.total);
    expect(b.noneMeasured).not.toBe(3);
  });

  it('keeps unknown rows OFF the shortlist, so a blind read shrinks it rather than filling it', () => {
    const rows = [novaProRow(), measuredNoneRow(), unknownRow(), unknownRow('mistral.mistral-large-2402-v1:0')];

    const shortlist = retirementShortlist(rows);
    expect(shortlist.map((r) => r.model_id)).toEqual(['ai21.jamba-1-5-large-v1:0']);

    // Both unknown rows have ZERO edges. A `edges.length === 0` filter would return three
    // models here, two of which break production if retired.
    for (const r of [unknownRow(), unknownRow('mistral.mistral-large-2402-v1:0')]) {
      expect(r.declared_count + r.observed_count).toBe(0);
    }
    expect(shortlist).toHaveLength(1);

    const blocked = unknownRetirementRows(rows);
    expect(blocked.map((r) => r.model_id)).toEqual([
      'cohere.command-r-v1:0',
      'mistral.mistral-large-2402-v1:0',
    ]);
    // Disjoint by construction: a row cannot be both actionable and unreadable.
    expect(blocked.some((b) => shortlist.some((s) => s.model_id === b.model_id))).toBe(false);
  });

  it('declares the shortlist uncomputable when the model population read failed', () => {
    const ok = shortlistComputable(response());
    expect(ok.computable).toBe(true);
    expect(ok.reason).toContain('govern-model-onboarding-spine');

    const bad = shortlistComputable(response({ population_measured: false }));
    expect(bad.computable).toBe(false);
    expect(bad.reason).toMatch(/not computable/i);
    expect(bad.reason).toMatch(/by construction/i);
  });
});

// ===========================================================================
// null IS NOT 0
// ===========================================================================

describe('unmeasured numbers', () => {
  it('formats a measured zero as 0 and an unmeasured value as text', () => {
    expect(formatCount(0)).toBe('0');
    expect(formatCount(20282)).toBe('20,282');
    expect(formatCount(null)).toBe(NOT_MEASURED);
    expect(formatCount(undefined)).toBe(NOT_MEASURED);
    expect(formatCount(null)).not.toBe('0');
  });

  it('distinguishes a model with no traffic from a model whose traffic read failed', () => {
    const measured = observedInvocationsLabel(measuredNoneRow(), 720);
    expect(measured.measured).toBe(true);
    expect(measured.text).toBe('0');
    expect(measured.note).toContain('30 days');

    const unread = observedInvocationsLabel(unknownRow(), 720);
    expect(unread.measured).toBe(false);
    expect(unread.text).toBe(NOT_MEASURED);
    expect(unread.text).not.toBe('0');
    expect(unread.note).toMatch(/unknown — not zero|not zero/i);
  });

  it('says so when the window itself was not published', () => {
    const r = observedInvocationsLabel(novaProRow(), null);
    expect(r.text).toBe('16,906');
    expect(r.note).toMatch(/unpublished window/i);
  });

  it('keeps the three use-case resolution states apart', () => {
    const resolved: AwsDependencyWorkloadRef = {
      use_case_id: 'uc-d6a7dff028',
      use_case_name: 'GRC: Continuous Compliance Monitoring',
      owner: 'Head of Compliance Assurance',
      resolved: true,
      agents: 5,
    };
    const dangling: AwsDependencyWorkloadRef = {
      use_case_id: 'uc-deadbeef',
      use_case_name: null,
      owner: null,
      resolved: false,
      agents: 1,
    };
    const unreadable: AwsDependencyWorkloadRef = {
      use_case_id: 'uc-deadbeef',
      use_case_name: null,
      owner: null,
      resolved: null,
      agents: 1,
    };

    expect(workloadLabel(resolved).state).toBe('resolved');
    expect(workloadLabel(dangling).state).toBe('dangling');
    expect(workloadLabel(unreadable).state).toBe('unreadable');

    // `resolved: null` must NOT be reported as a dangling reference. A wrong-region Scan
    // once reported all 30 tagged agents as dangling for exactly this reason.
    expect(workloadLabel(unreadable).text).toContain(NOT_MEASURED);
    expect(workloadLabel(unreadable).text).not.toContain('dangling');
    expect(workloadLabel(unreadable).detail).toMatch(/neither resolved nor dangling/i);
    expect(workloadLabel(dangling).detail).toMatch(/registry answered/i);
  });
});

// ===========================================================================
// DENOMINATORS AND DEGRADED READS
// ===========================================================================

describe('coverage denominators', () => {
  it('publishes a denominator beside every numerator', () => {
    const lines = coverageLines(response());
    const byLabel = new Map(lines.map((l) => [l.label, l]));

    expect(byLabel.get('Fleet agents with a model edge')!.text).toBe('22 of 38');
    expect(byLabel.get('Models with any dependency edge')!.text).toBe('11 of 134');
    expect(byLabel.get('Invocations joinable to a role')!.text).toBe('20,233 of 20,282');
    expect(byLabel.get('Observed role groups matched to the fleet')!.text).toBe('11 of 25');

    // Every line carries its METHOD, because the number alone cannot be audited.
    for (const l of lines) expect(l.method.length).toBeGreaterThan(20);

    // And the fleet line has to say the remainder are not model-free.
    expect(byLabel.get('Fleet agents with a model edge')!.method).toMatch(/NOT model-free/i);
  });

  it('refuses to state a ratio when either half was not measured', () => {
    const lines = coverageLines(
      response({
        observed_measured: false,
        coverage: { ...response().coverage, invocations_with_a_role: null, invocations_in_window: null },
      }),
    );
    const inv = lines.find((l) => l.label === 'Invocations joinable to a role')!;
    expect(inv.text).toBe(NOT_MEASURED);
    expect(inv.measured).toBe(false);
    expect(inv.text).not.toContain('0 of 0');
  });

  it('marks a line unmeasured when its READ failed even if the number is present', () => {
    const lines = coverageLines(response({ knowledge_bases_measured: false }));
    const kb = lines.find((l) => l.label === 'Knowledge bases declaring a model')!;
    expect(kb.measured).toBe(false);
  });

  it('publishes the role-walk floor separately from the denominator', () => {
    const full = roleWalkFloor(response());
    expect(full.partial).toBe(false);
    expect(full.text).toContain('all 38');

    const partial = roleWalkFloor(
      response({ coverage: { ...response().coverage, role_walk_agents_discovered: 12 } }),
    );
    expect(partial.partial).toBe(true);
    expect(partial.text).toContain('12 of 38');
    expect(partial.text).toMatch(/FLOOR/);
  });
});

describe('degraded reads', () => {
  it('names nothing when every read answered', () => {
    expect(degradedReads(response())).toEqual([]);
    expect(fanOutWarnings(response())).toEqual([]);
  });

  it('names the observed read and says the empty list is for want of a read', () => {
    const d = degradedReads(response({ observed_measured: false }));
    expect(d).toHaveLength(1);
    expect(d[0]).toMatch(/FOR WANT OF A READ/i);
    expect(d[0]).toMatch(/invisible/i);
  });

  it('names every failed read independently, because they degrade independently', () => {
    const d = degradedReads(
      response({
        classic_agents_measured: false,
        knowledge_bases_measured: false,
        profiles_measured: false,
        observed_measured: false,
        fleet_measured: false,
        fleet_roles_measured: false,
        workloads_measured: false,
        workload_registry_measured: false,
        population_measured: false,
      }),
    );
    expect(d).toHaveLength(9);
    expect(new Set(d).size).toBe(9);
  });

  it('discloses a bound that actually bit, which turns counts below it into floors', () => {
    const w = fanOutWarnings(
      response({
        fan_out: {
          agents_cap: 400,
          workers: 8,
          deadline_seconds: 60,
          hit_agents_cap: true,
          hit_deadline: true,
          observed_rows_truncated: true,
        },
      }),
    );
    expect(w).toHaveLength(3);
    expect(w.join(' ')).toMatch(/400/);
    expect(w.join(' ')).toMatch(/floor/i);
    expect(w.join(' ')).toMatch(/fallen off the list/i);
  });
});

// ===========================================================================
// THE THIRD WORD, AT CLASS LEVEL
// ===========================================================================

describe('absent declarations', () => {
  it('states the population and forbids reading it as "uses no model"', () => {
    const [a] = absentDisclosures(response());
    expect(a.kindLabel).toBe('AgentCore runtime');
    expect(a.populationText).toBe('38 in this region');
    expect(a.warning).toMatch(/cannot declare a model at all/i);
    expect(a.warning).toMatch(/NOT "there is nothing there"/);
    expect(a.warning).toMatch(/OBSERVED/);
    expect(a.probe).toMatch(/recursively/i);
  });

  it('does not invent a population when the class was not enumerated', () => {
    const [a] = absentDisclosures(
      response({
        absent_declared_classes: [
          { ...response().absent_declared_classes[0], population: null },
        ],
      }),
    );
    expect(a.populationText).toContain(NOT_MEASURED);
    expect(a.populationText).not.toContain('0 in this region');
  });
});

// ===========================================================================
// ROW ORDERING AND THE IMPACT LINE
// ===========================================================================

describe('row selection', () => {
  it('lists only rows carrying an edge, heaviest first', () => {
    const light = row({
      model_id: 'anthropic.claude-sonnet-5-5',
      declared_count: 0,
      observed_count: 1,
      retirement_signal: 'has_dependents',
    });
    const listed = rowsWithEdges([measuredNoneRow(), light, novaProRow()]);
    expect(listed.map((r) => r.model_id)).toEqual([
      'amazon.nova-pro-v1:0',
      'anthropic.claude-sonnet-5-5',
    ]);
  });

  it('opens on the heaviest footprint, and on nothing when there are no rows', () => {
    expect(defaultSelectedModelId([measuredNoneRow(), novaProRow()])).toBe('amazon.nova-pro-v1:0');
    // No edges anywhere: fall back to the first row rather than rendering an empty detail pane.
    expect(defaultSelectedModelId([measuredNoneRow()])).toBe('ai21.jamba-1-5-large-v1:0');
    expect(defaultSelectedModelId([])).toBeNull();
  });

  it('never reduces impact to a single dependents figure', () => {
    const s = impactSummary(novaProRow(), response());
    expect(s).toContain('11 declared · 8 observed');
    expect(s).toContain('5 fleet agent(s) certain · 6 possible');
    expect(s).toContain('16,906 observed invocation(s)');
    // "19 dependents" would be the collapse.
    expect(s).not.toMatch(/\b19\b/);
  });

  it('shows an unmeasured invocation total in the impact line rather than a zero', () => {
    const s = impactSummary(unknownRow(), response({ observed_measured: false }));
    expect(s).toContain(`${NOT_MEASURED} observed invocation(s)`);
    expect(s).not.toContain('0 observed invocation(s)');
  });
});

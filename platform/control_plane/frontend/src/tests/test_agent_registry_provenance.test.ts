/**
 * Agent Registry: the mapper placeholders must not render as measured values.
 *
 * FOUR DEFECTS, ONE FILE
 * ----------------------
 * 1. FIVE owner literals are written by `useAgentRegistry`'s mappers on sources that
 *    carry no owner field, and `PLACEHOLDER_OWNERS` covered exactly ONE of them
 *    ('AWS Account'). So 'Platform Team', 'AWS Frontier Agents', 'Build Module' (x5) and
 *    'Platform' rendered as measured owners in the SAME column as rows correctly showing
 *    NOT MEASURED for the identical fabrication.
 *
 * 2. `discoveredAgentToAgent` wrote `version: 'v1'` when AWS publishes none, and
 *    `AgentDrawer` rendered `${framework} · ${version} · ${owner}` raw, OUTSIDE the
 *    `isLive` branch that already suppresses three other fabrications, directly under a
 *    badge stating identity and version are read live from AWS.
 *
 * 3. "Total Agents" was eight concatenated buckets — MCP servers, skills, memory stores
 *    and harnesses counted as agents — under a badge naming only ListAgents +
 *    ListAgentRuntimes. And no mapper set `provider`, so `a.provider ?? 'aws'` made
 *    `totalAgents` and `awsAgentCount` equal by construction.
 *
 * 4. The frontier filter compared to the lowercase `'available'` while the API returns
 *    `'Available'`, so both catalog agents were silently dropped and three downstream
 *    branches were dead.
 *
 * WHY THE ASSERTIONS LOOK LIKE THIS
 * ---------------------------------
 * Every owner literal is asserted BOTH as a constant (so a renamed constant that the set
 * no longer contains is caught) and through `isOwnerUnmeasured`. A test that only
 * asserted `isOwnerUnmeasured(OWNER_BUILD_MODULE)` would stay green if both the constant
 * and the set entry were renamed together — which is why the raw strings the mappers
 * actually emit are spelled out here as well.
 */
import { describe, it, expect } from 'vitest';
import {
  OWNER_AWS_ACCOUNT,
  OWNER_AWS_FRONTIER,
  OWNER_BUILD_MODULE,
  OWNER_PLATFORM_TEAM,
  PRODUCT_OWNER_AWS,
  PRODUCT_OWNER_PLATFORM,
  PRODUCT_OWNER_UNKNOWN,
  PLACEHOLDER_OWNERS,
  UNMEASURED_VERSION,
  agentDrawerSubtitle,
  isOwnerUnmeasured,
  isVersionUnmeasured,
  registryPopulation,
  registryPopulationSubLabel,
  REGISTRY_POPULATION_SOURCES,
} from '../components/govern/agentRegistryProvenance';
import { isFrontierAvailable } from '../components/govern/useAgentRegistry';

describe('isOwnerUnmeasured — all five mapper fabrications, not one of five', () => {
  // The literals as the mappers actually emit them. Spelled out rather than referenced
  // through the constants, so renaming a constant AND its set entry together still fails.
  const MAPPER_LITERALS = [
    'AWS Account',        // discoveredAgentToAgent
    'Platform Team',      // deploymentToAgent, when created_by is absent
    'AWS Frontier Agents',// frontierAgentToAgent
    'Build Module',       // buildAgentToEntry + 4 more Build mappers
    'Platform',           // productOwner on the discovered + Build mappers
    'Unknown',            // productOwner on deploymentToAgent
    'AWS',                // productOwner on frontierAgentToAgent
  ];

  it.each(MAPPER_LITERALS)('treats %s as UNMEASURED, not as an owner', literal => {
    expect(isOwnerUnmeasured(literal)).toBe(true);
  });

  it('keeps every constant inside the set they are matched against', () => {
    for (const c of [
      OWNER_AWS_ACCOUNT, OWNER_PLATFORM_TEAM, OWNER_AWS_FRONTIER, OWNER_BUILD_MODULE,
      PRODUCT_OWNER_PLATFORM, PRODUCT_OWNER_UNKNOWN, PRODUCT_OWNER_AWS,
    ]) {
      expect(PLACEHOLDER_OWNERS.has(c)).toBe(true);
    }
  });

  it('does NOT swallow a real team name — the paired half', () => {
    // Over-matching here would turn a recorded owner into "not measured", which is the
    // same defect pointing the other way.
    expect(isOwnerUnmeasured('Risk & Compliance')).toBe(false);
    expect(isOwnerUnmeasured('Retail Banking')).toBe(false);
    expect(isOwnerUnmeasured('alice@example.invalid')).toBe(false);
    // Nor a name that merely CONTAINS a placeholder: substring matching is the other
    // half of the unfailable-gate family.
    expect(isOwnerUnmeasured('AWS Account Management Team')).toBe(false);
    expect(isOwnerUnmeasured('Platform Team Alpha')).toBe(false);
  });

  it('is false for an absent owner — that is OWNERLESS, a different finding', () => {
    expect(isOwnerUnmeasured(null)).toBe(false);
    expect(isOwnerUnmeasured(undefined)).toBe(false);
    expect(isOwnerUnmeasured('')).toBe(false);
  });

  it('tolerates surrounding whitespace, as the mappers write it unpadded', () => {
    expect(isOwnerUnmeasured('  AWS Account  ')).toBe(true);
  });
});

describe('isVersionUnmeasured — the v1 fabrication', () => {
  it('recognises the sentinel the mapper now writes', () => {
    expect(isVersionUnmeasured(UNMEASURED_VERSION)).toBe(true);
  });

  it('does NOT accept v1 as a sentinel — a real v1 must stay a real v1', () => {
    // The whole reason 'v1' was replaced: it is indistinguishable from a measurement.
    expect(isVersionUnmeasured('v1')).toBe(false);
    expect(isVersionUnmeasured('v1.0.0')).toBe(false);
    expect(isVersionUnmeasured('DRAFT')).toBe(false);
  });

  it('treats an absent version as unmeasured', () => {
    expect(isVersionUnmeasured(null)).toBe(true);
    expect(isVersionUnmeasured(undefined)).toBe(true);
    expect(isVersionUnmeasured('   ')).toBe(true);
  });
});

describe('agentDrawerSubtitle — only the measured fields reach the subtitle', () => {
  it('drops both fabrications for a discovered agent', () => {
    // The exact shipped string was "Bedrock AgentCore · v1 · AWS Account".
    const s = agentDrawerSubtitle({
      framework: 'Bedrock AgentCore',
      version: UNMEASURED_VERSION,
      owner: OWNER_AWS_ACCOUNT,
    });
    expect(s).toBe('Bedrock AgentCore');
    expect(s).not.toContain('AWS Account');
    expect(s).not.toContain('v1');
  });

  it('keeps a measured version and a real owner — the paired half', () => {
    expect(agentDrawerSubtitle({
      framework: 'Strands',
      version: 'v2.3.1',
      owner: 'Risk & Compliance',
    })).toBe('Strands · v2.3.1 · Risk & Compliance');
  });

  it('keeps a measured version even when the owner is a placeholder', () => {
    expect(agentDrawerSubtitle({
      framework: 'Bedrock AgentCore',
      version: 'v7',
      owner: OWNER_BUILD_MODULE,
    })).toBe('Bedrock AgentCore · v7');
  });

  it('never renders a bare separator when everything is unmeasured', () => {
    expect(agentDrawerSubtitle({ framework: '', version: null, owner: null })).toBe('');
  });
});

describe('registryPopulation — "Total Agents" was eight buckets', () => {
  // One of every bucket the registry concatenates, with the mapper's own id prefixes.
  const ROWS = [
    { id: 'live-agentcore-runtime-soctriage-abc' },
    { id: 'live-agentcore-runtime-router-def' },
    { id: 'live-dep-0001' },                 // an AVA deployment, same prefix
    { id: 'frontier-nova-act' },
    { id: 'frontier-browser-use' },
    { id: 'build-agent-a1' },
    { id: 'build-mcp-srv-1' },
    { id: 'build-skill-s1' },
    { id: 'build-memory-m1' },
    { id: 'build-harness-h1' },
    { id: 'agent-kyc-reviewer' },            // seeded, no prefix
  ];

  const p = registryPopulation(ROWS);

  it('separates running runtimes from definitions and non-agent resources', () => {
    expect(p.runtimeAgents).toBe(3);
    expect(p.frontierCatalog).toBe(2);
    expect(p.buildAgents).toBe(1);
    expect(p.otherBuildResources).toBe(4); // mcp + skill + memory + harness
    expect(p.seeded).toBe(1);
  });

  it('does NOT count an MCP server, a skill, a memory store or a harness as an agent', () => {
    expect(p.runtimeAgents).not.toBe(p.total);
    expect(p.runtimeAgents + p.frontierCatalog + p.buildAgents + p.otherBuildResources
      + p.seeded).toBe(p.total);
  });

  it('publishes the per-bucket split in the sub-label, with the right nouns', () => {
    const label = registryPopulationSubLabel(p);
    expect(label).toContain('3 running runtimes');
    expect(label).toContain('1 Build agent def');
    expect(label).toContain('2 catalog entries');
    expect(label).toContain('4 non-agent Build resources');
  });

  it('omits an empty bucket rather than printing a zero', () => {
    const only = registryPopulation([{ id: 'live-a' }]);
    const label = registryPopulationSubLabel(only);
    expect(label).toBe('1 running runtime');
    expect(label).not.toContain('0');
  });

  it('names every contributing source in the badge detail, not just the two AWS calls', () => {
    expect(REGISTRY_POPULATION_SOURCES).toContain('ListAgents');
    expect(REGISTRY_POPULATION_SOURCES).toContain('ListAgentRuntimes');
    expect(REGISTRY_POPULATION_SOURCES).toContain('deployments table');
    expect(REGISTRY_POPULATION_SOURCES).toMatch(/MCP servers/);
    expect(REGISTRY_POPULATION_SOURCES).toMatch(/memory stores/);
    expect(REGISTRY_POPULATION_SOURCES).toMatch(/NOT agents/);
  });

  it('reports a measured zero for every bucket on an empty registry', () => {
    const empty = registryPopulation([]);
    expect(empty.total).toBe(0);
    expect(empty.runtimeAgents).toBe(0);
  });
});

describe('isFrontierAvailable — the casing that dropped both catalog agents', () => {
  it('accepts the casing the API actually returns', () => {
    // Measured: the catalog API returns 'Available' with a capital A, and the filter
    // compared it to 'available'. Both catalog agents were silently dropped.
    expect(isFrontierAvailable('Available')).toBe(true);
  });

  it('still accepts the lowercase form', () => {
    expect(isFrontierAvailable('available')).toBe(true);
    expect(isFrontierAvailable('  AVAILABLE ')).toBe(true);
  });

  it('rejects anything else, including absence', () => {
    expect(isFrontierAvailable('Preview')).toBe(false);
    expect(isFrontierAvailable('Coming Soon')).toBe(false);
    expect(isFrontierAvailable('')).toBe(false);
    expect(isFrontierAvailable(null)).toBe(false);
    expect(isFrontierAvailable(undefined)).toBe(false);
  });
});

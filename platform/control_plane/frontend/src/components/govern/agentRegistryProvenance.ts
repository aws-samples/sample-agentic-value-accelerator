/**
 * agentRegistryProvenance — which Agent Registry fields are MEASURED and which are
 * placeholders a mapper wrote.
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * `AgentRegistryEntry` types `owner`, `productOwner` and `version` as non-nullable
 * `string`, so a mapper that reads a source carrying no owner and no version has no way
 * to say "absent" — it has to write something. `useAgentRegistry`'s five live mappers
 * each wrote a different something:
 *
 *   `discoveredAgentToAgent`  owner 'AWS Account'          (ListAgents/ListAgentRuntimes
 *                             productOwner 'Platform'       return no owner field at all)
 *                             version 'v1' when AWS has none
 *   `deploymentToAgent`       owner `created_by || 'Platform Team'`
 *                             productOwner `created_by || 'Unknown'`
 *   `frontierAgentToAgent`    owner 'AWS Frontier Agents'
 *   `buildAgentToEntry`       owner 'Build Module'   (and four more Build mappers, same)
 *
 * `AgentRegistry.tsx` had a `PLACEHOLDER_OWNERS` set covering exactly ONE of them, so
 * the table correctly rendered NOT MEASURED for `'AWS Account'` and rendered the other
 * four as if a person had recorded them — beside each other, in the same column.
 *
 * THREE STATES, NOT TWO, and that is the whole point of these predicates:
 *
 *   measured owner   a real name came from somewhere (a demo declaration, `created_by`)
 *   OWNERLESS        measured ABSENCE: the field was readable and is empty
 *   UNMEASURED       nobody could look, which is what a placeholder actually means
 *
 * NOTE WHAT THESE DELIBERATELY DO NOT DO. `isOwnerUnmeasured` is not wired into
 * `isOwnerless`. Folding placeholders into "Ownerless" would make the table assert 38
 * ownerless agents against a server-MEASURED 8 (`GET /govern/fleet/summary`, which joins
 * the use-case declarations per HKMA Principle A.2) — trading an understatement for a
 * fourfold overstatement, which is the same defect pointing the other way. A placeholder
 * is UNMEASURED, and an unmeasured input is excluded, never recast as a finding.
 *
 * Pure functions and plain constants: vitest here has no jsdom, so a predicate that
 * lives in a `.tsx` component cannot be value-asserted. Everything testable lives here.
 */

/**
 * Every owner literal a mapper writes when its source carries no owner.
 *
 * ADD TO THIS SET when you add a mapper. The set covered only `'AWS Account'` for as
 * long as it existed, which is why four of the five fabrications rendered as measured.
 * Each entry is also exported as a named constant so the mapper and the predicate cannot
 * drift apart by a typo — a renamed literal that is not in this set silently becomes a
 * "measured" owner.
 */
export const OWNER_AWS_ACCOUNT = 'AWS Account';
export const OWNER_PLATFORM_TEAM = 'Platform Team';
export const OWNER_AWS_FRONTIER = 'AWS Frontier Agents';
export const OWNER_BUILD_MODULE = 'Build Module';
/** `productOwner` placeholders. 'Unknown' is also matched by `isOwnerless` by design. */
export const PRODUCT_OWNER_PLATFORM = 'Platform';
export const PRODUCT_OWNER_UNKNOWN = 'Unknown';
export const PRODUCT_OWNER_AWS = 'AWS';

export const PLACEHOLDER_OWNERS: ReadonlySet<string> = new Set([
  OWNER_AWS_ACCOUNT,
  OWNER_PLATFORM_TEAM,
  OWNER_AWS_FRONTIER,
  OWNER_BUILD_MODULE,
  PRODUCT_OWNER_PLATFORM,
  PRODUCT_OWNER_UNKNOWN,
  PRODUCT_OWNER_AWS,
]);

/** True when this row's owner is a mapper placeholder, so ownership is UNMEASURED. */
export const isOwnerUnmeasured = (owner: string | null | undefined): boolean =>
  !!owner && PLACEHOLDER_OWNERS.has(owner.trim());

/**
 * The literal `discoveredAgentToAgent` writes when AWS reports NO version.
 *
 * It used to write `'v1'`, which is indistinguishable from a real first version and was
 * rendered raw in `AgentDrawer`'s subtitle — directly beneath a badge stating that
 * "identity, framework, version and status are read live from AWS". 36 of 38 agents on
 * the reference account carry no version, so for almost the whole fleet that subtitle
 * asserted a version AWS does not publish.
 *
 * A sentinel rather than a widened type because `AgentRegistryEntry.version` is a
 * non-nullable `string` shared with the seeded registry; the sentinel is deliberately
 * not version-shaped so it cannot be mistaken for one if it ever reaches a renderer that
 * forgets to test it.
 */
export const UNMEASURED_VERSION = 'version not recorded';

export const isVersionUnmeasured = (version: string | null | undefined): boolean =>
  !version || version.trim() === '' || version.trim() === UNMEASURED_VERSION;

/**
 * The agent drawer's subtitle, built from the fields that are actually measured.
 *
 * It was `` `${framework} · ${version} · ${owner}` `` — unconditional, OUTSIDE the
 * `isLive` branch that already suppresses three other fabrications a few lines below,
 * and directly under a Live badge. For a discovered agent that rendered
 * "Bedrock AgentCore · v1 · AWS Account", two thirds of it invented, while the same
 * drawer's body correctly printed "Not recorded" for Product Owner 86 lines down.
 *
 * `framework` survives because it IS measured: the mapper sets it from the agent's
 * platform, which the list call returns. Version and owner appear only when present.
 */
export function agentDrawerSubtitle(agent: {
  framework?: string | null;
  version?: string | null;
  owner?: string | null;
}): string {
  const parts: string[] = [];
  if (agent.framework) parts.push(agent.framework);
  if (!isVersionUnmeasured(agent.version)) parts.push(agent.version as string);
  if (agent.owner && !isOwnerUnmeasured(agent.owner)) parts.push(agent.owner);
  return parts.join(' · ');
}

/**
 * What the Agent Registry's "Total Agents" KPI is actually counting.
 *
 * `kpiAgents` is eight concatenated buckets — AWS-discovered agents, AVA deployments, and
 * the Build registries' agents, MCP servers, skills, memory stores and harnesses — and it
 * was published as "Total Agents" under a badge naming only
 * `bedrock-agent:ListAgents + bedrock-agentcore:ListAgentRuntimes`. An MCP server is not
 * an agent, a memory store is not an agent, and neither is discovered by either of those
 * two calls.
 *
 * This splits the population by the id prefixes the mappers themselves assign, so the
 * tile can print a runtime-agent count with its own denominator and the badge can
 * enumerate every contributing source. `runtimeAgents` uses the SAME `live-` predicate
 * the per-row Live badge already uses (`AgentRegistry.tsx`), so a row badged Live and a
 * row counted as a runtime agent can never disagree.
 */
export interface RegistryPopulation {
  /** Real running runtimes: AWS-discovered agents and AVA deployments (`live-`). */
  runtimeAgents: number;
  /** AWS Frontier catalog entries (`frontier-`). Definitions, not runtimes. */
  frontierCatalog: number;
  /** Build-module agent definitions (`build-agent-`). Registered, not necessarily running. */
  buildAgents: number;
  /** MCP servers, skills, memory stores and harnesses from Build. NOT agents. */
  otherBuildResources: number;
  /** Seeded registry rows (no mapper prefix). */
  seeded: number;
  /** Every row examined. `runtimeAgents + ... + seeded === total`, asserted by the gate. */
  total: number;
}

export function registryPopulation(
  rows: readonly { id: string }[],
): RegistryPopulation {
  const p: RegistryPopulation = {
    runtimeAgents: 0,
    frontierCatalog: 0,
    buildAgents: 0,
    otherBuildResources: 0,
    seeded: 0,
    total: rows.length,
  };
  for (const row of rows) {
    if (row.id.startsWith('live-')) p.runtimeAgents++;
    else if (row.id.startsWith('frontier-')) p.frontierCatalog++;
    else if (row.id.startsWith('build-agent-')) p.buildAgents++;
    else if (row.id.startsWith('build-')) p.otherBuildResources++;
    else p.seeded++;
  }
  return p;
}

/**
 * The sentence the "Total Agents" tile prints under its value.
 *
 * Every non-zero bucket is named. The previous sub-line was
 * `` `${awsAgentCount} AWS discovered · ${kpiExcludedDemoCount} demo excluded` `` where
 * `awsAgentCount` was `kpiAgents.filter(a => a.provider === 'aws').length` and no mapper
 * sets `provider` — so `a.provider ?? 'aws'` made it EQUAL to the total by construction,
 * and the tile printed the same number twice as if the second corroborated the first.
 */
export function registryPopulationSubLabel(p: RegistryPopulation): string {
  const parts: string[] = [`${p.runtimeAgents} running runtime${p.runtimeAgents === 1 ? '' : 's'}`];
  if (p.buildAgents > 0) parts.push(`${p.buildAgents} Build agent def`);
  if (p.frontierCatalog > 0) parts.push(`${p.frontierCatalog} catalog entr${p.frontierCatalog === 1 ? 'y' : 'ies'}`);
  if (p.otherBuildResources > 0) parts.push(`${p.otherBuildResources} non-agent Build resource${p.otherBuildResources === 1 ? '' : 's'}`);
  if (p.seeded > 0) parts.push(`${p.seeded} seeded`);
  return parts.join(' · ');
}

/**
 * The badge detail for the same tile: EVERY contributing API, not just two of them.
 *
 * The old detail read "Live agent inventory from bedrock-agent:ListAgents +
 * bedrock-agentcore:ListAgentRuntimes" over a count that also included five Build
 * registries and the AVA deployments table.
 */
export const REGISTRY_POPULATION_SOURCES =
  'Counts every registered resource, not only runtimes: bedrock-agent:ListAgents and '
  + 'bedrock-agentcore:ListAgentRuntimes (running runtimes), the AVA deployments table '
  + '(also `live-`), and the Build module registries for agents, MCP servers, skills, '
  + 'memory stores and harnesses. An MCP server and a memory store are NOT agents and '
  + 'neither is discovered by either AWS call — read the per-bucket split below the value.';

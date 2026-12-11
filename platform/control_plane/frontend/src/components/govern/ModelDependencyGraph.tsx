/**
 * ModelDependencyGraph — Visual graph showing model relationships
 *
 * Shows:
 * - Which use cases depend on which models
 * - Model-to-guardrail relationships
 * - Data source dependencies
 * - Impact analysis for model changes
 *
 * ## THE MEASURED GRAPH, ADDED 2026-11-10
 *
 * There are now TWO graphs here and they are never mixed:
 *
 *   CATALOG (the landing state, zero network cost). The seeded `mockData.ts` topology plus
 *           the live guardrail layer, exactly as described below. Unchanged.
 *   MEASURED (after the button is pressed). Built only from
 *           `GET /api/v1/govern/model-dependencies`. It contains ZERO illustrative edges:
 *           every line is a configuration field that was read or a log row that was joined.
 *
 * Four properties are deliberate, and each is pinned by
 * `src/tests/test_model_dependency_graph_live.test.ts` with a mutation behind it:
 *
 *   1. NO FETCH ON MOUNT. Measured by curl 2026-11-10: 12.117s warm, and the module notes
 *      record 213s COLD. It re-runs a 720h Logs Insights query billed per GB scanned plus
 *      a paginated execution-role walk. Nothing in this file fetches from a `useEffect`;
 *      the only effect is the Escape key handler, and the gate extracts every effect body
 *      to prove it. Same shape and reason as `enforce/ModelDenyPlanPanel.tsx`.
 *   2. DECLARED AND OBSERVED NEVER MEET. Two bands, two colours, two tiles, two legend
 *      rows, two reliability sentences, and no total anywhere. `declared_count` is what
 *      configuration claims and survives a quiet period; `observed_count` is what traffic
 *      showed inside the window and goes stale. The gate's fixture is 11 and 8 so the sum
 *      (19) is a value no honest string can contain.
 *   3. `agents_ambiguous` IS PUBLISHED BESIDE `agents_unique`. The payload's own note says
 *      six agents sit behind a shared execution role, so attribution to an individual
 *      agent is impossible for those. Folding them into the certain count fabricates
 *      dependencies; dropping them leaves those models looking safe to retire. Both
 *      numbers render, each with the fleet denominator, and every candidate reaches the
 *      node while none is ever chosen.
 *   4. NINE INDEPENDENT READS, NINE INDEPENDENT DEGRADES — not eight, which is what the
 *      brief commissioning this said twice before listing nine. `DEPENDENCY_READ_FLAGS`
 *      carries all nine with the layer each one blinds, and the unread ones are named
 *      BESIDE that layer. A single `live` check over the payload would let a failed
 *      knowledge-base read draw as "no knowledge base depends on this model", which is
 *      the difference between safe to retire and do not touch.
 *
 * ## THE NODE LAYER'S BADGE IS PER VIEW, FROM 2026-11-12
 *
 * RESOLVED: the node layer is badged from the dependency payload in the measured view and
 * stays Demo in the catalog view. It USED to render one ungated `MockDataBadge` reading
 * "Model catalog, use-case list and data lineage (mockData.ts MODELS + MODEL_DETAILS)" in the
 * header, which is outside every `measuredView` conditional — so the measured view told a
 * reader that its measured model node and measured use case nodes were seeded. The full
 * argument, the per-limb reasons and the probe behind the stay-seeded half are in
 * `nodeLayerProvenance`, which is where the next edit to this row will be made.
 *
 * The catalog view's model band is DELIBERATELY still seeded, and that is a measurement
 * rather than an omission: every edge in the catalog graph terminates on a seeded model node,
 * the five seeded ids intersect the 126 live `model_id`s from
 * `GET /api/v1/govern/models/catalog` in ZERO places, and the display-name join that would
 * reattach those edges is one-to-many. See `nodeLayerProvenance` for the figures and the date.
 *
 * WHAT STAYED SEEDED, AND WHY IT WAS NOT CLEARED. The data-input lineage
 * (`MODEL_DETAILS.osfiInventory.dataInputs`) has NO live counterpart: no API returns which
 * data feeds a model. The guardrail protects layer has none either, for the reason the
 * header already records. Both keep their badge and stay on the catalog view, and the
 * measured panel says so in words. The two views also do not share model identifiers
 * (`nova-pro` against `amazon.nova-pro-v1:0`), so joining the seeded lineage onto a
 * measured model would be a fabrication, not a substitution.
 *
 * ## PROVENANCE: this graph mixes two kinds of node and they are NOT interchangeable
 *
 * - `model` / `use-case` / `data-source` nodes come from `mockData.ts` (`MODELS`,
 *   `MODEL_DETAILS`). They are a SEEDED catalog. Nothing about them was read from the
 *   customer's account. They are the CATALOG view only; the measured view replaces the
 *   model and use-case layers with rows from the dependency read.
 * - `guardrail` nodes come from the live guardrail read behind
 *   `useGovernanceAggregator` (`GET /api/v1/govern/guardrails/list`).
 *
 * Seeded nodes are drawn with a DASHED border and carry a Seeded chip in the details
 * panel; measured nodes are solid. Before this distinction existed the file had no
 * provenance marker of any kind, so every node read as live.
 *
 * ## THE DEFECT THIS HEADER EXISTS TO RECORD
 *
 * When the guardrail list came back empty the graph INJECTED three hardcoded nodes —
 * `PII Filter`, `Toxicity Filter`, `Prompt Shield`, each with `status: 'active'` — and
 * wired nine fabricated `protects` edges from them to the first three catalog models.
 * An empty list has two opposite causes that the old code could not tell apart:
 *
 *   - a MEASURED ZERO: the account genuinely has no guardrails
 *   - an UNMEASURED read: the call rejected, so nobody looked
 *
 * In both cases a customer saw a graph asserting three active protections that do not
 * exist, plus a "Guardrails: 3" stat, under no badge at all.
 *
 * The injection is DELETED rather than reskinned. Keeping it behind a seeded treatment
 * was the other allowed option, but these three literals are not a catalog anybody
 * curates — they are placeholders invented to make the guardrail row of the layout look
 * populated. There is no reading of the graph under which drawing them is informative,
 * and a seeded `PII Filter` node sitting one dashed border away from a real one would
 * still be read as "we have PII filtering". The measured/measured-zero/unmeasured split
 * now comes from `sourceLiveness.sources.guardrails`, and an unread guardrail layer says
 * so in words, with the verbatim axios error.
 *
 * ## WHERE THE SENTENCES LIVE, AFTER THE 2026-11-09 PROSE PASS
 *
 * This surface rendered FIVE paragraphs. All five were RELOCATED, none deleted:
 *
 *   the header subtitle            -> `title=` on the `h2`. It said nothing the two badge
 *                                     rows beneath it do not already say per layer.
 *   `node.sublabel`               -> a `div`. It is a node DATA field rather than body copy,
 *                                     and the upstream and downstream rows in this same file
 *                                     already rendered it as a `div` — this was the odd one
 *                                     out, not a new exception.
 *   the impact-analysis sentence   -> two chips, each keeping ITS OWN count on screen with
 *                                     the sentence in its `title=`. Those same two numbers
 *                                     also head the Upstream and Downstream sections, so the
 *                                     paragraph was the third copy of them on one panel.
 *   "edges are illustrative"       -> a collapsed `<details>` whose SUMMARY carries the half
 *                                     a reader must not miss ("not an attachment record").
 *                                     The missing-attachment-table method and the
 *                                     first-three-models layout rule are behind the click.
 *                                     Verified still true against the code it describes:
 *                                     `modelsToShow.slice(0, 3)` in the edge builder.
 *   "click a node ..."             -> STAYS RENDERED, as a `div`. It is the entire content of
 *                                     its container when it renders, so there is no element
 *                                     for a tooltip to hang off and hiding it would leave the
 *                                     panel looking broken rather than empty. Same documented
 *                                     shape as `drift/ModelDriftPanel.tsx`'s empty state.
 *
 * Every `NotMeasuredChip` title, every badge and the "N of M drawn" truncation line are
 * untouched — none of them was a paragraph.
 */

import { useState, useMemo, useEffect, useCallback } from 'react';
import { MODELS, MODEL_DETAILS } from './mockData';
import { useGovernanceAggregator } from './useGovernanceAggregator';
import { measuredCount, sourceRenderState } from './governanceSourceLiveness';
import {
  LiveDataBadge,
  MockDataBadge,
  PendingDataBadge,
  ProvenanceBadge,
} from './DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from './KpiProvenance';
import { Icon, type IconName } from './icons';
import { rowButtonProps } from './a11y';
import {
  governModelDependenciesApi,
  type AwsModelDependenciesResponse,
  type AwsModelDependencyRow,
} from '../../api/client';
import {
  NOT_MEASURED as DEP_NOT_MEASURED,
  defaultSelectedModelId,
  dependentKindLabel,
  edgeAttribution,
  isMeasured,
  observedInvocationsLabel,
  retirementVerdict,
  rowsWithEdges,
  workloadLabel,
} from './dependencies/modelDependencyDerive';

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * The live read. Named once so the pending badge, the error notice and the button tooltip
 * cannot drift apart.
 */
const DEP_ENDPOINT = 'govern/model-dependencies';

/**
 * WHY THIS READ IS BEHIND A BUTTON AND NOT A `useEffect`.
 *
 * Measured by curl against the running backend: 12.117s on a warm server cache, and the
 * module notes record 213s COLD. It re-runs a 720h Logs Insights query (billed per GB
 * scanned) plus a paginated execution-role walk, so it is not a read that may fire on
 * arrival. Same shape and same reason as `enforce/ModelDenyPlanPanel.tsx`.
 *
 * Exported so the gate can assert the cost and the slowness are STATED to the reader,
 * rather than only that a button exists.
 */
export const READ_COST_TITLE =
  'Runs the measured dependency read: Bedrock agent configs, knowledge base configs, ' +
  'application inference profiles, a 720 hour invocation log query and a paginated ' +
  'execution role walk across the fleet. Measured 2026-11-10 at 12 seconds against a warm ' +
  'server cache and about 213 seconds cold, and it bills a log query on every run, so it ' +
  'runs when you ask for it rather than when this window opens. It reads only; nothing is ' +
  'written.';

/** Which drawn layer a read failure would silently turn into a zero. */
export type DependencyLayer = 'model-list' | 'declared' | 'observed' | 'use-case';

export interface DependencyReadFlag {
  /** The response field. Every one of these is independent of the other eight. */
  key: keyof AwsModelDependenciesResponse;
  layer: DependencyLayer;
  label: string;
  /**
   * What the failure MEANS, phrased so it cannot be read as a measured zero. This is the
   * whole point of the table: a failed knowledge-base read that renders as "no knowledge
   * base depends on this model" is the difference between safe to retire and do not touch.
   */
  absence: string;
}

/**
 * NINE INDEPENDENT READS, NINE INDEPENDENT DEGRADES.
 *
 * NOT eight. The brief that commissioned this file said eight twice and then listed nine,
 * and nine is right: verified against `AwsModelDependenciesResponse` in `api/client.ts`,
 * against `backend/src/models/govern_model_dependencies.py`, and against the live payload
 * (all nine present and true on 2026-11-10). The gate parses the nine names back out of
 * the client type rather than trusting this list, because a hand-kept list of a response's
 * own fields is the exact shape CLAUDE.md records as "not a gate".
 *
 * Any one can be false while the other eight answer, which is why there is no single
 * `live` check anywhere near the layers below.
 */
export const DEPENDENCY_READ_FLAGS: DependencyReadFlag[] = [
  {
    key: 'population_measured',
    layer: 'model-list',
    label: 'Model onboarding record',
    absence:
      'The model list did not answer, so these rows cover only models that some edge named. ' +
      'A model missing from the list is not a model without dependents.',
  },
  {
    key: 'classic_agents_measured',
    layer: 'declared',
    label: 'Bedrock agent configuration (GetAgent)',
    absence:
      'Agent configuration was not read, so a declared agent edge is MISSING rather than ' +
      'absent. An empty declared column does not mean no agent names this model.',
  },
  {
    key: 'knowledge_bases_measured',
    layer: 'declared',
    label: 'Knowledge base configuration (GetKnowledgeBase)',
    absence:
      'Knowledge base configuration was not read, so a declared embedding-model edge is ' +
      'MISSING rather than absent. This is the difference between safe to retire and do ' +
      'not touch.',
  },
  {
    key: 'profiles_measured',
    layer: 'declared',
    label: "Application inference profiles (ListInferenceProfiles typeEquals='APPLICATION')",
    absence:
      'Inference profiles were not enumerated, so a declared profile edge is MISSING ' +
      'rather than absent.',
  },
  {
    key: 'observed_measured',
    layer: 'observed',
    label: 'Invocation log join (Logs Insights)',
    absence:
      'The invocation log join did not answer, so every observed column is empty FOR WANT ' +
      'OF A READ. Traffic on this model is unknown, not zero.',
  },
  {
    key: 'fleet_measured',
    layer: 'observed',
    label: 'Fleet walk',
    absence:
      'The fleet walk did not answer, so there is no agent denominator and no count can be ' +
      'stated as N of M.',
  },
  {
    key: 'fleet_roles_measured',
    layer: 'observed',
    label: 'Execution role resolution',
    absence:
      'Execution roles were not resolved, so an observed edge cannot be attributed to an ' +
      'agent at all and neither the certain nor the unnarrowed count can be published.',
  },
  {
    key: 'workloads_measured',
    layer: 'use-case',
    label: 'Use case tag read (ava:use-case-id)',
    absence:
      'The tag read did not answer, so which agents carry a use case tag is unknown and an ' +
      'empty use case row is not evidence that none is tagged.',
  },
  {
    key: 'workload_registry_measured',
    layer: 'use-case',
    label: 'Prioritization registry',
    absence:
      'The registry did not answer, so a use case has neither a name nor an owner here, and ' +
      'no tag may be called dangling.',
  },
];

/** The nine keys, as the component sees them. Pinned by the gate against the client type. */
export const DEPENDENCY_READ_FLAG_KEYS: string[] = DEPENDENCY_READ_FLAGS.map(f => String(f.key));

/**
 * Every read that did NOT answer. Compared `=== false`, never by truthiness: an absent
 * field must not read as a failed read, and a failed read must not read as an absent field.
 */
export function unreadDependencyLayers(
  resp: AwsModelDependenciesResponse,
): DependencyReadFlag[] {
  return DEPENDENCY_READ_FLAGS.filter(f => resp[f.key] === false);
}

/** The unread reads that bear on ONE drawn layer. Rendered beside that layer, not globally. */
export function blindLayerReads(
  resp: AwsModelDependenciesResponse,
  layer: DependencyLayer,
): DependencyReadFlag[] {
  return unreadDependencyLayers(resp).filter(f => f.layer === layer);
}

/**
 * THE NODE LAYER IS BADGED PER VIEW NOW. ITS BADGE USED TO BE UNGATED.
 *
 * The badge row labelled "Model / use-case / data layer" rendered a `MockDataBadge`
 * unconditionally. That row lives in the HEADER, which is outside every `measuredView`
 * conditional in the file, so in the measured view it told a reader that the model node and
 * the use case nodes in front of them came from `mockData.ts`. All three of its limbs are
 * false there, and each for its own reason:
 *
 *   model        the drawn node is `depRow`, a row the dependency read returned.
 *   use case     the drawn nodes are `depRow.workloads`, from the tag read and the registry.
 *   data lineage not drawn AT ALL. The measured arm of the graph builder returns before the
 *                seeded layers are reached, so there is no data source node to badge.
 *
 * This is the same defect the file already fixed twice in the opposite direction: the "edges
 * are illustrative" claim is gated to the catalog view because it goes FALSE over measured
 * edges, and the three guardrail notices are gated on `!measuredView` for the same reason.
 * The seeded node-layer badge was the one disclosure in that row with nothing gating it, and
 * it was understating rather than overstating, which is why it survived two passes that were
 * looking for green badges over seeded data.
 *
 * THE SEEDED ARM IS RETURNED AS `null` AND RENDERED VERBATIM. The catalog view's badge text
 * is unchanged, because it is still exactly true of the catalog view: those nodes really are
 * `MODELS` + `MODEL_DETAILS`. Wiring one view does not clear a disclosure that still holds in
 * the other.
 *
 * WHY THE CATALOG VIEW'S MODEL BAND IS STILL SEEDED, measured rather than assumed. Every edge
 * in the catalog graph terminates on a seeded model node: `feeds` is keyed on
 * `MODEL_DETAILS[model.id]`, `uses` on `MODEL_DETAILS[model.id].useCasesList`, and the
 * illustrative `protects` edges on `modelsToShow.slice(0, 3)`. Probed against
 * `GET /api/v1/govern/models/catalog` on 2026-11-12 (HTTP 200, 126 models, 118 ACTIVE,
 * 8 LEGACY, `live: true`): the intersection of the five seeded ids and the 126 live
 * `model_id`s is EMPTY, so a live band detaches every edge, and the display-name join that
 * would reattach them is one-to-many (`Nova Pro` and `Nova Lite` each resolve to 3 model ids;
 * 9 of 114 distinct catalog names map to more than one id). A band of live models with no
 * edges is not a dependency graph, and it is already built properly as the measured view.
 */
export type NodeLayerProvenance = {
  /**
   * The payload's OWN flag, never asserted here. `LiveDataBadge live={false}` renders as the
   * Demo badge, so a payload that denies liveness degrades this badge instead of greening it.
   */
  live: boolean;
  label: string;
  source: string;
  detail: string;
  /** The drawn layers this badge speaks for. `blind` is derived from exactly these. */
  layers: DependencyLayer[];
  /**
   * The reads behind those layers that did NOT answer, rendered BESIDE the live badge. A
   * measured model node must not let an empty use case band read as a measured zero, which
   * is the same per-layer rule the nine-read table exists for.
   */
  blind: DependencyReadFlag[];
};

/** The badge for the node layer, or `null` when the drawn nodes are the seeded catalog. */
export function nodeLayerProvenance(
  measuredView: boolean,
  resp: AwsModelDependenciesResponse | null,
): NodeLayerProvenance | null {
  if (!measuredView || resp === null) return null;
  const layers: DependencyLayer[] = ['model-list', 'use-case'];
  return {
    live: resp.live === true,
    label: 'Model / use-case layer',
    source: resp.source,
    detail:
      'The model node and the use case nodes drawn here came from the dependency read, not ' +
      'from the seeded catalog. The data input lineage is not in this read and no data source ' +
      'node is drawn in this view, so this badge covers two of the three layers the catalog ' +
      'view badges together.',
    layers,
    blind: layers.flatMap(layer => blindLayerReads(resp, layer)),
  };
}

/**
 * DECLARED AND OBSERVED, AS TWO ANSWERS TO TWO QUESTIONS.
 *
 * There is deliberately no total. `declared_count` is what configuration claims and
 * survives a quiet period; `observed_count` is what traffic showed inside the window and
 * goes stale. One "dependencies: N" figure makes a config fact and a log inference
 * indistinguishable, which is the first thing an auditor asks to separate.
 */
export interface DependencyColumns {
  declaredText: string;
  observedText: string;
  declaredMeasured: boolean;
  observedMeasured: boolean;
  /** Present only when the reads that would contradict it ANSWERED. */
  finding: string | null;
  declaredTitle: string;
  observedTitle: string;
}

export function dependencyColumns(
  row: AwsModelDependencyRow,
  resp: AwsModelDependenciesResponse,
): DependencyColumns {
  const declaredBlind = blindLayerReads(resp, 'declared');
  const observedBlind = blindLayerReads(resp, 'observed');
  const declaredMeasured = declaredBlind.length === 0;
  const observedMeasured = resp.observed_measured === true;

  const declaredText = declaredMeasured
    ? `${row.declared_count} declared`
    : `${row.declared_count} declared, a floor`;
  const observedText = observedMeasured
    ? `${row.observed_count} observed`
    : `observed ${DEP_NOT_MEASURED}`;

  let finding: string | null = null;
  if (observedMeasured && declaredMeasured) {
    if (row.observed_count > 0 && row.declared_count === 0) {
      finding = 'In use and undocumented: traffic names this model and no configuration does';
    } else if (row.declared_count > 0 && row.observed_count === 0) {
      finding = 'Configured and unused: configuration names this model and no traffic did';
    }
  }

  return {
    declaredText,
    observedText,
    declaredMeasured,
    observedMeasured,
    finding,
    declaredTitle: declaredMeasured
      ? 'Named in a configuration field that was read, so it holds whether or not the model ' +
        'has run. All three configuration reads answered.'
      : `A floor, not a count. ${declaredBlind.map(f => f.absence).join(' ')}`,
    observedTitle: observedMeasured
      ? `Seen in the invocation log inside the query window. Real use, but it goes stale and ` +
        `the principal it names is an IAM role rather than one agent.`
      : `${observedBlind.map(f => f.absence).join(' ')}`,
  };
}

/**
 * THE AMBIGUOUS COUNT IS PUBLISHED BESIDE THE CERTAIN ONE, NEVER FOLDED INTO IT.
 *
 * The live payload's own note says six agents sit behind an execution role shared by
 * several fleet agents, so attribution to an individual agent is impossible for those.
 * Including them in the certain count fabricates dependencies; excluding them silently
 * leaves their models looking retirement-safe. Both are wrong, so both numbers render.
 */
export interface AmbiguityLine {
  certainText: string;
  ambiguousText: string;
  ambiguous: number;
  /** null = the fleet walk did not answer, so there is no denominator to state. */
  fleetTotal: number | null;
  certainTitle: string;
  ambiguousTitle: string;
}

export function ambiguityLine(
  row: AwsModelDependencyRow,
  resp: AwsModelDependenciesResponse,
): AmbiguityLine {
  const fleetTotal =
    resp.fleet_measured === true && isMeasured(resp.coverage?.fleet_agents_total)
      ? (resp.coverage.fleet_agents_total as number)
      : null;
  const denominator =
    fleetTotal === null ? `of a fleet total that is ${DEP_NOT_MEASURED}` : `of ${fleetTotal} fleet agents`;
  const rolesResolved = resp.fleet_roles_measured === true;

  if (!rolesResolved) {
    const why =
      'Execution roles were not resolved, so no observed edge can be attributed to an agent. ' +
      'Neither the certain nor the unnarrowed count exists to publish.';
    return {
      certainText: `agents named ${DEP_NOT_MEASURED}`,
      ambiguousText: `cannot be narrowed ${DEP_NOT_MEASURED}`,
      ambiguous: row.agents_ambiguous,
      fleetTotal,
      certainTitle: why,
      ambiguousTitle: why,
    };
  }

  return {
    certainText: `${row.agents_unique} ${denominator} named with certainty`,
    ambiguousText: `${row.agents_ambiguous} ${denominator} cannot be narrowed to one agent`,
    ambiguous: row.agents_ambiguous,
    fleetTotal,
    certainTitle:
      'The invocation log identified exactly one fleet agent behind the execution role, so ' +
      'this attribution is certain.',
    ambiguousTitle:
      'These agents share an execution role with other fleet agents, so the log cannot say ' +
      'which of them called the model. Every candidate is listed on the node and none is ' +
      'chosen: naming one would invent a dependency and leave its co-occupants looking ' +
      'safe to retire. This count is a disclosure, not a remainder to ignore.',
  };
}

/** What the traffic half of this surface is actually bounded by. Never body copy. */
export function observedWindowTitle(resp: AwsModelDependenciesResponse): string {
  const window = isMeasured(resp.window_hours)
    ? `the last ${resp.window_hours} hours (${Math.round((resp.window_hours as number) / 24)} days)`
    : `a window that was not published`;
  const region = resp.region ? resp.region : `a region that was not published`;
  const listed =
    resp.population_measured === true
      ? `${resp.rows.length} models were read from the model onboarding record`
      : `${resp.rows.length} models are listed, covering only models that an edge named`;
  return (
    `Observed edges cover ${window} in ${region}, single region on purpose because an IAM ` +
    `role is global and a cross-region union would attribute one region's traffic to ` +
    `another region's agents. ${listed}.`
  );
}

/** "N of M drawn", or null when nothing was cut. A drawn count is never the measurement. */
export function bandTruncation(drawn: number, total: number): string | null {
  if (drawn >= total) return null;
  return `${drawn} of ${total} drawn`;
}

type NodeType =
  | 'model'
  | 'use-case'
  | 'guardrail'
  | 'data-source'
  | 'deployment'
  | 'declared-dependent'
  | 'observed-dependent';

/**
 * Where a node came from. `seeded` is the mockData catalog, `measured` is a live read.
 * Carried on every node so the renderer cannot forget to distinguish them.
 */
type NodeProvenance = 'seeded' | 'measured';

interface GraphNode {
  id: string;
  type: NodeType;
  label: string;
  sublabel?: string;
  tier?: string;
  status?: string;
  provenance: NodeProvenance;
  /** WHICH API and field, or WHICH query over WHICH window. Measured nodes only. */
  method?: string;
  /** The attribution verdict for an observed node, already degraded where uncertain. */
  attribution?: string;
  /** Every fleet agent that could be behind an observed edge. Never narrowed to one. */
  candidates?: string[];
  ambiguous?: boolean;
  x: number;
  y: number;
}

/**
 * Band caps. A cap means the DRAWN count is not the measurement, so every capped band
 * renders "N of M drawn" from `bandTruncation` rather than letting the drawn number stand
 * in for the measured one.
 */
const DECLARED_BAND_CAP = 6;
const OBSERVED_BAND_CAP = 6;
const USE_CASE_BAND_CAP = 5;

interface GraphEdge {
  from: string;
  to: string;
  label?: string;
  /**
   * `declared` and `observed` are SEPARATE edge types with separate colours and separate
   * legend rows. Collapsing them into one "depends" is the mutation this file's gate kills
   * first: it would make a configuration field and a stale log join the same line.
   */
  type: 'depends' | 'protects' | 'feeds' | 'uses' | 'declared' | 'observed';
}

const nodeColors: Record<NodeType, { bg: string; border: string; text: string; stroke: string }> = {
  // `stroke` is a real hex because an SVG `stroke` attribute cannot take a Tailwind class.
  // The previous code passed `colors.border.replace('border-', '')` — the literal string
  // `blue-400` — which is not a colour, so the attribute was discarded and a selected or
  // highlighted node got no visible outline at all.
  model: { bg: 'bg-blue-50', border: 'border-blue-400', text: 'text-blue-700', stroke: '#60a5fa' },
  'use-case': { bg: 'bg-violet-50', border: 'border-violet-400', text: 'text-violet-700', stroke: '#a78bfa' },
  guardrail: { bg: 'bg-emerald-50', border: 'border-emerald-400', text: 'text-emerald-700', stroke: '#34d399' },
  'data-source': { bg: 'bg-amber-50', border: 'border-amber-400', text: 'text-amber-700', stroke: '#fbbf24' },
  deployment: { bg: 'bg-rose-50', border: 'border-rose-400', text: 'text-rose-700', stroke: '#fb7185' },
  // Two colours because they are two different claims, matching the sky/fuchsia split the
  // edge legend uses. A reader must never have to guess which kind of edge they are seeing.
  'declared-dependent': { bg: 'bg-sky-50', border: 'border-sky-400', text: 'text-sky-700', stroke: '#38bdf8' },
  'observed-dependent': { bg: 'bg-fuchsia-50', border: 'border-fuchsia-400', text: 'text-fuchsia-700', stroke: '#e879f9' },
};

/**
 * The house chip. A sentence relocated off this surface lands in the `title=` of one of
 * these, which keeps its NUMBER on screen and its METHOD one hover away — the same shape
 * `drift/ModelDriftPanel.tsx` and `dossier/ModelList.tsx` use.
 */
const CHIP = 'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]';

const nodeIcons: Record<NodeType, IconName> = {
  model: 'cpu-chip',
  'use-case': 'clipboard-list',
  guardrail: 'shield-check',
  'data-source': 'circle-stack',
  deployment: 'rocket-launch',
  'declared-dependent': 'document-text',
  'observed-dependent': 'signal',
};

export default function ModelDependencyGraph({ isOpen, onClose }: Props) {
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'all' | 'model' | 'use-case'>('all');
  const [highlightedModel, setHighlightedModel] = useState<string | null>(null);

  // ── THE 12s READ, AND WHY IT IS NOT A `useEffect` ───────────────────────────────────
  // There is no effect that fetches. `depData` only ever becomes non-null through
  // `readDependencies`, which is only ever called by the button's `onClick`. Opening this
  // window costs nothing; asking for the measurement costs 12s warm and bills a log query.
  const [depData, setDepData] = useState<AwsModelDependenciesResponse | null>(null);
  const [depLoading, setDepLoading] = useState(false);
  const [depError, setDepError] = useState<string | null>(null);
  const [depModelId, setDepModelId] = useState<string | null>(null);
  const [graphView, setGraphView] = useState<'catalog' | 'measured'>('catalog');

  const readDependencies = useCallback(() => {
    setDepLoading(true);
    setDepError(null);
    governModelDependenciesApi
      .get()
      .then(resp => {
        setDepData(resp);
        setDepModelId(prev => prev ?? defaultSelectedModelId(resp.rows));
        setGraphView('measured');
        setSelectedNode(null);
      })
      .catch(e =>
        setDepError(e instanceof Error ? e.message : 'The dependency read did not answer'),
      )
      .finally(() => setDepLoading(false));
  }, []);

  const depRow: AwsModelDependencyRow | null = useMemo(() => {
    if (!depData || depModelId === null) return null;
    return depData.rows.find(r => r.model_id === depModelId) ?? null;
  }, [depData, depModelId]);

  /**
   * Measured mode requires a payload AND a row to draw. An error, a pending read, or a
   * payload whose model list is empty never flips the view, because the alternative is the
   * seeded catalog graph rendering silently underneath the measured notices: the reader
   * would be looking at seeded nodes while the header said the read answered.
   */
  const measuredView = graphView === 'measured' && depData !== null && depRow !== null;
  /** The payload answered but named no model this surface can open. Its own arm, not silence. */
  const measuredButEmpty = graphView === 'measured' && depData !== null && depRow === null;

  /**
   * Which badge the node layer gets. `null` means the drawn nodes are the seeded catalog, so
   * the header keeps the Demo badge it always had. Gated on `measuredView` rather than on
   * `depData`, because a payload that arrived while the reader is on the seeded catalog view
   * does not make the seeded nodes measured.
   */
  const nodeLayer = nodeLayerProvenance(measuredView, depData);

  const depRowsRanked = useMemo(
    () => (depData ? rowsWithEdges(depData.rows) : []),
    [depData],
  );

  const { guardrails, sourceLiveness } = useGovernanceAggregator();

  // The guardrail layer's own outcome — never a sibling payload's flag, and never
  // `guardrails.length > 0`, which is the test that cannot see the difference between a
  // measured zero and a rejected read.
  const guardrailSource = sourceLiveness.sources.guardrails;
  const guardrailState = sourceRenderState(guardrailSource);
  /** `null` = not measured (pending, skipped or rejected). `0` = measured and empty. */
  const measuredGuardrailCount = measuredCount(guardrailSource, guardrails);

  // Build graph data.
  //
  // TWO GRAPHS, ONE AT A TIME, NEVER MIXED. The catalog graph is the seeded
  // model/use-case/data-input topology plus the live guardrail layer. The measured graph
  // is drawn only from `/govern/model-dependencies` and contains ZERO illustrative edges:
  // every line in it is either a configuration field that was read or a log row that was
  // joined. Nothing is substituted for a layer that did not answer, in either graph.
  const { nodes, edges, bands } = useMemo(() => {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];

    // Compact layout - centered around origin
    const dataSourceY = 20;
    const modelY = 120;
    const useCaseY = 220;
    const guardrailY = 320;
    const spacing = 130;

    // Only show first 5 models to keep graph manageable
    const modelsToShow = MODELS.slice(0, 5);
    const startX = 50;

    // ── THE MEASURED GRAPH ────────────────────────────────────────────────────────────
    //
    // Two bands, because declared and observed are two different questions. A declared
    // dependent is a configuration field that named the model; an observed dependent is an
    // execution ROLE the invocation log recorded. They are never merged into one band, one
    // colour, or one count.
    if (measuredView && depData && depRow) {
      const declaredAll = depRow.declared_edges;
      const observedAll = depRow.observed_edges;
      const declaredDrawn = declaredAll.slice(0, DECLARED_BAND_CAP);
      const observedDrawn = observedAll.slice(0, OBSERVED_BAND_CAP);
      const workloadsDrawn = depRow.workloads.slice(0, USE_CASE_BAND_CAP);

      const modelNodeId = `measured-model-${depRow.model_id}`;
      nodes.push({
        id: modelNodeId,
        type: 'model',
        label: depRow.display_name || depRow.model_id,
        sublabel: depRow.model_id,
        provenance: 'measured',
        x: startX + 2 * spacing,
        y: modelY,
      });

      declaredDrawn.forEach((edge, i) => {
        const id = `declared-${i}-${edge.dependent_id}`;
        nodes.push({
          id,
          type: 'declared-dependent',
          label: edge.dependent_name || edge.dependent_id,
          sublabel: dependentKindLabel(edge.dependent_kind),
          provenance: 'measured',
          method: edge.method,
          x: startX + i * spacing,
          y: dataSourceY,
        });
        edges.push({ from: id, to: modelNodeId, type: 'declared' });
      });

      observedDrawn.forEach((edge, i) => {
        const id = `observed-${i}-${edge.dependent_id}`;
        const attribution = edgeAttribution(edge);
        nodes.push({
          id,
          type: 'observed-dependent',
          label: edge.dependent_name || edge.dependent_id,
          sublabel: dependentKindLabel(edge.dependent_kind),
          provenance: 'measured',
          method: edge.method,
          attribution: attribution.label,
          // EVERY candidate, in payload order. `candidates[0]` is the one index that must
          // never be taken: it fabricates a dependency and leaves the co-occupants of the
          // shared role looking safe to retire.
          candidates: attribution.candidates,
          ambiguous: attribution.ambiguous,
          x: startX + i * spacing,
          y: useCaseY,
        });
        edges.push({ from: id, to: modelNodeId, type: 'observed' });
      });

      workloadsDrawn.forEach((wl, i) => {
        const resolved = workloadLabel(wl);
        nodes.push({
          id: `measured-uc-${wl.use_case_id}`,
          type: 'use-case',
          label: resolved.text,
          sublabel: resolved.detail,
          provenance: 'measured',
          method: resolved.detail,
          x: startX + i * spacing,
          y: guardrailY,
        });
        edges.push({ from: modelNodeId, to: `measured-uc-${wl.use_case_id}`, type: 'uses' });
      });

      return {
        nodes,
        edges,
        bands: {
          declared: bandTruncation(declaredDrawn.length, declaredAll.length),
          observed: bandTruncation(observedDrawn.length, observedAll.length),
          useCase: bandTruncation(workloadsDrawn.length, depRow.workloads.length),
        },
      };
    }

    // Add models
    modelsToShow.forEach((model, i) => {
      const detail = MODEL_DETAILS[model.id];
      nodes.push({
        id: `model-${model.id}`,
        type: 'model',
        label: model.name,
        sublabel: model.provider,
        tier: model.tier,
        status: model.status,
        // mockData.ts MODELS — a seeded catalog, not the customer's model inventory.
        provenance: 'seeded',
        x: startX + i * spacing,
        y: modelY,
      });

      // Add one data source per model (simplified)
      if (detail?.osfiInventory?.dataInputs?.[0]) {
        const input = detail.osfiInventory.dataInputs[0];
        const dsId = `ds-${model.id}`;
        nodes.push({
          id: dsId,
          type: 'data-source',
          label: input.split(' ')[0],
          sublabel: input.length > 20 ? input.substring(0, 20) + '...' : input,
          // MODEL_DETAILS.osfiInventory.dataInputs — seeded lineage.
          provenance: 'seeded',
          x: startX + i * spacing,
          y: dataSourceY,
        });
        edges.push({ from: dsId, to: `model-${model.id}`, type: 'feeds' });
      }
    });

    // Add use cases from model details (limit to 5 for visibility)
    const useCasesFromModels: { name: string; owner: string; modelId: string }[] = [];
    modelsToShow.forEach(model => {
      const detail = MODEL_DETAILS[model.id];
      detail?.useCasesList?.slice(0, 2).forEach(uc => {
        useCasesFromModels.push({ name: uc.name, owner: uc.owner, modelId: model.id });
      });
    });

    // Dedupe and position use cases (max 5)
    const uniqueUseCases = Array.from(new Map(useCasesFromModels.map(uc => [uc.name, uc])).values()).slice(0, 5);
    uniqueUseCases.forEach((uc, i) => {
      const ucId = `uc-${uc.name.replace(/\s+/g, '-').toLowerCase()}`;
      nodes.push({
        id: ucId,
        type: 'use-case',
        label: uc.name.length > 18 ? uc.name.substring(0, 18) + '...' : uc.name,
        sublabel: uc.owner,
        // MODEL_DETAILS.useCasesList — seeded, NOT the Plan prioritization table.
        provenance: 'seeded',
        x: startX + i * spacing,
        y: useCaseY,
      });

      // Find which models this use case uses
      useCasesFromModels.filter(u => u.name === uc.name).forEach(u => {
        if (modelsToShow.find(m => m.id === u.modelId)) {
          edges.push({ from: `model-${u.modelId}`, to: ucId, type: 'uses' });
        }
      });
    });

    // Add guardrails (max 4) — ONLY when the guardrail read is a measurement.
    //
    // There is deliberately no `else` branch. A guardrail layer that did not answer
    // draws nothing and says so in the notice below the controls; the three hardcoded
    // `status: 'active'` placeholders that used to land here are gone. A measured zero
    // also draws nothing, and is reported as a measured zero rather than as silence.
    const guardrailsToShow = guardrailState === 'measured' ? guardrails.slice(0, 4) : [];

    guardrailsToShow.forEach((g, i) => {
      const gId = `guardrail-${g.template_id}`;
      nodes.push({
        id: gId,
        type: 'guardrail',
        label: g.name,
        sublabel: g.status,
        status: g.status,
        // The only measured layer in this graph.
        provenance: 'measured',
        x: startX + 30 + i * spacing,
        y: guardrailY,
      });

      // ILLUSTRATIVE TOPOLOGY, not an attachment record. Every guardrail is wired to the
      // first three CATALOG models because the layout wants a protects layer; AVA holds no
      // guardrail-to-model attachment table, so these three edges per guardrail are an
      // invented relationship between a measured node and a seeded one. Disclosed on the
      // "Relationship Types" legend rather than left for the reader to assume.
      modelsToShow.slice(0, 3).forEach(model => {
        edges.push({ from: gId, to: `model-${model.id}`, type: 'protects' });
      });
    });

    // The catalog graph has no capped measured band, so there is nothing to disclose here.
    return { nodes, edges, bands: { declared: null, observed: null, useCase: null } };
  }, [guardrails, guardrailState, measuredView, depData, depRow]);

  // Filter nodes based on view mode and highlight
  const filteredNodes = useMemo(() => {
    // The measured graph is already scoped to one model; the catalog view modes name
    // catalog layers and must not be applied to it.
    if (measuredView) return nodes;
    if (viewMode === 'all' && !highlightedModel) return nodes;

    if (highlightedModel) {
      const connectedIds = new Set<string>([`model-${highlightedModel}`]);
      edges.forEach(edge => {
        if (edge.from === `model-${highlightedModel}`) connectedIds.add(edge.to);
        if (edge.to === `model-${highlightedModel}`) connectedIds.add(edge.from);
      });
      return nodes.filter(n => connectedIds.has(n.id));
    }

    if (viewMode === 'model') return nodes.filter(n => n.type === 'model' || n.type === 'data-source');
    if (viewMode === 'use-case') return nodes.filter(n => n.type === 'use-case' || n.type === 'model');

    return nodes;
  }, [nodes, edges, viewMode, highlightedModel, measuredView]);

  const filteredEdges = useMemo(() => {
    const nodeIds = new Set(filteredNodes.map(n => n.id));
    return edges.filter(e => nodeIds.has(e.from) && nodeIds.has(e.to));
  }, [edges, filteredNodes]);

  // Impact analysis for selected node
  const impactAnalysis = useMemo(() => {
    if (!selectedNode) return null;

    const node = nodes.find(n => n.id === selectedNode);
    if (!node) return null;

    const upstream: GraphNode[] = [];
    const downstream: GraphNode[] = [];

    edges.forEach(edge => {
      if (edge.to === selectedNode) {
        const fromNode = nodes.find(n => n.id === edge.from);
        if (fromNode) upstream.push(fromNode);
      }
      if (edge.from === selectedNode) {
        const toNode = nodes.find(n => n.id === edge.to);
        if (toNode) downstream.push(toNode);
      }
    });

    return { node, upstream, downstream };
  }, [selectedNode, nodes, edges]);

  // Close the modal on Escape while it is open
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  // How many guardrail nodes the layout actually drew (capped at 4 by the slice above).
  const drawnGuardrailNodes = nodes.filter(n => n.type === 'guardrail').length;

  // Calculate SVG viewBox based on filtered nodes to fit content
  const displayNodes = filteredNodes.length > 0 ? filteredNodes : nodes;
  const padding = 40;
  const minX = Math.min(...displayNodes.map(n => n.x)) - padding;
  const maxX = Math.max(...displayNodes.map(n => n.x)) + 140 + padding;
  const minY = Math.min(...displayNodes.map(n => n.y)) - padding;
  const maxY = Math.max(...displayNodes.map(n => n.y)) + 60 + padding;
  const viewWidth = maxX - minX;
  const viewHeight = maxY - minY;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm">
      <div className="bg-white rounded-2xl shadow-2xl w-[95vw] max-w-6xl h-[85vh] overflow-hidden flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between bg-gradient-to-r from-indigo-50 to-blue-50">
          <div>
            {/* The subtitle qualifies the title and says nothing the two badge rows below
                do not, so it is a `title=` rather than a second line of header. */}
            <h2
              className="text-xl font-semibold text-slate-900 cursor-help"
              title="Visualize relationships between models, use cases, guardrails, and data."
            >
              Model Dependency Graph
            </h2>
            {/* Three layers, three badges. The catalog layer is seeded and always was; the
                guardrail layer gets ITS OWN source's outcome; the measured dependency read
                gets a third, and it is NOT read until asked for, which is a fourth state
                that neither a Live nor a Demo badge can express. */}
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <span className="text-[10px] text-slate-500">Measured dependency layer</span>
              {depLoading || depData ? (
                <ProvenanceBadge
                  loading={depLoading && !depData}
                  live={depData?.live === true}
                  source={depData?.source ?? DEP_ENDPOINT}
                  detail={depData?.note ?? depData?.source}
                  integration={depData?.source ?? DEP_ENDPOINT}
                />
              ) : (
                <NotMeasuredChip
                  title={`${DEP_ENDPOINT} has not been read. Not yet asked for is not zero and it is not seeded either. ${READ_COST_TITLE}`}
                />
              )}
              <span className="text-[10px] text-slate-400">·</span>
              {/* THE NODE LAYER, BADGED PER VIEW. The seeded arm is verbatim what this row
                  always said, because it is still true of the catalog view. The measured arm
                  exists because that text was FALSE on all three of its limbs in the measured
                  view, where the model node and the use case nodes come from the read and the
                  data lineage is not drawn at all. See `nodeLayerProvenance`. */}
              {nodeLayer === null ? (
                <>
                  <span className="text-[10px] text-slate-500">Model / use-case / data layer</span>
                  <MockDataBadge integration="Model catalog, use-case list and data lineage (mockData.ts MODELS + MODEL_DETAILS)" />
                </>
              ) : (
                <>
                  <span className="text-[10px] text-slate-500">{nodeLayer.label}</span>
                  <LiveDataBadge
                    live={nodeLayer.live}
                    source={nodeLayer.source}
                    detail={nodeLayer.detail}
                  />
                  {/* One chip per unread read on the two layers this badge speaks for. A live
                      model node may not make an empty use case band read as a measured zero. */}
                  {nodeLayer.blind.map(flag => (
                    <NotMeasuredChip key={String(flag.key)} title={`${flag.label}: ${flag.absence}`} />
                  ))}
                </>
              )}
              <span className="text-[10px] text-slate-400">·</span>
              <span className="text-[10px] text-slate-500">Guardrail layer</span>
              {/* GATED ON THE VIEW, 2026-11-12. Every arm below used to render in BOTH views,
                  so the measured view showed "Guardrail layer · Live" while the graph in
                  front of the reader contained ZERO guardrail nodes.
                  Verified in this file rather than assumed: the measured branch of the graph
                  `useMemo` returns at the `bands:` object above, BEFORE the
                  `guardrailsToShow` block — so guardrail nodes are only ever added on the
                  catalog path.
                  THE BADGE WAS NOT LYING ABOUT THE DATA, which is why this is subtle and
                  why it survived: the guardrail READ is genuinely live and measured, and the
                  count in its tooltip is real. What was false was the IMPLICATION that the
                  layer is present in the graph being displayed. A provenance badge inherits
                  the reader's assumption that it describes what is on screen, so a true
                  statement about an off-screen layer still misinforms.
                  The measured view now says the layer is not drawn here and where it IS
                  drawn, rather than badging a layer it does not render. */}
              {measuredView ? (
                <NotMeasuredChip
                  title={
                    'Not drawn in this view. The measured graph is built from the dependency '
                    + `read's declared and observed edges; guardrail nodes are only placed on `
                    + 'the catalog view, where their attachment to models is an invented '
                    + `topology rather than a record. The guardrail read itself ${
                      guardrailState === 'measured'
                        ? `DID answer with ${measuredGuardrailCount} guardrail(s)`
                        : 'is ' + guardrailState
                    } — switch to the catalog view to see that layer.`
                  }
                />
              ) : (
                <>
                  {guardrailState === 'pending' && <PendingDataBadge api={guardrailSource.endpoint} />}
                  {guardrailState === 'measured' && (
                    <LiveDataBadge
                      source="Bedrock guardrails"
                      detail={`${guardrailSource.endpoint} answered with ${measuredGuardrailCount} guardrail(s)`}
                    />
                  )}
                  {guardrailState === 'seeded' && <MockDataBadge integration={guardrailSource.label} />}
                  {guardrailState === 'unmeasured' && (
                    <NotMeasuredChip
                      title={`${guardrailSource.endpoint} did not answer${
                        guardrailSource.error ? `: ${guardrailSource.error}` : ''
                      }. No guardrail nodes are drawn, which is not evidence that none exist.`}
                    />
                  )}
                </>
              )}
            </div>
          </div>
          <button onClick={onClose} className="p-2 hover:bg-slate-100 rounded-lg transition-colors" aria-label="Close">
            <svg className="w-5 h-5 text-slate-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* ── THE EXPLICIT ACTION ──────────────────────────────────────────────────────
            The 12s read lives here and NOWHERE ELSE. No effect in this file fetches it, so
            opening the window, switching the view, or picking a model costs no network
            call. The cost and the reason are in the button's own `title=`. */}
        <div className="px-6 py-3 border-b border-slate-100 bg-white flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={readDependencies}
              disabled={depLoading}
              title={READ_COST_TITLE}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 text-white text-xs font-medium rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors"
            >
              <Icon name={depData ? 'arrow-path' : 'play'} className="w-3.5 h-3.5" />
              {depLoading
                ? 'Reading the account, about 12 seconds'
                : depData
                  ? 'Read it again'
                  : 'Read measured dependencies'}
            </button>
            <span className="text-[11px] text-slate-500 cursor-help" title={READ_COST_TITLE}>
              Slow and billed, so it runs on request
            </span>
            {depLoading && <PendingDataBadge api={DEP_ENDPOINT} />}

            {depData && (
              <>
                <div className="h-4 border-l border-slate-200" />
                <div className="flex gap-1">
                  {([
                    { id: 'measured', label: 'Measured dependencies' },
                    { id: 'catalog', label: 'Seeded catalog' },
                  ] as const).map(v => (
                    <button
                      key={v.id}
                      onClick={() => { setGraphView(v.id); setSelectedNode(null); }}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${
                        graphView === v.id
                          ? 'bg-indigo-600 text-white'
                          : 'bg-white border border-slate-200 text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      {v.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>

          {depError && (
            <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-1.5 text-[11px] text-slate-700">
              <strong>The dependency read did not answer.</strong>{' '}
              <span className="font-mono">{depError}</span>{' '}
              The graph below is the seeded catalog and is badged as such. A failed read is
              not an empty dependency list.
            </div>
          )}
        </div>

        {/* Controls */}
        <div className="px-6 py-3 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between">
          {measuredView && depData ? (
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-sm font-medium text-slate-700">Model:</span>
              <select
                value={depModelId ?? ''}
                onChange={e => { setDepModelId(e.target.value || null); setSelectedNode(null); }}
                aria-label="Measured model"
                className="px-3 py-1.5 border border-slate-200 rounded-lg text-xs max-w-md"
                title={observedWindowTitle(depData)}
              >
                {/* The ranked rows, PLUS the selected one when it is not among them. A
                    select whose options omit its own value renders blank while the
                    document beside it describes a model, which is a silent disagreement
                    between a control and the thing it controls. */}
                {(depRow && !depRowsRanked.some(r => r.model_id === depRow.model_id)
                  ? [depRow, ...depRowsRanked]
                  : depRowsRanked
                ).map(r => (
                  <option key={r.model_id} value={r.model_id}>
                    {r.display_name || r.model_id}
                  </option>
                ))}
              </select>
              <span
                className="text-[11px] text-slate-500 cursor-help tabular-nums"
                title={observedWindowTitle(depData)}
              >
                {depRowsRanked.length} of {depData.rows.length} models carry an edge of either kind
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-4">
              <span className="text-sm font-medium text-slate-700">View:</span>
              <div className="flex gap-1">
                {[
                  { id: 'all', label: 'All Relationships' },
                  { id: 'model', label: 'Models & Data' },
                  { id: 'use-case', label: 'Use Cases' },
                ].map(v => (
                  <button
                    key={v.id}
                    onClick={() => { setViewMode(v.id as typeof viewMode); setHighlightedModel(null); }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${
                      viewMode === v.id
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white border border-slate-200 text-slate-600 hover:border-slate-300'
                    }`}
                  >
                    {v.label}
                  </button>
                ))}
              </div>

              <div className="h-4 border-l border-slate-200" />

              <span className="text-sm font-medium text-slate-700">Highlight Model:</span>
              <select
                value={highlightedModel || ''}
                onChange={e => setHighlightedModel(e.target.value || null)}
                aria-label="Highlight model"
                className="px-3 py-1.5 border border-slate-200 rounded-lg text-xs"
              >
                <option value="">All models</option>
                {MODELS.map(m => (
                  <option key={m.id} value={m.id}>{m.name}</option>
                ))}
              </select>
            </div>
          )}

          {/* Legend */}
          <div className="flex items-center gap-3 text-xs">
            {Object.entries(nodeColors).map(([type, colors]) => (
              <span key={type} className="flex items-center gap-1">
                <span className={`w-3 h-3 rounded ${colors.bg} border ${colors.border}`} />
                <span className="text-slate-600 capitalize">{type.replace('-', ' ')}</span>
              </span>
            ))}
          </div>
        </div>

        {/* ── NINE READS, NINE NOTICES, EACH BESIDE THE LAYER IT BLINDS ────────────────
            A single `live` check over the whole payload would let a failed knowledge-base
            read render as "no knowledge base depends on this model", which is the
            difference between safe to retire and do not touch. So the unread reads are
            named, grouped by the drawn layer whose emptiness they would otherwise
            explain. */}
        {measuredButEmpty && depData && (
          <div className="px-6 py-2 bg-slate-50 border-b border-slate-200 flex items-start gap-2">
            <Icon name="information-circle" className="w-4 h-4 text-slate-500 flex-shrink-0 mt-0.5" />
            <div className="text-[11px] text-slate-600">
              <strong>The read answered and named no model this view can open.</strong>{' '}
              <code className="text-[10px] bg-slate-100 px-1 rounded">{DEP_ENDPOINT}</code>{' '}
              returned {depData.rows.length} model(s). The graph below is the seeded catalog
              and is badged as such, because drawing it under a measured header would show
              seeded nodes while the header said a read answered.
            </div>
          </div>
        )}

        {/* ── NINE READS, NINE NOTICES ─ RENDERED IN THE EMPTY CASE TOO, because an unread
            model list is the likeliest reason the list came back empty, and that is
            exactly when its absence must not read as "this account has no models". */}
        {(measuredView || measuredButEmpty) && depData && unreadDependencyLayers(depData).length > 0 && (
          <div className="px-6 py-2 bg-amber-50 border-b border-amber-200 flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="text-[11px] text-amber-800 space-y-0.5">
              <div>
                <strong>
                  {unreadDependencyLayers(depData).length} of {DEPENDENCY_READ_FLAGS.length} dependency
                  reads did not answer.
                </strong>{' '}
                Each one below makes a drawn layer empty for want of a read, which is not the
                same as empty by measurement.
              </div>
              {unreadDependencyLayers(depData).map(flag => (
                <div key={String(flag.key)} className="flex items-start gap-1.5">
                  <span className="font-medium">{flag.label}:</span>
                  <span>{flag.absence}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Guardrail-layer state, in words. Three distinct outcomes, three distinct
            notices — the whole point is that an unread layer and an empty one do not
            produce the same pixels any more. */}
        {!measuredView && guardrailState === 'unmeasured' && (
          <div className="px-6 py-2 bg-amber-50 border-b border-amber-200 flex items-start gap-2">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="text-[11px] text-amber-800">
              <strong>Guardrail layer unread.</strong>{' '}
              <code className="text-[10px] bg-amber-100 px-1 rounded">{guardrailSource.endpoint}</code>{' '}
              did not answer
              {guardrailSource.error ? <> — <span className="font-mono">{guardrailSource.error}</span></> : null}.
              No guardrail nodes are drawn and the Guardrails count reads {NOT_MEASURED}. This is not
              evidence that the account has no guardrails.
            </div>
          </div>
        )}
        {!measuredView && guardrailState === 'measured' && measuredGuardrailCount === 0 && (
          <div className="px-6 py-2 bg-slate-50 border-b border-slate-200 flex items-start gap-2">
            <Icon name="information-circle" className="w-4 h-4 text-slate-500 flex-shrink-0 mt-0.5" />
            <div className="text-[11px] text-slate-600">
              <strong>No guardrails to draw.</strong>{' '}
              <code className="text-[10px] bg-slate-100 px-1 rounded">{guardrailSource.endpoint}</code>{' '}
              answered and the account holds zero guardrails. The guardrail layer is empty by
              measurement, not by omission.
            </div>
          </div>
        )}
        {!measuredView && guardrailState === 'seeded' && (
          <div className="px-6 py-2 bg-amber-50 border-b border-amber-200 flex items-start gap-2">
            <Icon name="beaker" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="text-[11px] text-amber-800">
              <strong>Guardrail layer is seeded.</strong> The guardrail read reported non-live data
              {guardrailSource.payloadNote ? <> — {guardrailSource.payloadNote}</> : null}, so the
              nodes below are not an inventory of this account.
            </div>
          </div>
        )}

        {/* Graph + Details */}
        <div className="flex-1 flex overflow-hidden min-h-0">
          {/* Graph Canvas */}
          <div className="flex-1 flex flex-col bg-slate-50 p-4 overflow-auto">
            {/* THE DRAWN COUNT IS NOT THE MEASUREMENT. A capped band says so per band, so
                a model with 11 declared dependents never looks like one with 6. */}
            {measuredView && (bands.declared || bands.observed || bands.useCase) && (
              <div className="mb-2 flex flex-wrap items-center gap-2 text-[10px] text-slate-600">
                {bands.declared && (
                  <span
                    className={`${CHIP} bg-sky-50 text-sky-700 border-sky-200/70 cursor-help tabular-nums`}
                    title="The declared band is capped for legibility. The measured count is on the panel to the right."
                  >
                    Declared dependents: {bands.declared}
                  </span>
                )}
                {bands.observed && (
                  <span
                    className={`${CHIP} bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200/70 cursor-help tabular-nums`}
                    title="The observed band is capped for legibility. The measured count is on the panel to the right."
                  >
                    Observed dependents: {bands.observed}
                  </span>
                )}
                {bands.useCase && (
                  <span
                    className={`${CHIP} bg-violet-50 text-violet-700 border-violet-200/70 cursor-help tabular-nums`}
                    title="The use case band is capped for legibility. The measured count is on the panel to the right."
                  >
                    Use cases: {bands.useCase}
                  </span>
                )}
              </div>
            )}
            <svg
              viewBox={`${minX} ${minY} ${viewWidth} ${viewHeight}`}
              className="w-full h-full"
              style={{ maxWidth: '100%', maxHeight: '100%' }}
              preserveAspectRatio="xMidYMid meet"
            >
              {/* Edges */}
              <defs>
                <marker id="arrowhead" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
                  <polygon points="0 0, 10 3.5, 0 7" fill="#94a3b8" />
                </marker>
              </defs>

              {filteredEdges.map((edge, i) => {
                const fromNode = filteredNodes.find(n => n.id === edge.from);
                const toNode = filteredNodes.find(n => n.id === edge.to);
                if (!fromNode || !toNode) return null;

                const isHighlighted = selectedNode === edge.from || selectedNode === edge.to;
                // Two colours for two claims. `declared` and `observed` are never the same
                // line: one is a configuration field, the other a log join bounded by a
                // window, and a reader who cannot tell them apart cannot weigh either.
                const edgeColors: Record<GraphEdge['type'], string> = {
                  depends: '#8b5cf6',
                  protects: '#10b981',
                  feeds: '#f59e0b',
                  uses: '#3b82f6',
                  declared: '#38bdf8',
                  observed: '#e879f9',
                };

                return (
                  <g key={i}>
                    <line
                      x1={fromNode.x + 60}
                      y1={fromNode.y + 20}
                      x2={toNode.x + 60}
                      y2={toNode.y + 20}
                      stroke={isHighlighted ? edgeColors[edge.type] : '#cbd5e1'}
                      strokeWidth={isHighlighted ? 2 : 1}
                      strokeDasharray={edge.type === 'protects' ? '4 2' : undefined}
                      markerEnd="url(#arrowhead)"
                      opacity={isHighlighted ? 1 : 0.5}
                    />
                  </g>
                );
              })}

              {/* Nodes */}
              {filteredNodes.map(node => {
                const colors = nodeColors[node.type];
                const isSelected = selectedNode === node.id;
                const isHighlighted = highlightedModel && node.id === `model-${highlightedModel}`;

                return (
                  <g
                    key={node.id}
                    transform={`translate(${node.x}, ${node.y})`}
                    onClick={() => setSelectedNode(isSelected ? null : node.id)}
                    style={{ cursor: 'pointer' }}
                  >
                    {/* SEEDED vs MEASURED, at the node. A seeded node is dashed and
                        slate-outlined; a measured node is solid. The accessible name
                        says which, because a dashed border is not readable by a screen
                        reader and "PII Filter, active" was exactly the claim the old
                        injected nodes made without one. */}
                    {/* The accessible name carries the METHOD and, for an observed node,
                        the attribution verdict with every candidate. An ambiguous node
                        must never read as a resolved one, and a dashed border is not
                        readable by a screen reader. */}
                    <title>
                      {[
                        `${node.label}${node.sublabel ? ` (${node.sublabel})` : ''}`,
                        node.provenance === 'measured'
                          ? 'measured, live read'
                          : 'seeded catalog node, not read from this account',
                        node.method ? `Method: ${node.method}` : null,
                        node.attribution ? `Attribution: ${node.attribution}` : null,
                        node.ambiguous === true && node.candidates && node.candidates.length > 0
                          ? `Every candidate, none chosen: ${node.candidates.join(', ')}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </title>
                    <rect
                      x="0"
                      y="0"
                      width="120"
                      height="40"
                      rx="8"
                      fill="white"
                      stroke={
                        isSelected || isHighlighted
                          ? colors.stroke
                          : node.provenance === 'measured'
                            ? colors.stroke
                            : '#cbd5e1'
                      }
                      strokeWidth={isSelected || isHighlighted ? 3 : 1}
                      strokeDasharray={node.provenance === 'seeded' ? '4 3' : undefined}
                    />
                    <text x="30" y="18" fontSize="11" fontWeight="600" fill="#1e293b">
                      {node.label.length > 14 ? node.label.substring(0, 14) + '...' : node.label}
                    </text>
                    <text x="30" y="32" fontSize="9" fill="#64748b">
                      {node.sublabel?.substring(0, 16) || ''}
                    </text>
                    <foreignObject x="8" y="12" width="16" height="16">
                      <Icon name={nodeIcons[node.type]} className="w-4 h-4 text-slate-600" />
                    </foreignObject>
                    {node.tier && (
                      <rect x="95" y="5" width="20" height="12" rx="3" fill={
                        node.tier === 'Tier 1' ? '#fecaca' : node.tier === 'Tier 2' ? '#fef3c7' : '#d1fae5'
                      } />
                    )}
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Details Panel */}
          <div className="w-80 border-l border-slate-200 bg-white overflow-y-auto">
            {measuredView && depData && depRow ? (
              /* ── THE MEASURED DOCUMENT ──────────────────────────────────────────────
                 Two columns, never one. The generic upstream/downstream chips below are
                 deliberately NOT reused here: they count drawn nodes, which would fold a
                 configuration field and a log join into one "dependencies" number. */
              <div className="p-4 space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 break-words">
                    {depRow.display_name || depRow.model_id}
                  </h3>
                  <div className="text-xs text-slate-500 break-all">{depRow.model_id}</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <LiveDataBadge
                      live={depData.live}
                      source={depData.source}
                      detail={depData.note ?? depData.source}
                    />
                    <span
                      className={`${CHIP} cursor-help ${retirementVerdict(depRow).className}`}
                      title={`${retirementVerdict(depRow).guidance} ${retirementVerdict(depRow).reason}`}
                    >
                      {retirementVerdict(depRow).label}
                    </span>
                  </div>
                </div>

                {/* TWO QUESTIONS, TWO ANSWERS, TWO TILES. No total anywhere. */}
                <div className="grid grid-cols-2 gap-2">
                  <div
                    className={`rounded-lg border p-2 cursor-help ${
                      dependencyColumns(depRow, depData).declaredMeasured
                        ? 'bg-sky-50 border-sky-200'
                        : 'bg-slate-100 border-slate-300 border-dashed'
                    }`}
                    title={dependencyColumns(depRow, depData).declaredTitle}
                  >
                    <div className="text-[10px] uppercase tracking-wide text-slate-500">Declared</div>
                    <div className="text-xs font-semibold text-slate-900 tabular-nums">
                      {dependencyColumns(depRow, depData).declaredText}
                    </div>
                    <div className="text-[9px] text-slate-500">configuration says</div>
                  </div>
                  <div
                    className={`rounded-lg border p-2 cursor-help ${
                      dependencyColumns(depRow, depData).observedMeasured
                        ? 'bg-fuchsia-50 border-fuchsia-200'
                        : 'bg-slate-100 border-slate-300 border-dashed'
                    }`}
                    title={dependencyColumns(depRow, depData).observedTitle}
                  >
                    <div className="text-[10px] uppercase tracking-wide text-slate-500">Observed</div>
                    <div
                      className={`text-xs font-semibold tabular-nums ${
                        dependencyColumns(depRow, depData).observedMeasured
                          ? 'text-slate-900'
                          : 'text-slate-500 italic'
                      }`}
                    >
                      {dependencyColumns(depRow, depData).observedText}
                    </div>
                    <div className="text-[9px] text-slate-500">traffic showed</div>
                  </div>
                </div>

                {dependencyColumns(depRow, depData).finding && (
                  <div className="rounded-lg border border-amber-300 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-900">
                    <Icon name="exclamation-triangle" className="w-3.5 h-3.5 inline mr-1 text-amber-600" />
                    {dependencyColumns(depRow, depData).finding}
                  </div>
                )}

                {/* THE AMBIGUOUS COUNT, BESIDE THE CERTAIN ONE. Both with a denominator. */}
                <div className="flex flex-wrap gap-1.5">
                  <span
                    className={`${CHIP} bg-slate-50 text-slate-700 border-slate-200 cursor-help tabular-nums`}
                    title={ambiguityLine(depRow, depData).certainTitle}
                  >
                    {ambiguityLine(depRow, depData).certainText}
                  </span>
                  <span
                    className={`${CHIP} cursor-help tabular-nums ${
                      ambiguityLine(depRow, depData).ambiguous > 0
                        ? 'bg-amber-50 text-amber-800 border-amber-300/70'
                        : 'bg-slate-50 text-slate-700 border-slate-200'
                    }`}
                    title={ambiguityLine(depRow, depData).ambiguousTitle}
                  >
                    {ambiguityLine(depRow, depData).ambiguousText}
                  </span>
                  <span
                    className={`${CHIP} cursor-help tabular-nums ${
                      observedInvocationsLabel(depRow, depData.window_hours).measured
                        ? 'bg-slate-50 text-slate-700 border-slate-200'
                        : 'bg-slate-100 text-slate-500 border-slate-300 border-dashed italic'
                    }`}
                    title={`${observedInvocationsLabel(depRow, depData.window_hours).note} ${observedWindowTitle(depData)}`}
                  >
                    {observedInvocationsLabel(depRow, depData.window_hours).text} observed invocations
                  </span>
                </div>

                {/* Declared dependents, named, each with the field that named it. */}
                <div>
                  <h4 className="text-xs font-semibold text-slate-700 mb-1">
                    Declared dependents ({depRow.declared_edges.length} of{' '}
                    {depRow.declared_count} counted)
                  </h4>
                  {blindLayerReads(depData, 'declared').map(flag => (
                    <div
                      key={String(flag.key)}
                      className="mb-1 rounded border border-dashed border-slate-300 bg-slate-50 px-2 py-1 text-[10px] text-slate-600"
                    >
                      {flag.label}: {flag.absence}
                    </div>
                  ))}
                  {depRow.declared_edges.length === 0 &&
                    blindLayerReads(depData, 'declared').length === 0 && (
                      <div className="text-[10px] text-slate-500">
                        All three configuration reads answered and no configuration field
                        names this model. A measured zero.
                      </div>
                    )}
                  <div className="space-y-1">
                    {depRow.declared_edges.slice(0, DECLARED_BAND_CAP).map((edge, i) => (
                      <div
                        key={`${edge.dependent_id}-${i}`}
                        className="flex items-start gap-2 p-2 bg-sky-50/60 rounded-lg cursor-help"
                        title={edge.method}
                      >
                        <Icon name="document-text" className="w-4 h-4 flex-shrink-0 text-sky-600" />
                        <div className="flex-1 min-w-0">
                          <div className="text-xs font-medium text-slate-900 truncate">
                            {edge.dependent_name || edge.dependent_id}
                          </div>
                          <div className="text-[10px] text-slate-500 truncate">
                            {dependentKindLabel(edge.dependent_kind)}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  {bandTruncation(
                    Math.min(depRow.declared_edges.length, DECLARED_BAND_CAP),
                    depRow.declared_edges.length,
                  ) && (
                    <div className="mt-1 text-[10px] text-slate-500 tabular-nums">
                      {bandTruncation(
                        Math.min(depRow.declared_edges.length, DECLARED_BAND_CAP),
                        depRow.declared_edges.length,
                      )}
                    </div>
                  )}
                </div>

                {/* Observed dependents. Every candidate listed, none chosen. */}
                <div>
                  <h4 className="text-xs font-semibold text-slate-700 mb-1">
                    Observed dependents ({depRow.observed_edges.length} of{' '}
                    {depRow.observed_count} counted)
                  </h4>
                  {blindLayerReads(depData, 'observed').map(flag => (
                    <div
                      key={String(flag.key)}
                      className="mb-1 rounded border border-dashed border-slate-300 bg-slate-50 px-2 py-1 text-[10px] text-slate-600"
                    >
                      {flag.label}: {flag.absence}
                    </div>
                  ))}
                  {depRow.observed_edges.length === 0 &&
                    blindLayerReads(depData, 'observed').length === 0 && (
                      <div className="text-[10px] text-slate-500">
                        The invocation log join answered and recorded no traffic on this
                        model inside the window. A measured zero, not an unread one.
                      </div>
                    )}
                  <div className="space-y-1">
                    {depRow.observed_edges.slice(0, OBSERVED_BAND_CAP).map((edge, i) => (
                      <div
                        key={`${edge.dependent_id}-${i}`}
                        className={`flex items-start gap-2 p-2 rounded-lg cursor-help ${
                          edgeAttribution(edge).ambiguous
                            ? 'bg-amber-50 border border-amber-200'
                            : 'bg-fuchsia-50/60'
                        }`}
                        title={`${edgeAttribution(edge).detail} ${edge.method}`}
                      >
                        <Icon name="signal" className="w-4 h-4 flex-shrink-0 text-fuchsia-600" />
                        <div className="flex-1 min-w-0">
                          <div className="text-xs font-medium text-slate-900 truncate">
                            {edge.dependent_name || edge.dependent_id}
                          </div>
                          <div className="text-[10px] text-slate-500 break-words">
                            {edgeAttribution(edge).label}
                          </div>
                          {edgeAttribution(edge).ambiguous &&
                            edgeAttribution(edge).candidates.length > 0 && (
                              <div className="text-[10px] text-amber-800 break-words">
                                Candidates, none chosen:{' '}
                                {edgeAttribution(edge).candidates.join(', ')}
                              </div>
                            )}
                        </div>
                      </div>
                    ))}
                  </div>
                  {bandTruncation(
                    Math.min(depRow.observed_edges.length, OBSERVED_BAND_CAP),
                    depRow.observed_edges.length,
                  ) && (
                    <div className="mt-1 text-[10px] text-slate-500 tabular-nums">
                      {bandTruncation(
                        Math.min(depRow.observed_edges.length, OBSERVED_BAND_CAP),
                        depRow.observed_edges.length,
                      )}
                    </div>
                  )}
                </div>

                {/* Use cases. Tri-state: resolved, measured-dangling, registry unreadable. */}
                <div>
                  <h4 className="text-xs font-semibold text-slate-700 mb-1">
                    Use cases ({depRow.workloads.length} tagged)
                  </h4>
                  {blindLayerReads(depData, 'use-case').map(flag => (
                    <div
                      key={String(flag.key)}
                      className="mb-1 rounded border border-dashed border-slate-300 bg-slate-50 px-2 py-1 text-[10px] text-slate-600"
                    >
                      {flag.label}: {flag.absence}
                    </div>
                  ))}
                  <div className="space-y-1">
                    {depRow.workloads.slice(0, USE_CASE_BAND_CAP).map(wl => (
                      <div
                        key={wl.use_case_id}
                        className={`flex items-start gap-2 p-2 rounded-lg cursor-help ${
                          workloadLabel(wl).state === 'resolved'
                            ? 'bg-violet-50/60'
                            : 'bg-slate-100 border border-dashed border-slate-300'
                        }`}
                        title={workloadLabel(wl).detail}
                      >
                        <Icon name="clipboard-list" className="w-4 h-4 flex-shrink-0 text-violet-600" />
                        <div className="flex-1 min-w-0">
                          <div className="text-xs font-medium text-slate-900 break-words">
                            {workloadLabel(wl).text}
                          </div>
                          <div className="text-[10px] text-slate-500 tabular-nums">
                            {wl.agents} agent(s) carry this tag
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* The data-input lineage has NO live counterpart, so its badge stays where
                    it is rather than being cleared by substituting a different layer. */}
                <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-2 py-1.5 text-[10px] text-slate-600">
                  <strong>Not in this read:</strong> the data-input lineage and the
                  guardrail protects layer. No API returns which data feeds a model, and AVA
                  holds no guardrail-to-model attachment table, so both stay on the seeded
                  catalog view with their own badge. Model identifiers also differ between
                  the two views, so the seeded lineage cannot be joined to a measured model.
                </div>
              </div>
            ) : impactAnalysis ? (
              <div className="p-4 space-y-4">
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <Icon name={nodeIcons[impactAnalysis.node.type]} className="w-5 h-5" />
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900">{impactAnalysis.node.label}</h3>
                      {/* `sublabel` is a node DATA field, not body copy, and the two other
                          render sites in this file (the upstream and downstream rows) already
                          render it as a `div`. This was the odd one out. */}
                      <div className="text-xs text-slate-500">{impactAnalysis.node.sublabel}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <span className={`text-[10px] px-2 py-0.5 rounded ${nodeColors[impactAnalysis.node.type].bg} ${nodeColors[impactAnalysis.node.type].text}`}>
                      {impactAnalysis.node.type.replace('-', ' ')}
                    </span>
                    {impactAnalysis.node.tier && (
                      <span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                        {impactAnalysis.node.tier}
                      </span>
                    )}
                    {/* A status is only green when it was MEASURED. A seeded node's
                        `status` is a catalog literal, and painting it emerald was the
                        same green tick the injected guardrails used to collect. */}
                    {impactAnalysis.node.status && (
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded ${
                          impactAnalysis.node.provenance === 'measured'
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-slate-100 text-slate-600 border border-dashed border-slate-300'
                        }`}
                      >
                        {impactAnalysis.node.status}
                      </span>
                    )}
                    {impactAnalysis.node.provenance === 'measured' ? (
                      <LiveDataBadge
                        source="Bedrock guardrails"
                        detail={`Read from ${guardrailSource.endpoint}`}
                      />
                    ) : (
                      <MockDataBadge integration="Seeded catalog node (mockData.ts) — not read from this account" />
                    )}
                  </div>
                </div>

                {/* Impact Analysis */}
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
                  <h4 className="text-xs font-semibold text-amber-800 mb-2">Impact Analysis</h4>
                  {/* BOTH COUNTS STAY ON SCREEN; the sentence that framed them is now the
                      `title=` on the chip carrying each one. The same two numbers also head
                      the Upstream and Downstream sections below, so the sentence was the
                      third copy of them on one panel. */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`${CHIP} bg-amber-100 text-amber-800 border-amber-300/70 cursor-help tabular-nums`}
                      title={`Changes to this ${impactAnalysis.node.type.replace('-', ' ')} would affect ${impactAnalysis.downstream.length} downstream dependencies.`}
                    >
                      {impactAnalysis.downstream.length} downstream affected
                    </span>
                    {impactAnalysis.upstream.length > 0 && (
                      <span
                        className={`${CHIP} bg-amber-100 text-amber-800 border-amber-300/70 cursor-help tabular-nums`}
                        title={`This ${impactAnalysis.node.type.replace('-', ' ')} relies on ${impactAnalysis.upstream.length} upstream sources.`}
                      >
                        {impactAnalysis.upstream.length} upstream relied on
                      </span>
                    )}
                  </div>
                </div>

                {/* Upstream */}
                {impactAnalysis.upstream.length > 0 && (
                  <div>
                    <h4 className="text-xs font-semibold text-slate-700 mb-2">Upstream Dependencies ({impactAnalysis.upstream.length})</h4>
                    <div className="space-y-1">
                      {impactAnalysis.upstream.map(n => (
                        <div
                          key={n.id}
                          {...rowButtonProps(() => setSelectedNode(n.id), `Select upstream dependency ${n.label}`)}
                          aria-pressed={selectedNode === n.id}
                          className="flex items-center gap-2 p-2 bg-slate-50 rounded-lg cursor-pointer hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-blue-400 focus:outline-none"
                        >
                          <Icon name={nodeIcons[n.type]} className="w-4 h-4 flex-shrink-0" />
                          <div className="flex-1 min-w-0">
                            <div className="text-xs font-medium text-slate-900 truncate">{n.label}</div>
                            <div className="text-[10px] text-slate-500 truncate">{n.sublabel}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Downstream */}
                {impactAnalysis.downstream.length > 0 && (
                  <div>
                    <h4 className="text-xs font-semibold text-slate-700 mb-2">Downstream Impact ({impactAnalysis.downstream.length})</h4>
                    <div className="space-y-1">
                      {impactAnalysis.downstream.map(n => (
                        <div
                          key={n.id}
                          {...rowButtonProps(() => setSelectedNode(n.id), `Select downstream dependency ${n.label}`)}
                          aria-pressed={selectedNode === n.id}
                          className="flex items-center gap-2 p-2 bg-slate-50 rounded-lg cursor-pointer hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-blue-400 focus:outline-none"
                        >
                          <Icon name={nodeIcons[n.type]} className="w-4 h-4 flex-shrink-0" />
                          <div className="flex-1 min-w-0">
                            <div className="text-xs font-medium text-slate-900 truncate">{n.label}</div>
                            <div className="text-[10px] text-slate-500 truncate">{n.sublabel}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <button
                  onClick={() => setSelectedNode(null)}
                  className="w-full py-2 text-xs text-slate-500 hover:text-slate-700"
                >
                  Clear selection
                </button>
              </div>
            ) : (
              <div className="p-6 text-center text-slate-500">
                <Icon name="cursor-arrow-rays" className="w-10 h-10 mx-auto mb-3 text-slate-400" />
                {/* STAYS RENDERED, as a `div`. It is the ENTIRE content of this container
                    when it renders, so there is no element for a tooltip to hang off and
                    hiding it would leave the panel looking broken rather than empty. Same
                    documented shape as `drift/ModelDriftPanel.tsx`'s empty state. */}
                <div className="text-sm">Click a node to see its dependencies and impact analysis</div>
              </div>
            )}

            {/* Edge Type Legend */}
            <div className="border-t border-slate-200 p-4">
              <h4 className="text-xs font-semibold text-slate-700 mb-2">Relationship Types</h4>
              <div className="space-y-1 text-xs">
                {/* TWO MEASURED EDGE TYPES, TWO LEGEND ROWS, TWO RELIABILITIES. The
                    reliability sentence is the `title=`, because an auditor asks "how do
                    you know" and "how much do you trust it" as two questions. */}
                <div className="flex items-center gap-2">
                  <div className="w-8 h-0.5" style={{ backgroundColor: '#38bdf8' }} />
                  <span
                    className="text-slate-600 cursor-help"
                    title="Exact. A configuration field named the model, so it holds whether or not the model has run and it is not bounded by a traffic window."
                  >
                    declared (dependent → model)
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-8 h-0.5" style={{ backgroundColor: '#e879f9' }} />
                  <span
                    className="text-slate-600 cursor-help"
                    title="Inferential. The invocation log recorded an execution role calling the model inside the query window, so it goes stale and the principal it names is a role rather than one agent."
                  >
                    observed (dependent → model)
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-8 h-0.5 bg-blue-500" />
                  <span className="text-slate-600">uses (model → use case)</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-8 h-0.5 bg-emerald-500" style={{ backgroundImage: 'repeating-linear-gradient(90deg, #10b981 0px, #10b981 4px, transparent 4px, transparent 6px)' }} />
                  <span className="text-slate-600">protects (guardrail → model)</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-8 h-0.5 bg-amber-500" />
                  <span className="text-slate-600">feeds (data → model)</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-8 h-0.5 bg-violet-500" />
                  <span className="text-slate-600">depends (use case → deploy)</span>
                </div>
              </div>
              {/* The edges are layout, not an attachment record. Saying so here because
                  a dashed emerald line from a real guardrail to a model reads as proof
                  that the guardrail is attached to it.
                  COLLAPSED, WITH THE FINDING ON THE SUMMARY. "Not an attachment record" is
                  the half a reader must not miss and it is on screen while the block is
                  shut; what is behind the click is WHY — the missing attachment table and
                  the first-three-models layout rule. */}
              {/* GATED TO THE CATALOG VIEW, because in the measured view this sentence
                  would be FALSE: every line in the measured graph is a configuration field
                  that was read or a log row that was joined, and none is illustrative. A
                  rendered string that goes false when a mode changes is the defect this
                  file's header already records once. */}
              {!measuredView ? (
                <details className="mt-2">
                  <summary className="text-[10px] text-slate-500 cursor-pointer select-none leading-snug">
                    Edges are illustrative, not an attachment record
                    <span className="text-slate-400"> · click to expand</span>
                  </summary>
                  <div className="mt-1 text-[10px] text-slate-500 leading-snug">
                    AVA holds no guardrail-to-model attachment table, so each guardrail is drawn
                    against the first three catalog models rather than against the models it
                    actually protects.
                  </div>
                </details>
              ) : (
                <details className="mt-2">
                  <summary className="text-[10px] text-slate-500 cursor-pointer select-none leading-snug">
                    Every edge here was read or joined, none is illustrative
                    <span className="text-slate-400"> · click to expand</span>
                  </summary>
                  <div className="mt-1 text-[10px] text-slate-500 leading-snug">
                    A declared edge is a configuration field that named the model. An observed
                    edge is a row the invocation log join returned. The guardrail protects
                    layer and the data-input lineage are not in this read and are not drawn
                    here, because inventing either would be the illustrative topology the
                    catalog view discloses.
                  </div>
                </details>
              )}
              <div className="mt-2 flex items-center gap-2 text-[10px] text-slate-600">
                <svg width="26" height="12" aria-hidden="true">
                  <rect x="1" y="1" width="24" height="10" rx="3" fill="white" stroke="#cbd5e1" strokeDasharray="4 3" />
                </svg>
                <span>dashed border = seeded node</span>
              </div>
            </div>

            {/* Graph contents.
                These are counts of what is DRAWN, which is a different claim per layer:
                Models / Use Cases / Edges count seeded catalog objects, and the Guardrails
                tile is the only measurement here. It reports "—" rather than 0 when the
                guardrail read did not answer — the tile that used to print a confident
                "3" off the deleted injection. */}
            <div className="border-t border-slate-200 p-4 bg-slate-50">
              <div className="text-[9px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Graph contents</div>
              {measuredView && depData ? (
                /* MEASURED TILES. Every one carries its denominator, and the two edge
                   kinds stay apart: there is no "dependencies" tile because there is no
                   number that would honestly go in it. */
                <div className="grid grid-cols-2 gap-2 text-center">
                  <div
                    className="p-2 bg-white rounded-lg border border-sky-200 cursor-help"
                    title="Models with at least one edge of either kind, over the models this read listed. The two kinds are counted separately on the panel above; this tile counts models, not edges."
                  >
                    <div className="text-lg font-bold text-slate-900 tabular-nums">
                      {depRowsRanked.length}
                    </div>
                    <div className="text-[10px] text-slate-500">of {depData.rows.length} models</div>
                    <div className="text-[8px] text-slate-400">carry an edge</div>
                  </div>
                  <div
                    className="p-2 bg-white rounded-lg border border-fuchsia-200 cursor-help"
                    title={ambiguityLine(depRow ?? depData.rows[0], depData).ambiguousTitle}
                  >
                    <div className="text-lg font-bold text-slate-900 tabular-nums">
                      {isMeasured(depData.coverage?.fleet_agents_with_model_edge) &&
                      depData.fleet_measured === true
                        ? depData.coverage.fleet_agents_with_model_edge
                        : NOT_MEASURED}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      of{' '}
                      {isMeasured(depData.coverage?.fleet_agents_total) &&
                      depData.fleet_measured === true
                        ? depData.coverage.fleet_agents_total
                        : NOT_MEASURED}{' '}
                      fleet agents
                    </div>
                    <div className="text-[8px] text-slate-400">have a model edge</div>
                  </div>
                  <div
                    className={`p-2 rounded-lg border cursor-help ${
                      unreadDependencyLayers(depData).length === 0
                        ? 'bg-white border-emerald-200'
                        : 'bg-slate-100 border-slate-300 border-dashed'
                    }`}
                    title={
                      unreadDependencyLayers(depData).length === 0
                        ? 'All nine dependency reads answered, so an empty column on this surface is empty by measurement.'
                        : unreadDependencyLayers(depData)
                            .map(f => `${f.label}: ${f.absence}`)
                            .join(' ')
                    }
                  >
                    <div className="text-lg font-bold text-slate-900 tabular-nums">
                      {DEPENDENCY_READ_FLAGS.length - unreadDependencyLayers(depData).length}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      of {DEPENDENCY_READ_FLAGS.length} reads
                    </div>
                    <div className="text-[8px] text-slate-400">answered</div>
                  </div>
                  <div
                    className="p-2 bg-white rounded-lg border border-slate-200 cursor-help"
                    title={`${(depData.absent_declared_classes ?? [])
                      .map(a => `${dependentKindLabel(a.dependent_kind)}: ${a.reason}`)
                      .join(' ')} These cannot declare a model at all, so their edges can only ever be observed. That is not the same as a measured zero.`}
                  >
                    <div className="text-lg font-bold text-slate-900 tabular-nums">
                      {(depData.absent_declared_classes ?? []).length}
                    </div>
                    <div className="text-[10px] text-slate-500">class(es) with no field</div>
                    <div className="text-[8px] text-slate-400">cannot be declared</div>
                  </div>
                </div>
              ) : null}
              <div className={`grid grid-cols-2 gap-2 text-center ${measuredView ? 'hidden' : ''}`}>
                <div className="p-2 bg-white rounded-lg border border-dashed border-slate-200">
                  <div className="text-lg font-bold text-slate-900">{nodes.filter(n => n.type === 'model').length}</div>
                  <div className="text-[10px] text-slate-500">Models</div>
                  <div className="text-[8px] text-slate-400">seeded catalog</div>
                </div>
                <div className="p-2 bg-white rounded-lg border border-dashed border-slate-200">
                  <div className="text-lg font-bold text-slate-900">{nodes.filter(n => n.type === 'use-case').length}</div>
                  <div className="text-[10px] text-slate-500">Use Cases</div>
                  <div className="text-[8px] text-slate-400">seeded catalog</div>
                </div>
                <div
                  className={`p-2 rounded-lg border ${
                    measuredGuardrailCount === null
                      ? 'bg-slate-100 border-slate-200'
                      : 'bg-white border-emerald-200'
                  }`}
                >
                  <div className={`text-lg font-bold ${measuredGuardrailCount === null ? 'text-slate-400' : 'text-slate-900'}`}>
                    {measuredGuardrailCount === null ? NOT_MEASURED : measuredGuardrailCount}
                  </div>
                  <div className="text-[10px] text-slate-500">Guardrails</div>
                  {measuredGuardrailCount === null ? (
                    <div className="mt-1 flex justify-center">
                      <NotMeasuredChip
                        title={
                          guardrailState === 'pending'
                            ? `${guardrailSource.endpoint} is still reading. Not yet read is not zero.`
                            : `${guardrailSource.endpoint} did not answer${
                                guardrailSource.error ? `: ${guardrailSource.error}` : ''
                              }. Nobody looked, so there is no count to report.`
                        }
                      />
                    </div>
                  ) : (
                    <div className="text-[8px] text-emerald-600">
                      {/* The tile is the MEASURED total, not the drawn count. The old tile
                          counted guardrail NODES, which the `slice(0, 4)` caps — so a
                          7-guardrail account read "4". Report the measurement and state
                          the truncation separately. */}
                      measured
                      {drawnGuardrailNodes < measuredGuardrailCount
                        ? ` · ${drawnGuardrailNodes} of ${measuredGuardrailCount} drawn`
                        : ''}
                    </div>
                  )}
                </div>
                <div className="p-2 bg-white rounded-lg border border-dashed border-slate-200">
                  <div className="text-lg font-bold text-slate-900">{edges.length}</div>
                  <div className="text-[10px] text-slate-500">Edges drawn</div>
                  <div className="text-[8px] text-slate-400">illustrative</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

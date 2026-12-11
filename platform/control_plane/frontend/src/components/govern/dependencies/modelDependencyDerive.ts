/**
 * Pure derivations for the model dependency surface.
 *
 * Extracted from the component for one reason: NONE of the rules below is visible to
 * `tsc`. `candidates[0]`, `edges.length === 0`, `invocations ?? 0` and
 * `declared_count + observed_count` are all perfectly typed, and each one silently
 * destroys the distinction this surface exists to publish. Only a VALUE assertion stops
 * them, so every rule here is a named function with a test that pins the string the right
 * code produces alongside the one the wrong code would.
 *
 * ## THE THREE-WORD VOCABULARY IS THE PRODUCT
 *
 *   declared   the model is NAMED in a config field that was read. Exact, and it survives
 *              a quiet period: a declared edge is still there when traffic is zero.
 *   observed   the model and a principal co-occur in the invocation log. Inferred from
 *              TRAFFIC, so it goes stale, it is bounded by the query window, and the
 *              principal it names is an IAM ROLE, which is not always one agent.
 *   absent     the dependent class CANNOT declare a model at all. Not "we found none" —
 *              there is no field to find. Published at CLASS level because there is no
 *              edge to hang it on, and because the alternative is a reader concluding
 *              that 38 AgentCore runtimes use no model.
 *
 * A reader must never have to guess which kind an edge is. Collapsing declared and
 * observed into one word is the first mutation this module's gate kills.
 *
 * ## AMBIGUITY IS PUBLISHED, NEVER RESOLVED
 *
 * An observed edge names the execution ROLE the log recorded. Roles are shared: measured
 * 2026-11-02 in us-east-1, two AgentCore SDK roles hold three fleet agents each, so 6
 * attributions are genuinely uncertain. `edgeAttribution` returns a non-null
 * `resolvedAgent` ONLY when the log identifies exactly one occupant. Picking a candidate
 * would fabricate a dependency AND leave its co-occupants looking retirement-safe — the
 * error is doubly wrong, and it is one array index away.
 *
 * ## A FAILED READ IS NOT A RETIRE SIGNAL
 *
 * This surface answers "what breaks if I retire this model". `no_dependents_measured`
 * means every read answered and found nothing: safe to act on. `unknown` means a read did
 * not answer: unsafe. They are pixel-identical the moment an empty edge list is allowed to
 * speak for itself, so `retirementShortlist` filters on the SIGNAL and never on
 * `edges.length`. Note the direction of the failure: a degraded read moves rows OUT of the
 * shortlist, so the shortlist shrinks as visibility drops rather than growing.
 *
 * Backend contract: backend/src/models/govern_model_dependencies.py.
 * Gated by src/tests/test_model_dependency_derive.test.ts.
 */

import type {
  AwsAbsentDeclaration,
  AwsDependencyWorkloadRef,
  AwsModelDependenciesResponse,
  AwsModelDependencyEdge,
  AwsModelDependencyRow,
  DependencyProvenance,
  RetirementSignal,
} from '../../../api/client';

/** Rendered wherever a read did not answer. Never "0", never blank. */
export const NOT_MEASURED = 'not measured';

/** Rendered for an observed edge whose role holds several fleet agents. */
export const NOT_NARROWED = 'cannot be narrowed to one agent';

// ---------------------------------------------------------------------------
// The vocabulary. Three distinct words, three distinct meanings, three distinct
// reliabilities. These must not converge.
// ---------------------------------------------------------------------------

export const PROVENANCE_VALUES: DependencyProvenance[] = ['declared', 'observed', 'absent'];

export const PROVENANCE_LABEL: Record<DependencyProvenance, string> = {
  declared: 'Declared',
  observed: 'Observed',
  absent: 'Absent',
};

/** One sentence per word, shown as a legend so the reader never has to guess. */
export const PROVENANCE_MEANING: Record<DependencyProvenance, string> = {
  declared: 'Named in a config field that was read. Holds whether or not the model has run.',
  observed: 'Inferred from traffic in the invocation log. Real use, but it goes stale and it names a role.',
  absent: 'The dependent class has no model field at all. Not "we found none" — there is nothing to read.',
};

/**
 * Reliability note per word. Separate from the meaning on purpose: an auditor asks
 * "how do you know" and "how much do you trust it" as two different questions.
 */
export const PROVENANCE_RELIABILITY: Record<DependencyProvenance, string> = {
  declared: 'Exact. A config read, so it is not bounded by a traffic window.',
  observed: 'Inferential. Bounded by the query window and attributed to an IAM role, not an agent.',
  absent: 'Unmeasurable. No API returns the field, so neither presence nor absence can be shown.',
};

export const PROVENANCE_CLASS: Record<DependencyProvenance, string> = {
  declared: 'bg-blue-50 text-blue-700 border-blue-200/70',
  observed: 'bg-violet-50 text-violet-700 border-violet-200/70',
  absent: 'bg-slate-100 text-slate-600 border-slate-300/70 border-dashed',
};

/**
 * The word for an edge, by itself. Falls back to the raw value rather than to a default
 * word: an unrecognised provenance must look wrong, not look like one of the three.
 */
export function provenanceLabel(p: DependencyProvenance | string): string {
  return PROVENANCE_LABEL[p as DependencyProvenance] ?? `unrecognised provenance: ${p}`;
}

const KIND_LABEL: Record<string, string> = {
  bedrock_agent: 'Bedrock agent',
  knowledge_base: 'Knowledge base',
  inference_profile: 'Inference profile',
  execution_role: 'Execution role',
  agentcore_runtime: 'AgentCore runtime',
};

/** Unknown kinds render as themselves. A blank cell would read as "nothing here". */
export function dependentKindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

// ---------------------------------------------------------------------------
// Attribution of an observed edge. The one array index that must never be taken.
// ---------------------------------------------------------------------------

export type AttributionKind =
  /** A declared edge names its dependent outright; there is no attribution step. */
  | 'declared_direct'
  /** Exactly one fleet agent occupies the role AND the payload agrees. */
  | 'unique'
  /** Several fleet agents share the role. Every candidate listed, none chosen. */
  | 'ambiguous'
  /** A real dependent that is not a governed fleet agent. Not a failure. */
  | 'no_fleet_occupant'
  /** The payload carried no attribution verdict for an observed edge. */
  | 'unrecorded';

export interface EdgeAttribution {
  kind: AttributionKind;
  /** What to render in the "agent" position. Never a candidate name when uncertain. */
  label: string;
  /** EVERY candidate the backend listed, in payload order. Never truncated here. */
  candidates: string[];
  /** Published so a 0 is visibly a 0 rather than an empty list. null = not published. */
  candidateCount: number | null;
  /**
   * The single agent — ONLY when the log identifies exactly one. `null` in every other
   * case, including an `attribution: 'unique'` that arrives with 0 or several candidates,
   * because that payload is internally inconsistent and resolving it would invent an
   * answer from a contradiction.
   */
  resolvedAgent: string | null;
  /** True when the attribution is genuinely uncertain and a surface must say so. */
  ambiguous: boolean;
  /** Why the above, in a sentence a reader can act on. */
  detail: string;
}

export function edgeAttribution(edge: AwsModelDependencyEdge): EdgeAttribution {
  const candidates = edge.candidates ?? [];
  const candidateCount =
    edge.candidate_count === null || edge.candidate_count === undefined
      ? null
      : edge.candidate_count;

  if (edge.provenance === 'declared') {
    return {
      kind: 'declared_direct',
      label: edge.dependent_name || edge.dependent_id,
      candidates: [],
      candidateCount,
      resolvedAgent: null,
      ambiguous: false,
      detail: 'A config field names this dependent directly, so no attribution step was needed.',
    };
  }

  if (edge.attribution === 'ambiguous') {
    return {
      kind: 'ambiguous',
      label: `${candidates.length} possible agents · ${NOT_NARROWED}`,
      candidates,
      candidateCount,
      resolvedAgent: null,
      ambiguous: true,
      detail:
        `The log recorded the role, and ${candidates.length} fleet agents share it. ` +
        'Every candidate is listed and none is chosen: naming one would fabricate a ' +
        'dependency and leave the others looking retirement-safe.',
    };
  }

  if (edge.attribution === 'unique') {
    if (candidates.length === 1) {
      return {
        kind: 'unique',
        label: candidates[0],
        candidates,
        candidateCount,
        resolvedAgent: candidates[0],
        ambiguous: false,
        detail: 'Exactly one fleet agent occupies this role, so the attribution is certain.',
      };
    }
    // A 'unique' verdict that does not arrive with exactly one candidate is a contradiction.
    // Degrade to uncertain rather than inventing the missing half.
    return {
      kind: 'ambiguous',
      label: `${candidates.length} candidate(s) under a 'unique' verdict · ${NOT_NARROWED}`,
      candidates,
      candidateCount,
      resolvedAgent: null,
      ambiguous: true,
      detail:
        "The payload claims a unique attribution but lists " +
        `${candidates.length} candidate(s). The two disagree, so no agent is named.`,
    };
  }

  if (edge.attribution === 'no_fleet_occupant') {
    return {
      kind: 'no_fleet_occupant',
      label: 'not a governed fleet agent',
      candidates,
      candidateCount,
      resolvedAgent: null,
      ambiguous: false,
      detail:
        'An application role, a knowledge-base execution role or a human session. Real ' +
        'traffic and a real dependent, just not a governed agent. This is NOT a failed read.',
    };
  }

  return {
    kind: 'unrecorded',
    label: NOT_MEASURED,
    candidates,
    candidateCount,
    resolvedAgent: null,
    ambiguous: true,
    detail: 'The payload carried no attribution verdict for this observed edge.',
  };
}

/** Every observed edge whose attribution is genuinely uncertain, across all rows. */
export function ambiguousEdges(
  rows: AwsModelDependencyRow[],
): Array<{ modelId: string; edge: AwsModelDependencyEdge; attribution: EdgeAttribution }> {
  const out: Array<{ modelId: string; edge: AwsModelDependencyEdge; attribution: EdgeAttribution }> = [];
  for (const row of rows) {
    for (const edge of row.observed_edges ?? []) {
      const attribution = edgeAttribution(edge);
      if (attribution.ambiguous) out.push({ modelId: row.model_id, edge, attribution });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Edge counts. Kept SEPARATE by provenance — a single "dependents" number is the
// collapse this module exists to prevent.
// ---------------------------------------------------------------------------

export interface EdgeMix {
  declared: number;
  observed: number;
  /** Rendered as two numbers with two words, never as one total. */
  label: string;
}

export function edgeMix(row: AwsModelDependencyRow): EdgeMix {
  const declared = row.declared_count ?? 0;
  const observed = row.observed_count ?? 0;
  return {
    declared,
    observed,
    label: `${declared} declared · ${observed} observed`,
  };
}

// ---------------------------------------------------------------------------
// Numbers that may not have been measured.
// ---------------------------------------------------------------------------

/**
 * Format a count that may be unmeasured. There is NO numeric fallback on purpose.
 *
 * `0` is a real finding and renders as "0". `null`/`undefined` means a read did not answer
 * and renders as text a reader cannot mistake for a count.
 */
export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  return value.toLocaleString();
}

export function isMeasured(value: number | null | undefined): boolean {
  return value !== null && value !== undefined;
}

/**
 * A row's observed invocation total.
 *
 * `observed_invocations` is null when the invocation-log read did not answer. A declared
 * edge carries no traffic claim at all, so a declared-only model legitimately reports a
 * measured 0 once that read HAS answered — and that 0 means "no traffic in the window",
 * not "no dependency".
 */
export function observedInvocationsLabel(
  row: AwsModelDependencyRow,
  windowHours: number | null | undefined,
): { text: string; measured: boolean; note: string } {
  if (!isMeasured(row.observed_invocations)) {
    return {
      text: NOT_MEASURED,
      measured: false,
      note: 'The invocation-log read did not answer, so traffic on this model is unknown — not zero.',
    };
  }
  const windowNote = isMeasured(windowHours)
    ? `over the last ${Math.round((windowHours as number) / 24)} days`
    : 'over an unpublished window';
  return {
    text: formatCount(row.observed_invocations),
    measured: true,
    note: `Summed across this model's observed edges ${windowNote}.`,
  };
}

/** Tri-state use-case resolution. `false` (dangling) and `null` (unreadable) differ. */
export function workloadLabel(w: AwsDependencyWorkloadRef): {
  text: string;
  state: 'resolved' | 'dangling' | 'unreadable';
  detail: string;
} {
  if (w.resolved === true) {
    return {
      text: w.use_case_name || w.use_case_id,
      state: 'resolved',
      detail: w.owner ? `Owner: ${w.owner}` : 'Resolved against the prioritization registry.',
    };
  }
  if (w.resolved === false) {
    return {
      text: `${w.use_case_id} · dangling`,
      state: 'dangling',
      detail: 'The registry answered and holds no such use case. A real governance finding.',
    };
  }
  return {
    text: `${w.use_case_id} · ${NOT_MEASURED}`,
    state: 'unreadable',
    detail: 'The prioritization registry did not answer, so this tag is neither resolved nor dangling.',
  };
}

// ---------------------------------------------------------------------------
// The retirement question. The whole reason this surface exists.
// ---------------------------------------------------------------------------

export const RETIREMENT_LABEL: Record<RetirementSignal, string> = {
  has_dependents: 'Has dependents',
  no_dependents_measured: 'No dependents (measured)',
  unknown: 'Unknown — we could not look',
};

export const RETIREMENT_CLASS: Record<RetirementSignal, string> = {
  has_dependents: 'bg-rose-100 text-rose-700 border-rose-200/70',
  // Green only for the MEASURED none. `unknown` gets the dashed slate of every other
  // unmeasured thing on this surface, so it can never be mistaken for this arm.
  no_dependents_measured: 'bg-emerald-50 text-emerald-700 border-emerald-200/70',
  unknown: 'bg-slate-100 text-slate-600 border-slate-300/70 border-dashed',
};

export interface RetirementVerdict {
  signal: RetirementSignal;
  label: string;
  /**
   * True ONLY for `no_dependents_measured`. An `unknown` row is NOT safe to act on, and
   * this boolean is the single place that decision is made so it cannot drift between a
   * badge, a filter and a count.
   */
  safeToRetire: boolean;
  /** What a reader should do, phrased as an instruction. */
  guidance: string;
  /** The backend's own sentence about which reads answered. */
  reason: string;
  className: string;
}

export function retirementVerdict(row: AwsModelDependencyRow): RetirementVerdict {
  const signal = row.retirement_signal;
  if (signal === 'has_dependents') {
    return {
      signal,
      label: RETIREMENT_LABEL.has_dependents,
      safeToRetire: false,
      guidance: 'Something measured depends on this model. Retiring it breaks the dependents listed below.',
      reason: row.retirement_reason,
      className: RETIREMENT_CLASS.has_dependents,
    };
  }
  if (signal === 'no_dependents_measured') {
    return {
      signal,
      label: RETIREMENT_LABEL.no_dependents_measured,
      safeToRetire: true,
      guidance: 'Every dependency read answered and named nothing. This is a retire signal.',
      reason: row.retirement_reason,
      className: RETIREMENT_CLASS.no_dependents_measured,
    };
  }
  return {
    signal: 'unknown',
    label: RETIREMENT_LABEL.unknown,
    safeToRetire: false,
    guidance:
      'A dependency read did not answer, so this is NOT "no dependents" — it is "we could ' +
      'not look". Unsafe to retire on this evidence.',
    reason: row.retirement_reason,
    className: RETIREMENT_CLASS.unknown,
  };
}

export interface RetirementBuckets {
  hasDependents: number;
  noneMeasured: number;
  /** Counted and published separately. Never folded into noneMeasured. */
  unknown: number;
  total: number;
}

export function retirementBuckets(rows: AwsModelDependencyRow[]): RetirementBuckets {
  let hasDependents = 0;
  let noneMeasured = 0;
  let unknown = 0;
  for (const row of rows) {
    const v = retirementVerdict(row);
    if (v.signal === 'has_dependents') hasDependents += 1;
    else if (v.signal === 'no_dependents_measured') noneMeasured += 1;
    else unknown += 1;
  }
  return { hasDependents, noneMeasured, unknown, total: rows.length };
}

/**
 * The models it is safe to propose retiring.
 *
 * Filtered on the SIGNAL, never on `edges.length === 0`. A degraded read therefore moves
 * rows OUT of this list, which is the safe direction: the shortlist shrinks as visibility
 * drops instead of filling up with models nobody could see dependents for.
 */
export function retirementShortlist(rows: AwsModelDependencyRow[]): AwsModelDependencyRow[] {
  return rows.filter((r) => retirementVerdict(r).safeToRetire);
}

/** Rows a reader must not act on because a read failed. The shortlist's shadow. */
export function unknownRetirementRows(rows: AwsModelDependencyRow[]): AwsModelDependencyRow[] {
  return rows.filter((r) => retirementVerdict(r).signal === 'unknown');
}

/**
 * Whether a retirement shortlist is meaningful at all.
 *
 * Without the onboarding spine, `rows` covers only models an edge NAMED, which is the
 * opposite population from the one a retirement review needs: every row would have
 * dependents by construction and the shortlist would be empty for a structural reason
 * rather than a measured one.
 */
export function shortlistComputable(resp: AwsModelDependenciesResponse): {
  computable: boolean;
  reason: string;
} {
  if (!resp.population_measured) {
    return {
      computable: false,
      reason:
        'The model population read did not answer, so these rows cover only models an edge ' +
        'named. A retirement shortlist is not computable from that — it would be empty by ' +
        'construction, not by measurement.',
    };
  }
  return {
    computable: true,
    reason: `Population from ${resp.population_source || 'an unpublished source'}.`,
  };
}

// ---------------------------------------------------------------------------
// Denominators and degraded reads.
// ---------------------------------------------------------------------------

export interface CoverageLine {
  label: string;
  /** Numerator and denominator in one string, or NOT_MEASURED. Never a bare numerator. */
  text: string;
  measured: boolean;
  method: string;
}

/**
 * The denominators, each beside its numerator.
 *
 * A dependency list that shows only what it FOUND reads as complete when it is not:
 * measured on this account, 22 of 38 fleet agents have any model edge and 16 do not, and
 * those 16 are not model-free — their model is unmeasurable.
 */
export function coverageLines(resp: AwsModelDependenciesResponse): CoverageLine[] {
  const c = resp.coverage ?? {};
  const pair = (num: number | null | undefined, den: number | null | undefined): string => {
    if (!isMeasured(num) || !isMeasured(den)) return NOT_MEASURED;
    return `${(num as number).toLocaleString()} of ${(den as number).toLocaleString()}`;
  };
  const lines: CoverageLine[] = [
    {
      label: 'Models with any dependency edge',
      text: pair(c.models_with_any_edge, c.models_total),
      measured: resp.population_measured && isMeasured(c.models_with_any_edge),
      method: `Population from ${resp.population_source || 'an unpublished source'}; an edge is declared or observed.`,
    },
    {
      label: 'Fleet agents with a model edge',
      text: pair(c.fleet_agents_with_model_edge, c.fleet_agents_total),
      measured: resp.fleet_measured && isMeasured(c.fleet_agents_with_model_edge),
      method:
        'The remainder are NOT model-free: AgentCore declares no model field, so an agent ' +
        'with no traffic in the window has no measurable edge of either kind.',
    },
    {
      label: 'Classic agents declaring a model',
      text: pair(c.classic_agents_with_declared_model, c.classic_agents_total),
      measured: resp.classic_agents_measured,
      method: 'bedrock-agent:GetAgent.agent.foundationModel — a config field.',
    },
    {
      label: 'Knowledge bases declaring a model',
      text: pair(c.knowledge_bases_with_declared_model, c.knowledge_bases_total),
      measured: resp.knowledge_bases_measured,
      method: 'bedrock-agent:GetKnowledgeBase embeddingModelArn — a config field.',
    },
    {
      label: 'Application inference profiles',
      text: formatCount(c.application_profiles_total),
      measured: resp.profiles_measured,
      method: "bedrock:ListInferenceProfiles(typeEquals='APPLICATION'). Omitting typeEquals makes all of them invisible.",
    },
    {
      label: 'Observed role groups matched to the fleet',
      text: pair(c.observed_role_groups_matched_to_fleet, c.observed_role_groups_total),
      measured: resp.observed_measured && isMeasured(c.observed_role_groups_matched_to_fleet),
      method: 'The unmatched remainder are real dependents that are not governed fleet agents.',
    },
    {
      label: 'Invocations joinable to a role',
      text: pair(c.invocations_with_a_role, c.invocations_in_window),
      measured: resp.observed_measured && isMeasured(c.invocations_with_a_role),
      method:
        'Logs Insights over /aws/bedrock/model-invocations, grouped by modelId x identity.arn. ' +
        'Rows without a parseable assumed-role identity are unjoinable, so observed coverage is a FLOOR.',
    },
    {
      label: 'Agents carrying a use-case tag',
      text: pair(c.workload_tagged_agents, c.fleet_agents_total),
      measured: resp.workloads_measured && isMeasured(c.workload_tagged_agents),
      method: 'The ava:use-case-id tag read, which is independent of the registry read below.',
    },
    {
      label: 'Use-case tags resolving in the registry',
      text: pair(c.workload_resolved_agents, c.workload_tagged_agents),
      measured: resp.workload_registry_measured && isMeasured(c.workload_resolved_agents),
      method:
        'The prioritization registry. When it does not answer, no dangling count is ' +
        'published — an unreadable registry must never report every tagged agent as dangling.',
    },
  ];
  return lines;
}

/**
 * The attribution FLOOR disclosure.
 *
 * `role_walk_agents_discovered` below `fleet_agents_total` means the execution-role walk
 * stopped paginating, so observed attribution covers only part of the fleet. It is
 * published separately from the denominator on purpose: were it the denominator, a worse
 * read would shrink the denominator too and coverage would look BETTER the blinder we got.
 */
export function roleWalkFloor(resp: AwsModelDependenciesResponse): {
  partial: boolean;
  text: string;
} {
  const c = resp.coverage ?? {};
  const walked = c.role_walk_agents_discovered;
  const total = c.fleet_agents_total;
  if (!isMeasured(walked) || !isMeasured(total)) {
    return {
      partial: false,
      text: 'The extent of the execution-role walk was not published, so observed attribution may be partial.',
    };
  }
  if ((walked as number) < (total as number)) {
    return {
      partial: true,
      text:
        `The execution-role walk reached ${walked} of ${total} agents, so every observed ` +
        'attribution below is a FLOOR, not a count.',
    };
  }
  return {
    partial: false,
    text: `The execution-role walk reached all ${total} agents.`,
  };
}

/** Every read that did not answer, named. A blind graph must not look like a clean one. */
export function degradedReads(resp: AwsModelDependenciesResponse): string[] {
  const out: string[] = [];
  if (!resp.population_measured) {
    out.push('Model population (onboarding spine) — rows cover only models an edge named, so the retirement shortlist is not computable.');
  }
  if (!resp.classic_agents_measured) {
    out.push('Bedrock agent configs (GetAgent) — declared agent edges are missing, not absent.');
  }
  if (!resp.knowledge_bases_measured) {
    out.push('Knowledge base configs (GetKnowledgeBase) — declared embedding-model edges are missing, not absent.');
  }
  if (!resp.profiles_measured) {
    out.push("Inference profiles (ListInferenceProfiles typeEquals='APPLICATION') — declared profile edges are missing, not absent.");
  }
  if (!resp.observed_measured) {
    out.push('Invocation log join (Logs Insights) — every observed edge list is empty FOR WANT OF A READ, so traffic-only dependents are invisible.');
  }
  if (!resp.fleet_measured) {
    out.push('Fleet walk — the agent denominator is unknown, so "N of M agents" cannot be stated.');
  }
  if (!resp.fleet_roles_measured) {
    out.push('Execution-role resolution — observed edges cannot be attributed to agents at all.');
  }
  if (!resp.workloads_measured) {
    out.push('Use-case tag read — which agents carry an ava:use-case-id is unknown.');
  }
  if (!resp.workload_registry_measured) {
    out.push('Prioritization registry — use-case names and owners are unavailable and no tag can be called dangling.');
  }
  return out;
}

/** Bounds that actually bit, which turn every count below them into a floor. */
export function fanOutWarnings(resp: AwsModelDependenciesResponse): string[] {
  const f = resp.fan_out;
  if (!f) return [];
  const out: string[] = [];
  if (f.hit_agents_cap) {
    out.push(`The agent cap of ${f.agents_cap} was reached, so part of the fleet was never read.`);
  }
  if (f.hit_deadline) {
    out.push(`The ${f.deadline_seconds}s deadline was reached, so the read stopped early and every count is a floor.`);
  }
  if (f.observed_rows_truncated) {
    out.push('The Logs Insights grouping hit its row cap, so a model with no observed edge may simply have fallen off the list.');
  }
  return out;
}

// ---------------------------------------------------------------------------
// The third word, at class level.
// ---------------------------------------------------------------------------

export interface AbsentDisclosure {
  kindLabel: string;
  populationText: string;
  probe: string;
  reason: string;
  /** The sentence that stops a class-level absence reading as a measured zero. */
  warning: string;
}

/**
 * The `absent` provenance, rendered.
 *
 * Measured 2026-11-02: all 38 AgentCore runtimes were walked recursively and declare a
 * model in NO field at any depth, because the choice lives inside the S3 code artifact.
 * Without this block those runtimes read as runtimes that use no model.
 */
export function absentDisclosures(resp: AwsModelDependenciesResponse): AbsentDisclosure[] {
  return (resp.absent_declared_classes ?? []).map((a: AwsAbsentDeclaration) => ({
    kindLabel: dependentKindLabel(a.dependent_kind),
    populationText: isMeasured(a.population)
      ? `${(a.population as number).toLocaleString()} in this region`
      : `population ${NOT_MEASURED}`,
    probe: a.probe,
    reason: a.reason,
    warning:
      `These cannot declare a model at all, so ${a.declared_edges_found} declared edges is ` +
      'not a finding about them. "We cannot see it" is NOT "there is nothing there" — their ' +
      'dependencies can only ever be OBSERVED.',
  }));
}

// ---------------------------------------------------------------------------
// Row ordering and selection.
// ---------------------------------------------------------------------------

/** Rows carrying at least one edge of either kind, heaviest first. */
export function rowsWithEdges(rows: AwsModelDependencyRow[]): AwsModelDependencyRow[] {
  return rows
    .filter((r) => (r.declared_count ?? 0) > 0 || (r.observed_count ?? 0) > 0)
    .sort((a, b) => {
      const byEdges =
        (b.declared_count ?? 0) + (b.observed_count ?? 0) -
        ((a.declared_count ?? 0) + (a.observed_count ?? 0));
      if (byEdges !== 0) return byEdges;
      return a.model_id.localeCompare(b.model_id);
    });
}

/** The model to open on: the heaviest dependency footprint, or null when there is none. */
export function defaultSelectedModelId(rows: AwsModelDependencyRow[]): string | null {
  const withEdges = rowsWithEdges(rows);
  if (withEdges.length > 0) return withEdges[0].model_id;
  return rows.length > 0 ? rows[0].model_id : null;
}

/**
 * The one-line impact answer for a model, with its denominators inline.
 *
 * Deliberately does not produce a single "dependents: N" figure. The two provenances have
 * different reliability, and one number would make a config fact and a traffic inference
 * indistinguishable.
 */
export function impactSummary(
  row: AwsModelDependencyRow,
  resp: AwsModelDependenciesResponse,
): string {
  const mix = edgeMix(row);
  const inv = observedInvocationsLabel(row, resp.window_hours);
  const parts = [mix.label];
  parts.push(
    row.agents_ambiguous > 0
      ? `${row.agents_unique} fleet agent(s) certain · ${row.agents_ambiguous} possible`
      : `${row.agents_unique} fleet agent(s) certain`,
  );
  parts.push(`${inv.text} observed invocation(s)`);
  return parts.join(' · ');
}

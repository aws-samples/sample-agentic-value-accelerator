/**
 * useDataLineage — the hook behind `/govern/data/lineage`. ONE lineage hook, by design.
 *
 * WHAT THIS REPLACED, AND WHY THE DUPLICATE HAD TO GO
 * ---------------------------------------------------
 * This hook used to synthesise its own topology: it pulled `trail/ai-callers`,
 * `invocation-safety/telemetry`, `/guardrails` and `/deployments` and paired them by
 * MODULO INDEX into a Caller -> Agent -> Guardrail -> Model -> Response chain. Nothing in
 * any of those four feeds asserts those edges, so every edge on the page was invented.
 *
 * It also carried its own guardrail join — `const hasGuardrails = activeGuardrails.length
 * > 0`, then `hasGuardrail: hasGuardrails` on EVERY flow. `unprotectedFlows` was therefore
 * structurally 0: the page could not render an unprotected flow even if every deployment in
 * the account were unguardrailed. Meanwhile `useDataGovernance` grew a correctly-bound
 * `lineageFlows` with the per-deployment resolver — and it had ZERO consumers. The fix had
 * landed on dead code while the rendered twin stayed broken, which is exactly the drift a
 * duplicated join invites.
 *
 * The duplication is now ended at the real seam: the join lives ONCE, in
 * `useDataGovernance`'s `resolveBoundGuardrail` / `deriveProtectionStatus`, and this hook
 * IMPORTS it. `useDataGovernance.lineageFlows` is deleted. A future correction to the
 * binding cannot land on only one of the two surfaces again, because there is only one.
 *
 * WHAT IS MEASURED HERE
 * ---------------------
 * 1. ML provenance graph — `GET /govern/sagemaker/lineage` (ListArtifacts + ListContexts +
 *    ListAssociations). Real artifact/context nodes and real association edges. This
 *    endpoint already existed and was read by `useModelLineage` only; this page ignored it
 *    and fabricated instead.
 * 2. Per-deployment guardrail protection — `parameters.GUARDRAIL_ID` resolved against
 *    `guardrail.guardrail_id` through the shared resolver. THREE states, never two:
 *    bound-and-resolved, no `GUARDRAIL_ID` (measured absent), dangling/unreadable (null).
 *    The TEMPLATE STORE behind that resolution has its own provenance read
 *    (`GET /guardrails/store-status`, published as `templateStore`): `GET /guardrails`
 *    returns the same `[]` for an empty table and for a table that could not be read, so
 *    without it an unreadable store rendered as "0 protected" and charged every
 *    referencing deployment to "matches no known template". Measured 2026-12-08, the table
 *    does not exist in any probed region, so that was the live state.
 * 3. Observed activity — CloudTrail AI callers and Bedrock invocation telemetry, rendered
 *    as the AGGREGATES they are. They are no longer wired into a topology, because the
 *    wiring was the fabrication.
 *
 * WHAT IS NOT COVERED, AND BY WHAT
 * --------------------------------
 * SageMaker Lineage records ML BUILD/DEPLOY provenance: datasets, container images, model
 * packages, endpoint and model-group contexts. It has no per-request edges and no guardrail
 * entities, so runtime request lineage (which caller's request reached which model through
 * which guardrail) is genuinely out of its reach. That one panel keeps a Mock badge and
 * renders no data — see `RUNTIME_LINEAGE_INTEGRATION`.
 */

import { useState, useEffect, useMemo, useCallback } from 'react';
import { deploymentsApi, guardrailsApi } from '../../../api/client';
import type { AwsGuardrailStoreStatus } from '../../../api/client';
import type { Deployment, GuardrailTemplate } from '../../../types';
import {
  resolveBoundGuardrail,
  deriveProtectionStatus,
  type GuardrailProtectionStatus,
} from './useDataGovernance';
// The template store's provenance, shared with `useGuardrailMetrics` rather than
// re-derived. `GET /guardrails` cannot tell "no templates" from "table unreadable"; the
// sibling route `GET /guardrails/store-status` can, and every protection count on this
// page is taken over that list.
import { templateStoreRead, templateDerivedCount } from '../useGuardrailMetrics';
import type { GuardrailTemplateStoreRead } from '../useGuardrailMetrics';

const API_BASE = import.meta.env.VITE_API_URL || '';

/**
 * The integration that would supply runtime request lineage. SageMaker Lineage cannot:
 * it has no per-request entity and no guardrail entity.
 */
export const RUNTIME_LINEAGE_INTEGRATION =
  'Runtime request lineage: OpenLineage / Amazon DataZone / AWS Glue';

// ───────────────────────── ML provenance graph (measured) ─────────────────────────

export type MlLineageKind =
  | 'dataset'
  | 'model'
  | 'image'
  | 'model-group'
  | 'endpoint'
  | 'job'
  | 'deployment'
  | 'other';

export interface MlLineageNode {
  id: string;
  /** The SageMaker ARN. Account id arrives already masked from the backend. */
  arn: string;
  kind: MlLineageKind;
  /** The raw SageMaker type string (`DataSet`, `ModelGroup`, `SageMakerTrainingJob`, ...). */
  entityType: string;
  label: string;
  detail: string;
  sourceUri: string | null;
  createdAt: string | null;
  /**
   * True when this node was NOT returned by ListArtifacts/ListContexts and is known only
   * because an association names it.
   *
   * This is a real property of the endpoint, not a shortcut: `/govern/sagemaker/lineage`
   * composes from ListArtifacts + ListContexts, and SageMaker's third lineage entity type
   * (trial components — training/processing job runs) is not enumerated. In this account 12
   * of 15 associations have at least one endpoint of that kind. Dropping those edges would
   * discard most of the real graph; inventing names for them would be a fabrication. So the
   * node carries the type the ASSOCIATION itself declares and is flagged as
   * reference-only, and the counts below report it separately.
   */
  referenceOnly: boolean;
}

export interface MlLineageEdge {
  id: string;
  sourceId: string;
  destinationId: string;
  associationType: string;
}

export interface MlLineageGraph {
  nodes: MlLineageNode[];
  edges: MlLineageEdge[];
  /** Entities the endpoint ENUMERATED (ListArtifacts / ListContexts). */
  artifactCount: number;
  contextCount: number;
  associationCount: number;
  /** Nodes present only as an association endpoint — see `MlLineageNode.referenceOnly`. */
  referenceOnlyNodeCount: number;
  live: boolean;
  source: string | null;
  note: string | null;
}

const EMPTY_GRAPH: MlLineageGraph = {
  nodes: [],
  edges: [],
  artifactCount: 0,
  contextCount: 0,
  associationCount: 0,
  referenceOnlyNodeCount: 0,
  live: false,
  source: null,
  note: null,
};

// ───────────────────── Per-deployment protection (three states) ─────────────────────

/**
 * Exactly three states. `'unknown'` is NOT a synonym for `'unprotected'`: it means the
 * deployment names a `GUARDRAIL_ID` that resolves to no guardrail template this platform
 * can read, so something IS attached in AWS and neither claim is a measurement.
 */
export type ProtectionState = 'protected' | 'unprotected' | 'unknown';

export interface DeploymentProtectionFlow {
  deploymentId: string;
  deploymentName: string;
  templateId: string;
  deploymentStatus: string;
  awsRegion: string;
  createdAt: string;
  /** Tri-state flags straight from the shared `deriveProtectionStatus`. */
  protectionStatus: GuardrailProtectionStatus;
  /** The same thing collapsed to one of three labels for rendering. Never two. */
  protectionState: ProtectionState;
  boundGuardrailName: string | null;
  boundGuardrailStatus: string | null;
  /** `null` means UNKNOWN (dangling reference), never a measured zero. */
  piiTypeCount: number | null;
  contentFilterCount: number | null;
  /** Non-null is a real integrity defect: a `GUARDRAIL_ID` matching no known template. */
  danglingGuardrailId: string | null;
}

/** Exported for tests: the two-state collapse is the defect, so it needs direct coverage. */
export function toProtectionState(status: GuardrailProtectionStatus): ProtectionState {
  // `=== null` on purpose. `status.hasGuardrails ? ... : ...` would fold unknown into
  // unprotected, which is the two-state collapse this type exists to prevent.
  if (status.hasGuardrails === null) return 'unknown';
  return status.hasGuardrails ? 'protected' : 'unprotected';
}

/**
 * Per-deployment protection flows. Pure, and exported so the RENDERED path is testable —
 * the original defect survived because the only tested copy of this join was the one
 * nothing rendered.
 */
export function buildProtectionFlows(
  deployments: Deployment[],
  guardrails: GuardrailTemplate[],
): DeploymentProtectionFlow[] {
  // Matches `useDataGovernance`: a `deleted` template describes nothing that still exists,
  // so a deployment pointing at one is a DANGLING reference (unknown), not an unguardrailed
  // deployment.
  const resolvable = guardrails.filter(g => g.status !== 'deleted');

  return deployments.map(d => {
    // THE shared resolver. Not a local copy — see this file's header.
    const binding = resolveBoundGuardrail(d, resolvable);
    const protectionStatus = deriveProtectionStatus(binding);
    const { boundGuardrail, danglingGuardrailId } = binding;

    return {
      deploymentId: d.deployment_id,
      deploymentName: d.deployment_name,
      templateId: d.template_id,
      deploymentStatus: d.status,
      awsRegion: d.aws_region,
      createdAt: d.created_at,
      protectionStatus,
      protectionState: toProtectionState(protectionStatus),
      boundGuardrailName: boundGuardrail?.name ?? null,
      boundGuardrailStatus: boundGuardrail?.status ?? null,
      // `null` (not 0) when the reference dangles: that guardrail's config is genuinely
      // unreadable here, and 0 would render as a measured zero.
      piiTypeCount: danglingGuardrailId ? null : boundGuardrail?.pii_entities?.length ?? 0,
      contentFilterCount: danglingGuardrailId ? null : boundGuardrail?.content_filters?.length ?? 0,
      danglingGuardrailId,
    };
  });
}

// ───────────────────────── Observed activity (aggregates) ─────────────────────────

export interface ObservedCaller {
  identity: string;
  /**
   * CloudTrail event count for this identity. `null` when the field is absent — it is NOT
   * back-filled with an even division of the fleet total, which is what this hook used to
   * do via `caller.call_count || Math.floor(total / callers.length)`. That estimate was
   * rendered under a count label for every caller, because the real field is `event_count`
   * and `call_count` never existed in the payload.
   */
  eventCount: number | null;
  sources: string[];
  topActions: string[];
  lastSeen: string | null;
  recognized: boolean | null;
}

export interface ObservedModel {
  modelId: string;
  /** `null` when absent. Never substituted with a different metric. */
  calls: number | null;
  guardrailIntervened: number | null;
}

export interface ObservedActivity {
  /** `null` when the CloudTrail feed did not resolve. `[]` means a measured zero callers. */
  callers: ObservedCaller[] | null;
  callerWindowHours: number | null;
  callersNote: string | null;
  /** `null` when the telemetry feed did not resolve — rendered as an em dash, not as 0. */
  totalInvocations: number | null;
  models: ObservedModel[] | null;
  invocationWindowDays: number | null;
  invocationsNote: string | null;
}

// ───────────────────────────── Feeds, stats, result ─────────────────────────────

export type LineageSourceKey =
  | 'sagemaker-lineage'
  | 'deployments'
  | 'guardrails'
  | 'cloudtrail-callers'
  | 'invocation-telemetry';

export interface LineageSourceFeed {
  key: LineageSourceKey;
  label: string;
  /**
   * Did this feed RESOLVE. A successful read that returned zero rows is live — it is a
   * measurement of zero. The old `liveCount` incremented on `length > 0` and never counted
   * `deployments` at all, so it could only ever reach 3 while the header advertised 4.
   */
  live: boolean;
  note: string | null;
}

export interface LineageStats {
  // ML provenance graph
  artifacts: number;
  contexts: number;
  associations: number;
  /**
   * Per-deployment protection. The three buckets sum to `totalFlows` ONLY when the
   * guardrail template store was read — see the two nullable fields below.
   */
  totalFlows: number;
  /**
   * Deployments whose `GUARDRAIL_ID` resolved to a known template, or NULL when the
   * template store was not read. Resolution runs against that list, so an unreadable store
   * resolves nothing and this would publish 0 — "not one deployment is protected" over a
   * table nobody could reach.
   */
  protectedFlows: number | null;
  /**
   * Deployments naming no `GUARDRAIL_ID` at all. A plain `number`: the deploy record is
   * itself the register of what was attached, so this bucket is measured WITHOUT the
   * template store and is the one protection figure an unreadable store does not touch.
   */
  unprotectedFlows: number;
  /**
   * Deployments naming a `GUARDRAIL_ID` that resolved to nothing, or NULL when the store
   * was not read. Null rather than a count, because the rendered meaning of this bucket is
   * "set but matches no known template" — a CAUSE that an unread store cannot establish,
   * and over one every referencing deployment would land here.
   */
  unknownProtectionFlows: number | null;
  // Observed activity. `null` = feed unavailable, distinct from a measured 0.
  callers: number | null;
  models: number | null;
  totalInvocations: number | null;
}

export interface DataLineageResult {
  loading: boolean;
  /** Set only when EVERY feed failed. A single failed feed degrades that feed, not the page. */
  error: string | null;
  graph: MlLineageGraph;
  flows: DeploymentProtectionFlow[];
  activity: ObservedActivity;
  stats: LineageStats;
  /**
   * Provenance of the guardrail TEMPLATE store, in the module's shared `SourceRenderState`
   * vocabulary. `pending` → em dash, `measured` → the number (a real `0` included) under a
   * Live badge, `unmeasured` → `NOT_MEASURED` plus `NotMeasuredChip` carrying `note`.
   *
   * REQUIRED READING for any row-level protection claim too, not just the counters: over an
   * unread store every `protectionState: 'unknown'` row carries a `danglingGuardrailId`
   * that is NOT evidence of a dangling reference. Pass `note` through verbatim.
   */
  templateStore: GuardrailTemplateStoreRead;
  sources: LineageSourceFeed[];
  liveSourcesCount: number;
  totalSourcesCount: number;
  refresh: () => void;
}

// ─────────────────────────────── Fetch helpers ───────────────────────────────

async function fetchJson(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Raw shapes, typed against what the running backend actually returns. */
export interface RawSageMakerLineage {
  artifacts?: {
    artifact_arn?: string;
    artifact_name?: string;
    artifact_type?: string;
    source_uri?: string | null;
    creation_time?: string | null;
  }[];
  contexts?: {
    context_arn?: string;
    context_name?: string;
    context_type?: string;
    source_uri?: string | null;
    creation_time?: string | null;
  }[];
  associations?: {
    source_arn?: string;
    destination_arn?: string;
    association_type?: string;
    source_type?: string;
    destination_type?: string;
  }[];
  total?: number;
  live?: boolean;
  source?: string;
  note?: string | null;
}

interface RawAiCallers {
  callers?: {
    identity?: string;
    event_count?: number | null;
    sources?: string[];
    top_actions?: string[];
    last_seen?: string | null;
    recognized?: boolean | null;
  }[];
  window_hours?: number | null;
  live?: boolean;
  note?: string | null;
}

interface RawInvocationTelemetry {
  total_calls?: number | null;
  by_model?: { model_id?: string; calls?: number | null; guardrail_intervened?: number | null }[];
  window_days?: number | null;
  live?: boolean;
  note?: string | null;
}

interface RawFeeds {
  lineage: RawSageMakerLineage | null;
  deployments: Deployment[] | null;
  guardrails: GuardrailTemplate[] | null;
  /**
   * Provenance of `guardrails`, held in the SAME state object as the rows it describes so
   * no render can ever serve one without the other. `null` means the provenance read
   * itself did not answer, which is not the same as "the store is fine".
   */
  storeStatus: AwsGuardrailStoreStatus | null;
  callers: RawAiCallers | null;
  invocations: RawInvocationTelemetry | null;
}

// ─────────────────────────────── Graph assembly ───────────────────────────────

/** SageMaker entity type -> display kind. Unknown strings fall to `'other'`, never guessed. */
function entityKind(entityType: string | undefined): MlLineageKind {
  switch (entityType) {
    case 'DataSet':
      return 'dataset';
    case 'Model':
    case 'ModelArtifact':
      return 'model';
    case 'Image':
      return 'image';
    case 'ModelGroup':
      return 'model-group';
    case 'Endpoint':
      return 'endpoint';
    case 'ModelDeployment':
      return 'deployment';
    case 'SageMakerTrainingJob':
    case 'SageMakerProcessingJob':
    case 'SageMakerTransformJob':
      return 'job';
    default:
      return 'other';
  }
}

/** Last meaningful segment of an ARN or S3/ECR URI, for a readable label. */
function shortLabel(value: string): string {
  const afterSlash = value.split('/').filter(Boolean).pop() ?? value;
  return afterSlash.split(':').filter(Boolean).pop() ?? afterSlash;
}

/** Pure, and exported for tests: the edge-retention behaviour above needs direct coverage. */
export function buildGraph(raw: RawSageMakerLineage | null): MlLineageGraph {
  if (!raw) return EMPTY_GRAPH;

  const byId = new Map<string, MlLineageNode>();
  const artifacts = raw.artifacts ?? [];
  const contexts = raw.contexts ?? [];
  const associations = raw.associations ?? [];

  for (const a of artifacts) {
    const arn = a.artifact_arn || a.artifact_name;
    if (!arn) continue;
    const entityType = a.artifact_type ?? 'Artifact';
    byId.set(arn, {
      id: arn,
      arn,
      kind: entityKind(entityType),
      entityType,
      // SageMaker names unnamed artifacts after their own ARN; the source URI is the
      // human-meaningful identifier in that case.
      label: shortLabel(a.source_uri || a.artifact_name || arn),
      detail: a.source_uri ?? entityType,
      sourceUri: a.source_uri ?? null,
      createdAt: a.creation_time ?? null,
      referenceOnly: false,
    });
  }

  for (const c of contexts) {
    const arn = c.context_arn || c.context_name;
    if (!arn) continue;
    const entityType = c.context_type ?? 'Context';
    byId.set(arn, {
      id: arn,
      arn,
      kind: entityKind(entityType),
      entityType,
      label: c.context_name ?? shortLabel(arn),
      detail: c.source_uri ?? entityType,
      sourceUri: c.source_uri ?? null,
      createdAt: c.creation_time ?? null,
      referenceOnly: false,
    });
  }

  const edges: MlLineageEdge[] = [];
  associations.forEach((assoc, idx) => {
    const { source_arn: src, destination_arn: dst } = assoc;
    if (!src || !dst) return;

    // An association endpoint the enumeration did not return still has a MEASURED type,
    // declared by the association itself. Record it rather than drop the edge.
    for (const [arn, entityType] of [
      [src, assoc.source_type] as const,
      [dst, assoc.destination_type] as const,
    ]) {
      if (byId.has(arn)) continue;
      const resolvedType = entityType ?? 'Unknown';
      byId.set(arn, {
        id: arn,
        arn,
        kind: entityKind(resolvedType),
        entityType: resolvedType,
        label: shortLabel(arn),
        detail: `${resolvedType} — known only by association reference`,
        sourceUri: null,
        createdAt: null,
        referenceOnly: true,
      });
    }

    edges.push({
      id: `assoc-${idx}`,
      sourceId: src,
      destinationId: dst,
      associationType: assoc.association_type ?? 'Unknown',
    });
  });

  const nodes = [...byId.values()];
  return {
    nodes,
    edges,
    artifactCount: artifacts.length,
    contextCount: contexts.length,
    associationCount: associations.length,
    referenceOnlyNodeCount: nodes.filter(n => n.referenceOnly).length,
    // The endpoint's own honesty triple. A 200 with empty arrays is an honestly-live empty
    // graph; `live !== false` keeps that true without inventing liveness for a null payload.
    live: raw.live !== false,
    source: raw.source ?? null,
    note: raw.note ?? null,
  };
}

// ─────────────────────────────────── Hook ───────────────────────────────────

export function useDataLineage(): DataLineageResult {
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [raw, setRaw] = useState<RawFeeds | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const fetchAll = async () => {
      const [
        lineageRes, deploymentsRes, guardrailsRes, callersRes, invocationsRes, storeStatusRes,
      ] = await Promise.allSettled([
          fetchJson(`${API_BASE}/api/v1/govern/sagemaker/lineage`),
          deploymentsApi.list(),
          guardrailsApi.list(),
          fetchJson(`${API_BASE}/api/v1/govern/trail/ai-callers`),
          fetchJson(`${API_BASE}/api/v1/govern/invocation-safety/telemetry`),
          // Beside the guardrail list, never after it and never conditionally on the list
          // being empty — the ambiguity it resolves is invisible from the list alone.
          // `.catch(() => null)` so a failed provenance read cannot take out the data read.
          guardrailsApi.storeStatus().catch(() => null),
        ]);

      if (cancelled) return;

      // `null` for a rejected feed, never `[]` or `{}`: a failed read must stay
      // distinguishable from a successful read that found nothing.
      setRaw({
        lineage: lineageRes.status === 'fulfilled' ? lineageRes.value : null,
        deployments: deploymentsRes.status === 'fulfilled' ? deploymentsRes.value : null,
        guardrails: guardrailsRes.status === 'fulfilled' ? guardrailsRes.value : null,
        storeStatus: storeStatusRes.status === 'fulfilled' ? storeStatusRes.value : null,
        callers: callersRes.status === 'fulfilled' ? callersRes.value : null,
        invocations: invocationsRes.status === 'fulfilled' ? invocationsRes.value : null,
      });
      setLoading(false);
    };

    void fetchAll();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const graph = useMemo(() => buildGraph(raw?.lineage ?? null), [raw]);

  const flows = useMemo<DeploymentProtectionFlow[]>(
    () => buildProtectionFlows(raw?.deployments ?? [], raw?.guardrails ?? []),
    [raw],
  );

  /**
   * THE TEMPLATE STORE'S OWN PROVENANCE. Every protection count below is gated on this and
   * none is gated on `raw.guardrails.length`, which is the number that reads the same
   * whether the table was empty or unreadable.
   *
   * `listFailed` is only asserted once a response has landed (`raw !== null`); during the
   * cold load the state is `pending`, because "not yet read" is not "did not answer".
   */
  const templateStore = useMemo<GuardrailTemplateStoreRead>(
    () => templateStoreRead({
      status: raw?.storeStatus ?? null,
      loading,
      listFailed: raw !== null && raw.guardrails === null,
      templateCount: raw?.guardrails?.length ?? 0,
    }),
    [raw, loading],
  );

  const activity = useMemo<ObservedActivity>(() => {
    const c = raw?.callers ?? null;
    const i = raw?.invocations ?? null;

    return {
      callers:
        c === null
          ? null
          : (c.callers ?? []).map(row => ({
              identity: row.identity ?? 'unknown',
              // `??` not `||`: a measured zero events stays zero.
              eventCount: row.event_count ?? null,
              sources: row.sources ?? [],
              topActions: row.top_actions ?? [],
              lastSeen: row.last_seen ?? null,
              recognized: row.recognized ?? null,
            })),
      callerWindowHours: c?.window_hours ?? null,
      callersNote: c?.note ?? null,
      // `??` not `||`, and null when the feed failed. The old `invocations?.total_calls || 0`
      // rendered a failed telemetry call as a measured 0 in the Invocations tile.
      totalInvocations: i === null ? null : i.total_calls ?? null,
      models:
        i === null
          ? null
          : // `by_model` is an ARRAY of `{model_id, calls, ...}`. The old code ran
            // `Object.keys()` on it, so the "model" name was the array INDEX — the page
            // rendered a model node labelled "0" whose detail was "[object Object]".
            (i.by_model ?? []).map(m => ({
              modelId: m.model_id ?? 'unknown',
              calls: m.calls ?? null,
              guardrailIntervened: m.guardrail_intervened ?? null,
            })),
      invocationWindowDays: i?.window_days ?? null,
      invocationsNote: i?.note ?? null,
    };
  }, [raw]);

  const sources = useMemo<LineageSourceFeed[]>(() => {
    // Liveness = the feed RESOLVED (and did not self-report live:false). Zero rows from a
    // successful read is a measurement, so it counts.
    const lineageLive = raw?.lineage != null && raw.lineage.live !== false;
    const callersLive = raw?.callers != null && raw.callers.live !== false;
    const invocationsLive = raw?.invocations != null && raw.invocations.live !== false;

    return [
      {
        key: 'sagemaker-lineage',
        label: 'SageMaker ML Lineage (artifacts, contexts, associations)',
        live: lineageLive,
        note: raw?.lineage?.note ?? null,
      },
      {
        key: 'deployments',
        label: 'Agent deployments (guardrail binding)',
        live: raw?.deployments != null,
        note: null,
      },
      {
        key: 'guardrails',
        label: 'Guardrail templates',
        // NOT `raw.guardrails != null`. That is the TRANSPORT fact — a 200 carrying `[]`
        // from a table the service could not read passed it, so this feed reported itself
        // live over a store nothing had been read out of. The state carries both halves.
        live: templateStore.state === 'measured',
        // The backend's own sentence, verbatim: it names the table and the region searched,
        // which is the actionable half. Null on every other arm, including `pending`.
        note: templateStore.note,
      },
      {
        key: 'cloudtrail-callers',
        label: 'CloudTrail AI callers',
        live: callersLive,
        note: raw?.callers?.note ?? null,
      },
      {
        key: 'invocation-telemetry',
        label: 'Bedrock invocation telemetry',
        live: invocationsLive,
        note: raw?.invocations?.note ?? null,
      },
    ];
  }, [raw, templateStore]);

  const stats = useMemo<LineageStats>(
    () => ({
      artifacts: graph.artifactCount,
      contexts: graph.contextCount,
      associations: graph.associationCount,
      totalFlows: flows.length,
      // Three buckets. `unprotectedFlows` is a real count derived per deployment, and the
      // unknown bucket keeps the other two measured.
      //
      // The two that depend on resolving against the TEMPLATE LIST go through
      // `templateDerivedCount`; `unprotectedFlows` does not, because "names no
      // GUARDRAIL_ID" is read off the deployment's own record. Over an unreadable store the
      // ungated forms published "0 protected" and charged every referencing deployment to
      // "set but matches no known template".
      protectedFlows: templateDerivedCount(
        templateStore, flows.filter(f => f.protectionState === 'protected').length,
      ),
      unprotectedFlows: flows.filter(f => f.protectionState === 'unprotected').length,
      unknownProtectionFlows: templateDerivedCount(
        templateStore, flows.filter(f => f.protectionState === 'unknown').length,
      ),
      callers: activity.callers === null ? null : activity.callers.length,
      models: activity.models === null ? null : activity.models.length,
      totalInvocations: activity.totalInvocations,
    }),
    [graph, flows, activity, templateStore],
  );

  const liveSourcesCount = sources.filter(s => s.live).length;

  // Only a total failure is a page error. One dead feed degrades that feed, which the
  // `sources` list and the null-carrying fields already report honestly.
  const error = useMemo(() => {
    if (loading || raw === null) return null;
    return liveSourcesCount === 0 ? 'No lineage source feed could be read' : null;
  }, [loading, raw, liveSourcesCount]);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  return {
    loading,
    error,
    graph,
    flows,
    activity,
    stats,
    templateStore,
    sources,
    liveSourcesCount,
    totalSourcesCount: sources.length,
    refresh,
  };
}

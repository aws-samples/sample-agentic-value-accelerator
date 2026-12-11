/**
 * governanceSourceLiveness — per-source outcomes for the shared governance aggregator.
 *
 * THE DEFECT THIS EXISTS TO FIX
 * ----------------------------
 * `useGovernanceAggregator` fires eighteen independent API calls through
 * `Promise.allSettled` and then processes every one of them like this:
 *
 *     if (deploymentsRes.status === 'fulfilled') {
 *       setDeployments(deploymentsRes.value);
 *     }
 *
 * On rejection the block simply does not run, so the state keeps its INITIAL value —
 * `[]`, `0`, or `null` — and nothing anywhere records that the source failed. The single
 * `catch` around the whole block cannot help: `Promise.allSettled` never rejects, so
 * `setError('Some data sources unavailable')` was unreachable for exactly the case it was
 * written for.
 *
 * The consequence is that `deployments.length === 0` is ambiguous across the ~18 surfaces
 * this hook feeds. "This account has no deployments" and "the deployments endpoint is
 * down" are opposite findings, and they produced identical pixels. Several of them were
 * strictly worse than ambiguous, because the fallback is a NON-EMPTY MOCK LITERAL: a dead
 * command-center read published `costAnomalies: 3` from `ANOMALY_ALERTS.length`, a dead
 * model-catalog read published `totalModels: 5`, and a dead compliance read published the
 * whole `COMPLIANCE_FRAMEWORKS` checklist as the estate. Those are invented numbers on an
 * executive dashboard, under whatever badge the consumer happened to choose.
 *
 * This module makes the outcome of each call a value that travels WITH the data, so the
 * three states a consumer must distinguish are three different values:
 *
 *   measured       the call answered and the payload carries real data
 *   measured-zero  the call answered and the answer is genuinely zero / empty
 *   unmeasured     the call did not answer, so no claim can be made in either direction
 *
 * TWO AXES, NEVER COLLAPSED
 * -------------------------
 * A source has a TRANSPORT outcome (did the HTTP call settle?) and, separately, a PAYLOAD
 * liveness claim (did the backend's own `live`/`source`/`note` triple say the data is
 * measured?). These are different facts and this module keeps them in different fields:
 *
 *   fulfilled + live:true   the backend measured something
 *   fulfilled + live:false  the backend answered and told us the data is seeded/degraded
 *   rejected                nobody answered at all
 *
 * Folding `live:false` into "failed" would lose the backend's note, which is the only
 * thing that explains WHY. Folding "failed" into `live:false` would claim the backend
 * said something it never said. With eighteen independent sources the specific trap is
 * borrowing one payload's flag for another payload's numbers, which is why
 * `payloadLive` is per-source and there is no aggregate boolean a caller can reach for
 * without also reaching the census.
 *
 * `live` IS A FLOOR, NOT A COMPLETENESS CLAIM
 * -------------------------------------------
 * `any(...)` across independent sources answers "did at least one thing answer", which is
 * the honest floor for "this envelope contains measured data" and nothing more. One
 * working source out of eighteen badging the whole module Live is the same defect
 * `ConnectorCensus` was written for in `multicloud_connector_service.py` (where
 * `live = any(c.connected)` hid five dead providers) and that
 * `AgentCorePostureResponse.categories_measured` was written for on the AgentCore posture
 * envelope. So this module follows the settled house pattern: `live` is returned only
 * alongside a `census` that COUNTS sources measured over sources attempted, and a `note`
 * that names the ones that went unread.
 *
 * Extracted as pure functions because vitest here runs with no jsdom, so component and
 * hook bodies cannot be rendered — the established pattern in this module
 * (`policyDriftDerive`, `developerAiAnomalyDerive`, `dataGovernanceDerive`).
 */

// ─────────────────────────── Source identity ───────────────────────────

/**
 * Stable ids, one per call the aggregator makes. Order is the order of the
 * `Promise.allSettled` array, so a reader can line this list up against the call site.
 *
 * `guardrailTelemetry` is the nineteenth call and is NOT part of the `allSettled` batch —
 * it is awaited afterwards, conditionally, and its own `.catch(() => null)` already
 * swallowed its failure into an empty metrics Map. It is tracked here because it suffers
 * the identical defect and feeds three `summary` fields (`guardrailEvents24h`,
 * `policyViolations`, `recentGuardrailBlocks`) that read `0` when it is skipped.
 */
export const GOVERNANCE_SOURCE_IDS = [
  'guardrails',
  'deployments',
  'useCases',
  'maturity',
  'frontierAgents',
  'businessCases',
  'operatingModels',
  'serviceApprovals',
  'guardrailValidation',
  'policies',
  'awsAgents',
  'harnesses',
  'workloadIdentities',
  'gateways',
  'commandCenter',
  'compliancePosture',
  'modelCatalog',
  'budgets',
  'guardrailTelemetry',
] as const;

export type GovernanceSourceId = typeof GOVERNANCE_SOURCE_IDS[number];

/** The eighteen `Promise.allSettled` sources, excluding the deferred telemetry call. */
export const SETTLED_BATCH_SOURCE_IDS: readonly GovernanceSourceId[] =
  GOVERNANCE_SOURCE_IDS.filter(id => id !== 'guardrailTelemetry');

// ─────────────────────────── Transport outcome ───────────────────────────

/**
 * What happened to the HTTP call. Four states, and they are not interchangeable:
 *
 *   pending    in flight. The `loading && !data` gate, expressed as a value — a surface
 *              must render a skeleton here, never a zero.
 *   skipped    deliberately not attempted (only `guardrailTelemetry`, when the guardrail
 *              fleet is empty). Not a failure, and still not a measurement.
 *   fulfilled  the promise resolved. Says nothing yet about whether the PAYLOAD claims
 *              to be live — read `payloadLive` for that.
 *   rejected   the promise rejected. `error` carries the real axios message.
 */
export type GovernanceSourceTransport = 'pending' | 'skipped' | 'fulfilled' | 'rejected';

/**
 * What the aggregator's state falls back to when a source does not answer.
 *
 * This is recorded per source because the severity differs sharply. `empty-array` and
 * `zero` are ambiguous — indistinguishable from a measured zero. `mock-literal` is worse:
 * it puts an INVENTED NON-ZERO NUMBER on screen, which no amount of downstream badge
 * discipline can walk back, because the consumer has no way to know the number is fiction.
 */
export type GovernanceSourceFallback =
  /** State keeps `[]`. Reads as "the estate is empty". */
  | 'empty-array'
  /** State keeps `0`. Reads as a measured count of zero. */
  | 'zero'
  /** State keeps `null`, and consumers coalesce it — usually to `0`. */
  | 'null'
  /** State keeps `null` and the summary substitutes a hardcoded non-zero mock value. */
  | 'mock-literal';

/** A payload's own honest-degrade triple, as the backend reports it. */
export interface PayloadTriple {
  live?: boolean | null;
  source?: string | null;
  note?: string | null;
}

// ─────────────────────────── Descriptors ───────────────────────────

export interface GovernanceSourceDescriptor {
  id: GovernanceSourceId;
  /** Human label for an outage notice. */
  label: string;
  /** The route, so a failure notice can name what to curl. */
  endpoint: string;
  /** Does the payload carry a `live`/`source`/`note` triple at all? */
  hasLivenessTriple: boolean;
  /**
   * True when the api/client function returns a hardcoded literal instead of making a
   * request. Such a source can NEVER reject, so `fulfilled` carries no information about
   * the estate and it is never counted as measured.
   */
  clientSeeded: boolean;
  /** What the hook's state holds when this source does not answer. */
  fallback: GovernanceSourceFallback;
  /** The specific fabricated values, named, when `fallback` is `mock-literal`. */
  fallbackDetail: string | null;
  /** Fields of the hook's return value this source feeds. */
  feeds: string;
}

/**
 * The audit table, in code rather than in a comment, so it is reachable from a test and
 * from the UI instead of going stale the way the hook's header comment did.
 */
export const GOVERNANCE_SOURCES: Record<GovernanceSourceId, GovernanceSourceDescriptor> = {
  guardrails: {
    id: 'guardrails',
    label: 'Bedrock guardrails',
    endpoint: 'GET /api/v1/govern/guardrails/list',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'guardrails, summary.guardrailsActive/Draft/Failed, summary.agentsWithPolicies, controlChecklist (5 rows), activityFeed',
  },
  deployments: {
    id: 'deployments',
    label: 'Deployments',
    endpoint: 'GET /api/v1/deployments',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'deployments, summary.deploymentsActive/Pending/Failed, summary.recentDeployments, summary.totalAgents, activityFeed',
  },
  useCases: {
    id: 'useCases',
    label: 'Use cases (Plan prioritization)',
    endpoint: 'GET /api/v1/prioritization',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'useCases, pipeline.stages, useCaseRiskHeatmap, topRiskyUseCases, expectedCost, summary.totalUseCases/deployedUseCases/catalogUseCases',
  },
  maturity: {
    id: 'maturity',
    label: 'Maturity assessments',
    endpoint: 'GET /api/v1/maturity',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'summary.trustScore (maturity term of the trust baseline)',
  },
  frontierAgents: {
    id: 'frontierAgents',
    label: 'Frontier Agents catalog',
    endpoint: 'GET /api/v1/frontier-agents/catalog',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'frontierAgents, summary.totalAgents',
  },
  businessCases: {
    id: 'businessCases',
    label: 'Business cases',
    endpoint: 'GET /api/v1/business-cases',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'businessCases, summary.recentApprovals, controlChecklist (business-case row), activityFeed',
  },
  operatingModels: {
    id: 'operatingModels',
    label: 'Operating models',
    endpoint: 'GET /api/v1/operating-models',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'operatingModels, activityFeed',
  },
  serviceApprovals: {
    id: 'serviceApprovals',
    label: 'Service approval runs',
    endpoint: 'GET /api/v1/service-approval/runs',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'serviceApprovalRuns, summary.recentApprovals, activityFeed',
  },
  /**
   * KEPT IN THE CENSUS ON PURPOSE, even though it can never be measured.
   *
   * This descriptor IS the disclosure: it is the only machine-readable statement in the
   * frontend that guardrail validation has no endpoint, and `clientSeeded: true` is what
   * `governProgram`'s CONTROL_ROW_SOURCES reads to EXCLUDE the two `validation-*`
   * checklist rows from step 6's "% of measured controls evidenced". Dropping the source
   * from `GOVERNANCE_SOURCE_IDS` would delete the warning while the literal stayed in
   * api/client.ts, and would silently re-admit two fabricated controls into that number.
   *
   * It costs the census nothing: `clientSeeded` keeps its guaranteed fulfilment out of
   * `measured`, so it lands in `seeded` and the partition still sums to `total`.
   */
  guardrailValidation: {
    id: 'guardrailValidation',
    label: 'Guardrail validation summary',
    // There is no route. `guardrailValidationApi.getSummary()` is
    // `Promise.resolve(MOCK_VALIDATION_SUMMARY)` in api/client.ts — a hardcoded literal.
    endpoint: 'none — client-side literal (api/client.ts MOCK_VALIDATION_SUMMARY)',
    hasLivenessTriple: false,
    clientSeeded: true,
    fallback: 'mock-literal',
    fallbackDetail:
      'ALWAYS seeded, not just on failure: passRate24h 97.7, failedTests24h 1, criticalFailures24h 0, totalSuites 4, and 2 recentRuns',
    // The four `summary.validation*` fields this used to name were DELETED 2026-10-23 —
    // fabricated, and no consumer outside the aggregator read them. What remains is
    // listed here and nothing more; if this line ever names a field that no longer
    // exists, the audit table has gone stale in exactly the way it exists to prevent.
    feeds: 'guardrailValidation (returned verbatim), controlChecklist (validation-testing + validation-passing), activityFeed (recentRuns)',
  },
  policies: {
    id: 'policies',
    label: 'Policies',
    endpoint: 'GET /api/v1/policies',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'policies, policyMetricsTotal (7 counts)',
  },
  awsAgents: {
    id: 'awsAgents',
    label: 'AgentCore / Bedrock agent discovery',
    endpoint: 'GET /api/v1/govern/agentcore/agents',
    hasLivenessTriple: true,
    clientSeeded: false,
    fallback: 'null',
    fallbackDetail: null,
    feeds: 'summary.totalAgents (+ summary.totalAgentsBasis), summary.bedrockAgents, summary.agentcoreRuntimes — all three now NULL when this read does not answer, never 0',
  },
  harnesses: {
    id: 'harnesses',
    label: 'AgentCore harnesses',
    endpoint: 'GET /api/v1/harness/list',
    hasLivenessTriple: false,
    clientSeeded: false,
    fallback: 'empty-array',
    fallbackDetail: null,
    feeds: 'harnesses, summary.harnessCount, summary.harnessesReady, summary.totalAgents',
  },
  workloadIdentities: {
    id: 'workloadIdentities',
    label: 'AgentCore workload identities',
    endpoint: 'GET /api/v1/govern/agentcore/workload-identities',
    hasLivenessTriple: true,
    clientSeeded: false,
    fallback: 'zero',
    fallbackDetail: null,
    feeds: 'summary.workloadIdentities',
  },
  gateways: {
    id: 'gateways',
    label: 'AgentCore gateways',
    endpoint: 'GET /api/v1/govern/agentcore/gateways',
    hasLivenessTriple: true,
    clientSeeded: false,
    fallback: 'zero',
    fallbackDetail: null,
    feeds: 'summary.gateways',
  },
  commandCenter: {
    id: 'commandCenter',
    label: 'Command Center aggregate',
    endpoint: 'GET /api/v1/govern/command-center/data',
    hasLivenessTriple: true,
    clientSeeded: false,
    fallback: 'mock-literal',
    fallbackDetail:
      'summary.costAnomalies falls back to ANOMALY_ALERTS.length = 3 (three invented alerts); summary.modelsInProduction falls back to the literal 4',
    feeds: 'summary.costAnomalies, summary.modelsInProduction, summary.monthlySpend + budgetUtilization (secondary source)',
  },
  compliancePosture: {
    id: 'compliancePosture',
    label: 'Compliance posture',
    endpoint: 'GET /api/v1/govern/compliance/posture',
    // CORRECTED 2026-11-10. This read "CompliancePosture carries NO live/source/note
    // triple (see api/client.ts). The hook infers liveness from `frameworks.length > 0`,
    // which is a row count, not a claim."
    //
    // The second sentence was true of the HOOK and the first was false of the WIRE, which
    // is the combination that let it sit here unchallenged. The backend's
    // `CompliancePostureResponse` subclasses `CompliancePosture` and adds all three via
    // `_attestation_read_triple()`; verified against the live response on 2026-11-10,
    // which carries `live: true, source: "dynamodb"`. What was actually missing was the
    // triple on the FRONTEND TYPE, and that is now declared.
    //
    // So the claim is a claim again. The hook may still infer from a row count - that is a
    // separate defect and this field describes the PAYLOAD, not the consumer.
    hasLivenessTriple: true,
    clientSeeded: false,
    fallback: 'mock-literal',
    // "all-zero", not "non-empty": COMPLIANCE_FRAMEWORKS is derived from the control
    // catalog's seeded statuses, and every one of the 826 is now `'not-started'`. So the
    // fallback yields controlsImplemented 0 / controlsTotal 0 / frameworksCovered 0 and
    // names no framework as needing attention — all fifteen land in the third bucket,
    // `frameworksNotAssessable`. The old wording described a fallback that invented a
    // plausible estate; this one invents nothing, which is the point, but a reader must
    // not mistake its zeros for a measurement either.
    fallbackDetail:
      'frameworksCovered/frameworksTotal/controlsImplemented/controlsTotal/frameworksNeedingAttention all fall back to the COMPLIANCE_FRAMEWORKS checklist, which now scores 0 of 0 on every framework because no catalog control carries an assessed status — these zeros are an ABSENCE of measurement, not a measured zero; the trust baseline falls back to the literal 78',
    feeds: 'summary.frameworksCovered/frameworksTotal/controlsImplemented/controlsTotal/frameworksNeedingAttention, summary.trustScore, complianceAssurance',
  },
  modelCatalog: {
    id: 'modelCatalog',
    label: 'Bedrock foundation model catalog',
    endpoint: 'GET /api/v1/govern/models/catalog',
    hasLivenessTriple: true,
    clientSeeded: false,
    fallback: 'mock-literal',
    fallbackDetail: 'summary.totalModels falls back to the literal 5 (the live account reports 123)',
    feeds: 'summary.totalModels',
  },
  budgets: {
    id: 'budgets',
    label: 'AWS Budgets',
    endpoint: 'GET /api/v1/govern/cost/budgets',
    hasLivenessTriple: true,
    clientSeeded: false,
    fallback: 'null',
    fallbackDetail: null,
    feeds: 'summary.monthlySpend, summary.budgetUtilization (then Command Center, then 0)',
  },
  guardrailTelemetry: {
    id: 'guardrailTelemetry',
    label: 'Guardrail telemetry (24h)',
    endpoint: 'GET /api/v1/govern/guardrails/telemetry?days=1',
    hasLivenessTriple: true,
    clientSeeded: false,
    fallback: 'zero',
    fallbackDetail: null,
    feeds: 'guardrailMetricsTotal, summary.guardrailEvents24h, summary.policyViolations, summary.recentGuardrailBlocks, trendData30d',
  },
};

// ─────────────────────────── Per-source outcome ───────────────────────────

/**
 * What one source did. The record that travels with the data.
 *
 * `measured` is the single question most consumers need answered, and it is DERIVED here
 * rather than left to each call site, because every call site that derived it by hand got
 * it wrong in the same way (`length > 0`, or a sibling payload's flag).
 */
export interface GovernanceSourceOutcome {
  id: GovernanceSourceId;
  label: string;
  endpoint: string;

  /** TRANSPORT axis. See `GovernanceSourceTransport`. */
  transport: GovernanceSourceTransport;
  /**
   * The real rejection text, verbatim from the axios client's response interceptor —
   * `Not Found`, `Network Error`, `timeout of 1ms exceeded`, or a FastAPI `detail`.
   * Deliberately NOT flattened to a generic string: the message is the only thing that
   * distinguishes a dead port from a bad path from a slow read, and an operator reading
   * the outage notice needs exactly that.
   *
   * `null` for every non-rejected transport, and for `skipped` — see `skipReason`.
   */
  error: string | null;
  /** Why a `skipped` source was never attempted. `null` for every other transport. */
  skipReason: string | null;

  /**
   * PAYLOAD axis — the backend's own `live` flag for THIS payload and no other.
   *
   *   true   the payload claims measured data
   *   false  the payload answered and reported seeded/degraded data
   *   null   not applicable: the transport did not settle, or this payload carries no
   *          triple at all (`hasLivenessTriple: false`)
   *
   * `null` is NOT "false" and must never be rendered as a denial.
   */
  payloadLive: boolean | null;
  payloadSource: string | null;
  payloadNote: string | null;

  /** Did the payload even have a triple to read? Distinguishes the two `null` cases. */
  hasLivenessTriple: boolean;

  /** What the aggregator's state holds right now if this source did not answer. */
  fallback: GovernanceSourceFallback;
  fallbackDetail: string | null;
  /**
   * True when not answering puts an invented NON-ZERO value on screen. Strictly worse
   * than an ambiguous empty array, because there is no reading of the UI under which the
   * number is correct.
   */
  fabricatedFallback: boolean;

  /**
   * The call answered. Says nothing about whether the payload claims liveness.
   * A `clientSeeded` source is `answered` (its promise resolves) but never `measured`.
   */
  answered: boolean;
  /**
   * The honest "this source contributed real data" flag: the call answered, the payload
   * did not deny liveness, and the client function actually made a request.
   *
   * Note `payloadLive !== false` rather than `=== true`: a payload with no triple
   * (`/api/v1/deployments` returns a bare array) answered honestly and is measured. Only
   * an explicit `live: false` un-measures it.
   */
  measured: boolean;
  /**
   * The call answered but the data is seeded — either the payload said `live: false`, or
   * the api/client function is a hardcoded literal that never left the browser.
   */
  seeded: boolean;
}

function baseOutcome(id: GovernanceSourceId): Omit<
  GovernanceSourceOutcome,
  'transport' | 'error' | 'skipReason' | 'payloadLive' | 'payloadSource' | 'payloadNote' | 'answered' | 'measured' | 'seeded'
> {
  const d = GOVERNANCE_SOURCES[id];
  return {
    id,
    label: d.label,
    endpoint: d.endpoint,
    hasLivenessTriple: d.hasLivenessTriple,
    fallback: d.fallback,
    fallbackDetail: d.fallbackDetail,
    fabricatedFallback: d.fallback === 'mock-literal',
  };
}

/** In flight. Not measured, not failed, and NOT a zero. */
export function pendingSource(id: GovernanceSourceId): GovernanceSourceOutcome {
  return {
    ...baseOutcome(id),
    transport: 'pending',
    error: null,
    skipReason: null,
    payloadLive: null,
    payloadSource: null,
    payloadNote: null,
    answered: false,
    measured: false,
    seeded: false,
  };
}

/**
 * Deliberately not attempted. A third thing, distinct from both failure and zero.
 *
 * The only user is `guardrailTelemetry`, skipped when the guardrail fleet holds no active
 * template. That skip is sound when the guardrail list was MEASURED and genuinely empty,
 * and unsound when the guardrail list REJECTED — in which case `activeGuardrails` is `[]`
 * for the wrong reason and three `summary` fields read a fabricated `0`. Recording the
 * skip with its reason is what makes the second case visible.
 */
export function skippedSource(id: GovernanceSourceId, reason: string): GovernanceSourceOutcome {
  return {
    ...baseOutcome(id),
    transport: 'skipped',
    error: null,
    skipReason: reason,
    payloadLive: null,
    payloadSource: null,
    payloadNote: null,
    answered: false,
    measured: false,
    seeded: false,
  };
}

/** `=== true`, not truthiness: a payload that omits `live` is not claiming liveness. */
const isLive = (v: unknown): boolean => v === true;

const textOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

/**
 * Project a settled result into a `GovernanceSourceOutcome`.
 *
 * `triple` reads the payload's OWN `live`/`source`/`note`. It is per-source and typed, so
 * there is no path by which one source's flag can be handed to another's record — the
 * specific trap with eighteen independent sources. Omit it for the payloads that carry no
 * triple (bare arrays from the Plan/Build routes).
 *
 * Pass `settled: null` for a source still in flight.
 */
export function readSource<T>(
  id: GovernanceSourceId,
  settled: PromiseSettledResult<T> | null | undefined,
  triple?: (value: T) => PayloadTriple | null | undefined,
): GovernanceSourceOutcome {
  if (settled == null) return pendingSource(id);
  const base = baseOutcome(id);
  const clientSeeded = GOVERNANCE_SOURCES[id].clientSeeded;

  if (settled.status === 'rejected') {
    const reason = settled.reason;
    return {
      ...base,
      transport: 'rejected',
      // The axios interceptor rejects with a real `Error`, so `.message` is the useful
      // text. `String(reason)` rather than a placeholder for anything else thrown.
      error: reason instanceof Error ? reason.message : String(reason),
      skipReason: null,
      payloadLive: null,
      payloadSource: null,
      payloadNote: null,
      answered: false,
      measured: false,
      seeded: false,
    };
  }

  const t = triple ? triple(settled.value) ?? null : null;
  const payloadLive = t == null || t.live == null ? null : isLive(t.live);
  const deniedLiveness = payloadLive === false;

  return {
    ...base,
    transport: 'fulfilled',
    error: null,
    skipReason: null,
    payloadLive,
    payloadSource: t ? textOrNull(t.source) : null,
    payloadNote: t ? textOrNull(t.note) : null,
    answered: true,
    measured: !deniedLiveness && !clientSeeded,
    seeded: deniedLiveness || clientSeeded,
  };
}

// ─────────────────────────── Census ───────────────────────────

/**
 * How many sources are in each state. COUNTED, never ORed.
 *
 * Five of these six fields PARTITION the sources — every source lands in exactly one,
 * and they sum to `total`:
 *
 *   measured    the call answered and the payload did not deny liveness
 *   seeded      the call answered but reported `live: false`, or never left the browser
 *   unmeasured  the call rejected — "nobody looked", which is never "nothing is there"
 *   pending     still in flight
 *   skipped     deliberately not attempted
 *
 * `answered` is deliberately NOT part of that partition. It answers a different question —
 * did the transport settle — and so it overlaps `measured` and `seeded` both. It is the
 * denominator for "the service is reachable", where `measured` is the denominator for
 * "the number on screen came from somewhere real".
 *
 * `total` is the number of sources attempted, which is the denominator every count here is
 * against. A badge derived from `live` must render `measured`/`total` beside it.
 */
export interface GovernanceSourceCensus {
  total: number;
  measured: number;
  seeded: number;
  unmeasured: number;
  pending: number;
  skipped: number;
  answered: number;
  /** Sources whose non-answer substitutes an invented non-zero value. */
  fabricating: number;
}

/** The reduced, exposable view of all source outcomes. */
export interface GovernanceSourceLiveness {
  /** Keyed lookup. Every id is always present, so a consumer never gets `undefined`. */
  sources: Record<GovernanceSourceId, GovernanceSourceOutcome>;
  /** The same records in call order, for rendering a table. */
  ordered: GovernanceSourceOutcome[];
  census: GovernanceSourceCensus;
  /**
   * FLOOR: at least one source was measured. NOT a completeness claim, and not usable on
   * its own — render `census.measured`/`census.total` beside anything derived from it.
   */
  live: boolean;
  /** Sources that REJECTED, with the real axios text. Empty while loading. */
  failed: GovernanceSourceOutcome[];
  /** Sources that answered but are seeded. Distinct from `failed`, by design. */
  seeded: GovernanceSourceOutcome[];
  /** Sources that did not answer AND whose fallback is an invented non-zero value. */
  fabricating: GovernanceSourceOutcome[];
  /** A sentence stating the split, so an operator does not have to read 19 rows. */
  note: string;
}

const countOf = (xs: GovernanceSourceOutcome[], p: (o: GovernanceSourceOutcome) => boolean): number =>
  xs.reduce((n, o) => (p(o) ? n + 1 : n), 0);

/**
 * Reduce per-source outcomes into the exposable envelope.
 *
 * Missing ids are filled in as `pending` rather than dropped, so `census.total` is always
 * the full set of sources the aggregator attempts. A denominator that shrinks when a
 * source is forgotten is how "17 of 17 measured" gets printed on an eighteen-source page.
 */
export function reduceSourceLiveness(
  outcomes: GovernanceSourceOutcome[],
): GovernanceSourceLiveness {
  const byId = new Map(outcomes.map(o => [o.id, o]));
  const ordered = GOVERNANCE_SOURCE_IDS.map(id => byId.get(id) ?? pendingSource(id));

  const sources = Object.fromEntries(ordered.map(o => [o.id, o])) as Record<
    GovernanceSourceId,
    GovernanceSourceOutcome
  >;

  const failed = ordered.filter(o => o.transport === 'rejected');
  const seeded = ordered.filter(o => o.seeded);
  // Only a source that has SETTLED and is not measured is actually fabricating right now.
  // A healthy command-center read has a mock fallback and is not using it; a source still
  // in flight is not using it either, and listing it would make a cold load announce
  // fabricated data it may never fall back to — a false alarm during the ~40s warm-up is
  // how an honest notice gets dismissed as noise.
  const fabricating = ordered.filter(
    o => o.fabricatedFallback && !o.measured && o.transport !== 'pending',
  );

  const census: GovernanceSourceCensus = {
    total: ordered.length,
    measured: countOf(ordered, o => o.measured),
    seeded: seeded.length,
    unmeasured: failed.length,
    pending: countOf(ordered, o => o.transport === 'pending'),
    skipped: countOf(ordered, o => o.transport === 'skipped'),
    answered: countOf(ordered, o => o.answered),
    fabricating: fabricating.length,
  };

  return {
    sources,
    ordered,
    census,
    live: census.measured > 0,
    failed,
    seeded,
    fabricating,
    note: describeSourceCensus(census, failed, seeded, fabricating),
  };
}

/**
 * State the split in words, naming the sources per bucket.
 *
 * Named rather than counted because "2 sources unavailable" does not say which two, and
 * the whole point of the per-source record is that the consumer can find out.
 */
export function describeSourceCensus(
  census: GovernanceSourceCensus,
  failed: GovernanceSourceOutcome[],
  seededSources: GovernanceSourceOutcome[],
  fabricating: GovernanceSourceOutcome[],
): string {
  if (census.total === 0) return 'No governance sources are defined, so nothing was measured.';
  if (census.pending === census.total) return 'Reading all governance sources.';

  const parts: string[] = [`${census.measured} of ${census.total} governance sources measured`];
  if (census.pending > 0) parts.push(`${census.pending} still reading`);
  if (census.skipped > 0) parts.push(`${census.skipped} not attempted`);
  if (failed.length > 0) {
    parts.push(`${failed.length} unavailable (${failed.map(o => o.label).join(', ')})`);
  }
  if (seededSources.length > 0) {
    parts.push(`${seededSources.length} seeded (${seededSources.map(o => o.label).join(', ')})`);
  }
  let note = `${parts.join('; ')}.`;
  if (fabricating.length > 0) {
    note += ` ${fabricating.length} unanswered source(s) fall back to hardcoded values — ${fabricating
      .map(o => o.label)
      .join(', ')} — so those figures are not measurements.`;
  }
  return note;
}

// ─────────────────────────── Three-state readers ───────────────────────────

/**
 * The number to print, or `null` for "not measured". The measured / measured-zero /
 * unmeasured distinction, in one call.
 *
 *   N     the source answered and there are N rows
 *   0     the source answered and the estate is genuinely empty — still a measurement
 *   null  the source did not answer, is in flight, or is seeded; print an em dash
 *
 * `rows.length` on its own cannot express the third case, which is the whole defect.
 */
export function measuredCount(
  outcome: GovernanceSourceOutcome | undefined,
  rows: { length: number } | null | undefined,
): number | null {
  if (!outcome || !outcome.measured) return null;
  return rows?.length ?? 0;
}

/**
 * A measured numeric value, or `null` when the source did not answer.
 *
 * Use for scalars the backend reports directly (`total`, `total_actual`) rather than
 * array lengths. Non-finite values return `null`: `NaN` is not a measurement either.
 */
export function measuredValue(
  outcome: GovernanceSourceOutcome | undefined,
  value: number | null | undefined,
): number | null {
  if (!outcome || !outcome.measured) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * What a surface fed by one source should render.
 *
 * `pending` → skeleton. `unmeasured` → em dash plus the error. `seeded` → MockDataBadge.
 * `measured` → LiveDataBadge. Note `measured` here does NOT promise a non-zero value;
 * a measured zero is `measured`, and must render as `0`.
 */
export type SourceRenderState = 'pending' | 'measured' | 'seeded' | 'unmeasured';

export function sourceRenderState(outcome: GovernanceSourceOutcome | undefined): SourceRenderState {
  if (!outcome || outcome.transport === 'pending') return 'pending';
  if (outcome.transport === 'rejected') return 'unmeasured';
  // `skipped` reports as unmeasured deliberately: nobody looked, whatever the reason.
  if (outcome.transport === 'skipped') return 'unmeasured';
  return outcome.measured ? 'measured' : 'seeded';
}

/**
 * Were ALL of these sources measured? The completeness claim `live` is not.
 *
 * Use this to gate any badge that asserts a surface is fully live, rather than `live`,
 * which is the floor.
 */
export function allMeasured(
  liveness: GovernanceSourceLiveness,
  ids: readonly GovernanceSourceId[],
): boolean {
  return ids.length > 0 && ids.every(id => liveness.sources[id].measured);
}

// ─────────────────────────── Score term exclusion ───────────────────────────

/**
 * One contribution to a blended score, and whether it may be counted.
 *
 * `include: false` means EXCLUDED, not zero. A score that defaults an unmeasured term to
 * a plausible midpoint is the defect this guards: the aggregator's trust baseline read
 * `deployments.length > 0 ? (active/total)*100 : 50`, so both a dead deployments endpoint
 * AND an account with no deployments contributed a confident 50 out of 100 to an
 * executive trust score. Neither had measured anything.
 */
export interface ScoreTerm {
  /** Stable name, so the basis can be rendered. */
  name: string;
  /** The 0-100 contribution. Ignored entirely when `include` is false. */
  value: number;
  include: boolean;
}

/**
 * What a blended score was actually computed from.
 *
 * Returned alongside the score so the denominator travels with the number. A score
 * averaged over one measured term out of three is not the same claim as one averaged over
 * three, and once the number is rounded there is no way to tell them apart.
 */
export interface ScoreBasis {
  /** Terms that contributed. */
  termsMeasured: number;
  /** Terms attempted. */
  termsTotal: number;
  /** Names of the contributing terms, in order. */
  terms: string[];
  /** Names of the excluded terms. */
  excluded: string[];
  /**
   * True when NOTHING was measured, so the score is a placeholder rather than a
   * measurement. A consumer must not render a score with this set under a Live badge.
   */
  fabricated: boolean;
}

/**
 * Average the included terms. Returns `null` when nothing was measured — never a default.
 *
 * Clamped to [0, 100], the domain of every term this blends.
 */
export function blendScoreTerms(terms: ScoreTerm[]): { score: number | null; basis: ScoreBasis } {
  const included = terms.filter(t => t.include && Number.isFinite(t.value));
  const basis: ScoreBasis = {
    termsMeasured: included.length,
    termsTotal: terms.length,
    terms: included.map(t => t.name),
    excluded: terms.filter(t => !included.includes(t)).map(t => t.name),
    fabricated: included.length === 0,
  };
  if (included.length === 0) return { score: null, basis };
  const mean = included.reduce((a, t) => a + t.value, 0) / included.length;
  return { score: Math.round(Math.max(0, Math.min(100, mean))), basis };
}

/**
 * A ratio term that is only includable when its denominator was MEASURED and non-zero.
 *
 * `0/0` is undefined, not 50 and not 0. This returns `include: false` for it, which is the
 * only honest answer: a fleet of zero guardrails has no active-guardrail percentage.
 */
export function ratioTerm(
  name: string,
  numerator: number,
  denominator: number,
  measured: boolean,
): ScoreTerm {
  const usable = measured && denominator > 0;
  return {
    name,
    value: usable ? (numerator / denominator) * 100 : 0,
    include: usable,
  };
}

// ──────────────── Recent Activity card provenance ────────────────

/** Which producer supplied the rows the Recent Activity card is about to render. */
export type ActivityFeedArmKind = 'reading' | 'audit-log' | 'platform-records' | 'empty';

export interface ActivityFeedArm {
  kind: ActivityFeedArmKind;
  /** Pass straight to `ProvenanceBadge.loading`. */
  loading: boolean;
  /** Pass straight to `ProvenanceBadge.live`. ONLY true on the audit-log arm. */
  live: boolean;
  /** What the badge should name as the producer of the rendered rows. */
  source: string;
  /** True when at least one RENDERED row is seeded, so the card needs a Demo badge. */
  anySeededRow: boolean;
}

/**
 * Decide the Recent Activity card's arm and its provenance, from the audit read's three
 * states and the fallback feed's own rows.
 *
 * WHY THIS IS A FUNCTION AND NOT AN INLINE TERNARY
 * ------------------------------------------------
 * The card rendered an UNCONDITIONAL emerald `PulseDot` and showed a `LiveDataBadge` only
 * when the audit log had rows — so the fallback arm kept the pulsing "this is live" dot
 * with no badge of any kind beside it. That fallback arm is not a failure path: the
 * Command Center deliberately renders without a blocking spinner, so `liveAuditEvents`
 * is still `null` on the FIRST paint and the fallback is what every cold load shows.
 * Until 2026-11-02 the fallback feed also had three hardcoded cost alerts appended
 * unconditionally, so a cold paint showed "Customer Service spend +38% in 2h" with a
 * green pulse over it and nothing saying it was invented.
 *
 * Four arms, because "not answered yet", "answered and empty", "answered with rows" and
 * "nothing to show at all" are four different facts:
 *
 *   - `reading`          — audit read has no verdict yet. Badge PENDING, no pulse.
 *   - `audit-log`        — audit read answered WITH rows. The only live arm.
 *   - `platform-records` — audit read answered empty, or failed, and the aggregator's own
 *                          feed has rows. Those rows come from AVA's control-plane tables
 *                          (deployments, guardrail templates, business cases, operating
 *                          models, service approvals) — real records, but NOT the
 *                          governance audit log, so the badge must not say Live.
 *   - `empty`            — nothing to render. Say so; do not pad the card.
 *
 * `anySeededRow` is read off the rows themselves rather than inferred, because the only
 * seeded contributor left (`guardrailValidation.recentRuns`, from the hardcoded
 * `MOCK_VALIDATION_SUMMARY`) is indistinguishable from a real row by shape.
 */
export function activityFeedArm(
  auditEvents: readonly unknown[] | 'error' | null,
  fallbackRows: readonly { seeded?: boolean }[],
): ActivityFeedArm {
  if (auditEvents === null) {
    return { kind: 'reading', loading: true, live: false, source: 'Audit Log', anySeededRow: false };
  }
  if (auditEvents !== 'error' && auditEvents.length > 0) {
    return { kind: 'audit-log', loading: false, live: true, source: 'Audit Log', anySeededRow: false };
  }
  if (fallbackRows.length === 0) {
    return {
      kind: 'empty',
      loading: false,
      live: false,
      source: auditEvents === 'error' ? 'Audit Log (read failed)' : 'Audit Log',
      anySeededRow: false,
    };
  }
  return {
    kind: 'platform-records',
    loading: false,
    live: false,
    source: 'AVA platform records, not the governance audit log',
    anySeededRow: fallbackRows.some(r => r.seeded === true),
  };
}

// ──────────────── Security Findings grid provenance ────────────────

/** One severity tile on the Command Center's Security Findings grid. */
export interface SecurityFindingsTile {
  severity: 'Critical' | 'High' | 'Medium' | 'Low';
  /** `null` means NOT MEASURED. Never 0 for an unread source. */
  value: number | null;
  /** Which payload supplied `value`. `null` when nothing did. */
  producer: 'aws-security-services' | 'security-hub' | null;
  /** Human label for `producer`, for the tile's own tooltip. */
  producerLabel: string;
  /** True when the PRODUCING payload says its own counts are incomplete. */
  floor: boolean;
}

export interface SecurityFindingsGrid {
  tiles: SecurityFindingsTile[];
  /** The 5-service aggregate answered. */
  aggregateLive: boolean;
  /** The aggregate's floor, which exists only in its note — it has no `truncated`. */
  aggregateFloor: boolean;
  aggregateNote: string | null;
  /** Security Hub answered. */
  hubLive: boolean;
  /** Security Hub's own scan cap. */
  hubFloor: boolean;
  /** Headline sub-line, with the denominator beside the numerator. */
  headline: string;
}

/** The 5-service aggregate (`/govern/security/posture`). */
export interface SecurityAggregatePayload {
  live: boolean;
  critical: number;
  high: number;
  total_findings: number;
  sources_live: number;
  sources_total: number;
  note?: string | null;
}

/** Security Hub risk posture (`/govern/risk/posture`). */
export interface SecurityHubPayload {
  live: boolean;
  critical: number;
  high: number;
  truncated?: boolean | null;
  scanned?: number | null;
  by_severity: { severity: string; count: number }[];
}

/**
 * Attribute each Security Findings tile to the payload that actually supplied it.
 *
 * WHAT WAS WRONG, MEASURED 2026-11-01
 * -----------------------------------
 * Four tiles sat in one `grid-cols-4` under a single badge reading
 * `Live (AWS Security Hub)`, and TWO DIFFERENT PAYLOADS filled them:
 *
 *   - Critical and High preferred the 5-service aggregate — GuardDuty, Macie, Inspector,
 *     IAM Access Analyzer, Detective. That payload contains NO Security Hub data at all.
 *     Measured on this estate: Inspector (capped at 200) supplied all 8 criticals and 67
 *     of the 95 highs.
 *   - Medium and Low came only from Security Hub's `by_severity`.
 *
 * So the badge named a service that did not produce three quarters of the grid, and the
 * single `FloorCountBadge` read the HUB's `truncated` flag — attaching Security Hub's
 * 200-finding cap to numbers Inspector supplied, while the aggregate's own floor (which
 * exists only as prose in its `note`, since it has no `truncated` field) went unsaid.
 *
 * The rule this encodes: a floor flag belongs to the payload that produced the number,
 * and so does the badge. `producer` is therefore returned per tile and `hubFloor` is
 * applied only to hub-produced tiles.
 *
 * A measured 0 from a live payload is kept as 0. An unread payload yields `null`.
 */
export function securityFindingsGrid(
  agg: SecurityAggregatePayload | null | undefined,
  hub: SecurityHubPayload | null | undefined,
): SecurityFindingsGrid {
  const aggLive = !!agg?.live;
  const hubLive = !!hub?.live;
  // Trimmed before `textOrNull`, which deliberately only rejects the empty string (its
  // other callers pass straight-from-the-wire payload fields). A whitespace-only note is
  // not a disclosure, and rendering it would put an empty amber line under the grid.
  const aggregateNote = agg?.live ? textOrNull((agg.note ?? '').trim()) : null;
  // The aggregate publishes no `truncated`. Its floor is disclosed in the note the
  // service composes for exactly this purpose, so that string is the only signal.
  const aggregateFloor = aggregateNote != null && /floor/i.test(aggregateNote);
  const hubFloor = hubLive && !!hub?.truncated;

  const AGG_LABEL = 'AWS security services (GuardDuty, Macie, Inspector, Access Analyzer, Detective)';
  const HUB_LABEL = 'AWS Security Hub';

  const fromHubSeverity = (sev: string): number | null =>
    hubLive && hub ? (hub.by_severity.find(s => s.severity === sev)?.count ?? 0) : null;

  function topTile(severity: 'Critical' | 'High'): SecurityFindingsTile {
    const aggValue = severity === 'Critical' ? agg?.critical : agg?.high;
    const hubValue = severity === 'Critical' ? hub?.critical : hub?.high;
    if (aggLive && aggValue != null) {
      return {
        severity,
        value: aggValue,
        producer: 'aws-security-services',
        producerLabel: AGG_LABEL,
        floor: aggregateFloor,
      };
    }
    if (hubLive && hubValue != null) {
      return { severity, value: hubValue, producer: 'security-hub', producerLabel: HUB_LABEL, floor: hubFloor };
    }
    return { severity, value: null, producer: null, producerLabel: 'Not measured', floor: false };
  }

  function hubTile(severity: 'Medium' | 'Low'): SecurityFindingsTile {
    const value = fromHubSeverity(severity.toUpperCase());
    return {
      severity,
      value,
      producer: value === null ? null : 'security-hub',
      producerLabel: value === null ? 'Not measured' : HUB_LABEL,
      floor: value === null ? false : hubFloor,
    };
  }

  let headline: string;
  if (aggLive && agg) {
    // Leading `critical ·` labels the BIG NUMBER this sub-line sits under on the KPI
    // tile, which is the critical count. Dropping it orphans that number.
    headline =
      `critical · ${agg.high} high · ${agg.total_findings} findings over ` +
      `${agg.sources_live} of ${agg.sources_total} AWS security services` +
      (aggregateNote ? ` — ${aggregateNote}` : '');
  } else if (hubLive && hub) {
    headline = `critical · ${hub.high} high (AWS Security Hub)${hubFloor ? ' — scan capped, these counts are a floor' : ''}`;
  } else {
    headline = 'AWS security findings NOT ASSESSED — no security service answered';
  }

  return {
    tiles: [topTile('Critical'), topTile('High'), hubTile('Medium'), hubTile('Low')],
    aggregateLive: aggLive,
    aggregateFloor,
    aggregateNote,
    hubLive,
    hubFloor,
    headline,
  };
}

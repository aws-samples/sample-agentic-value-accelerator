/**
 * useDataGovernance — Aggregates data governance info from AVA platform
 *
 * Integrates real data from:
 * - deploymentsApi: Which agents are deployed and their data configurations
 * - prioritizationApi: Use cases with data requirements
 * - guardrailsApi: PII/PHI/PCI protection configurations and metrics
 * - serviceApprovalApi: Data access approval workflows
 *
 * This hook answers:
 * - What agents are consuming what data sources?
 * - What data protection controls are in place?
 * - What data was blocked/anonymized/allowed?
 * - What is the audit trail for data access?
 *
 * WHY IT ALSO READS `GET /guardrails/store-status`
 * -----------------------------------------------
 * `GET /guardrails` returns a bare `[]` BOTH when the account has no guardrail templates
 * and when the DynamoDB table holding them could not be read at all. The backend knows the
 * difference — `guardrail_service.py` catches ResourceNotFoundException, records the
 * reason, and publishes it on that sibling route — and this hook used to discard the
 * answer, so an unreadable store rendered as a measured-looking zero on the landing page,
 * the glossary, the ontology and the agent profiles. Measured 2026-12-08: the table does
 * not exist in any probed region, so that zero was the live state, not a hypothetical.
 *
 * The distinction is published two ways, and callers need both:
 *   - `templateStore` — the store's state, table, region and the backend's own note.
 *   - every guardrail-derived count on `summary` is `number | null`, NULL when the store
 *     did not answer. A count with no population is not zero.
 */

import { useState, useEffect, useMemo } from 'react';
import {
  guardrailsApi,
  governGuardrailsApi,
  deploymentsApi,
  prioritizationApi,
  serviceApprovalApi,
  maturityApi,
  getTemplates,
} from '../../../api/client';
import type { UseCase, MaturityAssessment, AwsGuardrailStoreStatus } from '../../../api/client';
import { addMeasured, anonymizedFromPolicies, metricsByTemplateId } from '../guardrailTelemetryMetrics';
// The guardrail TEMPLATE STORE's provenance, shared with `useGuardrailMetrics` rather than
// re-derived here. `GET /guardrails` returns a bare `[]` both when the account has no
// templates and when the DynamoDB table holding them could not be read at all, so every
// count below took its population from a list that cannot tell those two apart. The
// distinction is resolved by the sibling route `GET /guardrails/store-status` and expressed
// in the module's shared `SourceRenderState` vocabulary.
import { templateStoreRead, templateDerivedCount } from '../useGuardrailMetrics';
import type { GuardrailTemplateStoreRead } from '../useGuardrailMetrics';

/** The window the "Events (24h)" cards claim. Keep the label and this value in step. */
const DATA_GOVERNANCE_WINDOW_DAYS = 1;
import type {
  GuardrailTemplate,
  Deployment,
  ServiceApprovalRun,
  GuardrailMetrics,
  Template,
} from '../../../types';
import { computeAdoptionMaturity, type AdoptionMaturityResult } from './dataReadinessEngine';

// ─────────────────────────── Types ───────────────────────────

export interface AgentDataProfile {
  deploymentId: string;
  deploymentName: string;
  templateId: string;
  status: string;
  createdBy: string;
  createdAt: string;
  /**
   * Masked by the backend response boundary (`DeploymentResponse` in
   * `backend/src/models/deployment.py`) to `************`. `null` is the point: it means
   * the deployment record never resolved an account, which is not the same fact as a
   * masked one. Display only.
   */
  awsAccount: string | null;
  awsRegion: string;
  dataSources: DataSourceLink[];
  /**
   * The guardrail this deployment actually references, resolved through
   * `resolveBoundGuardrail`. At most ONE entry: a deployment names a single
   * `GUARDRAIL_ID`. Empty means either measured absence (no `GUARDRAIL_ID`) or a
   * dangling reference — `protectionStatus` / `danglingGuardrailId` are what tell those
   * two apart, so `guardrails.length === 0` is NOT a safe test for "unprotected".
   */
  guardrails: GuardrailLink[];
  /**
   * Per-deployment protection, the tri-state contract declared by
   * `GuardrailProtectionStatus`: `boolean | null` where null means UNKNOWN, never "no".
   * Consumers must render the null case as unknown and must not `?? false` it.
   */
  protectionStatus: GuardrailProtectionStatus;
  /**
   * Scoped to the BOUND guardrail only — never the union across the account.
   *
   * `null` means UNKNOWN (the deployment's `GUARDRAIL_ID` dangles, so the attached
   * guardrail's configuration is unreadable here) and must stay distinguishable from
   * `[]`, which is a measured absence. Do not `?? []` a null: that would render an
   * unknown as a measured zero, which is the failure this field is typed to prevent.
   */
  dataProtectionSummary: {
    piiEntitiesProtected: string[] | null;
    sensitiveRegexes: string[] | null;
    contentFiltersActive: string[] | null;
  };
  /**
   * The `GUARDRAIL_ID` this deployment references which resolves to no known guardrail
   * template. Non-null is a real integrity defect worth surfacing (stale parameter, a
   * guardrail deleted out from under a live deployment, or a cross-account id), so it is
   * carried out of the hook rather than dropped.
   */
  danglingGuardrailId: string | null;
}

export interface DataSourceLink {
  type: 'knowledge_base' | 's3_bucket' | 'use_case_data' | 'parameter';
  name: string;
  path: string;
  sensitivity?: 'restricted' | 'confidential' | 'internal' | 'public';
}

/**
 * The data sources derivable from one deployment's parameters, DEDUPLICATED BY PATH.
 *
 * Extracted and exported so the contract is pinned by a value assertion rather than by
 * inspection, which is this module's established pattern (`dataGovernanceDerive`).
 *
 * WHAT WAS WRONG
 * --------------
 * The inline version pushed one entry per matching parameter KEY with no dedupe on the
 * VALUE, so a single bucket named by `s3_bucket`, `s3_prefix` and `data_path` counted as
 * THREE data sources. That sum is rendered on the Data Taxonomy KPI row, so the overcount
 * reached a tile — under the sub-label "Tagged", which was the second defect: none of
 * these is tagged by anything. They are PARAMETER KEYS matched by substring.
 *
 * It also stamped `sensitivity: 'internal'` on the knowledge-base branch and
 * `'confidential'` on the S3 branch — a data classification derived from the name of a
 * parameter key, for a bucket nobody looked inside. Nothing read the field. It is omitted
 * rather than guessed; `DataSourceLink.sensitivity` is optional for exactly this reason.
 *
 * The substring predicate is DELIBERATELY unchanged: narrowing it would drop real
 * parameters, and it is the only signal a deployment record carries. What changed is that
 * the result is counted once per distinct path and described accurately.
 */
export function dataSourcesFromParameters(
  parameters: Record<string, string> | null | undefined,
): DataSourceLink[] {
  const out: DataSourceLink[] = [];
  if (!parameters) return out;

  const seenPaths = new Set<string>();
  const add = (link: DataSourceLink) => {
    if (!link.path || seenPaths.has(link.path)) return;
    seenPaths.add(link.path);
    out.push(link);
  };

  if (parameters.knowledge_base_id) {
    add({ type: 'knowledge_base', name: 'Knowledge Base', path: parameters.knowledge_base_id });
  }
  // The KEY is kept as the name so the provenance of the row stays visible, but the PATH
  // is what identifies the source.
  Object.entries(parameters).forEach(([key, value]) => {
    if (key.includes('s3') || key.includes('bucket') || key.includes('data_path')) {
      add({ type: 's3_bucket', name: key, path: value });
    }
  });
  return out;
}

export interface GuardrailLink {
  templateId: string;
  name: string;
  status: string;
  guardrailId?: string;
  piiCount: number;
  metrics?: GuardrailMetrics;
}

export interface DataProtectionEvent {
  timestamp: string;
  agentName: string;
  guardrailName: string;
  action: 'block' | 'anonymize' | 'allow' | 'flag';
  filterType: string;
  details?: string;
  inputSnippet?: string;
}

export interface UseCaseDataRequirement {
  useCaseId: string;
  useCaseName: string;
  businessDomain: string;
  status: string;
  dataReadinessScore?: number;
  technicalOwner?: string;
  businessOwner?: string;
}

export interface DataGovernanceSummary {
  totalAgents: number;
  /**
   * Deployments whose `GUARDRAIL_ID` resolves to a known guardrail template. Measured
   * protection.
   *
   * NULL when the template store was not read: resolution runs against that list, so an
   * unreadable store resolves nothing and this would come out 0 — "no agent is protected"
   * asserted over a population nobody could see. Read `templateStore` for which case.
   */
  agentsWithGuardrails: number | null;
  /**
   * Deployments naming no `GUARDRAIL_ID` at all. Measured ABSENCE, not unknown.
   *
   * Stays a plain `number` on purpose: the deploy record itself is the register of what
   * was attached, so this bucket is measured WITHOUT the template store. It is the one
   * protection figure an unreadable store does not touch.
   */
  agentsWithoutGuardrails: number;
  /**
   * Deployments naming a `GUARDRAIL_ID` that resolves to no known template. Neither
   * protected nor unprotected — something is attached in AWS whose config is unreadable
   * here. Kept as its own bucket so the other two stay measured claims.
   *
   * NULL when the template store was not read, and this one matters: over an unreadable
   * store EVERY referencing deployment lands here, and the surfaces that render it say
   * "references a guardrail that matches no known template" — a CAUSE nothing measured.
   * The three buckets sum to `totalAgents` only when this and `agentsWithGuardrails` are
   * non-null.
   */
  agentsWithUnresolvedGuardrails: number | null;
  /**
   * Every guardrail template CONFIGURED in the account, deleted ones included — the
   * honest denominator for "x of y active". NULL when the store was not read.
   *
   * This is deliberately NOT `guardrails.length` off the loader's array: that array is
   * pre-filtered to non-deleted, which made this field equal `activeGuardrails` and pinned
   * the landing page's "Active Guardrails" tile at a structural 100%. See
   * `summariseGuardrailCounts`.
   */
  totalGuardrails: number | null;
  /**
   * Templates whose status is `active`, or NULL when the store was not read.
   *
   * A measured zero still publishes as `0` — an account that configured nothing is a real
   * and reportable finding. Only an unread store is null. Render with a
   * `typeof x === 'number'` test, never truthiness.
   */
  activeGuardrails: number | null;
  /**
   * Configured templates whose status is `deleted`. The gap between `totalGuardrails` and
   * `activeGuardrails`, carried explicitly so a consumer can say WHY the ratio is not 1
   * instead of leaving the difference unexplained. NULL when the store was not read.
   */
  deletedGuardrails: number | null;
  /** PII entity types summed across templates, or NULL when the store was not read. */
  totalPiiTypesProtected: number | null;
  /**
   * Distinct PII entity types across the template catalog, or NULL when the store was not
   * read — four surfaces render `uniquePiiTypes.length` as a count, and `[].length` is a
   * well-typed 0 over a table nobody could reach.
   */
  uniquePiiTypes: string[] | null;
  last24hEvents: {
    /**
     * Invocations summed over the per-TEMPLATE metrics map, or NULL when the template
     * store was not read. The telemetry payload can be perfectly live and this number
     * still have no left-hand side: the map is keyed by template id, so an unreadable
     * store empties it and the sum comes out 0.
     */
    total: number | null;
    /**
     * Refusals, or null when unmeasured. AWS publishes no InvocationsBlocked series in
     * AWS/Bedrock/Guardrails, so this is null rather than 0 — a 0 here rendered as a
     * measured "nothing was blocked".
     */
    blocked: number | null;
    /** Masking interventions, or NULL on the same terms as `total`. */
    anonymized: number | null;
    /** Not the complement of `blocked`, and null whenever it is: a masked invocation was both acted on and answered. */
    allowed: number | null;
  };
  /**
   * Whether `last24hEvents` is a MEASUREMENT. ADDITIVE FIELD — read this before rendering
   * those four numbers under a `LiveDataBadge`.
   *
   * The telemetry fetch is `.catch(() => null)`, so a failed call left every counter at 0,
   * indistinguishable from a measured zero — and that `{0,0,0,0}` was rendered under a Live
   * badge. This flag is how you tell the two apart; the counters are additionally
   * `number | null` now, so the withheld case is unrepresentable as a zero. When it is
   * false, render an em dash and a `LiveDataBadge live={false}` / `MockDataBadge`.
   *
   * See `last24hEventsStatus` for WHICH non-live case it is.
   */
  last24hEventsLive: boolean;
  /**
   * Why `last24hEventsLive` is what it is.
   *   'live'                   — telemetry resolved; the four counters are measured.
   *   'telemetry-failed'       — `GET /govern/guardrails/telemetry` rejected. Unknown, not zero.
   *   'no-active-guardrails'   — the template store ANSWERED and holds no active guardrail,
   *                              so telemetry is never requested. A genuine zero, but of
   *                              coverage, not of traffic.
   *   'guardrails-unreadable'  — the template store did not answer, so whether an active
   *                              guardrail exists is UNKNOWN. ADDITIVE. Previously this
   *                              case reported `no-active-guardrails`, which states as a
   *                              measurement ("no active guardrail to report on") the one
   *                              thing an unread store cannot establish.
   */
  last24hEventsStatus:
    | 'live'
    | 'telemetry-failed'
    | 'no-active-guardrails'
    | 'guardrails-unreadable';
  useCasesWithDataRequirements: number;
  pendingApprovals: number;
}

/**
 * ADOPTION MATURITY (0-5 levels per dimension) — how far along the organisation is,
 * from maturity self-assessment, human use-case scoring, and platform inventory.
 *
 * This is NOT a readiness score. Control readiness ("are the controls in place and
 * effective?") is a separate 0-100 ladder owned by `useDataReadiness`, built from AWS
 * control-plane signals. This slice previously also carried Data Protection, PII
 * Coverage, Access Governance and Audit Trail dimensions on a 0-5 scale, which
 * duplicated the readiness ladder and contradicted it on identical inputs (e.g. one
 * active guardrail scored 4/5 = 80% here and 70/100 there). Those four dimensions now
 * exist only on the readiness ladder; the three genuinely-different adoption signals
 * stay here.
 */
export interface AdoptionMaturityMetrics extends AdoptionMaturityResult {
  useCaseReadiness: {
    useCaseId: string;
    name: string;
    dataReadiness: number;
    status: string;
  }[];
  maturityDataScore: number | null;
  /** `null` when no maturity assessment has a `computed` block — not "0% complete". */
  assessmentCompletion: number | null;
}

// NOTE ON DATA LINEAGE — deliberately NOT in this hook.
//
// This hook used to export a `lineageFlows: DataLineageFlow[]` built from deployments +
// templates + the guardrail resolver. It had ZERO consumers. The page at
// `/govern/data/lineage` renders `DataLineage.tsx`, which imports a SEPARATE
// `useDataLineage` hook that carried its own, broken copy of the guardrail join
// (`hasGuardrails = activeGuardrails.length > 0` applied to every flow, so
// `unprotectedFlows` was structurally 0). The careful per-deployment correction landed
// here, on dead code, while the rendered twin stayed wrong for a release.
//
// So the duplication was resolved in the direction that keeps the RENDERED surface
// correct: `lineageFlows` is deleted, and `useDataLineage` now imports
// `resolveBoundGuardrail` / `deriveProtectionStatus` from this file. The join exists once.
// Do not re-add a lineage memo here — add to `./useDataLineage` instead.

// Access Control - computed from approvals and deployments
export interface AccessControlEntry {
  resourceType: 'deployment' | 'guardrail' | 'service' | 'data';
  resourceId: string;
  resourceName: string;
  owner: string;
  createdAt: string;
  accessLevel: 'read' | 'write' | 'admin';
  /**
   * Masked for deployment rows (see `AgentDataProfile.awsAccount`), and the literal
   * `'shared'` for guardrail rows, which have no single owning account. `null` where the
   * deployment record never resolved one. No component renders this today.
   */
  awsAccount: string | null;
  awsRegion: string;
}

export interface PendingApproval {
  slug: string;
  service: string;
  framework: string;
  status: string;
  requestedBy: string;
  requestedAt: string;
  phases: { key: string; status: string }[];
}

/**
 * Which upstream feeds actually RESOLVED on the last load.
 *
 * Every feed in this hook is read through `Promise.allSettled` and a rejection leaves the
 * corresponding state at its initial `[]`. That empty array is indistinguishable from a
 * genuinely empty account, and it was being published as a measured zero: `/ontology` and
 * `/taxonomy` rendered "No use cases registered" with a confident "Create Use Case"
 * call-to-action under a green Live badge, while `/glossary` rendered "USE CASES 10" from
 * the very same `useCaseRequirements`. Same hook, same array, opposite claims — the two
 * pages just lost the race differently.
 *
 * So the flags are part of the public result, not hook-internal bookkeeping. Any surface
 * rendering a count or an empty state off these feeds must consult the matching flag and
 * gate its `LiveDataBadge` on it: absent has to stay distinguishable from measured-zero.
 */
export interface DataGovernanceSourcesLoaded {
  deployments: boolean;
  useCases: boolean;
  maturity: boolean;
  /**
   * ADDITIVE. `serviceApprovals` was the one feed with no flag, and
   * `DataAccessControl.tsx` carried an unconditional `<LiveDataBadge />` — no `live`, no
   * `source` — above TOTAL SERVICES / APPROVED / PENDING / FAILED. All four read 0 whether
   * the approvals call returned an empty pipeline or never answered at all.
   */
  serviceApprovals: boolean;
  /**
   * ADDITIVE. Whether `guardrailsApi.list()` RESOLVED — the transport fact only, and a
   * different fact from "the store behind it was readable". A rejected list and a readable
   * store that holds nothing both produced the same empty array, and nothing published
   * which had happened. `templateStore` is the verdict that combines this with the
   * store-status read; this flag is its transport input.
   */
  guardrails: boolean;
}

export interface DataGovernanceResult {
  loading: boolean;
  error: string | null;

  summary: DataGovernanceSummary;

  /** See `DataGovernanceSourcesLoaded`. Gate Live badges and empty states on these. */
  sourcesLoaded: DataGovernanceSourcesLoaded;

  /**
   * Provenance of the guardrail TEMPLATE store, in the module's shared `SourceRenderState`
   * vocabulary: `pending` → skeleton or em dash, `measured` → the number (including a real
   * `0`) under a Live badge, `unmeasured` → `NOT_MEASURED` plus `NotMeasuredChip` carrying
   * `note`.
   *
   * Every guardrail-derived field on `summary` is null exactly when this is not
   * `measured`, so the state is also the answer to "why is that field null". Pass `note`
   * through VERBATIM — it is the backend's own sentence and it names the table and the
   * region searched, which is the actionable half.
   */
  templateStore: GuardrailTemplateStoreRead;
  agentProfiles: AgentDataProfile[];
  useCaseRequirements: UseCaseDataRequirement[];
  guardrailsWithMetrics: GuardrailLink[];
  serviceApprovals: ServiceApprovalRun[];

  // Adoption maturity (0-5 levels) — NOT control readiness (see useDataReadiness)
  adoptionMaturity: AdoptionMaturityMetrics;

  // Data lineage is NOT here — see the note above `AccessControlEntry`. It lives in
  // `./useDataLineage`, which imports this file's guardrail resolver.

  // New: Access Control data
  // `accessEntries` / `pendingApprovals` were removed from this result — see the
  // deletion note at their former site. The TYPES remain, for a future measured read.

  // Raw data for components that need it
  templates: Template[];
  maturityAssessments: MaturityAssessment[];

  refresh: () => void;
}

// ────────────────────── Guardrail binding (shared) ──────────────────────

/** Tri-state protection flags. `null` is UNKNOWN and is never interchangeable with false. */
export interface GuardrailProtectionStatus {
  hasGuardrails: boolean | null;
  piiProtected: boolean | null;
  contentFiltered: boolean | null;
}

export interface BoundGuardrail {
  /** The id the deployment names, whether or not it resolves. */
  referencedGuardrailId: string | null;
  /** The guardrail template that id resolves to, or null. */
  boundGuardrail: GuardrailTemplate | null;
  /** Non-null when an id IS referenced but resolves to no known template. */
  danglingGuardrailId: string | null;
}

/**
 * Resolve the ONE guardrail a deployment actually references.
 *
 * The real binding is recorded at deploy time in the deployment's own parameters
 * (`GUARDRAIL_ID` / `GUARDRAIL_VERSION`) — the same signal `DeploymentList.tsx:324` and
 * `DeploymentDetail.tsx:421` read to render Protected vs Unprotected, which makes it the
 * authoritative one — and a guardrail template carries the Bedrock guardrail it created
 * as `g.guardrail_id`. Joining on that pair is the actual association.
 *
 * WHY THIS IS A SHARED FUNCTION AND NOT INLINED THREE TIMES
 * ---------------------------------------------------------
 * THREE call sites each used to carry their own copy of
 * `guardrails.filter(g => g.status === 'active')` — attaching EVERY active guardrail to
 * EVERY deployment, a cartesian product that asserted universal guardrail coverage from
 * the mere existence of one guardrail anywhere in the account.
 *
 * They were fixed one at a time, which is precisely the drift a duplicated join invites:
 * a now-deleted `lineageFlows` memo in this file was corrected first, `agentProfiles` was
 * left behind for a release, and the copy inside `./useDataLineage` — the only one the
 * `/govern/data/lineage` PAGE actually renders — survived both rounds with
 * `unprotectedFlows` structurally pinned at 0.
 *
 * All three now go through this one resolver. `agentProfiles` and `summary` call it below;
 * `./useDataLineage` imports it. The next correction cannot land on only one of them.
 */
export function resolveBoundGuardrail(
  deployment: Deployment,
  guardrails: GuardrailTemplate[],
): BoundGuardrail {
  const referencedGuardrailId = deployment.parameters?.GUARDRAIL_ID || null;
  const boundGuardrail = referencedGuardrailId
    ? guardrails.find(g => g.guardrail_id === referencedGuardrailId) ?? null
    : null;
  // A referenced id matching no known template is a DANGLING reference, not an
  // unguardrailed deployment. Collapsing it to "no guardrail configured" would understate
  // coverage and hide an integrity problem (stale parameter, a guardrail deleted out from
  // under a live deployment, or a cross-account id).
  const danglingGuardrailId = referencedGuardrailId && !boundGuardrail ? referencedGuardrailId : null;
  return { referencedGuardrailId, boundGuardrail, danglingGuardrailId };
}

/**
 * The three protection states, kept distinct on purpose:
 *   dangling reference -> null/null/null    (something IS attached in AWS, unreadable here)
 *   no GUARDRAIL_ID    -> false/false/false (measured absence: the deploy record IS the
 *                          register of what was attached, and it names nothing)
 *   resolved binding   -> that guardrail's own PII and content-filter config
 */
export function deriveProtectionStatus({ boundGuardrail, danglingGuardrailId }: BoundGuardrail): GuardrailProtectionStatus {
  if (danglingGuardrailId) {
    return { hasGuardrails: null, piiProtected: null, contentFiltered: null };
  }
  return {
    hasGuardrails: !!boundGuardrail,
    piiProtected: (boundGuardrail?.pii_entities?.length || 0) > 0,
    contentFiltered: (boundGuardrail?.content_filters?.length || 0) > 0,
  };
}

// ────────────────────── Guardrail population counts ──────────────────────

/** The three guardrail populations plus the only percentage they support. */
export interface GuardrailCounts {
  /** Every template the account has ever configured, deleted ones included. */
  configured: number;
  /** Templates whose status is literally `active`. */
  active: number;
  /** Templates whose status is `deleted`. Configured but no longer enforcing. */
  deleted: number;
  /**
   * `active / configured`, or `null` when nothing is configured — an empty estate is
   * not 0% because there is no denominator to be a percentage of.
   */
  activePct: number | null;
}

/**
 * Count the guardrail populations from the UNFILTERED template list.
 *
 * THE DEFECT THIS EXISTS TO PREVENT is a percentage that can only ever be 100%.
 * The loader filtered `status !== 'deleted'` out of the list BEFORE anything counted it,
 * and `summary` then derived both sides of the ratio from that one pruned array:
 * `totalGuardrails: guardrails.length` and `activeGuardrails: active.length`. Because
 * every surviving template in this account is `active`, the two were the same number, so
 * the landing page rendered "GUARDRAILS ACTIVE 7 · 7 total configured" and
 * "Active Guardrails 100%" under a Live badge. It was not a measurement of coverage; it
 * was an identity. No data could have made that tile read anything but 100%.
 *
 * It also contradicted two siblings: `/govern/data/quality` and `/govern/data/readiness`
 * both read the unfiltered list and correctly said "7 / 11".
 *
 * Authoritative at the time of the fix: 11 configured, 7 active, 4 deleted = 64%.
 *
 * So the denominator is taken from the whole list and only the NUMERATOR filters. Callers
 * that mean "the guardrails currently in force" still want the filtered array — that is a
 * different question from "how many have we configured", and conflating them is what
 * produced the structural 100%.
 */
export function summariseGuardrailCounts(
  allTemplates: readonly Pick<GuardrailTemplate, 'status'>[],
): GuardrailCounts {
  const configured = allTemplates.length;
  const active = allTemplates.filter(g => g.status === 'active').length;
  const deleted = allTemplates.filter(g => g.status === 'deleted').length;
  return {
    configured,
    active,
    deleted,
    activePct: configured > 0 ? Math.round((active / configured) * 100) : null,
  };
}

// ────────────────────── Use-case panel gating ──────────────────────

/**
 * The four things a use-case panel can honestly be in.
 *   'loading'    — the read is still in flight. Nothing is known yet, not even failure.
 *   'unreadable' — the read finished and did NOT resolve. The count is UNKNOWN.
 *   'empty'      — the read resolved and the register is genuinely empty. A measured zero.
 *   'rows'       — the read resolved with use cases.
 *
 * 'loading' is a separate state and not folded into 'unreadable' on purpose. Both have an
 * empty array and a false `useCasesLoaded`, so an implementation that checks only the flag
 * reports a confident "could not read use cases" for the whole cold load — swapping one
 * false claim (a measured zero) for another (a failure that has not happened). The three
 * post-load states are only reachable once `loading` is false.
 */
export type UseCasePanelState = 'loading' | 'unreadable' | 'empty' | 'rows';

/**
 * Decide what a use-case panel may claim.
 *
 * THE DEFECT THIS EXISTS TO PREVENT: `/govern/data/ontology` and `/govern/data/taxonomy`
 * both branched on `useCaseRequirements.length === 0` alone and rendered "No use cases
 * registered" with a "Create Use Case" call-to-action under an UNGATED green
 * `LiveDataBadge`. The hook substitutes `[]` whenever the `prioritizationApi` read is slow
 * or rejects, so a failed read produced a confident claim that the register was empty —
 * while `/govern/data/glossary`, reading the very same `useCaseRequirements`, rendered
 * "USE CASES 10". One array, two pages, opposite claims, decided by who lost the race.
 *
 * `length === 0` is therefore NOT a sufficient test, and this function exists so the rule
 * is written once and both pages cannot drift apart again. The order matters: `loading`
 * is checked first (nothing is known while the read is in flight), then the resolve flag
 * (when the feed never answered, the row count carries no information at all), and only
 * then the count.
 */
export function useCasePanelState(
  loading: boolean,
  useCasesLoaded: boolean,
  useCaseCount: number,
): UseCasePanelState {
  if (loading) return 'loading';
  if (!useCasesLoaded) return 'unreadable';
  return useCaseCount === 0 ? 'empty' : 'rows';
}

// ─────────────────────────── Hook ───────────────────────────

export function useDataGovernance(): DataGovernanceResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  // Raw data from APIs
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  // The guardrails IN FORCE (non-deleted). This is the right input to the deployment
  // binding, the PII aggregates and the access register — a deleted template enforces
  // nothing, so it must not contribute protection anywhere.
  const [guardrails, setGuardrails] = useState<GuardrailTemplate[]>([]);
  // The UNFILTERED template list, kept solely so "x active of y configured" has a real
  // denominator. Pruning before counting is what made that ratio a structural 100%.
  const [allGuardrails, setAllGuardrails] = useState<GuardrailTemplate[]>([]);
  const [guardrailMetricsMap, setGuardrailMetricsMap] = useState<Map<string, GuardrailMetrics>>(new Map());
  // PROVENANCE of the two arrays above, from `GET /guardrails/store-status`. Fetched BESIDE
  // the list, never after it and never conditionally on the list being empty: the ambiguity
  // it resolves is invisible from the list alone, so a caller cannot know when to ask.
  const [storeStatus, setStoreStatus] = useState<AwsGuardrailStoreStatus | null>(null);
  // Account-wide PII masking/redaction interventions. Not per-guardrail: CloudWatch
  // reports it by policy type (SensitiveInformationPolicy), not by guardrail.
  const [anonymizedCount, setAnonymizedCount] = useState(0);
  const [useCases, setUseCases] = useState<UseCase[]>([]);
  const [serviceApprovals, setServiceApprovals] = useState<ServiceApprovalRun[]>([]);
  const [maturityAssessments, setMaturityAssessments] = useState<MaturityAssessment[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  // Which feeds actually resolved. Lets the adoption-maturity ladder tell "genuinely
  // zero" apart from "signal unavailable" instead of scoring both as level 0.
  const [sourcesLoaded, setSourcesLoaded] = useState<DataGovernanceSourcesLoaded>({
    deployments: false,
    useCases: false,
    maturity: false,
    serviceApprovals: false,
    guardrails: false,
  });
  // Same idea for the guardrail telemetry rollup behind `last24hEvents`. Without this a
  // rejected telemetry call and a real zero both rendered as 0 under a Live badge.
  const [telemetryStatus, setTelemetryStatus] =
    useState<'live' | 'telemetry-failed' | 'no-active-guardrails'>('telemetry-failed');

  // Load data from APIs
  useEffect(() => {
    const loadData = async () => {
      setLoading(true);
      setError(null);

      try {
        const [
          deploymentsRes, guardrailsRes, useCasesRes, approvalsRes, maturityRes, templatesRes,
          storeStatusRes,
        ] = await Promise.allSettled([
          deploymentsApi.list(),
          guardrailsApi.list(),
          prioritizationApi.list(),
          serviceApprovalApi.list(),
          maturityApi.list(),
          getTemplates(),
          // `.catch(() => null)` is required: a PROVENANCE read that fails must not take out
          // the data read it describes. `templateStoreRead` treats a missing status as
          // unknown rather than as reachable, so losing this call withholds counts instead
          // of inventing them.
          guardrailsApi.storeStatus().catch(() => null),
        ]);

        setSourcesLoaded({
          deployments: deploymentsRes.status === 'fulfilled',
          useCases: useCasesRes.status === 'fulfilled',
          maturity: maturityRes.status === 'fulfilled',
          serviceApprovals: approvalsRes.status === 'fulfilled',
          guardrails: guardrailsRes.status === 'fulfilled',
        });

        setStoreStatus(storeStatusRes.status === 'fulfilled' ? storeStatusRes.value : null);

        if (deploymentsRes.status === 'fulfilled') {
          setDeployments(deploymentsRes.value);
        }

        let activeGuardrails: GuardrailTemplate[] = [];
        if (guardrailsRes.status === 'fulfilled') {
          // BOTH lists are kept. The filtered one feeds every protection claim; the raw
          // one is the denominator for "x of y configured". Previously only the filtered
          // array survived this block, so the configured total was unrecoverable and
          // `totalGuardrails === activeGuardrails` by construction.
          setAllGuardrails(guardrailsRes.value);
          activeGuardrails = guardrailsRes.value.filter(g => g.status !== 'deleted');
          setGuardrails(activeGuardrails);
        }

        if (useCasesRes.status === 'fulfilled') {
          setUseCases(useCasesRes.value);
        }

        if (approvalsRes.status === 'fulfilled') {
          setServiceApprovals(approvalsRes.value);
        }

        if (maturityRes.status === 'fulfilled') {
          setMaturityAssessments(maturityRes.value);
        }

        if (templatesRes.status === 'fulfilled') {
          setTemplates(templatesRes.value);
        }

        // Per-guardrail metrics in ONE request, over a 1-day window because the cards
        // that render these are labelled "Events (24h)". This replaced a loop over
        // guardrailsApi.getMetrics(template_id, 24) — N requests, all 404 when the
        // template store is unreadable — with the fleet-wide telemetry endpoint.
        const activeWithBedrock = activeGuardrails.filter(g => g.status === 'active');
        if (activeWithBedrock.length > 0) {
          const telemetry = await governGuardrailsApi
            .telemetry(DATA_GOVERNANCE_WINDOW_DAYS)
            .catch(() => null);
          // `null` here is a FAILED read, not a measured zero. Recorded so `summary` can
          // say so instead of publishing {0,0,0,0} as a measurement.
          setTelemetryStatus(telemetry === null ? 'telemetry-failed' : 'live');
          setGuardrailMetricsMap(metricsByTemplateId(activeWithBedrock, telemetry));
          // Masking/redaction is only measurable per policy type, not per guardrail,
          // so it is tracked account-wide alongside the per-template map.
          setAnonymizedCount(anonymizedFromPolicies(telemetry));
        } else {
          // Nothing to measure rather than a failure to measure — a different claim.
          setTelemetryStatus('no-active-guardrails');
        }

      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load data governance data');
        // A stale status from a previous load must not survive a failed one, or the next
        // render claims a provenance this attempt never established.
        setStoreStatus(null);
      } finally {
        setLoading(false);
      }
    };

    loadData();
  }, [refreshKey]);

  // Transform deployments into agent data profiles
  const agentProfiles = useMemo<AgentDataProfile[]>(() => {
    return deployments.map(d => {
      // Extract data sources from deployment parameters. See
      // `dataSourcesFromParameters` for the dedupe and for why no sensitivity is stamped.
      const dataSources: DataSourceLink[] = dataSourcesFromParameters(d.parameters);

      // ── The guardrail this deployment actually references ──
      //
      // WRONG BEFORE: `guardrails.filter(g => g.status === 'active').map(...)` attached
      // EVERY active guardrail to EVERY deployment, and the PII/regex/filter aggregates
      // below were `guardrails.flatMap(...)` across the whole account. Both were then
      // rendered per agent. Every agent therefore showed an identical, account-wide
      // protection posture, and any deployment counted as protected as soon as ONE
      // guardrail existed anywhere in the account.
      //
      // The join now runs through the shared `resolveBoundGuardrail`, the same resolver
      // `summary` below and `./useDataLineage` use, on
      // `parameters.GUARDRAIL_ID` -> `guardrail.guardrail_id`.
      const binding = resolveBoundGuardrail(d, guardrails);
      const { boundGuardrail, danglingGuardrailId } = binding;

      // At most one entry. A dangling reference contributes NO entry, because there is no
      // template to describe — it is carried out as `danglingGuardrailId` instead.
      const associatedGuardrails: GuardrailLink[] = boundGuardrail
        ? [{
            templateId: boundGuardrail.template_id,
            name: boundGuardrail.name,
            status: boundGuardrail.status,
            guardrailId: boundGuardrail.guardrail_id,
            piiCount: boundGuardrail.pii_entities?.length || 0,
            metrics: guardrailMetricsMap.get(boundGuardrail.template_id),
          }]
        : [];

      // Scoped to the bound guardrail, never `guardrails.flatMap(...)`. `null` (not `[]`)
      // when the reference dangles: that guardrail's config is genuinely unreadable here,
      // and an empty array would render as a measured zero.
      const dataProtectionSummary = danglingGuardrailId
        ? { piiEntitiesProtected: null, sensitiveRegexes: null, contentFiltersActive: null }
        : {
            piiEntitiesProtected: [...new Set((boundGuardrail?.pii_entities ?? []).map(p => p.type))],
            sensitiveRegexes: (boundGuardrail?.sensitive_regexes ?? []).map(r => r.name),
            contentFiltersActive: (boundGuardrail?.content_filters ?? []).map(f => f.type),
          };

      return {
        deploymentId: d.deployment_id,
        deploymentName: d.deployment_name,
        templateId: d.template_id,
        status: d.status,
        createdBy: d.created_by,
        createdAt: d.created_at,
        awsAccount: d.aws_account,
        awsRegion: d.aws_region,
        dataSources,
        guardrails: associatedGuardrails,
        protectionStatus: deriveProtectionStatus(binding),
        dataProtectionSummary,
        danglingGuardrailId,
      };
    });
  }, [deployments, guardrails, guardrailMetricsMap]);

  // Transform use cases into data requirements
  const useCaseRequirements = useMemo<UseCaseDataRequirement[]>(() => {
    return useCases.map(uc => ({
      useCaseId: uc.use_case_id,
      useCaseName: uc.name,
      businessDomain: uc.business_domain,
      status: uc.status,
      dataReadinessScore: uc.scores?.technical_feasibility?.data_readiness,
      technicalOwner: uc.technical_owner,
      businessOwner: uc.business_owner,
    }));
  }, [useCases]);

  /**
   * THE TEMPLATE STORE'S OWN PROVENANCE. Everything `summary` derives from the guardrail
   * list is gated on this and nothing is gated on `allGuardrails.length`, which is the
   * number that reads the same whether the table was empty or unreadable.
   *
   * `listFailed` is `!loading && !sourcesLoaded.guardrails`: the flag is false before the
   * first load too, and `templateStoreRead` checks `listFailed` FIRST, so passing it
   * unguarded would publish "the list did not answer" for the whole cold load.
   */
  const templateStore = useMemo<GuardrailTemplateStoreRead>(
    () => templateStoreRead({
      status: storeStatus,
      loading,
      listFailed: !loading && !sourcesLoaded.guardrails,
      templateCount: allGuardrails.length,
    }),
    [storeStatus, loading, sourcesLoaded.guardrails, allGuardrails.length],
  );

  // Aggregate recent data protection events

  // Compute summary statistics
  const summary = useMemo<DataGovernanceSummary>(() => {
    // Counts come from the UNFILTERED list so the denominator is the configured estate.
    // `guardrails` (non-deleted) still drives every protection aggregate below.
    const guardrailCounts = summariseGuardrailCounts(allGuardrails);
    const allPiiTypes = guardrails.flatMap(g => (g.pii_entities || []).map(p => p.type));
    const uniquePiiTypes = [...new Set(allPiiTypes)];

    // Aggregate metrics
    let totalInvocations = 0;
    // null until a guardrail reports a real refusal count. AWS publishes no
    // InvocationsBlocked series, so `0` here would be a fabricated all-clear.
    let totalBlocked: number | null = null;
    let totalAllowed: number | null = null;

    guardrailMetricsMap.forEach(m => {
      totalInvocations += m.total_invocations;
      totalBlocked = addMeasured(totalBlocked, m.blocked_count);
      totalAllowed = addMeasured(totalAllowed, m.allowed_count);
    });
    // Account-wide, from the SensitiveInformationPolicy dimension — the only place
    // AWS reports masking. Summing per-guardrail anonymized_count gave a constant 0,
    // because no per-guardrail masking metric exists to populate it.
    const totalAnonymized = anonymizedCount;

    // Count agents (Bedrock Agents from agentProfiles, not just deployments)
    // For now, use deployments as proxy for agents
    const agentCount = deployments.length;

    // Guardrail coverage, through the SAME resolver the profiles and lineage use.
    //
    // WRONG BEFORE: `Object.keys(d.parameters).some(k => k.includes('guardrail'))`, a
    // case-SENSITIVE substring test against a parameter that is spelled `GUARDRAIL_ID`.
    // It therefore never matched, so `agentsWithGuardrails` was structurally 0 and
    // `agentsWithoutGuardrails` was the entire fleet — and the landing page's "Guardrail
    // Coverage" tile rendered 0% for an account whose deployments were in fact guardrailed.
    // It also tested only for the key's PRESENCE, so a dangling id would have counted as
    // protected. Three mutually exclusive buckets now, summing to `agentCount`.
    //
    // BOTH resolved buckets go through `templateDerivedCount`. Resolution runs against the
    // template list, so an unreadable store resolves nothing: `agentsWithGuardrails` would
    // be 0 ("no agent is protected") and `agentsWithUnresolvedGuardrails` would be every
    // referencing deployment, rendered as "matches no known template" — a cause nothing
    // measured. `agentsWithoutGuardrails` is NOT gated: a deployment naming no
    // `GUARDRAIL_ID` is measured by its own record, store or no store.
    const bindings = deployments.map(d => resolveBoundGuardrail(d, guardrails));
    const agentsWithGuardrails = templateDerivedCount(
      templateStore, bindings.filter(b => b.boundGuardrail).length,
    );
    const agentsWithUnresolvedGuardrails = templateDerivedCount(
      templateStore, bindings.filter(b => b.danglingGuardrailId).length,
    );
    const agentsWithoutGuardrails = bindings.filter(b => !b.referencedGuardrailId).length;

    // `no-active-guardrails` is a claim ABOUT THE TEMPLATE STORE, so it may only be made
    // when that store answered. The loader skips the telemetry call whenever the active
    // list is empty — which it also is when the table could not be read — and the two
    // surfaces that print this reason say "no active guardrail to report on", stating as a
    // measurement the one thing an unread store cannot establish. The other two arms
    // describe the TELEMETRY read and are unaffected.
    const eventsStatus: DataGovernanceSummary['last24hEventsStatus'] =
      telemetryStatus === 'no-active-guardrails' && templateStore.state !== 'measured'
        ? 'guardrails-unreadable'
        : telemetryStatus;

    return {
      totalAgents: agentCount,
      agentsWithGuardrails,
      agentsWithoutGuardrails,
      agentsWithUnresolvedGuardrails,
      totalGuardrails: templateDerivedCount(templateStore, guardrailCounts.configured),
      activeGuardrails: templateDerivedCount(templateStore, guardrailCounts.active),
      deletedGuardrails: templateDerivedCount(templateStore, guardrailCounts.deleted),
      totalPiiTypesProtected: templateDerivedCount(templateStore, allPiiTypes.length),
      // The ARRAY itself is withheld, not just a count off it: four surfaces render
      // `uniquePiiTypes.length`, and `[].length` is a well-typed 0.
      uniquePiiTypes: templateStore.state === 'measured' ? uniquePiiTypes : null,
      last24hEvents: {
        // Summed over `guardrailMetricsMap`, which is keyed by TEMPLATE id — an unreadable
        // store empties the map and every sum comes out 0 over a population nobody read.
        // `blocked` and `allowed` are already null on that path (`addMeasured` is never
        // reached over an empty map), so only these two needed the gate.
        total: templateDerivedCount(templateStore, totalInvocations),
        blocked: totalBlocked,
        anonymized: templateDerivedCount(templateStore, totalAnonymized),
        allowed: totalAllowed,
      },
      last24hEventsLive: telemetryStatus === 'live',
      last24hEventsStatus: eventsStatus,
      useCasesWithDataRequirements: useCases.filter(uc =>
        uc.scores?.technical_feasibility?.data_readiness !== undefined
      ).length,
      pendingApprovals: serviceApprovals.filter(sa => sa.status === 'pending' || sa.status === 'running').length,
    };
  }, [deployments, guardrails, allGuardrails, guardrailMetricsMap, anonymizedCount, useCases, serviceApprovals, telemetryStatus, templateStore]);

  // Guardrails with metrics for detailed view
  const guardrailsWithMetrics = useMemo<GuardrailLink[]>(() => {
    return guardrails.map(g => ({
      templateId: g.template_id,
      name: g.name,
      status: g.status,
      guardrailId: g.guardrail_id,
      piiCount: g.pii_entities?.length || 0,
      metrics: guardrailMetricsMap.get(g.template_id),
    }));
  }, [guardrails, guardrailMetricsMap]);

  // Compute ADOPTION MATURITY (0-5 levels) from maturity assessments, human use-case
  // scoring, and platform deployment inventory. Control readiness is NOT computed here —
  // it is the 0-100 ladder in useDataReadiness, built from AWS control-plane signals.
  const adoptionMaturity = useMemo<AdoptionMaturityMetrics>(() => {
    // Get data dimension score from most recent maturity assessment
    const latestMaturity = maturityAssessments
      .filter(a => a.status === 'Complete' || a.status === 'In Progress')
      .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())[0];

    const maturityDataScore = latestMaturity?.computed?.dimensions?.data?.average ?? null;
    // `?? null`, matching the line above. `computed` is `ComputedMaturity | null`, so
    // `?? 0` published "0% complete" for an assessment that was never computed — and
    // these two lines read the same nullable object.
    const assessmentCompletion = latestMaturity?.computed?.completion ?? null;

    // Get use case data readiness scores
    const useCaseReadiness = useCases
      .filter(uc => uc.scores?.technical_feasibility?.data_readiness !== undefined)
      .map(uc => ({
        useCaseId: uc.use_case_id,
        name: uc.name,
        dataReadiness: uc.scores.technical_feasibility.data_readiness,
        status: uc.status,
      }));

    // The 0-5 maturity ladder lives in the shared engine so both of the module's
    // scales are declared in one place and cannot be rescaled into each other.
    const maturity = computeAdoptionMaturity({
      maturityDataScore,
      assessmentName: latestMaturity?.name ?? null,
      maturityLoaded: sourcesLoaded.maturity,
      useCaseDataReadinessScores: useCaseReadiness.map(uc => uc.dataReadiness),
      useCasesLoaded: sourcesLoaded.useCases,
      deploymentCount: deployments.length,
      deploymentsLoaded: sourcesLoaded.deployments,
    });

    return {
      ...maturity,
      useCaseReadiness,
      maturityDataScore,
      assessmentCompletion,
    };
  }, [maturityAssessments, useCases, deployments, sourcesLoaded]);

  // DELETED 2026-11-02: the `accessEntries` and `pendingApprovals` memos.
  //
  // Same precedent as the `lineageFlows` deletion documented above, and the same reason:
  // nothing in `frontend/src` read either field. `accessEntries` was the worse of the
  // two because it was not merely dead, it was dead AND INVENTING:
  //
  //   accessLevel: 'admin'   on EVERY entry, for both deployments and guardrails. No
  //                          deployment or guardrail record carries an access level, so
  //                          this was a permissions verdict with no source.
  //   awsRegion: 'us-east-1' hardcoded on the guardrail branch. Guardrails are
  //                          multi-region in this estate, and the payload carries a
  //                          `region` field, so this was simply wrong — not a sentinel.
  //                          (`awsAccount: 'shared'` on the same branch IS a documented
  //                          sentinel and was not the defect.)
  //
  // A dead memo is cheap; a dead memo holding a fabricated verdict is a loaded gun,
  // because the obvious next step for anyone building an access-control surface is to
  // render the field that already exists. `AccessControlEntry` / `PendingApproval` are
  // kept as types: they describe a shape a future measured read would fill.

  return {
    loading,
    error,
    summary,
    templateStore,
    sourcesLoaded,
    agentProfiles,
    useCaseRequirements,
    guardrailsWithMetrics,
    serviceApprovals,
    adoptionMaturity,
    templates,
    maturityAssessments,
    refresh: () => setRefreshKey(k => k + 1),
  };
}

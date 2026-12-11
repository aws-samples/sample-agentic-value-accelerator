/**
 * useGuardrailMetrics — Shared hook for consistent guardrail data across all Govern pages
 *
 * This hook consolidates guardrail metric fetching into one reusable source of truth,
 * ensuring all pages (FleetOverview, ComplianceCenter, GovernanceCommandCenter, etc.)
 * show the same guardrail numbers.
 *
 * Features:
 * - Fetches guardrail templates (control plane) plus one live telemetry call
 * - Caches results to avoid redundant API calls
 * - Returns computed stats (active, draft, failed counts)
 * - Aggregates metrics (invocations, blocked, allowed, anonymized)
 * - Provides loading and error states
 *
 * THREE requests total, regardless of fleet size: `guardrailsApi.list()` for the
 * templates, `governGuardrailsApi.telemetry()` for every guardrail's CloudWatch rollup,
 * and `guardrailsApi.storeStatus()` for the provenance of the first one. Per-template
 * metrics are derived from that one telemetry payload (see guardrailTelemetryMetrics.ts),
 * so the window is TELEMETRY_WINDOW_DAYS and is reported back as `windowDays` — do not
 * label these numbers with a fixed window.
 *
 * WHY THE THIRD REQUEST EXISTS
 * ----------------------------
 * `GET /guardrails` returns a bare `[]` BOTH when the account has no guardrail templates
 * and when the table holding them could not be read at all. The backend knows the
 * difference — `guardrail_service.py` catches ResourceNotFoundException, records the
 * reason, and publishes it on `GET /guardrails/store-status` — and this hook used to
 * discard that answer, turning an unreadable store into a measured-looking zero on every
 * surface that renders these counts. Measured 2026-12-08: the table does not exist in any
 * probed region, so that zero was the live state rather than a hypothetical.
 *
 * The distinction is published two ways, and callers need both:
 *   - `templateStore` — the store's own state, table, region and the backend's note.
 *   - every template-derived count is `number | null`, NULL when the store did not
 *     answer. A count with no population is not zero.
 */

import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { guardrailsApi, governGuardrailsApi } from '../../api/client';
import type {
  AwsGuardrailStoreStatus, AwsGuardrailTelemetryResponse, AwsRegionProvenance,
} from '../../api/client';
import type { GuardrailTemplate, GuardrailMetrics } from '../../types';
import { addMeasured, metricsByTemplateId } from './guardrailTelemetryMetrics';
import type { SourceRenderState } from './governanceSourceLiveness';
import { useDataSources } from './DataSourceContext';

// ─────────────────────────── Types ───────────────────────────

export interface GuardrailSummary {
  template_id: string;
  name: string;
  status: string;
  features: string[];
  guardrail_id?: string;
  created_at: string;
  metrics?: GuardrailMetrics;
}

export interface AggregatedGuardrailMetrics {
  /**
   * Invocations summed over the TEMPLATE join, or null when the template store could not
   * be read. Every field here is keyed by template id, so an unreadable store empties the
   * map and a `0` would be the same invention as a zero template count.
   */
  totalInvocations: number | null;
  /**
   * Refusals, or null when unmeasured. AWS publishes no InvocationsBlocked series, so
   * null is the live state and `0` would be a fabricated all-clear.
   */
  blockedCount: number | null;
  /** Not the complement of blockedCount, and null whenever it is. */
  allowedCount: number | null;
  /** null on an unreadable template store, for the same reason as totalInvocations. */
  anonymizedCount: number | null;
  /** null when blockedCount is — a 0% rate asserted from an absent metric is a claim. */
  blockRate: number | null;
}

/**
 * Provenance of the control-plane guardrail TEMPLATE store (DynamoDB), read from
 * `GET /api/v1/guardrails/store-status`.
 *
 * The three states are the module's shared `SourceRenderState` vocabulary rather than a
 * new one, so a guardrail tile degrades the way every other Govern tile already does:
 * `pending` → skeleton, `measured` → a number under a Live badge, `unmeasured` → an em
 * dash plus the reason. `seeded` never occurs here; nothing in this store is seeded.
 */
export interface GuardrailTemplateStoreRead {
  state: SourceRenderState;
  /** The table the backend searched. Null until the status read lands. */
  tableName: string | null;
  /** The region it searched in. Null until the status read lands. */
  controlRegion: string | null;
  /**
   * The BACKEND's own sentence, carried verbatim — it names the table and the region and
   * says what to do about it. Populated only on the `unmeasured` state. This surface
   * publishes what it measured and never guesses a cause it cannot see, so when the
   * status read itself did not answer the note says exactly that and nothing more.
   */
  note: string | null;
}

/**
 * Derive the template store's state from the two reads that can speak to it.
 *
 * `templateCount > 0` is itself proof the table was read — rows cannot come out of a
 * table nobody could reach — so a failed `storeStatus()` does NOT retract a non-empty
 * list. The ambiguous case is an EMPTY list, and that is the only one that needs the
 * sibling route.
 *
 * Pure and exported so the null-vs-zero rule can be asserted as a VALUE. `tsc` sees
 * nothing wrong with `reachable ?? true`, `!!status?.reachable` or `|| 0`, and each of
 * those destroys the distinction this hook exists to carry.
 */
export function templateStoreRead(input: {
  status: AwsGuardrailStoreStatus | null;
  loading: boolean;
  listFailed: boolean;
  templateCount: number;
}): GuardrailTemplateStoreRead {
  const { status, loading, listFailed, templateCount } = input;
  const where = {
    tableName: status?.table_name ?? null,
    controlRegion: status?.control_region ?? null,
  };

  if (listFailed) {
    return {
      ...where,
      state: 'unmeasured',
      note:
        'The guardrail template list did not answer, so there is no template population '
        + 'to count.',
    };
  }
  if (status === null && templateCount > 0) {
    // The rows are the measurement. Reporting `unmeasured` here would withhold a count
    // the account demonstrably has, which is the mirror of the defect being fixed.
    return { ...where, state: 'measured', note: null };
  }
  if (status === null) {
    if (loading) return { ...where, state: 'pending', note: null };
    return {
      ...where,
      state: 'unmeasured',
      note:
        'The guardrail store-status read did not answer, so an empty template list cannot '
        + 'be told apart from a table that could not be read.',
    };
  }
  if (status.reachable) return { ...where, state: 'measured', note: null };
  return {
    ...where,
    state: 'unmeasured',
    note:
      status.note
      ?? `Guardrail template table '${status.table_name}' could not be read in `
        + `${status.control_region}, so there is no template population to count.`,
  };
}

/**
 * A count taken over the template store, or NULL when that store was not read.
 *
 * The same shape as `measuredCount` in governanceSourceLiveness.ts, for the case where the
 * population is the guardrail template table rather than an aggregator source. Use this
 * instead of `rows.length`, `?? 0` or `|| 0` at every site that derives a number from
 * `guardrailsApi.list()`:
 *
 *   N     the table answered and holds N matching rows
 *   0     the table answered and holds none — a MEASUREMENT, and it must render as 0
 *   null  the table was not read; render an em dash and `store.note`
 */
export function templateDerivedCount(
  store: GuardrailTemplateStoreRead,
  value: number,
): number | null {
  return store.state === 'measured' ? value : null;
}

export interface GuardrailMetricsResult {
  // Loading & error states
  loading: boolean;
  error: string | null;

  // Raw template data
  templates: GuardrailTemplate[];

  // Transformed summary data with metrics
  guardrails: GuardrailSummary[];

  // Aggregated metrics (sum of all active guardrails)
  metrics: AggregatedGuardrailMetrics;

  /**
   * Status counts, or NULL when nothing was counted.
   *
   * Null is not an error state and not a zero: it means the population these counts are
   * taken over was never read, so there is no number to publish. Read `countsState` for
   * which of the three cases you are in, and `templateStore.note` for the reason.
   */
  activeCount: number | null;
  draftCount: number | null;
  failedCount: number | null;

  /** Total count (excludes deleted). Null on the same terms as the three above. */
  totalCount: number | null;

  /**
   * Provenance of the four counts above, in the module's shared vocabulary.
   *
   * `measured` whenever the counts came from live Bedrock telemetry OR from a template
   * store that answered — a measured zero is still `measured` and must render as `0`.
   * `pending` while the reads are in flight. `unmeasured` when the counts would have come
   * from a store that could not be read, which is exactly when they are null.
   */
  countsState: SourceRenderState;

  /** The template store's own state, table, region and note. See GuardrailTemplateStoreRead. */
  templateStore: GuardrailTemplateStoreRead;

  /**
   * Provenance of every count above: true = deployed Bedrock guardrails, false =
   * control-plane template rows. Callers MUST badge off this and relabel the counts
   * "templates" on the false path — the two are not the same fact, and rendering them
   * identically claims guardrails are enforcing in production when they may be drafts.
   */
  bedrockLive: boolean;

  // Trailing window the metrics above cover, in days. Callers that label the numbers
  // must read this rather than hard-coding a window — it used to be 24h per template
  // and is now the single telemetry window (TELEMETRY_WINDOW_DAYS).
  windowDays: number;

  // Region coverage of the guardrail telemetry fan-out. A governed region that did not
  // answer is dropped rather than failing the request, so the aggregated invocation and
  // intervention counts can be a floor. Null when the response carried no provenance
  // block, i.e. single-region by construction.
  regions: AwsRegionProvenance | null;

  // Refresh function
  refresh: () => void;
}

// ─────────────────────────── Cache ───────────────────────────

// Module-level cache to share data across hook instances
interface CacheEntry {
  templates: GuardrailTemplate[];
  metricsMap: Map<string, GuardrailMetrics>;
  telemetry: AwsGuardrailTelemetryResponse | null;
  /** Cached WITH the templates, so a cache hit can never serve rows without their provenance. */
  storeStatus: AwsGuardrailStoreStatus | null;
  timestamp: number;
}

let cache: CacheEntry | null = null;
const CACHE_TTL_MS = 30000; // 30 seconds cache TTL

/** Trailing window for both the fleet totals and the per-template metrics derived from them. */
export const TELEMETRY_WINDOW_DAYS = 30;

// Bedrock guardrail statuses treated as "in-progress" (analogous to template drafts)
const BEDROCK_DRAFT_STATES = ['CREATING', 'UPDATING', 'VERSIONING', 'DELETING'];


/** Bedrock guardrail status treated as live and enforcing. */
export const BEDROCK_READY_STATE = 'READY';

export interface GuardrailStatusCensus {
  /** Every guardrail the payload reports, whatever its status. */
  total: number;
  ready: number;
  draft: number;
  failed: number;
  /** total - ready - draft - failed. A status this build does not classify. */
  other: number;
}

/**
 * Status census over a guardrail fleet. ONE definition of "active", in one place.
 *
 * WHY THIS IS EXTRACTED
 * ---------------------
 * `total_guardrails` is `len(guardrails)` with NO status predicate, and the multi-region
 * merge sums those unfiltered counts. `ConfigGuardrailsSideBySide` rendered that number
 * under the label "Active Guardrails", under a Live badge — so a fleet of 7 guardrails of
 * which 2 were CREATING and 1 FAILED read as "4 Active" nowhere and "7 Active" on that
 * tile. The project already had a status-aware count (`activeCount` on READY, plus
 * `draftCount` and `failedCount`) right here in this hook, and that panel bypassed the
 * hook entirely to fetch the endpoint directly.
 *
 * `total` is kept and published BESIDE `ready` rather than replaced by it: the total is a
 * real measurement of the fleet, and a tile showing only the READY count hides the
 * CREATING and FAILED ones. Publish the denominator beside the numerator.
 *
 * `other` exists so the four buckets always sum to `total`. Bedrock can add a status, and
 * a census whose parts silently fail to add up is how a bucket goes missing.
 *
 * `declaredTotal` is the payload's own `total_guardrails` when there is one. It can exceed
 * `guardrails.length` on a partial read, and in that case the surplus is `other` — not
 * assumed READY.
 */
export function guardrailStatusCensus(
  guardrails: readonly { status: string }[],
  declaredTotal?: number | null,
): GuardrailStatusCensus {
  const ready = guardrails.filter(g => g.status === BEDROCK_READY_STATE).length;
  const draft = guardrails.filter(g => BEDROCK_DRAFT_STATES.includes(g.status)).length;
  const failed = guardrails.filter(g => g.status === 'FAILED').length;
  const total = Math.max(
    declaredTotal != null && Number.isFinite(declaredTotal) ? declaredTotal : 0,
    guardrails.length,
  );
  return { total, ready, draft, failed, other: Math.max(0, total - ready - draft - failed) };
}

// Track in-flight requests to prevent duplicate calls
let pendingRequest: Promise<void> | null = null;

// ─────────────────────────── Helper ───────────────────────────

function featureSummary(t: GuardrailTemplate): string[] {
  const features: string[] = [];
  if (t.content_filters?.length > 0) features.push('Content');
  if (t.pii_entities?.length > 0) features.push('PII');
  if (t.denied_topics?.length > 0) features.push('Topics');
  if (t.word_filter?.enable_profanity || (t.word_filter?.blocked_words?.length ?? 0) > 0) features.push('Words');
  if (t.contextual_grounding?.enabled) features.push('Grounding');
  return features;
}

// ─────────────────────────── Hook ───────────────────────────

export function useGuardrailMetrics(): GuardrailMetricsResult {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  // Local state from cache
  const [templates, setTemplates] = useState<GuardrailTemplate[]>([]);
  const [metricsMap, setMetricsMap] = useState<Map<string, GuardrailMetrics>>(new Map());
  const [guardrailTelemetry, setGuardrailTelemetry] = useState<AwsGuardrailTelemetryResponse | null>(null);
  const [storeStatus, setStoreStatus] = useState<AwsGuardrailStoreStatus | null>(null);

  // Data source context for health reporting
  const { updateSource } = useDataSources();

  // Track if component is mounted
  const isMounted = useRef(true);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  // Load data from API or cache
  useEffect(() => {
    const loadData = async () => {
      // Check cache first
      const now = Date.now();
      if (cache && (now - cache.timestamp) < CACHE_TTL_MS && refreshKey === 0) {
        // Use cached data
        if (isMounted.current) {
          setTemplates(cache.templates);
          setMetricsMap(cache.metricsMap);
          setGuardrailTelemetry(cache.telemetry);
          setStoreStatus(cache.storeStatus);
          setLoading(false);
          setError(null);
        }
        return;
      }

      // If there's already a pending request, wait for it
      if (pendingRequest && refreshKey === 0) {
        await pendingRequest;
        if (cache && isMounted.current) {
          setTemplates(cache.templates);
          setMetricsMap(cache.metricsMap);
          setGuardrailTelemetry(cache.telemetry);
          setStoreStatus(cache.storeStatus);
          setLoading(false);
          setError(null);
        }
        return;
      }

      setLoading(true);
      setError(null);

      // Create the fetch promise
      const fetchPromise = (async () => {
        try {
          // Fetch guardrail templates (control-plane) + live Bedrock guardrail telemetry in parallel.
          // The live telemetry drives the COUNTS; templates drive per-template metrics.
          //
          // `storeStatus()` is the PROVENANCE of the first call and is fetched beside it,
          // never after it and never conditionally on the list being empty: the ambiguity
          // it resolves is invisible from the list alone, so a caller cannot know when to
          // ask. It is `.catch(() => null)` like the telemetry read — a provenance call
          // that fails must not take out the data call, and `templateStoreRead` treats a
          // missing status as unknown rather than as reachable.
          const [guardrailsRes, telemetryRes, storeStatusRes] = await Promise.all([
            guardrailsApi.list(),
            governGuardrailsApi.telemetry(TELEMETRY_WINDOW_DAYS).catch(() => null),
            guardrailsApi.storeStatus().catch(() => null),
          ]);
          const activeGuardrails = guardrailsRes.filter(t => t.status !== 'deleted');

          if (!isMounted.current) return;

          // Per-template metrics come out of the telemetry call already made above —
          // one request for the whole fleet instead of one per guardrail.
          const newMetricsMap = metricsByTemplateId(
            activeGuardrails.filter(g => g.status === 'active'),
            telemetryRes,
          );

          // Update cache
          cache = {
            templates: activeGuardrails,
            metricsMap: newMetricsMap,
            telemetry: telemetryRes,
            storeStatus: storeStatusRes,
            timestamp: Date.now(),
          };

          // Update local state
          if (isMounted.current) {
            setTemplates(activeGuardrails);
            setMetricsMap(newMetricsMap);
            setGuardrailTelemetry(telemetryRes);
            setStoreStatus(storeStatusRes);
            setError(null);
            // Only the AWS telemetry call can attest that AWS Bedrock is reachable.
            //
            // This used to also OR in `activeGuardrails.length > 0 || newMetricsMap.size > 0`.
            // Both of those are derived from guardrailsApi.list(), which reads guardrail
            // TEMPLATES out of the control-plane's own DynamoDB table (see the comment on the
            // fetch above, and /api/v1/guardrails). So rows in our own database flipped the
            // shared `aws-bedrock` source to live — a source marked `critical: true` in
            // DataSourceContext, feeding the platform-wide "N/M live sources" indicator and
            // the page badges that read from it. With Bedrock unreachable, 11 template rows
            // would still have asserted it was live.
            //
            // Every sibling call gates on the payload's own flag — AgentCorePostureCard
            // (`d?.live`), DevToolsGovernance (`harnesses?.live`), HallucinationDetection
            // (`d.live`), GovernanceCommandCenter (`data.eval_jobs.live`). This one was the
            // outlier.
            if (telemetryRes?.live) {
              updateSource('aws-bedrock', { status: 'live', lastFetch: Date.now() });
            }
          }
        } catch (err) {
          console.error('Failed to load guardrail metrics:', err);
          if (isMounted.current) {
            setError('Failed to load guardrail data');
            // A stale status from a previous load must not survive a failed one, or the
            // next render claims a provenance this attempt never established.
            setStoreStatus(null);
            updateSource('aws-bedrock', { status: 'error', error: 'Guardrails API unavailable' });
          }
        } finally {
          if (isMounted.current) {
            setLoading(false);
          }
          pendingRequest = null;
        }
      })();

      pendingRequest = fetchPromise;
      await fetchPromise;
    };

    loadData();
  }, [refreshKey, updateSource]);

  // Transform templates for display (with metrics)
  const guardrails = useMemo<GuardrailSummary[]>(() => {
    return templates.map(t => ({
      template_id: t.template_id,
      name: t.name,
      status: t.status,
      features: featureSummary(t),
      guardrail_id: t.guardrail_id,
      created_at: t.created_at,
      metrics: metricsMap.get(t.template_id),
    }));
  }, [templates, metricsMap]);

  /**
   * THE TEMPLATE STORE'S OWN PROVENANCE. Everything derived from `templates` below is
   * gated on this and nothing is gated on `templates.length`, which is the number that
   * reads the same whether the table was empty or unreadable.
   */
  const templateStore = useMemo(
    () => templateStoreRead({
      status: storeStatus,
      loading,
      listFailed: error !== null,
      templateCount: templates.length,
    }),
    [storeStatus, loading, error, templates.length],
  );
  const templateJoinMeasured = templateStore.state === 'measured';

  // Aggregate guardrail metrics
  const metrics = useMemo<AggregatedGuardrailMetrics>(() => {
    // Every total below is summed over `metricsMap`, which is keyed by TEMPLATE id, so an
    // unreadable template store empties the map and the sums come out at 0 over a
    // population nobody read. Null instead, including `totalInvocations` — the telemetry
    // payload may be perfectly live, but the number this hook publishes is the amount of
    // traffic through AVA-MANAGED TEMPLATES, and that join has no left-hand side.
    if (!templateJoinMeasured) {
      return {
        totalInvocations: null,
        blockedCount: null,
        allowedCount: null,
        anonymizedCount: null,
        blockRate: null,
      };
    }

    let totalInvocations = 0;
    // null until measured — see addMeasured.
    let blockedCount: number | null = null;
    let allowedCount: number | null = null;
    let anonymizedCount = 0;

    metricsMap.forEach(m => {
      totalInvocations += m.total_invocations;
      blockedCount = addMeasured(blockedCount, m.blocked_count);
      allowedCount = addMeasured(allowedCount, m.allowed_count);
      anonymizedCount += m.anonymized_count;
    });

    return {
      totalInvocations,
      blockedCount,
      allowedCount,
      anonymizedCount,
      // null, not 0, when refusals were never measured: a 0% block rate reads as a
      // measured all-clear. See addMeasured.
      blockRate: blockedCount === null || totalInvocations <= 0
        ? null
        : (blockedCount / totalInvocations) * 100,
    };
  }, [metricsMap, templateJoinMeasured]);

  // Compute status counts — prefer live Bedrock telemetry (bedrock:ListGuardrails) when it
  // returns data, otherwise fall back to the DynamoDB template counts so behavior is unchanged
  // when Bedrock is unreachable or the account has no deployed guardrails.
  const bedrockLive = !!(guardrailTelemetry?.live && guardrailTelemetry.total_guardrails > 0);
  // All three go through `guardrailStatusCensus` so there is exactly one definition of
  // READY / draft / FAILED, shared with every other consumer of this payload. Three
  // separate `.filter()` chains is three places for the predicate to drift, which is how
  // one panel ended up labelling the UNFILTERED total "Active Guardrails".
  const census = useMemo(
    () => bedrockLive
      ? guardrailStatusCensus(guardrailTelemetry!.guardrails, guardrailTelemetry!.total_guardrails)
      : null,
    [bedrockLive, guardrailTelemetry],
  );
  /**
   * WHERE THE PUBLISHED COUNTS CAME FROM, and therefore whether they exist at all.
   *
   * `census` is non-null exactly when `bedrockLive` is true, and on that path the numbers
   * are measured from `bedrock:ListGuardrails` — the template store being unreadable does
   * not touch them, so it must not withhold them either. On the FALLBACK path the counts
   * are template rows, and then the store's state is the counts' state.
   */
  const countsState: SourceRenderState = census ? 'measured' : templateStore.state;
  // `templateDerivedCount` on every fallback arm, never `.length` on its own. An unreadable
  // store leaves `templates` empty, so each of these filters returns 0 — a number that is
  // indistinguishable from an account with no guardrail templates and that four rendered
  // surfaces were publishing as a measurement.
  const activeCount = census
    ? census.ready
    : templateDerivedCount(templateStore, templates.filter(g => g.status === 'active').length);
  const draftCount = census
    ? census.draft
    : templateDerivedCount(templateStore, templates.filter(g => g.status === 'draft').length);
  const failedCount = census
    ? census.failed
    : templateDerivedCount(templateStore, templates.filter(g => g.status === 'failed').length);
  const totalCount = bedrockLive
    ? guardrailTelemetry!.total_guardrails
    : templateDerivedCount(templateStore, templates.length);

  // Refresh function - invalidates cache and refetches
  const refresh = useCallback(() => {
    cache = null; // Invalidate cache
    setRefreshKey(k => k + 1);
  }, []);

  return {
    loading,
    error,
    templates,
    guardrails,
    metrics,
    activeCount,
    draftCount,
    failedCount,
    totalCount,
    countsState,
    templateStore,
    /**
     * Whether the counts above describe DEPLOYED Bedrock guardrails or control-plane
     * TEMPLATE rows. Computed since this hook was written and never returned, which left
     * callers unable to tell the two apart: "3 guardrails enforcing in production" and
     * "3 draft rows in our own table" rendered identically. A caller that shows these
     * counts must badge them off this flag and relabel them "templates" when it is false.
     */
    bedrockLive,
    windowDays: guardrailTelemetry?.window_days ?? TELEMETRY_WINDOW_DAYS,
    regions: guardrailTelemetry?.regions ?? null,
    refresh,
  };
}

export default useGuardrailMetrics;

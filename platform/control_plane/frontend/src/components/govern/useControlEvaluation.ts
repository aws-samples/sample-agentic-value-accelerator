/**
 * useControlEvaluation — Hook for live control evaluation from AWS sources.
 *
 * Takes framework controls with autoDetectSource, calls the backend evaluate
 * endpoint, and returns merged controls with live status. Controls without
 * autoDetectSource keep their mockData status.
 *
 * This is the `measured` basis merge point (see ./controlBasis). Only 99 of the 826
 * controls in COMPLIANCE_CENTER_FRAMEWORKS declare an `autoDetectSource` at all, and the
 * hook is skipped outside the Frameworks/checklist view, so it is only ever asked about
 * the one framework on screen. Nothing here may be spent as a page-wide provenance claim.
 *
 * Features:
 * - Caches results by control ID set to avoid redundant API calls
 * - Returns whether evaluations came from live AWS data
 * - Provides source latency info for observability
 * - Gracefully degrades if the API is unavailable
 * - Stamps `basis: 'measured'` on rows a verdict actually arrived for, and flags rows an
 *   evaluator could not answer for without touching their status
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  governControlsApi,
  type ControlEvaluation,
  type EvaluateControlsResponse,
  type ControlEvaluationRequest,
} from '../../api/client';
import type { ComplianceControl, ControlStatus } from './mockData';

export interface UseControlEvaluationOptions {
  /** Controls to evaluate — only those with autoDetectSource will be sent to the API. */
  controls: ComplianceControl[];
  /** If true, skip evaluation (useful for conditional fetching). */
  skip?: boolean;
  /** Polling interval in ms. Set to 0 to disable polling. Default: 0 (no polling). */
  pollInterval?: number;
}

export interface UseControlEvaluationReturn {
  /** Map of controlId -> ControlEvaluation for controls with live data. */
  evaluations: Map<string, ControlEvaluation>;
  /** Whether any evaluations came from live AWS sources. */
  live: boolean;
  /** Loading state. */
  loading: boolean;
  /** Error message if API failed. */
  error: string | null;
  /** Source latency info from the last evaluation. */
  sources: Record<string, { live: boolean; latency_ms: number }>;
  /** Manually trigger a refresh. */
  refresh: () => Promise<void>;
  /** Merge live evaluations into a control, returning updated status. */
  mergeControl: (control: ComplianceControl) => ComplianceControl;
  /** Get merged controls array. */
  getMergedControls: (controls: ComplianceControl[]) => ComplianceControl[];
  /** Controls submitted for evaluation (those carrying an `autoDetectSource`). */
  requestedCount: number;
  /** Controls an evaluator returned a usable verdict for. The measured-coverage numerator. */
  measuredCount: number;
  /** Controls an evaluator ran for and could not answer (`unknown` / `error`). */
  unreadableCount: number;
}

/**
 * Classify a backend evaluation into "this is a verdict" vs "this is not".
 *
 * Replaces a `mapEvaluationStatus` whose `default` branch collapsed everything it did not
 * recognise into `'not-started'`. Because the real wire enum is
 * `pass | fail | partial | unknown | error` (see `ControlEvaluation` in api/client.ts),
 * that default was doing most of the work: `partial` lost its in-flight meaning, and both
 * `unknown` (no evaluator exists for the named source) and `error` (the AWS call threw)
 * rendered as a grey "N/A" indistinguishable from a control someone deliberately marked
 * not-applicable. Three different backend answers, one misleading pill.
 *
 * `unknown` and `error` now produce NO verdict at all. That is the honest reading: the
 * backend looked and could not tell us, which is neither a pass nor a fail nor a
 * measurement, so the row must keep the status it already had and say so.
 */
type EvaluationVerdict =
  | { kind: 'verdict'; status: ControlStatus }
  | { kind: 'no-verdict' };

export function resolveVerdict(status: ControlEvaluation['status']): EvaluationVerdict {
  switch (status) {
    case 'pass':
      return { kind: 'verdict', status: 'pass' };
    case 'fail':
      return { kind: 'verdict', status: 'fail' };
    case 'partial':
    case 'in-progress':
      return { kind: 'verdict', status: 'in-progress' };
    case 'unknown':
    case 'error':
    case 'not-evaluated':
    default:
      return { kind: 'no-verdict' };
  }
}

/**
 * Create a cache key from a set of control IDs and their sources.
 * Used to avoid redundant API calls when controls haven't changed.
 */
function createCacheKey(controls: ControlEvaluationRequest[]): string {
  return controls
    .map((c) => `${c.id}:${c.autoDetectSource}`)
    .sort()
    .join('|');
}

export function useControlEvaluation(
  options: UseControlEvaluationOptions
): UseControlEvaluationReturn {
  const { controls, skip = false, pollInterval = 0 } = options;

  const [evaluations, setEvaluations] = useState<Map<string, ControlEvaluation>>(new Map());
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sources, setSources] = useState<Record<string, { live: boolean; latency_ms: number }>>({});

  // Track the last cache key to avoid redundant fetches
  const lastCacheKeyRef = useRef<string>('');
  const mountedRef = useRef(true);

  // Extract controls with autoDetectSource
  const evaluatableControls = useMemo((): ControlEvaluationRequest[] => {
    return controls
      .filter((c) => c.autoDetectSource)
      .map((c) => ({
        id: c.id,
        autoDetectSource: c.autoDetectSource!,
      }));
  }, [controls]);

  const cacheKey = useMemo(() => createCacheKey(evaluatableControls), [evaluatableControls]);

  const fetchEvaluations = useCallback(async (force = false) => {
    // Skip if no controls to evaluate or if explicitly skipped
    if (skip || evaluatableControls.length === 0) {
      setEvaluations(new Map());
      setLive(false);
      setLoading(false);
      return;
    }

    // Skip if cache key hasn't changed (unless forced)
    if (!force && cacheKey === lastCacheKeyRef.current && evaluations.size > 0) {
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const response: EvaluateControlsResponse = await governControlsApi.evaluate(evaluatableControls);

      if (!mountedRef.current) return;

      // Build evaluation map
      const evalMap = new Map<string, ControlEvaluation>();
      response.evaluations.forEach((ev) => {
        evalMap.set(ev.controlId, ev);
      });

      setEvaluations(evalMap);
      setLive(response.live);
      setSources(response.sources);
      lastCacheKeyRef.current = cacheKey;
    } catch (err) {
      if (!mountedRef.current) return;

      console.warn('Control evaluation API unavailable:', err);
      setError('Control evaluation unavailable');
      setLive(false);
      // Keep existing evaluations on error to avoid UI flicker
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [skip, evaluatableControls, cacheKey, evaluations.size]);

  // Initial fetch
  useEffect(() => {
    mountedRef.current = true;
    fetchEvaluations();

    return () => {
      mountedRef.current = false;
    };
  }, [fetchEvaluations]);

  // Polling (if enabled)
  useEffect(() => {
    if (skip || pollInterval <= 0) return;

    const intervalId = setInterval(() => {
      fetchEvaluations(true);
    }, pollInterval);

    return () => clearInterval(intervalId);
  }, [skip, pollInterval, fetchEvaluations]);

  // Merge a single control with its live evaluation.
  //
  // THIS IS THE `measured` BASIS MERGE POINT. It is the only place in the frontend that
  // overwrites a control's status from a live AWS read, so it is the only place entitled
  // to stamp `basis: 'measured'`. Controls it returns untouched keep whatever basis they
  // arrived with — which matters, because `useComplianceAttestations` has already run and
  // may have stamped `attested` on this row.
  const mergeControl = useCallback(
    (control: ComplianceControl): ComplianceControl => {
      if (!control.autoDetectSource) {
        return control;
      }

      const evaluation = evaluations.get(control.id);
      if (!evaluation) {
        return control;
      }

      const verdict = resolveVerdict(evaluation.status);

      if (verdict.kind === 'no-verdict') {
        // An evaluator ran and could not answer. Do NOT touch `status`: whatever is there
        // (a seeded literal, or an earlier attestation) is still the only thing we have,
        // and overwriting it with `not-started` — as this hook used to — manufactures a
        // deliberate-looking "N/A" out of a failed read. Basis is left alone for the same
        // reason: nothing was measured, so nothing was upgraded.
        return {
          ...control,
          basisUnreadable: true,
          basisNote:
            evaluation.evidence ||
            `No verdict from ${evaluation.source || control.autoDetectSource} (${evaluation.status})`,
        };
      }

      return {
        ...control,
        status: verdict.status,
        // From the evaluator ALONE. These two used to read
        // `evaluation.evidence || control.evidence` and
        // `... || control.lastReviewed`, so a measured row with an evaluator that
        // supplied no evidence string rendered the CATALOG'S hand-authored one — inside a
        // solid emerald card, counted as measured, and exported with
        // Provenance="Measured". The superseded literal is preserved in
        // `seededEvidence` / `seededLastReviewed` (stamped by the attestation merge, which
        // runs first) and is displayed only where `bucketOf` says the row is not measured.
        //
        // This hook is also called on raw catalog controls by the per-framework views,
        // where nothing has quarantined the literals yet; dropping the fallback is what
        // stops them riding onto a measured row there too.
        evidence: evaluation.evidence || undefined,
        lastReviewed: evaluation.lastEvaluated?.split('T')[0] || undefined,
        seededEvidence: control.seededEvidence ?? control.evidence,
        seededLastReviewed: control.seededLastReviewed ?? control.lastReviewed,
        basis: 'measured',
        basisSource: evaluation.source || control.autoDetectSource,
        basisAt: evaluation.lastEvaluated,
        basisUnreadable: false,
        basisNote: evaluation.evidence || undefined,
        // Add live metadata for UI display
        liveEvaluated: true,
        liveConfidence: evaluation.confidence,
      } as ComplianceControl & { liveEvaluated: boolean; liveConfidence: number };
    },
    [evaluations]
  );

  // Merge all controls
  const getMergedControls = useCallback(
    (controlsToMerge: ComplianceControl[]): ComplianceControl[] => {
      return controlsToMerge.map(mergeControl);
    },
    [mergeControl]
  );

  // Manual refresh
  const refresh = useCallback(async () => {
    await fetchEvaluations(true);
  }, [fetchEvaluations]);

  // Coverage counters, derived from the response rather than from how many controls were
  // asked about. `requestedCount` and `measuredCount` differ whenever the backend has no
  // evaluator for a named source — on the current catalog that is `secrets-manager`,
  // `api-gateway` and `cost-explorer` (one control each), which come back `unknown`.
  const { measuredCount, unreadableCount } = useMemo(() => {
    let measured = 0;
    let unreadable = 0;
    evaluations.forEach((ev) => {
      if (resolveVerdict(ev.status).kind === 'verdict') measured += 1;
      else unreadable += 1;
    });
    return { measuredCount: measured, unreadableCount: unreadable };
  }, [evaluations]);

  return {
    evaluations,
    live,
    loading,
    error,
    sources,
    refresh,
    mergeControl,
    getMergedControls,
    requestedCount: evaluatableControls.length,
    measuredCount,
    unreadableCount,
  };
}

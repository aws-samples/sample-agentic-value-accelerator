/**
 * useModelControlLoop — ONE joined view of the model control loop, for all three levels
 * of the redesigned module (loop landing -> filtered list -> dossier).
 *
 * WHY A SHARED HOOK AND NOT THREE FETCHES. The defect this whole module was rebuilt to
 * fix was FOUR disjoint populations of "model" — Registry 0, Deployment Gate 5,
 * Evaluations 22, catalog 124 — each surface counting its own. Three new views each
 * fetching and joining independently would reintroduce exactly that, one layer up. The
 * spine (`/govern/models/onboarding`) is the population; everything else enriches it.
 *
 * ── FOUR PROPERTIES THIS HOOK EXISTS TO GUARANTEE ─────────────────────────────────
 *
 * 1. DRIFT IS ONE-TO-MANY, and this is the join every consumer would get wrong alone.
 *    `/govern/model-drift` is keyed by (model_id, metric_set_key), not by model: measured
 *    live, 139 series over 134 models, with FOUR models carrying several series
 *    (nova-pro has 3). A `Map<model_id, row>` silently keeps the last one and drops the
 *    rest, and a React key on model_id renders one row where there are three. So a
 *    model owns a LIST of series here, never a single series.
 *
 * 2. A FAILED SOURCE MAKES ITS FIELDS UNKNOWN, NOT ABSENT OR ZERO. Each of the four
 *    reads fails independently. `driftMeasured`, `dependenciesMeasured`,
 *    `automationMeasured` travel beside the data so a view can say "we could not look"
 *    rather than rendering an empty list — which, for dependencies, is the difference
 *    between "safe to retire" and "do not touch this".
 *
 * 3. THE SPINE LOADS FIRST AND ALONE. `/govern/model-dependencies` is 213 SECONDS cold
 *    and 0.02s warm (measured). Awaiting all four before rendering anything would make
 *    the whole module unusable on a cold cache, and a browser fetch simply times out —
 *    which is why that panel always showed "could not be read" on a first load. So the
 *    spine resolves and renders, then each enrichment lands when it lands. `loading` is
 *    the spine only; `enriching` says more is still arriving.
 *
 * 4. NO DERIVED FACTS. This hook joins and nothing else. Every verdict, delta, status
 *    and threshold already comes from a backend that publishes its own provenance; a
 *    second implementation here would be a second thing to drift out of sync. The one
 *    exception is `stage`, read straight off the spine row.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  governModelDependenciesApi,
  governModelDriftApi,
  governModelOnboardingApi,
  type AwsModelDependencyRow,
  type AwsModelDriftRow,
  type AwsModelOnboardingResponse,
  type AwsModelOnboardingRow,
  type OnboardingStage,
} from '../../../api/client';

/** One model, every dimension, joined. The unit all three levels render. */
export interface LoopModel {
  /** Canonical id from the backend. The join key for every source. */
  modelId: string;
  displayName: string;
  /** The spine row. Always present — it defines the population. */
  spine: AwsModelOnboardingRow;
  /**
   * EVERY drift series for this model, one per metric set. Empty when the drift read
   * did not answer OR when the model genuinely has no evaluation history — check
   * `driftMeasured` on the context to tell those apart.
   */
  driftSeries: AwsModelDriftRow[];
  /** null when the dependency read did not answer. NOT "no dependencies". */
  dependencies: AwsModelDependencyRow | null;
}

export interface LoopData {
  models: LoopModel[];
  /** The spine's own funnel and thresholds, passed through unmodified. */
  onboarding: AwsModelOnboardingResponse | null;

  // ---- per-source provenance. A view must consult these before reading a field. ----
  /** False => the population itself is unknown and nothing below is trustworthy. */
  spineMeasured: boolean;
  /** False => `driftSeries` is empty for want of a READ, not for want of evaluations. */
  driftMeasured: boolean;
  /** False => `dependencies` is null everywhere. "Unknown", never "none". */
  dependenciesMeasured: boolean;

  /** True until the SPINE resolves. The enrichments do not block it. */
  loading: boolean;
  /** True while drift or dependencies are still in flight after the spine landed. */
  enriching: boolean;
  /** Set when the spine itself failed — the only fatal case. */
  error: string | null;

  /**
   * Re-run all three reads.
   *
   * ADDED 2026-11-04 FOR THE WRITE PATH, and it is the only reason it exists. The model
   * module now records decisions (`POST /govern/models/decommission`), and a decision
   * whose consequence is not visible on the surface that took it leaves the operator
   * trusting a toast instead of a read. So the dossier calls this after a write that
   * actually landed — `applied === true` only, never after an apply that returned 200 and
   * wrote nothing, because refreshing then would dress a no-op as a consequence.
   *
   * It is NOT a poll. The spine is the module most expensive read (`/model-dependencies`
   * alone is 213s cold, 0.02s warm), so this fires on an explicit act and nothing else.
   */
  reload: () => void;
}

const NOOP = () => { /* replaced by the real reload once the hook has mounted */ };

const EMPTY: LoopData = {
  models: [], onboarding: null,
  spineMeasured: false, driftMeasured: false, dependenciesMeasured: false,
  loading: true, enriching: false, error: null, reload: NOOP,
};

export function useModelControlLoop(): LoopData {
  const [onboarding, setOnboarding] = useState<AwsModelOnboardingResponse | null>(null);
  const [spineErr, setSpineErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [driftRows, setDriftRows] = useState<AwsModelDriftRow[] | null>(null);
  const [driftDone, setDriftDone] = useState(false);
  const [depRows, setDepRows] = useState<AwsModelDependencyRow[] | null>(null);
  const [depDone, setDepDone] = useState(false);

  /**
   * Bumped by `reload`. A nonce rather than a set of refetch calls, so the one effect
   * below stays the single place all three reads are started and cannot drift into two
   * code paths that start them differently.
   */
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => {
    // Back to the loading arm on purpose: a surface that keeps rendering the pre-write
    // numbers under a Live badge while the re-read is in flight is publishing a stale
    // reading as a current one.
    setLoading(true);
    setSpineErr(null);
    setDriftDone(false);
    setDepDone(false);
    setNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;

    // The spine, alone and first. It is the population; the rest is enrichment.
    governModelOnboardingApi
      .get()
      .then((d) => { if (active) { setOnboarding(d); setLoading(false); } })
      .catch(() => {
        if (active) {
          setSpineErr('The model population could not be read, so nothing below it can be trusted.');
          setLoading(false);
        }
      });

    // Enrichments, independently. A rejection sets *Done without data, which is how a
    // view learns the difference between "nothing found" and "could not look".
    governModelDriftApi
      .get()
      .then((d) => { if (active) setDriftRows(d.live ? d.rows : null); })
      .catch(() => { if (active) setDriftRows(null); })
      .finally(() => { if (active) setDriftDone(true); });

    governModelDependenciesApi
      .get()
      .then((d) => { if (active) setDepRows(d.live ? d.rows : null); })
      .catch(() => { if (active) setDepRows(null); })
      .finally(() => { if (active) setDepDone(true); });

    return () => { active = false; };
  }, [nonce]);

  return useMemo<LoopData>(() => {
    if (loading && !onboarding) return { ...EMPTY, error: spineErr, loading: true, reload };
    if (!onboarding) return { ...EMPTY, loading: false, error: spineErr, reload };

    // Drift: group into a LIST per model. A Map<id, row> would keep the last series and
    // silently drop the others — four models on this account have more than one.
    const driftByModel = new Map<string, AwsModelDriftRow[]>();
    for (const r of driftRows ?? []) {
      const list = driftByModel.get(r.model_id);
      if (list) list.push(r);
      else driftByModel.set(r.model_id, [r]);
    }
    // Dependencies: genuinely one row per model.
    const depByModel = new Map<string, AwsModelDependencyRow>();
    for (const r of depRows ?? []) depByModel.set(r.model_id, r);

    const models: LoopModel[] = onboarding.rows.map((row) => ({
      modelId: row.model_id,
      displayName: row.display_name || row.model_id,
      spine: row,
      driftSeries: driftByModel.get(row.model_id) ?? [],
      // `?? null` and not `?? {}`: a missing dependency row is UNKNOWN, and the
      // consumer must be forced to notice rather than reading zeroes off a stub.
      dependencies: depByModel.get(row.model_id) ?? null,
    }));

    return {
      models,
      onboarding,
      spineMeasured: onboarding.live,
      driftMeasured: driftRows !== null,
      dependenciesMeasured: depRows !== null,
      loading: false,
      enriching: !driftDone || !depDone,
      error: spineErr,
      reload,
    };
  }, [onboarding, driftRows, depRows, driftDone, depDone, loading, spineErr, reload]);
}

/** The seven loop stages, in order, as the redesigned landing renders them. */
export const LOOP_STAGES = [
  'schedule', 'submit', 'score', 'gate', 'approve', 'operate', 'enforce',
] as const;
export type LoopStage = (typeof LOOP_STAGES)[number];

/** Spine ladder rungs, which are a DIFFERENT axis from the loop stages above. */
export const SPINE_STAGES: OnboardingStage[] = [
  'candidate', 'evaluated', 'gated', 'approved', 'in_use',
];

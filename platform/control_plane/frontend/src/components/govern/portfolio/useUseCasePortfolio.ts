/**
 * Data hook for the use-case portfolio lifecycle surface.
 *
 * THE BUILD JOIN IS OFF BY DEFAULT. `include_build` makes the backend read the AWS fleet
 * to count agents per use case, and that read is ~66s cold. A board that blocks on it is a
 * board nobody opens twice, so it is opt-in and the response's own note explains that the
 * zeros are a NOT-ASKED rather than a measurement.
 *
 * NOTHING HERE DERIVES A NUMBER THE BACKEND DID NOT SEND. Every count, coverage flag and
 * note is forwarded. The one computed thing is `maxFunnelCount`, which is a rendering
 * scale rather than a claim about the portfolio.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  useCasePortfolioApi,
  type LifecycleStage,
  type LifecycleStageMeta,
  type UseCasePortfolioResponse,
  type ApprovalScopeCoverage,
} from '../../../api/client';

/**
 * Pre-request source value. `'unavailable'` asserts that a read was TRIED and failed;
 * before the first request nothing has been tried, and the SLA Center rendered that
 * distinction wrong for a while ("GET /operations/sla · unavailable" while the request was
 * still queued). Keep the two apart at the display site by pairing with `loading`.
 */
export const SOURCE_NOT_YET_READ = 'not yet read';

export interface UseCasePortfolioState {
  data: UseCasePortfolioResponse | null;
  stages: LifecycleStageMeta[];
  loading: boolean;
  /** The request itself failed, as opposed to answering with nothing. */
  error: string | null;
  live: boolean;
  source: string;
  note: string | null;
  /** Largest `ever_reached` across the funnel, for bar scaling. 0 when nothing is governed. */
  maxFunnelCount: number;
  refresh: () => void;
  includeBuild: boolean;
  setIncludeBuild: (v: boolean) => void;
  /** Store-wide approval census. Null before the read answers, or when it failed. */
  coverage: ApprovalScopeCoverage | null;
  /** The coverage read itself failed. Kept apart from `error`, which is the BOARD's. */
  coverageError: string | null;
}

export function useUseCasePortfolio(): UseCasePortfolioState {
  const [data, setData] = useState<UseCasePortfolioResponse | null>(null);
  const [stages, setStages] = useState<LifecycleStageMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [includeBuild, setIncludeBuild] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [coverage, setCoverage] = useState<ApprovalScopeCoverage | null>(null);
  const [coverageError, setCoverageError] = useState<string | null>(null);

  const refresh = useCallback(() => setRefreshKey(k => k + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      useCasePortfolioApi.portfolio(includeBuild),
      // The stage axis. Fetched from the server rather than hardcoded here so the board
      // cannot offer a transition the store would refuse - both ends read one table. The
      // platform this was ported from redeclares its stage list in six files at three
      // different lengths, and a detail view there computes a position of -1 for any
      // pre-governance use case as a direct result.
      useCasePortfolioApi.stages(),
    ])
      .then(([portfolio, stageMeta]) => {
        if (cancelled) return;
        setData(portfolio);
        setStages(stageMeta.stages);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : 'The portfolio could not be read.');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [includeBuild, refreshKey]);

  // THE APPROVAL CENSUS IS FETCHED SEPARATELY, AND DELIBERATELY NOT IN THE `Promise.all`
  // ABOVE. Inside it, one failing read would reject the whole chain and blank the board - so
  // an approval-store outage would present as "the portfolio could not be read", which is a
  // claim about the wrong thing. On its own, a failure leaves `coverage` null and the board
  // renders without the panel.
  //
  // It carries its OWN honesty triple rather than borrowing the board's: the two are
  // different reads of different tables, and `live` is about THE READ.
  useEffect(() => {
    let cancelled = false;
    setCoverage(null);
    setCoverageError(null);
    useCasePortfolioApi
      .approvalsCoverage()
      .then(c => {
        if (!cancelled) setCoverage(c);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setCoverageError(
          e instanceof Error ? e.message : 'The approval store could not be read.'
        );
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const maxFunnelCount = useMemo(() => {
    if (!data) return 0;
    return data.funnel.reduce((m, b) => Math.max(m, b.ever_reached, b.count), 0);
  }, [data]);

  return {
    data,
    stages,
    loading,
    error,
    live: data?.live ?? false,
    source: data?.source ?? SOURCE_NOT_YET_READ,
    note: data?.note ?? null,
    maxFunnelCount,
    refresh,
    includeBuild,
    setIncludeBuild,
    coverage,
    coverageError,
  };
}

/** Band ordering for grouping the funnel. Derived from the server's `band` string. */
export const BAND_ORDER = ['pre-governance', 'governance', 'terminal'] as const;
export type Band = (typeof BAND_ORDER)[number];

export const BAND_LABEL: Record<string, string> = {
  'pre-governance': 'Pre-governance',
  governance: 'Governance',
  terminal: 'Terminal',
};

export const BAND_CAPTION: Record<string, string> = {
  'pre-governance':
    'An idea being shaped. No governance artefact is expected yet, so an empty requirement list here is not a gap.',
  governance:
    'The band the requirement gates apply to. Each step is what a gate attaches to, which is why advancement is one stage at a time.',
  terminal:
    'Outcomes, not steps. Reachable from any live stage, and deliberately with no way back out - a suspended use case stays in the abandonment count rather than walking back into the active population.',
};

/**
 * Stage display metadata. Labels come from the SERVER (`stages[].stage` is the label), so
 * this map carries only presentation - never a second copy of the axis, and never a
 * position. A stage missing from here renders with a neutral icon rather than breaking.
 */
export const STAGE_ICON: Record<string, string> = {
  Ideation: 'light-bulb',
  Prototype: 'beaker',
  'Prove Value': 'chart-bar',
  Submitted: 'inbox',
  'Risk Assessed': 'shield-exclamation',
  'Threat Modeled': 'shield-check',
  Evaluated: 'clipboard-document-check',
  Reviewed: 'eye',
  Approved: 'check-badge',
  Onboarding: 'rocket-launch',
  Deployed: 'server-stack',
  Revalidated: 'arrow-path',
  Suspended: 'pause-circle',
  Decommissioned: 'archive-box',
};

/** Terminal stages are rose; governance slate-indigo; pre-governance amber-ish. */
export function bandTone(band: string): { bar: string; chip: string; text: string } {
  if (band === 'terminal') {
    return { bar: 'bg-rose-400', chip: 'bg-rose-50 text-rose-700 border-rose-200', text: 'text-rose-700' };
  }
  if (band === 'pre-governance') {
    return { bar: 'bg-amber-400', chip: 'bg-amber-50 text-amber-700 border-amber-200', text: 'text-amber-700' };
  }
  return { bar: 'bg-indigo-400', chip: 'bg-indigo-50 text-indigo-700 border-indigo-200', text: 'text-indigo-700' };
}

export function stageLabel(stage: LifecycleStage | null): string {
  return stage ?? 'Not governed';
}

/**
 * LiveHeader — the one shared header strip for every "Live · from AWS" surface.
 *
 * Unifies the live dot, uppercase source label, sub-caption, an optional
 * auto-refreshing indicator, and an optional right-aligned summary — so every live
 * hero across Govern looks and reads identically (cohesion). Falls to a neutral
 * grey dot + honest label when the surface isn't live.
 */
import type { ReactNode } from 'react';

interface LiveHeaderProps {
  /** True when the surface has live data. Drives the pulsing dot + emerald label. */
  live: boolean;
  /**
   * True while the read is still in flight. Takes precedence over `live`.
   *
   * Without this the header had only two arms, and because `live` is `false` before a
   * response exists, every pending read rendered the not-live arm: FinOps announced
   * "AWS ACCOUNT NOT CONNECTED" over a Cost Explorer payload that was cached and 0.98s
   * away. A loading state must not borrow either verdict, so this arm is neither emerald
   * nor the grey "not connected" grey — it is a slow slate pulse that reads as work in
   * progress, and callers pass a "Reading…" label to match.
   */
  pending?: boolean;
  /** Uppercase label, e.g. "Live · Bedrock model evaluations". */
  label: string;
  /** Muted sub-caption (the API / what it is). */
  caption?: string;
  /** True to show the small "auto-refreshing" indicator (polling surfaces). */
  autoRefresh?: boolean;
  /** Optional right-aligned summary node (counts, totals). */
  right?: ReactNode;
}

export default function LiveHeader({ live, pending = false, label, caption, autoRefresh, right }: LiveHeaderProps) {
  // `pending` wins: while the request is in flight `live` is stale or default, so reading
  // it would assert a verdict nothing has established yet.
  const isLive = live && !pending;
  return (
    <div className="flex items-center gap-2 mb-3 px-1 flex-wrap">
      <span className="relative flex h-2 w-2">
        {isLive && <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />}
        <span
          className={`relative inline-flex rounded-full h-2 w-2 ${
            isLive ? 'bg-emerald-500' : pending ? 'bg-slate-400 animate-pulse' : 'bg-slate-300'
          }`}
        />
      </span>
      <span className={`text-[11px] font-semibold uppercase tracking-wide ${isLive ? 'text-emerald-700' : 'text-slate-500'}`}>{label}</span>
      {caption && <span className="text-[10px] text-slate-400">{caption}</span>}
      {isLive && autoRefresh && (
        <span className="inline-flex items-center gap-1 text-[9px] text-emerald-600/80" title="Refreshes automatically every 60s">
          <span className="w-1 h-1 rounded-full bg-emerald-500 animate-pulse" />
          auto-refreshing
        </span>
      )}
      {right && <span className="ml-auto">{right}</span>}
    </div>
  );
}

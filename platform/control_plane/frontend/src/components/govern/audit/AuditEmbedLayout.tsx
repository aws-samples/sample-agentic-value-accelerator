/**
 * AuditEmbedLayout — the drop-in replacement for `GovernPageLayout` used when one of the
 * three AGENTSEC05 pages is mounted as a TAB of an Audit & Incidents workspace rather than
 * as its own route.
 *
 * WHY THIS EXISTS AT ALL
 * ----------------------
 * `NonRepudiationPosture`, `AgentSec05Conformance` and `AgentTraceExplorer` each wrap their
 * body in `GovernPageLayout`, which renders a back-link, an `<h1>`, a description and a
 * `DataSourceStatus`. Mounting any of them inside a workspace would therefore paint a SECOND
 * page header inside a tab panel — an `<h1>` under an `<h1>`, and a second "← Audit &
 * Incidents" back-link below the one in the workspace header. `OperationsLanding` hit exactly
 * this and solved it with an embeddable named export (`AgentCoreObservabilityContent`); this
 * is the same move, factored so three files share one wrapper instead of three.
 *
 * WHAT IT DELIBERATELY KEEPS, AND WHY EACH ONE IS LOAD-BEARING
 * -----------------------------------------------------------
 *   - `badge`. Every one of the three computes its OWN liveness badge from its OWN payload.
 *     Dropping it when embedded would strip the only honest provenance statement on the tab
 *     and leave the reader inferring liveness from the workspace header — which deliberately
 *     makes no such claim. The whole module's badge discipline depends on this prop surviving.
 *   - `actions`. These are not decoration: `NonRepudiationPosture` and `AgentSec05Conformance`
 *     put their "Re-read" control here, and `AgentTraceExplorer` puts its lookback-window
 *     selector here. Dropping `actions` when embedded would silently remove the only way to
 *     change the trace window.
 *   - `description`. It is where each page states what its numbers are and are not.
 *
 * WHAT IT DROPS: the `<h1>`, the back-link and the full-height page padding — all three are
 * already supplied once by the workspace shell, and that is the entire point.
 *
 * `DataSourceStatus` is NOT rendered here. `GovernPageLayout` renders it unconditionally, but
 * it is a module-wide source widget, not a statement about this tab, and the workspace header
 * is where module-wide chrome belongs. It is still rendered on the standalone routes, which
 * keep using `GovernPageLayout`.
 *
 * The prop list is identical to `GovernPageLayoutProps` ON PURPOSE: the three call sites swap
 * `GovernPageLayout` for this component through one `const Shell = embedded ? … : …`, so any
 * prop that existed before still type-checks. `backPath` / `backLabel` are accepted and
 * ignored rather than omitted, so that swap cannot fail to compile.
 */

import type { ReactNode } from 'react';

interface AuditEmbedLayoutProps {
  title: string;
  description?: string;
  badge?: ReactNode;
  actions?: ReactNode;
  /** Accepted for prop-compatibility with GovernPageLayout; the workspace owns the back-link. */
  backPath?: string;
  /** Accepted for prop-compatibility with GovernPageLayout; the workspace owns the back-link. */
  backLabel?: string;
  children: ReactNode;
  className?: string;
}

export default function AuditEmbedLayout({
  title,
  description,
  badge,
  actions,
  children,
  className,
}: AuditEmbedLayoutProps) {
  return (
    <div className={className}>
      <div className="mb-5">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5 flex-wrap">
              {/* h2, not h1: the workspace header already owns the page's single h1. */}
              <h2 className="text-xl font-semibold text-slate-900 tracking-tight">{title}</h2>
              {badge}
            </div>
            {description !== undefined && (
              <p className="text-xs text-slate-500 mt-1 max-w-3xl leading-relaxed">
                {description}
              </p>
            )}
          </div>
          {actions !== undefined && <div className="shrink-0">{actions}</div>}
        </div>
      </div>
      {children}
    </div>
  );
}

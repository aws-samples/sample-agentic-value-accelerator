/**
 * GuardrailCoverageDashboard — MEASURED guardrail coverage across the governed fleet.
 *
 * Served at `/secure/guardrails/observability` → the "Coverage" sub-tab
 * (`components/Guardrails.tsx`), which is this component's only mount point.
 *
 * ## THE DEFECT THIS REPLACES
 *
 * This file used to be a 690-line fixture. It imported no API client, had no `useEffect`
 * and made no request: `useState<Resource[]>(MOCK_RESOURCES)` seeded 12 invented
 * resources (`Customer Service Bot`, `Loan Advisor`, `Trading Assistant`, …) with 2024-06
 * timestamps and `assignedBy: 'alex.rivera@example.com'`, and the headline
 * `coveragePercent = Math.round((stats.protected / stats.total) * 100)` reduced to a
 * CONSTANT 58% — 7 protected, 1 partial, 4 unprotected. It carried no `MockDataBadge`,
 * unlike every one of its Govern siblings.
 *
 * The measured answer, one route away, is the opposite finding. `GET /govern/fleet/summary`
 * (verified 2026-10-23, `live: true`) reports `total: 38`, `unprotected: 7`,
 * `policy_unmeasured: 31` — so **0 of the 7 readable agents are protected** and 31 are
 * unreadable. `POST /govern/controls/evaluate` publishes the same split as
 * `agents_with_guardrail: 0 / agents_without_guardrail: 7 / agents_policy_unmeasured: 31`.
 *
 * A green 58%-coverage dashboard sitting opposite a measured 0% is not drift, it is an
 * active misstatement, and it is the first thing an auditor finds. So the fixture is
 * DELETED rather than badged: a dashboard whose entire subject is coverage has no reason
 * to exist rendering a coverage number it made up.
 *
 * ## THREE BUCKETS, NEVER TWO
 *
 * Mirrors `backend/src/core/guardrail_coverage.py`, which is the single source of this
 * arithmetic and whose docstring explains why folding the unmeasured into either side is
 * a fabrication:
 *
 *     measured  == protected + unprotected
 *     measured + unmeasured == total
 *
 * AgentCore's control-plane API publishes no guardrail field at all, so a runtime's
 * attachment state is genuinely UNKNOWN. Folding unknown into `unprotected` invents a
 * finding; folding it into `protected` is the defect the backend module exists to
 * prevent. `unprotected === null` means no agent's policy state could be read, which is
 * NOT a measured "everything readable is protected" — it collapses the whole measurement.
 *
 * `coveragePercent` is therefore computed over `measured`, never over `total`, and the
 * denominator is printed next to it. 0 of 7 is a real 0%; 0 of 0 has no percentage.
 *
 * ## WHAT IS DELIBERATELY NOT RENDERED
 *
 * There is no per-resource roster, because there is no live source for one:
 *
 *   - `ListAgents` does not return `guardrailConfiguration` (0 of 7 summaries carried it
 *     when measured — see `api/client.ts`), so a per-agent guardrail BINDING is not
 *     available from the list call, and the registry's mappers all write
 *     `guardrailId: undefined`.
 *   - `GET /govern/fleet/exceptions` does carry per-agent `has_policy`, but it returns
 *     only agents needing attention and is capped by `limit`. Absence from that queue is
 *     therefore UNKNOWN, not protected — building a roster from it would manufacture the
 *     same false green this file is replacing.
 *   - Nothing measures coverage for `application` / `model` / `endpoint` resources, and
 *     nothing stores `assignedAt` / `assignedBy` at all.
 *
 * The old assign-a-guardrail modal is also gone. It called no endpoint: it mutated local
 * `useState` and the "assignment" vanished on unmount, so it was a control that appeared
 * to grant protection and did nothing. Per-agent attachment is managed in Bedrock, not
 * here.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../govern/icons';
import { LiveDataBadge, MockDataBadge, PendingDataBadge } from '../govern/DataSourceIndicator';
import { NOT_MEASURED } from '../govern/KpiProvenance';
import { governFleetApi, type FleetSummaryResponse } from '../../api/client';

/** The three buckets, plus the derived figures that may only be shown together. */
interface Coverage {
  total: number;
  /** Agents whose attachment WAS readable. */
  measured: number;
  /** Readable and protected. */
  protectedCount: number;
  /** Readable and measured-absent. A real finding. */
  unprotected: number;
  /** Attachment not readable at all. Neither protected nor unprotected. */
  unmeasured: number;
  /** Share of the MEASURED agents that are protected. `null` when nothing was readable. */
  pctOfMeasured: number | null;
}

/**
 * Project a fleet summary onto the three buckets, or `null` when coverage is unmeasurable.
 *
 * Returns `null` rather than a zeroed object for the same reason
 * `derive_guardrail_coverage` returns a reason string: "0 agents unprotected" and "nobody
 * asked" are different facts, and only the first may be rendered as a measurement.
 */
function coverageFrom(res: FleetSummaryResponse | null): Coverage | null {
  if (!res || !res.live) return null;
  const s = res.summary;
  if (typeof s.total !== 'number' || s.total <= 0) return null;
  // `unprotected: null` means no agent's policy state was readable. Mirrors the backend's
  // forced no-measurement shape rather than treating null as 0.
  if (s.unprotected === null || s.unprotected === undefined) return null;

  const unmeasured = s.policy_unmeasured ?? 0;
  const measured = s.total - unmeasured;
  // Defensive: both counters come from one loop over one list, so this cannot happen
  // today. Declining to answer beats publishing a negative protected count.
  if (measured < 0 || s.unprotected > measured) return null;
  if (measured === 0) {
    return {
      total: s.total,
      measured: 0,
      protectedCount: 0,
      unprotected: 0,
      unmeasured: s.total,
      pctOfMeasured: null,
    };
  }

  const protectedCount = measured - s.unprotected;
  return {
    total: s.total,
    measured,
    protectedCount,
    unprotected: s.unprotected,
    unmeasured,
    pctOfMeasured: Math.round((protectedCount / measured) * 100),
  };
}

/**
 * One bucket tile.
 *
 * `tone` is chosen by the CALLER from what the number means, not from the number itself.
 * Nothing here may render emerald for a zero or for an unmeasured value: a green 0 reads
 * as reassurance, which is precisely the misstatement this file replaces.
 */
function BucketTile({
  label, value, tone, help,
}: {
  label: string;
  value: number | null;
  tone: 'good' | 'gap' | 'unmeasured' | 'neutral';
  help: string;
}) {
  const toneClass =
    tone === 'good' ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
      : tone === 'gap' ? 'bg-amber-50 border-amber-300 text-amber-800'
        : tone === 'unmeasured' ? 'bg-slate-50 border-dashed border-slate-300 text-slate-500'
          : 'bg-white border-slate-200 text-slate-800';
  return (
    <div className={`rounded-xl border p-4 ${toneClass}`} title={help}>
      <div className="text-2xl font-semibold tabular-nums">
        {value === null ? NOT_MEASURED : value}
      </div>
      <div className="text-[11px] font-medium mt-0.5">{label}</div>
    </div>
  );
}

export default function GuardrailCoverageDashboard() {
  const [data, setData] = useState<FleetSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await governFleetApi.summary();
      if (!alive.current) return;
      setData(res);
      setError(null);
    } catch (e) {
      if (!alive.current) return;
      // Keep the real message: a dead port, a bad path and a slow read are different
      // problems and the text is the only thing that tells them apart. Crucially, do NOT
      // fall back to a zeroed coverage — a failed read must never look like a measured 0.
      setError(e instanceof Error ? e.message : String(e));
      setData(null);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, [load]);

  const coverage = coverageFrom(data);
  const live = !!data?.live && coverage !== null;

  // The loading gate is `loading && !data`, never bare `loading` — a refresh over
  // already-measured data must not blank the numbers back to a skeleton.
  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-900">Guardrail Coverage</h3>
          <PendingDataBadge api="GET /govern/fleet/summary" />
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[0, 1, 2, 3].map(i => (
            <div key={i} className="rounded-xl border border-slate-200 bg-slate-50 p-4 animate-pulse">
              <div className="h-7 w-12 bg-slate-200 rounded" />
              <div className="h-3 w-24 bg-slate-200 rounded mt-2" />
            </div>
          ))}
        </div>
        <div className="h-3 w-full bg-slate-100 rounded-full animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-slate-900">Guardrail Coverage</h3>
            {live
              ? <LiveDataBadge
                  source="Fleet summary"
                  detail={`Per-agent guardrail attachment measured from GET /govern/fleet/summary. ${data?.source ?? ''}`}
                />
              : <MockDataBadge
                  integration={
                    error
                      ? `GET /govern/fleet/summary did not answer (${error}) — coverage is unmeasured, not zero`
                      : 'GET /govern/fleet/summary answered without a measurable attachment split — coverage is unmeasured, not zero'
                  }
                />}
          </div>
          <p className="text-[11px] text-slate-500 mt-1">
            Per-agent guardrail attachment across the governed fleet. Three buckets:
            protected, unprotected, and attachment-unreadable.
          </p>
        </div>
        <button
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50"
        >
          <Icon name="arrow-path" className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* ── Unmeasured: say so explicitly, render no numbers at all ───────────────── */}
      {!coverage && (
        <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-5">
          <div className="flex items-start gap-2.5">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
            <div className="text-xs text-slate-600 space-y-1.5">
              <p className="font-semibold text-slate-700">Coverage is not measured.</p>
              <p>
                {error
                  ? <>The fleet summary could not be read: <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">{error}</code></>
                  : <>The fleet summary answered but carried no readable attachment split
                      {data?.note ? <> — <span className="italic">{data.note}</span></> : null}.</>}
              </p>
              <p>
                This is <strong className="font-semibold">not</strong> a coverage of zero.
                No protected, unprotected or unreadable count is shown, because showing one
                would be indistinguishable from a measurement.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── Measured: the three buckets, plus the total they must sum to ──────────── */}
      {coverage && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <BucketTile
              label="Protected"
              value={coverage.protectedCount}
              // Emerald ONLY when something is actually protected. A green 0 is the exact
              // reassurance this dashboard used to fabricate.
              tone={coverage.protectedCount > 0 ? 'good' : 'gap'}
              help="Agents whose guardrail attachment was readable AND present (Bedrock GetAgent guardrailConfiguration)."
            />
            <BucketTile
              label="Unprotected"
              value={coverage.unprotected}
              tone={coverage.unprotected > 0 ? 'gap' : 'neutral'}
              help="Agents whose guardrail attachment was readable and ABSENT. A measured finding, not an assumption."
            />
            <BucketTile
              label="Attachment unreadable"
              value={coverage.unmeasured}
              tone="unmeasured"
              help="AgentCore's control-plane API publishes no guardrail field, so these agents' attachment state is UNKNOWN — neither protected nor unprotected."
            />
            <BucketTile
              label="Agents in fleet"
              value={coverage.total}
              tone="neutral"
              help="measured + unreadable = total. The denominator every count above is against."
            />
          </div>

          {/* Proportion meter over the three buckets, in the same order as the tiles. */}
          <div>
            <div className="flex items-baseline justify-between mb-1.5">
              <span className="text-[11px] font-medium text-slate-600">
                {coverage.pctOfMeasured === null
                  ? <>Coverage {NOT_MEASURED} — no agent&apos;s attachment was readable</>
                  : <>
                      <span className={`text-base font-semibold tabular-nums ${coverage.pctOfMeasured > 0 ? 'text-slate-900' : 'text-amber-700'}`}>
                        {coverage.pctOfMeasured}%
                      </span>{' '}
                      of the <strong className="font-semibold">{coverage.measured}</strong> agents
                      whose attachment could be read are protected
                    </>}
              </span>
              <span className="text-[11px] text-slate-500 tabular-nums">
                {coverage.unmeasured} of {coverage.total} unreadable
              </span>
            </div>
            <div className="flex h-3 w-full rounded-full overflow-hidden bg-slate-100">
              {coverage.protectedCount > 0 && (
                <div className="bg-emerald-500" style={{ width: `${(coverage.protectedCount / coverage.total) * 100}%` }} />
              )}
              {coverage.unprotected > 0 && (
                <div className="bg-amber-400" style={{ width: `${(coverage.unprotected / coverage.total) * 100}%` }} />
              )}
              {coverage.unmeasured > 0 && (
                <div
                  className="bg-slate-300"
                  style={{
                    width: `${(coverage.unmeasured / coverage.total) * 100}%`,
                    backgroundImage:
                      'repeating-linear-gradient(45deg, transparent, transparent 3px, rgba(255,255,255,.6) 3px, rgba(255,255,255,.6) 6px)',
                  }}
                />
              )}
            </div>
            <div className="flex items-center gap-4 mt-2 text-[10px] text-slate-500">
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-sm bg-emerald-500" /> Protected
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-sm bg-amber-400" /> Unprotected
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-sm bg-slate-300" /> Unreadable
              </span>
            </div>
          </div>

          {/* The caveat the measurement itself cannot remove. Stated wherever a
            * non-passing coverage verdict is published, so it is never read as "no
            * guardrail is enforced anywhere" — the same sentence the backend's evaluate
            * path attaches to this verdict. */}
          <div className="flex items-start gap-2 text-[11px] text-slate-500 border-t border-slate-200/70 pt-3">
            <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
            <span>
              Attachment is read off the agent RESOURCE. A guardrail applied per request at
              invocation time leaves no trace on the resource and is invisible to this
              check, so &ldquo;unprotected&rdquo; means &ldquo;no guardrail is bound to the
              agent&rdquo;, not &ldquo;no guardrail ever runs&rdquo;.
              {data?.source ? <> Source: {data.source}</> : null}
            </span>
          </div>
        </>
      )}

      {/* ── Per-resource roster: explicitly absent, with the reason ───────────────── */}
      <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-4">
        <div className="flex items-start gap-2.5">
          <Icon name="globe-alt" className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
          <div className="text-[11px] text-slate-600 space-y-1.5">
            <p className="font-semibold text-slate-700">
              No per-resource coverage list, because none is measurable.
            </p>
            <p>
              This panel used to render 12 named agents, applications, models and endpoints
              with per-row guardrail assignments and assignees. All of it was fixture data.
              It is removed rather than badged.
            </p>
            <ul className="list-disc pl-4 space-y-1">
              <li>
                <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">ListAgents</code>{' '}
                does not return <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">guardrailConfiguration</code>,
                so a per-agent guardrail binding cannot be enumerated from the list call.
              </li>
              <li>
                <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">GET /govern/fleet/exceptions</code>{' '}
                carries per-agent <code className="text-[10px] bg-slate-100 px-1 py-0.5 rounded">has_policy</code>,
                but returns only agents needing attention and is capped by a limit — so
                absence from it is unknown, not protected.
              </li>
              <li>
                Nothing measures guardrail coverage for applications, models or endpoints,
                and no store holds assignment author or date.
              </li>
            </ul>
            <p>
              Manage per-agent attachment in Bedrock. The fleet-wide split above is the
              coverage this platform can actually measure.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

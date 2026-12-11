/**
 * AgentCorePostureCard — live AWS Bedrock AgentCore control-plane posture.
 *
 * Shows what the account actually has provisioned in AgentCore: gateways (+ their
 * targets), memories, workload identities, policy engines, and Bedrock knowledge
 * bases — each from its own list API. Complements the agent inventory (the runtimes
 * themselves appear in the registry).
 *
 * Three things this card gets wrong easily, all fixed here:
 *
 *  1. The envelope `live` is a FLOOR — the backend sets it when ANY ONE of the six
 *     categories answered. Badging the whole panel off it meant five denials out of
 *     six rendered as "Live · AWS AgentCore Posture" with nothing in the copy to say
 *     so. The header now carries `categories_measured / categories_total` and drops
 *     the word "Live" the moment coverage is partial.
 *
 *  2. `live === false` means NOBODY COULD LOOK, and the empty state used to headline
 *     it "No AgentCore resources found" — a measured zero asserted about an account
 *     whose inventory we were denied. It also named "runtimes", which this card never
 *     queries (they are in the registry). Both gone.
 *
 *  3. A full read where every category is genuinely empty is a DIFFERENT state from
 *     a failed read, and worth saying out loud, so it gets its own arm.
 *
 * The per-category treatment was already honest and is unchanged: a denied category
 * renders its own note instead of a count.
 */
import { useEffect, useState } from 'react';
import { governAgentCoreApi, type AwsAgentCorePostureResponse } from '../../api/client';
import LiveHeader from './LiveHeader';
import { useDataSources } from './DataSourceContext';

export default function AgentCorePostureCard() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AwsAgentCorePostureResponse | null>(null);
  // fetchError = the request itself failed (transient/network) — distinct from a
  // valid live:false response, so we don't falsely imply AgentCore isn't permitted.
  const [fetchError, setFetchError] = useState(false);
  const { updateSource } = useDataSources();

  useEffect(() => {
    let cancelled = false;
    const load = (attempt: number) =>
      governAgentCoreApi.posture()
        .then(d => {
          if (!cancelled) {
            setData(d);
            setFetchError(false);
            setLoading(false);
            // Reports `aws-agentcore`, not `aws-bedrock`. Fourteen other call sites
            // already report Bedrock; `aws-agentcore` ("Agent runtimes and posture")
            // was declared in the source registry and updated by nothing, so the
            // status bar showed the one surface that reads the AgentCore control
            // plane as permanently `unknown`.
            //
            // And it reports 'live' only on FULL coverage. Under the old `if (d.live)`
            // a one-of-six read set the global indicator green.
            if (d?.live && postureCoverage(d).partial === false) {
              updateSource('aws-agentcore', { status: 'live', lastFetch: Date.now() });
            } else if (d?.live) {
              const { measured, total } = postureCoverage(d);
              updateSource('aws-agentcore', {
                status: 'error',
                error: `Partial: ${measured} of ${total} categories readable`,
                lastFetch: Date.now(),
              });
            } else {
              updateSource('aws-agentcore', {
                status: 'error',
                error: d?.note ?? 'AgentCore control plane unreadable',
              });
            }
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (attempt < 1) { setTimeout(() => load(attempt + 1), 1500); return; } // one retry
          setFetchError(true);
          setLoading(false);
          updateSource('aws-agentcore', { status: 'error', error: 'AgentCore API unavailable' });
        });
    load(0);
    return () => { cancelled = true; };
  }, [updateSource]);

  const live = !!data?.live;
  const cats = data?.categories ?? [];
  const { measured, total, partial } = postureCoverage(data);
  // `loading && !data`, never bare `loading`: StrictMode double-invokes the effect and a
  // `.finally`-shaped reset can leave the flag set, which would pin this card on its
  // pending arm forever even though the payload arrived.
  const pending = loading && !data;
  // Every category answered and every one of them is empty. That is a measurement, and
  // it reads very differently from the denied case below.
  const measuredEmpty = live && !partial && cats.length > 0 && cats.every(c => c.total === 0);

  return (
    <div className="mb-6 rounded-2xl border border-emerald-200/70 bg-gradient-to-br from-emerald-50/50 via-white to-white p-4 shadow-sm">
      <LiveHeader
        live={live && !partial}
        pending={pending}
        label={
          pending ? 'Reading · AWS AgentCore Posture'
            : live && partial ? 'Partial · AWS AgentCore Posture'
            : live ? 'Live · AWS AgentCore Posture'
            : 'AWS AgentCore Posture · not readable'
        }
        caption="gateways · memories · identities · policy engines · knowledge bases — from the connected account"
        right={
          !pending && total > 0 ? (
            <span
              className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
                partial
                  ? 'bg-amber-50 text-amber-700 border-amber-200'
                  : 'bg-emerald-50 text-emerald-700 border-emerald-200'
              }`}
              title={
                partial
                  ? 'Some category list calls did not answer. Their cards show the reason instead of a count, and they are not included in any total here.'
                  : 'All six category list calls answered.'
              }
            >
              {measured} of {total} categories readable
            </span>
          ) : undefined
        }
      />

      {pending ? (
        <div className="h-20 flex items-center justify-center text-xs text-slate-400">Reading AgentCore control plane…</div>
      ) : live ? (
        <>
          {partial && data?.note && (
            <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-800">
              <span className="mt-0.5 text-amber-500">●</span>
              <span>{data.note}</span>
            </div>
          )}
          {measuredEmpty && (
            <div className="mb-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
              All {total} categories were read successfully and every one is empty — this account has
              no AgentCore gateways, memories, workload identities or policy engines, and no Bedrock
              knowledge bases. A measured zero, not a failed read.
            </div>
          )}
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
            {cats.map(c => (
              <div key={c.key} className={`bg-white/80 backdrop-blur-sm rounded-xl border p-3 ${c.live ? 'border-slate-200/60' : 'border-amber-200/70 bg-amber-50/30'}`}>
                <div className="flex items-center gap-1.5 mb-1">
                  <span className="text-[10px] font-medium text-slate-500 uppercase tracking-wide truncate">{c.label}</span>
                  {c.live && c.total > 0 && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 flex-shrink-0" title="Live" />}
                </div>
                {c.live ? (
                  <>
                    <div className="text-2xl font-bold text-slate-900 tabular-nums">{c.total}</div>
                    <div className="text-[10px] text-slate-400" title={c.total === 0 ? 'The list call answered and returned nothing. A measured zero.' : undefined}>
                      {c.total > 0 ? `${c.ready}/${c.total} ready` : 'none provisioned (measured)'}
                    </div>
                    {c.items.length > 0 && (
                      <div className="mt-1.5 text-[10px] text-slate-500 truncate" title={c.items.map(i => i.name).join(', ')}>
                        {c.items.slice(0, 2).map(i => i.name).join(', ')}{c.total > 2 ? '…' : ''}
                      </div>
                    )}
                    {c.note && (
                      <div className="mt-1.5 text-[10px] text-amber-700 truncate" title={c.note}>{c.note}</div>
                    )}
                  </>
                ) : (
                  // No number at all on this arm. `c.total` is 0 here only because the read
                  // failed, and printing a 0 would be the whole defect in miniature.
                  <>
                    <div className="text-2xl font-bold text-slate-300 tabular-nums" title="Not measured">—</div>
                    <div className="text-[10px] text-amber-700 mt-0.5">{c.note ?? 'Not readable — excluded'}</div>
                  </>
                )}
              </div>
            ))}
          </div>
        </>
      ) : fetchError ? (
        <div className="flex items-start gap-2 text-[12px] text-slate-500 bg-slate-50 rounded-lg px-4 py-3">
          <span className="text-amber-500 mt-0.5">●</span>
          <div>
            <div className="font-medium text-slate-600">Couldn’t reach the AgentCore service</div>
            <div className="text-[11px] mt-0.5">The request to the govern backend failed — if it was just restarted, refresh in a moment. This is a connectivity hiccup, not an AWS permissions problem.</div>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2 text-[12px] text-slate-500 bg-amber-50/60 border border-amber-200 rounded-lg px-4 py-3">
          <span className="text-amber-500 mt-0.5">●</span>
          <div>
            {/* NOT "no resources found". `live: false` means every one of the six list
                calls failed, so this card knows nothing about the inventory. */}
            <div className="font-medium text-slate-700">AgentCore posture could not be read</div>
            <div className="text-[11px] mt-0.5">
              {data?.note ?? 'None of the AgentCore control-plane list calls answered.'} This says nothing
              about what is provisioned in the account — it means AVA was unable to look.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * How much of the posture was actually measured.
 *
 * `categories_measured` / `categories_total` are optional on the wire because the
 * frontend can be newer than the backend container it talks to (the backend has no
 * source volume mount in this repo, so a stale image is the normal mid-iteration
 * state). When they are absent we count the categories ourselves from their own
 * per-category `live` — which has always been correct — rather than assuming full
 * coverage.
 */
function postureCoverage(d: AwsAgentCorePostureResponse | null | undefined): {
  measured: number; total: number; partial: boolean;
} {
  const cats = d?.categories ?? [];
  const total = d?.categories_total ?? cats.length;
  const measured = d?.categories_measured ?? cats.filter(c => c.live).length;
  return { measured, total, partial: total > 0 && measured < total };
}

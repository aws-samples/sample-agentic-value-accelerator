/**
 * AgentLineagePanel — an agent's measured component lineage (HKMA Annex C(b)).
 *
 * Annex C(b), "Visibility over material A.I. agents", wants lineage because
 * "Agentic AI applications may rely on interconnected models, data, tools,
 * infrastructure and third-party services. These interdependencies can make it
 * more difficult to identify the root cause and potential impact of an incident.
 * Building resilience therefore requires clear component lineage."
 *
 * WHY THE GAPS ARE RENDERED AS PROMINENTLY AS THE COMPONENTS
 * ----------------------------------------------------------
 * Three component classes are never readable: the model (it lives in the
 * container image and no control-plane API returns it), which gateways THIS
 * agent calls (no AWS API maps a runtime to its gateways, so the gateways listed
 * are account-level), and outbound third-party services (nothing enumerates
 * them). This panel is read during an incident, and a dependency graph presented
 * as complete when it is not is worse for that reader than one that states its
 * own edges. So `unmeasured` gets its own block, not a footnote.
 *
 * Annex C is a concept note that "does not constitute specific supervisory
 * requirements at this stage", so nothing here is framed as a conformance claim.
 *
 * Classic Bedrock agents have no lineage: the data comes from GetAgentRuntime.
 * That is rendered as an explicit unavailability rather than a failed fetch.
 */
import { useEffect, useState } from 'react';
import { Icon, type IconName } from './icons';
import { LiveDataBadge } from './DataSourceIndicator';
import { governFleetApi, type AgentLineageResponse } from '../../api/client';

/** Registry ids are `live-<platform>-<id>`; the lineage endpoint wants `agentcore-<id>`. */
const LIVE_ID = /^live-(bedrock-agent|agentcore-runtime)-(.+)$/;

/** Icon and label per component kind. Unknown kinds fall back rather than vanish. */
const KIND_META: Record<string, { icon: IconName; label: string }> = {
  'execution-role': { icon: 'key', label: 'Execution role' },
  memory: { icon: 'circle-stack', label: 'Memory store' },
  'code-artifact': { icon: 'code-bracket', label: 'Code artifact' },
  'workload-identity': { icon: 'finger-print', label: 'Workload identity' },
  network: { icon: 'globe-alt', label: 'Network mode' },
  platform: { icon: 'cpu-chip', label: 'Platform version' },
  gateway: { icon: 'arrow-right-on-rectangle', label: 'Gateway' },
  'tool-target': { icon: 'wrench', label: 'Tool group' },
};

interface Props {
  /** The registry id as it appears in the URL, e.g. `live-agentcore-runtime-foo-abc123`. */
  agentId: string | null;
}

export default function AgentLineagePanel({ agentId }: Props) {
  const [data, setData] = useState<AgentLineageResponse | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error' | 'unsupported'>('idle');

  useEffect(() => {
    let cancelled = false;
    setData(null);
    if (!agentId) {
      setState('idle');
      return;
    }
    const m = LIVE_ID.exec(agentId);
    // A classic Bedrock agent, or an id this panel cannot parse (a seeded `agt-00001`
    // mock row, or a Build-registry `build-agent-*` entry). Neither has lineage, and
    // neither is an error - say so rather than firing a request that will fail.
    if (!m || m[1] !== 'agentcore-runtime') {
      setState('unsupported');
      return;
    }
    setState('loading');
    governFleetApi
      .lineage(`agentcore-${m[2]}`)
      .then(d => {
        if (!cancelled) {
          setData(d);
          setState('idle');
        }
      })
      .catch(() => {
        if (!cancelled) setState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [agentId]);

  if (!agentId || (state === 'idle' && !data)) return null;

  const header = (
    <div className="flex items-center justify-between mb-2">
      <div className="flex items-center gap-1.5">
        <Icon name="share" className="w-3.5 h-3.5 text-slate-500" />
        <span className="text-[11px] font-semibold text-slate-700 uppercase tracking-wide">
          Component lineage
        </span>
      </div>
      {/* Badge only on a real read. A `live={false}` badge degrades to a Demo pill, and
          an absent reading is not demo data. */}
      {data?.live && (
        <LiveDataBadge source="AgentCore control plane" detail={data.source} />
      )}
    </div>
  );

  if (state === 'unsupported') {
    return (
      <div className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-3">
        {header}
        <p className="text-[11px] text-slate-500 leading-relaxed">
          Component lineage is read from <code className="text-[10px]">GetAgentRuntime</code>,
          so it is available for AgentCore runtimes only. Classic Bedrock agents and
          seeded registry rows expose no equivalent dependency data.
        </p>
      </div>
    );
  }

  if (state === 'loading') {
    return (
      <div className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-3">
        {header}
        <p className="text-[11px] text-slate-400">Reading dependencies…</p>
      </div>
    );
  }

  if (state === 'error' || (data && !data.live)) {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
        {header}
        <p className="text-[11px] text-amber-800 leading-relaxed">
          {data?.note
            ?? 'The dependency read did not complete, so this agent’s components are unknown.'}
          {' '}
          <span className="font-medium">
            An empty list here means unknown, not that the agent has no dependencies.
          </span>
        </p>
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="rounded-lg border border-slate-200/60 bg-white/60 p-3">
      {header}

      <div className="space-y-1.5">
        {data.components.map((c, i) => {
          const meta = KIND_META[c.kind] ?? { icon: 'cube' as IconName, label: c.kind };
          // The two components that carry a governance signal rather than just an
          // identity get a colour, so an incident reader sees them first.
          const isPublic = c.kind === 'network' && c.identifier.toUpperCase() === 'PUBLIC';
          const unenforced = c.kind === 'gateway' && /No policy engine attached/i.test(c.detail ?? '');
          const tone = isPublic || unenforced
            ? 'border-amber-200 bg-amber-50/50'
            : 'border-slate-200/60 bg-slate-50/50';
          return (
            // No `title` on the card: `detail` is rendered as visible text below, and
            // duplicating it into a tooltip makes a screen reader read it twice.
            <div key={`${c.kind}-${i}`} className={`rounded-md border p-2 ${tone}`}>
              <div className="flex items-start gap-2">
                <Icon name={meta.icon} className="w-3.5 h-3.5 text-slate-500 mt-0.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="text-[10px] font-medium text-slate-500 uppercase tracking-wide">
                      {meta.label}
                    </span>
                    {(isPublic || unenforced) && (
                      <span className="text-[9px] px-1 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                        {isPublic ? 'not VPC confined' : 'no policy evaluated'}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-slate-700 break-all">{c.identifier}</div>
                  {c.detail && (
                    <div className="text-[10px] text-slate-500 mt-0.5 leading-relaxed">{c.detail}</div>
                  )}
                  <div className="text-[9px] text-slate-400 mt-0.5">read from {c.source}</div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* The gaps. Deliberately not collapsed behind a disclosure: see the file header. */}
      {data.unmeasured.length > 0 && (
        <div className="mt-2.5 rounded-md border border-slate-300 border-dashed bg-slate-50/80 p-2">
          <div className="flex items-center gap-1.5 mb-1">
            <Icon name="exclamation-triangle" className="w-3 h-3 text-slate-500" />
            <span className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide">
              Not measured — {data.unmeasured.length} component class
              {data.unmeasured.length === 1 ? '' : 'es'}
            </span>
          </div>
          <ul className="space-y-1">
            {data.unmeasured.map((u, i) => (
              <li key={i} className="text-[10px] text-slate-600 leading-relaxed flex gap-1.5">
                <span className="text-slate-400 shrink-0">&bull;</span>
                <span>{u}</span>
              </li>
            ))}
          </ul>
          <p className="text-[10px] text-slate-500 mt-1.5 italic">
            This is not a complete dependency graph. Read the gaps above before using it
            for incident impact analysis.
          </p>
        </div>
      )}
    </div>
  );
}

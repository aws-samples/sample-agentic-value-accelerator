/**
 * HarnessAuditViewer - Timeline view of harness audit runs and artifacts
 *
 * Implements the Visa VVAH (Verified Verifiable Audit History) pattern for
 * viewing harness governance audit data. Shows a timeline of harness runs,
 * expandable artifacts per run, gates passed/failed visualization, and
 * JSON export capability.
 *
 * ALL REQUESTS GO THROUGH `governHarnessAuditApi`
 * -----------------------------------------------
 * This file used to carry two hand-rolled `fetch` wrappers duplicating `listRuns` and
 * `getRun` on `governHarnessAuditApi`. They shared the same base-URL resolution, so they did
 * not carry the hardcoded-localhost bug, but they bypassed the shared axios client's
 * `Authorization` and `x-user-email` headers, its 401 handling (clear the token and
 * re-authenticate), and its error shape - a rejected read surfaced as the literal string
 * "Failed to fetch runs" instead of the backend's own `detail`. On a surface whose whole
 * purpose is audit evidence, "why could I not read this" is the answer that matters.
 *
 * A FAILED READ IS NOT A MEASURED ZERO
 * ------------------------------------
 * The summary tiles are gated on the run-list read, not derived unconditionally from
 * `runs` - which is `[]` both when the store is empty and when it could not be reached.
 * Before that gate, an unreachable audit store rendered "0 runs, 0 artifacts, 0 gates
 * failed" and a Gate Pass Rate of 100% in success green, because `passRate` fell back to
 * `100` with an empty denominator. That is a clean audit bill of health for a store nobody
 * read, on the page an auditor is pointed at.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import GovernPageLayout from './GovernPageLayout';
import { MockDataBadge, LiveDataBadge, PendingDataBadge } from './DataSourceIndicator';
import StatCard from './StatCard';
import { Icon } from './icons';
import Drawer from './Drawer';
import {
  governHarnessAuditApi,
  type HarnessAuditArtifact,
  type HarnessRunManifest,
} from '../../api/client';

// MOCK_RUNS was removed here. Its last consumer was the artifact-fetch catch below, which
// substituted fabricated records when the store was unreachable. The run-list fetch already
// renders an honest `offline` state instead, so no fixture remains for this view.

// MOCK_ARTIFACTS was removed here. It was substituted into runArtifacts on any artifact
// fetch error, and handleExport bundles that array into a downloadable "AVA Harness Audit
// Bundle" - so a fetch failure produced fabricated evidence that could leave the browser as
// audit material. The failure is now surfaced and export is disabled for that run.

/** The one glyph this page uses for "not measured". Muted - never success, never alarm. */
function Unmeasured({ why }: { why: string }) {
  return (
    <span className="text-slate-400 cursor-help" title={why}>
      &mdash;
    </span>
  );
}

// Styling maps
const verdictStyles: Record<string, { bg: string; text: string }> = {
  allowed: { bg: 'bg-emerald-100', text: 'text-emerald-700' },
  blocked: { bg: 'bg-rose-100', text: 'text-rose-700' },
  needs_review: { bg: 'bg-amber-100', text: 'text-amber-700' },
};

const actionStyles: Record<string, { bg: string; text: string; border: string }> = {
  discovery: { bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200' },
  invocation: { bg: 'bg-violet-50', text: 'text-violet-700', border: 'border-violet-200' },
  tool_use: { bg: 'bg-indigo-50', text: 'text-indigo-700', border: 'border-indigo-200' },
  validation: { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200' },
};

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

function formatTimestamp(ts: string): string {
  return new Date(ts).toLocaleString();
}

function GatesVisualization({ passed, failed }: { passed: string[]; failed: string[] }) {
  const total = passed.length + failed.length;
  if (total === 0) return null;
  const passRate = total > 0 ? (passed.length / total) * 100 : 0;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-[11px]">
        <span className="text-slate-500">Gates:</span>
        <span className="text-emerald-600 font-medium">{passed.length} passed</span>
        {failed.length > 0 && (
          <span className="text-rose-600 font-medium">{failed.length} failed</span>
        )}
      </div>
      <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden flex">
        <div
          className="h-full bg-emerald-500 transition-all"
          style={{ width: `${passRate}%` }}
        />
        {failed.length > 0 && (
          <div
            className="h-full bg-rose-500 transition-all"
            style={{ width: `${100 - passRate}%` }}
          />
        )}
      </div>
      <div className="flex flex-wrap gap-1">
        {passed.map((g) => (
          <span
            key={g}
            className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200"
          >
            {g}
          </span>
        ))}
        {failed.map((g) => (
          <span
            key={g}
            className="text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200"
          >
            {g}
          </span>
        ))}
      </div>
    </div>
  );
}

function ArtifactCard({ artifact, onClick }: { artifact: HarnessAuditArtifact; onClick: () => void }) {
  const style = actionStyles[artifact.action_type] || actionStyles.discovery;
  const verdictStyle = verdictStyles[artifact.verdict] || verdictStyles.allowed;

  return (
    <button
      onClick={onClick}
      className={`w-full text-left p-4 rounded-lg border ${style.border} ${style.bg} hover:shadow-md transition-shadow`}
    >
      <div className="flex items-start justify-between mb-2">
        <div className="flex items-center gap-2">
          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded uppercase ${style.text} ${style.bg}`}>
            {artifact.action_type.replace('_', ' ')}
          </span>
          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded uppercase ${verdictStyle.bg} ${verdictStyle.text}`}>
            {artifact.verdict.replace('_', ' ')}
          </span>
        </div>
        <span className="text-[10px] text-slate-400 font-mono">{artifact.artifact_id}</span>
      </div>

      <div className="space-y-1 text-[11px] text-slate-600 mb-3">
        {artifact.model_id && (
          <div className="flex items-center gap-2">
            <Icon name="cpu-chip" className="w-3.5 h-3.5 text-slate-400" />
            <span className="truncate">{artifact.model_id}</span>
          </div>
        )}
        {artifact.tool_name && (
          <div className="flex items-center gap-2">
            <Icon name="wrench" className="w-3.5 h-3.5 text-slate-400" />
            <span>{artifact.tool_name}</span>
            {artifact.target_path && (
              <span className="text-slate-400 truncate">{artifact.target_path}</span>
            )}
          </div>
        )}
        <div className="flex items-center gap-4">
          <span className="text-slate-400">{formatDuration(artifact.duration_ms)}</span>
          {artifact.token_count && (
            <span className="text-slate-400">{artifact.token_count.toLocaleString()} tokens</span>
          )}
        </div>
      </div>

      <GatesVisualization passed={artifact.gates_passed} failed={artifact.gates_failed} />
    </button>
  );
}

function RunCard({
  run,
  expanded,
  onToggle,
  onExport,
  artifacts,
  artifactsUnavailable,
  onSelectArtifact,
}: {
  run: HarnessRunManifest;
  expanded: boolean;
  onToggle: () => void;
  onExport: () => void;
  artifacts: HarnessAuditArtifact[];
  /** The backend's own reason this run's artifact read failed, or null if it did not.
   *  Truthy blocks export: an audit bundle must not be emitted with a silently empty
   *  artifact list. The reason is rendered because on an audit surface a 403 and an expired
   *  evidence store are different findings. */
  artifactsUnavailable?: string | null;
  onSelectArtifact: (a: HarnessAuditArtifact) => void;
}) {
  const hasFailures = run.summary.gates_failed > 0 || (run.summary.by_verdict.blocked ?? 0) > 0;
  const hasReviews = (run.summary.by_verdict.needs_review ?? 0) > 0;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      {/* Header */}
      <button
        onClick={onToggle}
        className="w-full text-left px-5 py-4 hover:bg-slate-50/60 transition flex items-center gap-4"
      >
        <div className={`w-3 h-3 rounded-full ${
          hasFailures ? 'bg-rose-500' : hasReviews ? 'bg-amber-500' : 'bg-emerald-500'
        }`} />

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-slate-900">{run.harness_type}</span>
            <span className="text-[10px] text-slate-400">v{run.harness_version}</span>
            {run.git_sha && (
              <span className="text-[10px] font-mono text-slate-400">@{run.git_sha.slice(0, 7)}</span>
            )}
          </div>
          <div className="text-[11px] text-slate-500 flex items-center gap-3 mt-0.5">
            <span>{formatTimestamp(run.started_at)}</span>
            <span>{run.user_identity}</span>
          </div>
        </div>

        <div className="flex items-center gap-4 text-[11px]">
          <div className="text-center">
            <div className="font-semibold text-slate-900">{run.summary.total_artifacts}</div>
            <div className="text-slate-400">artifacts</div>
          </div>
          <div className="text-center">
            <div className="font-semibold text-emerald-600">{run.summary.gates_passed}</div>
            <div className="text-slate-400">passed</div>
          </div>
          {run.summary.gates_failed > 0 && (
            <div className="text-center">
              <div className="font-semibold text-rose-600">{run.summary.gates_failed}</div>
              <div className="text-slate-400">failed</div>
            </div>
          )}
          <div className="text-center">
            <div className="font-semibold text-slate-900">{formatDuration(run.summary.total_duration_ms)}</div>
            <div className="text-slate-400">duration</div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Disabled when the artifact fetch failed. handleExport bundles the artifacts
              array into a downloadable "AVA Harness Audit Bundle"; with an unreadable store
              that array is empty, and a bundle whose evidence section is silently empty is
              worse than no bundle. */}
          <button
            onClick={(e) => { e.stopPropagation(); if (!artifactsUnavailable) onExport(); }}
            disabled={!!artifactsUnavailable}
            className={`p-2 rounded-lg transition ${
              artifactsUnavailable
                ? 'text-slate-300 cursor-not-allowed'
                : 'text-slate-400 hover:bg-slate-100 hover:text-slate-600'
            }`}
            title={artifactsUnavailable
              ? `Export unavailable — the artifacts for this run could not be read, so the bundle would contain no evidence. ${artifactsUnavailable}`
              : 'Export as JSON'}
          >
            <Icon name="arrow-down-tray" className="w-4 h-4" />
          </button>
          <Icon
            name={expanded ? 'chevron-up' : 'chevron-down'}
            className="w-5 h-5 text-slate-400"
          />
        </div>
      </button>

      {/* Expanded artifacts */}
      {expanded && (
        <div className="px-5 pb-5 pt-2 border-t border-slate-100">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {artifacts.map((a) => (
              <ArtifactCard key={a.artifact_id} artifact={a} onClick={() => onSelectArtifact(a)} />
            ))}
          </div>
          {artifacts.length === 0 && (
            artifactsUnavailable ? (
              <div className="flex items-start gap-2 p-3 rounded-lg border border-dashed border-amber-300 bg-amber-50/60">
                <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-px" />
                <div className="text-xs text-amber-800">
                  Artifacts for this run could not be read.
                  <span className="block text-[11px] text-amber-700/80 mt-0.5">
                    The artifact store is unreachable or the run's evidence has been expired. Nothing is shown
                    rather than substituting example artifacts — and export is disabled, because an audit
                    bundle without its evidence is not an audit bundle.
                  </span>
                  <span className="block text-[11px] text-amber-900 mt-1 font-mono break-all">
                    {artifactsUnavailable}
                  </span>
                </div>
              </div>
            ) : (
              <div className="text-center text-slate-400 text-sm py-4">
                Loading artifacts...
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}

export default function HarnessAuditViewer() {
  const [runs, setRuns] = useState<HarnessRunManifest[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'empty' | 'offline'>('loading');
  // The backend's own reason the run-list read failed. The shared client surfaces the
  // response `detail` where the hand-rolled fetch threw a fixed "Failed to fetch runs", and
  // on an audit surface the reason IS the finding - a 403 and an unconfigured store are two
  // different things for an auditor to be told.
  const [offlineReason, setOfflineReason] = useState<string | null>(null);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [runArtifacts, setRunArtifacts] = useState<Record<string, HarnessAuditArtifact[]>>({});
  // Runs whose artifact fetch failed, with the reason. Kept separate from runArtifacts so an
  // empty list (a run genuinely without artifacts) stays distinguishable from an unreadable
  // one; the value is the error text rather than `true` for the same reason as above.
  const [artifactErrors, setArtifactErrors] = useState<Record<string, string>>({});
  const [selectedArtifact, setSelectedArtifact] = useState<HarnessAuditArtifact | null>(null);
  const mounted = useRef(true);

  // Load runs on mount. No `.catch(() => [])` anywhere here: an empty array from a failed
  // read is a measured zero, and this page would then render it as a clean audit history.
  useEffect(() => {
    mounted.current = true;
    governHarnessAuditApi
      .listRuns()
      .then((data) => {
        if (!mounted.current) return;
        if (data.length > 0) {
          setRuns(data);
          setState('ready');
        } else {
          setState('empty');
        }
      })
      .catch((e: unknown) => {
        if (!mounted.current) return;
        // Honest offline state — do NOT present MOCK_RUNS under a Live badge.
        // The backend/store is unreachable or unconfigured, so surface that plainly
        // instead of fabricating runs that would render beneath the LiveDataBadge.
        setOfflineReason(
          e instanceof Error && e.message ? e.message : 'The harness audit run-list read did not complete.',
        );
        setState('offline');
      });
    return () => { mounted.current = false; };
  }, []);

  // Load artifacts when a run is expanded
  const handleToggleRun = useCallback(async (runId: string) => {
    if (expandedRun === runId) {
      setExpandedRun(null);
      return;
    }
    setExpandedRun(runId);

    // Check if we already have artifacts
    if (runArtifacts[runId]) return;
    setArtifactErrors((prev) => {
      if (!(runId in prev)) return prev;
      const next = { ...prev };
      delete next[runId];
      return next;
    });

    try {
      const data = await governHarnessAuditApi.getRun(runId);
      if (mounted.current) {
        setRunArtifacts((prev) => ({ ...prev, [runId]: data.artifact_details }));
      }
    } catch (e: unknown) {
      // Honest failure, matching the run-list .catch above, which already states the rule:
      // do NOT present mock records under a Live badge. This branch used to substitute
      // MOCK_ARTIFACTS on any fetch error, so an unreachable artifact store rendered
      // fabricated evidence artifacts - and handleExport bundles exactly this array into a
      // downloadable "AVA Harness Audit Bundle", so the fabrication left the browser as
      // audit evidence. Record the failure instead and let the UI say so.
      if (mounted.current) {
        setArtifactErrors((prev) => ({
          ...prev,
          [runId]:
            e instanceof Error && e.message
              ? e.message
              : 'The artifact read for this run did not complete.',
        }));
      }
    }
  }, [expandedRun, runArtifacts]);

  const handleExport = useCallback((run: HarnessRunManifest, artifacts: HarnessAuditArtifact[]) => {
    const bundle = {
      exportedAt: new Date().toISOString(),
      format: 'AVA Harness Audit Bundle v1.0',
      manifest: run,
      artifacts: artifacts || [],
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `harness-audit-${run.run_id}-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, []);

  // Summary stats.
  //
  // `measured` is the gate, and it is the run-list READ that decides it - not `runs.length`,
  // which is 0 both for an empty store and for one that could not be reached. With the read
  // failed these tiles say so instead of reporting zeros.
  //
  // `passRate` deliberately has no fallback. It used to be `: 100`, so zero gates recorded
  // produced "100%" in success green - a perfect audit score derived from no evidence at all,
  // and it rendered identically whether the store was empty or unreachable. A rate needs a
  // denominator; with none, there is no rate.
  // `empty` REMOVED FROM `measured` 2026-12-01, same correction as the badge below and for
  // the same measured reason: `GET /runs` is a bare list, and the route reads a Settings
  // attribute that does not exist, so a 200 with `[]` is returned WITHOUT ANY AWS CALL. An
  // empty list is therefore not a measured zero - it is an undetermined one.
  //
  // This matters more here than in the badge. `measured` gates three stat tiles, so leaving
  // `empty` in it rendered 0 runs / 0 artifacts / 0 gates as MEASUREMENTS of an audit
  // history nobody had read. The comment above already states the principle exactly - "a
  // rate needs a denominator; with none, there is no rate" - and the same argument applies
  // one level up: a count needs a read, and with none there is no count.
  const measured = state === 'ready';
  const totalRuns = runs.length;
  const totalArtifacts = runs.reduce((acc, r) => acc + r.summary.total_artifacts, 0);
  const totalPassed = runs.reduce((acc, r) => acc + r.summary.gates_passed, 0);
  const totalFailed = runs.reduce((acc, r) => acc + r.summary.gates_failed, 0);
  const gateTotal = totalPassed + totalFailed;
  const passRate = gateTotal > 0 ? Math.round((totalPassed / gateTotal) * 100) : null;

  const unreadWhy =
    state === 'loading'
      ? 'The harness audit run list has not been read yet.'
      : 'The harness audit run list could not be read, so nothing here was measured. Unknown is not zero.';

  const runsStat: ReactNode = measured ? totalRuns : <Unmeasured why={unreadWhy} />;
  const artifactsStat: ReactNode = measured ? totalArtifacts : <Unmeasured why={unreadWhy} />;
  const failedStat: ReactNode = measured ? totalFailed : <Unmeasured why={unreadWhy} />;
  const passRateStat: ReactNode =
    !measured ? (
      <Unmeasured why={unreadWhy} />
    ) : passRate === null ? (
      <Unmeasured why="No governance gate has been recorded on any run, so there is no denominator for a pass rate. This is not 100%." />
    ) : (
      `${passRate}%`
    );

  return (
    <GovernPageLayout
      title="Harness Audit"
      description="Timeline of harness runs, artifacts, and governance gate results. Implements the Visa VVAH pattern for verifiable audit history."
      badge={
        /* Three arms, not two. `empty` and `offline` used to share one MockDataBadge, so a
           store that ANSWERED and holds no runs badged identically to one nobody could
           read - the same conflation the tiles above were carrying. A measured zero is a
           measurement, and PendingDataBadge is the house pattern for a named integration
           that is not answering.

           CORRECTED 2026-12-01: THE `empty` ARM WAS ASSERTING A PROVENANCE IT CANNOT HAVE.
           It carried a LiveDataBadge reading "the harness audit store answered and holds
           zero runs. A measured zero, not a failed lookup." Measured in the backend the
           same day: `GET /runs` returns `List[HarnessRunManifest]` - a BARE LIST with no
           live/source/note triple - and the route reads
           `getattr(settings, "HARNESS_AUDIT_BUCKET", "")` for an attribute that DOES NOT
           EXIST on the Settings model (0 occurrences in `core/config.py`). So the bucket
           name is `""`, `_list_s3_keys` returns `[]` at its first guard WITHOUT MAKING ANY
           AWS CALL, and the route answers 200 with `[]`.

           Nothing answered. The reasoning in this arm was sound and its premise was false:
           with a bare-list response this component genuinely CANNOT distinguish a
           configured-and-empty store from an unconfigured one, so it must not claim either.
           This is the same class of defect as the random number once labelled a SHA-256
           hash on the incidents surface - a surface asserting a provenance it does not
           have - and it deserves the same seriousness.

           THE FIX IS TO STOP CLAIMING, not to guess the other way. Reporting "not
           configured" would be the mirror-image invention: the empty list is equally
           consistent with a correctly-wired store holding nothing. PendingDataBadge is the
           honest badge for a named integration whose state is undetermined.

           THE PROPER FIX IS IN THE BACKEND and is NOT done here: a `store-status` sibling
           route carrying the triple, which is already the house pattern elsewhere
           (`/govern/guardrails/store-status` reports `reachable: false`). It was left for a
           separate change because adding a route moves the route-handler census, and two
           other sessions were mid-flight on that same census today. */
        state === 'ready' && runs.length > 0 ? (
          <LiveDataBadge source="Harness Audit API" detail={`${runs.length} runs read from the harness audit store.`} />
        ) : state === 'empty' ? (
          <PendingDataBadge api="Harness Audit API (GET /api/v1/govern/harness-audit/runs) - returned zero runs, and this response shape cannot tell a configured-and-empty store from an unconfigured one" />
        ) : state === 'offline' ? (
          <PendingDataBadge api="Harness Audit API (GET /api/v1/govern/harness-audit/runs)" />
        ) : (
          <MockDataBadge integration="Harness Audit API (S3/filesystem backend)" />
        )
      }
    >
      <div className="space-y-6">
        {/* Summary Stats. Every tile is gated on `measured`; none of them colours while the
            read is unresolved or failed, because a colour is a judgement and there is
            nothing to judge. */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <StatCard
            label="Harness Runs"
            value={runsStat}
            variant={measured ? undefined : 'muted'}
            sub={measured ? undefined : 'run list unread'}
          />
          <StatCard
            label="Artifacts"
            value={artifactsStat}
            variant={measured ? undefined : 'muted'}
            sub={measured ? undefined : 'run list unread'}
          />
          <StatCard
            label="Gate Pass Rate"
            value={passRateStat}
            variant={
              measured && passRate !== null
                ? passRate >= 90
                  ? 'success'
                  : passRate >= 70
                    ? 'warning'
                    : 'danger'
                : 'muted'
            }
            sub={
              measured
                ? passRate === null
                  ? 'no gates recorded'
                  : `${totalPassed} of ${gateTotal} gates passed`
                : 'run list unread'
            }
          />
          <StatCard
            label="Gates Failed"
            value={failedStat}
            variant={measured && totalFailed > 0 ? 'danger' : 'muted'}
            sub={measured ? undefined : 'run list unread'}
          />
        </div>

        {/* Loading state */}
        {state === 'loading' && (
          <div className="bg-white/80 rounded-xl border border-slate-200/60 shadow-sm p-6 text-center text-sm text-slate-400 animate-pulse">
            Loading harness audit data...
          </div>
        )}

        {/* Empty state */}
        {state === 'empty' && (
          <div className="bg-white/80 rounded-xl border border-slate-200/60 shadow-sm p-8 text-center">
            <Icon name="shield-check" className="w-12 h-12 text-slate-300 mx-auto mb-3" />
            <div className="text-sm font-semibold text-slate-800 mb-1">No harness runs recorded</div>
            <p className="text-[11px] text-slate-500 max-w-md mx-auto">
              Harness audit artifacts are created when AI harnesses (Claude Code, MCP servers, Bedrock agents) execute with governance enabled.
            </p>
          </div>
        )}

        {/* Offline state. Distinct from `empty` on purpose: "the store answered and holds no
            runs" and "nobody could read the store" are opposite findings for an auditor, and
            only the first one is evidence of anything. */}
        {state === 'offline' && (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200 shadow-sm px-5 py-4">
            <div className="flex items-start gap-3">
              <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="text-sm font-semibold text-amber-900">
                  Could not read the harness audit run list. That is unknown, not zero runs.
                </div>
                <p className="text-[11px] text-amber-800 mt-1 leading-relaxed">
                  The backend is unreachable or the harness audit store is not configured. Nothing
                  on this page was measured, so the tiles above show em-dashes rather than zeros -
                  harness runs may well have happened and be recorded.
                </p>
                {offlineReason && (
                  <p className="text-[11px] text-amber-900 mt-1.5 font-mono break-all">{offlineReason}</p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Runs timeline */}
        {state === 'ready' && runs.length > 0 && (
          <div className="space-y-3">
            {runs.map((run) => (
              <RunCard
                key={run.run_id}
                run={run}
                expanded={expandedRun === run.run_id}
                onToggle={() => handleToggleRun(run.run_id)}
                onExport={() => handleExport(run, runArtifacts[run.run_id] || [])}
                artifacts={runArtifacts[run.run_id] || []}
                artifactsUnavailable={artifactErrors[run.run_id] ?? null}
                onSelectArtifact={setSelectedArtifact}
              />
            ))}
          </div>
        )}

        {/* Artifact detail drawer */}
        <Drawer
          open={selectedArtifact != null}
          onClose={() => setSelectedArtifact(null)}
          title={selectedArtifact ? `Artifact ${selectedArtifact.artifact_id}` : ''}
          subtitle={selectedArtifact?.timestamp ? formatTimestamp(selectedArtifact.timestamp) : ''}
          width="md"
        >
          {selectedArtifact && (
            <div className="space-y-5">
              {/* Badges */}
              <div className="flex flex-wrap gap-2">
                <span className={`text-[10px] font-semibold px-2 py-0.5 rounded uppercase ${actionStyles[selectedArtifact.action_type]?.text || ''} ${actionStyles[selectedArtifact.action_type]?.bg || ''}`}>
                  {selectedArtifact.action_type.replace('_', ' ')}
                </span>
                <span className={`text-[10px] font-semibold px-2 py-0.5 rounded uppercase ${verdictStyles[selectedArtifact.verdict]?.text || ''} ${verdictStyles[selectedArtifact.verdict]?.bg || ''}`}>
                  {selectedArtifact.verdict.replace('_', ' ')}
                </span>
              </div>

              {/* Details grid */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="text-[10px] uppercase tracking-widest text-slate-400">Harness Type</div>
                  <div className="text-sm text-slate-900 mt-1">{selectedArtifact.harness_type}</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-widest text-slate-400">User</div>
                  <div className="text-sm text-slate-900 mt-1">{selectedArtifact.user_identity}</div>
                </div>
                {selectedArtifact.session_id && (
                  <div>
                    <div className="text-[10px] uppercase tracking-widest text-slate-400">Session</div>
                    <div className="text-sm text-slate-900 mt-1 font-mono">{selectedArtifact.session_id}</div>
                  </div>
                )}
                {selectedArtifact.model_id && (
                  <div>
                    <div className="text-[10px] uppercase tracking-widest text-slate-400">Model</div>
                    <div className="text-sm text-slate-900 mt-1 truncate">{selectedArtifact.model_id}</div>
                  </div>
                )}
                {selectedArtifact.tool_name && (
                  <div>
                    <div className="text-[10px] uppercase tracking-widest text-slate-400">Tool</div>
                    <div className="text-sm text-slate-900 mt-1">{selectedArtifact.tool_name}</div>
                  </div>
                )}
                {selectedArtifact.target_path && (
                  <div className="col-span-2">
                    <div className="text-[10px] uppercase tracking-widest text-slate-400">Target Path</div>
                    <div className="text-sm text-slate-900 mt-1 font-mono truncate">{selectedArtifact.target_path}</div>
                  </div>
                )}
              </div>

              {/* Metrics */}
              <div className="grid grid-cols-3 gap-3">
                <div className="bg-slate-50 rounded-lg p-3">
                  <div className="text-[10px] uppercase tracking-wide text-slate-400">Duration</div>
                  <div className="text-lg font-semibold text-slate-900">{formatDuration(selectedArtifact.duration_ms)}</div>
                </div>
                {selectedArtifact.token_count && (
                  <div className="bg-slate-50 rounded-lg p-3">
                    <div className="text-[10px] uppercase tracking-wide text-slate-400">Tokens</div>
                    <div className="text-lg font-semibold text-slate-900">{selectedArtifact.token_count.toLocaleString()}</div>
                  </div>
                )}
              </div>

              {/* Hashes */}
              {(selectedArtifact.input_hash || selectedArtifact.output_hash) && (
                <div>
                  <div className="text-[10px] uppercase tracking-widest text-slate-400 mb-2">Evidence Hashes</div>
                  <div className="space-y-1">
                    {selectedArtifact.input_hash && (
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="text-slate-500">Input:</span>
                        <span className="font-mono text-slate-700">{selectedArtifact.input_hash}</span>
                      </div>
                    )}
                    {selectedArtifact.output_hash && (
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="text-slate-500">Output:</span>
                        <span className="font-mono text-slate-700">{selectedArtifact.output_hash}</span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Gates */}
              <div>
                <div className="text-[10px] uppercase tracking-widest text-slate-400 mb-2">Governance Gates</div>
                <GatesVisualization passed={selectedArtifact.gates_passed} failed={selectedArtifact.gates_failed} />
              </div>

              {/* Policy evaluation */}
              {selectedArtifact.policy_evaluation && (
                <div>
                  <div className="text-[10px] uppercase tracking-widest text-slate-400 mb-2">Policy Evaluation</div>
                  <pre className="bg-slate-50 rounded-lg p-3 text-[11px] text-slate-700 overflow-auto max-h-40">
                    {JSON.stringify(selectedArtifact.policy_evaluation, null, 2)}
                  </pre>
                </div>
              )}

              {/* Export button */}
              <div className="pt-3 border-t border-slate-100">
                <button
                  onClick={() => {
                    const blob = new Blob([JSON.stringify(selectedArtifact, null, 2)], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `artifact-${selectedArtifact.artifact_id}.json`;
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                    URL.revokeObjectURL(url);
                  }}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 text-white text-sm font-medium hover:bg-slate-800 transition"
                >
                  Export Artifact JSON
                </button>
              </div>
            </div>
          )}
        </Drawer>
      </div>
    </GovernPageLayout>
  );
}

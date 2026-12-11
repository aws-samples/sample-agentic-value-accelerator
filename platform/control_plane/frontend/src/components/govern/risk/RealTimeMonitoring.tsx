/**
 * RealTimeMonitoring — real-time risk signals for agentic AI systems.
 *
 * Renders at `/govern/risk?tab=monitoring` (RiskManagement.tsx:134).
 *
 * WHAT CHANGED AND WHY. This page used to carry `MockDataBadge integration="CloudWatch
 * alarms + Guardrail interventions + Security Hub"` TWICE over six hardcoded
 * `RUNTIME_SIGNALS` rows and a KPI row derived from them. The badge named three live sources
 * while reading none of them — borrowed provenance in its purest form, because a reader who
 * saw three AWS service names assumed the numbers came from AWS.
 *
 * The runtime feed is now real AI threat detections. Two sources are read, and only two:
 *
 *   - `guardDutyAIApi.findings()` — GuardDuty AI Protection. The ONLY named source whose
 *     per-row shape fits a signal feed: a finding has a severity, a timestamp, a title, a
 *     description, an AWS resource and an AI threat category. It is what the feed renders.
 *   - `governInvocationSafetyApi.telemetry()` — Bedrock invocation logs. This is the
 *     "Guardrail interventions" the old badge named. It is an AGGREGATE (counts and a rate
 *     over a window), not a row set, so it fills two tiles and is never pushed into the feed
 *     as pseudo-rows.
 *
 * TWO NAMED SOURCES ARE DELIBERATELY NOT READ HERE, and that is the point of not wiring all
 * four:
 *
 *   - Security Hub is already rendered on this page by <LiveSecurityPosture />, with its own
 *     live badge, its own `≥` floor prefix and its own FloorCountBadge for the 200-finding
 *     scan limit. Re-reading `risk-posture/security-hub` for this section would double the
 *     request and put the same numbers on screen twice under a second badge.
 *   - CloudWatch alarms have no agent-scoped endpoint in AVA. `trail/ai-activity` is the
 *     nearest live read, and a CloudTrail event (GetAgent, ListFoundationModels) is an API
 *     call, not a severity-scored risk signal — mapping one into this feed would have to
 *     invent the severity that makes a row a signal at all.
 *
 * COLUMNS DROPPED, because GuardDuty does not measure them:
 *   - the 0-100 `riskScore` and its four component gauges (capability / autonomy / behavior /
 *     context). GuardDuty reports a severity BAND, not a decomposed score.
 *   - `chainContext` (cascade score, blast radius, chain depth, human gates). Nothing in the
 *     platform measures an agent call chain at runtime.
 *   - signal `status` and the Acknowledge button. There is no AVA-side acknowledgement store,
 *     so the old button mutated local state only — a write that looked like it happened.
 *   - `agentName`. GuardDuty identifies an AWS RESOURCE, not an agent, so the resource type
 *     and id are shown as what they are.
 *   - `confidence`. The backend used to substitute a literal 50 when GuardDuty omitted
 *     Confidence, which made a default indistinguishable from a measurement. It is
 *     `number | null` now, so the field would be honest — but it is still dropped from this
 *     feed, where a compact row cannot carry both the number and the reason it is absent.
 *     The detail surface (`InvestigationQueue`) renders it with its "Not measured" chip.
 *
 * SEVERITY IS NULLABLE, and this file does not fill it in:
 *   `finding.severity` is `GuardDutyAISeverity | null` — GuardDuty does not always declare a
 *   `Severity` member, and the old backend default (`0.0`, which bands to `LOW`) invented the
 *   mildest real verdict for a finding nobody had scored. A null severity therefore gets NO
 *   `ALERT_THRESHOLDS` colour here: the threshold palette is a verdict, and picking one would
 *   reintroduce the same defect in the client. It renders as a neutral slate "NO SEVERITY"
 *   row, and the standing provenance caveat discloses `severity_unknown` when non-zero.
 *
 * STILL SEEDED, and badged: the OWASP Agentic AI threat register (`AGENTIC_RISKS`) is an
 * authored internal risk register with authored residual scores. The alert threshold table is
 * a FRAMEWORK DEFINITION — score bands and response actions, not a reading of anything.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';
import {
  AGENTIC_RISKS, ALERT_THRESHOLDS, getAlertSeverity, type AlertSeverity,
} from './riskData';
import {
  guardDutyAIApi,
  governInvocationSafetyApi,
  type GuardDutyAIFinding,
  type GuardDutyAIFindingsResponse,
  type AwsInvocationSafetyResponse,
} from '../../../api/client';
import { Icon, type IconName } from '../icons';
import StatCard from '../StatCard';
import LiveSecurityPosture from './LiveSecurityPosture';
import SecurityPostureCard from './SecurityPostureCard';
import { MockDataBadge, LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { FloorCountBadge, RegionCoverageBadge } from '../RegionCoverageBadge';

// ============================================================================
// Read provenance — four outcomes of one read, never folded into two
// ============================================================================

/**
 * `'measured-empty'` and `'failed'` are the pair that matters, and several `.catch(() => [])`
 * defects in this module collapsed the second into the first. A store that answered with
 * nothing is a fact; a read that did not complete is an unknown, and painting an unknown as
 * zero is how a dashboard reports a clean estate it never looked at.
 *
 * `'unmeasured'` is the service's own "I am not enabled / not granted" answer, which arrives
 * as `live: false` with a `note`. Neutral, and the note is rendered verbatim rather than
 * paraphrased.
 */
type ReadState = 'loading' | 'rows' | 'measured-empty' | 'unmeasured' | 'failed';

/** A read that reached the service and got a real answer, empty or not. */
const isMeasured = (s: ReadState) => s === 'rows' || s === 'measured-empty';

/** Classify a Govern live/source/note envelope plus a row count. */
function classify(resp: { live?: boolean } | null, rowCount: number): ReadState {
  if (!resp) return 'failed';
  if (!resp.live) return 'unmeasured';
  return rowCount > 0 ? 'rows' : 'measured-empty';
}

// ============================================================================
// Presentation maps
// ============================================================================

const SEVERITY_ICONS: Record<AlertSeverity, IconName> = {
  CRITICAL: 'exclamation-circle',
  HIGH: 'exclamation-triangle',
  MEDIUM: 'bell-alert',
  LOW: 'information-circle',
  INFO: 'check-circle',
};

/** GuardDuty's AI threat categories, with a label and an icon each. */
const AI_CATEGORY: Record<GuardDutyAIFinding['ai_category'], { label: string; icon: IconName }> = {
  prompt_injection: { label: 'Prompt injection', icon: 'shield-exclamation' },
  data_exfiltration: { label: 'Data exfiltration', icon: 'share' },
  model_abuse: { label: 'Model abuse', icon: 'cpu-chip' },
  credential_access: { label: 'Credential access', icon: 'key' },
  unauthorized_access: { label: 'Unauthorized access', icon: 'lock-closed' },
  anomalous_behavior: { label: 'Anomalous behavior', icon: 'chart-bar' },
};

const categoryLabel = (c: string) =>
  AI_CATEGORY[c as GuardDutyAIFinding['ai_category']]?.label ?? c.replace(/_/g, ' ');

/**
 * Per-request finding cap sent to `guardDutyAIApi.findings`.
 *
 * Load-bearing for honesty, not just paging: the backend returns `total = len(findings)`
 * after slicing to this limit (govern_guardduty_ai_service.py:250,324), so when the cap bites
 * the total IS the cap and the real number is unknown.
 */
const GD_LIMIT = 50;

/** Trailing window for the Bedrock invocation-log read. */
const TELEMETRY_DAYS = 7;

/** Em-dash for a value nothing measured. Never substitute 0 for this. */
const UNMEASURED = '—';

/** Severity-filter value selecting the findings GuardDuty returned with no `Severity`. */
const NO_SEVERITY_FILTER = '__none__';

function formatDateTime(iso?: string | null): string {
  if (!iso) return UNMEASURED;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return UNMEASURED;
  return new Date(ms).toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

// ============================================================================
// Sub-components
// ============================================================================

function KpiSkeleton() {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 animate-pulse">
      <div className="h-3 w-16 bg-slate-200 rounded mb-2" />
      <div className="h-6 w-12 bg-slate-200 rounded" />
    </div>
  );
}

/**
 * One GuardDuty AI finding.
 *
 * Every element here is a field GuardDuty returned. There is no risk number, no chain
 * context and no acknowledge control, because none of the three has a source — see the file
 * header for the full list of what was dropped and why.
 */
function FindingCard({ finding }: { finding: GuardDutyAIFinding }) {
  // `null` severity gets `null` threshold, so every colour below falls through to neutral
  // slate. `ALERT_THRESHOLDS.INFO` is NOT the fallback for an absent severity: INFO is a
  // real band with a real colour, and assigning it would be the client re-inventing the
  // verdict the backend stopped inventing. See the file header.
  const threshold = finding.severity ? ALERT_THRESHOLDS[finding.severity as AlertSeverity] ?? null : null;
  const category = AI_CATEGORY[finding.ai_category];

  return (
    <div
      className={`p-4 rounded-lg border ${threshold ? `${threshold.bgColor} border-opacity-60` : 'bg-slate-50 border-slate-200 border-dashed'}`}
      style={threshold ? { borderColor: `${threshold.color}40` } : undefined}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="p-2 rounded-lg bg-white/60 flex-shrink-0" style={{ color: threshold?.color ?? '#94a3b8' }}>
            <Icon
              name={finding.severity ? SEVERITY_ICONS[finding.severity as AlertSeverity] ?? 'information-circle' : 'minus-circle'}
              className="w-5 h-5"
            />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 mb-1">
              <span
                className="text-[10px] px-1.5 py-0.5 rounded font-semibold"
                style={{ color: threshold?.color ?? '#64748b', backgroundColor: 'rgba(255,255,255,0.7)' }}
                title={finding.severity ? undefined : 'GuardDuty returned this finding with no severity, so it carries no band. It is still counted in the finding total.'}
              >
                {finding.severity ?? 'NO SEVERITY'}
              </span>
              {category && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                  <Icon name={category.icon} className="w-3 h-3 inline mr-1" />
                  {category.label}
                </span>
              )}
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/70 text-slate-500 font-mono" title={finding.type}>
                {finding.type}
              </span>
            </div>
            <div className="text-sm font-semibold text-slate-900">{finding.title}</div>
            <p className="text-xs text-slate-700 mt-1">{finding.description}</p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-[10px] text-slate-500">
              <span title="GuardDuty UpdatedAt">Updated {formatDateTime(finding.updated_at)}</span>
              <span title="GuardDuty CreatedAt">First seen {formatDateTime(finding.created_at)}</span>
              {/* The affected AWS RESOURCE, labelled as such. GuardDuty does not identify an
                  agent, so this is never presented as an agent name. */}
              <span className="flex items-center gap-1">
                <Icon name="cube" className="w-3 h-3" />
                {finding.resource_type}
                {finding.resource_id ? `: ${finding.resource_id}` : ''}
              </span>
              <span className="flex items-center gap-1">
                <Icon name="globe-alt" className="w-3 h-3" />
                {finding.region}
              </span>
              <span className="flex items-center gap-1">
                <Icon name="shield-check" className="w-3 h-3" />
                {finding.service}
              </span>
            </div>
          </div>
        </div>
        {finding.investigate_url && (
          <a
            href={finding.investigate_url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex-shrink-0 inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded bg-white border border-slate-200 text-slate-600 hover:bg-slate-50"
          >
            <Icon name="arrow-top-right-on-square" className="w-3 h-3" />
            Investigate
          </a>
        )}
      </div>
    </div>
  );
}

/** Empty / unmeasured / failed state for a measured panel. The three read differently. */
function ReadStateNotice({
  state, measuredCopy, note,
}: {
  state: ReadState;
  measuredCopy: string;
  note: string | null;
}) {
  const measured = state === 'measured-empty';
  return (
    <div className={`flex items-start gap-2 rounded-lg px-4 py-3 text-xs ${
      measured
        ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
        : 'bg-amber-50 text-amber-800 border border-amber-200'
    }`}>
      <Icon
        name={measured ? 'check-circle' : 'exclamation-triangle'}
        className={`w-4 h-4 flex-shrink-0 mt-0.5 ${measured ? 'text-emerald-500' : 'text-amber-500'}`}
        strokeWidth={2}
      />
      <div>
        <div className="font-medium">
          {measured
            ? measuredCopy
            : state === 'unmeasured'
              ? 'GuardDuty AI Protection did not report — this is not a clean estate, it is an unread one.'
              : 'The GuardDuty read did not complete, so the AI threat picture is UNKNOWN — not zero.'}
        </div>
        {note && <div className="mt-1 text-[11px] opacity-80">{note}</div>}
      </div>
    </div>
  );
}

// ============================================================================
// Main component
// ============================================================================

export default function RealTimeMonitoring() {
  // ── GuardDuty AI Protection: the signal feed ──
  const [gd, setGd] = useState<GuardDutyAIFindingsResponse | null>(null);
  const [gdState, setGdState] = useState<ReadState>('loading');
  const [gdNote, setGdNote] = useState<string | null>(null);

  // ── Bedrock invocation logs: guardrail interventions (aggregate only) ──
  const [tel, setTel] = useState<AwsInvocationSafetyResponse | null>(null);
  const [telState, setTelState] = useState<ReadState>('loading');
  const [telNote, setTelNote] = useState<string | null>(null);

  const [severityFilter, setSeverityFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

  useEffect(() => {
    let cancelled = false;
    guardDutyAIApi.findings(GD_LIMIT)
      .then(d => {
        if (cancelled) return;
        setGd(d);
        setGdState(classify(d, (d.findings ?? []).length));
        setGdNote(d.note ?? null);
      })
      .catch(err => {
        if (cancelled) return;
        // Deliberately NOT `.catch(() => [])`. A thrown request is 'failed', and the panel
        // says the picture is unknown rather than rendering a reassuring zero.
        setGd(null);
        setGdState('failed');
        setGdNote(
          `Could not read GuardDuty AI findings: ${err instanceof Error ? err.message : String(err)}. ` +
          'This is a failed read, not a measured zero.',
        );
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    governInvocationSafetyApi.telemetry(TELEMETRY_DAYS)
      .then(d => {
        if (cancelled) return;
        setTel(d);
        // Invocation-log model logging can be live-but-off: `logging_enabled: false` means
        // there is nothing to count, which is NOT "zero interventions".
        // `?? 0` only to pick a ReadState: a null `completion_calls` means the
        // stopReason-derived legs are unmeasured, which `interventionsMeasured` handles
        // separately. The envelope itself is still measured - total_calls and the token
        // sums come from top-level fields and keep answering.
        setTelState(d.logging_enabled ? classify(d, d.completion_calls ?? 0) : 'unmeasured');
        setTelNote(
          d.logging_enabled
            ? d.note ?? null
            : d.note ?? 'Bedrock model invocation logging is not enabled, so guardrail interventions are not measurable.',
        );
      })
      .catch(err => {
        if (cancelled) return;
        setTel(null);
        setTelState('failed');
        setTelNote(
          `Could not read Bedrock invocation telemetry: ${err instanceof Error ? err.message : String(err)}. ` +
          'Treat the intervention counts as unknown, not as zero.',
        );
      });
    return () => { cancelled = true; };
  }, []);

  const findings = useMemo(() => gd?.findings ?? [], [gd]);

  /**
   * Is the GuardDuty count a floor?
   *
   * Two caps sit behind it and neither is reported as a flag:
   *   - the per-request slice (`ai_findings[:limit]`), which bit exactly when
   *     `total >= GD_LIMIT`; and
   *   - the finding-ID scan (`min(limit * 5, 500)` ids, severity-DESC) that happens BEFORE the
   *     AI filter. The loop exits early when there is no NextToken, so it is exhaustive on a
   *     small account — but the response does not say which happened.
   * The first is detectable and marked. The second is stated in prose on every read, because
   * a count over a scanned sample must not be read as a detector total.
   */
  const gdTruncated = (gd?.total ?? 0) >= GD_LIMIT;

  const severities = useMemo(
    () => (gd?.by_severity ?? []).filter(s => s.count > 0),
    [gd],
  );
  const categoryData = useMemo(
    () => (gd?.by_category ?? [])
      .filter(c => c.count > 0)
      .map(c => ({ name: categoryLabel(c.category), count: c.count })),
    [gd],
  );

  /**
   * Findings GuardDuty did not band. `by_severity` cannot offer them as an option because it
   * only carries real labels, so without an explicit value here every band selection would
   * hide these rows with nothing on screen to say they existed.
   */
  const severityUnknown = gd?.severity_unknown ?? 0;

  const filteredFindings = useMemo(() => findings.filter(f => {
    if (severityFilter === NO_SEVERITY_FILTER) {
      if (f.severity != null) return false;
    } else if (severityFilter !== 'all' && f.severity !== severityFilter) {
      return false;
    }
    if (categoryFilter !== 'all' && f.ai_category !== categoryFilter) return false;
    return true;
  }), [findings, severityFilter, categoryFilter]);

  const gdMeasured = isMeasured(gdState);
  const telMeasured = isMeasured(telState);
  // A THIRD state, between "the telemetry read failed" and "the telemetry answered".
  // The read can succeed, report real invocation and token totals, and still be unable
  // to see guardrail interventions: the count comes from `stopReason`, which lives
  // inside the invocation record's output body and is absent from every record when
  // invocation logging has text data delivery off. `telMeasured` is true in that case,
  // so the two intervention cards below need their own measured test or they publish a
  // confident "0 interventions / 0%" off a field nobody recorded.
  const interventionsMeasured =
    telMeasured && tel != null
    && tel.guardrail_intervened != null && tel.completion_calls != null;
  const interventionsNote = tel?.content_bodies_logged === false
    ? 'Not measured — prompt/completion bodies are not delivered to the invocation log group, so stopReason is absent'
    : `Not measured — ${telNote || 'Bedrock invocation logs did not answer'}`;

  const criticalCount = useMemo(
    () => (gd?.by_severity ?? []).find(s => s.severity === 'CRITICAL')?.count ?? 0,
    [gd],
  );
  const highCount = useMemo(
    () => (gd?.by_severity ?? []).find(s => s.severity === 'HIGH')?.count ?? 0,
    [gd],
  );

  // Page provenance COUNTS its sources rather than OR-ing them, so one answering read cannot
  // badge the other as live.
  const runtimeSources = [
    { label: 'GuardDuty AI Protection', measured: gdMeasured },
    { label: 'Bedrock invocation logs', measured: telMeasured },
  ];
  const measuredCount = runtimeSources.filter(s => s.measured).length;
  const unmeasuredLabels = runtimeSources.filter(s => !s.measured).map(s => s.label);
  const runtimeLoading = gdState === 'loading' || telState === 'loading';

  const interventionRate =
    tel && interventionsMeasured && (tel.completion_calls ?? 0) > 0
      ? tel.intervention_rate_pct
      : null;

  return (
    <div className="space-y-6">

      {/* Live AWS Security Hub posture — its own live badge, its own `≥` floor prefix and its
          own FloorCountBadge for the 200-finding scan limit. Deliberately not re-read below:
          one source, one panel, one badge. */}
      <LiveSecurityPosture />

      {/* Unified security posture — GuardDuty/Macie/Inspector/Access Analyzer, each own API */}
      <SecurityPostureCard />

      {/* ───────────────── MEASURED: AI threat signal feed ───────────────── */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Icon name="signal" className="w-4 h-4 text-slate-500" strokeWidth={2} />
              <h3 className="text-sm font-semibold text-slate-900">Runtime AI Threat Signals</h3>
              {runtimeLoading ? (
                <PendingDataBadge api="GuardDuty AI findings · Bedrock invocation logs" />
              ) : measuredCount === 0 ? (
                <MockDataBadge
                  integration={`Neither runtime source was measured (0 of ${runtimeSources.length}). ${
                    gdNote || 'Enable GuardDuty AI Protection and Bedrock model invocation logging.'
                  }`}
                />
              ) : (
                <LiveDataBadge
                  source={`AWS ${measuredCount}/${runtimeSources.length}`}
                  detail={
                    measuredCount === runtimeSources.length
                      ? 'Both runtime reads were measured: GuardDuty AI Protection (guardduty:ListFindings/GetFindings) and Bedrock model invocation logs.'
                      : `Measured ${measuredCount} of ${runtimeSources.length} runtime reads. Not measured: ${unmeasuredLabels.join(', ')}.`
                  }
                />
              )}
            </div>
            <p className="text-xs text-slate-500 mt-1.5 max-w-3xl">
              Real AI-related threat detections from GuardDuty, plus measured guardrail
              intervention counts from Bedrock invocation logs. Security Hub findings have
              their own panel above and are not duplicated here; CloudWatch alarms are not
              read, because a CloudTrail API event carries no severity and cannot honestly
              become a scored signal.
            </p>
          </div>
        </div>

        {/* KPI tiles — each is a measured reading or an em-dash. The old row's "Avg Risk
            Score" and "AWS Integrated" tiles are gone: neither had a source. */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          {runtimeLoading ? (
            <><KpiSkeleton /><KpiSkeleton /><KpiSkeleton /><KpiSkeleton /><KpiSkeleton /></>
          ) : (
            <>
              <StatCard
                label="AI Threat Findings"
                value={
                  gdMeasured
                    ? <span className="inline-flex items-baseline gap-1.5">
                        <span>{gdTruncated ? '≥' : ''}{gd?.total ?? 0}</span>
                        <FloorCountBadge truncated={gdTruncated} scanned={GD_LIMIT} noun="AI findings" />
                      </span>
                    : UNMEASURED
                }
                variant={gdMeasured && (gd?.total ?? 0) > 0 ? 'warning' : 'muted'}
                sub={
                  !gdMeasured
                    ? `Not measured — ${gdNote || 'GuardDuty did not answer'}`
                    : (gd?.total ?? 0) > 0
                      ? `AI-related subset of the scanned active findings`
                      : 'Measured zero — no AI-related GuardDuty finding in the scanned set'
                }
                icon={<Icon name="shield-exclamation" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
              />
              <StatCard
                label="Critical"
                value={gdMeasured ? criticalCount : UNMEASURED}
                variant={gdMeasured && criticalCount > 0 ? 'danger' : 'muted'}
                sub={gdMeasured ? 'GuardDuty severity ≥ 7.0' : 'Not measured'}
                icon={<Icon name="exclamation-circle" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
              />
              <StatCard
                label="High"
                value={gdMeasured ? highCount : UNMEASURED}
                variant={gdMeasured && highCount > 0 ? 'warning' : 'muted'}
                sub={gdMeasured ? 'GuardDuty severity 4.0–6.9' : 'Not measured'}
                icon={<Icon name="exclamation-triangle" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
              />
              {/* The "Guardrail interventions" the old badge named, finally read. */}
              <StatCard
                label={`Guardrail Interventions (${TELEMETRY_DAYS}d)`}
                value={interventionsMeasured ? tel!.guardrail_intervened! : UNMEASURED}
                variant={interventionsMeasured && tel!.guardrail_intervened! > 0 ? 'warning' : 'muted'}
                sub={
                  !interventionsMeasured
                    ? interventionsNote
                    : tel!.completion_calls! > 0
                      ? `of ${tel!.completion_calls!.toLocaleString()} completion calls`
                      : 'Measured zero — no completion call in this window'
                }
                icon={<Icon name="shield-check" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
              />
              {/* null is "no denominator", not 0%. A HIGH intervention rate is a safety
                  signal, so it is never rendered in success green. */}
              <StatCard
                label="Intervention Rate"
                value={interventionRate === null ? UNMEASURED : `${interventionRate}%`}
                variant={
                  interventionRate === null ? 'muted'
                    : interventionRate >= 25 ? 'danger'
                      : interventionRate >= 5 ? 'warning' : 'default'
                }
                sub={
                  interventionRate === null
                    ? interventionsMeasured
                      ? 'No denominator — no completion call in this window'
                      : interventionsNote
                    : `${tel!.guardrail_intervened!.toLocaleString()} of ${tel!.completion_calls!.toLocaleString()} completion calls intervened`
                }
                icon={<Icon name="funnel" className="w-4 h-4 text-slate-400" strokeWidth={2} />}
              />
            </>
          )}
        </div>

        {/* Standing provenance caveat. Stated on every read, not only when a flag fires,
            because the scan that produces this count has no exhaustion flag at all. */}
        {gdMeasured && (
          <div className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
            <Icon name="information-circle" className="w-4 h-4 flex-shrink-0 mt-0.5 text-slate-400" strokeWidth={2} />
            <div>
              These counts are the AI-related subset of at most {GD_LIMIT * 5} active GuardDuty
              findings, scanned severity-descending, and the response carries no
              scan-exhaustion flag — so read them as a count over the scanned set rather than
              as the detector's total.
              {gdTruncated && (
                <> The per-request limit of {GD_LIMIT} also bit, so the true number is higher
                  than the one shown.</>
              )}
              {/* The Critical and High tiles read `by_severity`, which excludes findings
                  GuardDuty did not band, while the findings total includes them. Without
                  this sentence the two tiles plus Medium and Low would not reconcile to the
                  total and nothing would say why. */}
              {severityUnknown > 0 && (
                <> {severityUnknown} of these findings declared no severity at all. They are
                  counted in the findings total and in none of the severity tiles — not banded
                  as Low, which is what defaulting the absent value would have done.</>
              )}
              {gdNote && <div className="mt-1 font-mono opacity-80">Server note: {gdNote}</div>}
            </div>
          </div>
        )}
        {telMeasured && tel?.regions && (
          <div className="flex items-center gap-2 text-[11px] text-slate-500">
            <RegionCoverageBadge regions={tel.regions} noun="Intervention counts" />
            <span>
              Guardrail intervention counts come from Bedrock model invocation logs over the
              last {tel.window_days} days.
              {telNote ? ` ${telNote}` : ''}
            </span>
          </div>
        )}

        {/* Findings by AI category — measured, server-side counts. */}
        {gdState === 'rows' && categoryData.length > 0 && (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs font-semibold text-slate-700">Findings by AI threat category</span>
              <LiveDataBadge source="GuardDuty AI" detail="Server-side category counts (by_category), not recomputed from a filtered list." />
            </div>
            <ResponsiveContainer width="100%" height={Math.max(120, categoryData.length * 38)}>
              <BarChart data={categoryData} layout="vertical" margin={{ top: 4, right: 24, left: 8, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
                <XAxis type="number" allowDecimals={false} tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                <YAxis type="category" dataKey="name" width={130} tick={{ fontSize: 10, fill: '#334155' }} axisLine={false} tickLine={false} />
                <Tooltip contentStyle={{ fontSize: 11, borderRadius: 8, border: '1px solid #e2e8f0' }} />
                <Bar dataKey="count" name="Findings" fill="#6366f1" radius={[0, 4, 4, 0]} barSize={16} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        {/* Filters — only rendered when there are measured rows to filter. */}
        {gdState === 'rows' && (
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500">Severity:</span>
              <select
                aria-label="Filter findings by severity"
                value={severityFilter}
                onChange={e => setSeverityFilter(e.target.value)}
                className="text-xs border border-slate-200 rounded px-2 py-1"
              >
                <option value="all">All</option>
                {severities.map(s => (
                  <option key={s.severity} value={s.severity}>
                    {s.severity} ({s.count})
                  </option>
                ))}
                {severityUnknown > 0 && (
                  <option value={NO_SEVERITY_FILTER}>NO SEVERITY ({severityUnknown})</option>
                )}
              </select>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500">Category:</span>
              <select
                aria-label="Filter findings by AI threat category"
                value={categoryFilter}
                onChange={e => setCategoryFilter(e.target.value)}
                className="text-xs border border-slate-200 rounded px-2 py-1"
              >
                <option value="all">All</option>
                {(gd?.by_category ?? []).filter(c => c.count > 0).map(c => (
                  <option key={c.category} value={c.category}>
                    {categoryLabel(c.category)} ({c.count})
                  </option>
                ))}
              </select>
            </div>
            <div className="flex-1" />
            <span className="text-xs text-slate-500">
              {filteredFindings.length} of {gd?.total ?? 0} findings
            </span>
            <LiveDataBadge
              source="GuardDuty AI findings"
              detail="Every row below is a GuardDuty finding. No risk score, chain context or acknowledgement state is shown, because none of the three is measured."
            />
          </div>
        )}

        {/* Feed */}
        {gdState === 'loading' ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm px-4 py-10 text-center text-xs text-slate-400">
            Reading GuardDuty AI findings…
          </div>
        ) : gdState !== 'rows' ? (
          <ReadStateNotice
            state={gdState}
            measuredCopy="No AI-related GuardDuty finding in the scanned set. GuardDuty answered — this is a measured zero over the findings it examined."
            note={gdNote}
          />
        ) : filteredFindings.length === 0 ? (
          <div className="text-center py-12 text-slate-500">
            <Icon name="funnel" className="w-10 h-10 mx-auto mb-3 text-slate-300" />
            <div className="text-sm font-medium">No finding matches your filters</div>
            <div className="text-xs">
              {gd?.total ?? 0} AI-related finding{(gd?.total ?? 0) === 1 ? '' : 's'} were measured.
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredFindings.map(f => <FindingCard key={f.id} finding={f} />)}
          </div>
        )}
      </section>

      {/* Alert Threshold Framework — a DEFINITION, not data. The score bands and response
          actions are AVA's own policy; nothing on this page is scored against them, because
          GuardDuty reports a severity band rather than a 0-100 score. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex flex-wrap items-center gap-2 mb-1">
          <div className="text-sm font-semibold text-slate-900">Alert Threshold Framework</div>
          <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200">
            Framework definition
          </span>
        </div>
        <p className="text-[11px] text-slate-500 mb-3">
          AVA's intended response bands for a 0-100 agent risk score. This is policy, not a
          measurement — no live source on this page emits a 0-100 score, so no number above is
          graded against these bands.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
          {([
            { sev: 'CRITICAL' as const, iconClass: 'text-red-800', textClass: 'text-red-800' },
            { sev: 'HIGH' as const, iconClass: 'text-orange-700', textClass: 'text-orange-700' },
            { sev: 'MEDIUM' as const, iconClass: 'text-amber-700', textClass: 'text-amber-700' },
            { sev: 'LOW' as const, iconClass: 'text-emerald-700', textClass: 'text-emerald-700' },
            { sev: 'INFO' as const, iconClass: 'text-slate-600', textClass: 'text-slate-600' },
          ]).map(({ sev, iconClass, textClass }) => {
            const config = ALERT_THRESHOLDS[sev];
            return (
              <div key={sev} className={`p-3 rounded-lg ${config.bgColor}`}>
                <div className="flex items-center gap-2 mb-1">
                  <Icon name={SEVERITY_ICONS[sev]} className={`w-4 h-4 ${iconClass}`} />
                  <span className={`text-xs font-semibold ${textClass}`}>{sev}</span>
                </div>
                <div className="text-[10px] text-slate-600 mb-1">Score: {config.min}-{config.max}</div>
                <div className="text-[9px] text-slate-500">{config.action}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Agentic Risk Summary — the authored internal risk register. Badged: its residual
          scores are assessment judgements recorded by hand, not readings. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <div className="text-sm font-semibold text-slate-900">OWASP Agentic AI Threats — Coverage</div>
          <MockDataBadge integration="Authored risk register. The residual scores and blast-radius figures below are recorded assessment judgements, not measurements of this account." />
        </div>
        <p className="text-[11px] text-slate-500 mb-3">
          {AGENTIC_RISKS.length} registered agentic risks, showing the first 6. Colour reflects
          the recorded residual score, not a live signal.
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {AGENTIC_RISKS.slice(0, 6).map(risk => {
            const severity = getAlertSeverity(risk.residualScore * 4);
            const threshold = ALERT_THRESHOLDS[severity];
            return (
              <div key={risk.id} className="flex items-center justify-between p-2 rounded bg-slate-50">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: threshold.color }} />
                  <span className="text-xs text-slate-700 truncate max-w-[200px]" title={risk.title}>{risk.title}</span>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <span className="text-[10px] text-slate-500">{risk.category}</span>
                  {risk.chainRisk && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600" title="Authored blast-radius estimate">
                      BR: {risk.chainRisk.blastRadius}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

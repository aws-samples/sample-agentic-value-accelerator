/**
 * InvestigationQueue — what this account has actually detected about its AI estate,
 * plus an explicit statement that case management is not configured.
 *
 * ## What this file used to be, and why it was replaced
 *
 * It shipped six hand-written `InvestigationCase` records — a medical-advice content
 * breach, an unredacted-SSN leak, a fair-lending disparity, a market-data access
 * violation — each with its own timeline, evidence list, named assignees and a signed
 * resolution. None of it happened. They were persisted through `usePersistedState`, so
 * clicking "Resolve Case" wrote a real `new Date()` into a fabricated timeline and the
 * result survived a reload, which is how a demo fixture came to look like an audit
 * trail. A reader could not tell the difference, and on a GRC surface that is the whole
 * ballgame.
 *
 * Two clocks made it worse: the SLA countdown was measured against a frozen
 * `FIXTURE_TODAY = '2026-08-11'` while every write stamped the wall clock, so one case
 * timeline ran on two different calendars.
 *
 * ## What it is now
 *
 * The READ half is measured, from two sources that each carry their own honest-degrade
 * triple (`live` / `source` / `note`):
 *
 *   1. `guardDutyAIApi.findings()` — GuardDuty AI-Protection findings. These are real
 *      detections, so they are the only rows on this page allowed to be called *findings*
 *      and the only rows allowed to carry a severity band. Account ids and ARNs are masked
 *      server-side.
 *
 *      A finding's `severity` is nonetheless `number | null`-shaped (`GuardDutyAISeverity |
 *      null`): GuardDuty does not always declare a `Severity` member, and the backend used
 *      to default the absent member to `0.0`, which bands to `LOW` — the mildest real
 *      verdict, invented, in the reassuring direction. Such a finding is now rendered with
 *      an explicit "No severity" chip in neutral slate, sorts LAST rather than first, is
 *      excluded from the Critical+High count, and is disclosed as its own line under the
 *      severity split via the payload's `severity_unknown`. `confidence` is nullable for
 *      the same reason (the old default was a literal `50`).
 *   2. `governInvocationSafetyApi.invocations()` — per-invocation Bedrock metadata. Rows
 *      whose `guardrail_intervened` is true are rendered as **candidate cases
 *      (measured)**. A guardrail intervention is a control working, not a confirmed
 *      incident, so it is never called a finding and never gets banded into a severity —
 *      nothing in the payload supports one.
 *
 * The WRITE half is gone, deliberately. There is no case store on this account: no
 * table holds an investigation record, so there is nothing to assign, no status to
 * transition, no note to append and no resolution to sign. Rather than persist those
 * gestures into localStorage and call it a workflow, case creation is named as
 * not-configured and the panel says what would have to exist.
 *
 * Consequences that follow from having no case store, spelled out because each one used
 * to render as a confident number:
 *   - Average time to resolution is `null`, not `0`. The old code divided by
 *     `resolvedCases.length` and fell back to `0`, printing "0d" — which reads as
 *     *instant resolution*, the best possible number, for a quantity nobody measured.
 *   - SLA breaches, open-case counts and the 30-day opened/closed deltas are `null` for
 *     the same reason. A nullable metric renders as the shared em dash under a
 *     "Not measured" chip, in `muted`, never in a success or alarm colour.
 *
 * Rendered in two places, both of which must keep working: as the `investigations` tab
 * of `OperationsLanding` (`embedded`), and standalone via `GovernPageLayout`.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import GovernPageLayout from './GovernPageLayout';
import { LiveDataBadge, PendingDataBadge } from './DataSourceIndicator';
import { NOT_MEASURED, KpiSource, NotMeasuredChip, type KpiSourceProps } from './KpiProvenance';
import StatCard, { MiniStatCard, type StatCardVariant } from './StatCard';
import { FloorCountBadge } from './RegionCoverageBadge';
import LiveHeader from './LiveHeader';
import { Icon, type IconName } from './icons';
import { rowButtonProps } from './a11y';
import { usePollingKey } from './usePollingKey';
import ExportReportButton from '../ExportReportButton';
// Real identity. `core/rbac.py:88` reads the `x-user-email` header that the API client
// interceptor attaches, and `/users/me` resolves the same principal — so this is the
// account the backend already authorized, not a demo literal. The previous
// `CURRENT_USER = 'sarah.chen@example.com'` named a person who does not exist and drove
// the "My Cases" tab filter, i.e. the page's primary view was keyed off a fiction.
import { useUser } from '../../contexts/UserContext';
import type { ReportBlock, ReportDefinition, TableCell, Tone } from '../../lib/pdf';
import {
  guardDutyAIApi,
  governInvocationSafetyApi,
  type AwsInvocationRecord,
  type AwsInvocationRecordsResponse,
  type GuardDutyAIFinding,
  type GuardDutyAIFindingsResponse,
  type GuardDutyAISeverity,
} from '../../api/client';

// ─────────────────────────── Constants ───────────────────────────

const WINDOW_DAYS = 7;
const INVOCATION_LIMIT = 100;
const FINDINGS_LIMIT = 50;

/**
 * Empty-state copy. Both stores on this account are routinely empty, so these strings
 * are the surface most readers will actually see — they have to name the source and the
 * window rather than shrug.
 */
const EMPTY_FINDINGS = 'GuardDuty reported no AI-related findings in this window.';
const EMPTY_INTERVENTIONS = 'No guardrail intervention in the selected window.';

/**
 * Severity bands exist ONLY for GuardDuty findings, which arrive with a severity GuardDuty
 * itself assigned. There is deliberately no equivalent map for guardrail interventions.
 */
const SEVERITY_CONFIG: Record<GuardDutyAISeverity, { label: string; chip: string; tone: Tone }> = {
  CRITICAL: { label: 'Critical', chip: 'bg-red-100 text-red-700 border-red-200', tone: 'negative' },
  HIGH: { label: 'High', chip: 'bg-orange-100 text-orange-700 border-orange-200', tone: 'negative' },
  MEDIUM: { label: 'Medium', chip: 'bg-amber-100 text-amber-700 border-amber-200', tone: 'warning' },
  LOW: { label: 'Low', chip: 'bg-slate-100 text-slate-600 border-slate-200', tone: 'info' },
};

const SEVERITY_ORDER: GuardDutyAISeverity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

/**
 * `finding.severity` is `null` when GuardDuty returned the finding with no `Severity`
 * member. That is NOT a fifth band and must never be rendered as one.
 *
 * The backend used to default the absent member to `0.0`, which maps to `LOW` — so a
 * finding nobody had scored showed up as the mildest real verdict, in the reassuring
 * direction. The fix is the same shape as the one already applied to `confidence` further
 * down this file: say the value is absent, say who did not supply it, and give it neutral
 * slate rather than any band colour.
 *
 * The chip is deliberately dashed and white-backed: `LOW` already owns solid `slate-100`,
 * and an unbanded finding that looks like a Low finding is the defect wearing a new hat.
 */
const NO_SEVERITY_LABEL = 'No severity';
const NO_SEVERITY_CHIP = 'bg-white text-slate-500 border-slate-300 border-dashed';
const NO_SEVERITY_NOTE =
  'GuardDuty returned this finding with no severity, so it carries no band. It is still counted in the finding total.';

/** The filter value for "show me only the findings GuardDuty did not band". */
const NO_SEVERITY_FILTER = '__none__';

/** Chip label for a severity, naming the absence when there is no label to show. */
function severityLabel(severity: GuardDutyAISeverity | null): string {
  if (severity == null) return NO_SEVERITY_LABEL;
  return SEVERITY_CONFIG[severity]?.label ?? severity;
}

/** Chip classes for a severity. Neutral slate when GuardDuty assigned none. */
function severityChip(severity: GuardDutyAISeverity | null): string {
  if (severity == null) return NO_SEVERITY_CHIP;
  return SEVERITY_CONFIG[severity]?.chip ?? 'bg-slate-100 text-slate-600 border-slate-200';
}

/**
 * Sort rank. `SEVERITY_ORDER.indexOf(null)` is `-1`, which would sort an unbanded finding
 * ABOVE Critical — ranking a finding nobody scored as the most severe thing on the page,
 * the exact inverse of honest. An absent label therefore ranks strictly last, and a band
 * the backend adds later ranks after the four known ones but before the unbanded rows.
 */
function severityRank(severity: GuardDutyAISeverity | null): number {
  if (severity == null) return SEVERITY_ORDER.length + 1;
  const i = SEVERITY_ORDER.indexOf(severity);
  return i === -1 ? SEVERITY_ORDER.length : i;
}

const CATEGORY_CONFIG: Record<GuardDutyAIFinding['ai_category'], { label: string; icon: IconName }> = {
  prompt_injection: { label: 'Prompt injection', icon: 'chat-bubble' },
  data_exfiltration: { label: 'Data exfiltration', icon: 'arrow-top-right-on-square' },
  model_abuse: { label: 'Model abuse', icon: 'cpu-chip' },
  credential_access: { label: 'Credential access', icon: 'key' },
  unauthorized_access: { label: 'Unauthorized access', icon: 'lock-closed' },
  anomalous_behavior: { label: 'Anomalous behavior', icon: 'signal' },
};

/** A category the backend adds later must not crash the row or silently read as another. */
function categoryOf(finding: GuardDutyAIFinding): { label: string; icon: IconName } {
  return CATEGORY_CONFIG[finding.ai_category] ?? { label: finding.ai_category, icon: 'folder' };
}

// ─────────────────────────── Formatting helpers ───────────────────────────

/**
 * Logs Insights hands back `2026-09-20 11:42:00.000` (space-separated, no zone) while
 * GuardDuty hands back real ISO-8601. Normalise both, and return the raw string rather
 * than "Invalid Date" if neither parses.
 *
 * Deliberately a local copy: the equivalent in `LivePromptTelemetry.tsx` is
 * module-private and that file belongs to another owner right now.
 */
function formatTimestamp(ts?: string | null): string {
  if (!ts) return NOT_MEASURED;
  const iso = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}${ts.endsWith('Z') ? '' : 'Z'}`;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return ts;
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Collapse an (already server-shortened) model id to its readable family segment. */
function shortModel(modelId?: string | null): string {
  if (!modelId) return NOT_MEASURED;
  return modelId.split('.').pop()?.split('-').slice(0, 3).join('-') || modelId;
}

function formatInt(n?: number | null): string {
  return typeof n === 'number' ? n.toLocaleString() : NOT_MEASURED;
}

/**
 * The only place this file turns a `number | null` into a colour.
 *
 * `null <= 30` is `true` in JS and `null > 0` is `false`, so a nullable metric that
 * reaches a threshold comparison silently picks a band. Unmeasured therefore short-
 * circuits to `muted` before any comparison happens. A *measured* zero lands on
 * `default` (neutral slate), never `success`: emerald on a count with no denominator
 * is the failure this whole module exists to stop.
 */
function countVariant(value: number | null, whenPositive: StatCardVariant): StatCardVariant {
  if (typeof value !== 'number') return 'muted';
  return value > 0 ? whenPositive : 'default';
}

/** Renders a count only when it IS a number — `typeof`, never truthiness. */
function Measured({ value }: { value: number | null }) {
  return <>{typeof value === 'number' ? value.toLocaleString() : NOT_MEASURED}</>;
}

/**
 * `KpiSource` plus an in-flight state.
 *
 * Without this, the first paint of every tile takes KpiSource's `!live` branch and
 * flashes a Demo badge over an em dash — claiming seeded data for the second before the
 * fetch resolves. "Still reading" is a third thing from "not live" and gets the shared
 * PendingDataBadge.
 */
function Provenance({ loading, ...rest }: KpiSourceProps & { loading: boolean }) {
  if (loading) {
    return (
      <span className="flex flex-col gap-0.5">
        <span>{rest.sub}</span>
        <span className="inline-flex"><PendingDataBadge api={rest.need} /></span>
      </span>
    );
  }
  return <KpiSource {...rest} />;
}

/** Source badge that distinguishes in-flight from answered-but-not-live. */
function SourceBadge({ loading, live, source }: { loading: boolean; live: boolean; source: string }) {
  if (loading) return <PendingDataBadge api={source} />;
  // `live` is the payload's own flag. A false here renders the Demo badge by design.
  return <LiveDataBadge source={source} live={live} />;
}

// ─────────────────────────── Data hooks ───────────────────────────

interface SourceState<T> {
  data: T | null;
  loading: boolean;
  /** Transport failure. Distinct from a payload that answered with `live: false`. */
  failed: boolean;
}

/**
 * GuardDuty AI-Protection findings.
 *
 * Calls `guardDutyAIApi` directly rather than going through `useGuardDutyAIFindings`:
 * that hook substitutes six hand-written MOCK_FINDINGS on any transport error. It does
 * set `live: false`, so the badge stays honest, but six fabricated rows still render in
 * the table — exactly the failure mode this rewrite removes. A transport error here
 * yields no rows at all.
 */
function useFindings(limit: number, pollKey: number): SourceState<GuardDutyAIFindingsResponse> {
  const [state, setState] = useState<SourceState<GuardDutyAIFindingsResponse>>({
    data: null,
    loading: true,
    failed: false,
  });

  useEffect(() => {
    let cancelled = false;
    guardDutyAIApi
      .findings(limit)
      .then(d => { if (!cancelled) setState({ data: d, loading: false, failed: false }); })
      .catch(() => { if (!cancelled) setState({ data: null, loading: false, failed: true }); });
    return () => { cancelled = true; };
  }, [limit, pollKey]);

  return state;
}

/** Per-invocation Bedrock metadata. Never prompt or completion content, by backend design. */
function useInvocations(days: number, limit: number, pollKey: number): SourceState<AwsInvocationRecordsResponse> {
  const [state, setState] = useState<SourceState<AwsInvocationRecordsResponse>>({
    data: null,
    loading: true,
    failed: false,
  });

  useEffect(() => {
    let cancelled = false;
    governInvocationSafetyApi
      .invocations(days, limit)
      .then(d => { if (!cancelled) setState({ data: d, loading: false, failed: false }); })
      .catch(() => { if (!cancelled) setState({ data: null, loading: false, failed: true }); });
    return () => { cancelled = true; };
  }, [days, limit, pollKey]);

  return state;
}

// ─────────────────────────── PDF report adapters ───────────────────────────

/** `default` is the neutral tone: an unbanded finding gets no verdict colour in the PDF either. */
function severityTone(severity: GuardDutyAISeverity | null): Tone {
  if (severity == null) return 'default';
  return SEVERITY_CONFIG[severity]?.tone ?? 'default';
}

/**
 * One GuardDuty finding as a PDF. Every field comes off the payload; anything the payload
 * does not carry is printed as the shared em dash rather than omitted, so a regulator
 * reading the export can see which attributes GuardDuty did not supply.
 */
function findingReport(finding: GuardDutyAIFinding, exportedBy: string): ReportDefinition {
  const category = categoryOf(finding);
  return {
    meta: {
      recordType: 'GuardDuty AI finding',
      title: finding.title,
      subtitle: finding.type,
      status: severityLabel(finding.severity),
      statusTone: severityTone(finding.severity),
      fields: [
        { label: 'Finding ID', value: finding.id },
        { label: 'AI category', value: category.label },
        { label: 'Severity', value: finding.severity ?? NOT_MEASURED },
        { label: 'Confidence', value: typeof finding.confidence === 'number' ? String(finding.confidence) : NOT_MEASURED },
        { label: 'Region', value: finding.region || NOT_MEASURED },
        { label: 'Service', value: finding.service || NOT_MEASURED },
        { label: 'Exported by', value: exportedBy },
      ],
    },
    fileName: `GuardDuty_AI_Finding_${finding.id}`,
    blocks: [
      { kind: 'heading', text: 'Description' },
      { kind: 'paragraph', text: finding.description || 'GuardDuty supplied no description for this finding.' },
      { kind: 'heading', text: 'Detection record' },
      {
        kind: 'keyValues',
        rows: [
          { label: 'Resource type', value: finding.resource_type || NOT_MEASURED },
          { label: 'Resource', value: finding.resource_id || NOT_MEASURED },
          { label: 'First seen', value: formatTimestamp(finding.created_at) },
          { label: 'Last updated', value: formatTimestamp(finding.updated_at) },
          { label: 'Account', value: finding.account_id || NOT_MEASURED },
          { label: 'Source', value: 'Amazon GuardDuty (guardduty:GetFindings)' },
        ],
      },
      { kind: 'divider' },
      { kind: 'heading', text: 'What this report does not contain' },
      {
        kind: 'paragraph',
        muted: true,
        text:
          (finding.severity == null ? `${NO_SEVERITY_NOTE} It is not banded as Low, Medium, High or Critical. ` : '') +
          'No case record, assignee, investigation timeline, evidence manifest or signed resolution is ' +
          'included, because no case store is provisioned for this account. This export is the detection ' +
          'as GuardDuty reported it, and nothing more.',
      },
    ],
  };
}

interface QueueReportInput {
  findingsLive: boolean;
  findings: GuardDutyAIFinding[];
  findingsNote?: string | null;
  /**
   * `by_severity` sums to `total - severity_unknown`, so an export that prints only the
   * bands drops rows without saying so. Carried here to be stated in the table caption.
   */
  severityUnknown: number;
  interventionsLive: boolean;
  interventions: AwsInvocationRecord[];
  invocationsExamined: number | null;
  invocationsNote?: string | null;
  exportedBy: string;
}

/**
 * The queue-level compliance export. Only measured rows go in; a source that is not live
 * contributes its `note` as a paragraph instead of an empty table, so the absence is
 * stated rather than implied by a blank page.
 */
function queueReport(input: QueueReportInput): ReportDefinition {
  const {
    findingsLive, findings, findingsNote, severityUnknown,
    interventionsLive, interventions, invocationsExamined, invocationsNote,
    exportedBy,
  } = input;

  const blocks: ReportBlock[] = [
    {
      kind: 'kpis',
      columns: 3,
      items: [
        {
          label: 'AI findings',
          value: findingsLive ? String(findings.length) : NOT_MEASURED,
          tone: findingsLive && findings.length > 0 ? 'negative' : 'default',
          hint: findingsLive ? `GuardDuty, ${FINDINGS_LIMIT} scanned` : 'GuardDuty did not answer',
        },
        {
          label: 'Candidate cases',
          value: interventionsLive ? String(interventions.length) : NOT_MEASURED,
          tone: interventionsLive && interventions.length > 0 ? 'warning' : 'default',
          hint: interventionsLive
            ? `guardrail interventions in ${typeof invocationsExamined === 'number' ? invocationsExamined : 0} invocations examined`
            : 'model-invocation logging not collected',
        },
        {
          label: 'Mean time to resolution',
          value: NOT_MEASURED,
          tone: 'default',
          hint: 'no case store — no resolution timestamps exist',
        },
      ],
    },
    { kind: 'heading', text: `GuardDuty AI findings (${WINDOW_DAYS}d view)` },
  ];

  if (findingsLive && findings.length > 0) {
    blocks.push({
      kind: 'table',
      columns: [
        { header: 'Severity' },
        { header: 'Finding' },
        { header: 'Category' },
        { header: 'Resource' },
        { header: 'Last updated' },
      ],
      rows: findings.map<TableCell[]>(f => [
        // `bold` only for a real band: an absent severity is not emphasis-worthy, it is
        // an absence, and bolding it would read as a verdict.
        { text: severityLabel(f.severity), tone: severityTone(f.severity), bold: f.severity != null },
        f.title,
        categoryOf(f).label,
        f.resource_id || NOT_MEASURED,
        formatTimestamp(f.updated_at),
      ]),
      caption:
        'Severity as assigned by GuardDuty. Account identifiers and ARNs are masked at the API boundary.' +
        (severityUnknown > 0
          ? ` ${severityUnknown} of these ${findings.length} findings declared no severity and are listed as "${NO_SEVERITY_LABEL}" — they are not banded, and are excluded from any severity split in this report.`
          : ''),
    });
  } else {
    blocks.push({
      kind: 'paragraph',
      muted: true,
      text: findingsLive ? EMPTY_FINDINGS : (findingsNote || 'GuardDuty findings could not be read for this account.'),
    });
  }

  blocks.push({ kind: 'heading', text: 'Candidate cases (measured guardrail interventions)' });
  blocks.push({
    kind: 'paragraph',
    muted: true,
    text:
      'A guardrail intervention is a control that fired. It is a candidate for investigation, not a ' +
      'confirmed incident, and it carries no severity — the invocation log records the stop reason and ' +
      'token counts, nothing that would support a severity band.',
  });

  if (interventionsLive && interventions.length > 0) {
    blocks.push({
      kind: 'table',
      columns: [
        { header: 'Time' },
        { header: 'Model' },
        { header: 'Operation' },
        { header: 'Stop reason' },
        { header: 'In tokens', align: 'right' },
        { header: 'Out tokens', align: 'right' },
      ],
      rows: interventions.map<TableCell[]>(r => [
        formatTimestamp(r.timestamp),
        shortModel(r.model_id),
        r.operation || NOT_MEASURED,
        r.stop_reason || NOT_MEASURED,
        formatInt(r.input_tokens),
        formatInt(r.output_tokens),
      ]),
      caption: 'Metadata only — prompt and completion content are never requested by the backend.',
    });
  } else {
    blocks.push({
      kind: 'paragraph',
      muted: true,
      text: interventionsLive
        ? EMPTY_INTERVENTIONS
        : (invocationsNote || 'Bedrock model-invocation logging is not collected, so interventions are unknown.'),
    });
  }

  blocks.push({ kind: 'divider' });
  blocks.push({ kind: 'heading', text: 'Scope of this export' });
  blocks.push({
    kind: 'paragraph',
    muted: true,
    text:
      'Case management is not configured for this account: no store holds investigation records, so this ' +
      'export contains no assignees, SLA clocks, investigation timelines or resolutions. Counts are for the ' +
      `${WINDOW_DAYS}-day window and are a floor where a scan limit was reached.`,
  });

  return {
    meta: {
      recordType: 'AI investigation queue',
      title: 'AI investigation queue summary',
      subtitle: `${WINDOW_DAYS}-day window · GuardDuty AI Protection + Bedrock invocation logs`,
      fields: [
        { label: 'Window', value: `${WINDOW_DAYS} days` },
        { label: 'GuardDuty', value: findingsLive ? 'measured' : 'not measured' },
        { label: 'Invocation logs', value: interventionsLive ? 'measured' : 'not collected' },
        { label: 'Exported by', value: exportedBy },
      ],
    },
    fileName: 'AI_Investigation_Queue_Summary',
    blocks,
  };
}

// ─────────────────────────── Component ───────────────────────────

type QueueTab = 'findings' | 'candidates' | 'metrics';

interface Props {
  /**
   * When true, render without the standalone GovernPageLayout header. Used when
   * InvestigationQueue is embedded as a tab inside the OperationsLanding hub
   * (which provides its own header). Defaults to false to preserve the
   * standalone page behavior.
   */
  embedded?: boolean;
}

export default function InvestigationQueue({ embedded = false }: Props) {
  const pollKey = usePollingKey(60_000);
  const findingsState = useFindings(FINDINGS_LIMIT, pollKey);
  const invocationsState = useInvocations(WINDOW_DAYS, INVOCATION_LIMIT, pollKey);

  const [activeTab, setActiveTab] = useState<QueueTab>('findings');
  const [selectedFindingId, setSelectedFindingId] = useState<string | null>(null);
  const [selectedCandidateKey, setSelectedCandidateKey] = useState<string | null>(null);
  // `NO_SEVERITY_FILTER` is a third case, not a fifth band: it selects the findings
  // GuardDuty returned with no `Severity` at all, so a reader can actually see them
  // instead of watching them disappear under every band filter with no explanation.
  const [filterSeverity, setFilterSeverity] = useState<GuardDutyAISeverity | 'all' | typeof NO_SEVERITY_FILTER>('all');
  const [filterCategory, setFilterCategory] = useState<GuardDutyAIFinding['ai_category'] | 'all'>('all');

  // `/users/me` returns the literal 'unknown' when it could not establish an identity at
  // all. Treated here as NO actor rather than as a name, so nothing gets attributed to a
  // principal the backend never authorized.
  const { user } = useUser();
  const analyst = user?.email && user.email !== 'unknown' ? user.email : null;

  // ── Honesty gates. Each source is judged on its OWN payload flags, never on request
  //    success and never on an OR across the two. ──
  const findingsPayload = findingsState.data;
  const findingsLive = findingsPayload?.live === true;

  const invPayload = invocationsState.data;
  /**
   * `source`/`note` FIRST. The service returns `source: 'logging-disabled'` with
   * `logging_enabled: false` when Bedrock model-invocation logging was never turned on.
   * In that state the honest answer is "not collected" — an empty `records` array must
   * never be reduced to "zero interventions", which would read as a clean bill of health
   * for a control that is not being observed at all.
   */
  const invLoggingOff = invPayload != null && invPayload.logging_enabled === false;
  const invLive = invPayload?.live === true && invPayload.logging_enabled === true;

  // Memoised on the PAYLOAD, not recreated per render: a fresh `[]` every render would
  // make every downstream memo (and the selected-row lookup) churn for nothing.
  const findings = useMemo(
    () => (findingsLive ? findingsPayload?.findings ?? [] : []),
    [findingsLive, findingsPayload],
  );
  const records = useMemo(
    () => (invLive ? invPayload?.records ?? [] : []),
    [invLive, invPayload],
  );

  const interventions = useMemo(
    () => records.filter(r => r.guardrail_intervened),
    [records],
  );

  const filteredFindings = useMemo(() => {
    let result = findings;
    if (filterSeverity === NO_SEVERITY_FILTER) {
      result = result.filter(f => f.severity == null);
    } else if (filterSeverity !== 'all') {
      result = result.filter(f => f.severity === filterSeverity);
    }
    if (filterCategory !== 'all') result = result.filter(f => f.ai_category === filterCategory);
    return [...result].sort((a, b) => {
      // `severityRank`, not `SEVERITY_ORDER.indexOf`: indexOf returns -1 for a null
      // severity, which would float every unbanded finding to the top of the queue.
      const s = severityRank(a.severity) - severityRank(b.severity);
      if (s !== 0) return s;
      return (b.updated_at || '').localeCompare(a.updated_at || '');
    });
  }, [findings, filterSeverity, filterCategory]);

  // ── Nullable metrics. `null` means "nobody measured this", and every one of these was
  //    previously a confident number derived from the six fixture cases. ──
  const findingCount: number | null = findingsLive ? findings.length : null;
  /**
   * Strict equality, so a `null` severity is never counted here. An unbanded finding is
   * not Critical and is not High — the honest statement is that it is unbanded, which the
   * tile's own subtitle makes when `severityUnknownCount` is non-zero.
   */
  const criticalHighCount: number | null = findingsLive
    ? findings.filter(f => f.severity === 'CRITICAL' || f.severity === 'HIGH').length
    : null;
  /**
   * The payload's own count of unbanded findings. Preferred over recounting the `findings`
   * array because the backend owns the invariant
   * (`sum(by_severity) + severity_unknown === total`) and the array can be capped by the
   * request limit. Falls back to a recount if an older backend omits the field.
   */
  const severityUnknownCount: number = findingsLive
    ? findingsPayload?.severity_unknown ?? findings.filter(f => f.severity == null).length
    : 0;
  const interventionCount: number | null = invLive ? interventions.length : null;
  const examinedCount: number | null = invLive ? records.length : null;

  /**
   * Metrics that are functions of a case store, grouped so the single cause is stated
   * once. No table on this account holds an investigation record, so every one of them is
   * `null` — not `0`.
   *
   * `avgResolutionDays` is the specific regression this rewrite fixes: the removed code
   * computed `resolvedCases.length > 0 ? mean : 0` and rendered `${value}d`, so an account
   * with nothing resolved advertised "0d" — the best conceivable figure, printed precisely
   * because the denominator was empty. It is `number | null` now, and `null` renders as
   * the shared em dash in `muted`.
   */
  const caseStoreMetrics: {
    avgResolutionDays: number | null;
    slaBreached: number | null;
    open: number | null;
  } = { avgResolutionDays: null, slaBreached: null, open: null };
  const { avgResolutionDays, slaBreached: slaBreachedCount, open: openCaseCount } = caseStoreMetrics;

  const measuredSources = (findingsLive ? 1 : 0) + (invLive ? 1 : 0);

  const selectedFinding = selectedFindingId
    ? findings.find(f => f.id === selectedFindingId) ?? null
    : null;
  const selectedCandidate = selectedCandidateKey
    ? interventions.find(r => candidateKey(r) === selectedCandidateKey) ?? null
    : null;

  const exportedBy = analyst ?? 'unknown';
  const buildQueueReport = useCallback(
    (): ReportDefinition =>
      queueReport({
        findingsLive,
        findings,
        findingsNote: findingsPayload?.note,
        severityUnknown: severityUnknownCount,
        interventionsLive: invLive,
        interventions,
        invocationsExamined: examinedCount,
        invocationsNote: invPayload?.note,
        exportedBy,
      }),
    [findingsLive, findings, findingsPayload?.note, severityUnknownCount, invLive, interventions, examinedCount, invPayload?.note, exportedBy],
  );

  const tabs: { id: QueueTab; label: string; count: number | null }[] = [
    { id: 'findings', label: 'AI findings', count: findingCount },
    { id: 'candidates', label: 'Candidate cases', count: interventionCount },
    { id: 'metrics', label: 'Metrics', count: null },
  ];

  const anyLoading = findingsState.loading || invocationsState.loading;

  const badges = (
    <span className="inline-flex items-center gap-1.5 flex-wrap">
      {/* One badge per source, each gated on that payload's own `live`. No OR: with two
          sources, an OR would let GuardDuty's liveness vouch for invocation logging. The
          count below is the honest summary — "n of m measured" beats a single pill that
          has to pick a side. */}
      <SourceBadge loading={findingsState.loading} live={findingsLive} source="GuardDuty AI Protection" />
      <SourceBadge loading={invocationsState.loading} live={invLive} source="Bedrock invocation logs" />
      {!anyLoading && (
        <span className="text-[9px] text-slate-400">{measuredSources} of 2 sources measured</span>
      )}
    </span>
  );

  const body = (
    <>
      <LiveHeader
        live={measuredSources === 2}
        label={
          anyLoading
            ? 'Reading GuardDuty and the Bedrock invocation log…'
            : measuredSources === 2
              ? 'Live · AI threat detections and guardrail interventions'
              : `${measuredSources} of 2 sources measured`
        }
        caption={`GuardDuty AI Protection + Bedrock invocation logs · ${WINDOW_DAYS}d window`}
        autoRefresh
        right={
          <ExportReportButton
            getDefinition={buildQueueReport}
            label="Export queue PDF"
            variant="subtle"
            title="Download the measured findings and candidate cases as a PDF"
          />
        }
      />

      {/* KPI row — literal grid classes. StatCardGrid interpolates `grid-cols-${n}`,
          which Tailwind cannot see at build time, so it ships an unstyled grid. */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 mb-6">
        <StatCard
          label="AI findings"
          value={<Measured value={findingCount} />}
          variant={countVariant(findingCount, 'danger')}
          sub={
            <Provenance
              loading={findingsState.loading}
              live={findingsLive}
              measured={typeof findingCount === 'number'}
              sub={`GuardDuty, top ${FINDINGS_LIMIT} scanned`}
              need="GuardDuty AI Protection (guardduty:ListFindings/GetFindings)"
              unmeasured={findingsPayload?.note ?? 'GuardDuty did not answer for this account.'}
            />
          }
        />
        <StatCard
          label="Critical + High"
          value={<Measured value={criticalHighCount} />}
          variant={countVariant(criticalHighCount, 'danger')}
          sub={
            <Provenance
              loading={findingsState.loading}
              live={findingsLive}
              measured={typeof criticalHighCount === 'number'}
              sub={
                // The denominator includes findings that can never reach the numerator, so
                // when any exist the subtitle says how many rather than leaving a reader to
                // assume the remainder is Medium or Low.
                typeof findingCount === 'number'
                  ? severityUnknownCount > 0
                    ? `of ${findingCount} findings, ${severityUnknownCount} unbanded by GuardDuty`
                    : `of ${findingCount} findings`
                  : 'of an unknown total'
              }
              need="GuardDuty AI Protection"
              unmeasured="No finding list was returned, so no severity split exists."
            />
          }
        />
        <StatCard
          label="Candidate cases"
          value={<Measured value={interventionCount} />}
          variant={countVariant(interventionCount, 'warning')}
          sub={
            <Provenance
              loading={invocationsState.loading}
              live={invLive}
              measured={typeof interventionCount === 'number'}
              sub={
                typeof examinedCount === 'number'
                  ? `guardrail interventions in ${examinedCount} invocations examined`
                  : 'guardrail interventions'
              }
              need="Bedrock model-invocation logging"
              unmeasured={
                invLoggingOff
                  ? 'Bedrock model-invocation logging is not enabled, so interventions are not collected — not zero.'
                  : (invPayload?.note ?? 'The invocation log could not be read.')
              }
            />
          }
        />
        {/* The next three tiles pass `live` with `measured={false}` on purpose, which is the
            slate "Not measured" chip. `live={false}` would render a Demo badge, and
            KpiProvenance's own doc-comment rejects that label for exactly this case: nothing
            seeded is on screen, the value is simply absent. An unmeasured value is not good
            news and not bad news. */}
        <StatCard
          label="Open cases"
          value={<Measured value={openCaseCount} />}
          variant={countVariant(openCaseCount, 'warning')}
          sub={
            <KpiSource
              live
              measured={typeof openCaseCount === 'number'}
              sub="cases under investigation"
              need="Case management store"
              unmeasured="No case store is provisioned, so no case has a status to be open."
            />
          }
        />
        <StatCard
          label="SLA breached"
          value={<Measured value={slaBreachedCount} />}
          variant={countVariant(slaBreachedCount, 'danger')}
          sub={
            <KpiSource
              live
              measured={typeof slaBreachedCount === 'number'}
              sub="past the response clock"
              need="Case management store"
              unmeasured="An SLA needs a case opening time and a target. Neither exists without a case store."
            />
          }
        />
        <StatCard
          label="Avg resolution"
          value={typeof avgResolutionDays === 'number' ? `${avgResolutionDays}d` : NOT_MEASURED}
          variant={countVariant(avgResolutionDays, 'warning')}
          sub={
            <KpiSource
              live
              measured={typeof avgResolutionDays === 'number'}
              sub="days to close"
              need="Case management store"
              unmeasured="No case has ever been resolved here, so there is no duration to average. This used to print 0d, which reads as instant resolution."
            />
          }
        />
      </div>

      {/* What this page is, and is not */}
      <div className="mb-6 flex items-start gap-2 bg-blue-50/60 border border-blue-100 rounded-lg px-4 py-3">
        <Icon name="information-circle" className="w-4 h-4 text-blue-500 mt-0.5 flex-shrink-0" />
        <p className="text-[11px] text-blue-800 leading-relaxed max-w-4xl">
          Two measured inputs feed this queue. <strong>AI findings</strong> are GuardDuty AI-Protection
          detections, carrying the severity GuardDuty assigned. <strong>Candidate cases</strong> are Bedrock
          invocations whose guardrail intervened — a control that fired, which is a reason to look, not a
          confirmed incident, and not something the invocation log gives a severity to.
          Opening a case, assigning it, tracking an SLA against it and signing a resolution all need a case
          store, which this account does not have; those controls are withheld rather than simulated.
        </p>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 mb-4 border-b border-slate-200">
        {tabs.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
              activeTab === tab.id
                ? 'border-indigo-500 text-indigo-700'
                : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
            }`}
          >
            {tab.label}
            {/* `typeof`, not truthiness: a measured 0 is falsy and must still print as 0,
                while an unmeasured count must not print as anything. */}
            {typeof tab.count === 'number' && (
              <span className={`ml-2 text-[10px] px-1.5 py-0.5 rounded-full ${
                activeTab === tab.id ? 'bg-indigo-100 text-indigo-700' : 'bg-slate-100 text-slate-600'
              }`}>
                {tab.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {activeTab === 'metrics' ? (
        <MetricsView
          findingsLive={findingsLive}
          findingsLoading={findingsState.loading}
          findingsPayload={findingsPayload}
          findingCount={findingCount}
          interventionsLive={invLive}
          interventionsLoading={invocationsState.loading}
          interventions={interventions}
          examinedCount={examinedCount}
          invocationsNote={invPayload?.note}
          invLoggingOff={invLoggingOff}
          avgResolutionDays={avgResolutionDays}
          slaBreachedCount={slaBreachedCount}
          getQueueReport={buildQueueReport}
        />
      ) : activeTab === 'findings' ? (
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_400px] gap-5">
          <div>
            {/* Filters only make sense over a measured list; hidden otherwise so a reader
                cannot filter an absence and read the empty result as a finding of none. */}
            {findingsLive && findings.length > 0 && (
              <div className="flex items-center gap-3 mb-4 flex-wrap">
                <select
                  aria-label="Filter by severity"
                  value={filterSeverity}
                  onChange={e => setFilterSeverity(e.target.value as GuardDutyAISeverity | 'all' | typeof NO_SEVERITY_FILTER)}
                  className="px-3 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="all">All severities</option>
                  {SEVERITY_ORDER.map(s => (
                    <option key={s} value={s}>{SEVERITY_CONFIG[s].label}</option>
                  ))}
                  {/* Listed only when such findings exist, and with the count in the label,
                      so the option is itself the disclosure: without it, selecting any band
                      would hide these rows and nothing on screen would say they were there.
                      Last in the list, matching their sort position. */}
                  {severityUnknownCount > 0 && (
                    <option value={NO_SEVERITY_FILTER}>{NO_SEVERITY_LABEL} ({severityUnknownCount})</option>
                  )}
                </select>
                <select
                  aria-label="Filter by AI category"
                  value={filterCategory}
                  onChange={e => setFilterCategory(e.target.value as GuardDutyAIFinding['ai_category'] | 'all')}
                  className="px-3 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="all">All categories</option>
                  {(Object.keys(CATEGORY_CONFIG) as GuardDutyAIFinding['ai_category'][]).map(k => (
                    <option key={k} value={k}>{CATEGORY_CONFIG[k].label}</option>
                  ))}
                </select>
                <div className="flex-1" />
                <span className="text-xs text-slate-400">
                  {filteredFindings.length} of {findings.length} findings
                  {severityUnknownCount > 0 && `, ${severityUnknownCount} unbanded`}
                </span>
              </div>
            )}

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200">
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Finding</th>
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Severity</th>
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Category</th>
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Resource</th>
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Last seen</th>
                  </tr>
                </thead>
                <tbody>
                  {findingsState.loading ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-sm text-slate-400">
                        Reading GuardDuty findings…
                      </td>
                    </tr>
                  ) : !findingsLive ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8">
                        <SourceUnavailable
                          icon="shield-exclamation"
                          headline="GuardDuty findings not measured"
                          detail={
                            findingsPayload?.note ??
                            (findingsState.failed
                              ? 'The findings endpoint could not be reached, so nothing is known about AI threat detections.'
                              : 'GuardDuty did not answer for this account.')
                          }
                        />
                      </td>
                    </tr>
                  ) : filteredFindings.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8">
                        <SourceUnavailable
                          icon="shield-check"
                          headline={findings.length === 0 ? EMPTY_FINDINGS : 'No finding matches the current filters'}
                          detail={
                            findings.length === 0
                              ? 'A finding appears here when GuardDuty AI Protection detects prompt injection, credential access, data exfiltration or anomalous model use against this account.'
                              : `${findings.length} finding${findings.length === 1 ? '' : 's'} were read; none match the selected severity and category.` +
                                // A band filter necessarily excludes the unbanded rows. Said
                                // out loud, because "no match" over a filter that can never
                                // match them reads as "they are not there".
                                (severityUnknownCount > 0 && filterSeverity !== NO_SEVERITY_FILTER
                                  ? ` ${severityUnknownCount} of them declared no severity at all, so no severity band selects them — choose "${NO_SEVERITY_LABEL}" to see those.`
                                  : '')
                          }
                        />
                      </td>
                    </tr>
                  ) : (
                    filteredFindings.map(f => {
                      const isSelected = selectedFindingId === f.id;
                      const category = categoryOf(f);
                      return (
                        <tr
                          key={f.id}
                          {...rowButtonProps(
                            () => setSelectedFindingId(isSelected ? null : f.id),
                            `View finding ${f.id}`,
                          )}
                          className={`border-b border-slate-100 cursor-pointer transition-colors focus:outline-none focus:bg-indigo-50/50 ${
                            isSelected ? 'bg-indigo-50' : 'hover:bg-slate-50'
                          }`}
                        >
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2 mb-1">
                              <span className="font-mono text-[10px] text-slate-400 truncate max-w-[140px]" title={f.id}>{f.id}</span>
                              <Icon name={category.icon} className="w-3.5 h-3.5 text-slate-400" />
                            </div>
                            <div className="text-sm font-medium text-slate-900 line-clamp-1">{f.title}</div>
                          </td>
                          <td className="px-4 py-3">
                            {/* An unbanded finding gets the dashed neutral chip and a
                                tooltip naming who did not supply the severity — never an
                                invented band. */}
                            <span
                              className={`text-[10px] font-semibold px-2 py-1 rounded border ${severityChip(f.severity)}`}
                              title={f.severity == null ? NO_SEVERITY_NOTE : undefined}
                            >
                              {severityLabel(f.severity)}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-sm text-slate-600">{category.label}</td>
                          <td className="px-4 py-3 text-sm text-slate-600 max-w-[160px] truncate" title={f.resource_id}>
                            {f.resource_id || NOT_MEASURED}
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">
                            {formatTimestamp(f.updated_at)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {selectedFinding ? (
            <FindingDetailPanel
              finding={selectedFinding}
              exportedBy={exportedBy}
              onClose={() => setSelectedFindingId(null)}
            />
          ) : (
            <EmptyDetailPanel
              icon="shield-exclamation"
              copy="Select a finding to see the detection record"
            />
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_400px] gap-5">
          <div>
            <div className="flex items-center gap-2 mb-3 flex-wrap">
              <Icon name="table-cells" className="w-4 h-4 text-slate-400" />
              <span className="text-[11px] font-semibold text-slate-700">Candidate cases (measured)</span>
              <SourceBadge loading={invocationsState.loading} live={invLive} source="Bedrock invocation logs" />
              {invLive && (
                <FloorCountBadge
                  truncated={invPayload?.truncated}
                  scanned={invPayload?.count}
                  noun="invocations"
                />
              )}
              {typeof examinedCount === 'number' && (
                <span className="text-[9px] text-slate-400">
                  {examinedCount} invocations examined, latest first
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 mb-3 text-[10px] text-slate-400">
              <Icon name="shield-check" className="w-3 h-3 flex-shrink-0" />
              <span>Metadata only — prompt and response content are never surfaced.</span>
            </div>

            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200">
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Time</th>
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Model</th>
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Operation</th>
                    <th scope="col" className="text-left text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Stop reason</th>
                    {/* Deliberately no Severity column. Nothing in an invocation record
                        supports a severity, and inventing a band would turn a control
                        that worked into a graded incident. */}
                    <th scope="col" className="text-right text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">In tokens</th>
                    <th scope="col" className="text-right text-[10px] font-semibold text-slate-500 uppercase px-4 py-3">Out tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {invocationsState.loading ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-sm text-slate-400">
                        Reading invocation log…
                      </td>
                    </tr>
                  ) : !invLive ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8">
                        <SourceUnavailable
                          icon="exclamation-circle"
                          headline={invLoggingOff ? 'Guardrail interventions not collected' : 'Invocation log not measured'}
                          detail={
                            invPayload?.note ??
                            (invocationsState.failed
                              ? 'The per-invocation endpoint could not be reached, so interventions are unknown for this window.'
                              : 'Bedrock model-invocation logging is not collected, so interventions are unknown — not zero.')
                          }
                        />
                      </td>
                    </tr>
                  ) : interventions.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8">
                        <SourceUnavailable
                          icon="shield-check"
                          headline={EMPTY_INTERVENTIONS}
                          detail={`The invocation log answered and ${typeof examinedCount === 'number' ? examinedCount : 0} invocation${examinedCount === 1 ? '' : 's'} were examined over ${WINDOW_DAYS} days; none stopped on a guardrail. A row appears here when a guardrail intervenes on a Bedrock call.`}
                        />
                      </td>
                    </tr>
                  ) : (
                    interventions.map(r => {
                      const key = candidateKey(r);
                      const isSelected = selectedCandidateKey === key;
                      return (
                        <tr
                          key={key}
                          {...rowButtonProps(
                            () => setSelectedCandidateKey(isSelected ? null : key),
                            `View candidate case from ${formatTimestamp(r.timestamp)}`,
                          )}
                          className={`border-b border-slate-100 cursor-pointer transition-colors focus:outline-none focus:bg-indigo-50/50 ${
                            isSelected ? 'bg-indigo-50' : 'hover:bg-slate-50'
                          }`}
                        >
                          <td className="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">{formatTimestamp(r.timestamp)}</td>
                          <td className="px-4 py-3 text-sm font-medium text-slate-800" title={r.model_id}>{shortModel(r.model_id)}</td>
                          <td className="px-4 py-3 text-sm text-slate-600">{r.operation || NOT_MEASURED}</td>
                          <td className="px-4 py-3">
                            {/* Slate, not amber-as-severity: the chip reports the stop reason
                                verbatim and grades nothing. */}
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                              {r.stop_reason || r.guardrail_action || 'guardrail_intervened'}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right text-sm text-slate-600">{formatInt(r.input_tokens)}</td>
                          <td className="px-4 py-3 text-right text-sm text-slate-600">{formatInt(r.output_tokens)}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {selectedCandidate ? (
            <CandidateDetailPanel
              record={selectedCandidate}
              windowDays={invPayload?.window_days ?? WINDOW_DAYS}
              onClose={() => setSelectedCandidateKey(null)}
            />
          ) : (
            <EmptyDetailPanel
              icon="list-bullet"
              copy="Select a candidate case to see its invocation metadata"
            />
          )}
        </div>
      )}

      {/* Case creation — explicitly not configured */}
      <CaseStoreNotConfigured analyst={analyst} />
    </>
  );

  // Embedded (Operations hub tab): render the content without the standalone page
  // header, keeping the per-source badges visible.
  if (embedded) {
    return (
      <div className="space-y-6">
        <div>{badges}</div>
        {body}
      </div>
    );
  }

  return (
    <GovernPageLayout
      title="Investigation Queue"
      description="Measured AI threat detections from GuardDuty and measured guardrail interventions from the Bedrock invocation log. Case management is not configured for this account."
      badge={badges}
      backPath="/govern/safety"
      backLabel="AI Safety"
    >
      {body}
    </GovernPageLayout>
  );
}

/**
 * Stable row key. Invocation records carry no id, and two calls can share a timestamp,
 * so the key folds in the fields that actually distinguish them. Index would have done,
 * but it breaks selection the moment a poll reorders the list.
 */
function candidateKey(r: AwsInvocationRecord): string {
  return [r.timestamp, r.model_id, r.operation ?? '', r.stop_reason ?? '', r.input_tokens ?? '', r.output_tokens ?? ''].join('|');
}

// ─────────────────────────── Shared empty / absent states ───────────────────────────

function SourceUnavailable({ icon, headline, detail }: { icon: IconName; headline: string; detail: string }) {
  return (
    <div className="text-center max-w-xl mx-auto">
      <Icon name={icon} className="w-8 h-8 mx-auto mb-2 text-slate-300" />
      <div className="text-sm font-medium text-slate-600">{headline}</div>
      <div className="text-xs text-slate-400 mt-1 leading-relaxed">{detail}</div>
    </div>
  );
}

function EmptyDetailPanel({ icon, copy }: { icon: IconName; copy: string }) {
  return (
    <div className="bg-slate-50/60 rounded-xl border border-slate-200/60 p-8 flex items-center justify-center">
      <div className="text-center">
        <Icon name={icon} className="w-12 h-12 text-slate-300 mx-auto mb-3" />
        <p className="text-sm text-slate-500">{copy}</p>
      </div>
    </div>
  );
}

// ─────────────────────────── Finding detail ───────────────────────────

function FindingDetailPanel({
  finding,
  exportedBy,
  onClose,
}: {
  finding: GuardDutyAIFinding;
  exportedBy: string;
  onClose: () => void;
}) {
  const category = categoryOf(finding);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden max-h-[calc(100vh-280px)] overflow-y-auto">
      <div className="sticky top-0 bg-white border-b border-slate-200 px-4 py-3 z-10">
        <div className="flex items-start justify-between gap-2">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1">
              <span className="font-mono text-[10px] text-slate-400 truncate" title={finding.id}>{finding.id}</span>
              <span
                className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${severityChip(finding.severity)}`}
                title={finding.severity == null ? NO_SEVERITY_NOTE : undefined}
              >
                {severityLabel(finding.severity)}
              </span>
            </div>
            <h3 className="text-sm font-semibold text-slate-900 leading-tight">{finding.title}</h3>
          </div>
          <button onClick={onClose} aria-label="Close finding detail" className="p-1 text-slate-400 hover:text-slate-600 transition-colors">
            <Icon name="x-mark" className="w-5 h-5" />
          </button>
        </div>
      </div>

      <div className="p-4 space-y-5">
        <p className="text-xs text-slate-600 leading-relaxed">
          {finding.description || 'GuardDuty supplied no description for this finding.'}
        </p>

        <div className="grid grid-cols-2 gap-3">
          <DetailCell label="GuardDuty type" value={finding.type} mono />
          <DetailCell label="AI category" value={category.label} icon={category.icon} />
          {/* Severity, same treatment as confidence below. An absent `Severity` member used
              to be defaulted to 0.0, which bands to LOW — so the mildest real verdict was
              printed for a finding nobody had scored. It is an em dash under the shared
              "Not measured" chip now, which is what it always was. */}
          <DetailCell
            label="Severity"
            value={finding.severity ?? NOT_MEASURED}
            note={finding.severity == null ? NO_SEVERITY_NOTE : undefined}
          />
          {/* GuardDuty's confidence is its own number. When absent it is absent: a 0 here
              would read as "no confidence", which is a different claim entirely. */}
          <DetailCell
            label="Confidence"
            value={typeof finding.confidence === 'number' ? String(finding.confidence) : NOT_MEASURED}
            note={typeof finding.confidence === 'number' ? undefined : 'GuardDuty did not supply a confidence for this finding.'}
          />
          <DetailCell label="Region" value={finding.region || NOT_MEASURED} />
          <DetailCell label="Resource type" value={finding.resource_type || NOT_MEASURED} />
          <DetailCell label="Service" value={finding.service || NOT_MEASURED} />
          <DetailCell label="First seen" value={formatTimestamp(finding.created_at)} />
          <DetailCell label="Last updated" value={formatTimestamp(finding.updated_at)} />
        </div>

        <div className="p-2.5 bg-slate-50 rounded-lg">
          <div className="text-[9px] text-slate-400 uppercase tracking-wide">Resource</div>
          <div className="text-[11px] font-mono text-slate-700 mt-1 break-all">{finding.resource_id || NOT_MEASURED}</div>
          {finding.account_id && (
            <div className="text-[9px] text-slate-400 mt-1">Account {finding.account_id} (masked at the API boundary)</div>
          )}
        </div>

        {/* Investigation happens in the GuardDuty console: this page has no case store to
            record an investigation into, so the only honest "investigate" action is the
            deep link GuardDuty itself supplied. Rendered only when the payload carries one. */}
        {finding.investigate_url && (
          <a
            href={finding.investigate_url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between p-3 bg-blue-50/50 rounded-lg border border-blue-100 hover:border-blue-300 transition-colors"
          >
            <div>
              <div className="text-[9px] text-blue-600 uppercase tracking-wide">Investigate</div>
              <div className="text-xs text-blue-800 mt-0.5">Open this finding in the GuardDuty console</div>
            </div>
            <Icon name="arrow-top-right-on-square" className="w-4 h-4 text-blue-500 flex-shrink-0" />
          </a>
        )}

        <div className="pt-3 border-t border-slate-200 space-y-2">
          {/* Real export. This button used to be `onClick={() => alert('Export
              functionality would generate PDF/CSV case report')}`. */}
          <ExportReportButton
            getDefinition={() => findingReport(finding, exportedBy)}
            label="Export finding PDF"
            variant="subtle"
            title="Download this GuardDuty finding as a PDF"
          />
          <div className="flex items-start gap-1.5 text-[10px] text-slate-400 leading-relaxed">
            <Icon name="information-circle" className="w-3 h-3 mt-0.5 flex-shrink-0" />
            <span>
              Assign, escalate and resolve are withheld: no case store exists to record the transition
              against, so the buttons would change nothing but the screen.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

function DetailCell({
  label,
  value,
  mono,
  icon,
  note,
}: {
  label: string;
  value: string;
  mono?: boolean;
  icon?: IconName;
  note?: string;
}) {
  return (
    <div className="p-2.5 bg-slate-50 rounded-lg">
      <div className="text-[9px] text-slate-400 uppercase tracking-wide">{label}</div>
      <div className="flex items-center gap-1.5 mt-1">
        {icon && <Icon name={icon} className="w-3.5 h-3.5 text-slate-500 flex-shrink-0" />}
        <span className={`text-xs font-medium text-slate-700 break-all ${mono ? 'font-mono text-[10px]' : ''}`}>{value}</span>
      </div>
      {note && <div className="mt-1"><NotMeasuredChip title={note} /></div>}
    </div>
  );
}

// ─────────────────────────── Candidate detail ───────────────────────────

function CandidateDetailPanel({
  record,
  windowDays,
  onClose,
}: {
  record: AwsInvocationRecord;
  windowDays: number;
  onClose: () => void;
}) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden max-h-[calc(100vh-280px)] overflow-y-auto">
      <div className="sticky top-0 bg-white border-b border-slate-200 px-4 py-3 z-10">
        <div className="flex items-start justify-between gap-2">
          <div className="flex-1 min-w-0">
            <div className="text-[9px] text-slate-400 uppercase tracking-wide mb-1">Candidate case (measured)</div>
            <h3 className="text-sm font-semibold text-slate-900 leading-tight">
              Guardrail intervened on a {shortModel(record.model_id)} call
            </h3>
          </div>
          <button onClick={onClose} aria-label="Close candidate detail" className="p-1 text-slate-400 hover:text-slate-600 transition-colors">
            <Icon name="x-mark" className="w-5 h-5" />
          </button>
        </div>
      </div>

      <div className="p-4 space-y-5">
        <p className="text-xs text-slate-600 leading-relaxed">
          The Bedrock invocation log records that a guardrail stopped this call. That is the control
          working. Whether it warrants an investigation is a judgement no measurement on this page makes,
          which is why this is a candidate and carries no severity.
        </p>

        <div className="grid grid-cols-2 gap-3">
          <DetailCell label="Time" value={formatTimestamp(record.timestamp)} />
          <DetailCell label="Model" value={record.model_id || NOT_MEASURED} mono />
          <DetailCell label="Operation" value={record.operation || NOT_MEASURED} />
          <DetailCell label="Region" value={record.region || NOT_MEASURED} />
          <DetailCell label="Stop reason" value={record.stop_reason || NOT_MEASURED} mono />
          <DetailCell label="Guardrail action" value={record.guardrail_action || NOT_MEASURED} />
          <DetailCell
            label="Input tokens"
            value={formatInt(record.input_tokens)}
            note={typeof record.input_tokens === 'number' ? undefined : 'The log record carries no input token count for this call.'}
          />
          <DetailCell
            label="Output tokens"
            value={formatInt(record.output_tokens)}
            note={typeof record.output_tokens === 'number' ? undefined : 'The log record carries no output token count for this call.'}
          />
        </div>

        {/* The three fields a case would add — who owns it, what the SLA is, what the root
            cause was — are exactly the fields no store holds. Named, not blanked. */}
        <div className="p-3 bg-slate-50 rounded-lg border border-slate-200 space-y-2">
          <div className="text-[11px] font-semibold text-slate-700">Not recorded for this candidate</div>
          <ul className="space-y-1.5 text-[10px] text-slate-500">
            <li className="flex items-start gap-1.5">
              <Icon name="minus-circle" className="w-3 h-3 mt-0.5 flex-shrink-0 text-slate-400" />
              <span>Assignee and assignment time — no case store to own it.</span>
            </li>
            <li className="flex items-start gap-1.5">
              <Icon name="minus-circle" className="w-3 h-3 mt-0.5 flex-shrink-0 text-slate-400" />
              <span>Response SLA — needs an opening time and a target; neither exists.</span>
            </li>
            <li className="flex items-start gap-1.5">
              <Icon name="minus-circle" className="w-3 h-3 mt-0.5 flex-shrink-0 text-slate-400" />
              <span>Root cause, remediation, preventive action — recorded at resolution, and nothing here can be resolved.</span>
            </li>
            <li className="flex items-start gap-1.5">
              <Icon name="shield-check" className="w-3 h-3 mt-0.5 flex-shrink-0 text-slate-400" />
              <span>Prompt and completion content — never requested by the backend, by design.</span>
            </li>
          </ul>
        </div>

        <div className="text-[10px] text-slate-400">
          Read from the Bedrock model-invocation log over the last {windowDays} days.
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Case store: not configured ───────────────────────────

/**
 * Case CREATION stays explicitly not-configured. The previous version of this block was
 * a four-item "Integration Points" grid describing features as if they were nearly done
 * ("Add button to Audit & Incidents table to create cases"), next to six cases that
 * looked created. This says the plain thing instead, and names the identity a write
 * would be attributed to so nobody has to guess.
 */
function CaseStoreNotConfigured({ analyst }: { analyst: string | null }) {
  return (
    <div className="mt-8 p-4 bg-slate-50 rounded-xl border border-slate-200">
      <div className="flex items-center gap-2 mb-2">
        <Icon name="folder" className="w-4 h-4 text-slate-400" />
        <h3 className="text-sm font-semibold text-slate-900">Case creation is not configured</h3>
        <NotMeasuredChip title="No table on this account holds an investigation case record, so there is nothing to create, assign, transition or resolve." />
      </div>
      <p className="text-[11px] text-slate-600 leading-relaxed max-w-4xl mb-3">
        A case would need a record store to hold the case, evidence storage for the artefacts, and a
        notification path to page an owner. None of the three is provisioned here, so the queue above is
        read-only: it shows what was detected and what a guardrail stopped, and stops short of claiming
        anyone is working on it.
      </p>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
        <MiniStatCard
          label="Case store"
          value={NOT_MEASURED}
          variant="muted"
          title="No DynamoDB or relational table is configured to hold investigation case records."
          sub="not configured"
        />
        <MiniStatCard
          label="Evidence storage"
          value={NOT_MEASURED}
          variant="muted"
          title="No S3 bucket is configured for case evidence, so transcripts and traces cannot be attached."
          sub="not configured"
        />
        <MiniStatCard
          label="Notification path"
          value={NOT_MEASURED}
          variant="muted"
          title="No SNS topic or EventBridge rule is configured to notify an owner when a case is created."
          sub="not configured"
        />
        <MiniStatCard
          label="Would be attributed to"
          value={analyst ? analyst.split('@')[0] : 'unknown'}
          variant="muted"
          title={
            analyst
              ? `Writes are attributed from the x-user-email header the API client attaches — currently ${analyst}. No case is written, because there is nowhere to write it.`
              : '/users/me could not establish an identity, so a write would be attributed to "unknown" rather than to a plausible-looking name.'
          }
          sub={analyst ? 'from x-user-email' : 'no identity resolved'}
        />
      </div>
    </div>
  );
}

// ─────────────────────────── Metrics view ───────────────────────────

interface MetricsViewProps {
  findingsLive: boolean;
  /** In-flight is a third state from not-live; it must not paint a Demo badge. */
  findingsLoading: boolean;
  findingsPayload: GuardDutyAIFindingsResponse | null;
  findingCount: number | null;
  interventionsLive: boolean;
  interventionsLoading: boolean;
  interventions: AwsInvocationRecord[];
  examinedCount: number | null;
  invocationsNote?: string | null;
  invLoggingOff: boolean;
  avgResolutionDays: number | null;
  slaBreachedCount: number | null;
  getQueueReport: () => ReportDefinition;
}

function MetricsView({
  findingsLive,
  findingsLoading,
  findingsPayload,
  findingCount,
  interventionsLive,
  interventionsLoading,
  interventions,
  examinedCount,
  invocationsNote,
  invLoggingOff,
  avgResolutionDays,
  slaBreachedCount,
  getQueueReport,
}: MetricsViewProps) {
  // Distribution of stop reasons across the measured interventions. Derived from rows
  // that were actually read, so it is a measurement of the sample, and the sample size
  // is printed next to it rather than implied.
  const byStopReason = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of interventions) {
      const key = r.stop_reason || r.guardrail_action || 'guardrail_intervened';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [interventions]);

  const byModel = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of interventions) {
      const key = shortModel(r.model_id);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  }, [interventions]);

  const severityRows = findingsLive ? (findingsPayload?.by_severity ?? []) : [];
  const categoryRows = findingsLive ? (findingsPayload?.by_category ?? []) : [];
  /**
   * `by_severity` sums to `total - severity_unknown`, never to `total`. Rendering the bands
   * alone would silently drop these rows from the split, which is the same fabrication the
   * backend default created, one level up: a reader adding the bars would get the wrong
   * total and have no way to know it.
   */
  const severityUnknown = findingsLive ? (findingsPayload?.severity_unknown ?? 0) : 0;
  const interventionCount: number | null = interventionsLive ? interventions.length : null;

  /**
   * Intervention rate over the SAMPLE that was read, not over the account. The
   * `/telemetry` sibling endpoint measures the account-wide denominator; this page only
   * read the latest `limit` rows, so the rate is labelled as of-sample and is `null`
   * when the sample is empty — a rate over zero calls is not 0%, it is undefined.
   */
  const sampleRatePct: number | null =
    interventionsLive && typeof examinedCount === 'number' && examinedCount > 0
      ? Math.round((interventions.length / examinedCount) * 1000) / 10
      : null;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <StatCard
          label="AI findings"
          value={<Measured value={findingCount} />}
          variant={countVariant(findingCount, 'danger')}
          sub={
            <Provenance
              loading={findingsLoading}
              live={findingsLive}
              measured={typeof findingCount === 'number'}
              sub={`GuardDuty, top ${FINDINGS_LIMIT} scanned`}
              need="GuardDuty AI Protection"
              unmeasured={findingsPayload?.note ?? 'GuardDuty did not answer for this account.'}
            />
          }
        />
        <StatCard
          label="Candidate cases"
          value={<Measured value={interventionCount} />}
          variant={countVariant(interventionCount, 'warning')}
          sub={
            <Provenance
              loading={interventionsLoading}
              live={interventionsLive}
              measured={typeof interventionCount === 'number'}
              sub={typeof examinedCount === 'number' ? `of ${examinedCount} invocations examined` : 'guardrail interventions'}
              need="Bedrock model-invocation logging"
              unmeasured={
                invLoggingOff
                  ? 'Model-invocation logging is not enabled, so interventions are not collected — not zero.'
                  : (invocationsNote ?? 'The invocation log could not be read.')
              }
            />
          }
        />
        {/* Never 'success': a low intervention rate is not good news, it is a description.
            And an undefined rate must not pick a colour at all. */}
        <StatCard
          label="Intervention rate"
          value={typeof sampleRatePct === 'number' ? `${sampleRatePct}%` : NOT_MEASURED}
          variant={typeof sampleRatePct === 'number' ? 'default' : 'muted'}
          sub={
            <Provenance
              loading={interventionsLoading}
              live={interventionsLive}
              measured={typeof sampleRatePct === 'number'}
              sub={typeof examinedCount === 'number' ? `of the ${examinedCount} invocations read, not of the account` : 'of the sample read'}
              need="Bedrock model-invocation logging"
              unmeasured="No invocation was read in this window, so there is no denominator to divide by."
            />
          }
        />
        <StatCard
          label="Avg resolution"
          value={typeof avgResolutionDays === 'number' ? `${avgResolutionDays} days` : NOT_MEASURED}
          variant={countVariant(avgResolutionDays, 'warning')}
          sub={
            <KpiSource
              live
              measured={typeof avgResolutionDays === 'number'}
              sub="days to close"
              need="Case management store"
              unmeasured="No case store exists, so no case has a resolution timestamp to measure from."
            />
          }
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Findings by severity — GuardDuty's own counts, from the payload. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Findings by severity</h3>
            <SourceBadge loading={findingsLoading} live={findingsLive} source="GuardDuty AI Protection" />
          </div>
          {!findingsLive ? (
            <SourceUnavailable
              icon="shield-exclamation"
              headline="Not measured"
              detail={findingsPayload?.note ?? 'GuardDuty did not answer, so no severity split exists.'}
            />
          ) : severityRows.length === 0 && severityUnknown === 0 ? (
            <SourceUnavailable icon="shield-check" headline={EMPTY_FINDINGS} detail="A severity split appears once GuardDuty reports at least one AI-related finding." />
          ) : (
            <div className="space-y-3">
              {severityRows.map(({ severity, count }) => (
                <ProportionBar
                  key={severity}
                  label={SEVERITY_CONFIG[severity]?.label ?? severity}
                  count={count}
                  total={findingCount ?? 0}
                  barClass={
                    severity === 'CRITICAL' ? 'bg-red-500'
                      : severity === 'HIGH' ? 'bg-orange-500'
                      : severity === 'MEDIUM' ? 'bg-amber-500'
                      : 'bg-slate-400'
                  }
                />
              ))}
              {/* Deliberately NOT a ProportionBar: a fifth bar in the same stack would read
                  as a fifth band, and `LOW` already owns the slate bar. This is a separate
                  line below a dashed rule, carrying its count and the reason, so the split
                  above can be read as covering only what GuardDuty actually banded. */}
              {severityUnknown > 0 && (
                // The dashed rule separates the bands from the non-band. With no bands
                // above it (every finding unbanded) there is nothing to separate, so it is
                // dropped rather than drawn against the panel heading.
                <div className={`flex items-start gap-2 ${severityRows.length > 0 ? 'pt-3 mt-1 border-t border-dashed border-slate-200' : ''}`}>
                  <Icon name="minus-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-600">Not banded by GuardDuty</span>
                      <span className="text-xs text-slate-500 flex-shrink-0">
                        {severityUnknown} of {typeof findingCount === 'number' ? findingCount : NOT_MEASURED}
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-400 leading-relaxed mt-0.5">
                      {severityUnknown} finding{severityUnknown === 1 ? '' : 's'} declared no severity, so {severityUnknown === 1 ? 'it is' : 'they are'} counted
                      in the total but excluded from the bands above. Defaulting the absent value would have
                      banded {severityUnknown === 1 ? 'it' : 'them'} as Low.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Findings by AI category — also GuardDuty's own counts. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Findings by AI category</h3>
            <SourceBadge loading={findingsLoading} live={findingsLive} source="GuardDuty AI Protection" />
          </div>
          {!findingsLive ? (
            <SourceUnavailable
              icon="shield-exclamation"
              headline="Not measured"
              detail={findingsPayload?.note ?? 'GuardDuty did not answer, so no category split exists.'}
            />
          ) : categoryRows.length === 0 ? (
            <SourceUnavailable icon="shield-check" headline={EMPTY_FINDINGS} detail="Categories are derived from the finding types GuardDuty returns; with no findings there is nothing to categorise." />
          ) : (
            <div className="space-y-3">
              {categoryRows.map(({ category, count }) => {
                const cfg = CATEGORY_CONFIG[category as GuardDutyAIFinding['ai_category']];
                return (
                  <ProportionBar
                    key={category}
                    label={cfg?.label ?? category}
                    icon={cfg?.icon ?? 'folder'}
                    count={count}
                    total={findingCount ?? 0}
                    barClass="bg-indigo-500"
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* Candidate cases by stop reason — derived from the rows actually read. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Candidate cases by stop reason</h3>
            <SourceBadge loading={interventionsLoading} live={interventionsLive} source="Bedrock invocation logs" />
          </div>
          {!interventionsLive ? (
            <SourceUnavailable
              icon="exclamation-circle"
              headline={invLoggingOff ? 'Not collected' : 'Not measured'}
              detail={invocationsNote ?? 'Bedrock model-invocation logging is not collected, so interventions are unknown — not zero.'}
            />
          ) : byStopReason.length === 0 ? (
            <SourceUnavailable
              icon="shield-check"
              headline={EMPTY_INTERVENTIONS}
              detail={`${typeof examinedCount === 'number' ? examinedCount : 0} invocation${examinedCount === 1 ? '' : 's'} were read over ${WINDOW_DAYS} days and none stopped on a guardrail.`}
            />
          ) : (
            <div className="space-y-3">
              {byStopReason.map(([reason, count]) => (
                <ProportionBar
                  key={reason}
                  label={reason}
                  count={count}
                  total={interventions.length}
                  barClass="bg-slate-400"
                />
              ))}
            </div>
          )}
        </div>

        {/* Candidate cases by model. */}
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Candidate cases by model</h3>
            <SourceBadge loading={interventionsLoading} live={interventionsLive} source="Bedrock invocation logs" />
          </div>
          {!interventionsLive ? (
            <SourceUnavailable
              icon="exclamation-circle"
              headline={invLoggingOff ? 'Not collected' : 'Not measured'}
              detail={invocationsNote ?? 'Bedrock model-invocation logging is not collected, so interventions are unknown — not zero.'}
            />
          ) : byModel.length === 0 ? (
            <SourceUnavailable
              icon="shield-check"
              headline={EMPTY_INTERVENTIONS}
              detail="A model appears here once one of its calls is stopped by a guardrail."
            />
          ) : (
            <div className="space-y-2">
              {byModel.map(([model, count], i) => (
                <div key={model} className="flex items-center gap-3 p-2 bg-slate-50 rounded-lg">
                  <span className="w-5 h-5 rounded-full bg-slate-200 text-slate-600 text-[10px] font-bold flex items-center justify-center flex-shrink-0">
                    {i + 1}
                  </span>
                  <span className="flex-1 text-xs font-medium text-slate-700 truncate" title={model}>{model}</span>
                  <span className="text-xs text-slate-500">{count} of {interventions.length}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Case-derived compliance metrics. All of them are absent for one reason, stated once. */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm">
        <div className="flex items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-slate-900">Case lifecycle metrics</h3>
          <NotMeasuredChip title="Every metric here is a function of a case store. No table on this account holds an investigation record, so none of them has a value." />
        </div>
        <p className="text-[11px] text-slate-500 mb-4 max-w-3xl leading-relaxed">
          These four were the headline numbers of the previous version of this page, computed from six
          hand-written cases. They are functions of a case store, and there isn't one — so they are absent
          rather than zero.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <MiniStatCard label="Cases opened (30d)" value={NOT_MEASURED} variant="muted" sub="no case store" title="Opened counts need case creation timestamps." />
          <MiniStatCard label="Cases closed (30d)" value={NOT_MEASURED} variant="muted" sub="no case store" title="Closed counts need resolution timestamps." />
          <MiniStatCard
            label="Avg days to close"
            value={typeof avgResolutionDays === 'number' ? String(avgResolutionDays) : NOT_MEASURED}
            variant="muted"
            sub="no case store"
            title="Mean time to resolution needs at least one resolved case. This tile used to print 0, which reads as instant resolution."
          />
          <MiniStatCard
            label="SLA breaches"
            value={<Measured value={slaBreachedCount} />}
            variant="muted"
            sub="no case store"
            title="An SLA breach needs an opening time and a target. Neither exists without a case store."
          />
        </div>
      </div>

      {/* Compliance reporting */}
      <div className="p-4 bg-slate-50 rounded-xl border border-slate-200">
        <h3 className="text-sm font-semibold text-slate-900 mb-2">Compliance reporting</h3>
        <p className="text-xs text-slate-600 mb-3 max-w-4xl leading-relaxed">
          For EU AI Act Article 73 serious incidents the statutory clocks are 2, 10 and 15 days from
          awareness. Time-to-report cannot be measured here, because awareness is recorded on a case and
          there is no case store — so the export below carries the measured detections and candidate cases
          and says so, rather than implying a reporting record exists.
        </p>
        <div className="flex items-center gap-3 flex-wrap">
          {/* This block used to hold two `alert('Would export …')` stubs: "Export Compliance
              Summary" and "Export All Cases". They collapse to ONE real export through the
              shared PDF pipeline, because there is one thing to export — "all cases" has no
              referent when no case store exists, and a second button producing the same
              document would just be the stub again with a different label. */}
          <ExportReportButton
            getDefinition={getQueueReport}
            label="Export compliance summary PDF"
            variant="solid"
            title="Download the measured findings, candidate cases and the stated gaps as a PDF"
          />
          <span className="inline-flex items-center gap-1 text-[10px] text-slate-400">
            <Icon name="document-arrow-down" className="w-3 h-3 flex-shrink-0" />
            Measured rows only — unmeasured fields print as an em dash, not as zero.
          </span>
        </div>
      </div>
    </div>
  );
}

/** Labelled proportion bar that always prints its denominator next to the percentage. */
function ProportionBar({
  label,
  count,
  total,
  barClass,
  icon,
}: {
  label: string;
  count: number;
  total: number;
  barClass: string;
  icon?: IconName;
}) {
  // A percentage of an unknown or zero total is undefined, not 0% — so the bar stays
  // empty and the readout prints the raw count only.
  const pct = total > 0 ? Math.round((count / total) * 100) : null;
  return (
    <div className="flex items-center gap-3">
      {icon && <Icon name={icon} className="w-4 h-4 text-slate-400 flex-shrink-0" />}
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between mb-1 gap-2">
          <span className="text-xs font-medium text-slate-700 truncate" title={label}>{label}</span>
          <span className="text-xs text-slate-500 flex-shrink-0">
            {count} of {total > 0 ? total : NOT_MEASURED}
            {pct != null ? ` (${pct}%)` : ''}
          </span>
        </div>
        <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
          <div className={`h-full rounded-full transition-all ${barClass}`} style={{ width: `${pct ?? 0}%` }} />
        </div>
      </div>
    </div>
  );
}

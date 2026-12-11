/**
 * AgentTraceExplorer — the audit trail of what an agent actually did, span by span.
 *
 * WHAT THIS ANSWERS
 * -----------------
 * The ask was "the who, what, when, where and how of agentic actions" and "the flow
 * through to agents". These spans answer four of those five and it is worth being exact
 * about which, because an auditor will test the claim:
 *   WHO   — which agent runtime (`agent_id`, `resource_arn`, `session_id`). NOT which
 *           human or IAM principal; see WhatThisCannotShow below.
 *   WHAT  — the operation each span performed: a tool invocation, a model call, a
 *           downstream AWS API call. NOT the prompt or completion text.
 *   WHEN  — the span's own timestamp and duration.
 *   WHERE — the log group the record came from and the runtime ARN it belongs to.
 *   HOW   — the call hierarchy: which span caused which, read from `parent_span_id`.
 * The fifth, "was it allowed", is NOT in this data at all. That absence is rendered as a
 * permanent panel rather than left for the reader to discover, because in an audit
 * context an unstated gap reads as a covered one.
 *
 * WHY AN INDENTED TREE AND NOT A NODE GRAPH
 * -----------------------------------------
 * `@xyflow/react` + dagre are available and were considered. An indented tree was chosen:
 *   • A call hierarchy is strictly a tree — every span has at most one parent — so a
 *     general DAG layout buys nothing and costs a layout engine.
 *   • Depth-first indentation IS execution order. A dagre-laid graph is not readable in
 *     causal order without tracing edges by eye.
 *   • The duration bar needs a shared horizontal baseline to be comparable across spans.
 *     In a free-form graph, node positions are the layout's, so a bar inside a node is
 *     not comparable to the bar in any other node.
 *   • Text in a tree row is selectable and copyable. An auditor copies span ids.
 *
 * HONESTY RULES THIS FILE ENFORCES
 * --------------------------------
 *   • No invented edges. A span whose `parent_span_id` is not in the returned set renders
 *     as its OWN root, flagged "parent not returned". It is never reparented to a
 *     plausible-looking span and never hung off a synthetic root. Inventing an edge in an
 *     audit trace would be the worst defect this view could ship.
 *   • Cycle-safe. If the records ever describe a loop, the spans in it are rendered flat
 *     with an explicit marker rather than dropped or recursed into.
 *   • Zero is not a free-standing fact. `empty-window` is a measured absence;
 *     `query-incomplete` / `unavailable-fallback` are unknowns; `partial-coverage` means
 *     some of the estate was never read, so zero measures nothing. Four different states,
 *     four different renderings.
 *   • `coverage` is disclosed on every render, not just on failure, and `denied` /
 *     `absent` / `incomplete` are given different words, glyphs and colours because they
 *     are different facts about why a group went unread.
 *   • Timestamps are printed exactly as returned. The record carries no timezone offset,
 *     so none is assumed and no local-time conversion is applied.
 *   • No "verified" or "attested" claim anywhere. This page reports what CloudWatch
 *     returned; it does not vouch for it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import GovernPageLayout from '../GovernPageLayout';
import AuditEmbedLayout from './AuditEmbedLayout';
import StatCard from '../StatCard';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import {
  governAgentCoreApi,
  type AwsAgentTrace,
  type AwsAgentTracesResponse,
  type SpanLogGroupLeg,
} from '../../../api/client';

// ─────────────────────────── Constants ───────────────────────────

/** Unknown / not returned. Never a 0, never a stand-in value. */
const UNKNOWN = '—';

/** Offered windows. Opens on 30 — see WINDOW_DEFAULT. */
const WINDOW_OPTIONS = [7, 14, 30] as const;

/**
 * Opens on 30 days, not 7.
 *
 * The fleet is near-idle, so a 7-day window can legitimately return zero spans. A trace
 * explorer that opens on an empty list is read as a broken feature, not as a quiet fleet,
 * and the reader never gets as far as the empty-state prose that explains it. 30 is also
 * the endpoint's own ceiling (`days` is validated `ge=1, le=30`).
 */
const WINDOW_DEFAULT = 30;

/**
 * Rows to request. The endpoint caps `limit` at 1000; 500 is well above the measured
 * span volume for a 30-day window, so truncation is unlikely — but it is still possible,
 * and `total_count > traces.length` is disclosed rather than silently absorbed.
 */
const ROW_LIMIT = 500;

/**
 * ───────────────────── What a span IS ─────────────────────
 *
 * The audit value of a span is not its name, it is its CATEGORY: "the agent called a
 * tool", "the agent called a model", "the agent called an AWS API". That is what an
 * auditor is reading for, and it has to be derived because AgentCore and the Strands
 * framework encode it in the span NAME rather than in a field.
 *
 * Rules are evaluated TOP TO BOTTOM, first match wins. Each `match` is written against
 * the literal strings the endpoint returns — no fuzzy matching, no stemming — so it is
 * obvious what each rule does and does not claim.
 *
 * TO EXTEND: add a rule above `fallback`. Keep `match` narrow enough that a reader can
 * tell from the predicate alone which span names it claims. A rule that might be wrong
 * belongs nowhere in this list: anything unmatched falls through to the neutral `span`
 * category, which asserts nothing beyond the raw operation name, and that is the correct
 * outcome for an unrecognised span. Guessing a category here would put a false
 * characterisation of an agent action into an audit record.
 *
 * `detail` pulls the interesting substring out of the operation name (the tool name, the
 * model id) and returns null when there is none to pull.
 */
interface SpanCategory {
  id: string;
  /** Shown as the row's category chip. */
  label: string;
  icon: IconName;
  chip: string;
  /** One line explaining what this category means, used in the legend. */
  meaning: string;
  /** First match wins. `kind` is the raw `span_kind`, which may be null. */
  match: (operationName: string, kind: string | null) => boolean;
  /** The salient argument inside the operation name, or null if there is none. */
  detail?: (operationName: string) => string | null;
}

/** Bare HTTP verbs that appear as whole operation names on outbound client spans. */
const BARE_HTTP_VERBS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** `Service.Operation` — e.g. `Inspector2.ListFindings`, the shape botocore spans use. */
const AWS_API_SPAN = /^[A-Z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;

/** `POST /invocations` — an HTTP verb followed by a path, as served by the runtime. */
const HTTP_ROUTE_SPAN = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*$/;

const SPAN_CATEGORIES: SpanCategory[] = [
  {
    id: 'tool',
    label: 'Tool invocation',
    icon: 'wrench-screwdriver',
    chip: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    meaning: 'The agent called one of its own tool functions. The tool name follows the chip.',
    // Strands emits `execute_tool <tool_name>`. Measured example:
    // `execute_tool get_inspector_findings`.
    match: op => op === 'execute_tool' || op.startsWith('execute_tool '),
    detail: op => op.slice('execute_tool'.length).trim() || null,
  },
  {
    id: 'model',
    label: 'Model call',
    icon: 'chat-bubble',
    chip: 'bg-violet-50 text-violet-700 border-violet-200',
    meaning:
      'An outbound (CLIENT) call to a foundation model. The model id follows the chip when the span names one.',
    // CLIENT is load-bearing: the framework also emits an INTERNAL `chat` wrapper around
    // this span. Only the CLIENT one is the call that left the process, so only it is
    // claimed as a model call. The INTERNAL wrapper falls through to `span`.
    match: (op, kind) => kind === 'CLIENT' && (op === 'chat' || op.startsWith('chat ')),
    detail: op => op.slice('chat'.length).trim() || null,
  },
  {
    id: 'downstream',
    label: 'Downstream API call',
    icon: 'cloud',
    chip: 'bg-sky-50 text-sky-700 border-sky-200',
    meaning:
      'An outbound (CLIENT) call the agent made to a service — the AWS API a tool reached, or a bare HTTP request.',
    // Two measured shapes: `Inspector2.ListFindings` (botocore) and a bare `GET`.
    // CLIENT again: an INTERNAL span with a dotted name is not an outbound call.
    // No `detail`: for these spans the salient string IS the operation name, which the row
    // already prints in full beneath the chip. Repeating it adds nothing.
    match: (op, kind) => kind === 'CLIENT' && (AWS_API_SPAN.test(op) || BARE_HTTP_VERBS.has(op)),
  },
  {
    id: 'reasoning',
    label: 'Reasoning cycle',
    icon: 'arrow-path-rounded-square',
    chip: 'bg-amber-50 text-amber-700 border-amber-200',
    meaning:
      'One iteration of the agent loop. Its children are what the agent decided to do on that pass.',
    match: op => op === 'execute_event_loop_cycle',
  },
  {
    id: 'service-entry',
    label: 'Service entry',
    icon: 'arrow-right-on-rectangle',
    chip: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    meaning:
      'The AgentCore service span for the invocation — where the request entered AWS, before the agent container saw it.',
    match: op => op === 'AgentCore.Runtime.Invoke',
  },
  // ── Below here: two further rules that read directly off the literal span name, added
  //    so the two most common structural spans are not left uncharacterised. Neither
  //    infers anything the string does not already say.
  {
    id: 'request-entry',
    label: 'Request served',
    icon: 'server-stack',
    chip: 'bg-teal-50 text-teal-700 border-teal-200',
    meaning:
      'An inbound (SERVER) HTTP request the agent container handled — e.g. POST /invocations.',
    // No `detail`, for the same reason as `downstream` above.
    match: (op, kind) => kind === 'SERVER' && HTTP_ROUTE_SPAN.test(op),
  },
  {
    id: 'framework',
    label: 'Agent framework entry',
    icon: 'cpu-chip',
    chip: 'bg-slate-100 text-slate-700 border-slate-300',
    meaning:
      'The agent framework taking over the request. The framework name follows the chip.',
    // Measured: `invoke_agent Strands Agents`.
    match: op => op === 'invoke_agent' || op.startsWith('invoke_agent '),
    detail: op => op.slice('invoke_agent'.length).trim() || null,
  },
];

/**
 * The neutral bucket. Deliberately says nothing beyond "this is a span": an unrecognised
 * operation name is exactly the case where a category would be a guess.
 */
const SPAN_FALLBACK: SpanCategory = {
  id: 'span',
  label: 'Span',
  icon: 'circle',
  chip: 'bg-slate-50 text-slate-500 border-slate-200',
  meaning:
    'No rule above claims this operation name, so no category is asserted. The raw name is shown instead.',
  match: () => true,
};

function categorise(span: AwsAgentTrace): SpanCategory {
  const op = span.operation_name || '';
  const kind = span.span_kind ?? null;
  return SPAN_CATEGORIES.find(c => c.match(op, kind)) ?? SPAN_FALLBACK;
}

/** Categories surfaced as tiles — the three an auditor counts. */
const TILE_CATEGORY_IDS = ['tool', 'model', 'downstream'] as const;

/**
 * OTel span kinds, shown raw. Any kind outside this map renders as the literal string:
 * the vocabulary is OpenTelemetry's and a value we do not know must not be mapped onto
 * one we do.
 */
const SPAN_KIND_CHIP: Record<string, string> = {
  SERVER: 'bg-teal-50 text-teal-700 border-teal-200',
  CLIENT: 'bg-sky-50 text-sky-700 border-sky-200',
  INTERNAL: 'bg-slate-100 text-slate-600 border-slate-200',
  PRODUCER: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200',
  CONSUMER: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200',
};

/**
 * ───────────────────── Coverage vocabulary ─────────────────────
 *
 * `denied`, `absent` and `incomplete` are three different facts about why a span log
 * group went unread, and they must not look alike: one is an IAM finding, one is a group
 * that does not exist, one is a query that never finished. Different word, different
 * glyph, different colour — status is never carried by colour alone.
 *
 * `read` is the only status under which that leg's `spans_found` is a measurement.
 */
const LEG_STATUS_CONFIG: Record<
  string,
  { label: string; icon: IconName; chip: string; meaning: string; measured: boolean }
> = {
  read: {
    label: 'Read',
    icon: 'check-circle',
    chip: 'bg-emerald-50 text-emerald-700 border-emerald-300',
    meaning: 'The query completed over these groups. Their span count is a measurement.',
    measured: true,
  },
  denied: {
    label: 'Denied',
    icon: 'lock-closed',
    chip: 'bg-rose-50 text-rose-700 border-rose-300',
    meaning:
      'AWS refused the read — this caller lacks permission on these groups. Their spans are missing from everything on this page, and that is an IAM finding, not an empty estate.',
    measured: false,
  },
  absent: {
    label: 'Absent',
    icon: 'no-symbol',
    chip: 'bg-slate-100 text-slate-600 border-slate-300',
    meaning:
      'ResourceNotFoundException — the group does not exist. Nothing was ever written there to miss.',
    measured: false,
  },
  incomplete: {
    label: 'Incomplete',
    icon: 'clock',
    chip: 'bg-amber-50 text-amber-800 border-dashed border-amber-400',
    meaning:
      'The query started and never reached Complete. Whatever these groups hold is unknown, not zero.',
    measured: false,
  },
  error: {
    label: 'Error',
    icon: 'exclamation-triangle',
    chip: 'bg-orange-50 text-orange-700 border-orange-300',
    meaning:
      'The read failed (throttle, timeout, or another error). These groups contributed nothing known.',
    measured: false,
  },
  'none-to-read': {
    label: 'None to read',
    icon: 'circle',
    chip: 'bg-slate-50 text-slate-500 border-slate-200',
    meaning:
      'Discovery completed and found no group of this kind. A measured zero GROUPS — distinct from a group that exists and went unread.',
    measured: false,
  },
  'not-discovered': {
    label: 'Not discovered',
    icon: 'eye-slash',
    chip: 'bg-violet-50 text-violet-700 border-dashed border-violet-400',
    meaning:
      'DescribeLogGroups failed, so how many groups of this kind exist is unknown. Not zero groups — an unknown number of them.',
    measured: false,
  },
};

const LEG_KIND_LABEL: Record<string, string> = {
  shared: 'Shared Transaction Search group (aws/spans)',
  'per-runtime': 'Per-runtime groups (/aws/bedrock-agentcore/runtimes/…)',
};

/**
 * ───────────────────── Empty / degraded source vocabulary ─────────────────────
 *
 * The one distinction this page exists to preserve: a zero that was MEASURED versus a
 * zero that means we do not know. `measuredAbsence: false` must never render as "no
 * activity".
 */
const SOURCE_CONFIG: Record<
  string,
  { title: string; icon: IconName; tone: string; body: string; measuredAbsence: boolean }
> = {
  'empty-window': {
    title: 'No spans in this window — a measured absence',
    icon: 'check-circle',
    tone: 'border-slate-200 bg-slate-50/70 text-slate-700',
    body: 'The query completed over every span log group that exists and matched nothing. Zero spans in this window is a fact about the window. It is not a fact about the fleet: a runtime with observability disabled exports no spans and would be invisible here either way.',
    measuredAbsence: true,
  },
  'partial-coverage': {
    title: 'Zero rows, but part of the estate was never read',
    icon: 'exclamation-triangle',
    tone: 'border-rose-200 bg-rose-50/70 text-rose-800',
    body: 'A span log group went unread, so this zero is NOT a measured zero. Spans may exist in the groups that were missed. See the coverage panel for which groups and why.',
    measuredAbsence: false,
  },
  'query-incomplete': {
    title: 'The query never finished — this is an unknown, not a zero',
    icon: 'clock',
    tone: 'border-amber-300 bg-amber-50/70 text-amber-900',
    body: 'CloudWatch Logs Insights returned Failed, Cancelled, Timeout, or was still running. Nothing was measured, so nothing is shown and no count below should be read as a result.',
    measuredAbsence: false,
  },
  'unavailable-fallback': {
    title: 'The source could not be reached — this is an unknown, not a zero',
    icon: 'exclamation-triangle',
    tone: 'border-rose-200 bg-rose-50/70 text-rose-800',
    body: 'The CloudWatch client raised before any query status came back. No query ran, so this window has not been examined at all.',
    measuredAbsence: false,
  },
};

// ─────────────────────────── Data hook ───────────────────────────

/**
 * Stale-while-revalidate phase, mirroring `useFetchPhase` in components/govern/useAwsCost.ts.
 * `loading` means nothing is on screen yet; `refreshing` means a re-read is in flight over
 * spans already rendered. Changing the window must not blank the tree mid-read.
 */
function useFetchPhase() {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const loadedOnce = useRef(false);
  const begin = useCallback(() => {
    if (loadedOnce.current) setRefreshing(true);
    else setLoading(true);
  }, []);
  const end = useCallback(() => {
    loadedOnce.current = true;
    setLoading(false);
    setRefreshing(false);
  }, []);
  return { loading, refreshing, begin, end };
}

interface UseAgentTracesResult {
  loading: boolean;
  refreshing: boolean;
  data: AwsAgentTracesResponse | null;
  /** The thrown reason when the read did not land. Printed verbatim, never swallowed. */
  error: string | null;
  refresh: () => void;
  live: boolean;
}

function useAgentTraces(days: number): UseAgentTracesResult {
  const { loading, refreshing, begin, end } = useFetchPhase();
  const [data, setData] = useState<AwsAgentTracesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    begin();
    governAgentCoreApi
      .traces(days, ROW_LIMIT)
      .then(res => {
        if (cancelled) return;
        setData(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Previous spans are dropped on failure. A failed read must not leave an older
        // window's trace list on screen looking like the window that was requested.
        setData(null);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) end();
      });
    return () => {
      cancelled = true;
    };
  }, [days, nonce, begin, end]);

  const refresh = useCallback(() => setNonce(n => n + 1), []);

  return { loading, refreshing, data, error, refresh, live: !!data?.live };
}

// ─────────────────────────── Tree construction ───────────────────────────

/** Why a span sits at depth 0. The distinction is the whole point of the tree. */
type RootReason =
  /** The record carried no `parent_span_id` at all. A genuine root. */
  | 'declared'
  /** It named a parent that is NOT in the returned set. Rendered here, NOT reparented. */
  | 'orphan'
  /** Reachable only through a parent cycle. Rendered flat rather than recursed into. */
  | 'unreachable';

interface TreeNode {
  span: AwsAgentTrace;
  depth: number;
  /** Set only for depth-0 nodes. */
  rootReason: RootReason | null;
  /** Children present in the returned set. */
  childCount: number;
  /** True when this node is the last child of its parent — drives the elbow glyph. */
  isLastChild: boolean;
}

interface CallTree {
  nodes: TreeNode[];
  declaredRoots: number;
  orphanRoots: number;
  unreachable: number;
  /** Largest `latency_ms` in the trace, used to scale the duration bars. */
  maxLatencyMs: number;
}

/**
 * Build the call hierarchy from `parent_span_id`, and from nothing else.
 *
 * The three rules that make this honest:
 *  1. A parent edge is only drawn when the named parent is present in THIS result set.
 *     A span pointing at a span we do not have becomes its own root, marked `orphan`.
 *     It is never attached to a nearby span and never to a synthetic root.
 *  2. Traversal is cycle-safe via `visited`. Anything still unvisited afterwards is
 *     emitted flat and marked `unreachable`, so no span is ever silently dropped.
 *  3. Sibling order is the span's own timestamp (then span id, for determinism). No
 *     reordering by duration or by category — the tree is a record, not a ranking.
 */
function buildCallTree(spans: AwsAgentTrace[]): CallTree {
  const byId = new Map<string, AwsAgentTrace>();
  for (const s of spans) if (!byId.has(s.span_id)) byId.set(s.span_id, s);

  const childrenOf = new Map<string, AwsAgentTrace[]>();
  const declared: AwsAgentTrace[] = [];
  const orphans: AwsAgentTrace[] = [];

  for (const s of spans) {
    const parent = s.parent_span_id;
    if (!parent) {
      declared.push(s);
      continue;
    }
    // A self-parent is not a parent. Treat it as the orphan it effectively is rather
    // than building an edge a renderer would loop on.
    if (parent === s.span_id || !byId.has(parent)) {
      orphans.push(s);
      continue;
    }
    const bucket = childrenOf.get(parent);
    if (bucket) bucket.push(s);
    else childrenOf.set(parent, [s]);
  }

  const bySpanTime = (a: AwsAgentTrace, b: AwsAgentTrace) =>
    a.timestamp === b.timestamp
      ? a.span_id.localeCompare(b.span_id)
      : a.timestamp.localeCompare(b.timestamp);

  declared.sort(bySpanTime);
  orphans.sort(bySpanTime);
  for (const bucket of childrenOf.values()) bucket.sort(bySpanTime);

  const nodes: TreeNode[] = [];
  const visited = new Set<string>();

  const walk = (span: AwsAgentTrace, depth: number, rootReason: RootReason | null, isLastChild: boolean) => {
    if (visited.has(span.span_id)) return;
    visited.add(span.span_id);
    const kids = childrenOf.get(span.span_id) ?? [];
    nodes.push({ span, depth, rootReason, childCount: kids.length, isLastChild });
    kids.forEach((kid, i) => walk(kid, depth + 1, null, i === kids.length - 1));
  };

  declared.forEach((s, i) => walk(s, 0, 'declared', i === declared.length - 1));
  orphans.forEach((s, i) => walk(s, 0, 'orphan', i === orphans.length - 1));

  // Rule 3: anything a cycle kept us from reaching is still shown.
  const stranded = spans.filter(s => !visited.has(s.span_id)).sort(bySpanTime);
  stranded.forEach((s, i) => {
    visited.add(s.span_id);
    nodes.push({
      span: s,
      depth: 0,
      rootReason: 'unreachable',
      childCount: (childrenOf.get(s.span_id) ?? []).length,
      isLastChild: i === stranded.length - 1,
    });
  });

  return {
    nodes,
    declaredRoots: declared.length,
    orphanRoots: orphans.length,
    unreachable: stranded.length,
    maxLatencyMs: spans.reduce((m, s) => Math.max(m, s.latency_ms || 0), 0),
  };
}

// ─────────────────────────── Trace grouping ───────────────────────────

interface TraceGroup {
  traceId: string;
  spans: AwsAgentTrace[];
  /** Newest span timestamp in the trace, as returned. Drives "newest first". */
  latestTimestamp: string;
  agentIds: string[];
  sessionIds: string[];
  logGroups: string[];
  spanCount: number;
  /** Spans whose parent IS in this result set — i.e. the trace has a real hierarchy. */
  edgeCount: number;
  orphanCount: number;
  declaredRootCount: number;
  errorCount: number;
  /**
   * Duration, with its basis stated rather than assumed. When the trace has exactly one
   * declared root, that root's own `latency_ms` is the invocation's duration. Otherwise
   * there is no single enveloping span, so the LONGEST span is shown and labelled as
   * such. Summing span durations would be flatly wrong — nested spans overlap — and
   * deriving wall-clock from timestamps would assume a timezone the record never states.
   */
  durationMs: number;
  durationBasis: 'root-span' | 'longest-span';
  categoryCounts: Record<string, number>;
}

function groupByTrace(spans: AwsAgentTrace[]): TraceGroup[] {
  const buckets = new Map<string, AwsAgentTrace[]>();
  for (const s of spans) {
    const bucket = buckets.get(s.trace_id);
    if (bucket) bucket.push(s);
    else buckets.set(s.trace_id, [s]);
  }

  const groups: TraceGroup[] = [];
  for (const [traceId, rows] of buckets) {
    const ids = new Set(rows.map(r => r.span_id));
    const declaredRoots = rows.filter(r => !r.parent_span_id);
    const orphans = rows.filter(
      r => !!r.parent_span_id && (r.parent_span_id === r.span_id || !ids.has(r.parent_span_id)),
    );
    const edgeCount = rows.length - declaredRoots.length - orphans.length;

    const categoryCounts: Record<string, number> = {};
    for (const r of rows) {
      const id = categorise(r).id;
      categoryCounts[id] = (categoryCounts[id] ?? 0) + 1;
    }

    const useRoot = declaredRoots.length === 1;
    groups.push({
      traceId,
      spans: rows,
      latestTimestamp: rows.reduce((m, r) => (r.timestamp > m ? r.timestamp : m), rows[0].timestamp),
      agentIds: [...new Set(rows.map(r => r.agent_id).filter(Boolean))].sort(),
      sessionIds: [...new Set(rows.map(r => r.session_id).filter(Boolean))].sort(),
      logGroups: [...new Set(rows.map(r => r.log_group).filter((g): g is string => !!g))].sort(),
      spanCount: rows.length,
      edgeCount,
      orphanCount: orphans.length,
      declaredRootCount: declaredRoots.length,
      errorCount: rows.filter(r => !!r.error_type).length,
      durationMs: useRoot
        ? declaredRoots[0].latency_ms || 0
        : rows.reduce((m, r) => Math.max(m, r.latency_ms || 0), 0),
      durationBasis: useRoot ? 'root-span' : 'longest-span',
      categoryCounts,
    });
  }

  // Newest first. The timestamp format returned is a fixed-width
  // `YYYY-MM-DD HH:MM:SS.mmm`, so a string compare is a chronological compare — and it
  // avoids parsing a value that carries no timezone offset.
  groups.sort((a, b) => b.latestTimestamp.localeCompare(a.latestTimestamp));
  return groups;
}

// ─────────────────────────── Small pieces ───────────────────────────

function Unknown({ title }: { title: string }) {
  return (
    <span className="text-slate-400 cursor-help" title={title}>
      {UNKNOWN}
    </span>
  );
}

function Skeleton() {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 space-y-2">
      {Array.from({ length: 8 }).map((_, i) => (
        <div
          key={i}
          className="h-5 rounded bg-slate-100 animate-pulse"
          style={{ width: `${95 - i * 7}%` }}
        />
      ))}
    </div>
  );
}

/** Durations are printed at the precision the record carries, never rounded to zero. */
function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return UNKNOWN;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 1) return `${ms.toFixed(0)} ms`;
  return `${ms.toFixed(3)} ms`;
}

function CategoryChip({ category, detail }: { category: SpanCategory; detail: string | null }) {
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${category.chip}`}
      title={category.meaning}
    >
      <Icon name={category.icon} className="w-3 h-3" />
      {category.label}
      {detail && <span className="font-mono font-normal opacity-80">{detail}</span>}
    </span>
  );
}

function SpanKindChip({ kind }: { kind: string | null | undefined }) {
  if (!kind) {
    return (
      <span
        className="inline-flex items-center text-[10px] px-1.5 py-0.5 rounded border border-dashed border-slate-300 bg-white text-slate-400 cursor-help whitespace-nowrap"
        title="The record carried no span_kind. Nothing is assumed in its place."
      >
        kind {UNKNOWN}
      </span>
    );
  }
  const chip = SPAN_KIND_CHIP[kind];
  return (
    <span
      className={`inline-flex items-center text-[10px] font-mono px-1.5 py-0.5 rounded border whitespace-nowrap ${
        chip ?? 'bg-white text-slate-600 border-slate-300'
      }`}
      title={chip ? `OpenTelemetry span kind: ${kind}` : `Span kind outside the known OTel set, shown raw: ${kind}`}
    >
      {kind}
    </span>
  );
}

/**
 * Token usage, rendered ONLY for a span that reported it.
 *
 * `!= null` and not truthiness, in both guards: a span that genuinely consumed 0 output
 * tokens reported a measurement, and `if (span.output_tokens)` would hide it. The two
 * counts are independent — a span may report one and not the other — so each is tested
 * separately rather than behind one combined condition.
 *
 * Returns null when neither was reported. There is deliberately no "0 tokens" placeholder
 * and no dash: an absent token count is not a property of this span worth a slot, and a
 * dash here would sit in a row that already carries four correlation dashes and read as
 * another missing id rather than "this span is not a model call".
 */
/**
 * Whether a span reported ANY token count, and so whether the chip has anything to say.
 *
 * Exported and pure so the 0-vs-absent boundary is testable without a DOM — this repo's
 * frontend tests are pure-logic (src/tests/), with no render harness. The boundary is the
 * whole honesty property here: `Boolean(span.input_tokens)` would be false for a measured
 * 0 and hide it, and `span.input_tokens ?? 0` would invent one.
 */
export function spanReportedTokens(span: Pick<AwsAgentTrace, 'input_tokens' | 'output_tokens'>): boolean {
  return span.input_tokens != null || span.output_tokens != null;
}

/**
 * Whether to show prompt-cache counts for a span: only when it reported a NON-ZERO one.
 *
 * Deliberately not "reported any cache count". Measured on the governed fleet, 13 of 332
 * spans carry cache attributes and every single value is zero — caching is instrumented
 * and unused — so showing every reported count would put a `0 cache` chip on those rows
 * and say nothing. A measured zero is still a measurement and stays in the API payload
 * and the tooltip; it just does not earn a chip of its own.
 *
 * The moment a workload actually caches, this starts rendering without a code change.
 */
export function spanUsedCache(
  span: Pick<AwsAgentTrace, 'cache_read_tokens' | 'cache_write_tokens'>,
): boolean {
  return (span.cache_read_tokens ?? 0) > 0 || (span.cache_write_tokens ?? 0) > 0;
}

/**
 * Whether to render the model id separately, i.e. the span carries one AND its own name
 * does not already contain it. Exported for the same reason as `spanReportedTokens`.
 */
export function shouldShowRequestModel(
  span: Pick<AwsAgentTrace, 'request_model' | 'operation_name'>,
): boolean {
  const model = span.request_model;
  if (!model) return false;
  return !span.operation_name.includes(model);
}

function TokenChip({ span }: { span: AwsAgentTrace }) {
  // Narrowed into locals rather than asserted with `!` at the point of use: the whole
  // point of these fields is that null is meaningful, and a non-null assertion is how a
  // reader stops believing that.
  const inTokens = span.input_tokens;
  const outTokens = span.output_tokens;
  if (!spanReportedTokens(span)) return null;
  return (
    <span
      className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded border bg-violet-50 text-violet-700 border-violet-200 whitespace-nowrap"
      title={
        'Token usage this span reported, from its own gen_ai.usage attributes. ' +
        'A count shown here was measured; a count the span did not report is omitted ' +
        'rather than shown as zero.'
      }
    >
      <Icon name="calculator" className="w-3 h-3" />
      {inTokens != null ? `${inTokens.toLocaleString()} in` : `in ${UNKNOWN}`}
      <span className="opacity-50" aria-hidden="true">/</span>
      {outTokens != null ? `${outTokens.toLocaleString()} out` : `out ${UNKNOWN}`}
    </span>
  );
}

/**
 * The model id the span asked for, from `gen_ai.request.model`.
 *
 * Rendered only when the span's own name does not already contain it, so a
 * `chat us.amazon.nova-pro-v1:0` row does not print the model twice — the `model`
 * category chip already shows it there. The case this exists for is the INTERNAL `chat`
 * wrapper span, which names no model at all yet carries the attribute; measured live,
 * that is half of all spans reporting a model.
 */
function RequestModelChip({ span }: { span: AwsAgentTrace }) {
  const model = span.request_model;
  if (!shouldShowRequestModel(span) || !model) return null;
  return (
    <span
      className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded border bg-white text-violet-700 border-violet-200 whitespace-nowrap"
      title={`The span's gen_ai.request.model attribute. Its own name does not contain the model id, so it is shown here.`}
    >
      <Icon name="cpu-chip" className="w-3 h-3" />
      {model}
    </span>
  );
}

// ─────────────────────────── Coverage disclosure ───────────────────────────

function CoverageLegRow({ leg }: { leg: SpanLogGroupLeg }) {
  const cfg = LEG_STATUS_CONFIG[leg.status];
  const kindLabel = LEG_KIND_LABEL[leg.kind] ?? leg.kind;

  return (
    <tr className="align-top hover:bg-slate-50/40">
      <td className="px-4 py-2.5">
        <div className="text-xs font-medium text-slate-900">{kindLabel}</div>
        <div className="font-mono text-[10px] text-slate-400 mt-0.5">{leg.kind}</div>
      </td>
      <td className="px-4 py-2.5">
        {cfg ? (
          <span
            className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${cfg.chip}`}
            title={cfg.meaning}
          >
            <Icon name={cfg.icon} className="w-3 h-3" />
            {cfg.label}
          </span>
        ) : (
          <span
            className="inline-flex items-center gap-1 text-[10px] font-semibold font-mono px-1.5 py-0.5 rounded border bg-slate-100 text-slate-700 border-slate-300"
            title="A coverage status outside the known set. Shown raw rather than mapped onto a known one."
          >
            <Icon name="exclamation-circle" className="w-3 h-3" />
            {leg.status}
          </span>
        )}
        {leg.error_code && (
          <div className="font-mono text-[10px] text-rose-600 mt-1 break-all">{leg.error_code}</div>
        )}
      </td>
      <td className="px-4 py-2.5 text-xs text-slate-700 tabular-nums">{leg.groups_queried}</td>
      <td className="px-4 py-2.5 text-xs tabular-nums">
        {leg.groups_discovered === null || leg.groups_discovered === undefined ? (
          <Unknown title="Discovery did not complete, so how many groups of this kind exist is unknown. This is not a discovered zero." />
        ) : (
          <span className="text-slate-700">{leg.groups_discovered}</span>
        )}
      </td>
      <td className="px-4 py-2.5 text-xs tabular-nums">
        {leg.groups_skipped > 0 ? (
          <span className="text-amber-700 font-semibold" title="Groups that exist but were dropped by the per-query log-group limit. Every count on this page is therefore a floor.">
            {leg.groups_skipped}
          </span>
        ) : (
          <span className="text-slate-400">0</span>
        )}
      </td>
      <td className="px-4 py-2.5 text-xs tabular-nums">
        {leg.spans_found === null || leg.spans_found === undefined ? (
          <Unknown
            title={
              cfg?.measured
                ? 'This leg was read but reported no span count.'
                : 'This leg was not read, so it did not find zero spans — it found out nothing.'
            }
          />
        ) : !cfg?.measured ? (
          // Defensive: the contract says spans_found is null on any non-read status. If a
          // number ever arrives anyway, show it AND say it is not a measurement rather
          // than hiding it or treating it as one.
          <span
            className="text-amber-700 font-semibold cursor-help"
            title="A span count arrived on a leg whose status is not `read`. It is shown as returned, but the leg was not read, so it is not a measurement."
          >
            {leg.spans_found}
            <span className="ml-1 font-normal">(unread leg)</span>
          </span>
        ) : (
          <span className="text-slate-900 font-medium">{leg.spans_found}</span>
        )}
      </td>
    </tr>
  );
}

function CoveragePanel({ data }: { data: AwsAgentTracesResponse }) {
  const coverage = data.coverage ?? null;

  // A missing coverage object is NOT complete coverage. Say so loudly.
  if (!coverage) {
    return (
      <div className="rounded-xl border border-dashed border-violet-400 bg-violet-50/60 px-4 py-3 flex items-start gap-2">
        <Icon name="eye-slash" className="w-5 h-5 text-violet-500 flex-shrink-0 mt-0.5" />
        <div>
          <div className="text-sm font-semibold text-violet-900">Coverage was not reported</div>
          <p className="text-[11px] text-violet-800 mt-1 leading-relaxed">
            The response carried no coverage object, which means the sweep failed before it was
            planned — not that every span log group was read. How much of the estate the spans
            below represent is unknown, so treat every count on this page as a floor of unknown
            depth.
          </p>
        </div>
      </div>
    );
  }

  const unread = coverage.legs.filter(l => l.status !== 'read');

  return (
    <div
      className={`rounded-xl border shadow-sm overflow-hidden ${
        coverage.complete ? 'border-slate-200/60 bg-white/80 backdrop-blur-sm' : 'border-rose-300 bg-rose-50/40'
      }`}
    >
      <div className="px-5 py-3 border-b border-slate-100 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <Icon
              name={coverage.complete ? 'check-circle' : 'exclamation-triangle'}
              className={`w-4 h-4 ${coverage.complete ? 'text-emerald-500' : 'text-rose-500'}`}
            />
            {coverage.complete
              ? 'Coverage complete — every span log group that exists was queried and read'
              : 'Coverage incomplete — part of the estate was not read'}
          </h2>
          <p className="text-[11px] text-slate-600 mt-1 leading-relaxed max-w-3xl">
            {coverage.complete ? (
              <>
                {coverage.groups_queried} span log group
                {coverage.groups_queried === 1 ? '' : 's'} queried, none skipped. The trace list
                below is the whole of what these groups hold for this window.
              </>
            ) : (
              <>
                {unread.length > 0 && (
                  <>
                    Unread:{' '}
                    {unread
                      .map(
                        l =>
                          `${LEG_KIND_LABEL[l.kind] ?? l.kind} — ${
                            LEG_STATUS_CONFIG[l.status]?.label ?? l.status
                          }${l.error_code ? ` (${l.error_code})` : ''}`,
                      )
                      .join('; ')}
                    .{' '}
                  </>
                )}
                {coverage.groups_skipped > 0 && (
                  <>
                    {coverage.groups_skipped} existing group
                    {coverage.groups_skipped === 1 ? '' : 's'} were dropped by the{' '}
                    {coverage.group_limit}-group-per-query AWS limit.{' '}
                  </>
                )}
                Spans from the groups named above are absent from every list and count on this
                page. The trace list is a floor, not an inventory.
              </>
            )}
          </p>
        </div>
        <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 whitespace-nowrap">
          limit {coverage.group_limit}/query
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-slate-50/80 text-[10px] text-slate-500 uppercase tracking-wide">
              <th scope="col" className="px-4 py-2 text-left font-medium">Log group set</th>
              <th scope="col" className="px-4 py-2 text-left font-medium">Read outcome</th>
              <th scope="col" className="px-4 py-2 text-left font-medium">Queried</th>
              <th scope="col" className="px-4 py-2 text-left font-medium">Discovered</th>
              <th scope="col" className="px-4 py-2 text-left font-medium">Skipped</th>
              <th scope="col" className="px-4 py-2 text-left font-medium">Spans found</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {coverage.legs.map(leg => (
              <CoverageLegRow key={`${leg.kind}-${leg.status}`} leg={leg} />
            ))}
            {coverage.legs.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-xs text-slate-500">
                  The coverage object carried no legs, so which groups were swept is unknown.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* The legend is where `denied` stops looking like `absent` for every reader,
          including one who cannot distinguish the hues. */}
      <div className="px-5 py-3 border-t border-slate-100 bg-slate-50/50">
        <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-2">
          What each read outcome means
        </div>
        <dl className="grid grid-cols-1 lg:grid-cols-2 gap-x-6 gap-y-1.5">
          {Object.entries(LEG_STATUS_CONFIG).map(([status, cfg]) => (
            <div key={status} className="flex items-start gap-2">
              <dt className="flex-shrink-0 mt-0.5">
                <span
                  className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap ${cfg.chip}`}
                >
                  <Icon name={cfg.icon} className="w-3 h-3" />
                  {cfg.label}
                </span>
              </dt>
              <dd className="text-[11px] text-slate-600 leading-relaxed">{cfg.meaning}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

// ─────────────────────────── What this cannot show ───────────────────────────

/**
 * A permanent panel, not an error state. An auditor will ask for each of these, and an
 * unstated absence reads as a covered one — so the gaps are named on the page, in the
 * same weight as the data. Each item says what the SPAN RECORD carries, which is a
 * structural fact about the feed and not an observation about this account.
 */
function WhatThisCannotShow() {
  const gaps: { icon: IconName; title: string; body: string }[] = [
    {
      icon: 'scale',
      title: 'No allow / deny decisions',
      body:
        'No span in this feed is a policy evaluation. Guardrail activity is published only as CloudWatch counters (InvocationsIntervened, InvocationsBlocked), which carry no trace id and no span id — so an intervention cannot be joined to the call it affected, in either direction. "Policy passes" is therefore not answerable from this page.',
    },
    {
      icon: 'finger-print',
      title: 'No identity or permission context',
      body:
        'A span carries the agent runtime ARN and its session id — not the human or IAM principal that triggered the invocation, not the execution role in force, and not the session policy at the time of the action. "Who" here means which agent, never which person.',
    },
    {
      icon: 'puzzle-piece',
      title: 'No MCP or Gateway tool spans',
      body:
        'The tool spans present are the agent framework’s own execute_tool spans from inside the runtime container. A Gateway or MCP tool call appears here only if it exports spans into these same log groups; none in the returned set do.',
    },
    {
      icon: 'document-text',
      title: 'No prompt or completion content',
      body:
        'The endpoint returns none, by design, and none is rendered. "What" is the operation invoked and the downstream API reached — not the text exchanged with the model.',
    },
    {
      icon: 'eye-slash',
      title: 'Only runtimes that export spans are visible',
      body:
        'A span exists here because a runtime was configured to deliver it. A runtime with observability disabled produces no log group and no spans, so it cannot appear in any list on this page — its absence is not evidence that it did nothing.',
    },
  ];

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
      <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
        <Icon name="information-circle" className="w-4 h-4 text-slate-400" />
        What these traces cannot show
      </h2>
      <p className="text-[11px] text-slate-500 mt-1 mb-3 max-w-3xl leading-relaxed">
        These dimensions are not present in the span records, so they are not on this page and
        are not inferred anywhere on it. The gap itself is an audit finding and is stated here
        rather than left to be discovered.
      </p>
      <dl className="grid grid-cols-1 lg:grid-cols-2 gap-x-6 gap-y-3">
        {gaps.map(gap => (
          <div key={gap.title} className="flex items-start gap-2">
            <dt className="flex-shrink-0 mt-0.5">
              <Icon name={gap.icon} className="w-4 h-4 text-slate-400" />
            </dt>
            <dd>
              <div className="text-xs font-semibold text-slate-800">{gap.title}</div>
              <p className="text-[11px] text-slate-600 leading-relaxed mt-0.5">{gap.body}</p>
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-[11px] text-slate-500 mt-4 pt-3 border-t border-slate-100 leading-relaxed">
        For the control-by-control state of the audit trail itself, with the AWS API call behind
        each observation, see{' '}
        <Link to="/govern/audit/posture" className="text-indigo-600 hover:text-indigo-800">
          Non-Repudiation Posture
        </Link>
        .
      </p>
    </div>
  );
}

// ─────────────────────────── Trace list ───────────────────────────

function TraceListRow({
  group,
  selected,
  onSelect,
}: {
  group: TraceGroup;
  selected: boolean;
  onSelect: () => void;
}) {
  const hasChildren = group.edgeCount > 0;

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`w-full text-left px-4 py-3 border-b border-slate-100 last:border-b-0 transition-colors ${
        selected ? 'bg-indigo-50/70 border-l-2 border-l-indigo-500' : 'hover:bg-slate-50/70 border-l-2 border-l-transparent'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-medium text-slate-900 truncate">
            {group.agentIds.length === 0 ? (
              <Unknown title="No span in this trace named an agent." />
            ) : group.agentIds.length === 1 ? (
              group.agentIds[0]
            ) : (
              `${group.agentIds.length} agents: ${group.agentIds.join(', ')}`
            )}
          </div>
          <div className="font-mono text-[10px] text-slate-400 mt-0.5 truncate">{group.traceId}</div>
        </div>
        <div className="text-right flex-shrink-0">
          <div className="text-xs font-semibold text-slate-900 tabular-nums">
            {formatMs(group.durationMs)}
          </div>
          <div
            className="text-[9px] text-slate-400 cursor-help"
            title={
              group.durationBasis === 'root-span'
                ? 'The duration of the single root span in this trace, exactly as the record reported it. It is not necessarily the longest span: the AgentCore service span and the container span beneath it measure different things, and on real traces the child can be longer.'
                : 'This trace has no root span in the returned set, so there is no enveloping duration to show. The longest span is shown instead. Span durations are never summed: nested spans overlap.'
            }
          >
            {group.durationBasis === 'root-span' ? 'root span' : 'longest span'}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 mt-2">
        <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 whitespace-nowrap">
          <Icon name="queue-list" className="w-3 h-3" />
          {group.spanCount} span{group.spanCount === 1 ? '' : 's'}
        </span>
        {hasChildren ? (
          <span
            className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 whitespace-nowrap"
            title={`${group.edgeCount} span${group.edgeCount === 1 ? '' : 's'} in this trace name a parent that is also in the returned set, so a call hierarchy can be built.`}
          >
            <Icon name="share" className="w-3 h-3" />
            {group.edgeCount} child{group.edgeCount === 1 ? '' : 'ren'}
          </span>
        ) : (
          <span
            className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-white text-slate-500 border border-dashed border-slate-300 whitespace-nowrap"
            title="No span in this trace names a parent that is also in the returned set, so there is no hierarchy to draw. Children may exist in a log group that was not read, or outside this window."
          >
            <Icon name="circle" className="w-3 h-3" />
            no children returned
          </span>
        )}
        {group.orphanCount > 0 && (
          <span
            className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-dashed border-amber-400 whitespace-nowrap"
            title="These spans name a parent that is not in the returned set. They are rendered as roots with that stated, never reparented."
          >
            <Icon name="link-slash" className="w-3 h-3" />
            {group.orphanCount} orphan{group.orphanCount === 1 ? '' : 's'}
          </span>
        )}
        {(group.categoryCounts.tool ?? 0) > 0 && (
          <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 whitespace-nowrap">
            <Icon name="wrench-screwdriver" className="w-3 h-3" />
            {group.categoryCounts.tool} tool
          </span>
        )}
        {group.errorCount > 0 && (
          <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 whitespace-nowrap">
            <Icon name="exclamation-triangle" className="w-3 h-3" />
            {group.errorCount} error{group.errorCount === 1 ? '' : 's'}
          </span>
        )}
      </div>

      <div
        className="font-mono text-[10px] text-slate-400 mt-1.5"
        title="The newest span timestamp in this trace, printed exactly as the record returned it. The record carries no timezone offset, so none is assumed."
      >
        {group.latestTimestamp}
      </div>
    </button>
  );
}

// ─────────────────────────── Call tree ───────────────────────────

const ROOT_REASON_CONFIG: Record<RootReason, { label: string; icon: IconName; chip: string; meaning: string } | null> = {
  // A genuine root needs no marker.
  declared: null,
  orphan: {
    label: 'Parent not returned',
    icon: 'link-slash',
    chip: 'bg-amber-50 text-amber-800 border-dashed border-amber-400',
    meaning:
      'This span names a parent span id that is not in the returned set, so where it hangs is unknown. It is shown at the top level with that stated. It has NOT been attached to any other span — inventing that edge would falsify the trace.',
  },
  unreachable: {
    label: 'Cycle — not placed',
    icon: 'exclamation-triangle',
    chip: 'bg-rose-50 text-rose-700 border-dashed border-rose-400',
    meaning:
      'The parent references around this span form a loop, so it cannot be placed in a tree. It is listed flat rather than dropped.',
  },
};

function SpanTreeRow({ node, maxLatencyMs }: { node: TreeNode; maxLatencyMs: number }) {
  const { span, depth, rootReason, childCount } = node;
  const category = categorise(span);
  const detail = category.detail?.(span.operation_name || '') ?? null;
  const rootCfg = rootReason ? ROOT_REASON_CONFIG[rootReason] : null;

  const latency = span.latency_ms ?? 0;
  const barPct = maxLatencyMs > 0 ? Math.max(0.5, (latency / maxLatencyMs) * 100) : 0;

  return (
    <div
      className={`flex items-start gap-3 px-4 py-2 border-b border-slate-100 last:border-b-0 hover:bg-slate-50/60 ${
        rootCfg ? 'bg-amber-50/20' : ''
      }`}
    >
      {/* Indent + elbow. Indentation IS the hierarchy; the glyph is the second,
          non-colour signal that this row is a child of the row above its chain. */}
      <div className="flex items-start flex-shrink-0" style={{ paddingLeft: `${depth * 18}px` }}>
        {depth > 0 && (
          <span className="font-mono text-slate-300 text-xs leading-5 select-none mr-1" aria-hidden="true">
            {node.isLastChild ? '└' : '├'}
          </span>
        )}
        <Icon name={category.icon} className="w-4 h-4 text-slate-400 mt-0.5" />
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <CategoryChip category={category} detail={detail} />
          <SpanKindChip kind={span.span_kind} />
          <RequestModelChip span={span} />
          <TokenChip span={span} />
          {spanUsedCache(span) && (
            <span
              className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded border bg-sky-50 text-sky-700 border-sky-200 whitespace-nowrap"
              title="Prompt-cache tokens this span reported. Shown only when non-zero: the fleet reports cache attributes that are all zero, so a chip on those rows would say nothing."
            >
              <Icon name="circle-stack" className="w-3 h-3" />
              {(span.cache_read_tokens ?? 0).toLocaleString()} cache rd
              {(span.cache_write_tokens ?? 0) > 0 && (
                <>
                  <span className="opacity-50" aria-hidden="true">/</span>
                  {(span.cache_write_tokens ?? 0).toLocaleString()} wr
                </>
              )}
            </span>
          )}
          {childCount > 0 && (
            <span
              className="text-[10px] text-slate-400 whitespace-nowrap"
              title={`${childCount} child span${childCount === 1 ? '' : 'ren'} of this span are in the returned set.`}
            >
              {childCount} child{childCount === 1 ? '' : 'ren'}
            </span>
          )}
          {span.error_type && (
            <span
              className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-rose-50 text-rose-700 border-rose-300 whitespace-nowrap"
              title="The span's OpenTelemetry status reported a failure. This is the error type it carried."
            >
              <Icon name="exclamation-triangle" className="w-3 h-3" />
              {span.error_type}
            </span>
          )}
        </div>

        <div className="text-xs font-medium text-slate-900 mt-1 break-words">
          {span.operation_name || <Unknown title="The record carried no operation name." />}
        </div>

        {rootCfg && (
          <div className="mt-1 flex items-start gap-1.5">
            <span
              className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border whitespace-nowrap flex-shrink-0 ${rootCfg.chip}`}
            >
              <Icon name={rootCfg.icon} className="w-3 h-3" />
              {rootCfg.label}
            </span>
            <span className="text-[10px] text-amber-800 leading-relaxed">
              {rootReason === 'orphan' ? (
                <>
                  names parent <span className="font-mono">{span.parent_span_id}</span>, which is not
                  in this result set. Shown at the top level; not reparented.
                </>
              ) : (
                rootCfg.meaning
              )}
            </span>
          </div>
        )}

        {/* Correlation keys, verbatim. An absent key is an absent key, not an empty one. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1 font-mono text-[10px] text-slate-400">
          <span title="This span's own id.">span {span.span_id}</span>
          <span title="The parent span id the record carried. '—' means the record carried none, which makes this a root span.">
            parent {span.parent_span_id || UNKNOWN}
          </span>
          <span title="The AgentCore runtime session this span was attributed to. '—' means the exporter attributed it to none.">
            session {span.session_id || UNKNOWN}
          </span>
          <span title="The InvokeAgentRuntime request id — the join key to CloudTrail. '—' means the record carried none.">
            request {span.request_id || UNKNOWN}
          </span>
          <span title="The span log group this record was read from.">
            {span.log_group || UNKNOWN}
          </span>
        </div>
      </div>

      {/* Duration bar. One shared baseline across every row, scaled to the longest span in
          this trace, so the bars are comparable to each other and to nothing else. */}
      <div className="w-40 flex-shrink-0">
        <div className="text-[11px] font-semibold text-slate-800 tabular-nums text-right">
          {formatMs(latency)}
        </div>
        <div
          className="h-1.5 mt-1 rounded-full bg-slate-100 overflow-hidden"
          title={`${formatMs(latency)} — bar scaled against the longest span in this trace (${formatMs(maxLatencyMs)}).`}
        >
          <div className="h-full rounded-full bg-indigo-400" style={{ width: `${barPct}%` }} />
        </div>
        <div className="font-mono text-[9px] text-slate-400 mt-0.5 text-right">{span.timestamp}</div>
      </div>
    </div>
  );
}

function CallTreeCard({ group }: { group: TraceGroup }) {
  const tree = useMemo(() => buildCallTree(group.spans), [group.spans]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-5 py-3 border-b border-slate-100">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900">Call tree</h2>
            <p className="font-mono text-[10px] text-slate-400 mt-0.5 break-all">{group.traceId}</p>
          </div>
          <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 whitespace-nowrap flex-shrink-0">
            {tree.nodes.length} span{tree.nodes.length === 1 ? '' : 's'}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-[11px] text-slate-500">
          <span>
            Agent:{' '}
            <span className="text-slate-800 font-medium">
              {group.agentIds.length ? group.agentIds.join(', ') : UNKNOWN}
            </span>
          </span>
          <span>
            Session{group.sessionIds.length === 1 ? '' : 's'}:{' '}
            {group.sessionIds.length ? (
              <span className="font-mono text-slate-700">{group.sessionIds.join(', ')}</span>
            ) : (
              <Unknown title="No span in this trace was attributed to a session." />
            )}
          </span>
          <span>
            Log group{group.logGroups.length === 1 ? '' : 's'}:{' '}
            <span className="font-mono text-slate-700">
              {group.logGroups.length ? group.logGroups.join(', ') : UNKNOWN}
            </span>
          </span>
        </div>
      </div>

      {/* Structural caveats about THIS tree, above the tree, not under it. */}
      {(tree.orphanRoots > 0 || tree.unreachable > 0 || tree.declaredRoots > 1) && (
        <div className="px-5 py-2.5 bg-amber-50/60 border-b border-amber-200 space-y-1">
          {tree.declaredRoots > 1 && (
            <p className="text-[11px] text-amber-900 leading-relaxed flex items-start gap-1.5">
              <Icon name="information-circle" className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
              {tree.declaredRoots} spans in this trace carry no parent, so the trace has{' '}
              {tree.declaredRoots} roots rather than one. They are shown side by side; no single
              root is chosen and none is synthesised to join them.
            </p>
          )}
          {tree.orphanRoots > 0 && (
            <p className="text-[11px] text-amber-900 leading-relaxed flex items-start gap-1.5">
              <Icon name="link-slash" className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
              {tree.orphanRoots} span{tree.orphanRoots === 1 ? '' : 's'} name
              {tree.orphanRoots === 1 ? 's' : ''} a parent that is not in the returned set — it may be outside this window, in a log group that was not
              read, or past the row limit. {tree.orphanRoots === 1 ? 'It is' : 'They are'} shown at
              the top level and marked. Attaching {tree.orphanRoots === 1 ? 'it' : 'them'} to a
              plausible span would invent an edge this trace does not contain.
            </p>
          )}
          {tree.unreachable > 0 && (
            <p className="text-[11px] text-rose-800 leading-relaxed flex items-start gap-1.5">
              <Icon name="exclamation-triangle" className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
              {tree.unreachable} span{tree.unreachable === 1 ? '' : 's'} could not be placed because
              the parent references form a loop. {tree.unreachable === 1 ? 'It is' : 'They are'}{' '}
              listed flat rather than dropped.
            </p>
          )}
        </div>
      )}

      <div>
        {tree.nodes.map(node => (
          <SpanTreeRow key={node.span.span_id} node={node} maxLatencyMs={tree.maxLatencyMs} />
        ))}
      </div>

      <div className="px-5 py-2 border-t border-slate-100 text-[11px] text-slate-500 leading-relaxed">
        Hierarchy built from each record&apos;s own <span className="font-mono">parent_span_id</span>.
        Sibling order is the span&apos;s timestamp. Duration bars are scaled to the longest span in
        this trace ({formatMs(tree.maxLatencyMs)}) and are not comparable across traces. Span
        durations are never summed — nested spans overlap.
      </div>
    </div>
  );
}

// ─────────────────────────── Page ───────────────────────────

/**
 * `embedded` swaps the page chrome for a section header so this component can be mounted as
 * a TAB of an Audit & Incidents workspace as well as served on its own route. WRAPPER ONLY.
 *
 * The lookback-window selector lives in `actions`, which `AuditEmbedLayout` keeps for exactly
 * this reason: dropping `actions` when embedded would leave the window pinned at its default
 * with no visible control, and a trace list silently fixed to one window is worse than one
 * that says which window it is showing.
 */
export default function AgentTraceExplorer({ embedded = false }: { embedded?: boolean } = {}) {
  const Shell = embedded ? AuditEmbedLayout : GovernPageLayout;
  const [days, setDays] = useState<number>(WINDOW_DEFAULT);
  const { loading, refreshing, data, error, refresh, live } = useAgentTraces(days);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [onlyWithHierarchy, setOnlyWithHierarchy] = useState(false);
  const [search, setSearch] = useState('');

  const spans = data?.traces ?? [];
  const groups = useMemo(() => groupByTrace(spans), [spans]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return groups.filter(g => {
      if (onlyWithHierarchy && g.edgeCount === 0) return false;
      if (!q) return true;
      return (
        g.traceId.toLowerCase().includes(q) ||
        g.agentIds.some(a => a.toLowerCase().includes(q)) ||
        g.sessionIds.some(s => s.toLowerCase().includes(q)) ||
        g.spans.some(s => (s.operation_name || '').toLowerCase().includes(q))
      );
    });
  }, [groups, onlyWithHierarchy, search]);

  /**
   * Which trace opens. A pure UI affordance, not a claim about the data: the newest trace
   * in this estate is usually a lone service span with nothing beneath it, and opening the
   * tree on a single row makes the feature look broken. So the newest trace that actually
   * HAS a hierarchy is preferred, falling back to the newest trace of any shape. The list
   * order itself is always strictly newest-first and is never reordered by this.
   */
  useEffect(() => {
    if (filtered.length === 0) {
      setSelectedTraceId(null);
      return;
    }
    if (selectedTraceId && filtered.some(g => g.traceId === selectedTraceId)) return;
    setSelectedTraceId((filtered.find(g => g.edgeCount > 0) ?? filtered[0]).traceId);
  }, [filtered, selectedTraceId]);

  const selected = useMemo(
    () => filtered.find(g => g.traceId === selectedTraceId) ?? null,
    [filtered, selectedTraceId],
  );

  /** Category tallies over the RETURNED rows. Labelled as such wherever shown. */
  const categoryTotals = useMemo(() => {
    const tally: Record<string, number> = {};
    for (const s of spans) {
      const id = categorise(s).id;
      tally[id] = (tally[id] ?? 0) + 1;
    }
    return tally;
  }, [spans]);

  const spansWithParent = useMemo(() => spans.filter(s => !!s.parent_span_id).length, [spans]);
  const truncated = !!data && data.total_count > spans.length;
  const sourceCfg = data ? SOURCE_CONFIG[data.source] ?? null : null;

  const badge = loading ? (
    <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
      <Icon name="spinner" className="w-3 h-3 animate-spin" />
      Reading spans
    </span>
  ) : !data ? (
    <span
      className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-rose-50 text-rose-700 border border-rose-200 cursor-help"
      title="GET /api/v1/govern/agentcore/traces returned nothing. No span is shown and none is inferred."
    >
      <Icon name="exclamation-triangle" className="w-3 h-3" />
      Unavailable
    </span>
  ) : (
    <LiveDataBadge
      source={data.source || 'CloudWatch Logs Insights'}
      detail={`${spans.length} span${spans.length === 1 ? '' : 's'} read from ${data.source} over ${data.window_days} day(s).`}
      live={live}
    />
  );

  return (
    <Shell
      title="Agent Trace Explorer"
      description="The call hierarchy of each agent invocation, span by span: which tool the agent invoked, which model it called, and which downstream API that reached. Read from the AgentCore span log groups via CloudWatch Logs Insights."
      backPath="/govern/audit"
      backLabel="Audit & Incidents"
      badge={badge}
      actions={
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1" role="group" aria-label="Lookback window">
            <span className="text-[11px] text-slate-500 mr-1">Window</span>
            {WINDOW_OPTIONS.map(opt => (
              <button
                key={opt}
                type="button"
                onClick={() => setDays(opt)}
                aria-pressed={days === opt}
                className={`text-xs px-2.5 py-1 rounded-lg border ${
                  days === opt
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {opt}d
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={refresh}
            disabled={loading || refreshing}
            className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50 flex items-center gap-1"
          >
            <Icon name="arrow-path" className={`w-3 h-3 ${loading || refreshing ? 'animate-spin' : ''}`} />
            Re-read
          </button>
          <Link
            to="/govern/audit/posture"
            className="text-xs text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
          >
            Non-repudiation posture
            <Icon name="arrow-right" className="w-3 h-3" />
          </Link>
        </div>
      }
    >
      <div className="space-y-4">
        {/* A read that threw says so, with the reason, and nothing is rendered beneath it. */}
        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3">
            <div className="flex items-start gap-2">
              <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5" />
              <div>
                <div className="text-sm font-semibold text-rose-800">The span read did not complete</div>
                <p className="text-[11px] text-rose-700 mt-1 leading-relaxed break-words">{error}</p>
                <p className="text-[11px] text-rose-700 mt-1 leading-relaxed">
                  No trace is shown. An unreachable endpoint is not an empty window, and no previous
                  read is left on screen to stand in for this one.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* The backend's own prose, verbatim — it states which groups were swept and why. */}
        {data?.note && (
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3 flex items-start gap-2">
            <Icon name="information-circle" className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
            <div>
              <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide">
                Note from the source
              </div>
              <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">{data.note}</p>
            </div>
          </div>
        )}

        {loading ? (
          <Skeleton />
        ) : !data ? (
          !error && (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8 text-center">
              <Icon name="document-magnifying-glass" className="w-10 h-10 text-slate-300 mx-auto mb-3" />
              <div className="text-sm font-semibold text-slate-700 mb-1">No response body returned</div>
              <p className="text-xs text-slate-500 max-w-2xl mx-auto leading-relaxed">
                GET /api/v1/govern/agentcore/traces produced no response. Nothing is inferred in its
                place.
              </p>
            </div>
          )
        ) : (
          <>
            {/* Coverage first: what follows is only as complete as this says it is. */}
            <CoveragePanel data={data} />

            {/* `window_queried=false` makes every count below an unknown, not a measurement. */}
            {data.window_queried === false && (
              <div className="rounded-xl border border-dashed border-violet-400 bg-violet-50/60 px-4 py-3 flex items-start gap-2">
                <Icon name="eye-slash" className="w-5 h-5 text-violet-500 flex-shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-semibold text-violet-900">
                    This window was not fully queried
                  </div>
                  <p className="text-[11px] text-violet-800 mt-1 leading-relaxed">
                    The backend reports <span className="font-mono">window_queried=false</span>: either
                    no query completed over this window, or one completed over only part of the span
                    log groups. Any count on this page is therefore a floor over an unknown total, and
                    an absence here is not evidence that nothing happened.
                  </p>
                </div>
              </div>
            )}

            {truncated && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3 flex items-start gap-2">
                <Icon name="funnel" className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
                <p className="text-[11px] text-amber-900 leading-relaxed">
                  The window holds {data.total_count} spans and {spans.length} were returned (row limit{' '}
                  {ROW_LIMIT}). The trace list below is a page of the window, not all of it, and a
                  trace may be missing spans that were cut by the limit — which is one reason a span
                  can show &quot;parent not returned&quot;.
                </p>
              </div>
            )}

            {/* Tiles. Every one is a count over the RETURNED rows and says so. */}
            <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
              <StatCard
                label="Traces"
                value={groups.length}
                sub={`distinct trace_id in ${spans.length} returned span${spans.length === 1 ? '' : 's'}`}
                variant={groups.length > 0 ? 'default' : 'muted'}
                icon={<Icon name="queue-list" className={`w-4 h-4 ${groups.length > 0 ? 'text-slate-500' : 'text-slate-300'}`} />}
              />
              <StatCard
                label="Spans returned"
                value={spans.length}
                sub={data.total_count === spans.length ? `all in the ${data.window_days}-day window` : `of ${data.total_count} in the window`}
                variant={spans.length > 0 ? 'default' : 'muted'}
                icon={<Icon name="chart-bar" className={`w-4 h-4 ${spans.length > 0 ? 'text-slate-500' : 'text-slate-300'}`} />}
              />
              <StatCard
                label="With a parent"
                value={spansWithParent}
                sub="carry parent_span_id"
                variant={spansWithParent > 0 ? 'info' : 'muted'}
                icon={<Icon name="share" className={`w-4 h-4 ${spansWithParent > 0 ? 'text-blue-500' : 'text-slate-300'}`} />}
              />
              {TILE_CATEGORY_IDS.map(id => {
                const cfg = SPAN_CATEGORIES.find(c => c.id === id)!;
                const count = categoryTotals[id] ?? 0;
                return (
                  <StatCard
                    key={id}
                    label={cfg.label}
                    value={count}
                    sub="spans in the returned rows"
                    variant={count > 0 ? 'default' : 'muted'}
                    icon={<Icon name={cfg.icon} className={`w-4 h-4 ${count > 0 ? 'text-slate-500' : 'text-slate-300'}`} />}
                  />
                );
              })}
            </div>

            {/* Honest empty state, keyed on the backend's own source value. */}
            {spans.length === 0 ? (
              <div
                className={`rounded-xl border px-5 py-6 ${
                  sourceCfg?.tone ?? 'border-slate-200 bg-slate-50/70 text-slate-700'
                }`}
              >
                <div className="flex items-start gap-3">
                  <Icon
                    name={sourceCfg?.icon ?? 'exclamation-circle'}
                    className="w-6 h-6 flex-shrink-0 mt-0.5"
                  />
                  <div>
                    <div className="text-sm font-semibold">
                      {sourceCfg?.title ?? 'No spans returned, and the source value is unrecognised'}
                    </div>
                    <p className="text-[11px] mt-1 leading-relaxed max-w-3xl">
                      {sourceCfg?.body ??
                        'The response reported a source outside the known set, so why this window is empty cannot be stated. Treat the zero as an unknown, not as a measurement.'}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-3 text-[10px] font-mono opacity-80">
                      <span>source={data.source}</span>
                      <span>window_days={data.window_days}</span>
                      <span>window_queried={String(data.window_queried ?? UNKNOWN)}</span>
                      <span>coverage.complete={String(data.coverage?.complete ?? UNKNOWN)}</span>
                    </div>
                    <p className="text-[11px] mt-2 leading-relaxed">
                      {data.latest_span_at ? (
                        <>
                          The newest span in the groups that were read is dated{' '}
                          <span className="font-mono">{data.latest_span_at}</span>, so data does exist
                          — try a longer window.
                        </>
                      ) : (
                        <>
                          The newest-span probe returned nothing, so whether spans exist outside this
                          window is unknown. That is not the same as there being none.
                        </>
                      )}
                    </p>
                    {sourceCfg && !sourceCfg.measuredAbsence && (
                      <p className="text-[11px] mt-2 font-semibold leading-relaxed">
                        Do not read this as zero agent activity. Nothing was measured.
                      </p>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 xl:grid-cols-[22rem_minmax(0,1fr)] gap-4 items-start">
                {/* Trace list */}
                <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-100">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h2 className="text-sm font-semibold text-slate-900">Traces</h2>
                        <p className="text-[11px] text-slate-500 mt-0.5">
                          Newest first, grouped by trace id.
                        </p>
                      </div>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 whitespace-nowrap flex-shrink-0">
                        {filtered.length} of {groups.length}
                      </span>
                    </div>
                    <label className="mt-2 block">
                      <span className="sr-only">Filter traces</span>
                      <input
                        type="search"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        placeholder="Filter by agent, trace id, session, operation"
                        className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-indigo-300"
                      />
                    </label>
                    <label className="mt-2 flex items-center gap-2 text-[11px] text-slate-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={onlyWithHierarchy}
                        onChange={e => setOnlyWithHierarchy(e.target.checked)}
                        className="rounded border-slate-300"
                      />
                      Only traces with a call hierarchy
                    </label>
                    {refreshing && (
                      <div className="mt-2 inline-flex items-center gap-1.5 text-[10px] text-slate-500">
                        <Icon name="spinner" className="w-3 h-3 animate-spin" />
                        Re-reading — rows shown are the previous read
                      </div>
                    )}
                  </div>
                  <div className="max-h-[42rem] overflow-y-auto">
                    {filtered.map(group => (
                      <TraceListRow
                        key={group.traceId}
                        group={group}
                        selected={group.traceId === selectedTraceId}
                        onSelect={() => setSelectedTraceId(group.traceId)}
                      />
                    ))}
                    {filtered.length === 0 && (
                      <div className="px-4 py-8 text-center text-xs text-slate-500">
                        No trace matches the filter. {groups.length} trace
                        {groups.length === 1 ? '' : 's'} were returned in total.
                      </div>
                    )}
                  </div>
                </div>

                {/* Call tree + legend */}
                <div className="space-y-4 min-w-0">
                  {selected ? (
                    <CallTreeCard group={selected} />
                  ) : (
                    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-8 text-center">
                      <Icon name="queue-list" className="w-9 h-9 text-slate-300 mx-auto mb-2" />
                      <div className="text-sm font-semibold text-slate-700">Select a trace</div>
                      <p className="text-xs text-slate-500 mt-1">
                        Pick a trace on the left to see its call tree.
                      </p>
                    </div>
                  )}

                  {/* How a span's category is decided — in words, on the page. */}
                  <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
                    <h2 className="text-sm font-semibold text-slate-900">What each span label means</h2>
                    <p className="text-[11px] text-slate-500 mt-0.5 mb-3 leading-relaxed">
                      The label is derived from the span&apos;s operation name and OTel kind — the
                      only two fields that carry it. Rules are applied in this order, first match
                      wins.
                    </p>
                    <dl className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2">
                      {[...SPAN_CATEGORIES, SPAN_FALLBACK].map(cat => (
                        <div key={cat.id} className="flex items-start gap-2">
                          <dt className="flex-shrink-0 mt-0.5">
                            <CategoryChip category={cat} detail={null} />
                          </dt>
                          <dd className="text-[11px] text-slate-600 leading-relaxed">{cat.meaning}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                </div>
              </div>
            )}

            <WhatThisCannotShow />

            <div className="text-[11px] text-slate-500 px-1">
              Source: <span className="font-mono">{data.source}</span>
              {' · '}
              <span className="font-mono">
                GET /api/v1/govern/agentcore/traces?days={data.window_days}&amp;limit={ROW_LIMIT}
              </span>
            </div>
          </>
        )}
      </div>
    </Shell>
  );
}

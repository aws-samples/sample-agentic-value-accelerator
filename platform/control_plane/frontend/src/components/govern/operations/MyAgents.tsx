/**
 * MyAgents — "show me my agent", for the agent BUILDER.
 *
 * WHY THIS EXISTS NOW AND NOT BEFORE
 * ----------------------------------
 * The AI Ops hub carried a stated absence saying this workspace was deliberately not built,
 * because "almost no invocation on this account is attributable to a named agent and nothing
 * writes the use-case tag that would make it so, so the page would ship empty". HALF of that
 * is now false, and the false half is why the decision changed:
 *
 *   RESOURCE-level attribution is READABLE, and "Nothing writes the tag" was never true.
 *   THAT is the half that justified building this page, and it still holds: a writer for
 *   `ava:use-case-id` demonstrably exists, the gap was a read grant, and the
 *   cost-allocation tag was activated 2026-10-26. The read itself works —
 *   `GET /govern/fleet/summary` returns `use_case_resolution_measured: true` and an
 *   `inventory_unreadable` of 0, which is what lets this page distinguish an untagged agent
 *   from one whose tag it could not read. This page is built on that, and nothing below
 *   weakens it.
 *
 *   THE FIGURE THAT CARRIED THAT ARGUMENT IS STALE, AND ONLY THE FIGURE. These lines read:
 *   "`in_inventory: 30`, `not_in_inventory: 8`, `inventory_unreadable: 0`,
 *   `inventory_measured: 38`, `use_case_resolution_measured: true` (measured 2026-10-27).
 *   30 of 38 agents carry the `ava:use-case-id` tag ... 30 of 38 already did". That was a
 *   real reading on 2026-10-27 and it is kept with its date because it is the evidence the
 *   writer exists. Re-measured in us-east-1 on 2026-11-29 by paginating
 *   `bedrock-agentcore-control:ListAgentRuntimes` and calling `ListTagsForResource` on every
 *   runtime: 55 runtimes, 0 carrying the tag, and 0 tag reads denied or errored. The
 *   zero-errors figure is what makes that a MEASURED ZERO rather than a gap in the read, so
 *   the counts are not a floor. The runtimes were recreated between the two reads, so the
 *   38-agent estate the old figure describes no longer exists — which is a fact about the
 *   estate drifting, NOT a retraction of "the tag has a writer". Do not restate 30 of 38 as
 *   current state, and do not conclude from the 0 that nothing can write the tag.
 *
 *   INVOCATION-level attribution is still POOR, and this page says so rather than implying
 *   per-agent traffic figures exist. 15 of 16,158 invocations over 30 days were fleet-origin
 *   at all. That figure is NOT restated here in our own words: the authoritative sentence is
 *   `AGENT_ATTRIBUTION_NOTE` (`backend/src/services/govern_invocations_service.py:225`),
 *   which reaches the wire as `usage_concentration.agent_attribution`, and this component
 *   FETCHES and renders it verbatim. A copy in this file would rot; a quote cannot.
 *
 * WHICH ENDPOINT, AND THE ONE THAT WAS REFUSED
 * --------------------------------------------
 * `GET /govern/operations/fleet/agents` is the obvious per-agent read and it is NOT used
 * here. It was measured and refused: its metrics fields are non-optional server-side, so a
 * null cannot travel, and an unread agent is emitted as `health_score: 50`,
 * `error_rate_pct: 0.0`, `invocations_24h: 0` and `success_rate_pct: 100.0` — a 100% success
 * rate over zero invocations, bit-identical whether the agent is idle or the CloudWatch call
 * threw. See `myAgentsDerive.ts` for the file:line trail.
 *
 * This page reads three things, and each badges its OWN liveness. No payload's flag is ever
 * borrowed for another:
 *
 *   GET /govern/fleet/summary          the fleet buckets           prewarmed, TTL 120
 *   GET /govern/fleet/exceptions       the per-agent roster        prewarmed, TTL 120
 *   GET /govern/models/invocations     the attribution note+origin cached
 *
 * NO CHART FOR THE BUCKETS, DELIBERATELY
 * --------------------------------------
 * A stacked bar over 30 / 8 / 0 renders the `unreadable: 0` segment at zero height, so the
 * one count whose measured zero is the best news on the page would be INVISIBLE. A measured
 * zero must survive, and a chart cannot make it. The buckets are text, where `0` prints as
 * `0`.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon, type IconName } from '../icons';
import { MockDataBadge, ProvenanceBadge } from '../DataSourceIndicator';
import { NotMeasuredChip } from '../KpiProvenance';
import {
  governFleetApi,
  governModelsApi,
  type FleetExceptionAgent,
  type FleetSummary,
  type AwsInvocationOriginSplit,
} from '../../../api/client';
import {
  UNMEASURED,
  buckets,
  bucketsPartition,
  coverage,
  fieldCensus,
  fleetOriginDenominator,
  fmtCount,
  invocationAttributionState,
  policyCensus,
  rowBucket,
  rowBucketCounts,
  sharePct,
  textOrAbsent,
  type RowBucket,
} from './myAgentsDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

const BUCKET_LABEL: Record<RowBucket, string> = {
  attributable: 'Attributable',
  untagged: 'No use-case tag',
  indeterminate: 'Indeterminate',
};

const BUCKET_CLASS: Record<RowBucket, string> = {
  attributable: 'text-emerald-700 bg-emerald-50 border-emerald-100',
  untagged: 'text-rose-700 bg-rose-50 border-rose-100',
  indeterminate: 'text-slate-600 bg-slate-100 border-slate-200',
};

/** A value, or an explicit absence. Never a blank cell — a blank is unreadable as either. */
function Cell({ value, title }: { value: string | null; title?: string }) {
  if (value === null) {
    return (
      <span className="text-[11px] text-slate-400" title={title ?? 'Not measured on this read.'}>
        {UNMEASURED}
      </span>
    );
  }
  return (
    <span className="text-[11px] text-slate-700" title={title}>
      {value}
    </span>
  );
}

/**
 * One bucket count.
 *
 * `uppercase` is applied to the LABEL only, never to the value, so a DOM assertion on the
 * number is case-stable. (The shared `StatCard` uppercases its whole body, which has made a
 * case-sensitive assertion fail on a row that was rendering correctly.)
 */
function BucketCard({
  label,
  value,
  of,
  meaning,
  tone,
  icon,
  testId,
}: {
  label: string;
  value: number | null;
  of: string;
  meaning: string;
  tone: 'emerald' | 'rose' | 'slate';
  icon: IconName;
  testId: string;
}) {
  const unmeasured = value === null;
  const valueTone = unmeasured
    ? 'text-slate-400'
    : { emerald: 'text-emerald-700', rose: 'text-rose-700', slate: 'text-slate-700' }[tone];
  return (
    <div
      className={`rounded-lg border p-3 ${unmeasured ? 'border-slate-200 bg-slate-50/60' : 'border-slate-200/60 bg-white/60'}`}
      data-testid={testId}
    >
      <div className="flex items-center gap-1.5">
        <Icon name={icon} className="w-3.5 h-3.5 text-slate-400" />
        <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
          {label}
        </div>
      </div>
      <div className={`text-2xl font-bold tabular-nums mt-0.5 ${valueTone}`}>{fmtCount(value)}</div>
      <div className="text-[10px] text-slate-500 mt-0.5">{of}</div>
      <div className="text-[10px] text-slate-500 mt-1 leading-snug">{meaning}</div>
      {unmeasured && (
        <div className="mt-1">
          <NotMeasuredChip title="This count was not measured. It is excluded, not zero — a failed read must never be indistinguishable from a measured zero." />
        </div>
      )}
    </div>
  );
}

export default function MyAgents() {
  // THREE INDEPENDENT READS, THREE INDEPENDENT STATES. Deliberately not one combined
  // loading flag and not one combined liveness flag: borrowing one payload's `live` for
  // another is how a green badge ends up over an unread panel.
  const [summary, setSummary] = useState<FleetSummary | null>(null);
  const [summaryLive, setSummaryLive] = useState(false);
  const [summarySource, setSummarySource] = useState<string | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);

  const [rows, setRows] = useState<FleetExceptionAgent[] | null>(null);
  const [rowsLive, setRowsLive] = useState(false);
  const [rowsSource, setRowsSource] = useState<string | null>(null);
  const [rowsLoading, setRowsLoading] = useState(true);

  const [origin, setOrigin] = useState<AwsInvocationOriginSplit | null>(null);
  const [attributionNote, setAttributionNote] = useState<string | null>(null);
  const [invLive, setInvLive] = useState(false);
  const [invLoading, setInvLoading] = useState(true);
  const [invWindowHours, setInvWindowHours] = useState<number | null>(null);

  const [filter, setFilter] = useState<RowBucket | 'all'>('all');
  const [showAll, setShowAll] = useState(false);

  /**
   * THREE READS THAT SETTLE INDEPENDENTLY. No barrier, deliberately.
   *
   * This was `await Promise.allSettled([...])` followed by three `if` blocks, and that is a
   * DEFECT this repo has already paid for once: `allSettled` resolves only when the SLOWEST
   * member does, so no state was set until every read had landed. Measured 2026-10-27
   * against the running stack:
   *
   *   govern/fleet/summary        37.1s  (cold — TTL 120 under a 150s prewarm interval, so
   *                                      the entry is reliably expired for part of each cycle)
   *   govern/fleet/exceptions      0.19s
   *   govern/models/invocations    1.67s
   *
   * So the roster and the attribution note — ready in under two seconds — were held hostage
   * to a 37-second read, and the whole workspace sat on Pending for 68s. The identical shape
   * was fixed in `CapacityManagement.tsx`, where an alerts panel sat behind a 70s quotas read
   * through one `Promise.all` and was absent from the DOM 60s after its own data arrived.
   *
   * `allSettled`'s actual virtue — one failed read must not blank the other two panels — is
   * KEPT, and it was never the awaiting that provided it: it comes from handling each
   * rejection separately, which is exactly what the per-promise `.catch()` arms below do.
   * All three requests are still issued concurrently; only the state updates are decoupled.
   *
   * Each arm sets ONLY its own panel's state, including its own liveness flag. No arm may
   * read or write another's — borrowing one payload's `live` for another is how a green badge
   * ends up over an unread panel.
   */
  const load = useCallback(() => {
    setSummaryLoading(true);
    setRowsLoading(true);
    setInvLoading(true);

    void governFleetApi
      .summary()
      .then((r) => {
        setSummary(r.summary);
        setSummaryLive(r.summary.live === true);
        setSummarySource(r.summary.source ?? null);
      })
      .catch(() => {
        // Explicit null, never a zero: an unread fleet and a fleet of no agents are
        // opposite conditions and `buckets(null)` keeps them distinguishable.
        setSummary(null);
        setSummaryLive(false);
        setSummarySource(null);
      })
      .finally(() => setSummaryLoading(false));

    void governFleetApi
      .exceptions()
      .then((r) => {
        setRows(r.queue);
        setRowsLive(r.live === true);
        setRowsSource(r.source ?? null);
      })
      .catch(() => {
        setRows(null);
        setRowsLive(false);
        setRowsSource(null);
      })
      .finally(() => setRowsLoading(false));

    void governModelsApi
      .invocations()
      .then((r) => {
        setOrigin(r.origin ?? null);
        setAttributionNote(r.usage_concentration?.agent_attribution ?? null);
        setInvLive(r.live === true);
        setInvWindowHours(r.window_hours ?? null);
      })
      .catch(() => {
        setOrigin(null);
        setAttributionNote(null);
        setInvLive(false);
        setInvWindowHours(null);
      })
      .finally(() => setInvLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const b = useMemo(() => buckets(summary), [summary]);
  const partitions = useMemo(() => bucketsPartition(b), [b]);
  const cover = useMemo(() => coverage(b.unreadable), [b.unreadable]);

  const roster = rows ?? [];
  const rowCounts = useMemo(() => rowBucketCounts(roster, b.unreadable), [roster, b.unreadable]);
  const policies = useMemo(() => policyCensus(roster), [roster]);
  const census = useMemo(() => fieldCensus(roster), [roster]);
  const invState = useMemo(() => invocationAttributionState(origin), [origin]);
  const perAgentDenominator = useMemo(() => fleetOriginDenominator(origin), [origin]);

  const visible = useMemo(() => {
    const f = filter === 'all'
      ? roster
      : roster.filter((r) => rowBucket(r.use_case_id, b.unreadable) === filter);
    return showAll ? f : f.slice(0, 12);
  }, [roster, filter, b.unreadable, showAll]);

  const filteredTotal = filter === 'all'
    ? roster.length
    : roster.filter((r) => rowBucket(r.use_case_id, b.unreadable) === filter).length;

  return (
    <div className="space-y-6" data-testid="my-agents">
      {/* ─────────────── The three buckets ─────────────── */}
      <div className={`${CARD} p-5`}>
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="flex items-start gap-2.5">
            <div className="p-1.5 rounded-lg bg-sky-50 border border-sky-100">
              <Icon name="cube" className="w-4 h-4 text-sky-600" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Every agent on the estate, and whether an approved use case claims it
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Read per agent from the resource&rsquo;s own <code className="text-[11px]">ava:use-case-id</code>{' '}
                tag. Three buckets, never two — an unreadable tag is not an untagged agent.
              </p>
            </div>
          </div>
          <ProvenanceBadge
            loading={summaryLoading && summary === null}
            live={summaryLive}
            source="govern/fleet/summary"
            detail={summarySource}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <BucketCard
            testId="bucket-attributable"
            label="Attributable"
            value={b.attributable}
            of={`of ${fmtCount(b.measured)} measured · ${sharePct(b.attributable, b.measured)}`}
            meaning="The tag was read and resolves to a registered use case."
            tone="emerald"
            icon="tag"
            // Deliberately NOT framed as a pass. A bound use case is a declared owner, not a
            // proven control — existence is not coverage.
          />
          <BucketCard
            testId="bucket-untagged"
            label="No use-case tag"
            value={b.untagged}
            of={`of ${fmtCount(b.measured)} measured · ${sharePct(b.untagged, b.measured)}`}
            meaning="The tag was read and is NOT there. A deployed agent no approved use case claims. This is the finding."
            tone="rose"
            icon="exclamation-triangle"
          />
          <BucketCard
            testId="bucket-unreadable"
            label="Unreadable"
            value={b.unreadable}
            of={`of ${fmtCount(b.total)} in the fleet`}
            meaning={
              cover === 'complete'
                ? 'A measured zero: every agent’s attribution was established. Not an absence of data.'
                : cover === 'floor'
                  ? 'Attribution could not be established. UNKNOWN, not absent — so the two counts left of this are FLOORS.'
                  : 'Not measured, so it is unknown whether the counts cover the fleet.'
            }
            tone="slate"
            icon="minus-circle"
          />
        </div>

        {/* The denominator, named. `total` is NOT it. */}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
          {/* The contrast with `total` is only STATED when the two actually differ.
              `inventory_measured === total` on this account (both 38), and the unconditional
              wording rendered as "Denominator: 38 ... not 38, the fleet total", which reads
              as a contradiction and was visible on the first real-UI pass. The rule it
              describes is unchanged; what changes is whether the page claims a difference
              that this read does not show. */}
          <span>
            Denominator: <span className="font-semibold text-slate-700">{fmtCount(b.measured)}</span>{' '}
            agents whose attribution was established
            {b.measured !== null && b.total !== null && b.measured !== b.total
              ? ` — not ${fmtCount(b.total)}, the fleet total, which would count all ${fmtCount(b.total - b.measured)} unreadable agent(s) as attributed.`
              : '. Equal to the fleet total on this read, because every agent’s attribution was established — if any were unreadable these would diverge, and the fleet total would be the wrong denominator.'}
          </span>
          {partitions ? (
            <span className="inline-flex items-center gap-1 text-emerald-700">
              <Icon name="check-circle" className="w-3 h-3" />
              {fmtCount(b.attributable)} + {fmtCount(b.untagged)} + {fmtCount(b.unreadable)} ={' '}
              {fmtCount(b.measured)}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-amber-700">
              <Icon name="exclamation-triangle" className="w-3 h-3" />
              The three buckets do not account for every measured agent, so at least one count
              is unmeasured or the partition is broken. Read none of them as complete.
            </span>
          )}
          {summary !== null && summary.use_case_resolution_measured === false && (
            <span className="inline-flex items-center gap-1 text-amber-700">
              <Icon name="exclamation-triangle" className="w-3 h-3" />
              The use-case REGISTRY read failed, so the attributable count is unmeasured rather
              than low.
            </span>
          )}
        </div>

        {/* CROSS-ENDPOINT GUARD. Two endpoints publish different in-inventory counts over the
            same estate and BOTH are honest, because they pay for different reads. Without
            this, a reader comparing the two concludes one is broken. */}
        {summary !== null && textOrAbsent(summary.inventory_method) !== null && (
          <div className="mt-3 flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="information-circle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
            <div className="text-[11px] text-slate-600 leading-relaxed">
              <span className="font-medium">
                Compare <code>inventory_measured</code> before comparing attributable counts.
              </span>{' '}
              This surface established attribution for {fmtCount(b.measured)} of{' '}
              {fmtCount(b.total)} agents. The sibling Attribution tab reads a cheaper AWS API
              over the same estate and establishes it for fewer, so a lower attributable count
              there is a different method, not a contradiction — and its unreadable bucket is
              correspondingly larger.
              <div className="mt-1 text-slate-500">{summary.inventory_method}</div>
            </div>
          </div>
        )}
      </div>

      {/* ─────────────── Invocation-level attribution: the half that is still poor ─────────────── */}
      <div className={`${CARD} p-5`} data-testid="invocation-attribution">
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="flex items-start gap-2.5">
            <div className="p-1.5 rounded-lg bg-amber-50 border border-amber-100">
              <Icon name="calculator" className="w-4 h-4 text-amber-600" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                No per-agent invocation figures on this page, and that is the finding
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Attribution is good at the RESOURCE level (above) and poor at the INVOCATION
                level. Those are different measurements and this page keeps them apart.
              </p>
            </div>
          </div>
          <ProvenanceBadge
            loading={invLoading && origin === null && attributionNote === null}
            live={invLive}
            source="govern/models/invocations"
            detail="Bedrock model-invocation log aggregates"
          />
        </div>

        {/* TWO COLUMNS, and the reason is measured rather than cosmetic: stacked, this panel
            was ~410px tall and pushed the roster — the headline of a workspace called "My
            Agents" — down to y=1190 on a 1000px viewport, so no agent was visible without
            scrolling. Nothing is hidden or collapsed to achieve that; the same caveat, the
            same measured split and the same verbatim note are all still rendered. */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="space-y-2">
        {/* STRUCTURAL caveat: present whether or not any read succeeded. A caveat that
            disappears when its read fails is worse than no caveat, because the page then
            silently implies per-agent traffic is available. It quotes no figure, so it
            cannot go stale. */}
        <div className="flex items-start gap-2 p-3 rounded-lg bg-amber-50/70 border border-amber-200">
          <Icon name="scale" className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0" />
          <p className="text-[11px] text-amber-900 leading-relaxed">
            <span className="font-medium">
              Nothing on this page is a per-agent traffic figure.
            </span>{' '}
            The roster below is a census of agents that EXIST and how they are declared. The
            only honest denominator for a per-agent invocation share is the fleet-origin
            invocation count, never the invocation total
            {perAgentDenominator === null
              ? ', and it is not available, so no such share is rendered.'
              : `, which is ${perAgentDenominator.toLocaleString()} over the queried window.`}
          </p>
        </div>

        {/* The measured origin split, WITH its predicate. A number without its detector is
            how "N objects carry X" became a request to delete evidence that did not need
            deleting. */}
        {invState === 'unread' ? (
          <div className="mt-2 flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="minus-circle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
            <p className="text-[11px] text-slate-600 leading-relaxed">
              The invocation-origin read did not answer, so how much of this account&rsquo;s
              model traffic came from the governed fleet is <span className="font-medium">unknown</span>.
              That is not the same as none.
            </p>
          </div>
        ) : invState === 'unmeasured' ? (
          <div className="mt-2 flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
            <Icon name="minus-circle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
            <p className="text-[11px] text-slate-600 leading-relaxed">
              The invocation-origin split reports itself <span className="font-medium">unmeasured</span>,
              so its fleet-origin count carries no information and no share is taken over it.
            </p>
          </div>
        ) : origin !== null ? (
          <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="rounded-lg border border-slate-200/60 bg-white/60 p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Fleet-origin invocations
              </div>
              <div className="text-2xl font-bold tabular-nums mt-0.5 text-slate-700">
                {origin.fleet_origin.toLocaleString()}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                of {origin.total.toLocaleString()} over{' '}
                {invWindowHours === null ? UNMEASURED : `${invWindowHours}h`}
              </div>
              <div className="text-[10px] text-slate-500 mt-1 leading-snug">
                {invState === 'measured-zero'
                  ? 'A MEASURED zero, not a failed read. A share over zero is undefined, not 0%, so no per-agent figure is computed.'
                  : 'Measured. This is the only denominator a per-agent invocation share may use.'}
              </div>
            </div>
            {/* NOT `sm:col-span-2`. Spanning put the detector on its own row inside a
                566px column, which made this panel 399px tall and pushed the roster further
                down than the one-column version it replaced — measured, after the two-column
                change was supposed to shorten it. */}
            <div className="rounded-lg border border-slate-200/60 bg-white/60 p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Detector
              </div>
              <div className="text-[11px] text-slate-700 mt-1 font-mono leading-snug">
                {textOrAbsent(origin.predicate) ?? UNMEASURED}
              </div>
              <div className="text-[10px] text-slate-500 mt-1.5 leading-snug">
                The count is a FLOOR: a fleet call made through an identity shape this
                predicate has not seen is not counted. A floor understates governed traffic
                rather than overstating it.
              </div>
            </div>
          </div>
        ) : null}
          </div>

        {/* The authoritative note, VERBATIM. Not paraphrased, not re-derived — a copy of
            these figures in this file would rot the moment the backend re-measured. */}
        <div>
          <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 mb-1">
            The backend&rsquo;s own attribution note, verbatim
          </div>
          {attributionNote === null ? (
            <div className="flex items-start gap-2 p-3 rounded-lg bg-slate-50 border border-slate-200">
              <Icon name="minus-circle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
              <p className="text-[11px] text-slate-600 leading-relaxed">
                The authoritative attribution note could not be read from{' '}
                <code>govern/models/invocations</code>. It is deliberately not reproduced here:
                a second copy would be the thing that goes stale. The structural caveat above
                still holds.
              </p>
            </div>
          ) : (
            <blockquote className="p-3 rounded-lg bg-slate-50 border-l-2 border-slate-300 text-[11px] text-slate-600 leading-relaxed">
              {attributionNote}
            </blockquote>
          )}
        </div>
        </div>
      </div>

      {/* ─────────────── The roster ─────────────── */}
      <div className={CARD} data-testid="agent-roster">
        <div className="p-5 pb-3 flex items-start justify-between gap-3 flex-wrap">
          <div className="flex items-start gap-2.5">
            <div className="p-1.5 rounded-lg bg-indigo-50 border border-indigo-100">
              <Icon name="rectangle-stack" className="w-4 h-4 text-indigo-600" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                The roster — {roster.length} agents
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Business owner, technical owner, lifecycle and approval are declared on the bound
                USE CASE and reached through the agent&rsquo;s tag. They are not agent-level
                ownership, which is why the 8 untagged agents have none of them.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {(['all', 'attributable', 'untagged', 'indeterminate'] as const).map((f) => {
              const n = f === 'all'
                ? rowCounts.total
                : f === 'attributable'
                  ? rowCounts.attributable
                  : f === 'untagged'
                    ? rowCounts.untagged
                    : rowCounts.indeterminate;
              return (
                <button
                  key={f}
                  type="button"
                  onClick={() => { setFilter(f); setShowAll(false); }}
                  data-agent-filter={f}
                  aria-current={filter === f ? 'true' : undefined}
                  className={`px-2 py-1 text-[11px] font-medium rounded-md border transition-colors ${
                    filter === f
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-600 border-slate-200 hover:border-slate-300'
                  }`}
                >
                  {f === 'all' ? 'All' : BUCKET_LABEL[f]} ({n})
                </button>
              );
            })}
          </div>
        </div>

        {/* SEEDED-DATA GUARD, scoped to the one column it applies to. Every incident in the
            Operations store is a demo row, so the incident column cannot sit under the Live
            badge the rest of this table earns. Detector: all 6 incidents carry a `[DEMO] `
            title prefix and an `AVA-DEMO-SEED:<slug>` tag, and all 5 that name
            `affected_agents` are among them (measured 2026-10-27). */}
        <div className="px-5 pb-3">
          <div className="flex items-start gap-2 p-3 rounded-lg bg-amber-50/70 border border-amber-200">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0" />
            <p className="text-[11px] text-amber-900 leading-relaxed">
              <span className="font-medium">The Incidents column is seeded, not measured.</span>{' '}
              It is joined from the Operations store on <code>affected_agents</code>, and every
              incident in that store today is a demo row (<code>[DEMO]</code> title prefix,
              <code> AVA-DEMO-SEED</code> tag). The join itself is real; the rows it joins are
              not. <MockDataBadge integration="Operations incident store — seeded demo rows" />
            </p>
          </div>
        </div>

        {rowsLoading && rows === null ? (
          <div className="p-8 text-center" data-testid="roster-loading">
            <Icon name="spinner" className="w-5 h-5 text-slate-400 mx-auto animate-spin" />
            <p className="text-[12px] text-slate-500 mt-2">Reading agent tags and use-case bindings…</p>
          </div>
        ) : rows === null ? (
          <div className="p-5 pt-0" data-testid="roster-error">
            <div className="flex items-start gap-2 p-3 rounded-lg bg-rose-50 border border-rose-200">
              <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-rose-600 mt-0.5 shrink-0" />
              <p className="text-[11px] text-rose-900 leading-relaxed">
                The roster read failed. This is an UNREAD fleet, not an empty one — no verdict
                about these agents can be drawn from this screen right now.
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 bg-slate-50/70">
                    <th className="py-2 px-3">Agent</th>
                    <th className="py-2 px-3">Attribution</th>
                    <th className="py-2 px-3">Use case</th>
                    <th className="py-2 px-3">Owner (of the use case)</th>
                    <th className="py-2 px-3">Env / scope</th>
                    <th className="py-2 px-3">Policy</th>
                    <th className="py-2 px-3">Risk</th>
                    <th className="py-2 px-3">Incidents</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((a) => {
                    const bucket = rowBucket(a.use_case_id, b.unreadable);
                    return (
                      <tr key={a.id} className="border-t border-slate-100" data-agent-row={a.id}>
                        <td className="py-1.5 px-3">
                          <div className="text-[11px] font-medium text-slate-800 truncate max-w-[200px]" title={a.name}>
                            {a.name}
                          </div>
                          <div className="text-[10px] text-slate-400 font-mono truncate max-w-[200px]" title={a.id}>
                            {a.id}
                          </div>
                        </td>
                        <td className="py-1.5 px-3">
                          <span
                            className={`text-[10px] font-semibold uppercase tracking-wide border rounded px-1.5 py-0.5 ${BUCKET_CLASS[bucket]}`}
                            data-agent-bucket={bucket}
                          >
                            {BUCKET_LABEL[bucket]}
                          </span>
                        </td>
                        <td className="py-1.5 px-3">
                          {textOrAbsent(a.use_case_id) === null ? (
                            bucket === 'untagged' ? (
                              <span className="text-[11px] text-rose-700">no ava:use-case-id tag</span>
                            ) : (
                              <Cell value={null} title="Whether the tag is absent or merely unread is not decidable from this payload." />
                            )
                          ) : (
                            <>
                              <div className="text-[11px] font-mono text-slate-700">{a.use_case_id}</div>
                              <div className="text-[10px] text-slate-500 truncate max-w-[200px]" title={a.use_case_name ?? undefined}>
                                {textOrAbsent(a.use_case_name) ?? 'name not resolved'}
                              </div>
                            </>
                          )}
                        </td>
                        <td className="py-1.5 px-3">
                          <Cell value={textOrAbsent(a.owner)} title="The accountable BUSINESS owner declared on the use case." />
                          <div className="text-[10px] text-slate-400">
                            {textOrAbsent(a.technical_owner) ?? UNMEASURED}
                          </div>
                        </td>
                        <td className="py-1.5 px-3">
                          <Cell value={textOrAbsent(a.environment)} />
                          <div className="text-[10px] text-slate-400">
                            {/* `=== null` not `||`: scope level 0 would be a measured value. */}
                            {a.scope_level === null || a.scope_level === undefined
                              ? `scope ${UNMEASURED}`
                              : `scope ${a.scope_level}`}
                          </div>
                        </td>
                        <td className="py-1.5 px-3">
                          {/* THREE arms. `null` is falsy, so an if/else on truthiness would
                              file every unreadable agent as measured-absent. */}
                          {a.has_policy === true ? (
                            <span className="text-[10px] text-emerald-700">attached</span>
                          ) : a.has_policy === false ? (
                            <span className="text-[10px] text-rose-700">none attached</span>
                          ) : (
                            <span className="text-[10px] text-slate-400" title="Attachment could not be read. Not a pass and not a finding.">
                              {UNMEASURED} unread
                            </span>
                          )}
                        </td>
                        <td className="py-1.5 px-3">
                          <div className="text-[11px] text-slate-700 tabular-nums">
                            {a.risk_score === null || a.risk_score === undefined ? UNMEASURED : a.risk_score}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {a.risk_classification === null || a.risk_classification === undefined
                              ? `class ${UNMEASURED}`
                              : `class ${a.risk_classification}/25`}
                          </div>
                        </td>
                        <td className="py-1.5 px-3">
                          <span
                            className="text-[11px] text-slate-700 tabular-nums"
                            title="Seeded demo rows — see the note above this table."
                          >
                            {a.open_incidents === null || a.open_incidents === undefined
                              ? UNMEASURED
                              : a.open_incidents}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {filteredTotal > visible.length && (
              <div className="p-3 text-center border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowAll(true)}
                  className="text-[11px] font-medium text-indigo-600 hover:text-indigo-700"
                >
                  Show all {filteredTotal}
                </button>
              </div>
            )}
            {filteredTotal === 0 && (
              <div className="p-5 text-center text-[11px] text-slate-500 border-t border-slate-100">
                No agent is in this bucket on this read. That is a measured zero over{' '}
                {roster.length} agents, not an empty fleet.
              </div>
            )}
          </>
        )}
      </div>

      {/* ─────────────── Policy attachment: existence is not coverage ───────────────
          MOVED below the roster 2026-10-27. It is a CENSUS OF the roster, like the
          field census under it, so it reads naturally after the table rather than
          before it — and above the table it cost 212px that pushed the roster off a
          1000px viewport entirely, on a workspace whose whole subject is the agents. */}
      <div className={`${CARD} p-5`} data-testid="policy-census">
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="flex items-start gap-2.5">
            <div className="p-1.5 rounded-lg bg-violet-50 border border-violet-100">
              <Icon name="lock-closed" className="w-4 h-4 text-violet-600" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Policy attachment, in three buckets
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Attached means ASSOCIATED. Whether the control actually fires is a separate
                measurement and lives on the Guardrail Efficacy surface — an attached
                guardrail is not a proven guardrail.
              </p>
            </div>
          </div>
          <ProvenanceBadge
            loading={rowsLoading && rows === null}
            live={rowsLive}
            source="govern/fleet/exceptions"
            detail={rowsSource}
          />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <BucketCard
            testId="policy-attached"
            label="Read, attached"
            value={policies.attached}
            of={`of ${policies.total} agents`}
            meaning="A policy association was read and is present. Association only — not evidence the control fires."
            tone="emerald"
            icon="check-circle"
          />
          <BucketCard
            testId="policy-absent"
            label="Read, none attached"
            value={policies.absent}
            of={`of ${policies.total} agents`}
            meaning="A policy association was read and there is none. A finding."
            tone="rose"
            icon="x-circle"
          />
          <BucketCard
            testId="policy-unmeasured"
            label="Could not read"
            value={policies.unmeasured}
            of={`of ${policies.total} agents`}
            meaning="Attachment could not be read at all. UNKNOWN, not a finding — and not a pass."
            tone="slate"
            icon="minus-circle"
          />
        </div>
      </div>

      {/* ─────────────── What each field actually resolves to ─────────────── */}
      <div className={`${CARD} p-5`} data-testid="field-census">
        <div className="flex items-start gap-2.5 mb-3">
          <div className="p-1.5 rounded-lg bg-slate-100 border border-slate-200">
            <Icon name="information-circle" className="w-4 h-4 text-slate-500" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              What each per-agent field actually resolves to
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Rendered rather than assumed. A field with a low measured count is not a blank
              column to be read past — it is the measurement, and the method behind it is named
              so no number here appears without its detector.
            </p>
          </div>
        </div>
        {rows === null ? (
          <p className="text-[11px] text-slate-500">
            The roster read failed, so no census can be taken. Not a census of zero.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 bg-slate-50/70">
                  <th className="py-2 px-3">Field</th>
                  <th className="py-2 px-3">Measured</th>
                  <th className="py-2 px-3">Unmeasured</th>
                  <th className="py-2 px-3">Read from</th>
                </tr>
              </thead>
              <tbody>
                {census.map((f) => (
                  <tr key={f.key} className="border-t border-slate-100" data-census-field={f.key}>
                    <td className="py-1.5 px-3 text-[11px] text-slate-800">{f.label}</td>
                    <td className="py-1.5 px-3 text-[11px] text-slate-700 tabular-nums">
                      {f.measured} / {f.total}{' '}
                      {/* The separator AND the space are real characters, not just margin.
                          With only `ml-1.5` the cell's `innerText` reads `30 / 3878.9%` —
                          visually fine, but a DOM assertion on the count silently matches
                          the wrong string. Spacing that exists only in CSS is not spacing
                          to a test, and `{' '}` is what puts it in the text node. */}
                      <span className="text-[10px] text-slate-400">
                        &middot; {sharePct(f.measured, f.total)}
                      </span>
                    </td>
                    <td className="py-1.5 px-3 text-[11px] tabular-nums">
                      {f.unmeasured === 0 ? (
                        <span className="text-emerald-700">0</span>
                      ) : (
                        <span className="text-slate-500">{f.unmeasured}</span>
                      )}
                    </td>
                    <td className="py-1.5 px-3 text-[10px] text-slate-500 leading-snug max-w-[340px]">
                      {f.method}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Caller Attribution - WHO spent the Bedrock bill, on an estate nobody configured.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS TAB EXISTS, AND WHY IT IS LABELLED "DERIVED" EVERYWHERE
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Every other attribution path in AVA requires the customer to change something first:
 *
 *   T1 EXACT    Cost Explorer grouped by an application-inference-profile ARN, or a
 *               cost-allocation tag on a taggable caller. AN `InvokeModel` CALL IS NOT A
 *               TAGGABLE RESOURCE, so no tag can ever reach model spend -- and routing
 *               through profile ARNs means editing every caller's code.
 *   T2 METERED  The LLM gateway spend store (the Chargeback tab). Real recorded dollars,
 *               but only for traffic that goes through the gateway.
 *   T3 DERIVED  This tab. Measured caller identity and token counts out of the Bedrock
 *               invocation log, apportioning the measured Cost Explorer total within each
 *               model-and-region scope.
 *
 * On the reference account both T1 and T2 returned ZERO rows against $2,199.36 of real
 * 30-day Bedrock spend, for the structural reasons above. T3 returned 99.8% of it.
 *
 * SO THE TIER IS NOT DECORATION AND IT IS NOT HEDGING. A derived figure is useful and it
 * is honest, and it is NOT a meter reading of one caller's bill -- if an operator quotes
 * one of these numbers to finance as a measured charge, this surface has failed. The tier
 * rides on the header, on the table, and on every row's tooltip for that reason.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT THIS SURFACE REFUSES TO DO
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 *  - It does not render if `reconciles` is false. The server publishes the identity
 *    `apportioned + unapportionable === measured`; if that fails, money went missing
 *    between the measurement and the split and the right answer is to say so, not to
 *    show a table that happens to add up differently.
 *  - It does not fetch on mount. One Cost Explorer call plus one Logs Insights query per
 *    region with spend is seconds-to-tens-of-seconds cold, and this module's history
 *    includes a page firing 75 concurrent requests and killing the ASGI server.
 *  - It never renders `unapportionable_usd` as zero by omission. That figure is the
 *    $27,613-renders-as-$0 defect's memorial: untagged Cost Explorer groups were skipped
 *    and real spend vanished from the dashboard.
 *  - It distinguishes "nobody claims this caller" from "we could not read the rules".
 *    The second is UNKNOWN, and showing it as unattributed is how a failed read gets
 *    published as a finding.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  governCostApi,
  type AwsCallerAttributionResponse,
  type AwsCallerSpendRow,
} from '../../../api/client';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import CallerRulesPanel from './CallerRulesPanel';

const usd = (n: number) =>
  `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Windows offered. Each is a different FACT, not a refinement of the same one -- the
 *  same predicate gives wildly different answers at 7, 30 and 90 days, and a figure
 *  without its window is not quotable. */
const WINDOWS = [7, 30, 90] as const;

// ════════════════════════════════════════════════════════════════════════════════════════
// THE DECIDABLE PREDICATES, EXPORTED SO A GATE CAN TEST LOGIC RATHER THAN SCAN JSX.
//
// This repo's own record is that a source assertion is satisfied by the comment that
// describes the line, and that `toContain` over raw source passed with the call it was
// guarding mutated to the opposite value. So every property here that can be a function
// IS one, and the gate drives these instead of grepping the markup. The JSX below is the
// only caller of each.
// ════════════════════════════════════════════════════════════════════════════════════════

/**
 * Whether the server actually READ anything. A statement about the reads, never about the
 * rows: a measured zero is `live: true` with no callers, which is publishable.
 *
 * SEPARATE FROM `reconciles` BY NECESSITY -- see `mayPublishAttribution` for the defect
 * that came of conflating them.
 */
export function attributionWasRead(
  data: Pick<AwsCallerAttributionResponse, 'live'> | null,
): boolean {
  return data !== null && data.live === true;
}

/**
 * Whether this response may be rendered AS ATTRIBUTION at all.
 *
 * TWO INDEPENDENT QUESTIONS, AND THIS FUNCTION ASKED ONLY THE SECOND UNTIL 2026-11-20:
 *
 *   `live`        did the reads succeed? Cost Explorer AND the invocation log. If either
 *                 failed there is nothing to apportion and no figure exists.
 *   `reconciles`  does `apportioned + unapportionable === measured`? If not, money went
 *                 missing between the measurement and the split.
 *
 * THE BUG, measured against the service: on a full degrade the response carries
 * `measured_usd: 0.0`, `apportioned_usd: 0.0`, `unapportionable_usd: 0.0`, and
 * `core/caller_attribution.reconcile()` computes `delta = |0 - (0 + 0)| = 0`, which is
 * `< 0.01`, so **`reconciles` is TRUE on every failed read**. This predicate therefore
 * waved through the entire measured block — nine figures including `$0.00` headlines, a
 * `0.0%` coverage rate, and an empty-table message reading "The reads succeeded and
 * returned no callers", which is a literally false statement about the read.
 *
 * An identity that holds vacuously over zeros cannot double as a liveness check. This is
 * the same shape as a row count used as a liveness proxy, one level more subtle: the
 * predicate was real, it was simply answering a different question.
 *
 * A missing response is not publishable either -- distinct from a failed one, which the
 * caller reports separately via `error`.
 */
export function mayPublishAttribution(
  data: Pick<AwsCallerAttributionResponse, 'live' | 'reconciles'> | null,
): boolean {
  return attributionWasRead(data) && data!.reconciles === true;
}

/**
 * Share of measured spend that reached a caller, as a percentage, or `null` when there is
 * no denominator.
 *
 * DERIVED FROM THE SERVER'S TWO PUBLISHED TOTALS, never by summing the rendered rows: the
 * table is truncated to 25 by default, so a row-sum would make coverage look better the
 * fewer rows were shown. `null` rather than `0` when nothing was measured, because 0%
 * coverage of $0 is not a finding.
 */
export function coverageShare(
  data: Pick<AwsCallerAttributionResponse, 'measured_usd' | 'apportioned_usd'>,
): number | null {
  if (!(data.measured_usd > 0)) return null;
  return (data.apportioned_usd / data.measured_usd) * 100;
}

/**
 * How one row's cost renders. `null` means apportionment DID NOT RUN; `0` means it ran and
 * the honest answer was zero. Collapsing the two publishes "this caller is free", which is
 * the null-is-not-zero rule applied to money.
 */
export function costCellKind(row: Pick<AwsCallerSpendRow, 'cost_usd'>): 'unapportioned' | 'amount' {
  return row.cost_usd === null || row.cost_usd === undefined ? 'unapportioned' : 'amount';
}

/**
 * The share of apportioned spend sitting in a kind a use-case rule may legitimately claim.
 *
 * THIS IS THE NUMBER THAT REFRAMES THE WHOLE TAB. Measured 2026-11-18 on the reference
 * account: **$1.65 of $2,273.82, i.e. 0.1%.** The other 99.9% was one human developer, 46
 * evaluation jobs, AVA's own platform tooling and a Bedrock console role — every one of
 * them real money that no business use case should be charged for.
 *
 * So "677 callers unmapped" is NOT a backlog of work for the operator. It is the honest
 * answer that this estate's Bedrock spend was not driven by business use cases. Rendering
 * it as a to-do list would invent 677 chores; rendering this share says the true thing.
 *
 * Returns `null` with no denominator rather than 0% — 0% of nothing is not a finding.
 */
export function claimableShare(
  data: Pick<AwsCallerAttributionResponse, 'by_kind' | 'apportioned_usd'>,
): { claimable: number; unclaimable: number; pct: number } | null {
  if (!data.by_kind?.length || !(data.apportioned_usd > 0)) return null;
  const claimable = data.by_kind
    .filter(k => k.claimable)
    .reduce((s, k) => s + (k.cost_usd || 0), 0);
  return {
    claimable,
    unclaimable: data.apportioned_usd - claimable,
    pct: (claimable / data.apportioned_usd) * 100,
  };
}

/** Human-readable basis, rendered WITH the kind so an inference never wears a
 *  measurement's confidence. */
export const BASIS_LABEL: Record<string, string> = {
  'arn-structure': "AWS's ARN grammar says so — a rename cannot change it",
  'naming-convention': 'a name we or AWS chose says so — a rename breaks it silently',
  unclassified: 'nothing classified it; reported rather than guessed',
  // A new basis, and it belongs in this table for the reason the table exists: an
  // operator's assertion is neither of the two inferences, and showing it as either would
  // lend it the wrong confidence. It outranks both -- someone who knows their estate beats
  // a regex over a role name -- while still not being a measurement.
  'operator-declared': 'an operator rule declares it; a person asserted this, recorded with its author',
};

/**
 * Per-region read status, for the coverage chips.
 *
 * The POPULATION IS `regions_with_spend`, not `regions_read` -- a region that bills and
 * whose log could not be read must appear, because that is the whole point of publishing
 * coverage. Iterating the regions that answered would silently hide exactly the gap.
 */
export function regionCoverage(
  data: Pick<AwsCallerAttributionResponse, 'regions_with_spend' | 'regions_read'>,
): { region: string; read: boolean }[] {
  return data.regions_with_spend.map(region => ({
    region,
    read: data.regions_read.includes(region),
  }));
}

/**
 * The mapping vocabulary, rendered. MEASURED verdicts say what we found; UNMEASURED says
 * we could not look. They are deliberately styled differently -- an amber "unknown" must
 * not read like a grey "nobody claimed it", because the operator's next action differs
 * (fix a permission vs. write a rule).
 */
const MAP_LABELS: Record<string, { label: string; cls: string; help: string }> = {
  'rule-matched': {
    label: 'Attributed',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    help: 'A caller rule claimed this identity and yielded a valid use-case id.',
  },
  'no-rule-matched': {
    label: 'Unclaimed',
    cls: 'bg-slate-50 text-slate-600 border-slate-200',
    help: 'Rules were evaluated and none claimed this caller. Its cost is still counted.',
  },
  'rule-invalid-use-case': {
    label: 'Rule invalid',
    cls: 'bg-amber-50 text-amber-700 border-amber-200',
    help: 'A rule matched but its use-case id is malformed, so nothing can claim the caller.',
  },
  'rule-conflict': {
    label: 'Rule conflict',
    cls: 'bg-amber-50 text-amber-700 border-amber-200',
    help: 'Two equally specific rules claim different use cases. Refused rather than guessed, because list order is not a decision anyone made.',
  },
  'rules-unreadable': {
    label: 'Unknown',
    cls: 'bg-amber-50 text-amber-700 border-amber-200',
    help: 'The rule source could not be read, so attribution is UNKNOWN for this caller. That is not the same as unattributed.',
  },
  // AMBER, NOT GREY, and that follows this file's own rule rather than taste. The header
  // above says an amber "unknown" must not read like a grey "nobody claimed it" because
  // the operator's next action differs -- and this verdict has a specific action attached.
  // A rule DID match and was declined on the caller's kind, so the fix is to reclassify
  // the caller (or set claims_overhead for genuine overhead), NOT to write the rule that
  // already exists. Falling through to the raw-slug fallback rendered it grey, i.e. as a
  // passive non-match, which is the one reading that sends the operator the wrong way.
  'kind-not-claimable': {
    label: 'Not claimable',
    cls: 'bg-amber-50 text-amber-700 border-amber-200',
    help: 'A rule claimed this caller and was refused because of WHAT the caller is -- a person, platform overhead, or an unidentified principal. The rule is fine; the kind is not claimable. Reclassify the caller with a declared_kind rule, or set claims_overhead if this is overhead you deliberately charge to a cost center.',
  },
};

const mapMeta = (source: string) =>
  MAP_LABELS[source] ?? {
    label: source,
    cls: 'bg-slate-50 text-slate-600 border-slate-200',
    help: 'Mapping verdict reported by the server.',
  };

export default function CallerAttribution() {
  const [days, setDays] = useState<number>(30);
  const [data, setData] = useState<AwsCallerAttributionResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Never auto-runs. See the module docblock: this is an expensive multi-region read. */
  const [hasRun, setHasRun] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const run = useCallback(async (window: number) => {
    setLoading(true);
    setError(null);
    try {
      setData(await governCostApi.attribution(window));
      setHasRun(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The attribution read failed.');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, []);

  // Re-run when the window changes, but only after the operator has asked for it once.
  useEffect(() => {
    if (hasRun) void run(days);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days]);

  const rows = useMemo(() => data?.rows ?? [], [data]);
  const shown = showAll ? rows : rows.slice(0, 25);

  /**
   * The share of measured spend that reached a caller. Computed from the server's own two
   * published figures rather than by summing the rows, so a truncated row list cannot make
   * coverage look better than it is.
   */
  const coveragePct = data ? coverageShare(data) : null;

  return (
    <div className="space-y-6">
      {/* ── header ── */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-lg font-semibold text-slate-900">Caller Attribution</h3>
              <span
                className="px-2 py-0.5 text-xs font-semibold rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200"
                title={
                  'TIER 3 — DERIVED. Measured token counts apportioning a measured Cost Explorer ' +
                  'total within each model-and-region scope. This is NOT a meter reading of one ' +
                  "caller's bill. Tier 1 (EXACT) would need Cost Explorer grouped by an " +
                  'application-inference-profile ARN; Tier 2 (METERED) needs traffic through the ' +
                  'LLM gateway.'
                }
              >
                Tier 3 · Derived
              </span>
              {data && (data.live
                ? <LiveDataBadge source={data.source} detail={data.note ?? undefined} live />
                : <MockDataBadge integration="cost-explorer + bedrock invocation logs" />)}
            </div>
            <p className="text-sm text-slate-600 mt-2 max-w-3xl">
              Which identities actually spent the Bedrock bill. This is the only attribution
              path that works without the customer changing anything first: an{' '}
              <code className="text-xs bg-slate-100 px-1 rounded">InvokeModel</code> call is
              not a taggable resource, so no cost-allocation tag can reach model spend.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div className="flex rounded-lg border border-slate-200 overflow-hidden">
              {WINDOWS.map(w => (
                <button
                  key={w}
                  onClick={() => setDays(w)}
                  disabled={loading}
                  className={`px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 ${
                    days === w ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                  title={`Attribute the last ${w} days. Each window is a different fact, not a refinement of the others.`}
                >
                  {w}d
                </button>
              ))}
            </div>
            <button
              onClick={() => void run(days)}
              disabled={loading}
              className="px-4 py-1.5 text-sm font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
              title="Runs one Cost Explorer call plus one CloudWatch Logs Insights query per region with spend. Seconds to tens of seconds; it is not run automatically for that reason."
            >
              {loading ? 'Reading…' : hasRun ? 'Re-run' : 'Run attribution'}
            </button>
          </div>
        </div>
      </div>

      {/* ── not yet run: say what it will do and what it costs ── */}
      {!hasRun && !loading && !error && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-6">
          <div className="flex items-start gap-3">
            <Icon name="information-circle" className="w-5 h-5 text-slate-400 mt-0.5 shrink-0" />
            <div className="text-sm text-slate-600 space-y-2">
              <p className="text-slate-900 font-medium">Not run yet — this read is not free.</p>
              <p>
                It issues one <code className="text-xs bg-slate-100 px-1 rounded">ce:GetCostAndUsage</code>{' '}
                call, then one <code className="text-xs bg-slate-100 px-1 rounded">logs:StartQuery</code>{' '}
                against <code className="text-xs bg-slate-100 px-1 rounded">/aws/bedrock/model-invocations</code>{' '}
                in every region Cost Explorer reports Bedrock spend in. Logs Insights bills by
                records scanned, so it is deliberately operator-triggered rather than fired on
                arrival.
              </p>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="bg-rose-50 rounded-xl border border-rose-200 p-6">
          <div className="flex items-start gap-3">
            <Icon name="exclamation-triangle" className="w-5 h-5 text-rose-500 mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-rose-900">The attribution read failed.</p>
              <p className="text-rose-700 mt-1">{error}</p>
              <p className="text-rose-700 mt-2">
                This is <strong>not</strong> a finding of zero spend per caller — nothing was read.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── THE READ FAILED SERVER-SIDE: a different withholding, with a different reason ──
          SPLIT OUT 2026-11-20. This case used to fall into the reconciliation arm below and
          be reported as "this attribution does not reconcile" — a confidently WRONG
          diagnosis, because the identity holds perfectly over three zeros. Telling an
          operator the sums do not add up when in fact Cost Explorer or the invocation log
          could not be read sends them to debug arithmetic instead of IAM. */}
      {data !== null && !attributionWasRead(data) && (
        <div className="bg-amber-50 rounded-xl border border-amber-200 p-6">
          <div className="flex items-start gap-3">
            <Icon name="exclamation-triangle" className="w-5 h-5 text-amber-500 mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-amber-900">
                Not measured: one of the two reads did not answer.
              </p>
              {/* The server's own reason, not a paraphrase. It names which read failed and
                  in which region, which is the only actionable part. */}
              {data.note && <p className="text-amber-800 mt-1">{data.note}</p>}
              <p className="text-amber-800 mt-2">
                Attribution needs Cost Explorer (the apportionment base) <strong>and</strong>{' '}
                the Bedrock invocation log (the callers). This is <strong>not</strong> a
                finding of <code className="text-xs bg-amber-100 px-1 rounded">$0.00</code>{' '}
                spend or of zero callers — those figures do not exist for this window.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── THE IDENTITY IS A GATE, NOT DECORATION ──
          If the server's own reconciliation failed, money went missing between the
          measurement and the split. Showing the table anyway would publish an
          attribution the server just declined to vouch for.
          Guarded on `attributionWasRead` as well, so a failed read gets the arm above
          rather than this one. */}
      {data !== null && attributionWasRead(data) && !mayPublishAttribution(data) && (
        <div className="bg-rose-50 rounded-xl border border-rose-200 p-6">
          <div className="flex items-start gap-3">
            <Icon name="exclamation-triangle" className="w-5 h-5 text-rose-500 mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-rose-900">
                Withheld: this attribution does not reconcile.
              </p>
              <p className="text-rose-700 mt-1 font-mono text-xs">{data.reconcile_statement}</p>
              <p className="text-rose-700 mt-2">
                Apportioned plus unapportionable must equal the measured total. It does not, so
                these rows are not published as attribution.
              </p>
            </div>
          </div>
        </div>
      )}

      {data !== null && mayPublishAttribution(data) && (
        <>
          {/* ── the accounting identity, rendered as the headline ── */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
              <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
                Measured Bedrock spend
              </p>
              <p className="text-2xl font-semibold text-slate-900 mt-1">{usd(data.measured_usd)}</p>
              <p className="text-xs text-slate-500 mt-1">
                Cost Explorer, {data.period_start && data.period_end
                  ? `${data.period_start} to ${data.period_end}`
                  : `last ${data.window_days} days`}
              </p>
            </div>
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
              <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
                Reached a caller
              </p>
              <p className="text-2xl font-semibold text-slate-900 mt-1">
                {usd(data.apportioned_usd)}
                {coveragePct !== null && (
                  <span className="text-sm font-normal text-slate-500 ml-2">
                    {coveragePct.toFixed(1)}%
                  </span>
                )}
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Apportioned across {data.rows.length.toLocaleString()} caller
                {data.rows.length === 1 ? '' : 's'}
              </p>
            </div>
            <div
              className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5"
              title="Measured spend that no invocation record matched. It stays in the total rather than being dropped — dropping untagged Cost Explorer groups once made $27,613 of real spend render as $0.00."
            >
              <p className="text-xs font-medium text-slate-500 uppercase tracking-wide">
                Unapportionable
              </p>
              <p className="text-2xl font-semibold text-slate-900 mt-1">
                {usd(data.unapportionable_usd)}
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Measured, but matched to no caller. Still counted in the total.
              </p>
            </div>
          </div>

          {/* ══ SPEND BY KIND OF PRINCIPAL — the primary breakdown ══
              It sits above the per-caller table on purpose. "677 callers unmapped" reads
              as a backlog of 677 chores; this panel says the true thing instead, which is
              that almost none of the spend was driven by a business use case. */}
          {data.by_kind.length > 0 && (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200/60">
                <p className="text-sm font-medium text-slate-900">
                  What kind of principal is spending?
                  <span className="ml-2 text-xs font-normal text-amber-700">
                    inferred, not measured
                  </span>
                </p>
                <p className="text-xs text-slate-500 mt-1 max-w-3xl">
                  The dollars and tokens on this page are measured. A principal's{' '}
                  <strong>kind</strong> is read off its identity, so each row says what that
                  verdict rests on. An unrecognised principal is{' '}
                  <code className="bg-slate-100 px-1 rounded">unknown</code>, never{' '}
                  <code className="bg-slate-100 px-1 rounded">workload</code>.
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50/80">
                    <tr className="text-left text-xs font-medium text-slate-500 uppercase tracking-wide">
                      <th className="px-5 py-3">Kind</th>
                      <th className="px-5 py-3">Basis</th>
                      <th className="px-5 py-3 text-right">Callers</th>
                      <th className="px-5 py-3 text-right">Tokens</th>
                      <th className="px-5 py-3 text-right">Cost</th>
                      <th className="px-5 py-3 text-right">Share</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.by_kind.map(k => {
                      const share = data.apportioned_usd > 0
                        ? (k.cost_usd / data.apportioned_usd) * 100
                        : null;
                      return (
                        <tr key={k.kind} className="hover:bg-slate-50/60">
                          <td className="px-5 py-3">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-medium text-slate-900">{k.label}</span>
                              {/* `claimable` is the load-bearing distinction: real cost
                                  that no business use case should be charged for. */}
                              <span
                                className={`px-2 py-0.5 text-xs font-medium rounded-full border ${
                                  k.claimable
                                    ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                    : 'bg-slate-50 text-slate-600 border-slate-200'
                                }`}
                                title={k.why}
                              >
                                {k.claimable ? 'a use case may claim this' : 'not a use case'}
                              </span>
                            </div>
                            <p className="text-xs text-slate-500 mt-0.5 max-w-xl">{k.why}</p>
                          </td>
                          <td className="px-5 py-3">
                            {Object.entries(k.basis_mix).map(([basis, n]) => (
                              <span
                                key={basis}
                                className={`inline-block px-2 py-0.5 text-xs rounded-full border mr-1 ${
                                  basis === 'arn-structure'
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : basis === 'naming-convention'
                                      ? 'bg-amber-50 text-amber-700 border-amber-200'
                                      : // An operator's DECLARATION is not "unclassified".
                                        // Falling through to grey would render a deliberate
                                        // assertion as "nothing classified it", which is the
                                        // opposite of what happened.
                                        basis === 'operator-declared'
                                        ? 'bg-sky-50 text-sky-700 border-sky-200'
                                        : 'bg-slate-50 text-slate-600 border-slate-200'
                                }`}
                                title={BASIS_LABEL[basis] ?? basis}
                              >
                                {basis} ×{n}
                              </span>
                            ))}
                          </td>
                          <td className="px-5 py-3 text-right text-slate-700 tabular-nums">
                            {k.callers.toLocaleString()}
                          </td>
                          <td className="px-5 py-3 text-right text-slate-700 tabular-nums">
                            {k.tokens.toLocaleString()}
                          </td>
                          <td className="px-5 py-3 text-right font-medium text-slate-900 tabular-nums">
                            {usd(k.cost_usd)}
                          </td>
                          <td className="px-5 py-3 text-right text-slate-600 tabular-nums">
                            {share === null ? '—' : `${share.toFixed(1)}%`}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {/* The sentence that reframes "677 unmapped" from a backlog into a finding. */}
              {(() => {
                const cs = claimableShare(data);
                if (!cs) return null;
                return (
                  <div className="px-5 py-4 border-t border-slate-200/60 bg-slate-50/60">
                    <p className="text-sm text-slate-700">
                      <strong>{usd(cs.claimable)}</strong> ({cs.pct.toFixed(1)}%) sits in a
                      kind a use-case rule may claim.{' '}
                      <strong>{usd(cs.unclaimable)}</strong> is a human, an evaluation job,
                      platform tooling or a console role — real money that no business use
                      case should be charged for.
                    </p>
                    <p className="text-xs text-slate-500 mt-1">
                      So the unclaimed callers below are not a backlog of mapping work. On
                      this estate they are the honest answer that Bedrock spend was not
                      driven by business use cases.
                    </p>
                  </div>
                );
              })()}
            </div>
          )}

          {/* ── Kubernetes/EKS, by namespace + service account ──
            *
            * A SUB-ROLLUP of the `kubernetes` row above, not a peer of it. It re-splits
            * that one row, so the two reconcile on it and must never be added together.
            *
            * Rendered only when there IS Kubernetes spend. An empty table on an estate
            * with no EKS would read as a gap in AVA rather than an absence of pods.
            */}
          {data.kubernetes_by_workload?.length > 0 && (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200/60">
                <p className="text-sm font-medium text-slate-900">
                  Kubernetes spend by namespace and service account
                </p>
                <p className="text-xs text-slate-500 mt-1 max-w-3xl">
                  A split of the <code className="bg-slate-100 px-1 rounded">kubernetes</code>{' '}
                  row above, not an addition to it. Namespace and service account is the unit
                  a platform team owns; pod is deliberately not the key, because pod names
                  churn on every deploy.
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50/80 text-xs text-slate-500">
                    <tr>
                      <th className="px-5 py-2 text-left font-medium">Workload</th>
                      <th className="px-5 py-2 text-left font-medium">Basis</th>
                      <th className="px-5 py-2 text-right font-medium">Callers</th>
                      <th className="px-5 py-2 text-right font-medium">Tokens</th>
                      <th className="px-5 py-2 text-right font-medium">Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.kubernetes_by_workload.map(w => (
                      <tr key={w.workload} className="hover:bg-slate-50/60">
                        <td className="px-5 py-3">
                          <span className="text-slate-900">{w.workload}</span>
                          {/* Keyed off `determined`, never off the label text — the
                            * backend owns that string and a consumer matching it would
                            * break the moment it is reworded. */}
                          {!w.determined && (
                            <span
                              className="ml-2 inline-flex items-center gap-1 rounded px-1 py-0.5 bg-amber-50 text-amber-700 text-[10px] border border-amber-200"
                              title={
                                w.note ??
                                'The namespace could not be recovered from the caller identity.'
                              }
                            >
                              <Icon name="exclamation-triangle" className="w-3 h-3" />
                              namespace not recoverable
                            </span>
                          )}
                          {w.cluster && (
                            <span className="ml-2 text-xs text-slate-500">
                              cluster {w.cluster}
                            </span>
                          )}
                        </td>
                        <td className="px-5 py-3">
                          {Object.entries(w.basis_mix).map(([basis, n]) => (
                            <span
                              key={basis}
                              className={`inline-block px-2 py-0.5 text-xs rounded-full border mr-1 ${
                                basis === 'arn-structure'
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : basis === 'operator-declared'
                                    ? 'bg-sky-50 text-sky-700 border-sky-200'
                                    : 'bg-amber-50 text-amber-700 border-amber-200'
                              }`}
                              title={BASIS_LABEL[basis] ?? basis}
                            >
                              {basis} ×{n}
                            </span>
                          ))}
                        </td>
                        <td className="px-5 py-3 text-right text-slate-700 tabular-nums">
                          {w.callers.toLocaleString()}
                        </td>
                        <td className="px-5 py-3 text-right text-slate-700 tabular-nums">
                          {w.tokens.toLocaleString()}
                        </td>
                        {/* An em dash rather than $0.00 when a row has not been
                          * apportioned: a workload nobody costed and one that cost
                          * nothing are different facts, and $0.00 on a chargeback line
                          * claims the workload was free. Uses this file's own local
                          * convention (see the share column) -- two different
                          * NOT_MEASURED constants exist elsewhere in the app with
                          * DIFFERENT values ('—' and 'Not measured'), so importing
                          * either would be an arbitrary cross-module pick. */}
                        <td className="px-5 py-3 text-right font-medium text-slate-900 tabular-nums">
                          {w.cost_usd === null ? '—' : usd(w.cost_usd)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="px-5 py-3 border-t border-slate-200/60 bg-slate-50/60">
                <p className="text-xs text-slate-500">
                  A large <strong>namespace not recoverable</strong> share is expected, not a
                  defect. Only a short eksctl IRSA role carries a recoverable namespace — EKS
                  Pod Identity sessions carry none, and CloudFormation truncates it out of
                  long role names. Measured against a real cluster, Pod Identity also
                  truncates the cluster and pod names to 10 characters.
                </p>
              </div>
            </div>
          )}

          {/* ── region coverage: a partial read must say which part ── */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                <p className="text-sm font-medium text-slate-900">Region coverage</p>
                <p className="text-xs text-slate-500 mt-1 max-w-2xl">
                  Regions are <strong>measured</strong> from Cost Explorer, not inferred from the{' '}
                  <code className="bg-slate-100 px-1 rounded">USW2-</code> usage-type prefix. The
                  invocation log is read in each one, because reading a single region once reported
                  96.8% of this account's spend as unattributable while its records sat in another
                  region's log group.
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {data.regions_with_spend.length === 0 && (
                  <span className="text-xs text-slate-500">No region reported spend.</span>
                )}
                {regionCoverage(data).map(({ region: r, read }) => (
                  <span
                    key={r}
                    className={`px-2 py-0.5 text-xs font-medium rounded-full border ${
                      read
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-amber-50 text-amber-700 border-amber-200'
                    }`}
                    title={
                      read
                        ? 'Bedrock spend here, and its invocation log answered.'
                        : "Bedrock spend here, but its invocation log could NOT be read, so this region's spend cannot be attributed. Enable Bedrock invocation logging there, or grant logs:StartQuery."
                    }
                  >
                    {r} {read ? '· read' : '· unread'}
                  </span>
                ))}
              </div>
            </div>
            {data.total_is_floor && (
              <p className="text-xs text-amber-700 mt-3 flex items-start gap-1.5">
                <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                The identity read hit its record ceiling, so these per-caller counts are a{' '}
                <strong>floor</strong>, not a total.
              </p>
            )}
          </div>

          {/* ── the census, counted not ORed ── */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
            <div className="flex items-center gap-6 flex-wrap text-sm">
              <span className="text-slate-500 font-medium">Mapping census</span>
              <span className="text-slate-700">
                <strong className="text-emerald-700">{data.attributed_count}</strong> attributed
              </span>
              <span className="text-slate-700">
                <strong>{data.unmapped_count}</strong> unclaimed
              </span>
              <span
                className="text-slate-700"
                title="The rule source could not be read for these callers, so attribution is UNKNOWN. That is a different claim from 'nobody claims this caller', and it needs a permission fix rather than a new rule."
              >
                <strong className={data.unknown_count > 0 ? 'text-amber-700' : ''}>
                  {data.unknown_count}
                </strong>{' '}
                unknown
              </span>
            </div>
            {data.attributed_count === 0 && data.rows.length > 0 && (
              <p className="text-xs text-slate-600 mt-3">
                No caller rule claimed anything yet. Rules bootstrap for free from AVA's own
                application-inference-profile names (<code className="bg-slate-100 px-1 rounded">
                ava-&lt;agent&gt;-&lt;model&gt;</code>), so provisioning a profile for a use case
                starts attributing its callers with no further configuration.
              </p>
            )}
          </div>

          {/* ── the rows ── */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200/60 flex items-center justify-between gap-4 flex-wrap">
              <div>
                <p className="text-sm font-medium text-slate-900">
                  Spend by caller identity
                  <span className="ml-2 text-xs font-normal text-slate-500">
                    derived — apportioned, not metered
                  </span>
                </p>
                <p className="text-xs text-slate-500 mt-1">
                  Showing {shown.length.toLocaleString()} of {rows.length.toLocaleString()}.
                  Account ids are stripped server-side.
                </p>
              </div>
              {rows.length > 25 && (
                <button
                  onClick={() => setShowAll(v => !v)}
                  className="text-sm font-medium text-indigo-600 hover:text-indigo-700"
                >
                  {showAll ? 'Show top 25' : `Show all ${rows.length.toLocaleString()}`}
                </button>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50/80">
                  <tr className="text-left text-xs font-medium text-slate-500 uppercase tracking-wide">
                    <th className="px-5 py-3">Caller</th>
                    <th className="px-5 py-3">Mapping</th>
                    <th className="px-5 py-3 text-right">Invocations</th>
                    <th className="px-5 py-3 text-right">Tokens</th>
                    <th className="px-5 py-3 text-right">Derived cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {shown.map((row: AwsCallerSpendRow) => {
                    const meta = mapMeta(row.map_source);
                    const scopes = Object.entries(row.tokens_by_model);
                    return (
                      <tr key={row.identity} className="hover:bg-slate-50/60">
                        <td className="px-5 py-3">
                          <p className="font-medium text-slate-900 break-all">{row.identity}</p>
                          {scopes.length > 0 && (
                            <p
                              className="text-xs text-slate-500 mt-0.5"
                              title={scopes
                                .map(([k, v]) => `${k}: ${v.toLocaleString()} tokens`)
                                .join('\n')}
                            >
                              {scopes.length === 1
                                ? scopes[0][0]
                                : `${scopes.length} model/region scopes`}
                            </p>
                          )}
                          {row.use_case_id && (
                            <p className="text-xs text-emerald-700 mt-0.5">
                              use case: {row.use_case_id}
                            </p>
                          )}
                          {/* The kind travels WITH the row, and so does its basis colour.
                              A reader must not have to cross-reference the panel above to
                              learn that this particular verdict is an inference rather
                              than a measurement. */}
                          <p
                            className={`text-xs mt-0.5 ${
                              row.kind_basis === 'arn-structure'
                                ? 'text-emerald-700'
                                : row.kind_basis === 'naming-convention'
                                  ? 'text-amber-700'
                                  : 'text-slate-500'
                            }`}
                            title={`${row.kind_detail || ''}\n\nBasis: ${
                              BASIS_LABEL[row.kind_basis] ?? row.kind_basis
                            }`}
                          >
                            {row.principal_kind}
                          </p>
                        </td>
                        <td className="px-5 py-3">
                          <span
                            className={`px-2 py-0.5 text-xs font-medium rounded-full border ${meta.cls}`}
                            title={row.map_detail ? `${meta.help}\n\n${row.map_detail}` : meta.help}
                          >
                            {meta.label}
                          </span>
                        </td>
                        <td className="px-5 py-3 text-right text-slate-700 tabular-nums">
                          {row.invocations.toLocaleString()}
                        </td>
                        <td className="px-5 py-3 text-right text-slate-700 tabular-nums">
                          {row.tokens_total.toLocaleString()}
                        </td>
                        {/* null = apportionment did not run. 0 = it ran and the answer is
                            zero. Collapsing them would publish "this caller is free". */}
                        <td className="px-5 py-3 text-right tabular-nums">
                          {costCellKind(row) === 'unapportioned' ? (
                            <span className="text-slate-400" title="Apportionment did not run for this caller. This is not a cost of $0.00.">
                              not apportioned
                            </span>
                          ) : (
                            <span className="font-medium text-slate-900">{usd(row.cost_usd as number)}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {shown.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-5 py-8 text-center text-sm text-slate-500">
                        The reads succeeded and returned no callers. {usd(data.measured_usd)} of
                        Bedrock spend was measured in this window, so if that figure is non-zero
                        the invocation log is not recording the calls that produced it.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* ── customer-editable rules ──
              Rendered BELOW the kind breakdown on purpose: the breakdown is what tells an
              operator whether rules are worth writing at all on this estate. Putting the
              editor first would invite mapping 677 eval sessions to use cases that never
              ran them. */}
          <CallerRulesPanel />

          {/* ── the method, carried with the figures ── */}
          <div className="bg-slate-50/80 rounded-xl border border-slate-200/60 p-5 space-y-2">
            <p className="text-sm font-medium text-slate-900">Method and its one imprecision</p>
            <p className="text-xs text-slate-600">{data.token_basis_note}</p>
            <p className="text-xs text-slate-500 font-mono">{data.reconcile_statement}</p>
            {data.note && <p className="text-xs text-slate-600">{data.note}</p>}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * THE DASHBOARD'S HEADLINE NUMBERS — what the estate is, and what it costs.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The user, shown the Dashboard after the tab split: *"the dashboard needs a lot of work"*.
 * They were right, and measured on the rendered page it was worse than thin: the split moved
 * four of the five exposure findings onto the Pipeline stages, so the Dashboard showed TWO
 * findings, no totals, no cost, and ~400px of dead space. It published less than the page it
 * replaced.
 *
 * ── EVERY NUMBER HERE CARRIES ITS DENOMINATOR AND ITS PERIOD ──────────────────────────────
 * A count without a denominator is the claim shape this module keeps retracting ("8 in
 * production" means nothing without "of 133"). A COST without its PERIOD is the same defect
 * wearing different clothes, and this surface nearly shipped one: `/govern/cost/by-model`
 * reports $26,876 and `/govern/cost/trend` reports $6,438, which looks like a contradiction
 * until you read the periods — by-model is 2026-06-01 to 2026-12-01 (six months) and the
 * trend is the last 30 days, whose daily amounts sum to exactly its total. Both are honest.
 * Neither is safe to render as "cost".
 *
 * ── WHY THE COST TILE IS ACCOUNT-LEVEL, AND A CORRECTION I MADE TO MYSELF ─────────────────
 * The tile here is the account total because that is what `/govern/cost/trend` returns; the
 * PER-MODEL split lives one card down in `SpendUnderGovernance`.
 *
 * SUPERSEDED, and recorded because the wrong version was written in this very docblock
 * first: I had claimed no per-model split can be measured, on the grounds that a Bedrock
 * `InvokeModel` call is not a tagged resource. The premise is true and the conclusion does
 * not follow from it. That rule governs per-AGENT attribution, where the agent really is not
 * a resource and any split is pro-rata. The MODEL is published by AWS itself in the Cost
 * Explorer `USAGE_TYPE` dimension, which is what the backend groups by — so a per-model
 * figure is a measured AWS number and does belong under a Live badge. See
 * `dashboardSpendDerive.ts` for the join and for the real, narrower weakness (the model
 * NAME is parsed out of that usage type).
 */

import { useCallback, useEffect, useState } from 'react';

import { governCostApi, type AwsCostTrend } from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
// REUSED, NOT REIMPLEMENTED. Each carries its own per-source `measured` check, which is
// why these tiles cannot disagree with the findings card below them — see the derive block.
import { approvedCount, gatedCount, inProductionCount } from '../loop/modelLoopDerive';
// HOW OLD THESE FIVE NUMBERS ARE. Not decoration: this endpoint is served from a 600s
// process cache, and a read that predated a recorded approval has already been mistaken
// for a failed write. See `ReadFreshness.tsx` for the measurement and for why a fresh read
// renders nothing.
import { ReadAgeNote, readFreshnessDetail } from './ReadFreshness';
import { useModelOnboarding } from './useModelOnboarding';

/**
 * One headline number.
 *
 * THREE STATES, NOT TWO, and conflating any pair of them is how this module has published
 * a false number before: `pending` is "the read has not finished", `value: null` is "it
 * finished and did not answer", and a `0` is a MEASURED ZERO which on this surface is
 * usually the finding itself.
 */
function Kpi({
  label, value, of, hint, tone = 'slate', suffix, pending = false,
}: {
  label: string;
  value: number | null;
  of?: number | null;
  hint: string;
  tone?: 'slate' | 'rose' | 'emerald';
  suffix?: string;
  pending?: boolean;
}) {
  const colour = tone === 'rose'
    ? 'text-rose-700'
    : tone === 'emerald' ? 'text-emerald-700' : 'text-slate-900';
  return (
    <div className="rounded-lg border border-slate-200/60 bg-white/70 p-3">
      <div className="flex items-baseline gap-1">
        {/* NULL IS NOT ZERO. A dash in italics is a read that did not answer; a 0 here is
            a measured zero and is often the finding. */}
        {pending ? (
          <span className="block h-6 w-14 bg-slate-100 rounded animate-pulse" />
        ) : value === null ? (
          <span className="text-sm italic text-slate-400">not measured</span>
        ) : (
          <>
            <span className={`text-xl font-semibold tabular-nums ${colour}`}>
              {suffix === '$' ? `$${value.toLocaleString(undefined, { maximumFractionDigits: 0 })}` : value}
            </span>
            {/* THE DENOMINATOR TRAVELS WITH THE NUMERATOR, always. */}
            {of !== undefined && of !== null && (
              <span className="text-[11px] text-slate-500 tabular-nums">of {of}</span>
            )}
          </>
        )}
      </div>
      <div className="text-[10px] text-slate-600 mt-0.5 cursor-help leading-tight" title={hint}>
        {label}
      </div>
    </div>
  );
}

/**
 * A 30-point sparkline in plain SVG.
 *
 * NOT RECHARTS, and the reason is a measured defect rather than a preference: this module
 * already removed a Recharts bar chart that silently emitted NO rectangle for a zero-valued
 * bar, deleting the row whose zero was the headline finding. A cost series can legitimately
 * contain a zero day, and 30 points with a known min and max do not need a charting library.
 */
function Sparkline({ days }: { days: Array<{ date: string; amount: number }> }) {
  if (days.length < 2) return null;
  const amounts = days.map((d) => d.amount);
  const max = Math.max(...amounts);
  const min = Math.min(...amounts);
  const span = max - min || 1;
  const w = 100;
  const h = 24;
  const pts = days.map((d, i) => {
    const x = (i / (days.length - 1)) * w;
    const y = h - ((d.amount - min) / span) * h;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  }).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="w-full h-6" role="img"
      aria-label={`Daily cost over ${days.length} days, ${days[0].date} to ${days[days.length - 1].date}`}
    >
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5"
        className="text-sky-500" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export default function DashboardKpis() {
  /**
   * THE MODEL LIST, THROUGH THE SHARED HOOK.
   *
   * `/govern/models/onboarding` is the module's most expensive read — 40.3s cold against a
   * 60s client timeout — and three cards on this dashboard need it. The hook de-duplicates
   * the request while it is in flight, so those three mounts issue ONE call; this card
   * still receives and renders the response's own `live`/`source`/`note`, so it badges
   * provenance it actually saw. See `useModelOnboarding` for why the landing does not fetch
   * this on everyone's behalf instead.
   *
   * `loading` is NOT `data === null`. In flight means "not asked yet"; null afterwards
   * means "asked and did not answer". Rendering "not measured" during the first claims a
   * failed read before any read has finished.
   */
  const { data, loading } = useModelOnboarding();

  const [cost, setCost] = useState<AwsCostTrend | null>(null);
  const [costFailed, setCostFailed] = useState(false);
  const [costLoading, setCostLoading] = useState(true);

  const load = useCallback(async () => {
    setCostLoading(true);
    try {
      setCost(await governCostApi.trend());
      setCostFailed(false);
    } catch {
      // A FAILED COST READ IS NOT A ZERO COST. The tile renders not-measured and the
      // sparkline is absent, rather than a flat line at zero which would read as "nothing
      // was spent".
      setCost(null);
      setCostFailed(true);
    } finally {
      setCostLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const funnel = data?.funnel ?? null;
  const total = funnel?.total ?? null;

  /**
   * ── THE SAME HELPERS THE FINDINGS CARD USES, AND MY FIRST VERSION INVENTED FIELDS ──────
   *
   * This read `funnel.operated`, `funnel.approved` and `funnel.cleared`. NONE OF THE THREE
   * EXISTS on the response: the funnel publishes `by_stage`, `gate_pass`, `gate_fail` and
   * `gate_undecidable`, and the two counts that need per-row logic are not on it at all.
   *
   * MEASURED BY DRIVING THE BUILD rather than by reading the type, which is the only reason
   * it was caught: three of the five tiles rendered "not measured" while the findings card
   * directly beneath them published "9 in production · 1 ever approved · of 136 models" and
   * "26 of 136 models have a gate verdict". So the page carried BOTH a false claim that a
   * read had not happened AND two numbers contradicting each other on one screen — the
   * disjoint-populations defect this module exists to have removed, reintroduced by the
   * card meant to summarise it.
   *
   * `approvedCount` and `inProductionCount` are therefore reused, not reimplemented. Each
   * returns `{ count, unknown }` and each returns `count: null` when its OWN read failed
   * (`approvals_measured` / `invocations_measured`) — a per-source distinction a funnel
   * field could not express, and the reason `in_use === null` must never be counted as
   * "not in use". `unknown` is surfaced in the tooltip rather than dropped, because a
   * count of 9 means something different when 40 rows could not be read.
   */
  const inProd = inProductionCount(data);
  const approved = approvedCount(data);
  // The gate's numerator, straight off published fields: pass + fail + undecidable. NOT
  // `gate_pass` alone, which is what "cleared" would mean — this tile says how many have a
  // verdict AT ALL, because the gap between that and `total` is the finding.
  const withVerdict = funnel ? gatedCount(funnel) : null;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span
          className="text-[11px] font-semibold text-slate-700 cursor-help"
          title="The estate at a glance. Every count is read from the one canonical model list, and every one carries its denominator - a bare numerator is the claim shape this module keeps having to retract."
        >
          The estate
        </span>
        {loading
          ? <PendingDataBadge api="govern/models/onboarding" />
          : <LiveDataBadge
              live={data?.live === true}
              source={data?.source}
              /* THE AGE TRAVELS WITH THE PROVENANCE. `note` alone carried the backend's
                 short `Cached Ns ago` stamp and nothing explaining what a non-zero age
                 means for these counts; the age sentence goes first, the note after. */
              detail={readFreshnessDetail(data?.note, data?.cached_age_seconds)}
            />}
        {/* ON THE PAGE ONLY ONCE IT MATTERS. Guarded on `!loading` because an in-flight
            read has no age to report and "read age not reported" during the first 40s
            would be a false claim about a request that has not come back yet - the same
            loading-collapsed-onto-a-verdict defect `ProvenanceBadge` exists to prevent. */}
        {!loading && <ReadAgeNote age={data?.cached_age_seconds} />}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
        <Kpi
          label="models"
          value={total}
          pending={loading}
          hint="Every model this account can reach, from the canonical onboarding read. One population - the same list every other count here is drawn against."
        />
        <Kpi
          label="in production"
          value={inProd.count}
          of={total}
          pending={loading}
          tone={inProd.count !== null && inProd.count > 0 ? 'rose' : 'slate'}
          hint={`Measured as actually invoked in the window, not as deployed - a model nobody calls is not in production regardless of what is registered. ${
            inProd.count === null
              ? 'The invocation read did not answer, so this is UNKNOWN rather than zero.'
              : `${inProd.unknown} model(s) could not be read, so the real figure is at least this.`
          }`}
        />
        {/* CORRECTED 2026-11-12. The `hint` below said "built and is refusing to attach,
            so nothing is blocked today". The refusal ended on 2026-11-11 (`d538cb32`): two
            unsatisfiable guards were narrowed, `iam:PutRolePolicy` ran on nine roles and was
            reverted. This site was missed by the sweep that corrected the same sentence on
            `SectionOpener` and the Approve section, and it surfaced only because
            `test_dashboard_spend_join.test.ts` pinned the stale wording — the GATE found it,
            not the audit, which is the argument for pinning a rendered claim at all. */}
        <Kpi
          label="ever approved"
          value={approved.count}
          of={total}
          pending={loading}
          tone={approved.count !== null && inProd.count !== null && approved.count < inProd.count
            ? 'rose' : 'slate'}
          hint={`A recorded human decision. Approving restricts nothing - the stage that would PREVENT an unapproved model from being invoked is stage 7, where the control is built and proven (applied to nine roles and reverted) with nothing attached today, so nothing is blocked right now. ${
            approved.count === null
              ? 'The approval read did not answer, so this is UNKNOWN rather than zero.'
              : `${approved.unknown} model(s) could not be read.`
          }`}
        />
        <Kpi
          label="have a gate verdict"
          value={withVerdict}
          of={total}
          pending={loading}
          hint="Judged against the policy thresholds, to ANY verdict - pass, fail or undecidable. Not 'cleared': the number that matters on this tile is how many have been judged at all, because the gap between it and the total is models nothing has assessed."
        />
        {/* ── "all AWS", NOT "cost" ─────────────────────────────────────────────────────
            This tile nearly shipped labelled "cost, last 30 days" on a MODEL dashboard,
            where it would read as model spend. It is not: `get_trend` issues
            GetCostAndUsage with NO Filter at all, so it is every service on the account -
            EC2, S3, the lot. Verified by reading the service, not by assuming from the
            endpoint name. Model spend is the card below and is a different, smaller
            number over a longer window. */}
        <Kpi
          label="all AWS, last 30 days"
          value={cost?.total ?? null}
          pending={costLoading}
          suffix="$"
          tone="slate"
          hint="EVERY AWS SERVICE on this account, not just Bedrock and not just models - the trend read applies no service filter. It is here for velocity: a step change in the daily line is worth knowing even when it is not model spend. Model spend specifically is on the card below, over a longer window."
        />
      </div>

      {/* THE TREND, with its window named. A sparkline with no dates is a shape, not a
          measurement. */}
      {cost && cost.days.length > 1 && (
        <div className="rounded-lg border border-slate-200/60 bg-white/70 p-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span
              className="text-[10px] font-medium text-slate-600 cursor-help"
              title="Daily Cost Explorer amounts for EVERY service on the account - the trend read applies no service filter, so this is not a model-spend line. Rendered in plain SVG rather than through a charting library: this module already removed a Recharts bar chart that silently dropped a zero-valued row, and a cost series can legitimately contain a zero day."
            >
              Daily spend, all AWS services
              <span className="text-slate-400">
                {' · '}{cost.days[0].date} to {cost.days[cost.days.length - 1].date}
              </span>
            </span>
            <span className="flex items-center gap-2">
              {cost.avg_per_day !== null && (
                <span className="text-[10px] text-slate-600 tabular-nums">
                  ${cost.avg_per_day.toLocaleString(undefined, { maximumFractionDigits: 0 })}/day
                </span>
              )}
              <LiveDataBadge live={cost.live} source={cost.source} detail={cost.note ?? undefined} />
            </span>
          </div>
          <div className="mt-1.5">
            <Sparkline days={cost.days} />
          </div>
        </div>
      )}

      {costFailed && (
        <div className="rounded-lg border border-slate-200/60 bg-slate-50 p-2.5 flex items-start gap-1.5">
          <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
          <span className="text-[10px] text-slate-600 leading-snug">
            The cost read did not answer, so spend is UNKNOWN for this window — not zero.
            Every other number on this page is unaffected: they come from a different read.
          </span>
        </div>
      )}
    </div>
  );
}

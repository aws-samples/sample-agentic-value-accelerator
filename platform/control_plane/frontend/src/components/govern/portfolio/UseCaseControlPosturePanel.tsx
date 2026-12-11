/**
 * Whether the controls this use case's tier REQUIRES are actually in place.
 *
 * The tier panel above answers "what does this tier require". This answers "is it there",
 * and until 2026-11-25 nothing in the platform asked the second question.
 *
 * ── THE TWO BLOCKS ARE NEVER SUMMED, AND THIS COMPONENT IS WHERE THAT MATTERS ────────────
 * The methodology has two kinds of dimension and they are not commensurable. POLICIES and
 * TESTING accumulate - a Tier 4 use case owes sixteen separate items you can point at.
 * APPROVER, OVERSIGHT and REVALIDATION replace - it owes exactly one of each, taken from
 * this tier alone. Add sixteen and three, divide by anything, and the number means nothing.
 *
 * The platform this methodology came from did exactly that and published a `securityPct`
 * that reached **300%**. So there is no combined figure on the server response and none is
 * computed here: the two blocks are rendered side by side with their own arithmetic, and a
 * reader who wants one headline gets a PAIR.
 *
 * ── A PERCENTAGE WITHOUT ITS COVERAGE IS THE TRAP THIS SURFACE IS BUILT AROUND ───────────
 * `pct_of_observed` is `in_place / (in_place + not_in_place)` - the denominator is the
 * OBSERVED subset, so a control AVA cannot see is excluded from both sides rather than
 * counted as a failure. That is the honest arithmetic, and it has a consequence: on a Tier 4
 * use case this field reads **100.0** off a denominator of ONE out of sixteen.
 *
 * A "100%" chip beside a critical system with fifteen unobserved obligations would be the
 * most damaging thing this module could render. So `coverage_pct` is shown FIRST and in the
 * same breath, every time, and the big number is the coverage rather than the score. "Every
 * control we can see is in place, and we can see 6% of them" is the sentence.
 *
 * ── NOT-OBSERVABLE IS A PLATFORM GAP AND IS NEVER RED ────────────────────────────────────
 * Same rule the approval-gate strip follows for `unmeasurable`. A control AVA holds no
 * signal for is slate, not rose: no amount of work on the use case turns it green, so a red
 * X would send an operator hunting for work that does not exist. Each one carries its reason
 * and, where one exists, WHAT WOULD MAKE IT OBSERVABLE - so the gap is something to price
 * rather than a blank. Three of nineteen obligations are observable today, and the panel
 * leads with that fact rather than burying it.
 *
 * ── NO TIER MEANS NO CONTROL SET, NOT AN EMPTY ONE ───────────────────────────────────────
 * `applies: false` arrives with NULL blocks. An empty block would read as "this tier
 * requires no controls", which is false for every tier - Tier 1 already owes a read-only
 * allow-list and evaluations with thresholds. And the control set is never defaulted to
 * Tier 1's for an untiered use case: that would hand it a posture it is not entitled to.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  useCasePortfolioApi,
  type ControlBlock,
  type ControlObservation,
  type ControlPosture,
  type ControlState,
} from '../../../api/client';
import { Icon, type IconName } from '../icons';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/**
 * State presentation. NOT-OBSERVABLE IS SLATE AND NEVER ROSE - it is a platform gap, not a
 * control failure, and the whole point of the three-valued model is that those look
 * different. A total record over the three states the server emits, so a fourth cannot
 * render as a blank.
 */
const STATE: Record<ControlState, { icon: IconName; cls: string; label: string }> = {
  'in-place': { icon: 'check-circle', cls: 'text-emerald-600', label: 'in place' },
  'not-in-place': { icon: 'x-circle', cls: 'text-rose-600', label: 'not in place' },
  'not-observable': {
    icon: 'minus-circle',
    cls: 'text-slate-400',
    label: 'AVA cannot observe this',
  },
};

const KIND_HEADING: Record<string, { title: string; detail: string }> = {
  cumulative: {
    title: 'Policies and testing — cumulative',
    detail:
      'Every item from Tier 1 up to this tier is owed. A non-cumulative reading would '
      + 'publish a Tier 4 use case as needing one test.',
  },
  replace: {
    title: 'Approver, oversight and revalidation — one slot each',
    detail:
      'Taken from this tier alone, not accumulated. A Tier 4 use case owes one approver, '
      + 'not four.',
  },
};

export default function UseCaseControlPosturePanel({ useCaseId }: { useCaseId: string }) {
  const [posture, setPosture] = useState<ControlPosture | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPosture(await useCasePortfolioApi.controlPosture(useCaseId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The control posture could not be read.');
    } finally {
      setLoading(false);
    }
  }, [useCaseId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <div className={`${CARD} p-4`}>
        <div className="text-sm font-semibold text-slate-900">Control posture</div>
        <div className="text-[11px] text-slate-500 mt-1">Reading the tier&rsquo;s control set…</div>
      </div>
    );
  }

  if (error || posture === null) {
    return (
      <div className={`${CARD} p-4`}>
        <div className="text-sm font-semibold text-slate-900">Control posture</div>
        <div className="text-[11px] text-rose-700 mt-1">
          {error ?? 'The control posture could not be read.'} Nothing below is a statement
          about this use case&rsquo;s controls.
        </div>
      </div>
    );
  }

  return (
    <div className={`${CARD} p-4`}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-slate-900">Control posture</div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Whether the controls this use case&rsquo;s tier requires are in place — the other
            half of the tier above, which only says what is required.
          </div>
        </div>
        {posture.tier !== null && (
          <span className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-700 shrink-0">
            {posture.tier_label ?? `Tier ${posture.tier}`}
            {posture.tier_is_signed === false && ' · unsigned'}
          </span>
        )}
      </div>

      {/* NO TIER, OR AN UNREADABLE STORE. The reason is the whole answer here, and the
          blocks are deliberately absent rather than empty. */}
      {!posture.applies || posture.cumulative === null || posture.replace === null ? (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
          {posture.reason}
        </div>
      ) : (
        <>
          <div className="mt-3 text-[11px] text-slate-600">{posture.reason}</div>
          {/* THE TWO BLOCKS SIDE BY SIDE AND NEVER ADDED. No element here combines them. */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 mt-3">
            <Block block={posture.cumulative} />
            <Block block={posture.replace} />
          </div>
          <div className="mt-3 text-[10px] text-slate-500 leading-relaxed">
            The two blocks are counted separately and are never summed. Accumulated policy
            and testing obligations and single-slot oversight dimensions share no
            denominator, so there is deliberately no overall posture figure — the platform
            this methodology came from summed them anyway and published percentages above
            100%.
          </div>
        </>
      )}
    </div>
  );
}

function Block({ block }: { block: ControlBlock }) {
  const heading = KIND_HEADING[block.kind] ?? { title: block.kind, detail: '' };
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="text-[11px] font-semibold text-slate-800">{heading.title}</div>
      <div className="text-[10px] text-slate-500 mt-0.5">{heading.detail}</div>

      {/* COVERAGE IS THE BIG NUMBER, NOT THE SCORE. `pct_of_observed` reads 100.0 off a
          denominator of one out of sixteen on a Tier 4 use case, so leading with it would
          put "100%" beside a critical system with fifteen unobserved obligations. The
          score is published second and in smaller type, and never without the coverage. */}
      <div className="flex items-baseline gap-2 mt-2">
        <span className="text-xl font-semibold text-slate-900 tabular-nums">
          {block.coverage_pct}%
        </span>
        <span className="text-[10px] text-slate-500">
          of this tier&rsquo;s {block.total} {block.kind} control
          {block.total === 1 ? '' : 's'} can be observed at all
        </span>
      </div>
      <div className="text-[11px] text-slate-700 mt-1 tabular-nums">
        {block.pct_of_observed === null ? (
          <span className="text-slate-500">
            No score: nothing in this block could be observed, so there is no denominator.
            This is not 0% in place.
          </span>
        ) : (
          <>
            <span className="font-medium">{block.pct_of_observed}%</span> of the{' '}
            {block.observed_denominator} observable one
            {block.observed_denominator === 1 ? '' : 's'} in place
          </>
        )}
      </div>

      <div className="flex items-center gap-2 mt-2 text-[10px] text-slate-500 tabular-nums">
        <span>{block.in_place} in place</span>
        <span>·</span>
        <span>{block.not_in_place} not in place</span>
        <span>·</span>
        <span>{block.not_observable} not observable</span>
        <span>·</span>
        <span>{block.total} required</span>
      </div>
      <div className="text-[10px] text-slate-500 mt-1 leading-relaxed">{block.basis}</div>

      <ul className="mt-2 space-y-1">
        {block.observations.map(o => (
          <Observation key={`${o.dimension}:${o.item}`} o={o} />
        ))}
      </ul>
    </div>
  );
}

function Observation({ o }: { o: ControlObservation }) {
  const s = STATE[o.state] ?? STATE['not-observable'];
  return (
    <li className="flex items-start gap-2 text-[11px]">
      <Icon name={s.icon} className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${s.cls}`} />
      <div className="min-w-0">
        <div className="text-slate-800">
          {o.item}
          {o.introduced_at_tier !== null && (
            <span
              className="ml-1 text-[9px] px-1 rounded bg-slate-100 text-slate-500"
              title={`Introduced at Tier ${o.introduced_at_tier}, so it is inherited rather than added by this tier.`}
            >
              from T{o.introduced_at_tier}
            </span>
          )}
          <span className={`ml-1 text-[9px] ${s.cls}`}>{s.label}</span>
        </div>
        <div className="text-[10px] text-slate-500 leading-relaxed">{o.reason}</div>
        {/* THE SIGNAL IS RENDERED, not just carried. An observed verdict with no visible
            basis is indistinguishable from an assumption, which is the defect in the
            ported gate table where nine checks returned true with nothing behind them. */}
        {o.signal !== null && (
          <div className="text-[10px] text-slate-400">Read from: {o.signal}</div>
        )}
      </div>
    </li>
  );
}

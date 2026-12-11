/**
 * Use Case Portfolio Lifecycle — the Govern module's portfolio board.
 *
 * TWO AXES, RENDERED SIDE BY SIDE AND LABELLED. `Declared` is the Plan module's own
 * `UseCaseStatus` (the owner's disposition, written by Plan's UI); `Stage` is the governed
 * lifecycle position from the Govern-owned store. They disagree legitimately - a use case
 * an owner calls "Production" may never have entered governance - and that disagreement is
 * the single most useful thing on this screen. Publishing one number for both would hide
 * exactly the gap the portfolio exists to show.
 *
 * WHAT THIS SCREEN REFUSES TO DRAW
 * --------------------------------
 * * **No risk score under a Live badge when nothing was scored.** Measured on the
 *   reference estate: all 10 use cases still carry the default 3 on every one of their 26
 *   sub-scores, so every one computes risk 9 / "CONDITIONAL GO". Those render as
 *   "Not assessed", because a mid-scale number from an untouched form looks exactly like
 *   an assessment.
 * * **No funnel drop-off.** The backend deliberately publishes no `drop_from_previous`;
 *   adjacent stage counts do not describe a flow when a use case can enter the lifecycle
 *   at any stage, and the arithmetic went negative on real data. The bars show `now`,
 *   `ever reached` and `entered directly` instead, which describe the shape without
 *   inventing a flow.
 * * **No zero where the question was not asked.** Agent counts are 0 until the build join
 *   is requested, and the caption says so rather than letting that read as "nothing built".
 */
import { useMemo, useState } from 'react';
import UseCasePipeline from './UseCasePipeline';
import UseCaseApprovals from './UseCaseApprovals';
import UseCaseInnovationFunnel from './UseCaseInnovationFunnel';
import { Link } from 'react-router-dom';
import { Icon, type IconName } from '../icons';
import PolicyEvidencePanel from './PolicyEvidencePanel';
import { LiveDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED } from '../KpiProvenance';
import { MiniStatCard } from '../StatCard';
import {
  BAND_CAPTION,
  BAND_LABEL,
  BAND_ORDER,
  STAGE_ICON,
  bandTone,
  useUseCasePortfolio,
} from './useUseCasePortfolio';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

export default function UseCasePortfolio() {
  const {
    data, stages, loading, error, live, source, note,
    maxFunnelCount, refresh, includeBuild, setIncludeBuild,
    coverage, coverageError,
  } = useUseCasePortfolio();
  const [bandFilter, setBandFilter] = useState<string | null>(null);
  // THREE TABS, matching the source platform's layout. Approvals was deliberately absent
  // until the requirement gate engine existed - a tab that renders nothing is worse than
  // an absent one, because it promises a surface that is not there. It renders now.
  const [tab, setTab] = useState<'portfolio' | 'pipeline' | 'approvals' | 'funnel'>('pipeline');

  const rows = useMemo(() => {
    if (!data) return [];
    if (!bandFilter) return data.rows;
    const inBand = new Set(
      data.funnel.filter(b => b.band === bandFilter).map(b => b.stage)
    );
    // An ungoverned row has no stage, so it belongs to no band and is filtered out by
    // every band selection rather than falling into one by default.
    return data.rows.filter(r => r.stage !== null && inBand.has(r.stage));
  }, [data, bandFilter]);

  /**
   * The scoring population, partitioned TWO ways here - measured and unread - over a
   * three-state field. `scoring_is_default` is `true` (every one of the 26 sub-scores is
   * still the default), `false` (at least one is not) or `null` (the raw scores could not be
   * read); this memo splits off the nulls, and the backend's `unscored_count` splits the rest.
   * (The heading said "THREE ways: measured, and unread", which named two.)
   *
   * WHY THE FIGURE CANNOT USE `total_use_cases` AS ITS DENOMINATOR. `unscored_count` is counted
   * by the backend over the MEASURED SUBSET only - rows whose `scoring_is_default` is not
   * null - which it corrected for exactly this reason: "putting an unmeasured row in a
   * denominator as if it had been measured" (`govern_use_case_portfolio_service.py`). So
   * 10 unreadable rows plus 4 scored rows yields `unscored_count: 0`, and comparing that to
   * `total_use_cases` made the tile claim all 14 had been scored.
   *
   * The measured count is re-derived here from the rows rather than taken from a response
   * field, because no response field carries it: every row publishes `scoring_is_default`,
   * and `data.rows` is the same population the backend counted over.
   */
  const scoring = useMemo(() => {
    if (!data) return null;
    const measured = data.rows.filter(r => r.scoring_is_default !== null).length;
    return { measured, unread: data.rows.length - measured };
  }, [data]);

  const funnelByBand = useMemo(() => {
    if (!data) return [];
    return BAND_ORDER.map(band => ({
      band,
      buckets: data.funnel.filter(b => b.band === band),
    })).filter(g => g.buckets.length > 0);
  }, [data]);

  /**
   * THE "NEVER SCORED" CAPTION - FOUR READ STATES, AND NO CAUSE IT CANNOT MEASURE.
   *
   * THREE DEFECTS FIXED HERE, all of them in the caption rather than the number.
   *
   * 1. A NORMAL IN-FLIGHT LOAD RENDERED AS A FAILED READ. The value arm is guarded with
   *    `loading ? NOT_MEASURED : ...` and this one was not, so while loading `data` is null,
   *    `data?.unscored_count` is `undefined`, and the caption read "Whether these were scored
   *    could not be read" on EVERY first paint, and on a first read that FAILED. A read in
   *    flight is not a read that failed. The sibling figure beside it already had the right
   *    shape (`data ? ... : awaiting read`).
   *
   *    NOT "every refresh", WHICH IS WHAT THIS SAID UNTIL 2026-12-03 AND IS FALSE.
   *    `useUseCasePortfolio` calls `setLoading(true)` on every refresh but calls `setData`
   *    ONLY in the success arm (`useUseCasePortfolio.ts:64` against `:77`, and `setData` has
   *    exactly one call site in the file), so `data` still holds the PREVIOUS response while a
   *    refresh is in flight. The defect therefore needed `data` to have never been set:
   *    the first paint, or a failure before any response landed. A FAILED REFRESH does not
   *    reach it either, for the same reason - the previous response is still there, and
   *    `setError` does not clear it. The distinction matters because it is the difference
   *    between a defect every reader saw on arrival and one only a cold failure reaches.
   * 2. A WRONG DENOMINATOR. `unscored_count === 0` was captioned "Every use case has been
   *    scored" and `unscored_count === data.total_use_cases` was the "every one" arm - but
   *    the count is over the MEASURED subset, so 10 unreadable rows plus 4 scored ones gives
   *    0 and the tile claimed all 14 were scored. Nothing universal is claimed now unless
   *    the unread count is zero, and the denominator carried is always `scoring.measured`.
   * 3. AN UNMEASURABLE CAUSE. "risk figures are assessments" is not what the flag measures:
   *    `scoring_is_default === false` means only that not every one of the 26 sub-scores is
   *    still the default of 3. That is evidence somebody touched the form; it is not evidence
   *    that an assessment happened. A surface may publish what it measured and must not
   *    assert a cause it cannot measure.
   */
  const neverScoredSub = (() => {
    if (loading) return 'Awaiting read';
    if (!data || scoring === null) return 'The portfolio could not be read';
    const unscored = data.unscored_count;
    if (unscored === null) return 'Whether these were scored could not be read';
    if (scoring.unread > 0) {
      return `${unscored} of the ${scoring.measured} use cases whose raw scores could be `
        + `read carry only defaults. ${scoring.unread} more could not be read at all and `
        + 'are in neither figure';
    }
    if (unscored === 0) {
      return `None of the ${scoring.measured} still carries the default on every sub-score`;
    }
    if (unscored === scoring.measured) {
      return `All ${scoring.measured} carry only defaults, so every risk figure is arithmetic`;
    }
    return `${unscored} of ${scoring.measured} carry only defaults, so their risk is arithmetic`;
  })();

  return (
    <div className="space-y-4">
      {/* ── header ── */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">Use Case Portfolio</h1>
          <p className="text-xs text-slate-600 mt-0.5 max-w-3xl">
            The governed lifecycle of every registered use case, from idea to retirement.
            Two axes are shown per row and they are not the same thing:{' '}
            <span className="font-medium text-slate-800">Declared</span> is what the owner
            recorded in Plan;{' '}
            <span className="font-medium text-slate-800">Stage</span> is where governance
            has actually taken it.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <LiveDataBadge live={live} source={source} detail={note ?? undefined} />
          <button
            type="button"
            onClick={refresh}
            className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 inline-flex items-center gap-1.5"
          >
            <Icon name="arrow-path" className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {/* The response note is rendered IN FULL and never truncated. It is the only place
          that distinguishes a measured zero from an unasked question, and the SLA work
          earlier established that a note which renders through a clamp is worse than
          none - a reader sees a confident number and a cut-off caveat. */}
      {note && (
        <div className="flex items-start gap-2 text-[11px] text-slate-600 bg-slate-50/80 border border-slate-200/60 rounded-lg px-3 py-2">
          <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>{note}</span>
        </div>
      )}

      {/* ── tab strip, two wide cards rather than small tabs ──
          Lifted from the source platform's layout, which the customer picked out as the
          intuitive part: each tab states what it is FOR under its name, so an operator
          arriving cold knows which one answers their question without clicking both. */}
      {/* FOUR COLUMNS AS OF 2026-11-30, not three. The grid count is NOT decoration: with
          `grid-cols-3` a fourth tab wraps onto its own row and reads as a different kind of
          control. It must move whenever this list does. */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {([
          ['funnel', 'Innovation', 'Pre-governance ideas and prototypes. No gate applies yet.'],
          ['pipeline', 'Pipeline', 'Visual stage board. Drag a card to move it.'],
          ['approvals', 'Approvals', 'Gate requirements, approvers and what is blocked.'],
          ['portfolio', 'Portfolio', 'Business value, risk and readiness overview.'],
        ] as const).map(([id, label, caption]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`text-left rounded-xl px-4 py-2.5 border transition ${
              tab === id
                ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
                : 'bg-white/80 border-slate-200/60 text-slate-700 hover:border-indigo-300'
            }`}
          >
            <div className="text-sm font-semibold">{label}</div>
            <div className={`text-[10px] ${tab === id ? 'text-indigo-100' : 'text-slate-500'}`}>
              {caption}
            </div>
          </button>
        ))}
      </div>

      {error && (
        <div className="flex items-start gap-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
          <span>
            The portfolio could not be read, so this page is showing nothing rather than
            zero. {error}
          </span>
        </div>
      )}

      {/* ── THE FOUR FIGURES, ON ONE LINE ──
          THEY WERE FOUR `StatCard`s IN A `grid-cols-4`, AND THAT COST 111px - the largest
          removable block above the board, measured in Chrome at 1440x900 on 2026-12-03
          (y=201, height 111). Three of the four figures are already on the board below: the
          registered count is its card count, the governed count is the sum of its lane
          counts, and the scoring fact is in its universal-facts line. A tile is the right
          shape for a figure a reader comes to the page FOR; it is the wrong shape for a
          figure that is also drawn twenty pixels further down. One ~30px strip instead.

          EVERY FACT SURVIVES THE COMPRESSION, which is the whole constraint:
            * each figure keeps its `loading ? NOT_MEASURED` guard, so a read in flight still
              renders an em dash rather than a zero;
            * AGENTS ATTRIBUTED keeps its em dash AND its reason VISIBLE rather than on hover
              - a NOT-ASKED rendered as a count is the defect this module exists to prevent,
              and a hover-only disclosure is one a reader does not know to look for;
            * NEVER SCORED keeps the full `neverScoredSub` sentence visible, deliberately
              including its precision ("still carries the default on every sub-score" rather
              than "scored"), because that wording is the one the board's own universal-facts
              line was reworded to match;
            * the two method sentences that are not disclosures - what the registry counts and
              what the governed count means - ride `title=`, which is where a method belongs
              once its figure is no longer in doubt. */}
      <div className={`${CARD} px-3 py-1.5 flex items-center flex-wrap gap-x-3 gap-y-1 text-[11px]`}>
        <span title="Counted in the Plan registry, governed or not. This is the denominator every other figure on this strip is a subset of.">
          <span className="text-slate-500">Registered</span>{' '}
          <span className="font-semibold text-slate-900 tabular-nums">
            {loading ? NOT_MEASURED : data?.total_use_cases ?? NOT_MEASURED}
          </span>
        </span>
        <span className="w-px h-3 bg-slate-200 shrink-0" aria-hidden="true" />
        <span title="Use cases with a recorded lifecycle stage. A use case the owner calls Production may never have entered governance, which is the gap this board exists to show.">
          <span className="text-slate-500">In lifecycle</span>{' '}
          <span
            className={`font-semibold tabular-nums ${
              data && data.governed_count > 0 ? 'text-emerald-700' : 'text-slate-400'
            }`}
          >
            {loading ? NOT_MEASURED : data?.governed_count ?? NOT_MEASURED}
          </span>{' '}
          <span className="text-slate-500">
            {data ? `(${data.ungoverned_count} never entered)` : '(awaiting read)'}
          </span>
        </span>
        <span className="w-px h-3 bg-slate-200 shrink-0" aria-hidden="true" />
        <span>
          <span className="text-slate-500">Never scored</span>{' '}
          {/* THE "EVERY ONE" TONE IS GATED ON THE MEASURED DENOMINATOR, not on
              `total_use_cases`. It read `unscored_count === data.total_use_cases`, which can
              only be reached when nothing was unread, so with 10 unreadable rows the figure
              could never go red however bad the readable 4 were - and could claim the
              opposite. `scoring.unread === 0` is the condition that makes the two comparable
              at all. This was a `StatCard` `variant` until 2026-12-03 and is a text tone now;
              the ladder is the same one. */}
          <span
            className={`font-semibold tabular-nums ${
              data?.unscored_count && scoring && scoring.unread === 0
                && data.unscored_count === scoring.measured
                ? 'text-rose-700'
                : data?.unscored_count
                  ? 'text-amber-700'
                  : 'text-slate-900'
            }`}
          >
            {loading
              ? NOT_MEASURED
              : data?.unscored_count === null || data?.unscored_count === undefined
                ? NOT_MEASURED
                : data.unscored_count}
          </span>{' '}
          {/* THE CAPTION FOLLOWS THE COUNT, NOT THE WORST CASE, because a caveat that outlives
              the condition it describes teaches the reader to ignore captions - which costs
              the ones that are true. It was a two-way branch before 2026-12-02 ("every use
              case" when all were unscored, "Risk score is arithmetic on untouched defaults"
              for everything else, including ZERO), which rendered "NEVER SCORED / 0 / Risk
              score is arithmetic on untouched defaults" against an estate where
              `scoring_is_default` is false on all 14 rows. The ladder lives in
              `neverScoredSub` above, where its four read states and the three further defects
              fixed on 2026-12-03 are written out. It stays VISIBLE rather than moving to a
              `title=`, because three of its four arms are themselves not-measured
              disclosures. */}
          <span className="text-slate-500">{neverScoredSub}</span>
        </span>
        <span className="w-px h-3 bg-slate-200 shrink-0" aria-hidden="true" />
        <span
          title={
            includeBuild
              ? 'Summed over the per-use-case agent counts, each counted from the ava:use-case-id resource tag on the AWS fleet. An unreadable tag is not an untagged agent, so a floor is marked as one below.'
              : undefined
          }
        >
          <span className="text-slate-500">Agents attributed</span>{' '}
          <span
            className={`font-semibold tabular-nums ${includeBuild ? 'text-sky-700' : 'text-slate-400'}`}
          >
            {loading
              ? NOT_MEASURED
              : !includeBuild
                ? NOT_MEASURED
                : data?.rows.reduce((s, r) => s + r.agent_count, 0) ?? NOT_MEASURED}
          </span>{' '}
          <span className="text-slate-500">
            {includeBuild
              ? 'by the ava:use-case-id resource tag'
              : 'not measured — switch on the fleet join beside this'}
          </span>
        </span>
        <span className="w-px h-3 bg-slate-200 shrink-0" aria-hidden="true" />
        {/* THE CONTROL NOW SITS BESIDE THE FIGURE IT CHANGES, and that is the reason for the
            fold rather than the 49px it reclaims. This toggle was its own card below the strip,
            so the AGENTS ATTRIBUTED caption had to say "enable the build join BELOW" - a
            direction to go looking, for a control that governs the number it is printed next
            to. The caption now names something on the same line, and the readable/floor
            disclosure that used to live in the toggle's card sits with the count it qualifies.

            MEASURED, 2026-12-07 at 1756x906 against the live estate: the board began at y=311
            with the strip 29px at y=218 and the toggle card 35px at y=261, so the second card
            plus its 14px gap was ~49px of the chrome. THE PIXEL SAVING IS THE WEAKER HALF OF
            THE ARGUMENT and is recorded as such: the board measured 439px in a 906px viewport
            with nothing scrolling, so it was not short of room. Co-location is the part that
            is true regardless of viewport.

            §11.6's item 5 also named "the orphan-records note" as the other 49px to fold.
            There is no orphan-records note on this surface - `grep -n orphan` over this file
            returns NOTHING, and the 66px band at y=70 is the never-scored notice, a different
            element. Either it never lived here or it went when the orphan it described was
            cleared on 2026-12-04. A backlog figure naming an element that does not exist is
            the third stale number found in that section; do not go looking for it. */}
        <label
          className="flex items-center gap-1.5 text-slate-700 cursor-pointer"
          title="Counts agents per use case from the ava:use-case-id resource tag. Off by default because it costs a fleet-wide read: measured 14.6s on a cold process and 11.8s warm against 55 agent runtimes on 2026-11-30, and slower on larger estates. An unreadable tag is never treated as an untagged agent, so the total is marked a floor whenever any tag could not be read."
        >
          <input
            type="checkbox"
            checked={includeBuild}
            onChange={e => setIncludeBuild(e.target.checked)}
            className="rounded border-slate-300 w-3 h-3"
          />
          <span className="font-medium">Join the AWS fleet</span>
          {/* THE COST FIGURE IS MEASURED, DATED, AND WAS OVERSTATED BY ~4.5x.
              This read "around 66 seconds cold", which is the `~38-66s` figure carried in
              three other places in this module. Re-measured 2026-11-30 against the
              reference estate (55 agent runtimes): **14.6s on the FIRST call in a
              brand-new uvicorn process** - a true cold read, not a warm one - then 11.8s
              warm. Three successive calls in an already-warm process gave 27.6 / 20.4 /
              18.1s, so the spread is real but the ceiling is not 66.

              WHY A WRONG COST FIGURE MATTERS MORE THAN IT LOOKS: this toggle is the ONLY
              way to see the `ava:use-case-id` join on this board, and a label claiming a
              minute of latency is a label telling the operator not to click it. An
              overstated cost suppresses a real capability exactly as effectively as a bug.

              The earlier figure is retained rather than deleted because it may have been
              honest when taken - a different estate size or a cold Lambda would move it,
              and the number is a property of the ESTATE, not of this code. Re-derive it
              rather than trusting this comment; that is the standing rule here, and this
              line is itself the worked example of a measurement going stale in a rendered
              string. */}
          {/* THE COST STAYS VISIBLE, shortened but not moved to the tooltip, because the
              comment above establishes it is not a method note - it is the figure that decides
              whether an operator clicks at all. The full measurement, its correction and its
              date ride the label's `title=`, which is where a method belongs once its figure is
              no longer in doubt. */}
          <span className="text-slate-500">— a ~15s fleet-wide read, off by default</span>
        </label>
        {/* THE FLOOR DISCLOSURE MOVED HERE WITH THE TOGGLE and is still VISIBLE rather than
            hovered: "counts are a floor" qualifies the Agents attributed figure three segments
            to the left, and an unreadable tag counted as an untagged agent is the defect this
            module exists to prevent. It renders only when the join was requested, because with
            the join off there is no count for it to qualify. */}
        {includeBuild && (
          <span className="text-slate-500">
            {data?.rows.some(r => !r.agents_complete)
              ? 'Some tags were unreadable — counts are a floor'
              : 'Every agent tag was readable'}
          </span>
        )}
      </div>

      {/* ── APPROVALS TAB ── */}
      {/* THE STORE-WIDE CENSUS SITS ABOVE THE PER-USE-CASE PANEL, never inside it. These are
          ONE fact about ONE read of the whole approval store, and restating them beside a
          single use case would invite a reader to believe that row was measured
          independently - which is exactly why the backend keeps `ApprovalScopeCoverage`
          separate from `UseCaseApprovalsResponse`. */}
      {tab === 'approvals' && (
        <div className="space-y-4">
          <PolicyEvidencePanel coverage={coverage} coverageError={coverageError} />
          <UseCaseApprovals />
        </div>
      )}

      {/* `agentsRequested` is passed EXPLICITLY rather than letting the funnel infer it from
          `agent_count === 0`. Those are different facts: with the fleet join unrequested,
          every count is 0 and means "not measured". A surface that inferred "no agents
          attributed" from an unrequested read would publish a governance finding off a read
          nobody paid for - the same not-requested-is-not-zero rule the readiness strip
          follows. */}
      {tab === 'funnel' && (
        <UseCaseInnovationFunnel
          rows={data?.rows ?? []}
          agentsRequested={includeBuild}
          live={Boolean(data?.live)}
          /* The hook's own refetch. Without it a submitted idea is written and the board keeps
             showing the old rows, which reads as a silent failure and invites a duplicate
             submission - so the prop is required rather than optional. */
          onIdeaSubmitted={refresh}
        />
      )}

      {/* ── PIPELINE TAB ── */}
      {tab === 'pipeline' && (
        loading ? (
          <div className="text-xs text-slate-500">Reading the portfolio…</div>
        ) : data ? (
          <UseCasePipeline data={data} stages={stages} onMoved={refresh} />
        ) : null
      )}

      {/* ── funnel (portfolio tab) ── */}
      {tab === 'portfolio' && (
      <div className={`${CARD} p-4`}>
        <div className="flex items-start justify-between mb-3">
          <div>
            <div className="text-sm font-semibold text-slate-900">Lifecycle</div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Three numbers per stage and deliberately no drop-off: a use case can enter the
              lifecycle at any stage, so adjacent counts do not describe a flow.
            </div>
          </div>
          {bandFilter && (
            <button
              type="button"
              onClick={() => setBandFilter(null)}
              className="text-[11px] text-slate-600 hover:text-slate-900 inline-flex items-center gap-1"
            >
              <Icon name="x-mark" className="w-3 h-3" />
              Clear band filter
            </button>
          )}
        </div>

        {loading ? (
          <div className="text-xs text-slate-500">Reading the portfolio…</div>
        ) : (
          <div className="space-y-4">
            {funnelByBand.map(({ band, buckets }) => {
              const tone = bandTone(band);
              return (
                <div key={band}>
                  <button
                    type="button"
                    onClick={() => setBandFilter(bandFilter === band ? null : band)}
                    className={`text-[11px] font-semibold uppercase tracking-wide mb-1.5 inline-flex items-center gap-1.5 ${tone.text} hover:underline`}
                    title={BAND_CAPTION[band]}
                  >
                    {BAND_LABEL[band] ?? band}
                    <Icon name="information-circle" className="w-3 h-3 opacity-60" />
                  </button>
                  <div className="text-[10px] text-slate-500 mb-2 max-w-3xl">
                    {BAND_CAPTION[band]}
                  </div>
                  <div className="space-y-1">
                    {buckets.map(b => {
                      const width = maxFunnelCount > 0
                        ? Math.round((b.ever_reached / maxFunnelCount) * 100)
                        : 0;
                      return (
                        <div key={b.stage} className="flex items-center gap-3">
                          <div className="w-44 shrink-0 flex items-center gap-1.5">
                            <Icon
                              name={(STAGE_ICON[b.stage] ?? 'circle-stack') as IconName}
                              className="w-3.5 h-3.5 text-slate-400 shrink-0"
                            />
                            <span className="text-xs text-slate-700 truncate" title={b.stage}>
                              {b.stage}
                            </span>
                            <span className="text-[10px] text-slate-400 tabular-nums shrink-0">
                              {b.position === null ? '—' : b.position}
                            </span>
                          </div>
                          <div className="flex-1 h-4 bg-slate-100 rounded-full overflow-hidden">
                            {b.ever_reached > 0 && (
                              <div
                                className={`h-full rounded-full ${tone.bar}`}
                                style={{ width: `${Math.max(2, width)}%` }}
                                title={`${b.ever_reached} use case(s) have ever recorded this stage`}
                              />
                            )}
                          </div>
                          <div className="w-56 shrink-0 text-[10px] text-slate-600 tabular-nums flex gap-3">
                            <span title="Use cases whose stage is currently this one">
                              now <span className="font-semibold text-slate-800">{b.count}</span>
                            </span>
                            <span title="Use cases whose history records this stage at any point">
                              ever <span className="font-semibold text-slate-800">{b.ever_reached}</span>
                            </span>
                            <span title="Entered the lifecycle at this stage rather than arriving by transition. This is what makes 'ever' legitimately non-monotonic — a use case already in production when governance started is recorded at Deployed and never reached Submitted.">
                              direct <span className="font-semibold text-slate-800">{b.entered_directly}</span>
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {data && data.governed_count === 0 && (
              <div className="text-[11px] text-slate-600 bg-amber-50/70 border border-amber-200/60 rounded-lg px-3 py-2">
                <span className="font-medium">No use case has entered the governed lifecycle yet,</span>{' '}
                so every bar is empty. That is a measured zero, not a failed read — the
                lifecycle store answered and holds no records. Open a use case below and
                record its stage to start the history that time-in-stage is computed from.
              </div>
            )}
          </div>
        )}
      </div>

      )}

      {/* ── rows (portfolio tab) ── */}
      {tab === 'portfolio' && (
      <div className={`${CARD} overflow-hidden`}>
        <div className="px-4 py-2.5 border-b border-slate-200/60 flex items-center justify-between">
          <div className="text-sm font-semibold text-slate-900">
            Use Cases
            {bandFilter && (
              <span className="ml-2 text-[11px] font-normal text-slate-500">
                filtered to {BAND_LABEL[bandFilter] ?? bandFilter} — ungoverned rows are
                excluded, because a use case with no stage belongs to no band
              </span>
            )}
          </div>
          <span className="text-[11px] text-slate-500 tabular-nums">
            {rows.length} of {data?.total_use_cases ?? 0}
          </span>
        </div>
        {loading ? (
          <div className="px-4 py-6 text-xs text-slate-500">Reading the registry…</div>
        ) : rows.length === 0 ? (
          <div className="px-4 py-6 text-xs text-slate-600">
            {data && data.total_use_cases === 0
              ? 'The use-case registry answered and holds no use cases. Create one in Plan → Use Cases.'
              : 'No use case matches this band filter.'}
          </div>
        ) : (
          <table className="w-full text-xs">
            <thead className="bg-slate-50/80 text-slate-500">
              <tr>
                <th className="text-left font-medium px-4 py-2">Use Case</th>
                <th className="text-left font-medium px-3 py-2">
                  <span title="The Plan module's own UseCaseStatus — what the owner recorded. NOT the governed stage.">
                    Declared
                  </span>
                </th>
                <th className="text-left font-medium px-3 py-2">
                  <span title="The governed lifecycle position. Blank means the use case has never entered the lifecycle, which is different from being at its first stage.">
                    Stage
                  </span>
                </th>
                <th className="text-right font-medium px-3 py-2">
                  <span title="Days since the current stage was entered. Em dash when no history records it — there is no cycle time before the lifecycle store has history, and inventing one is how a hardcoded average ends up on a dashboard.">
                    In stage
                  </span>
                </th>
                <th className="text-right font-medium px-3 py-2">Risk</th>
                <th className="text-right font-medium px-3 py-2">Agents</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.use_case_id} className="border-t border-slate-100 hover:bg-slate-50/60">
                  <td className="px-4 py-2">
                    <Link
                      to={`/govern/use-case-portfolio/${r.use_case_id}`}
                      className="text-slate-900 hover:text-indigo-700 font-medium"
                    >
                      {r.name ?? r.use_case_id}
                    </Link>
                    <div className="text-[10px] text-slate-400 font-mono">{r.use_case_id}</div>
                  </td>
                  <td className="px-3 py-2 text-slate-600">{r.declared_status ?? '—'}</td>
                  <td className="px-3 py-2">
                    {r.stage === null ? (
                      <span
                        className="text-slate-400 italic"
                        title="Never entered the governed lifecycle. Deliberately not shown as the first stage — entering is a decision someone records."
                      >
                        not governed
                      </span>
                    ) : (
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] ${bandTone(
                          data?.funnel.find(b => b.stage === r.stage)?.band ?? 'governance'
                        ).chip}`}
                      >
                        {r.stage}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-600">
                    {r.days_in_stage === null ? (
                      <span className="text-slate-400" title="No stage history records when this stage was entered, so time in stage is not measured.">—</span>
                    ) : (
                      `${r.days_in_stage.toFixed(1)}d`
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {/* THE RISK COLUMN IS THE HONESTY CASE ON THIS SCREEN. A use case whose
                        26 sub-scores are all still 3 computes risk 9 and reads mid-scale,
                        which is indistinguishable from an assessment unless it is said. */}
                    {r.scoring_is_default === true ? (
                      <span
                        className="text-slate-400 italic"
                        title="Every sub-score is still the model default, so nobody has scored this use case. The stored risk value is arithmetic on defaults, not an assessment."
                      >
                        not assessed
                      </span>
                    ) : r.scoring_is_default === null ? (
                      <span className="text-slate-400" title="The raw scores could not be read, so whether this use case was assessed is unknown.">—</span>
                    ) : (
                      <span className="tabular-nums text-slate-700">{r.risk_score ?? '—'}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {!includeBuild ? (
                      <span className="text-slate-400" title="The fleet was not read for this request, so this is not zero agents — it is an unasked question.">—</span>
                    ) : (
                      <span className={r.agents_complete ? 'text-slate-700' : 'text-amber-700'}>
                        {r.agent_count}
                        {!r.agents_complete && (
                          <span title="Some agent tags were unreadable, so this is a floor rather than a total.">+</span>
                        )}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      )}

      {/* ── what this board cannot show, stated rather than omitted ──
          THE HEADING USED TO READ "What this board cannot join yet" AND TWO OF ITS THREE
          CARDS NOW CONTRADICT IT. Both of those cards asserted that no UI path could write
          the anchor - "no UI path can set it" for the deployment and "no frontend path sets
          it, so the field is never populated by the product" for the business case - and
          both writers have since landed (`b47695a6` and `65470b9a`). The heading is
          reworded rather than kept with corrected cards beneath it, because a card saying
          "1 of 7 attributed" under a heading saying "cannot join" reads as a rendering bug
          and invites the next author to restore the card to match the heading. Only the
          third card is a join that genuinely cannot be made. */}
      <div className={`${CARD} p-4`}>
        <div className="text-sm font-semibold text-slate-900 mb-2">
          What this board joins sparsely, and the one it cannot join at all
        </div>
        <div className="grid grid-cols-3 gap-3">
          <MiniStatCard
            label="Deployments"
            value="0 rows"
            variant="muted"
            sub="as of 2026-11-24"
            title="Deployment.scope_use_case_id exists, is validated, and IS sendable from the UI: the deploy wizard holds a use-case picker and adds the anchor to the POST body only when one was chosen. The row count is the half that survives, and it is a DATED READING, not current state - the table held 0 rows when last measured on 2026-11-24 and has not been re-measured since. Reported as absent rather than as zero, so this reads as an empty table and not as an unused platform. This tooltip used to say 'no UI path can set it', which was true when written and is false now."
          />
          <MiniStatCard
            label="Business Cases"
            value="1 of 7"
            variant="muted"
            sub="attributed, measured after the writer landed"
            title="The backend writes scope_use_case_id on a business case AND a frontend path now sets it: the business-case drawer sends the anchor on create and on update, omitting the key entirely when nothing was chosen. Measured live after that landed: 7 business cases, exactly 1 attributed, with the anchor confirmed by re-reading it rather than inferred from the create response. This tooltip used to say 'no frontend path sets it, so the field is never populated by the product' - the writer exists, so the claim and the zero it predicted are both superseded."
          />
          <MiniStatCard
            label="Maturity · Operating Model · Org Design"
            value="out of scope"
            variant="muted"
            title="No use-case field exists on any of these models and no naming convention links them. They describe an organisation, not a use case, so a count here would imply the question is meaningful. This is the only one of the three cards that is a join nothing could make - the other two are joins with writers and sparse data."
          />
        </div>
        <div className="text-[10px] text-slate-500 mt-2">
          Per-use-case spend is not duplicated here — it is served by the FinOps surface's{' '}
          <code className="bg-slate-100 px-1 rounded">/govern/cost/by-use-case</code>, which
          already splits rows three ways (attributed, unattributed, unknown) and carries a
          mandatory note when an anchor is null.
        </div>
      </div>
    </div>
  );
}

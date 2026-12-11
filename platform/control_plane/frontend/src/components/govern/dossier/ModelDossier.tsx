/**
 * ModelDossier — Level 3 of the model control loop. ONE model, every dimension, one screen.
 *
 * The drill-down target for the loop landing and the filtered list. It answers one
 * question in under two seconds — what is wrong with THIS model — and then makes every
 * other dimension available below that answer.
 *
 * ── WHY EVERY SECTION CARRIES ITS OWN BADGE ───────────────────────────────────────────
 * The eight sections rest on FOUR independent reads that fail independently: the
 * onboarding spine (identity, lifecycle, evidence, gate, usage, approval, blocker), drift,
 * dependencies, and the approval store inside the spine. A single page-level "Live" badge
 * would cover a dependency panel that never answered — and for a retirement decision, an
 * unread dependency list and a measured-empty one are the difference between "do not
 * touch this" and "safe to delete". So each card badges its own read via
 * `ProvenanceBadge`, whose three arms map one-to-one onto `ReadState`.
 *
 * ── THIS FILE DECIDES NOTHING ─────────────────────────────────────────────────────────
 * Every string, verdict, count, colour and empty-state sentence comes from
 * `modelDossierDerive.ts`, because `tsc` cannot tell a null from a zero and a JSX
 * expression is not value-assertable. `{row.quality_mean ?? 0}` and
 * `{deps?.declared_count ?? 0}` are both perfectly typed and both publish a fabricated
 * reassurance. There is deliberately no `??`, no `||` fallback and no ternary over a
 * nullable number anywhere in the markup below: if a value can be absent, the derive
 * module has already turned it into a sentence.
 *
 * ── THE THREE THINGS A READER MUST NOT BE ABLE TO MISREAD ─────────────────────────────
 * 1. A single-evaluation model shows "No baseline yet", never 0.0 drift. On an inverted
 *    metric a fabricated 0 is the BEST possible value — the most flattering lie available.
 * 2. `approved: false` from a store that answered renders as "No recorded approval". Not
 *    "Rejected", and not "no decision recorded" either: the wire field is
 *    `status === "approved"`, so a declined row and no row at all both arrive as `false`
 *    and the payload cannot tell them apart. The card says exactly that.
 * 3. A missing dependency row renders as "we could not look", never as "no dependents".
 *
 * ── AND THE TWO DATES THE LIFECYCLE CARD MUST KEEP APART ──────────────────────────────
 * It renders BOTH, from two different fields, each labelled with the field it came from:
 * "Marked LEGACY on" is `legacy_at` (`modelLifecycle.legacyTime`, the announcement, past
 * by construction) and "Stops serving on" is `eol_date` (`modelLifecycle.endOfLifeTime`,
 * the sunset, 181-185 days later). The countdown is from the SECOND only.
 *
 * Until 2026-11-03 the backend published `legacyTime` under the name `eol_date`, so this
 * card deliberately showed no sunset date at all and said so on screen. The service was
 * fixed that day and the workaround came out with it — including its explanatory Note,
 * which by then was a false statement about the API rendered to a customer rather than a
 * stale comment. Do not re-add the guard; see correction 1 in `modelDossierDerive.ts`.
 *
 * ── THE LOOP IS NOT CLOSED, AND THE FOOTER SAYS SO ────────────────────────────────────
 * Six of the seven loop stages exist. `enforce` does not: an approval is a row in a store
 * that nothing reads on an invocation path, so a model with no approval is still
 * invocable. The stage strip renders that rung as absent rather than pending, because
 * "pending" implies someone is building it and "present" would be a lie.
 *
 * ══════════════════ PROSE DENSITY: ZERO PARAGRAPH TAGS, REDUCED 2026-11-05 ═════════════
 *
 * (Written out rather than shown as the tag, following `changes/ModelChangeTimeline.tsx`.
 * `countParagraphs` in the gate strips comments now, but it did not at first, and a comment
 * ABOUT a paragraph tag failing the gate that polices paragraph tags is a trap worth not
 * re-laying.)
 *
 * This file measured 27 opening paragraph tags — the HIGHEST in the model-management
 * module, against an exemplar (`models/ModelRuntimeView.tsx`) that renders ZERO in 570 JSX
 * lines. The user's words: *"there is so much text on the overview tab why are we so wordy
 * now in this module it should be very clear what we are trying to do"*.
 *
 * THE RULE APPLIED HERE, AND IT IS THE WHOLE RULE: **shrink what you RENDER, never what the
 * derive RETURNS.** Not one sentence was deleted. `modelDossierDerive.ts` is untouched and
 * every string it returns is still reachable. What changed is where it lives:
 *
 *   · THE EIGHT METHOD FOOTERS, which were eight permanently-visible method sentences
 *     (~300 words, the single largest block on the page), are now one collapsed summary per
 *     card. The full text is one click away AND on hover. The method must be AVAILABLE and
 *     VERIFIABLE; that was never the same thing as permanently visible.
 *   · THE SIX REFERENCE STAGE NOTES on the loop strip came off screen into the `title=`
 *     that was ALREADY on the same element — the string was being rendered twice, once as
 *     body copy and once as a tooltip on its own container. The seventh, `enforce`, keeps a
 *     visible marker, because "nothing reads an approval on an invocation path" is the most
 *     load-bearing claim on this screen and a tooltip is not where it belongs.
 *   · EVERY PROVENANCE LINE (blocker, alert, threshold, dependency edge) moved into the
 *     `title=` of the thing it qualifies, which is this repo's first-choice technique and
 *     routinely carries 40-60 words.
 *   · FOUR SENTENCES BECAME CHIPS — `HelpChip` below — where the sentence was a comparison
 *     whose VERDICT fits in three words and whose method does not: the policy record floor,
 *     the unjudged drift verdict, the un-drawable chart, and an ambiguous edge. Each chip
 *     keeps its count on screen and its method on hover.
 *
 * WHAT DELIBERATELY STAYED ON SCREEN, because each is a FINDING and not reference material:
 * the blocker sentence, every alert title and detail, each drift series' summary, the
 * dependency statement ("we could not look" is not "nothing depends on it"), the approval
 * reason, `ENFORCEMENT_GAP`, the lifecycle sunset note, and every conditional warn box
 * (scale caveats, read-failure arms, the approval ambiguity note).
 *
 * `Note` renders a `div`, not a paragraph. That is the recorded house form for a rendered
 * honesty string that must stay visible — `alarms/EolAlarmPlanPanel.tsx` makes the same
 * choice for the same reason, and the ratchet's own note on that file says so.
 *
 * Gated by src/tests/test_model_dossier_derive.test.ts — 92 tests. Mutation-proven in two
 * passes: 44 when the module was first written (claim carried over from that author, not
 * re-run here), plus 16 run on 2026-11-03 against the lifecycle correction, all 16 killed.
 * Prose density is ratcheted in src/tests/test_model_prose_density.test.ts.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { ProvenanceBadge } from '../DataSourceIndicator';
import { Icon, type IconName } from '../icons';
import { tooltipStyle } from '../mockData';
import { LOOP_STAGES, useModelControlLoop, type LoopStage } from '../loop/useModelControlLoop';
// The ONE write path reachable from this surface. Imported directly rather than behind
// `lazy()`: the dossier itself is already a lazy route-level child of ModelManagement, and
// a second boundary here would need its own Suspense fallback inside a drawer for a
// component that renders nothing at all while `open` is false.
import ModelDecommissionDrawer from '../writes/ModelDecommissionDrawer';
import {
  deriveDossier,
  type BlockerTone,
  type DossierAlert,
  type DossierDriftSeries,
  type DossierView,
  type ReadState,
} from './modelDossierDerive';

// ═══════════════════════════════════════════════════════════════════════════════════════
// Shell primitives
// ═══════════════════════════════════════════════════════════════════════════════════════

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** The three-arm badge, driven straight off `ReadState`. No fourth interpretation. */
function ReadBadge({ read, source }: { read: ReadState; source: string }) {
  return (
    <ProvenanceBadge
      loading={read === 'reading'}
      live={read === 'measured'}
      source={source}
      integration={source}
    />
  );
}

function SectionCard({
  icon,
  title,
  read,
  source,
  method,
  children,
}: {
  icon: IconName;
  title: string;
  read: ReadState;
  source: string;
  /**
   * WHICH API, WHICH window, WHICH predicate.
   *
   * REACHABLE IN ONE CLICK AND ON HOVER, not permanently on screen. It used to be the
   * latter, and with eight cards that was eight method sentences — around 300 words and the
   * largest single block on this surface. The sentence is unchanged, it is still complete,
   * and it is still selectable text rather than a truncated tooltip; it is just shut by
   * default. `title=` on the summary as well, so a reader who only hovers still gets it.
   */
  method: string;
  children: React.ReactNode;
}) {
  return (
    <section className={`${CARD} p-4 flex flex-col gap-3`}>
      <header className="flex items-start gap-2">
        <Icon name={icon} className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
        <h3 className="text-sm font-semibold text-slate-900 flex-1">{title}</h3>
        <ReadBadge read={read} source={source} />
      </header>
      <div className="flex flex-col gap-3 flex-1">{children}</div>
      <details className="border-t border-slate-100 pt-2">
        <summary
          className="cursor-pointer list-none flex items-center gap-1.5 text-[10px] text-slate-400"
          title={method}
        >
          <Icon name="information-circle" className="w-3 h-3 shrink-0" />
          <span className="font-semibold text-slate-500">Method</span>
          <span className="text-slate-300">· click to expand</span>
        </summary>
        <div className="text-[10px] leading-relaxed text-slate-400 mt-1.5">{method}</div>
      </details>
    </section>
  );
}

/**
 * A label/value row. `value` is always a STRING the derive module produced — never a
 * nullable number formatted here, which is how a `?? 0` gets in.
 */
function Field({
  label,
  value,
  measured = true,
  hint,
}: {
  label: string;
  value: string;
  /** False renders the value in the unmeasured treatment, so it cannot read as a number. */
  measured?: boolean;
  hint?: string | null;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <dt className="text-slate-500 shrink-0" title={hint ?? undefined}>
        {label}
      </dt>
      <dd
        className={
          measured
            ? 'text-slate-900 font-medium text-right tabular-nums'
            : 'text-slate-400 italic text-right'
        }
      >
        {value}
      </dd>
    </div>
  );
}

/**
 * A verdict chip.
 *
 * `title` is optional and carries the sentence that QUALIFIES the verdict — the policy
 * notice behind a gate label, the drift reason behind a drift label, the retirement
 * guidance behind a retirement label. When it is present the chip takes `cursor-help`, so
 * the tooltip is advertised rather than left for a reader to discover by accident.
 */
function Pill({ label, className, title }: { label: string; className: string; title?: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded border font-medium ${
        title === undefined ? '' : 'cursor-help '
      }${className}`}
      title={title}
    >
      {label}
    </span>
  );
}

/**
 * HOUSE TECHNIQUE 3: the verdict on screen, the method on hover.
 *
 * For the case a `title=` alone cannot serve and a collapsed block is too heavy: a
 * comparison whose ANSWER is three words and whose method, denominator and degrade arm are
 * a paragraph. The chip renders the answer and any count that belongs with it; the full
 * sentence is in `title=`, complete and unparaphrased.
 *
 * Dashed border and `cursor-help` deliberately: the dashed treatment is what everything
 * qualified-or-unmeasured wears in Govern, so the chip reads as "there is more here" rather
 * than as a finished badge.
 */
function HelpChip({
  label,
  title,
  tone = 'neutral',
}: {
  label: string;
  title: string;
  tone?: 'neutral' | 'warn';
}) {
  const cls =
    tone === 'warn'
      ? 'bg-amber-50/70 border-amber-300/70 text-amber-800'
      : 'bg-slate-50 border-slate-300 text-slate-600';
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-dashed cursor-help ${cls}`}
      title={title}
    >
      <Icon name="information-circle" className="w-3 h-3 shrink-0" />
      {label}
    </span>
  );
}

/**
 * A boxed sentence for an empty / degraded state. Slate, never green, never red.
 *
 * A `div`, NOT a paragraph, and that is the recorded house form rather than a dodge around
 * the prose ratchet: `alarms/EolAlarmPlanPanel.tsx` renders each alarm's `limitation`
 * string the same way, and the ratchet's own note on that file says "it is a `div`, not a
 * paragraph". Nothing about what this renders changed with the tag — the reduction on this
 * surface came from rendering FEWER of these, not from retagging one.
 */
function Note({ children, tone = 'neutral' }: { children: React.ReactNode; tone?: 'neutral' | 'warn' }) {
  const cls =
    tone === 'warn'
      ? 'bg-amber-50/70 border-amber-200/70 text-amber-800'
      : 'bg-slate-50 border-slate-200/70 text-slate-600';
  return (
    <div className={`text-[11px] leading-relaxed rounded-lg border px-3 py-2 ${cls}`}>
      {children}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// Blocker — the two-second answer
// ═══════════════════════════════════════════════════════════════════════════════════════

const BLOCKER_TONE_CLASS: Record<BlockerTone, string> = {
  critical: 'bg-rose-50 border-rose-200 text-rose-900',
  warning: 'bg-amber-50 border-amber-200 text-amber-900',
  neutral: 'bg-slate-50 border-slate-200 text-slate-700',
  // Dashed slate, the same treatment every unmeasured thing in Govern wears.
  unknown: 'bg-slate-50 border-slate-300 border-dashed text-slate-600',
};

const BLOCKER_TONE_ICON: Record<BlockerTone, IconName> = {
  critical: 'exclamation-triangle',
  warning: 'exclamation-circle',
  neutral: 'information-circle',
  // `minus-circle` (N/A) and not a question mark: the icon union has no question mark, and
  // `as IconName` would render an EMPTY <svg> rather than failing — `PATHS[name]` has no
  // fallback, which is how three group headers once shipped blank in this module.
  unknown: 'minus-circle',
};

function BlockerBanner({ view }: { view: NonNullable<DossierView['blocker']> }) {
  return (
    <div className={`rounded-xl border px-4 py-3 ${BLOCKER_TONE_CLASS[view.tone]}`}>
      <div className="flex items-start gap-3">
        <Icon name={BLOCKER_TONE_ICON[view.tone]} className="w-5 h-5 shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          {/*
            THE PROVENANCE IS ON THE KICKER'S `title=`, not under the sentence.
            `view.provenance` is where the sentence came from and whether it was published at
            all — it must stay reachable and it is, in full, on the one element whose whole
            job is to say which of those two this is. `cursor-help` advertises it.
          */}
          <div
            className="text-[10px] uppercase tracking-wide font-semibold opacity-70 cursor-help"
            title={view.provenance}
          >
            {view.published ? 'Blocking reason' : 'No blocking reason published'}
          </div>
          {/* Verbatim, and STILL ON SCREEN. This is the two-second answer the surface
              exists for. The backend computed it in severity order; AVA does not re-word
              it and does not tuck it away. */}
          <div className="text-sm font-medium leading-snug mt-0.5">{view.text}</div>
        </div>
        <ReadBadge read={view.read} source="/govern/models/onboarding" />
      </div>
    </div>
  );
}

function AlertRow({ alert }: { alert: DossierAlert }) {
  const cls =
    alert.tone === 'critical'
      ? 'bg-rose-50/70 border-rose-200/70 text-rose-900'
      : 'bg-amber-50/70 border-amber-200/70 text-amber-900';
  return (
    <div className={`rounded-lg border px-3 py-2 ${cls}`}>
      <div className="flex items-start gap-2">
        <Icon
          name={alert.tone === 'critical' ? 'fire' : 'exclamation-circle'}
          className="w-4 h-4 shrink-0 mt-0.5"
        />
        <div className="min-w-0">
          {/*
            PROVENANCE ON THE TITLE'S `title=`. It is the line that stops an AVA-computed
            alert passing as a published backend verdict, so it is load-bearing and it is
            unchanged — it sits on the alert's own heading, with `cursor-help`, instead of
            as a third line under every alert. Title and detail stay on screen: an alert IS
            a finding.
          */}
          <div className="text-xs font-semibold cursor-help" title={alert.provenance}>
            {alert.title}
          </div>
          <div className="text-[11px] leading-relaxed mt-0.5">{alert.detail}</div>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// Drift — one block per series, because drift is keyed by (model, metric set)
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * One drift series.
 *
 * The chart renders ONLY when `chartable` is true, which the derive module sets at two or
 * more observations with readable means. A line through one point is a trend line through
 * no trend, and it is the visual form of the 0.0-drift lie.
 */
function DriftSeriesBlock({ series }: { series: DossierDriftSeries }) {
  const points = series.observations.map((o, i) => ({
    n: i + 1,
    job: o.job_name,
    quality: o.quality_mean,
    safety: o.safety_mean,
  }));

  return (
    <div className="rounded-lg border border-slate-200/70 p-3 flex flex-col gap-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[11px] font-semibold text-slate-800 truncate">
            {series.metricSetLabel}
          </div>
          <div className="text-[10px] text-slate-500">
            {series.metricCount} metric(s) · {series.observationCount} observation(s)
          </div>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap justify-end shrink-0">
          {/*
            `series.reason` is WHY this series got this drift label, and it is on the label
            it explains rather than on a line of its own below the deltas. `undefined`
            rather than `?? ''` when there is no reason, so the chip simply has no tooltip:
            an empty `title=` renders an empty box on hover, which reads as "there is
            nothing to say" when the truth is "nothing was published".
          */}
          <Pill
            label={series.label}
            className={series.className}
            title={series.reason === null ? undefined : series.reason}
          />
          {series.verdictJudged ? null : (
            <HelpChip
              label="no verdict reached"
              title={
                'No regression verdict was reached for this series, so the deltas shown ' +
                'carry no judgement.'
              }
            />
          )}
        </div>
      </div>

      {/* THE SERIES FINDING, on screen. One sentence per series, and it is the answer. */}
      <div className="text-[11px] leading-relaxed text-slate-700">{series.summaryText}</div>

      <dl className="grid grid-cols-2 gap-x-4">
        <Field
          label="Quality delta"
          value={series.qualityText}
          measured={series.qualityDelta !== null}
        />
        <Field
          label="Safety delta"
          value={series.safetyText}
          measured={series.safetyDelta !== null}
          hint="Safety is INVERTED: a positive delta is deterioration."
        />
        <Field label="Last evaluated" value={series.stalenessDaysText} />
        <Field label="Staleness" value={series.stalenessLabel} />
      </dl>

      {series.scaleExceedsUnit ? (
        <Note tone="warn">
          This metric set is not on a 0-1 scale — at least one mean exceeds 1.0. These are raw
          scores, not percentages.
        </Note>
      ) : null}

      {series.chartable ? (
        <div className="h-28 -ml-2">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="n" tick={{ fontSize: 10, fill: '#94a3b8' }} />
              <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} width={38} />
              <Tooltip contentStyle={tooltipStyle} />
              <Line
                type="monotone"
                dataKey="quality"
                name={series.scaleExceedsUnit ? 'Quality (raw)' : 'Quality mean'}
                stroke="#3b82f6"
                strokeWidth={2}
                dot={{ r: 3 }}
              />
              <Line
                type="monotone"
                dataKey="safety"
                name={series.scaleExceedsUnit ? 'Safety (raw)' : 'Safety mean'}
                stroke="#f59e0b"
                strokeWidth={2}
                dot={{ r: 3 }}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      ) : (
        /*
          THE COUNT STAYS ON SCREEN, the reasoning goes on hover. `observationCount` is the
          measurement and the denominator of the chart decision, so it is in the chip label
          where it cannot be missed; the sentence about why a line through one point is a
          lie is in the tooltip, intact.
        */
        <div>
          <HelpChip
            label={`no chart · ${series.observationCount} observation(s)`}
            title={
              'No chart is drawn: a line needs at least two readable observations, and ' +
              `this series has ${series.observationCount}. A line through one point would ` +
              'imply a trend that has not been measured.'
            }
          />
        </div>
      )}

      {series.caveats.map((c) => (
        <Note key={c} tone="warn">
          {c}
        </Note>
      ))}
    </div>
  );
}

/**
 * The record count against the POLICY floor, as a chip.
 *
 * This was two boxed sentences, one of which was ALWAYS on screen. The verdict is three
 * words; the measurement, its denominator and the reason a null is not a shortfall are a
 * paragraph. So the verdict renders and the paragraph is in `title=`, intact.
 *
 * NEITHER ARM IS COLOURED. The original chose slate for both and said why in its own text:
 * "the gate below publishes the verdict". A below-floor count painted amber here would read
 * as a verdict this card does not make — the gate card does, and it has its own four-state
 * label. The `not comparable` arm likewise stays slate and keeps the sentence that stops it
 * being read as a failure.
 */
function RecordsFloorChip({ evidence }: { evidence: NonNullable<DossierView['evidence']> }) {
  if (evidence.recordsMeetPolicyMinimum === null) {
    return (
      <HelpChip
        label="policy floor: not comparable"
        title={
          'The record count cannot be compared to the policy minimum' +
          (evidence.policyMinimumRecords === null
            ? ', because no minimum was published.'
            : ', because the count itself was not measured.') +
          ' This is not a shortfall.'
        }
      />
    );
  }
  const met = evidence.recordsMeetPolicyMinimum;
  return (
    <HelpChip
      label={met ? 'policy floor: at or above' : 'policy floor: below'}
      title={
        `${evidence.recordsText} of a policy minimum of ${evidence.policyMinimumRecords} ` +
        `records — ${met ? 'at or above' : 'below'} the chosen floor. The floor is POLICY; ` +
        'the gate below publishes the verdict.'
      }
    />
  );
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The loop stage strip — six rungs exist, one does not
// ═══════════════════════════════════════════════════════════════════════════════════════

const STAGE_LABEL: Record<LoopStage, string> = {
  schedule: 'Schedule',
  submit: 'Submit',
  score: 'Score',
  gate: 'Gate',
  approve: 'Approve',
  operate: 'Operate',
  enforce: 'Enforce',
};

/**
 * What each rung actually is on this account, stated per stage.
 *
 * `enforce` is ABSENT, not pending: nothing reads an approval on an invocation path. A
 * surface that drew seven connected rungs would publish a closed loop that does not exist,
 * and that is the single most load-bearing claim on this screen.
 */
type StageKind = 'present' | 'unread' | 'absent';

const STAGE_STATE: Record<LoopStage, { kind: StageKind; note: string }> = {
  // NOT "exists and is disabled". The cadence has FOUR states on
  // GET /govern/evals/automation — no schedule / disabled / enabled / read-failed — and
  // this dossier does not call it. Asserting "disabled" from a briefing would be the same
  // class of error as the pre-2026-11-03 `eol_date` countdown, which counted from
  // `legacyTime`: plausible, self-consistent, and not measured here.
  // REWORDED 2026-11-05: this string is user-visible (it is the chip's tooltip) and said
  // "the cadence", which is this module's internal word for it and means nothing to a
  // reader of a model dossier. The module's jargon scan does not catch it — the string
  // arrives as `title={state.note}`, an interpolation, and the scan's patterns only see
  // literal attribute values and JSX text — so it was reworded by hand rather than by a
  // failing gate. Same for `approve` below, which said "the population".
  schedule: {
    kind: 'unread',
    note:
      'Not read by this view. GET /govern/evals/automation publishes the re-evaluation ' +
      'schedule and distinguishes "no schedule" from "disabled" from "the read failed".',
  },
  submit: {
    kind: 'present',
    note: 'POST /govern/evals/jobs exists (api/routes/govern_evals.py:250).',
  },
  score: { kind: 'present', note: 'Completed jobs, with scores parsed from their S3 output.' },
  gate: { kind: 'present', note: 'A four-state verdict against POLICY thresholds.' },
  approve: {
    kind: 'present',
    note:
      'The store answered and policy requires approval for model:deploy. It holds no ' +
      'approval for any model this account has.',
  },
  operate: { kind: 'present', note: 'Production use measured from invocation logs.' },
  enforce: {
    kind: 'absent',
    // Verified rather than restated: the approval store's only readers are the onboarding
    // join and the policy-drift analysis, both read-only surfaces. No code path consults
    // it to gate an invocation.
    note:
      'DOES NOT EXIST. Nothing reads the approval store on an invocation path, so a model ' +
      'with no approval stays invocable. Approval is a record, not a control.',
  },
};

const STAGE_CLASS: Record<StageKind, string> = {
  present: 'bg-slate-100 text-slate-700 border-slate-200',
  // Dashed slate — the house treatment for everything unmeasured. Never green.
  unread: 'bg-slate-50 text-slate-500 border-slate-300 border-dashed',
  absent: 'bg-rose-50 text-rose-700 border-rose-200 border-dashed',
};

function LoopStrip() {
  return (
    <div className={`${CARD} p-4`}>
      <div className="flex items-center gap-2 mb-3">
        <Icon name="arrow-path" className="w-4 h-4 text-slate-400" />
        <h3 className="text-sm font-semibold text-slate-900">The pipeline, as it is</h3>
      </div>
      <div className="flex flex-wrap items-stretch gap-1.5">
        {LOOP_STAGES.map((stage, i) => {
          const state = STAGE_STATE[stage];
          return (
            <div key={stage} className="flex items-stretch gap-1.5">
              {/*
                THE NOTE WAS RENDERED TWICE ON THIS ELEMENT — once as the `title=` below
                and once as body copy inside it. Seven stages, so seven reference sentences
                across the strip, every one of them already available on hover. The body
                copy came out; the `title=` is untouched, so nothing became unreachable.

                THE ABSENT STAGE IS THE EXCEPTION, and it is the only one that matters.
                "Nothing reads an approval on an invocation path" is the most load-bearing
                claim on this screen, so the `enforce` chip keeps a visible marker — a
                tooltip is not where that belongs. Three words rather than two sentences,
                with the full statement still on hover AND rendered in full lower down as
                `approval.enforcementGap`, which is the derive-owned and gated copy.
              */}
              <div
                className={`rounded-lg border px-2.5 py-1.5 max-w-[14rem] cursor-help ${STAGE_CLASS[state.kind]}`}
                title={state.note}
              >
                <div className="text-[11px] font-semibold flex items-center gap-1">
                  {state.kind === 'absent' ? <Icon name="no-symbol" className="w-3 h-3" /> : null}
                  {STAGE_LABEL[stage]}
                </div>
                {state.kind === 'absent' ? (
                  <div className="text-[10px] leading-snug font-medium mt-0.5">
                    does not exist
                  </div>
                ) : null}
              </div>
              {i < LOOP_STAGES.length - 1 ? (
                <Icon name="arrow-right" className="w-3 h-3 text-slate-300 self-center shrink-0" />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// The dossier
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface ModelDossierProps {
  /** Canonical model id, from the `?model=` param. The ONLY required prop. */
  modelId: string;
}

export default function ModelDossier({ modelId }: ModelDossierProps) {
  const loop = useModelControlLoop();

  /**
   * The retirement drawer. LOCAL STATE, SET BY A CLICK — never read from the URL.
   *
   * `?model=` preselects WHICH dossier renders and the drawer takes that id as its
   * subject; that is a preselection and it is a read. Nothing here opens the drawer, fills
   * its reason, or satisfies its confirmation from a query parameter, and there is no
   * effect in this file that looks at one. A URL may PRESELECT; a URL may never ACT — the
   * same rule `ActOnAgentLink` holds for the fleet kill switch, for the same reason: a
   * forged confirmation is byte-identical to a real one, so the UI is the only place it
   * can be held.
   */
  const [retireOpen, setRetireOpen] = useState(false);

  /**
   * The clock, read ONCE per mount and refreshed hourly.
   *
   * Not `Date.now()` inside the memo: that is an impure call during render (eslint
   * `react-hooks/purity` flags it) and it recomputes the whole dossier on every unrelated
   * re-render. A lazy `useState` initializer is the sanctioned place for the read.
   *
   * The interval is not cosmetic. The lifecycle card publishes "N days ago" at day
   * granularity, so a tab left open across midnight would keep rendering yesterday's
   * number under a Live badge — a small lie, but exactly the kind this module exists to
   * refuse. Hourly is well inside one day and costs one timer.
   */
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 60 * 60 * 1000);
    return () => clearInterval(t);
  }, []);

  const view = useMemo(
    () =>
      deriveDossier({
        modelId,
        models: loop.models,
        onboarding: loop.onboarding,
        spineMeasured: loop.spineMeasured,
        driftMeasured: loop.driftMeasured,
        dependenciesMeasured: loop.dependenciesMeasured,
        loading: loop.loading,
        enriching: loop.enriching,
        error: loop.error,
        // Injected, not read inside the derive, so the lifecycle arithmetic is testable
        // against a fixed clock.
        nowMs,
      }),
    [
      nowMs,
      modelId,
      loop.models,
      loop.onboarding,
      loop.spineMeasured,
      loop.driftMeasured,
      loop.dependenciesMeasured,
      loop.loading,
      loop.enriching,
      loop.error,
    ],
  );

  // ── the three non-renderable resolutions ──
  if (view.resolution !== 'found') {
    const icon: IconName =
      view.resolution === 'loading'
        ? 'spinner'
        : view.resolution === 'not_in_population'
          ? 'magnifying-glass'
          : 'exclamation-triangle';
    return (
      <div className={`${CARD} p-6 max-w-3xl`}>
        <div className="flex items-start gap-3">
          <Icon
            name={icon}
            className={`w-5 h-5 shrink-0 mt-0.5 ${
              view.resolution === 'spine_unreadable' ? 'text-rose-500' : 'text-slate-400'
            }${view.resolution === 'loading' ? ' animate-spin' : ''}`}
          />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              {view.resolution === 'loading' ? 'Loading' : 'No dossier for this model'}
            </h2>
            {/* BOTH STAY ON SCREEN. This arm renders nothing else — the message IS the
                whole surface when there is no dossier, and the id is what makes it
                actionable. */}
            <div className="text-xs text-slate-600 mt-1 leading-relaxed">{view.message}</div>
            <div className="text-[11px] text-slate-400 mt-2 font-mono break-all">
              {view.modelId}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const { identity, lifecycle, evidence, gate, usage, drift, dependencies, approval, blocker } =
    view;

  return (
    <div className="flex flex-col gap-4">
      {/* ── IDENTITY HEADER ── */}
      <div className={`${CARD} p-4`}>
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-semibold text-slate-900">{identity!.displayName}</h2>
              {/* The placement's MEANING is on the placement label, in both places the
                  label appears. It used to be a boxed sentence inside the Identity card;
                  the string is unchanged and it is now reachable from the header too,
                  which is where a reader meets the placement first. */}
              <Pill
                label={identity!.placementLabel}
                className="bg-slate-100 text-slate-600 border-slate-200"
                title={identity!.placementMeaning}
              />
              <Pill
                label={lifecycle!.label}
                className={
                  lifecycle!.bucket === 'ACTIVE'
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200/70'
                    : lifecycle!.bucket === 'LEGACY'
                      ? 'bg-rose-50 text-rose-700 border-rose-200/70'
                      : 'bg-slate-100 text-slate-600 border-slate-300/70 border-dashed'
                }
              />
            </div>
            <div className="text-[11px] text-slate-500 font-mono mt-1 break-all">
              {identity!.modelId}
            </div>
            <div className="text-[11px] text-slate-500 mt-1">
              Provider:{' '}
              <span className={identity!.provider === null ? 'italic text-slate-400' : ''}>
                {identity!.providerText}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {view.enriching ? (
              <span className="inline-flex items-center gap-1 text-[10px] text-slate-500">
                <Icon name="spinner" className="w-3 h-3 animate-spin" />
                drift and dependencies still arriving
              </span>
            ) : null}
            {/* THE ONE ACT ON THIS SURFACE. It opens a drawer; it writes nothing. The
                drawer then plans, shows the exact row with its table and region, and asks
                for the model id to be typed back before the write control is enabled. */}
            <button
              type="button"
              onClick={() => setRetireOpen(true)}
              className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border font-medium bg-white text-slate-800 border-slate-300 hover:bg-slate-100 transition-colors"
              title="Record OUR decision to retire this model. Opens a dry run first: nothing is written until the exact row, the table and the region are on screen and the model id has been typed back. The decision is append-only and there is no reinstate path, and recording it does NOT stop traffic — the two facts above, usage and dependencies, are what decide whether that matters."
            >
              <Icon name="archive-box" className="w-3.5 h-3.5" />
              Retire this model
            </button>
            <ReadBadge read={identity!.read} source="/govern/models/onboarding" />
          </div>
        </div>
      </div>

      <ModelDecommissionDrawer
        open={retireOpen}
        onClose={() => setRetireOpen(false)}
        modelId={identity!.modelId}
        displayName={identity!.displayName}
        // RE-READ THE SPINE, DRIFT AND DEPENDENCIES after a write that actually landed, so
        // this page shows the consequence rather than a toast. Called only on
        // `applied === true`; an apply that returned 200 and wrote nothing does not fire
        // it, because a refresh then would dress a no-op as a consequence.
        onApplied={loop.reload}
      />

      {/* ── THE TWO-SECOND ANSWER ── */}
      <BlockerBanner view={blocker!} />

      {view.alerts.length > 0 ? (
        <div className="flex flex-col gap-2">
          {view.alerts.map((a) => (
            <AlertRow key={a.id} alert={a} />
          ))}
        </div>
      ) : null}

      {view.degraded.length > 0 ? (
        <div className={`${CARD} p-4 border-amber-200/70`}>
          <div className="flex items-center gap-2 mb-2">
            <Icon name="eye-slash" className="w-4 h-4 text-amber-600" />
            <h3 className="text-sm font-semibold text-slate-900">
              Reads that did not answer ({view.degraded.length})
            </h3>
          </div>
          <ul className="flex flex-col gap-1.5">
            {view.degraded.map((d) => (
              <li key={d} className="text-[11px] text-slate-600 leading-relaxed flex gap-2">
                <Icon name="minus" className="w-3 h-3 text-slate-300 shrink-0 mt-1" />
                <span>{d}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <LoopStrip />

      {/* ── THE EIGHT SECTIONS ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* IDENTITY */}
        <SectionCard
          icon="tag"
          title="Identity"
          read={identity!.read}
          source="bedrock:ListFoundationModels"
          method={identity!.method}
        >
          <dl className="flex flex-col gap-1.5">
            <Field label="Canonical id" value={identity!.modelId} />
            <Field label="Display name" value={identity!.displayName} />
            <Field
              label="Provider"
              value={identity!.providerText}
              measured={identity!.provider !== null}
            />
            <Field
              label="Catalog placement"
              value={identity!.placementLabel}
              // The sentence that was a boxed note under this list. It qualifies exactly
              // this row — what the placement MEANS for what can be read about the model —
              // so it is on the row, which is what the other six hints on this surface
              // already do. Also on the header pill above.
              hint={identity!.placementMeaning}
            />
          </dl>
        </SectionCard>

        {/* LIFECYCLE */}
        <SectionCard
          icon="calendar"
          title="Lifecycle"
          read={lifecycle!.read}
          source="bedrock:ListFoundationModels"
          method={lifecycle!.method}
        >
          <dl className="flex flex-col gap-1.5">
            <Field label="AWS status" value={lifecycle!.label} />
            <Field
              label="Marked LEGACY on"
              value={lifecycle!.legacyAtText}
              measured={lifecycle!.legacyAt !== null}
              hint="modelLifecycle.legacyTime — the announcement, NOT the end of life."
            />
            <Field
              label="Elapsed since that mark"
              value={lifecycle!.daysSinceLegacyText}
              measured={lifecycle!.daysSinceLegacy !== null}
            />
            <Field
              label="Stops serving on"
              value={lifecycle!.endOfLifeAtText}
              measured={lifecycle!.endOfLifeAt !== null}
              hint="modelLifecycle.endOfLifeTime — the only date a countdown may use."
            />
            <Field
              label={lifecycle!.pastEndOfLife ? 'Passed end of life' : 'Time to end of life'}
              value={lifecycle!.daysToEndOfLifeText}
              // `!== null`, so the 208 models with no published sunset render in the
              // unmeasured treatment instead of as a number.
              measured={lifecycle!.daysToEndOfLife !== null}
            />
          </dl>
          {/*
            Two arms, both from the derive module. `warn` while a sunset is published or
            passed; neutral when AWS published none, because an ACTIVE model with no
            end-of-life date is the normal case and must not be coloured as a finding.
          */}
          <Note tone={lifecycle!.endOfLifeAt === null ? 'neutral' : 'warn'}>
            {lifecycle!.endOfLifeNote}
          </Note>
        </SectionCard>

        {/* EVIDENCE */}
        <SectionCard
          icon="beaker"
          title="Evidence"
          read={evidence!.read}
          source="bedrock evaluation jobs + S3 scores"
          method={evidence!.method}
        >
          <dl className="flex flex-col gap-1.5">
            <Field
              label="Best job"
              value={evidence!.bestJobText}
              measured={evidence!.bestJobName !== null}
            />
            <Field label="Completed jobs" value={String(evidence!.jobCount)} />
            <Field
              label={evidence!.quality.isPercent ? 'Quality mean' : 'Quality mean (raw)'}
              value={evidence!.quality.text}
              measured={evidence!.quality.measured}
            />
            <Field
              label={evidence!.safety.isPercent ? 'Safety mean' : 'Safety mean (raw)'}
              value={evidence!.safety.text}
              measured={evidence!.safety.measured}
              hint="Safety is INVERTED: lower is better, so a fabricated 0 would be the best possible value."
            />
            <Field
              label="Records scored"
              value={evidence!.recordsText}
              measured={evidence!.recordsScored !== null}
            />
            <Field
              label="Metrics in the set"
              value={evidence!.metricSetText}
              measured={evidence!.metricSetSize !== null}
            />
          </dl>

          {evidence!.scaleWarning === null ? null : (
            <Note tone="warn">{evidence!.scaleWarning}</Note>
          )}

          <div className="flex items-center gap-1.5 flex-wrap">
            <RecordsFloorChip evidence={evidence!} />
          </div>
        </SectionCard>

        {/* GATE */}
        <SectionCard
          icon="shield-check"
          title="Gate"
          read={gate!.read}
          source="/govern/models/onboarding"
          method={gate!.method}
        >
          <div className="flex items-center gap-2 flex-wrap">
            {/* `policyNotice` — "these are POLICY thresholds an operator chose, not
                measurements" — is on the verdict it qualifies instead of as a boxed
                sentence at the foot of the card. It is the one statement that stops this
                label being read as a measurement, so it travels WITH the label. */}
            <Pill
              label={gate!.label}
              className={`${gate!.className} border-transparent`}
              title={gate!.policyNotice}
            />
            {gate!.isUnknown ? (
              <span className="text-[10px] text-slate-500">
                not a negative finding — unexamined is not bad
              </span>
            ) : null}
          </div>

          {gate!.reasons.length === 0 ? (
            <Note>The gate published no reasons for this verdict.</Note>
          ) : (
            <ul className="flex flex-col gap-1">
              {/* AS PUBLISHED, in the backend's order. */}
              {gate!.reasons.map((r) => (
                <li key={r} className="text-[11px] text-slate-700 leading-relaxed flex gap-2">
                  <Icon name="chevron-right" className="w-3 h-3 text-slate-300 shrink-0 mt-0.5" />
                  <span>{r}</span>
                </li>
              ))}
            </ul>
          )}

          {gate!.thresholds === null ? (
            <Note>
              No thresholds were published with this payload, so the verdict above cannot be
              shown against the policy it was judged by.
            </Note>
          ) : (
            <div className="rounded-lg bg-slate-50 border border-slate-200/70 px-3 py-2">
              {/*
                THE PROVENANCE IS ON THIS KICKER, verbatim and never paraphrased — the
                kicker's whole job is to say these numbers are a choice, and the provenance
                is WHOSE choice and where it is written down. `?? undefined` and not `?? ''`:
                an empty `title=` renders an empty tooltip box, which reads as "nothing to
                say" rather than "nothing was published". This arm only runs when
                `thresholds !== null`, so a null provenance beside non-null thresholds is a
                payload AVA has not seen — and it degrades to no tooltip, not to a blank one.
              */}
              <div
                className="text-[10px] uppercase tracking-wide font-semibold text-slate-500 cursor-help"
                title={gate!.thresholdProvenance ?? undefined}
              >
                Policy, not measurement
              </div>
              {/* THE THRESHOLDS THEMSELVES STAY ON SCREEN: a verdict shown without the
                  policy it was judged against is the defect, not the length. */}
              <div className="text-[11px] text-slate-800 font-medium mt-1">
                {gate!.thresholdDescribe}
              </div>
            </div>
          )}
        </SectionCard>

        {/* USAGE */}
        <SectionCard
          icon="bolt"
          title="Production use"
          read={usage!.read}
          source="cloudwatch-logs-insights"
          method={`Grouped by modelId over the invocation log group. Predicate: ${
            usage!.source === null ? 'not published' : usage!.source
          }`}
        >
          <dl className="flex flex-col gap-1.5">
            <Field
              label="In production"
              value={
                usage!.inUse === true
                  ? 'yes'
                  : usage!.inUse === false
                    ? 'no traffic attributed'
                    : 'unknown'
              }
              measured={usage!.inUse !== null}
              // `usage.text` on the row it describes, on EVERY arm. The boxed copy below
              // now renders only for `not_measured`, so the hint is what keeps the measured
              // arms' sentence reachable — it is not a duplicate of a visible box.
              hint={usage!.text}
            />
            <Field
              label="Invocations"
              value={usage!.invocations === null ? 'not measured' : String(usage!.invocations)}
              measured={usage!.invocations !== null}
            />
            <Field
              label="Window"
              value={usage!.windowHours === null ? 'not published' : `${usage!.windowHours}h`}
              measured={usage!.windowHours !== null}
            />
          </dl>
          {/*
            THE DEGRADE ARM STAYS LOUD, the measured arms do not need a box.
            `not_measured` is the arm where a reader could otherwise take a blank row for a
            zero, so it keeps the amber box it always had. On `in_production` and
            `no_traffic_attributed` the three rows above already carry the answer with its
            window, and the sentence is on the "In production" row's hint — so the box there
            was restating a measurement that was already on screen.
          */}
          {usage!.state === 'not_measured' ? <Note tone="warn">{usage!.text}</Note> : null}
        </SectionCard>

        {/* APPROVAL */}
        <SectionCard
          icon="check-badge"
          title="Approval"
          read={approval!.read}
          source="approval store"
          method={approval!.method}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <Pill label={approval!.label} className={approval!.className} />
            {approval!.processGap ? (
              <span className="text-[10px] text-amber-700 font-medium">
                in production without a sign-off
              </span>
            ) : null}
          </div>
          <dl className="flex flex-col gap-1.5">
            <Field
              label="Store"
              value={approval!.source === null ? 'not published' : approval!.source}
              measured={approval!.source !== null}
            />
          </dl>
          {/* Never "rejected", and never "no decision recorded" — the wire field is
              `status === "approved"`, so it cannot distinguish a declined row from no row
              at all. See the derive module's correction 2. */}
          <Note>{approval!.reason}</Note>
          {approval!.ambiguityNote === null ? null : (
            <Note tone="warn">{approval!.ambiguityNote}</Note>
          )}
          {/* A COUNT WITH ITS DENOMINATOR, so it stays on screen as a count rather than
              moving into a tooltip. `approvalEstateLine` is the only line on this card that
              reports the whole estate rather than this model. */}
          {approval!.estateLine === null ? null : (
            <div className="text-[11px] text-slate-600">{approval!.estateLine}</div>
          )}
          <Note tone="warn">{approval!.enforcementGap}</Note>
        </SectionCard>

        {/* DRIFT */}
        <SectionCard
          icon="chart-line"
          title={`Drift${drift!.state === 'series' ? ` · ${drift!.seriesCount} series` : ''}`}
          read={drift!.read}
          source="/govern/model-drift"
          method={drift!.method}
        >
          {drift!.state === 'series' ? (
            <div className="flex flex-col gap-2">
              {/* Keyed on (model, metric set). nova-pro has three series. */}
              {drift!.series.map((s) => (
                <DriftSeriesBlock key={s.key} series={s} />
              ))}
            </div>
          ) : (
            <Note tone={drift!.state === 'read_failed' ? 'warn' : 'neutral'}>
              {drift!.emptyExplanation}
            </Note>
          )}
        </SectionCard>

        {/* DEPENDENCIES */}
        <SectionCard
          icon="share"
          title="Dependencies"
          read={dependencies!.read}
          source="/govern/model-dependencies"
          method={dependencies!.method}
        >
          <div className="flex items-center gap-2 flex-wrap">
            {/* The retirement GUIDANCE sits on the retirement LABEL. It was a boxed
                sentence below the edge counts; it explains what that label means for
                whether this model can be retired, so it belongs on the label. `undefined`
                when no verdict was reached, so an absent verdict shows no tooltip rather
                than an empty one. */}
            <Pill
              label={dependencies!.retirementLabel}
              className={dependencies!.retirementClassName}
              title={
                dependencies!.retirement === null
                  ? undefined
                  : dependencies!.retirement.guidance
              }
            />
            {dependencies!.safeToRetire ? (
              <span className="text-[10px] text-emerald-700 font-medium">
                measured retire signal
              </span>
            ) : null}
          </div>

          <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5">
            <Field
              label="Declared edges"
              value={
                dependencies!.declaredCount === null
                  ? 'not measured'
                  : String(dependencies!.declaredCount)
              }
              measured={dependencies!.declaredCount !== null}
              hint="A config field: the edge holds whether or not the dependent has run."
            />
            <Field
              label="Observed edges"
              value={
                dependencies!.observedCount === null
                  ? 'not measured'
                  : String(dependencies!.observedCount)
              }
              measured={dependencies!.observedCount !== null}
              hint="Inferred from traffic, not declared."
            />
            <Field
              label="Agents, uniquely attributed"
              value={
                dependencies!.agentsUnique === null
                  ? 'not measured'
                  : String(dependencies!.agentsUnique)
              }
              measured={dependencies!.agentsUnique !== null}
            />
            <Field
              label="Agents, ambiguous"
              value={
                dependencies!.agentsAmbiguous === null
                  ? 'not measured'
                  : String(dependencies!.agentsAmbiguous)
              }
              measured={dependencies!.agentsAmbiguous !== null}
              hint="Ambiguity is preserved, never narrowed to one agent."
            />
            <Field
              label="Observed invocations"
              value={dependencies!.observedInvocationsText}
              measured={dependencies!.observedInvocations !== null}
            />
            <Field
              label="Window"
              value={
                dependencies!.windowHours === null
                  ? 'not published'
                  : `${dependencies!.windowHours}h`
              }
              measured={dependencies!.windowHours !== null}
            />
          </dl>

          {/* STAYS ON SCREEN, both arms. This is the sentence that separates "we could not
              look" from "nothing depends on it", and for a retirement decision those two
              are the difference between "do not touch this" and "safe to delete". */}
          <Note tone={dependencies!.state === 'could_not_look' ? 'warn' : 'neutral'}>
            {dependencies!.statement}
          </Note>

          {dependencies!.row === null
            ? null
            : [...dependencies!.row.declared_edges, ...dependencies!.row.observed_edges].map(
                (e) => (
                  /*
                    ONE EDGE, ONE LINE, AND ITS METHOD ON THE CARD'S OWN `title=`.
                    `e.method` is how this edge was found — the API or the log query — and it
                    was a third line under every edge. There is one of these per dependent,
                    so on a model with ten dependents that was ten method sentences. The
                    string is unchanged and the whole card is now the hover target for it.
                  */
                  <div
                    key={`${e.provenance}:${e.dependent_kind}:${e.dependent_id}`}
                    className="rounded-lg border border-slate-200/70 px-3 py-2 cursor-help"
                    title={e.method}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="text-[11px] font-medium text-slate-800 truncate">
                        {e.dependent_name}
                      </div>
                      <Pill
                        label={e.provenance}
                        className={
                          e.provenance === 'declared'
                            ? 'bg-blue-50 text-blue-700 border-blue-200/70'
                            : 'bg-violet-50 text-violet-700 border-violet-200/70'
                        }
                      />
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                      <span className="text-[10px] text-slate-500">{e.dependent_kind}</span>
                      {/* THE CANDIDATE COUNT STAYS ON SCREEN — it is the measurement, and
                          it is what makes the ambiguity a fact rather than a hedge. The
                          claim it carries ("it is not narrowed to one") is in the tooltip,
                          unchanged. An edge that could be any of three agents must never
                          render as an edge to one. */}
                      {e.ambiguous ? (
                        <HelpChip
                          tone="warn"
                          label={`ambiguous · ${e.candidates.length} candidate(s)`}
                          title={
                            'Ambiguous — this edge could be any of ' +
                            `${e.candidates.length} fleet agent(s); it is not narrowed to one.`
                          }
                        />
                      ) : null}
                    </div>
                  </div>
                ),
              )}
        </SectionCard>
      </div>
    </div>
  );
}

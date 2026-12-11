/**
 * ModelList — level 2 of the model control loop: the filtered population.
 *
 * A loop stage on the landing page drills INTO this, and a row drills on into the
 * dossier. It is the only surface in the module that shows all 134 models at once, which
 * makes it the one place a wrong filter does the most damage: a filter that silently
 * returns nothing is indistinguishable from a clean account.
 *
 * ── WHAT THIS FILE IS NOT ALLOWED TO DO ───────────────────────────────────────────────
 *
 * 1. It does not DERIVE anything. Every verdict, stage, blocking reason, staleness status
 *    and threshold is read off the payload. The filtering, the three-state reads and the
 *    ordering all live in `modelListDerive.ts` so they are value-assertable — `tsc`
 *    cannot tell `in_use ?? false` from the honest version, and that single character is
 *    the difference between "not in production" and "nobody can see".
 *
 * 2. It does not render an empty table for a question nobody can answer. When a filter
 *    depends on a read that did not answer, `applyFilters` returns a REFUSAL and this
 *    renders the reason in place of the table. The lens control itself is disabled and
 *    carries the reason, so the question is never even askable.
 *
 * 3. It does not claim a failed read while one is in flight. An enrichment that has not
 *    returned yet says "not yet"; one that settled without data says "it failed".
 *
 * 4. It does not truncate silently. `ROW_CAP` sits above the live population and any cap
 *    that bites is disclosed with both numbers.
 *
 * ── WHY `key={m.modelId}` IS CORRECT HERE, AND WHEN IT IS NOT ─────────────────────────
 * The hook's documented trap is that DRIFT is keyed by (model_id, metric_set_key) — 139
 * series over 134 models, nova-pro carrying 3 — so a table of SERIES keyed on model_id
 * silently renders one row where there are three. This table is one row per MODEL, off the
 * spine, which is one row per model by construction, so model_id is the whole identity.
 * A table that lists series must key on the series; do not copy this key into one.
 * Each model's several series are collapsed into one staleness chip by `stalenessState`,
 * which is the only aggregation in the module and reproduces the drift payload's own
 * per-model totals (19 stale / 6 fresh / 109 never evaluated, measured 2026-11-03).
 *
 * THE POLICY/MEASUREMENT LINE. `thresholds.provenance` is rendered verbatim, not
 * paraphrased: the gate thresholds are a number an operator chose, and nothing measured
 * in this account derives them. It is now inside the collapsed method block at the foot,
 * which is a change of PLACE and not of wording.
 *
 * ── HOW MUCH OF THIS SURFACE IS PROSE, and the rule that keeps it that way ────────────
 * REDUCED 2026-11-05 from 16 rendered paragraphs to 0, against the user's complaint that
 * this module had become wordy ("it should be very clear what we are trying to do",
 * recorded in src/tests/test_model_prose_density.test.ts). Nothing was deleted: the house
 * technique is **shrink what you RENDER, never what the derive RETURNS**, so each
 * explanation moved to the element it qualifies — `preset.explain` onto the heading, the
 * lens method and caveat onto the question, the unrecognised-stage disclosure onto its own
 * banner, the three method footnotes into one collapsed block carrying its line count.
 *
 * FOUR THINGS STAY RENDERED ON PURPOSE, as `div`s rather than paragraphs: the failed-read
 * reason, `preset.gap` (where the module says the stage is not a closed control — hiding
 * that would be the most misleading edit possible here), the refusal reason that replaces
 * the table, and `result.capNote`. Each is a finding or a degrade arm, not reference
 * material. A tooltip is the right home for a method; it is the wrong home for a verdict.
 *
 * Logic gated by src/tests/test_model_list_derive.test.ts; rendered density ratcheted by
 * src/tests/test_model_prose_density.test.ts.
 */

import { useMemo, useState } from 'react';

import type { GateVerdict, OnboardingStage } from '../../../api/client';
import { ProvenanceBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import { useModelControlLoop, type LoopModel } from '../loop/useModelControlLoop';
import {
  STAGE_LABEL,
  VERDICT_CLASS,
  VERDICT_LABEL,
} from '../onboarding/modelOnboardingDerive';
import {
  APPROVAL_LABEL,
  PRODUCTION_LABEL,
  STALENESS_STATE_LABEL,
  applyFilters,
  approvalState,
  countLabel,
  degradedReads,
  dependencyState,
  formatInvocations,
  invocationMethod,
  lensAvailability,
  lensCount,
  lensDisabledText,
  lensMethod,
  lifecycleChip,
  presetForStage,
  productionState,
  readStateFrom,
  shortBlockingReason,
  stalenessHorizonDays,
  stalenessState,
  type ModelListFilters,
  type ReadState,
  type StalenessState,
  type TriState,
} from './modelListDerive';

const CARD =
  'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

const SPINE_STAGE_OPTIONS: Array<OnboardingStage | 'any'> = [
  'any', 'candidate', 'evaluated', 'gated', 'approved', 'in_use',
];
const VERDICT_OPTIONS: Array<GateVerdict | 'any'> = [
  'any', 'pass', 'fail', 'undecidable', 'not_evaluated',
];
const PRODUCTION_OPTIONS: Array<TriState | 'any'> = ['any', 'yes', 'no', 'unknown'];

const STALENESS_CHIP_CLASS: Record<StalenessState, string> = {
  stale: 'bg-rose-50 text-rose-700 border-rose-200/70',
  fresh: 'bg-emerald-50 text-emerald-700 border-emerald-200/70',
  never_evaluated: 'bg-amber-50 text-amber-800 border-amber-300/70',
  unknown: 'bg-slate-100 text-slate-500 border-slate-200/70',
};

const TRI_CHIP_CLASS: Record<TriState, string> = {
  yes: 'bg-blue-50 text-blue-700 border-blue-200/70',
  no: 'bg-slate-100 text-slate-600 border-slate-200/70',
  unknown: 'bg-slate-100 text-slate-500 border-slate-200/70 italic',
};

function Select<T extends string>({
  label, value, options, optionLabel, onChange, disabledReason,
}: {
  label: string;
  value: T;
  options: T[];
  optionLabel: (v: T) => string;
  onChange: (v: T) => void;
  disabledReason?: string | null;
}) {
  const disabled = Boolean(disabledReason);
  return (
    <label
      className={`flex flex-col gap-0.5 ${disabled ? 'cursor-help' : ''}`}
      title={disabledReason ?? undefined}
    >
      <span className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
        {label}
      </span>
      <select
        className={`text-xs rounded-lg border px-2 py-1.5 ${
          disabled
            ? 'border-slate-200/60 bg-slate-50 text-slate-400 cursor-not-allowed'
            : 'border-slate-200/60 bg-white text-slate-700'
        }`}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as T)}
      >
        {options.map((o) => (
          <option key={o} value={o}>{optionLabel(o)}</option>
        ))}
      </select>
      {/* The REASON is on the label's `title`, which is where the whole sentence lives.
          What stays visible is that there IS a reason, because a disabled control with no
          mark reads as a control nobody thought about. */}
      {disabled && (
        <span className="text-[9px] text-amber-700">no answer to filter on</span>
      )}
    </label>
  );
}

function ModelRow({
  m, reads, onSelect,
}: {
  m: LoopModel;
  reads: ReadState;
  onSelect?: (id: string) => void;
}) {
  const prod = productionState(m, reads.invocationsMeasured);
  const stale = stalenessState(m, reads.driftMeasured);
  const horizon = stalenessHorizonDays(m);
  const approval = approvalState(m, reads.approvalsMeasured);
  const deps = dependencyState(m, reads.dependenciesMeasured);
  const chip = lifecycleChip(m);
  const blocking = shortBlockingReason(m.spine.blocking_reason);
  const clickable = Boolean(onSelect);

  return (
    <tr
      className={`border-b border-slate-100 last:border-0 ${
        clickable ? 'cursor-pointer hover:bg-slate-50/80' : ''
      }`}
      onClick={clickable ? () => onSelect?.(m.modelId) : undefined}
    >
      <td className="py-2 pr-3 align-top">
        <div className="flex items-start gap-1.5">
          <div className="min-w-0">
            <div className="text-slate-800 font-medium truncate" title={m.modelId}>
              {m.modelId}
            </div>
            <div className="flex flex-wrap items-center gap-1 mt-1">
              {/* THE DAY COUNT IS THE POINT, not the date. Until 2026-11-03 the backend
                  shipped `legacyTime` in a field named `eol_date`, so this chip rendered a
                  date that was already past for all 8 LEGACY models and `pastEol` was
                  constant `true` — the badge was rose for the whole population and
                  therefore carried no signal. The service now publishes the real
                  `endOfLifeTime`, which makes `pastEol` false for all 8 and leaves the
                  opposite problem: every LEGACY model renders in identical amber whether
                  it sunsets in 23 days or 156.

                  `chip.daysUntilEol` is pinned to the same floor the backend already
                  publishes as `days_to_end_of_life` (`govern_models_service.py:1024`), so
                  this surface and `/govern/models/continuity` cannot quote different
                  deadlines for the same model. It is `null` when AWS published no date and
                  is NEVER coerced to 0 — on a countdown a fabricated 0 reads as "retires
                  today", which is both alarming and false.

                  Three tiers, and the boundary is stated rather than chosen by feel: 30
                  days is inside the 23/23/27-day cluster that actually exists on this
                  account, so rose is reachable from live data today and is not decoration.
                  `pastEol` keeps its own tier above that. */}
              {chip && (() => {
                const d = chip.daysUntilEol;
                const urgent = d !== null && d >= 0 && d <= 30;
                return (
                  <span
                    className={`text-[9px] px-1 py-0.5 rounded border ${
                      chip.pastEol || urgent
                        ? 'bg-rose-50 text-rose-700 border-rose-200/70'
                        : 'bg-amber-50 text-amber-800 border-amber-300/70'
                    }`}
                    title={
                      chip.eolDate
                        ? `Provider lifecycle LEGACY · end of life ${chip.eolDate}${
                          chip.pastEol
                            ? ` (passed${d !== null ? ` ${Math.abs(d)}d ago` : ''})`
                            : d !== null ? ` (${d}d remaining)` : ''}`
                        : 'Provider lifecycle LEGACY · no end-of-life date published'
                    }
                  >
                    {chip.label}
                    {chip.eolDate ? ` · EOL ${chip.eolDate}` : ' · EOL date not published'}
                    {d !== null && (d < 0 ? ` · ${Math.abs(d)}d ago` : ` · ${d}d`)}
                  </span>
                );
              })()}
              {deps === 'unknown' && (
                <span
                  className="text-[9px] px-1 py-0.5 rounded border bg-slate-100 text-slate-500 border-slate-200/70 italic"
                  title="The dependency read did not answer for this model, so whether anything depends on it is UNKNOWN — not none."
                >
                  dependents unknown
                </span>
              )}
              {deps === 'has_dependents' && (
                <span
                  className="text-[9px] px-1 py-0.5 rounded border bg-indigo-50 text-indigo-700 border-indigo-200/70"
                  title={m.dependencies?.retirement_reason ?? undefined}
                >
                  has dependents
                </span>
              )}
            </div>
          </div>
        </div>
      </td>
      <td className="py-2 pr-3 align-top text-slate-600">
        {STAGE_LABEL[m.spine.stage]}
      </td>
      <td className="py-2 pr-3 align-top">
        <span
          className={`text-[10px] px-1.5 py-0.5 rounded ${VERDICT_CLASS[m.spine.gate_verdict]}`}
          title={m.spine.gate_reasons.join(' ') || undefined}
        >
          {VERDICT_LABEL[m.spine.gate_verdict]}
        </span>
      </td>
      <td className="py-2 pr-3 align-top text-right tabular-nums">
        {m.spine.invocations === null || m.spine.invocations === undefined ? (
          <span
            className="text-slate-400 italic text-[11px]"
            title="No invocation count was published for this model. That is not a zero."
          >
            {formatInvocations(m.spine.invocations)}
          </span>
        ) : (
          <span className="text-slate-700">{formatInvocations(m.spine.invocations)}</span>
        )}
      </td>
      <td className="py-2 pr-3 align-top">
        <span className={`text-[9px] px-1 py-0.5 rounded border ${TRI_CHIP_CLASS[prod]}`}>
          {PRODUCTION_LABEL[prod]}
        </span>
      </td>
      <td className="py-2 pr-3 align-top">
        <span
          className={`text-[9px] px-1 py-0.5 rounded border ${STALENESS_CHIP_CLASS[stale]}`}
          title={
            stale === 'unknown'
              ? 'No staleness verdict could be read for this model, so this is not "within horizon".'
              : horizon === null
                ? 'Judged against a re-evaluation horizon the payload did not publish.'
                : `Judged against a ${horizon}-day re-evaluation horizon. That horizon is POLICY, chosen by an operator — nothing measured here derives it.`
          }
        >
          {STALENESS_STATE_LABEL[stale]}
          {stale === 'stale' && horizon !== null && (
            <span className="ml-1 font-normal opacity-80">({horizon}d policy)</span>
          )}
        </span>
      </td>
      <td className="py-2 pr-3 align-top">
        <span className={`text-[9px] px-1 py-0.5 rounded border ${TRI_CHIP_CLASS[approval]}`}>
          {APPROVAL_LABEL[approval]}
        </span>
      </td>
      <td className="py-2 align-top max-w-[18rem]">
        {blocking ? (
          <span
            className="text-[11px] text-slate-600 leading-snug"
            title={m.spine.blocking_reason ?? undefined}
          >
            {blocking}
          </span>
        ) : (
          <span className="text-[11px] text-slate-400 italic">nothing blocking</span>
        )}
      </td>
    </tr>
  );
}

export default function ModelList({
  stage, onSelectModel,
}: {
  /** A loop stage from `?stage=`. An unrecognised value falls back to the full list. */
  stage?: string;
  /** Row selection. The lead wires this to `?model=`. */
  onSelectModel?: (id: string) => void;
}) {
  const d = useModelControlLoop();
  const preset = useMemo(() => presetForStage(stage), [stage]);
  const [override, setOverride] = useState<ModelListFilters | null>(null);
  const [presetKey, setPresetKey] = useState<string | undefined>(stage);

  // A new `?stage=` resets the filters to that stage's preset; edits after that stick.
  if (presetKey !== stage) {
    setPresetKey(stage);
    setOverride(null);
  }
  const filters = override ?? preset.filters;
  const set = (patch: Partial<ModelListFilters>) => setOverride({ ...filters, ...patch });

  const reads = useMemo(
    () => readStateFrom(d.onboarding, d.driftMeasured, d.dependenciesMeasured),
    [d.onboarding, d.driftMeasured, d.dependenciesMeasured],
  );
  const result = useMemo(
    () => applyFilters(d.models, filters, reads),
    [d.models, filters, reads],
  );
  const lenses = useMemo(() => lensAvailability(reads, d.models), [reads, d.models]);
  const degraded = useMemo(() => degradedReads(reads), [reads]);
  const activeLens = lenses.find((l) => l.id === filters.lens);

  if (d.loading) {
    return (
      <div className={`${CARD} p-5`}>
        <div className="h-4 w-56 bg-slate-100 rounded animate-pulse" />
        <div className="h-8 w-full mt-3 bg-slate-50 rounded animate-pulse" />
        <div className="h-40 mt-2 bg-slate-50 rounded animate-pulse" />
        <div
          className="text-[10px] text-slate-400 mt-2 cursor-help"
          title="Nothing on this surface is claimed until the read answers. A skeleton is not a zero and not an empty account."
        >
          Reading the model list
        </div>
      </div>
    );
  }

  if (d.error || !reads.spineMeasured) {
    return (
      <div className={`${CARD} p-5`} data-testid="model-list-unread">
        <div className="flex items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-slate-900">{preset.title}</h3>
          {/* NOT `LiveDataBadge live={false}`: that delegates to the Demo pill and would
              claim seeded data exists where the read simply failed. */}
          <span
            className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300/70"
            title="GET /govern/models/onboarding did not answer. There is no data here, seeded or otherwise."
          >
            <Icon name="no-symbol" className="w-3 h-3" />
            not read
          </span>
        </div>
        {/* A `div`, not a paragraph: this sentence IS the finding on this arm, so it is
            rendered rather than tucked into a tooltip. The one rule is that it must not
            become body copy on the happy path, and this arm only exists on failure. */}
        <div className="text-xs text-slate-600">
          {d.error
            || d.onboarding?.note
            || 'The model list could not be read, so there is no list and no denominator. This is not an empty account.'}
        </div>
      </div>
    );
  }

  return (
    <div className={`${CARD} p-5 space-y-4`}>
      {/* ---- header: what this list is, and its denominator ---- */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            {/* The heading carries the preset's own explanation. It used to be printed
                underneath as a second line of body copy on every visit; the derive still
                returns it and it is one hover away. */}
            <h3
              className="text-sm font-semibold text-slate-900 cursor-help"
              title={preset.explain}
            >
              {preset.title}
            </h3>
            <ProvenanceBadge
              loading={false}
              live={reads.spineMeasured}
              source={d.onboarding?.source ?? '/govern/models/onboarding'}
              detail={`${d.models.length} models came back from the model onboarding read`}
            />
            {d.enriching && (
              <span className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200/70">
                <Icon name="spinner" className="w-3 h-3 animate-spin" />
                still reading drift and dependencies
              </span>
            )}
          </div>
        </div>
        <div className="text-right shrink-0">
          <div
            className="text-sm font-semibold text-slate-800 tabular-nums cursor-help"
            title="Ordered by invocation count, biggest production exposure first."
          >
            {result.label}
          </div>
        </div>
      </div>

      {/* ---- the URL asked for a stage this build does not know ----
           Browser-verified 2026-11-03: `?stage=gated` captioned all 134 rows "All models"
           while the URL still claimed a filter. `gated` is a real `row.stage` value, so it
           looks correct; the LENS vocabulary is `gate`. Unreachable by clicking, but a
           stale bookmark or a rename lands here, and 134 rows under a stage URL reads as
           "134 models are at this stage". The full population is the right fallback; the
           defect was doing it silently. */}
      {preset.unrecognizedStage && (
        <div
          className="rounded-lg border border-amber-300/70 bg-amber-50 p-3 cursor-help"
          title={
            `The URL asked for stage "${preset.unrecognizedStage}", which this build does `
            + 'not recognise, so every model is shown below rather than a filtered subset. '
            + 'The count is therefore the whole population, not a count of models at that '
            + 'stage. Valid stages are schedule, submit, score, gate, approve, operate and '
            + 'enforce.'
          }
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600" />
            <span className="text-[11px] font-semibold text-amber-900">
              No stage filter was applied
            </span>
            <code className="font-mono text-[10px] bg-amber-100 px-1 rounded text-amber-900">
              {preset.unrecognizedStage}
            </code>
            <span className="text-[10px] text-amber-800">· showing every model</span>
          </div>
        </div>
      )}

      {/* ---- the honest gap, where the stage itself is not a working control ----
          THE ONE BLOCK THAT MUST NOT COLLAPSE OR MOVE INTO A TOOLTIP. This is where the
          module says the loop does not close for the stage being viewed, which is the
          single most misleading thing to hide. The heading and the sentence became ONE
          block rather than two, and the sentence itself is unchanged. */}
      {preset.gap && (
        <div className="rounded-lg border border-rose-200/70 bg-rose-50 p-3">
          <div className="flex items-start gap-1.5">
            <Icon
              name="shield-exclamation"
              className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5"
            />
            <div className="text-[11px] text-rose-800 leading-snug">
              <span className="font-semibold">This stage is not a closed control. </span>
              {preset.gap}
            </div>
          </div>
        </div>
      )}

      {/* ---- lenses: the questions, each with its count or its reason ---- */}
      <div>
        <div className="flex items-center gap-1.5 mb-1.5">
          <Icon name="funnel" className="w-3.5 h-3.5 text-slate-400" />
          <span className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
            Questions
          </span>
          {/* A count pill where three lines of body copy used to be. The sentence is
              unchanged and sits on the pill it describes. */}
          {lenses.some((l) => !l.enabled) && (
            <span
              className="text-[9px] px-1 py-0.5 rounded border bg-slate-100 text-slate-500 border-slate-200/70 cursor-help"
              title="A greyed question is one this account cannot currently answer. It is disabled rather than returning an empty list, because an empty list and an unanswerable question look identical. Each greyed button names the read that blocked it."
            >
              {lenses.filter((l) => !l.enabled).length} unanswerable
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {lenses.map((l) => {
            const count = lensCount(d.models, l.id, reads);
            const active = filters.lens === l.id;
            const reason = lensDisabledText(l, d.enriching);
            return (
              <button
                key={l.id}
                type="button"
                disabled={!l.enabled}
                onClick={() => set({ lens: l.id })}
                title={reason ?? `${l.question}\n\nMethod: ${lensMethod(l.id, d.onboarding)}`}
                className={`text-[11px] px-2 py-1 rounded-lg border text-left transition-colors ${
                  !l.enabled
                    ? 'border-dashed border-slate-300/70 bg-slate-50 text-slate-400 cursor-not-allowed'
                    : active
                      ? 'border-blue-300 bg-blue-50 text-blue-800'
                      : l.inversion
                        ? 'border-amber-300/70 bg-amber-50 text-amber-800 hover:bg-amber-100/70'
                        : 'border-slate-200/60 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                <span className="font-medium">{l.label}</span>
                <span className="ml-1.5 tabular-nums">
                  {count === null
                    ? <span className="italic">unanswerable</span>
                    : countLabel(count, d.models.length)}
                </span>
              </button>
            );
          })}
        </div>
        {/* THE QUESTION STAYS ON SCREEN; THE METHOD AND THE CAVEAT ARE ONE HOVER AWAY.
            This was three stacked paragraphs — question, "Method: ...", caveat — printed
            for whichever question was selected, which is the "print the method next to
            the number" habit this module was asked to stop. Both strings still come out
            of the derive and are gated there. */}
        {activeLens && (
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200/60 bg-slate-50/70 px-2.5 py-1.5">
            <span
              className="text-[11px] text-slate-700 cursor-help"
              title={`Method: ${lensMethod(activeLens.id, d.onboarding)}`}
            >
              {activeLens.question}
            </span>
            {activeLens.caveat && (
              <span
                className="text-[9px] px-1 py-0.5 rounded border bg-amber-50 text-amber-800 border-amber-300/70 cursor-help shrink-0"
                title={activeLens.caveat}
              >
                1 caveat
              </span>
            )}
          </div>
        )}
      </div>

      {/* ---- the dimension filters ---- */}
      <div className="flex flex-wrap items-start gap-3 pt-1 border-t border-slate-200/60">
        {/* "Spine stage" / "Any rung" until 2026-11-05. Both are this module's internal
            vocabulary, which a reader of a model list has no way to resolve. */}
        <Select
          label="Onboarding stage"
          value={filters.spineStage}
          options={SPINE_STAGE_OPTIONS}
          optionLabel={(v) => (v === 'any' ? 'Any stage' : STAGE_LABEL[v])}
          onChange={(v) => set({ spineStage: v })}
        />
        <Select
          label="Gate verdict"
          value={filters.verdict}
          options={VERDICT_OPTIONS}
          optionLabel={(v) => (v === 'any' ? 'Any verdict' : VERDICT_LABEL[v])}
          onChange={(v) => set({ verdict: v })}
          disabledReason={
            reads.evalsMeasured
              ? null
              : 'The evaluation read did not answer, so no verdict can be filtered on.'
          }
        />
        <Select
          label="In production"
          value={filters.production}
          options={PRODUCTION_OPTIONS}
          optionLabel={(v) => (v === 'any' ? 'Any' : PRODUCTION_LABEL[v])}
          onChange={(v) => set({ production: v })}
          disabledReason={
            reads.invocationsMeasured
              ? null
              : 'The invocation read did not answer, so production use is unknown for every model.'
          }
        />
        <label className="flex flex-col gap-0.5 flex-1 min-w-[12rem]">
          <span className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
            Find a model
          </span>
          <div className="relative">
            <Icon
              name="magnifying-glass"
              className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-2"
            />
            <input
              type="text"
              value={filters.query}
              onChange={(e) => set({ query: e.target.value })}
              placeholder="model id or name"
              className="w-full text-xs rounded-lg border border-slate-200/60 bg-white pl-7 pr-2 py-1.5 text-slate-700"
            />
          </div>
        </label>
        {(filters.lens !== 'none'
          || filters.spineStage !== 'any'
          || filters.verdict !== 'any'
          || filters.production !== 'any'
          || filters.query !== '') && (
          <button
            type="button"
            onClick={() => setOverride({
              spineStage: 'any', verdict: 'any', production: 'any', lens: 'none', query: '',
            })}
            className="text-[11px] text-blue-600 hover:text-blue-700 font-medium self-end py-1.5"
          >
            Clear filters
          </button>
        )}
      </div>

      {/* ---- degraded reads, so a tidy table cannot look complete ---- */}
      {/* COLLAPSED, WITH THE COUNT ON THE SUMMARY — the same shape as the four
          disclosures on the overview. The FINDING ("n reads did not answer") is on screen
          while the block is shut, so a tidy table still cannot look complete; what is
          behind the click is each read's consequence, every row of it, unchanged. */}
      {degraded.length > 0 && (
        <details className="rounded-lg border border-amber-200/70 bg-amber-50 p-3">
          <summary className="flex flex-wrap items-center gap-1.5 cursor-pointer">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600" />
            <span className="text-[11px] font-semibold text-amber-800">
              {degraded.length} read{degraded.length > 1 ? 's' : ''} did not answer
            </span>
            <span className="text-[9px] text-amber-700">click to expand</span>
          </summary>
          <ul className="space-y-0.5 mt-1.5">
            {degraded.map((x) => (
              <li key={x} className="text-[10px] text-amber-800 leading-snug">· {x}</li>
            ))}
          </ul>
        </details>
      )}

      {/* ---- the table, or the refusal ---- */}
      {result.unanswerable ? (
        <div
          className="rounded-lg border border-slate-300/70 border-dashed bg-slate-50 p-4 cursor-help"
          title="No rows are shown on purpose. An empty table here would have read as a clean result."
        >
          <div className="flex items-center gap-1.5 mb-1">
            <Icon name="no-symbol" className="w-4 h-4 text-slate-500" />
            <span className="text-xs font-semibold text-slate-700">
              This question has no answer right now
            </span>
          </div>
          {/* The REFUSAL REASON stays rendered: it is the whole content of this arm, and
              it is the one thing that distinguishes "cannot answer" from "no matches". */}
          <div className="text-[11px] text-slate-600 leading-snug">{result.unanswerable}</div>
        </div>
      ) : result.rows.length === 0 ? (
        <div className="rounded-lg border border-slate-200/60 bg-slate-50/70 p-4">
          <div
            className="text-xs text-slate-600 cursor-help"
            title="Every read behind this question answered, so this is a real result and not a failure."
          >
            {result.label} match
          </div>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-slate-500 border-b border-slate-200/60">
                <th className="py-1.5 pr-3 font-medium">Model</th>
                <th className="py-1.5 pr-3 font-medium">Stage</th>
                <th className="py-1.5 pr-3 font-medium">Gate</th>
                <th className="py-1.5 pr-3 font-medium text-right">Invocations</th>
                <th className="py-1.5 pr-3 font-medium">Production</th>
                <th className="py-1.5 pr-3 font-medium">Last evaluated</th>
                <th className="py-1.5 pr-3 font-medium">Approval</th>
                <th className="py-1.5 font-medium">Blocking</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((m) => (
                <ModelRow
                  key={m.modelId}
                  m={m}
                  reads={reads}
                  onSelect={onSelectModel}
                />
              ))}
            </tbody>
          </table>
          {/* STAYS RENDERED, and is not a tooltip: a cap that bites is the one case where
              the number above the table is not the number of rows under it. Both numbers
              come from `capDisclosure`. */}
          {result.capNote && (
            <div className="text-[10px] text-amber-700 mt-2">{result.capNote}</div>
          )}
        </div>
      )}

      {/* ---- method and policy, taken from the payload, COLLAPSED ----
           Three footnotes printed on every visit, two of which are reference rather than
           a finding about this account. "Carry the method with the number" does not mean
           "print the method next to the number": it has to be AVAILABLE and VERIFIABLE,
           and the summary carries how many lines are behind the click so a reader can see
           that something is there. Every line the payload publishes is rendered inside —
           `thresholds.provenance` verbatim, never paraphrased, because the gate
           thresholds are a number an operator chose and nothing measured here derives
           them. Same shape as the collapsed policy-provenance block on the overview. */}
      <details className="pt-2 border-t border-slate-200/60">
        <summary className="flex flex-wrap items-center gap-1.5 cursor-pointer text-[10px] text-slate-500">
          <Icon name="scale" className="w-3 h-3 text-slate-400" />
          How these columns are decided
          <span className="text-[9px] px-1 py-0.5 rounded border border-slate-200/70 bg-slate-50 text-slate-500">
            {1
              + (d.onboarding?.thresholds ? 1 : 0)
              + (d.onboarding?.note ? 1 : 0)} lines · click to expand
          </span>
        </summary>
        <div className="mt-1.5 space-y-1">
          <div className="text-[10px] text-slate-400">
            Production use is decided by {invocationMethod(d.onboarding)}.
          </div>
          {d.onboarding?.thresholds && (
            <div className="text-[10px] text-slate-400">
              <span className="font-medium text-slate-500">
                Gate ({d.onboarding.thresholds.describe}):{' '}
              </span>
              {d.onboarding.thresholds.provenance}
            </div>
          )}
          {d.onboarding?.note && (
            <div className="text-[10px] text-slate-400">{d.onboarding.note}</div>
          )}
        </div>
      </details>
    </div>
  );
}

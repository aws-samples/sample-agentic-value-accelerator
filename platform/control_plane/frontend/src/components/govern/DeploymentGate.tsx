/**
 * DeploymentGate — Safety deployment gate UI, now reading the real onboarding spine.
 *
 * WHAT THIS SURFACE USED TO BE (measured 2026-11-02, before this change): it imported
 * only `./deploymentGateData` and `./mockData`, made ZERO network calls, rendered 5
 * invented models out of a bundled `evalIndex.json`, carried NO badge of any kind so
 * nothing told the reader it was illustrative, and printed
 * `ModelApprovalStatus: Approved` in mono type as though the string had come back from the
 * SageMaker Model Registry. Meanwhile the account's 28 completed evaluation jobs over 22
 * distinct models landed in the sub-tab immediately to its left, and the two surfaces
 * shared nothing.
 *
 * It now reads `GET /api/v1/govern/models/onboarding` — the same ONE population the
 * Dashboard tab's funnel counts — and renders:
 *   - the backend's verdict and the backend's reasons, never a browser re-derivation;
 *   - the policy thresholds FROM THE RESPONSE, labelled with the response's own
 *     `thresholds.provenance` sentence, which says in words that they are policy;
 *   - approval as three states, where `null` is UNKNOWN. Nothing here prints "Approved"
 *     unless an approval was actually read;
 *   - `not_evaluated` as its own amber, un-gated state in its own list, never as red.
 *
 * All derivations live in ./deploymentGateData so they are value-assertable; this file is
 * presentation. Gated by src/tests/test_deployment_gate_repoint.test.ts.
 *
 * ── WHERE THE SENTENCES LIVE, AFTER THE 2026-11-09 PROSE PASS ────────────────────────────
 * This surface measured 13 rendered paragraphs and now measures ZERO. Not one sentence was
 * deleted; the four-verdict vocabulary in particular (pass / fail / cannot judge / not
 * evaluated, where UNMEASURED IS NOT FAIL) is the whole point of the surface and is
 * untouched in both wording and colour. Every string that moved is owned by
 * `./deploymentGateData` or `./loop/modelLoopDerive` and stays pinned there:
 *
 *   `gateCoverageLine(tally)`        -> `title=` on the "Safety Deployment Gate" heading.
 *                                       Its two counts still render as the four verdict
 *                                       tiles below, each with its denominator.
 *   the four-verdict rule            -> `title=` on a "how this gate judges" marker beside
 *                                       the badge. The tiles are what STATE the rule - four
 *                                       labels and four captions - so the rule itself is the
 *                                       reference material, not the finding.
 *   `invocationMethodLine(data)`     -> `title=` on the "Production" column header of BOTH
 *                                       tables, which is the column it qualifies. The
 *                                       per-row `ProductionPill` tooltips are unchanged.
 *   `thresholdPolicyNote(thresholds)`-> `title=` on a "Policy, not a measurement." marker
 *                                       inside the policy row, the same idiom
 *                                       `drift/ModelDriftPanel` uses for the same string.
 *                                       The rule itself (`thresholdRuleLine`) still renders.
 *   the un-gated explanation         -> `title=` on the "Never evaluated — un-gated"
 *                                       heading, which keeps the count and its denominator.
 *   `VERDICT_META[...].blurb`        -> `title=` on the large verdict badge it describes.
 *   the lifecycle pill's last clause -> `title=` on a "not a verdict" marker beside the
 *                                       pill. The two dates and the countdown still render.
 *   the "verdict is the backend's"   -> `title=` on a "how this verdict was reached" marker
 *   note                                under the threshold breakdown.
 *
 * FOUR SENTENCES STAY RENDERED, as `div`s rather than paragraphs, and each carries a `//`
 * comment saying why. All four are degrade or empty-state arms that are the ENTIRE content
 * of their container when they render, so there is no element for a tooltip to hang off and
 * a hover would be the only way to learn that nothing was measured. That is the exception
 * `drift/ModelDriftPanel` and `alarms/EolAlarmPlanPanel` already make. This surface offers
 * no write and spends no money, so the write-caveat half of that exception does not arise
 * here.
 */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  APPROVAL_META,
  CHECK_STATUS_META,
  NOT_MEASURED,
  VERDICT_META,
  approvalSourceLine,
  approvalState,
  blocksPromotion,
  decidedRows,
  degradedGateReads,
  gateChecks,
  gateCoverageLine,
  gateFindings,
  gateTally,
  invocationMethodLine,
  notEvaluatedRows,
  productionState,
  rowLabel,
  selectRow,
  stableDossierIdFor,
  thresholdPolicyNote,
  thresholdRuleLine,
} from './deploymentGateData';
// The two lifecycle dates and the sunset countdown are derived in ./loop/modelLoopDerive
// and value-gated there. They are NOT re-implemented in this file: the arithmetic is
// `Date.parse` plus a floor, and an inline version with a `?? 0` is exactly the fabricated
// "0 days left" this repo has shipped before. `deploymentGateData.ts` would be the natural
// home, but these same four functions back the identical label on four surfaces.
import {
  SUNSET_NOT_PUBLISHED,
  daysUntil,
  formatDaysLeft,
  isoDay,
  sunsetDetail,
} from './loop/modelLoopDerive';
import { MODELS } from './mockData';
import { rowButtonProps } from './a11y';
import { Icon, type IconName } from './icons';
import { LiveDataBadge } from './DataSourceIndicator';
// How old this judgement is. Every row below badges APPROVAL state off the same 600s-cached
// read, and approval is the one field on it a reader of this app can change.
import { ReadAgeNote, readFreshnessDetail } from './models/ReadFreshness';
import {
  governModelOnboardingApi,
  type AwsModelOnboardingResponse,
  type AwsModelOnboardingRow,
} from '../../api/client';

const card = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm';

const CHECK_ICON: Record<string, IconName | null> = {
  pass: 'check',
  fail: 'x-mark',
  unmeasured: 'minus-circle',
  off_scale: 'minus-circle',
  underpowered: 'exclamation-triangle',
};

const DOSSIER_IDS = MODELS.map((m) => m.id);

function ProductionPill({ row }: { row: AwsModelOnboardingRow }) {
  const state = productionState(row);
  if (state === 'in_use') {
    return (
      <span
        className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-blue-100 text-blue-700"
        title={row.invocations === null || row.invocations === undefined
          ? 'Invoked, but the invocation count did not come back.'
          : `${row.invocations.toLocaleString()} invocation(s) in the measured window.`}
      >
        In production
      </span>
    );
  }
  if (state === 'not_in_use') {
    return <span className="text-[10px] text-slate-400">no traffic</span>;
  }
  return (
    <span
      className="text-[10px] italic text-slate-400"
      title="The invocation read did not answer for this model, so production use is unknown — not zero."
    >
      unknown
    </span>
  );
}

export default function DeploymentGate({
  modelId,
  onSelectModel,
  onNavigateTab,
}: {
  modelId?: string;
  onSelectModel?: (id: string) => void;
  onNavigateTab?: (tab: string) => void;
} = {}) {
  const [data, setData] = useState<AwsModelOnboardingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [localSelected, setLocalSelected] = useState<string | null>(null);
  const [showUngated, setShowUngated] = useState(false);
  // One instant for the sunset countdown, captured at mount so it cannot shift between
  // the pill and its tooltip.
  const [nowMs] = useState(() => Date.now());

  useEffect(() => {
    let active = true;
    governModelOnboardingApi
      .get()
      .then((d) => { if (active) { setData(d); setLoading(false); } })
      .catch(() => { if (active) { setFailed(true); setLoading(false); } });
    return () => { active = false; };
  }, []);

  // A change to the module's shared model pill hands control back to the dossier, so the
  // two stay in step in both directions.
  useEffect(() => { setLocalSelected(null); }, [modelId]);

  if (loading) {
    return (
      <div className={card}>
        <div className="h-4 w-64 bg-slate-100 rounded animate-pulse" />
        <div className="h-32 mt-3 bg-slate-50 rounded animate-pulse" />
      </div>
    );
  }

  // A dead read must not render as a clean gate. There is no fixture to fall back to:
  // the 5-model static fixture this surface used to render WAS the defect.
  if (failed || !data || !data.live) {
    return (
      <div className={card}>
        <div className="flex items-center gap-2 mb-1">
          <h2 className="text-sm font-semibold text-slate-900">Safety Deployment Gate</h2>
          <LiveDataBadge live={false} source="govern/models/onboarding" />
        </div>
        {/* The ENTIRE content of this card when it renders, so it has nothing to qualify
            as a tooltip and stays visible. A `div`, not a paragraph. */}
        <div className="text-xs text-slate-500">
          {data?.note
            || 'The onboarding read did not answer, so no model can be cleared or blocked from '
             + 'here. This is unknown, not clean.'}
        </div>
      </div>
    );
  }

  const rows = data.rows;
  const tally = gateTally(rows);
  const decided = decidedRows(rows);
  const ungated = notEvaluatedRows(rows);
  const findings = gateFindings(rows);
  const degraded = degradedGateReads(data);
  const gate = selectRow(rows, modelId, localSelected);
  const thresholds = data.thresholds ?? null;

  const select = (row: AwsModelOnboardingRow) => {
    setLocalSelected(row.model_id);
    const dossier = stableDossierIdFor(rows, row, DOSSIER_IDS);
    if (dossier && onSelectModel) onSelectModel(dossier);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2 flex-wrap">
        {/* `gateCoverageLine` carries the judged/total and never-evaluated counts and used
            to print as its own line of body copy. Both counts still render as the four
            verdict tiles below, each with its denominator; the sentence qualifies them
            from here. */}
        <h2
          className="text-sm font-semibold text-slate-900 cursor-help"
          title={gateCoverageLine(tally)}
        >
          Safety Deployment Gate
        </h2>
        <LiveDataBadge source={data.source} detail={readFreshnessDetail(data.note, data.cached_age_seconds)} />
        {/* HOW OLD THIS JUDGEMENT IS. Not only the four verdict tiles: every row below
            carries an APPROVAL badge (`APPROVAL_META[approvalState(r)]`), and approval is
            the one thing on this read that a reader of this app can change - so a 600s
            cached answer can show a recorded approval as absent. That is the measured
            defect, on this surface, at row level. Silent while fresh; see
            `models/ReadFreshness.tsx`. */}
        <ReadAgeNote age={data.cached_age_seconds} />
        {/* THE FOUR-VERDICT RULE, which is the honesty this surface exists to carry. The
            four tiles below are what STATE it - four labels, four captions, four
            denominators - so the rule itself is reference material rather than the finding,
            and it is marked so a reader knows to ask for it. */}
        <span
          className="text-[10px] text-slate-400 cursor-help underline decoration-dotted"
          title={'Every model in the account is judged against the same published policy '
            + 'thresholds. A MEASURED MISS blocks promotion. A model nobody has evaluated is '
            + 'not blocked by this gate — it is un-gated, which is listed separately below '
            + 'and is not the same finding.'}
        >
          how this gate judges
        </span>
      </div>

      {/* Fleet summary — four states, and the denominator */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {(['pass', 'fail', 'undecidable', 'not_evaluated'] as const).map((v) => (
          <div key={v} className={`${card} !p-4`} style={{ borderTop: `3px solid ${VERDICT_META[v].dot}` }}>
            <div className="text-[10px] font-medium text-slate-500 uppercase tracking-wide">
              {VERDICT_META[v].label}
            </div>
            <div className="text-2xl font-semibold mt-1 tabular-nums text-slate-800">
              {tally[v]}
              <span className="text-xs font-normal text-slate-400"> / {tally.total}</span>
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 leading-snug">
              {v === 'pass' ? 'met the thresholds'
                : v === 'fail' ? 'missed the thresholds'
                  : v === 'undecidable' ? 'measured, not comparable'
                    : 'never evaluated'}
            </div>
          </div>
        ))}
      </div>

      {/* The policy label. A threshold chosen by a human is not a measurement. */}
      {thresholds ? (
        <div className="rounded-lg border border-slate-200/70 bg-slate-50 p-3">
          <div className="flex items-center gap-2">
            <span className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">
              Policy
            </span>
            <span className="text-[11px] font-medium text-slate-700">
              Gate: {thresholdRuleLine(thresholds)}
            </span>
            {/* The backend's own provenance sentence, rendered verbatim on hover rather
                than paraphrased. Same idiom `drift/ModelDriftPanel` uses for the same
                string: the RULE stays on screen, the fact that a human chose it is one
                hover away and marked. */}
            <span
              className="text-[10px] text-slate-400 italic cursor-help underline decoration-dotted"
              title={thresholdPolicyNote(thresholds)}
            >
              Policy, not a measurement.
            </span>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-amber-200/70 bg-amber-50 p-3 text-[11px] text-amber-800">
          The response published no gate thresholds, so the verdicts below are shown without
          the rule they were judged against.
        </div>
      )}

      {/* Degraded reads, so a blind gate cannot look like a clean one */}
      {degraded.length > 0 && (
        <div className="rounded-lg border border-amber-200/70 bg-amber-50 p-3">
          <div className="flex items-center gap-1.5 mb-1">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600" />
            <span className="text-[11px] font-semibold text-amber-800">
              {degraded.length} read{degraded.length > 1 ? 's' : ''} behind this gate did not answer
            </span>
          </div>
          <ul className="space-y-0.5">
            {degraded.map((d) => (
              <li key={d} className="text-[10px] text-amber-800 leading-snug">· {d}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Findings, each with its denominator */}
      {findings.length > 0 && (
        <div className="rounded-lg border border-slate-200/70 bg-white/70 p-3">
          <h3 className="text-[11px] font-semibold text-slate-700 mb-1">What the gate found</h3>
          <ul className="space-y-0.5">
            {findings.map((f) => (
              <li key={f} className="text-[10px] text-slate-600 leading-snug">· {f}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Decided rows — worst first */}
      <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100">
          <h3 className="text-sm font-semibold text-slate-900">
            Judged against the gate
            <span className="ml-2 text-[11px] font-normal text-slate-400">
              {decided.length} of {tally.total} model(s) · worst first
            </span>
          </h3>
        </div>
        {decided.length === 0 ? (
          /* The ENTIRE content of this card when it renders, so it has nothing to qualify
             as a tooltip and stays visible — and "nothing was measured" is the one thing a
             reader must not have to hover to find. A `div`, not a paragraph. */
          <div className="px-5 py-4 text-[11px] text-slate-500">
            No model in the account carries a completed evaluation, so the gate has nothing to
            judge. That is a coverage finding, not a clean result.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                <th scope="col" className="py-2.5 px-5 text-left font-medium">Model</th>
                <th scope="col" className="py-2.5 px-3 text-center font-medium">Verdict</th>
                {/* The invocation predicate and window qualify THIS column, so they live on
                    its header rather than as a line of body copy under the page title. */}
                <th
                  scope="col"
                  className="py-2.5 px-3 text-center font-medium cursor-help"
                  title={invocationMethodLine(data)}
                >
                  Production
                </th>
                <th scope="col" className="py-2.5 px-3 text-center font-medium">Approval</th>
                <th scope="col" className="py-2.5 px-5 text-left font-medium">Reason (from the gate)</th>
              </tr>
            </thead>
            <tbody>
              {decided.map((r) => {
                const vm = VERDICT_META[r.gate_verdict];
                const am = APPROVAL_META[approvalState(r)];
                return (
                  <tr key={r.model_id}
                    {...rowButtonProps(() => select(r), `Select ${rowLabel(r)} gate`)}
                    className={`border-t border-slate-100 cursor-pointer hover:bg-slate-50/60 transition-colors focus:outline-none focus:bg-blue-50/50 ${gate?.model_id === r.model_id ? 'bg-blue-50/40' : ''}`}>
                    <td className="py-2.5 px-5">
                      <div className="font-medium text-slate-800">{rowLabel(r)}</div>
                      <div className="text-[10px] text-slate-400 font-mono">{r.model_id}</div>
                    </td>
                    <td className="py-2.5 px-3 text-center">
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${vm.badge}`}>{vm.label}</span>
                    </td>
                    <td className="py-2.5 px-3 text-center"><ProductionPill row={r} /></td>
                    <td className="py-2.5 px-3 text-center">
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${am.badge}`} title={am.detail}>
                        {am.label}
                      </span>
                    </td>
                    <td className="py-2.5 px-5 text-[11px] text-slate-500">
                      {r.gate_reasons.length > 0 ? r.gate_reasons.join(' ') : 'The gate published no reason.'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Un-gated rows — amber, their own list, explicitly NOT failures */}
      {ungated.length > 0 && (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-amber-200/60 shadow-sm overflow-hidden">
          <div className="px-5 py-4 border-b border-amber-100 flex items-start justify-between gap-3">
            <div>
              {/* The "not failing" explanation now qualifies this heading from its
                  `title=`. The heading keeps the finding AND its denominator, which is what
                  a reader needs on screen; the amber border and the separate list are what
                  say "not a failure" at a glance. */}
              <h3
                className="text-sm font-semibold text-slate-900 cursor-help"
                title={'No completed evaluation job exists for these, so the gate has never been '
                  + 'applied to them. They are NOT FAILING — nothing has been measured about them '
                  + 'at all, which is a different and less visible problem. The ones carrying '
                  + 'production traffic are listed first.'}
              >
                Never evaluated — un-gated
                <span className="ml-2 text-[11px] font-normal text-slate-400">
                  {ungated.length} of {tally.total} model(s)
                </span>
              </h3>
            </div>
            <button
              onClick={() => setShowUngated((s) => !s)}
              className="text-[11px] text-blue-600 hover:text-blue-700 font-medium shrink-0"
            >
              {showUngated ? 'Hide' : 'Show'} list
            </button>
          </div>
          {showUngated && (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
                  <th scope="col" className="py-2 px-5 text-left font-medium">Model</th>
                  {/* Same column, same method sentence. Stated on both headers rather than
                      once on the page, because either table can be the one a reader is
                      looking at. */}
                  <th
                    scope="col"
                    className="py-2 px-3 text-center font-medium cursor-help"
                    title={invocationMethodLine(data)}
                  >
                    Production
                  </th>
                  <th scope="col" className="py-2 px-3 text-right font-medium">Invocations</th>
                  <th scope="col" className="py-2 px-3 text-center font-medium">Approval</th>
                </tr>
              </thead>
              <tbody>
                {ungated.map((r) => (
                  <tr key={r.model_id}
                    {...rowButtonProps(() => select(r), `Select ${rowLabel(r)} gate`)}
                    className={`border-t border-slate-100 cursor-pointer hover:bg-slate-50/60 transition-colors focus:outline-none focus:bg-blue-50/50 ${gate?.model_id === r.model_id ? 'bg-blue-50/40' : ''}`}>
                    <td className="py-2 px-5">
                      <div className="font-medium text-slate-800">{rowLabel(r)}</div>
                      <div className="text-[10px] text-slate-400 font-mono">{r.model_id}</div>
                    </td>
                    <td className="py-2 px-3 text-center"><ProductionPill row={r} /></td>
                    <td className="py-2 px-3 text-right text-[11px] tabular-nums text-slate-600">
                      {r.invocations === null || r.invocations === undefined
                        ? <span className="italic text-slate-400">{NOT_MEASURED}</span>
                        : r.invocations.toLocaleString()}
                    </td>
                    <td className="py-2 px-3 text-center">
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${APPROVAL_META[approvalState(r)].badge}`}
                        title={APPROVAL_META[approvalState(r)].detail}>
                        {APPROVAL_META[approvalState(r)].label}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Selected model detail */}
      {gate && (
        <div className={`bg-white/80 backdrop-blur-sm rounded-xl border-2 ${VERDICT_META[gate.gate_verdict].ring} p-5 shadow-sm`}>
          <div className="flex items-start justify-between mb-4 gap-4">
            <div className="flex items-start gap-3">
              <span className="w-3 h-3 rounded-full mt-1 shrink-0" style={{ backgroundColor: VERDICT_META[gate.gate_verdict].dot }} />
              <div>
                <h3 className="text-sm font-semibold text-slate-900">{rowLabel(gate)}</h3>
                {/* An id, never prose. */}
                <div className="text-[10px] text-slate-400 font-mono">{gate.model_id}</div>
                {/* `VERDICT_META[...].blurb` moved to the `title=` on the large verdict
                    badge to the right — the element it describes. The four-state wording
                    and colour vocabulary are untouched; only its position changed. */}
                {gate.lifecycle && gate.lifecycle !== 'ACTIVE' && (
                  // TWO DATES, AND ONLY ONE IS THE DEADLINE. This pill read
                  // `EOL <eol_date>` against a field that held `legacyTime` — the date AWS
                  // MARKED the model, 181-185 days before it stops serving — so a promotion
                  // decision was being taken against a date already in the past. `eol_date`
                  // is now `endOfLifeTime` and the countdown reads from it; the legacy mark
                  // is still shown, labelled as the mark.
                  <div className="mt-1">
                    <span
                      className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200/60 rounded px-1.5 py-0.5 inline-block cursor-help"
                      title={sunsetDetail(gate, nowMs)}
                    >
                      {gate.lifecycle}
                      {isoDay(gate.eol_date)
                        ? ` · stops serving ${isoDay(gate.eol_date)}`
                          + ` · ${formatDaysLeft(daysUntil(gate.eol_date, nowMs))}`
                        : ` · ${SUNSET_NOT_PUBLISHED}`}
                      {isoDay(gate.legacy_at) ? ` · marked ${gate.lifecycle} ${isoDay(gate.legacy_at)}` : ''}
                    </span>
                    {/* The pill's last clause was a whole sentence of body copy inside a
                        pill. The two dates and the countdown still render; the sentence is
                        on this marker, which is the thing it warns about. */}
                    <span
                      className="ml-1.5 text-[10px] text-slate-400 cursor-help underline decoration-dotted"
                      title="Lifecycle is a separate fact from the gate verdict and does not change it."
                    >
                      not a verdict
                    </span>
                  </div>
                )}
              </div>
            </div>
            <div className="text-right shrink-0">
              <span
                className={`text-xs font-bold px-3 py-1 rounded-lg cursor-help ${VERDICT_META[gate.gate_verdict].badge}`}
                title={VERDICT_META[gate.gate_verdict].blurb}
              >
                {gate.gate_verdict === 'pass'
                  ? <><Icon name="check" className="w-3.5 h-3.5 inline-block align-middle mr-1" />Cleared the gate</>
                  : gate.gate_verdict === 'fail'
                    ? <><Icon name="x-mark" className="w-3.5 h-3.5 inline-block align-middle mr-1" />Failed the gate</>
                    : VERDICT_META[gate.gate_verdict].label}
              </span>
              {/* Approval is a SEPARATE record and is printed only if it was read. The
                  deleted code mapped the verdict to a SageMaker ModelApprovalStatus and
                  printed "Approved" here, having read nothing. */}
              <div className="mt-2">
                <div className="text-[9px] uppercase tracking-wide text-slate-400">Approval</div>
                <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${APPROVAL_META[approvalState(gate)].badge}`}>
                  {APPROVAL_META[approvalState(gate)].label}
                </span>
                <div className="text-[9px] text-slate-400 mt-1 max-w-[16rem] leading-snug">
                  {APPROVAL_META[approvalState(gate)].detail} {approvalSourceLine(gate)}
                </div>
              </div>
            </div>
          </div>

          {/* The gate's own reasons, as published */}
          <div className="mb-4">
            <h4 className="text-[11px] font-semibold text-slate-700 mb-1">Why, per the gate</h4>
            {gate.gate_reasons.length > 0 ? (
              <ul className="space-y-0.5">
                {gate.gate_reasons.map((r) => (
                  <li key={r} className="text-[11px] text-slate-600 leading-snug">· {r}</li>
                ))}
              </ul>
            ) : (
              /* The ENTIRE content of this block when it renders, so it has nothing to
                 qualify as a tooltip and stays visible. A `div`, not a paragraph. */
              <div className="text-[11px] text-slate-500 italic">The gate published no reason for this verdict.</div>
            )}
          </div>

          {/* Threshold comparison — values measured, thresholds published, both labelled */}
          {thresholds ? (
            <div className="space-y-2">
              {gateChecks(gate, thresholds).map((c) => {
                const sm = CHECK_STATUS_META[c.status];
                const icon = CHECK_ICON[c.status];
                return (
                  <div key={c.id} className="flex items-start gap-3 bg-slate-50 rounded-lg p-3 border border-slate-100">
                    <span className={`text-[11px] font-bold w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 ${sm.badge}`}>
                      {icon ? <Icon name={icon} className="w-3 h-3" /> : '?'}
                    </span>
                    <div className="flex-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-[11px] font-semibold text-slate-800">
                          {c.label}
                          <span className={`ml-2 text-[9px] px-1.5 py-0.5 rounded font-normal ${sm.badge}`}>{sm.label}</span>
                        </span>
                        <span className="text-[11px] text-slate-600 shrink-0">
                          <span className="text-slate-400" title="Policy, not a measurement.">{c.requirement}</span>
                          {' · '}
                          <span className={c.value === NOT_MEASURED ? 'italic text-slate-400' : 'font-semibold'}>{c.value}</span>
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5">{c.detail}</div>
                    </div>
                  </div>
                );
              })}
              {/* Method, not a finding: the rows above already show every number against
                  its rule. Marked so a reader knows the verdict is not computed here. */}
              <div className="text-[10px] text-slate-400">
                <span
                  className="cursor-help underline decoration-dotted"
                  title={'The verdict above is the backend\'s, not a re-derivation of these three '
                    + 'numbers. The breakdown mirrors the order the gate applies them in, so a '
                    + '"cannot judge" verdict always has a visible cause here.'}
                >
                  how this verdict was reached
                </span>
              </div>
            </div>
          ) : (
            /* The ENTIRE content of this block when it renders, so it has nothing to
               qualify as a tooltip and stays visible. A `div`, not a paragraph. */
            <div className="text-[11px] text-slate-500 italic">
              No thresholds were published with this response, so the measured values are not
              shown against a rule.
            </div>
          )}

          {blocksPromotion(gate.gate_verdict) && (
            <div className="mt-4 text-[10px] text-rose-600 bg-rose-50 rounded-lg p-3 border border-rose-100">
              Production promotion should be blocked. This model was measured against the policy
              thresholds and missed. Re-run the affected evaluation and clear the gate before
              requesting promotion.
              {productionState(gate) === 'in_use' && (
                <strong> It is already serving production traffic.</strong>
              )}
            </div>
          )}

          {gate.gate_verdict === 'not_evaluated' && (
            <div className="mt-4 text-[10px] text-amber-800 bg-amber-50 rounded-lg p-3 border border-amber-100">
              This model has never been evaluated, so the gate cannot clear it OR block it. The
              next step is an evaluation job, not a sign-off.
            </div>
          )}

          {/* Forward steps. Only destinations this module actually routes to. */}
          <div className="mt-4 flex flex-wrap items-center gap-3 pt-3 border-t border-slate-100">
            <span className="text-[11px] text-slate-500">Next:</span>
            {gate.best_job_name ? (
              <span className="text-[11px] text-slate-500">
                Evidence: evaluation job <span className="font-mono text-slate-700">{gate.best_job_name}</span>
                {gate.eval_job_count > 1 ? ` (best of ${gate.eval_job_count})` : ''}
                {onNavigateTab && (
                  <button onClick={() => onNavigateTab('evaluations')} className="ml-2 text-blue-600 hover:text-blue-700 font-medium">
                    Model Evaluations →
                  </button>
                )}
              </span>
            ) : (
              <span className="text-[11px] text-slate-500">
                No evaluation job to cite for this model.
              </span>
            )}
            <Link to="/govern/models" className="text-[11px] text-blue-600 hover:text-blue-700 font-medium">
              Onboarding funnel →
            </Link>
            {onNavigateTab && (
              <button onClick={() => onNavigateTab('compliance')} className="text-[11px] text-slate-500 hover:text-slate-700">
                Lifecycle &amp; governance →
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

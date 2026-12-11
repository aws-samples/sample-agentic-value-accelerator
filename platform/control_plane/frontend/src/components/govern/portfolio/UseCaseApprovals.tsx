/**
 * Approvals: the gate report. Which use cases can advance, which are blocked, and on what.
 *
 * This is the surface the 31-requirement gate engine exists for, and the reason it is a
 * third tab rather than a panel is that it answers a different question from the other two:
 * Pipeline answers "where is everything", Portfolio answers "what is the shape of the
 * book", Approvals answers "what can I move today and what is stopping the rest".
 *
 * THREE VERDICTS, NOT TWO, AND THAT IS THE WHOLE POINT. A requirement is met, unmet, or
 * UNMEASURABLE - and `ready` requires that nothing is unmeasurable. The platform this was
 * ported from had nine checks that could not fail, and the split is 4 + 4 + 1 rather than the
 * 4 + 5 it is often restated as: four returned true unconditionally, four inferred "passed"
 * from the stage index (which proves the stage by assuming it), and one read a real field and
 * published a different fact than the one it read. SEVEN of those nine are wired to a real
 * signal here - the three design-time artefacts most recently, via the governance artefact
 * store on 2026-11-25 - and TWO still report unmeasurable with the reason. Unmeasurable is
 * rendered DIFFERENTLY from unmet on purpose:
 *
 *   - UNMET is actionable. Someone can go and do the thing.
 *   - UNMEASURABLE is not. No amount of work on the use case will turn it green, because
 *     AVA holds no signal to read. It is a platform gap, and showing it as a red X would
 *     send an operator hunting for work that does not exist.
 *
 * A READINESS PERCENTAGE WITH NO DENOMINATOR IS THE THING TO AVOID. `readiness_pct` is null
 * when nothing was measurable, and its denominator excludes unknowns - so the number means
 * "of the requirements we could actually check, this share passed", and the unmeasurable
 * count is shown beside it rather than folded into it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  useCasePortfolioApi,
  type GateRequirementResult,
  type PortfolioReadinessResponse,
  type UseCaseReadinessResponse,
} from '../../../api/client';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED } from '../KpiProvenance';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/**
 * What each `unmeasurable_kind` MEANS, in the operator's words rather than the wire's.
 *
 * NOT DECORATION, AND NOT A LABEL MAP. These kinds are not shades of the same thing - each
 * one names a different problem with a different fix, and some are actionable by the person
 * reading the screen while others are not:
 *
 *   `not-requested`   the signal EXISTS and nobody asked for it. The toggle in the header
 *                     gets it. Rendering this identically to `no-signal` tells an operator
 *                     the platform cannot do something it does, which is the most expensive
 *                     kind of wrong this module can be.
 *   `no-signal`       AVA holds nothing to read. A platform limit, not a task.
 *   `read-failed`     a read was attempted and broke. Retryable, and NOT a measured
 *                     absence - the whole module is shaped against that conflation.
 *   `not-declared`    the read SUCCEEDED and the input was never declared. An OMISSION
 *                     somebody can close, and the one sentence here that must not sound
 *                     like a broken store - see below.
 *   `not-durable`     every control IS satisfied and the evidence sits in a process-memory
 *                     fallback that dies on restart. Not a failure of the use case.
 *   `partial-coverage` some of the population answered. The figure is a floor.
 *   `no-population`   there was nothing to measure. Deliberately not reported as satisfied:
 *                     the platform this was ported from passed an empty population.
 *   `not-applicable`  the obligation does not attach, ASSESSED from a declaration that was
 *                     actually made. The only kind here that is not a gap - and still not
 *                     a pass, because there was nothing to satisfy.
 *   `not-tiered`      no tier record and no proposal exist at all.
 *   `tier-unsigned`   all ten factors are scored and nobody signed the proposal.
 *
 * THE TWO DISTINCTIONS THIS MAP IS LOAD-BEARING FOR, both involving `not-declared`:
 *   - NOT `no-population`. An assessed "none apply" is a COMPLETED governance step; an
 *     unanswered question is an omission. Letting the second read as the first is exactly
 *     the source platform's defect recorded as "the absence of the mapping is read as the
 *     absence of the obligation", so these two sentences must not converge.
 *   - NOT `read-failed`. `read-failed` is the kind an engineer triages first because it
 *     says a store is broken, and standing in for `not-declared` is what sent somebody to
 *     investigate the compliance-evidence store when the action was "declare the
 *     frameworks on the use-case record".
 *
 * Keys are the wire values from `UnmeasurableKind`, and the map is TOTAL over it (eleven
 * members as of 2026-12-02) so no kind reaches the `?? 'Not measurable'` fallback - that
 * fallback exists for a kind added to the server after this file, not as a resting place
 * for kinds that already ship.
 */
const UNMEASURABLE_KIND: Record<string, string> = {
  'not-requested': 'Not requested - the signal exists; enable "Measure AWS-side signals" above',
  'no-signal': 'No signal - AVA holds nothing to read for this',
  'read-failed': 'Read failed - unknown, NOT a measured absence',
  'not-declared':
    'Not declared - the read succeeded and nobody answered; declare it on the use-case record',
  'not-durable':
    'Satisfied, but the evidence sits in process memory - nobody can re-read it after a restart; configure a durable store',
  'partial-coverage': 'Partial coverage - this figure is a floor',
  'no-population': 'Nothing to measure - deliberately not reported as satisfied',
  'unscored-defaults': 'Unscored - the record carries default values only',
  'not-applicable':
    'Does not apply - the declared frameworks impose no such obligation. Not a pass: there was nothing to satisfy',
  'not-tiered': 'Not tiered - no tier record and no proposal exist; score the ten risk factors',
  'tier-unsigned':
    'Tier proposal unsigned - all ten factors are scored and the approver is missing; sign it',
};

/** Verdict presentation. Unmeasurable is slate, never rose: it is not a failure to fix. */
const VERDICT: Record<string, { icon: IconName; cls: string; label: string }> = {
  met: { icon: 'check-circle', cls: 'text-emerald-600', label: 'met' },
  unmet: { icon: 'x-circle', cls: 'text-rose-600', label: 'not met' },
  unmeasurable: { icon: 'minus-circle', cls: 'text-slate-400', label: 'not measurable' },
};

export default function UseCaseApprovals() {
  const [data, setData] = useState<PortfolioReadinessResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [detail, setDetail] = useState<Record<string, UseCaseReadinessResponse>>({});
  const [detailLoading, setDetailLoading] = useState<string | null>(null);
  /**
   * Whether to pay for the AWS-side signal reads. OFF by default, deliberately and
   * permanently - see the note on the toggle itself.
   *
   * WITHOUT THIS, FOUR REQUIREMENTS WERE UNMEASURABLE FOR EVERY USE CASE, FOREVER. The gate
   * engine gates its agent-tag join, guardrail read, CloudTrail read and Build posture on
   * `include_live_signals`; the route defaults it false; and until 2026-11-29 the client
   * methods did not accept the parameter, so nothing in the product could ever request
   * them. They reported `not-requested` on 100% of traffic. Tagging every resource in the
   * account would not have moved one verdict on this screen.
   */
  const [liveSignals, setLiveSignals] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    useCasePortfolioApi
      .portfolioReadiness()
      .then(r => { if (!cancelled) { setData(r); setLoading(false); } })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : 'The gate report could not be read.');
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  /** Per-use-case detail is fetched ON EXPAND, not up front: each report evaluates real
   *  signals (guardrail config, CloudTrail, incidents), so fetching ten of them to render
   *  a collapsed list would pay for reads nobody asked to see. */
  const expand = useCallback(async (ucId: string) => {
    if (expanded === ucId) { setExpanded(null); return; }
    setExpanded(ucId);
    if (detail[ucId]) return;
    setDetailLoading(ucId);
    try {
      const r = await useCasePortfolioApi.readiness(ucId, liveSignals);
      setDetail(d => ({ ...d, [ucId]: r }));
    } catch {
      // Left absent rather than cached as an empty report: a missing report must not
      // render as "no requirements", which would read as nothing standing in the way.
    } finally {
      setDetailLoading(null);
    }
  }, [detail, expanded, liveSignals]);

  /**
   * Turning the toggle DISCARDS every cached report, and that is not a cache-invalidation
   * nicety - it is the honesty requirement.
   *
   * A report fetched with the flag off carries `not-requested` for the AWS-side
   * requirements. Keeping it after the operator asks for live signals would render
   * "not requested" on a screen whose control says the reads were requested, which is a
   * surface asserting something false about its own provenance. Clearing costs a re-fetch
   * on re-expand and cannot lie.
   */
  const toggleLiveSignals = useCallback(() => {
    setLiveSignals(v => !v);
    setDetail({});
  }, []);

  const gated = useMemo(
    () => (data?.rows ?? []).filter(r => r.requirements_apply),
    [data],
  );
  const notApplicable = useMemo(
    () => (data?.rows ?? []).filter(r => !r.requirements_apply),
    [data],
  );

  if (loading) return <div className="text-xs text-slate-500">Evaluating the gates…</div>;
  if (error || !data) {
    return (
      <div className="flex items-start gap-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
        <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
        <span>
          The gate report could not be read, so this page shows nothing rather than
          reporting every use case as ready. {error}
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* ── the strip: ready / blocked / not applicable ── */}
      <div className={`${CARD} px-4 py-3`}>
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-5">
            <Strip
              label="Ready to advance"
              value={data.ready_count}
              tone={data.ready_count > 0 ? 'text-emerald-700' : 'text-slate-400'}
              caption="every requirement met, nothing unmeasurable"
            />
            {/* THE HEADLINE WAS COLLAPSING THREE VERDICTS INTO TWO, and this is the fix.
                `blocked_count` merges a use case with a real UNMET requirement and one
                whose only non-met requirements are UNMEASURABLE. The rows never confused
                them - unmeasurable renders slate, never rose, pinned by a test - but this
                strip did, and it is the number an executive reads first.

                ROSE IS NOW CONDITIONAL ON ACTUAL WORK EXISTING. A count that is entirely
                unmeasurable is not a failure and must not be the colour of one; it is
                evidence this platform cannot currently produce. When the two are mixed the
                strip stays rose, because there IS work - and the caption says how much of
                it is not work.

                A rendered note lower down already said "N of M blocker(s) are UNMEASURABLE
                rather than unmet" and it was NOT ENOUGH: a reader who takes one number
                takes the count, not the paragraph under it. */}
            <Strip
              label="Blocked"
              value={data.blocked_count}
              tone={
                data.blocked_count > data.blocked_by_unmeasurable_only_count
                  ? 'text-rose-700'
                  : data.blocked_count > 0
                    ? 'text-slate-500'
                    : 'text-slate-400'
              }
              caption={
                data.blocked_by_unmeasurable_only_count > 0
                  ? `${data.distinct_blocking_requirements} distinct requirement(s) · ` +
                    `${data.blocked_by_unmeasurable_only_count} blocked only by what cannot be measured`
                  : `${data.distinct_blocking_requirements} distinct requirement(s)`
              }
            />
            <Strip
              label="No gate applies"
              value={data.not_applicable_count}
              tone="text-slate-500"
              caption="pre-governance or terminal"
            />
            {data.ungoverned_count > 0 && (
              <Strip
                label="Not in lifecycle"
                value={data.ungoverned_count}
                tone="text-slate-400"
                caption="no stage recorded"
              />
            )}
          </div>
          <div className="flex items-center gap-3">
            {/* THE CONTROL THAT MAKES FOUR REQUIREMENTS MEASURABLE AT ALL. Four of the
                engine's signal loaders - the `ava:use-case-id` agent join, the guardrail
                configuration read, CloudTrail, and the Build posture - are gated on
                `include_live_signals`, which the route defaults to false. Until this
                existed, no client method accepted the parameter, so every one of those
                requirements reported `not-requested` on 100% of traffic and no amount of
                tagging real AWS resources could move a verdict on this screen.

                DEFAULT OFF, AND IT MUST STAY OFF. The fleet fan-out behind the tag join is
                ~38-66s cold; this repo has a recorded incident where a page firing 75
                concurrent requests killed the single-worker backend. So this is a
                deliberate operator action on a surface they are already reading, never an
                arrival-path default. */}
            <label className="flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={liveSignals}
                onChange={toggleLiveSignals}
                className="rounded border-slate-300 text-slate-700 focus:ring-slate-400"
              />
              <span
                title={
                  'Reads the AWS-side signals four requirements need: agents attributed by the ' +
                  'ava:use-case-id tag, their guardrail configuration, CloudTrail logging, and ' +
                  'the Build posture.\n\nOFF BY DEFAULT because the fleet fan-out is 38-66 ' +
                  'seconds cold. With it off those requirements report "not-requested", which ' +
                  'is an UNKNOWN - it does not mean the platform cannot measure them, and it ' +
                  'is not the same as a requirement AVA holds no signal for.\n\nTurning this ' +
                  'on discards cached reports so nothing on screen claims a provenance it ' +
                  'does not have.'
                }
              >
                Measure AWS-side signals
              </span>
              {liveSignals && (
                <span className="text-[10px] text-amber-700">· slow reads enabled</span>
              )}
            </label>
            <LiveDataBadge live={data.live} source={data.source} detail={data.note ?? undefined} />
          </div>
        </div>
        {/* An accounting identity, stated. ready + blocked + not-applicable + ungoverned
            must equal the total, or a use case has been dropped from this report - which
            is how a blocker disappears from a dashboard while every test stays green. */}
        <div className="text-[10px] text-slate-400 mt-2 tabular-nums">
          {data.ready_count} + {data.blocked_count} + {data.not_applicable_count} +{' '}
          {data.ungoverned_count} ={' '}
          {data.ready_count + data.blocked_count + data.not_applicable_count + data.ungoverned_count}{' '}
          of {data.total_use_cases} use cases
          {data.ready_count + data.blocked_count + data.not_applicable_count + data.ungoverned_count
            !== data.total_use_cases && (
            <span className="text-rose-600 font-medium">
              {' '}— these do not reconcile, so a use case is missing from this report
            </span>
          )}
        </div>
      </div>

      {data.note && (
        <div className="flex items-start gap-2 text-[11px] text-slate-600 bg-slate-50/80 border border-slate-200/60 rounded-lg px-3 py-2">
          <Icon name="information-circle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
          <span>{data.note}</span>
        </div>
      )}

      {/* ── top blockers, the chips from the source platform's header ── */}
      {data.top_blockers.length > 0 && (
        <div className={`${CARD} p-3`}>
          <div className="text-xs font-semibold text-slate-900 mb-1.5">
            What is holding things up
          </div>
          <div className="flex flex-wrap gap-1.5">
            {data.top_blockers.map((b, i) => {
              const v = VERDICT[b.verdict] ?? VERDICT.unmet;
              return (
                <Link
                  key={`${b.use_case_id}-${b.requirement_id}-${i}`}
                  to={`/govern/use-case-portfolio/${b.use_case_id}`}
                  className={`inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded border ${
                    b.verdict === 'unmeasurable'
                      ? 'bg-slate-50 border-slate-200 text-slate-600'
                      : 'bg-rose-50 border-rose-200 text-rose-700'
                  } hover:underline`}
                  title={
                    b.verdict === 'unmeasurable'
                      ? 'Not measurable: AVA holds no signal for this requirement, so no work on the use case will turn it green. A platform gap, not a task.'
                      : 'Not met: actionable.'
                  }
                >
                  <Icon name={v.icon} className={`w-3 h-3 ${v.cls}`} />
                  <span className="font-mono">{b.requirement_id}</span>
                  <span className="truncate max-w-56">{b.requirement}</span>
                  <span className="text-slate-400">·</span>
                  <span className="truncate max-w-40">{b.use_case_name ?? b.use_case_id}</span>
                </Link>
              );
            })}
          </div>
        </div>
      )}

      {/* ── gated use cases ── */}
      <div className={`${CARD} overflow-hidden`}>
        <div className="px-4 py-2.5 border-b border-slate-200/60 text-sm font-semibold text-slate-900">
          Gated use cases
          <span className="ml-2 text-[11px] font-normal text-slate-500">
            in a governance stage, so a requirement list applies
          </span>
        </div>
        {gated.length === 0 ? (
          <div className="px-4 py-5 text-xs text-slate-600">
            No use case is in a governance stage, so no gate applies to anything yet. That
            is a measured state, not an empty read — promote an idea from the Pipeline tab
            and its requirement list appears here.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {gated.map(r => (
              <div key={r.use_case_id}>
                <button
                  type="button"
                  onClick={() => void expand(r.use_case_id)}
                  className="w-full text-left px-4 py-2.5 hover:bg-slate-50/60 flex items-center gap-3"
                >
                  <Icon
                    name={expanded === r.use_case_id ? 'chevron-down' : 'chevron-right'}
                    className="w-3.5 h-3.5 text-slate-400 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-slate-900 truncate">
                      {r.name ?? r.use_case_id}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      {r.current_stage} → {r.next_stage ?? 'no onward stage'}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className={`text-xs font-semibold ${r.ready ? 'text-emerald-700' : 'text-rose-700'}`}>
                      {r.ready ? 'ready' : `${r.blocker_count} blocker${r.blocker_count === 1 ? '' : 's'}`}
                    </div>
                    <div className="text-[10px] text-slate-500 tabular-nums">
                      {/* Null, not 0, when nothing was measurable - and the unmeasurable
                          count rides alongside rather than being folded in. */}
                      {r.readiness_pct === null ? NOT_MEASURED : `${r.readiness_pct.toFixed(0)}% of measurable`}
                      {r.unmeasurable_count > 0 && ` · ${r.unmeasurable_count} not measurable`}
                    </div>
                  </div>
                </button>

                {expanded === r.use_case_id && (
                  <div className="px-4 pb-3 bg-slate-50/40">
                    {detailLoading === r.use_case_id ? (
                      <div className="text-[11px] text-slate-500 py-2">Reading the signals…</div>
                    ) : detail[r.use_case_id] ? (
                      <RequirementList report={detail[r.use_case_id]} />
                    ) : (
                      <div className="text-[11px] text-rose-700 py-2">
                        This use case's gate report could not be read. Deliberately not
                        rendered as an empty requirement list, which would read as nothing
                        standing in the way.
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── not applicable, named rather than hidden ── */}
      {notApplicable.length > 0 && (
        <div className={`${CARD} p-3`}>
          <div className="text-xs font-semibold text-slate-900 mb-1">
            No gate applies ({notApplicable.length})
          </div>
          <div className="text-[10px] text-slate-500 mb-2">
            A pre-governance stage attests nothing and a terminal stage has no onward move,
            so there is no requirement list. Listed rather than hidden: "no gate applies" and
            "every requirement met" are different states, and folding them together would
            make the ready count look larger than it is.
          </div>
          <div className="flex flex-wrap gap-1.5">
            {notApplicable.map(r => (
              <Link
                key={r.use_case_id}
                to={`/govern/use-case-portfolio/${r.use_case_id}`}
                className="text-[10px] px-2 py-1 rounded border border-slate-200 bg-slate-50 text-slate-600 hover:underline"
              >
                {r.name ?? r.use_case_id}
                <span className="text-slate-400"> · {r.current_stage ?? 'not governed'}</span>
              </Link>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Strip({ label, value, tone, caption }: {
  label: string; value: number; tone: string; caption: string;
}) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`text-2xl font-semibold tabular-nums ${tone}`}>{value}</div>
      <div className="text-[10px] text-slate-400">{caption}</div>
    </div>
  );
}

function RequirementList({ report }: { report: UseCaseReadinessResponse }) {
  if (!report.requirements_apply) {
    return (
      <div className="text-[11px] text-slate-600 py-2">
        {report.not_applicable_reason
          ?? 'No requirement list applies at this stage, and that is a stated state rather than an empty one.'}
      </div>
    );
  }
  return (
    <div className="pt-1">
      <div className="flex items-center gap-3 text-[10px] text-slate-500 mb-1.5">
        <ApproverLine report={report} />
        <span>
          {report.auto_advance
            ? 'Advances automatically once every requirement is met'
            : 'Needs a human sign-off even when every requirement is met'}
        </span>
        <span className="tabular-nums">
          {report.met_count} met · {report.unmet_count} not met ·{' '}
          {report.unmeasurable_count} not measurable · {report.total_requirements} total
        </span>
      </div>
      <ul className="space-y-1">
        {report.requirements.map(q => (
          <RequirementRow key={q.id} q={q} />
        ))}
      </ul>
    </div>
  );
}

/**
 * Who signs, after the stage's approver and the use case's RISK TIER are reconciled.
 *
 * WHY THIS IS NOT ONE STRING. Two approver maps exist on different axes: the ported gate
 * table names one per TRANSITION (competence - Security Team signs a threat model because
 * they can read one) and the tiering methodology names one per TIER (seniority - a Tier 4
 * system that moves money cannot be signed off by whoever the ported table happened to
 * name). Rendering `report.approver` alone understated a Tier 4 use case at Onboarding as
 * needing Platform Engineering, which is what this component exists to stop.
 *
 * FOUR STATES GET FOUR TREATMENTS, and the fourth is the one worth the code:
 *   - the tier escalated -> name the tier's body, show the stage's beside it;
 *   - both maps agree, or only one named a body -> one name, no reconciliation to explain;
 *   - the two cannot be ranked -> BOTH, neither chosen, because picking one is arbitrary;
 *   - `effective_approver` is NULL -> the tier store could not be read, so say that. It is
 *     NOT "no approver required", and rendering it as a missing value would turn an
 *     unreadable risk assessment into a clean-looking screen.
 *
 * An ADVISORY escalation is rendered as a recommendation, never as a requirement: it rests
 * on a computed tier, and a computed tier is a prediction rather than a decision somebody
 * signed. Manufacturing a committee obligation out of one is the failure mode.
 */
function ApproverLine({ report }: { report: UseCaseReadinessResponse }) {
  const eff = report.effective_approver;

  // The tier read failed. Distinct from "nobody needs to sign".
  if (!eff) {
    if (!report.approver) return null;
    return (
      <span title="The risk-tier store could not be read, so whether a more senior sign-off applies is unknown.">
        Approver: <span className="font-medium text-slate-700">{report.approver}</span>
        <span className="ml-1 text-slate-400">
          <Icon name="information-circle" className="w-3 h-3 inline-block -mt-0.5" /> tier floor
          unread
        </span>
      </span>
    );
  }

  if (eff.ambiguous) {
    return (
      <span title={eff.reason}>
        Approver:{' '}
        <span className="font-medium text-amber-700">{eff.candidates.join(' and ')}</span>
        <span className="ml-1 text-amber-600">
          <Icon name="exclamation-triangle" className="w-3 h-3 inline-block -mt-0.5" /> not
          rankable
        </span>
      </span>
    );
  }

  if (!eff.approver) {
    return <span title={eff.reason}>No named approver for this transition</span>;
  }

  const escalated = eff.source === 'tier' && eff.stage_approver !== null;
  return (
    <span title={eff.reason}>
      Approver: <span className="font-medium text-slate-700">{eff.approver}</span>
      {escalated && (
        <span className="ml-1 text-slate-400">
          <Icon name="arrow-up" className="w-3 h-3 inline-block -mt-0.5" />
          {eff.advisory ? 'suggested over ' : 'required over '}
          {eff.stage_approver}
          {eff.tier !== null && ` (Tier ${eff.tier})`}
        </span>
      )}
      {eff.advisory && (
        <span className="ml-1 text-amber-600" title="The tier is computed, not recorded. Sign the tier to make this a requirement.">
          advisory
        </span>
      )}
    </span>
  );
}

function RequirementRow({ q }: { q: GateRequirementResult }) {
  const v = VERDICT[q.verdict] ?? VERDICT.unmeasurable;
  return (
    <li className="flex items-start gap-2 text-[11px]">
      <Icon name={v.icon} className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${v.cls}`} />
      <div className="min-w-0">
        <span className="font-mono text-[10px] text-slate-400 mr-1.5">{q.id}</span>
        <span className={q.verdict === 'unmeasurable' ? 'text-slate-500' : 'text-slate-800'}>
          {q.name}
        </span>
        {q.narrowed_from && (
          <span className="text-[10px] text-amber-700 ml-1.5" title={q.narrowed_from}>
            (narrowed)
          </span>
        )}
        {/* `observed` is what was actually READ, so a verdict is auditable rather than
            asserted. This is the field that separates this port from its source, where a
            check could return true with nothing behind it. */}
        {q.observed && <div className="text-[10px] text-slate-500">{q.observed}</div>}
        {q.verdict === 'unmeasurable' && q.reason && (
          <div className="text-[10px] text-slate-500 italic">
            {/* THE KIND IS NOT A SYNONYM FOR "NOT MEASURABLE" and rendering the raw token
                made them look like one. `not-requested` means NOBODY ASKED - the signal
                exists and the operator can have it from the toggle above. `no-signal` means
                AVA holds nothing to read, and no amount of asking will change that. One is
                a click, the other is a platform limit, and an operator who cannot tell them
                apart will read both as "this product cannot do it". */}
            {UNMEASURABLE_KIND[q.unmeasurable_kind ?? ''] ?? 'Not measurable'}
            {q.unmeasurable_kind ? ` (${q.unmeasurable_kind})` : ''}: {q.reason}
          </div>
        )}
      </div>
    </li>
  );
}

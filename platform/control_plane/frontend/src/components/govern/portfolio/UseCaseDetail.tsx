/**
 * One use case: its Plan attributes, its governed stage with full history, what was built
 * for it, and the transition control.
 *
 * THE TRANSITION CONTROL ONLY OFFERS MOVES THE SERVER WILL ACCEPT. `legal_next_stages`
 * comes from the response, which reads the same `LIFECYCLE_TRANSITIONS` table the write
 * path validates against. A client-side copy of the stage order is exactly how the platform
 * this was ported from ended up with six divergent stage lists and a detail view that
 * computes position -1 for any pre-governance use case.
 *
 * AND IT SENDS `expected_current_stage`. Without it, two operators on a stale board both
 * succeed and the second advances a stage the first already moved. With it the second gets
 * a 409 that says the board moved - which is a different message from "that transition is
 * illegal", and the route maps them to different codes for that reason.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  useCasePortfolioApi,
  type LifecycleStage,
  type UseCaseLifecycleResponse,
  type UseCasePortfolioDetail as DetailPayload,
} from '../../../api/client';
import { Icon } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED } from '../KpiProvenance';
import { bandTone } from './useUseCasePortfolio';
import { useCallerRole } from '../useCallerRole';
import { roleGate } from '../rbacGate';
import UseCaseTierPanel from './UseCaseTierPanel';
import UseCaseControlPosturePanel from './UseCaseControlPosturePanel';
import UseCaseArtefactPanel from './UseCaseArtefactPanel';
import UseCaseConditionsPanel from './UseCaseConditionsPanel';
import UseCaseEvidencePanel from './UseCaseEvidencePanel';
import UseCasePromotionDecisionsPanel from './UseCasePromotionDecisionsPanel';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** Stages the server requires a reason for. Mirrored from `/stages`, never guessed. */
function useRequiresReason(): Set<string> {
  const [set, setSet] = useState<Set<string>>(new Set());
  useEffect(() => {
    let cancelled = false;
    useCasePortfolioApi
      .stages()
      .then(r => {
        if (cancelled) return;
        setSet(new Set(r.stages.filter(s => s.requires_reason).map(s => s.stage)));
      })
      .catch(() => {
        // An empty set means the form will not pre-require a reason, and the SERVER still
        // refuses with a 400 naming the stage. Degrading to "let the server decide" is
        // correct here; guessing which stages need a reason is not.
      });
    return () => { cancelled = true; };
  }, []);
  return set;
}

/**
 * EMBEDDABLE AS WELL AS ROUTED, added 2026-12-02 so selecting a card on the pipeline board
 * can expand the detail in place instead of navigating away from the board.
 *
 * `useCaseId` OVERRIDES the route param rather than replacing it. The route
 * (`/govern/use-case-portfolio/:useCaseId`) passes nothing and keeps working unchanged;
 * `useParams` returns empty outside a matched route, which is why the prop has to win rather
 * than merely fill in. Written as `??` on the PROP, not on the param, so an embedded panel
 * can never silently fall back to whatever id happens to be in the URL - that would render
 * one use case's detail under another's heading.
 */
export default function UseCaseDetail(
  { useCaseId: idProp, embedded = false }: { useCaseId?: string; embedded?: boolean } = {}
) {
  const { useCaseId: idParam = '' } = useParams<{ useCaseId: string }>();
  const useCaseId = idProp ?? idParam;
  // `embedded` suppresses the page chrome only - never any evidence, verdict or honesty
  // badge. A surface that showed less of the TRUTH when inlined would make the same use case
  // read two different ways depending on how it was opened, which is the defect class this
  // module documents everywhere else. The only thing hidden is "Back to portfolio", which is
  // false when you are already on the portfolio.
  const backLink = embedded ? null : (
    <Link to="/govern/use-case-portfolio" className="text-xs text-indigo-700 hover:underline inline-flex items-center gap-1">
      <Icon name="arrow-left" className="w-3 h-3" /> Back to portfolio
    </Link>
  );
  const [detail, setDetail] = useState<DetailPayload | null>(null);
  const [lifecycle, setLifecycle] = useState<UseCaseLifecycleResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const requiresReason = useRequiresReason();
  // ROLE GATING, because the backend requires OPERATOR for a transition and showing the
  // control to a VIEWER buys them a 403 instead of an answer. `roleGate` reports
  // `role-unknown` separately from `insufficient`: a failed identity read is NOT read-only
  // permission, and defaulting an unknown role to VIEWER would be a quiet grant.
  const { roleLevel } = useCallerRole();
  const gate = roleGate(roleLevel, 'OPERATOR', 'Recording a stage change');

  // transition form
  const [toStage, setToStage] = useState<LifecycleStage | ''>('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [txError, setTxError] = useState<string | null>(null);
  const [txOk, setTxOk] = useState<string | null>(null);

  const load = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      useCasePortfolioApi.detail(useCaseId),
      useCasePortfolioApi.lifecycle(useCaseId),
    ])
      .then(([d, lc]) => {
        if (cancelled) return;
        setDetail(d);
        setLifecycle(lc);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : 'This use case could not be read.');
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [useCaseId]);

  useEffect(() => load(), [load, refreshKey]);

  const submit = async () => {
    if (!toStage) return;
    setSubmitting(true);
    setTxError(null);
    setTxOk(null);
    try {
      const res = await useCasePortfolioApi.transition(useCaseId, {
        to_stage: toStage,
        // The server OVERRIDES this with the authenticated principal - a client-supplied
        // actor on an audited transition is a client-supplied audit trail. It is sent only
        // because the model requires the field.
        actor: 'ui',
        reason: reason.trim() || undefined,
        // The optimistic-concurrency guard. Sending the stage the page was showing is what
        // turns a silent double-advance into a 409.
        expected_current_stage: lifecycle?.stage ?? undefined,
      });
      setTxOk(`Moved to ${res.stage}.`);
      setToStage('');
      setReason('');
      setRefreshKey(k => k + 1);
    } catch (e: unknown) {
      // The four refusals are four codes; surface the server's own message rather than a
      // generic one, because each says something different and actionable.
      const msg =
        (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
        ?? (e instanceof Error ? e.message : 'The transition was refused.');
      setTxError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const needsReason = toStage !== '' && requiresReason.has(toStage);

  if (loading) {
    return <div className="text-xs text-slate-500">Reading use case {useCaseId}…</div>;
  }
  if (error || !detail) {
    return (
      <div className="space-y-3">
        {backLink}
        <div className="flex items-start gap-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{error ?? 'Not found.'}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {backLink}

      {/* THE NAME AND ID ARE THE DRAWER'S, WHEN THERE IS A DRAWER. It renders them as its
          own title and subtitle, so rendering them again here printed the same two lines
          twice - seen on screen, not inferred. Suppressing the h1 also closes a heading-order
          defect: the Drawer's title is an h2, and this h1 rendered underneath it.

          ONLY THE NAME AND ID GO. The LiveDataBadge stays in both modes, because the Drawer
          carries no provenance of its own and `embedded` suppresses page chrome only - never
          evidence, a verdict, or an honesty signal. That is the contract stated above, and a
          badge is the one thing in this row that is not chrome. */}
      <div className={`flex items-start gap-4 ${embedded ? 'justify-end' : 'justify-between'}`}>
        {embedded ? null : (
          <div>
            <h1 className="text-lg font-semibold text-slate-900">{detail.name ?? detail.use_case_id}</h1>
            <div className="text-[10px] text-slate-400 font-mono mt-0.5">{detail.use_case_id}</div>
          </div>
        )}
        <LiveDataBadge live={detail.live} source={detail.source} detail={detail.note ?? undefined} />
      </div>

      {/* ── the two axes, explicitly ── */}
      <div className="grid grid-cols-3 gap-4">
        <div className={`${CARD} p-3`}>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">Declared (Plan)</div>
          <div className="text-base font-semibold text-slate-900 mt-1">
            {detail.plan.declared_status ?? '—'}
          </div>
          <div className="text-[10px] text-slate-500 mt-1">
            What the owner recorded. Not a governance verdict.
          </div>
        </div>
        <div className={`${CARD} p-3`}>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">Stage (Govern)</div>
          <div className="text-base font-semibold mt-1">
            {detail.stage ? (
              <span className={`inline-flex px-2 py-0.5 rounded border text-sm ${bandTone('governance').chip}`}>
                {detail.stage}
              </span>
            ) : (
              <span className="text-slate-400 italic text-sm">not governed</span>
            )}
          </div>
          <div className="text-[10px] text-slate-500 mt-1">
            {detail.governed
              ? detail.days_in_stage === null
                ? 'No history records when this stage was entered, so time in stage is not measured.'
                : `${detail.days_in_stage.toFixed(1)} days in this stage.`
              : 'Never entered the governed lifecycle. That is different from being at the first stage.'}
          </div>
        </div>
        <div className={`${CARD} p-3`}>
          <div className="text-[10px] uppercase tracking-wide text-slate-500">Risk</div>
          {/* TWO GUARDS, NOT ONE, AND THEY ANSWER DIFFERENT QUESTIONS.

              `detail.live` is about THE READ: gated, not merely badged, because a Demo
              badge beside a number does not stop the number asserting a fact - when the
              registry read failed the risk and verdict are UNKNOWN rather than whatever the
              last successful parse held.

              `scoring_is_default` is about THE DATA: the read succeeded and every one of
              the 26 sub-scores is still the model's default of 3, so `risk_score` is
              arithmetic on an untouched form. The scoring model computes
              `(6 - min(...)) * (6 - min(...))`, which lands an entirely unscored use case
              on a mid-scale 9 - and this page rendered that 9 in bold with "Self-assessed
              CONDITIONAL GO" beneath it while the pipeline card for the SAME use case said
              "not assessed". That is the defect this guard closes, and it was only possible
              because the flag was published on the board and not on the detail. */}
          <div className="text-base font-semibold text-slate-900 mt-1">
            {!detail.live
              ? NOT_MEASURED
              : detail.plan.scoring_is_default === true
                ? <span className="text-slate-400 italic text-sm">not assessed</span>
                : detail.plan.risk_score ?? '—'}
          </div>
          <div className="text-[10px] text-slate-500 mt-1">
            {!detail.live
              ? 'The use-case registry could not be read, so this use case’s risk and verdict are unknown rather than absent. Nothing is shown in their place.'
              : detail.plan.scoring_is_default === true
                ? 'Every one of the 26 sub-scores is still the model default, so nobody has scored this use case. The stored risk score, composite, readiness and verdict are all arithmetic on an untouched form — an unscored use case computes a mid-scale 9 — so none of them is shown as an assessment.'
                : detail.plan.scoring_is_default === null
                  ? 'The raw sub-scores could not be read, so whether this use case has been scored is unknown. The stored figures are withheld rather than presented as an assessment.'
                  : detail.plan.go_no_go
                    ? `Self-assessed ${detail.plan.go_no_go}. Published, not treated as a gate — the NO-GO condition in the scoring model joins its three clauses with AND where its own comment states OR, so almost nothing reads NO GO.`
                    : 'No verdict recorded.'}
          </div>
        </div>
      </div>

      {/* ── transition ── */}
      <div className={`${CARD} p-4`}>
        <div className="text-sm font-semibold text-slate-900 mb-1">Record a stage change</div>
        <div className="text-[11px] text-slate-500 mb-3">
          Only moves the store will accept are offered, read from the server's own
          transition table. Advancement is one stage at a time because each step is what a
          requirement gate attaches to; the two terminal stages are reachable from any live
          stage and have no way back.
        </div>
        {!detail.governed && (
          <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2.5 py-2 mb-3">
            This use case has never entered the lifecycle, so any stage is a legal entry
            point. Recording it at a late stage is supported on purpose — a use case already
            in production when governance started should be entered at Deployed rather than
            walked through transitions that never happened. Its history will show the entry
            with no prior stage.
          </div>
        )}
        <div className="flex items-end gap-2 flex-wrap">
          <label className="text-xs">
            <span className="block text-slate-600 mb-1">Move to</span>
            <select
              value={toStage}
              onChange={e => setToStage(e.target.value as LifecycleStage | '')}
              className="border border-slate-300 rounded-lg px-2 py-1.5 text-xs min-w-52 bg-white"
            >
              <option value="">Select a stage…</option>
              {(lifecycle?.governed ? lifecycle.legal_next_stages : ALL_ENTRY_STAGES).map(s => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </label>
          <label className="text-xs flex-1 min-w-64">
            <span className="block text-slate-600 mb-1">
              Reason {needsReason ? <span className="text-rose-600">(required for this stage)</span> : <span className="text-slate-400">(optional)</span>}
            </span>
            <input
              value={reason}
              onChange={e => setReason(e.target.value)}
              placeholder={needsReason ? 'Why is this use case being taken out of the active portfolio?' : 'Optional context for the audit trail'}
              className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs"
            />
          </label>
          <button
            type="button"
            disabled={!gate.allowed || !toStage || submitting || (needsReason && !reason.trim())}
            onClick={submit}
            className="text-xs px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400"
          >
            {submitting ? 'Recording…' : 'Record'}
          </button>
        </div>
        {!gate.allowed && gate.reason && (
          <div className="mt-2 flex items-start gap-2 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2.5 py-2">
            <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
            <span>{gate.reason}</span>
          </div>
        )}
        {txError && (
          <div className="mt-2 flex items-start gap-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2.5 py-2">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>{txError}</span>
          </div>
        )}
        {txOk && (
          <div className="mt-2 text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-2.5 py-2">
            {txOk}
          </div>
        )}
        {lifecycle?.source === 'memory' && (
          <div className="mt-2 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2.5 py-2">
            The lifecycle store is this process's memory — no lifecycle table is configured.
            Transitions recorded here are invisible to other processes and will not survive
            a restart.
          </div>
        )}
      </div>

      {/* ── risk tier: which rule set it, and the control set that follows ──
          Mounted here rather than on a tab of its own because the tier is what the five
          control dimensions hang off, and reading it beside the Plan-side `risk_score` above
          is the point: one is a self-assessment the owner recorded, the other is a derived
          governance class with an approver and a date. Its own write is role-gated
          independently of the transition control. */}
      <UseCaseTierPanel useCaseId={useCaseId} />

      {/* ── control posture: are the tier's required controls actually in place ──
          IMMEDIATELY BELOW THE TIER, because it is the other half of the same question and
          reading one without the other is how a tier becomes a label. The tier panel says
          what Tier 4 requires; this says which of those sixteen-plus-three obligations AVA
          can see and which of those are met. It must not sit below the evidence package:
          evidence is about artefacts for an auditor, posture is about controls for an
          operator, and the operator's question is the one that follows from the tier. */}
      <UseCaseControlPosturePanel useCaseId={useCaseId} />

      {/* ── governance artefacts: the threat model, architecture, dependency map, baseline ──
          BETWEEN POSTURE AND THE EVIDENCE PACKAGE, on purpose. Posture asks "are the
          controls the tier requires in place"; this asks "do the design-time artefacts
          exist" - both are the operator's questions, and the evidence package below is the
          auditor's rollup, which belongs last.

          AND THIS IS THE ONLY SCREEN THAT WRITES THIS STORE. A field with no frontend path
          that sets it is never populated by the product - that general rule is why the panel
          ships with the store rather than after it, and it is unaffected by what follows.

          THE EXAMPLE THIS COMMENT USED TO CITE FOR THAT RULE HAS BEEN FIXED, so the example
          is now evidence of the rule being ACTED ON rather than of it being violated. This
          passage read: "`BusinessCase.scope_use_case_id` is validated, has a backend writer,
          and no screen sets it, which is why REQ-05 is unmeasurable today". As of `65470b9a`
          that field HAS a frontend writer - `components/business_cases/BusinessCaseDrawer.tsx`
          sends the anchor on create and on update, omitting the key entirely when nothing was
          chosen - and measured live after it landed there are 7 business cases with exactly 1
          attributed, so REQ-05 is no longer unmeasurable for want of a writer. The superseded
          sentence is quoted rather than deleted because a reader who finds "no screen sets
          it" without its retraction restates it, which is the exact propagation this file's
          own neighbours were written to stop.

          Four more requirements (REQ-10, REQ-11, REQ-12, REQ-27) had no signal at all until
          this store existed, and would have none still if the store shipped without this
          panel. Its write is role-gated independently of the transition and tier controls. */}
      <UseCaseArtefactPanel useCaseId={useCaseId} />

      {/* ── approval conditions and the decisions attributed to this use case ──
          AFTER THE ARTEFACTS AND BEFORE THE EVIDENCE PACKAGE. The artefacts above are what
          existed at design time; this is what an approval IMPOSED and whether anybody
          discharged it, which is the later question and the operator's. The package below is
          still the auditor's rollup and still belongs last.

          It carries three gate signals that had none: "conditions documented" and "all
          conditions verified" are two separate answers from one read — a use case with no
          conditions has NOT satisfied the second, it has no verdict for it — and "approval
          decision recorded" needs the use-case join that the approval queue only gained
          recently, which is why a zero there is published with its unattributed remainder as
          a floor. Its writes are role-gated inside the panel, independently of the
          transition control above. */}
      <UseCaseConditionsPanel useCaseId={useCaseId} />

      {/* ── evidence package: six domains, three states per item ──
          Below the tier on purpose. The Risk domain's two items ARE the tier record, so the
          tier has to be on screen before the package that cites it. */}
      <UseCaseEvidencePanel useCaseId={useCaseId} />

      {/* ── what the promotion POLICY decided, and what enforcing it would have cost ──
          Placed after the evidence package deliberately: the package is what a gate reads,
          so a reader should see the inputs before the verdicts computed from them.

          The policy is ADVISORY - nothing below was enforced - so this panel's job is to
          show what refusals WOULD have happened before anyone enables them. `gate` is the
          SAME object the transition control above uses, so the page pays one identity read;
          the whole object travels rather than `gate.allowed`, because the blocker sentence
          is the only thing that tells a read-only user why the control is dead, and
          `role-unknown` (the identity read failed) is a third state a boolean would lose. */}
      <UseCasePromotionDecisionsPanel useCaseId={useCaseId} gate={gate} />

      {/* ── history ── */}
      <div className={`${CARD} p-4`}>
        <div className="text-sm font-semibold text-slate-900 mb-2">Stage history</div>
        {!lifecycle?.history.length ? (
          <div className="text-[11px] text-slate-600">
            No stage history. This is the only source of time-in-stage, so cycle time is not
            computable for this use case until it has entries — and a plausible average in
            its place would be a fabricated measurement.
          </div>
        ) : (
          <ol className="space-y-2">
            {[...lifecycle.history].reverse().map((h, i) => (
              <li key={`${h.stage}-${h.at}-${i}`} className="flex items-start gap-2.5 text-xs">
                <Icon name="check-circle" className="w-3.5 h-3.5 mt-0.5 text-emerald-500 shrink-0" />
                <div>
                  <span className="font-medium text-slate-800">
                    {h.from_stage ? `${h.from_stage} → ${h.stage}` : `Entered at ${h.stage}`}
                  </span>
                  <span className="text-slate-400 ml-2">{new Date(h.at).toLocaleString()}</span>
                  <div className="text-[10px] text-slate-500">
                    by {h.actor}
                    {h.reason ? ` · ${h.reason}` : ''}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>

      {/* ── joins ── */}
      <div className="grid grid-cols-2 gap-4">
        <div className={`${CARD} p-4`}>
          <div className="text-sm font-semibold text-slate-900 mb-2">Built for this use case</div>
          <div className="text-2xl font-semibold text-slate-900 tabular-nums">
            {detail.build.agent_count}
            {!detail.build.coverage.complete && <span className="text-base text-amber-600">+</span>}
          </div>
          <div className="text-[10px] text-slate-500 mb-2">
            agents, by the <code className="bg-slate-100 px-1 rounded">ava:use-case-id</code> resource tag
            {!detail.build.coverage.complete && ' — a floor, not a total'}
          </div>
          {detail.build.agent_names.length > 0 && (
            <ul className="text-[11px] text-slate-700 space-y-0.5 mb-2">
              {detail.build.agent_names.map(n => (
                <li key={n} className="font-mono truncate" title={n}>{n}</li>
              ))}
            </ul>
          )}
          {detail.build.coverage.note && (
            <div className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
              {detail.build.coverage.note}
            </div>
          )}
          <div className="text-[10px] text-slate-500 mt-2 border-t border-slate-100 pt-2">
            <span className="font-medium">{detail.build.deployments.entity}:</span>{' '}
            {detail.build.deployments.reason}
          </div>
        </div>

        <div className={`${CARD} p-4`}>
          <div className="text-sm font-semibold text-slate-900 mb-2">Planned for this use case</div>
          <dl className="text-xs space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Business owner</dt>
              <dd className="text-slate-800">{detail.plan.business_owner || '—'}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Technical owner</dt>
              <dd className="text-slate-800">{detail.plan.technical_owner || '—'}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Business cases</dt>
              <dd className="text-slate-800">{detail.plan.business_case_count}</dd>
            </div>
          </dl>
          {detail.note && (
            <div className="text-[10px] text-slate-500 mt-2 border-t border-slate-100 pt-2">
              {detail.note}
            </div>
          )}
          <div className="text-[10px] text-slate-500 mt-2 border-t border-slate-100 pt-2 space-y-1">
            <div className="font-medium text-slate-600">Not scoped to a use case:</div>
            {detail.plan.out_of_scope.map(o => (
              <div key={o.entity}>
                <span className="font-medium">{o.entity}</span> — {o.reason}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="text-[10px] text-slate-500">{detail.finops_hint}</div>
    </div>
  );
}

/**
 * Entry stages offered when a use case has NO lifecycle record yet.
 *
 * Every stage is a legal entry point server-side - deliberately, so an already-deployed use
 * case can be governed at Deployed rather than walked through eleven transitions that never
 * happened. This list is the full axis for that one case only; once a record exists, the
 * options come from the server's `legal_next_stages` and this is never used again.
 */
const ALL_ENTRY_STAGES: LifecycleStage[] = [
  'Ideation', 'Prototype', 'Prove Value',
  'Submitted', 'Risk Assessed', 'Threat Modeled', 'Evaluated',
  'Reviewed', 'Approved', 'Onboarding', 'Deployed', 'Revalidated',
  'Suspended', 'Decommissioned',
];

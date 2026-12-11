/**
 * ModelDenyPlanPanel — what a model-governance IAM Deny WOULD do, and what it would cost.
 *
 * Reads `GET /api/v1/govern/enforcement/model-deny-plan`, which had ZERO consumers in
 * `frontend/src` until this file — no component, no client wrapper. Every sentence, verdict
 * and tone comes from `modelDenyPlanDerive.ts`, where it is assertable over a value; this
 * file decides nothing and renders zero paragraph tags.
 *
 * ## THREE DELIBERATE PROPERTIES OF THIS SURFACE
 *
 *   1. NO FETCH ON MOUNT. Measured 2026-11-05: 3.65s then 3.95s back to back, so there is
 *      no server-side cache and every call re-runs a 720h Logs Insights query that bills
 *      per GB scanned. A panel that fetched on arrival would bill a query every time
 *      somebody opened the Enforce section.
 *   2. THE RULE SELECTOR DOES NOT REFETCH. Changing it marks the plan on screen as built
 *      for a DIFFERENT rule and leaves it there until the reader asks again. The headline
 *      reads `plan.rule` — the rule the backend actually applied — never the local
 *      selection, so the control and the document can never disagree silently.
 *   3. THE APPLY CONTROL IS MOUNTED AT THE BOTTOM, and `APPLY_ARM_CLAIM` says what it is in
 *      one place. CORRECTED 2026-11-11: this item used to read "NO APPLY CONTROL, and
 *      `NO_APPLY_PATH` says why in one place. It is not a disabled button or an
 *      `apply=false` default: the backend's `apply_plan` raises `NotImplementedError` and
 *      there is no apply parameter to pass." That was contradicted by THIS FILE — it
 *      mounts `<ModelDenyApplyArm />` at the end of the plan branch, and has since the arm
 *      shipped. There is still no apply QUERY PARAMETER, which was always the real point:
 *      the write is a POST, so it cannot be reached by editing a URL.
 *
 * Mounted by `ModelManagement.tsx` in the Enforce section. Takes no required props.
 * Gated by src/tests/test_model_deny_plan_derive.test.ts (values + this file's source).
 */

import { useCallback, useMemo, useState } from 'react';

import {
  governEnforcementApi,
  type AwsAffectedPrincipal,
  type AwsModelDenyPlanResponse,
  type ModelDenyRule,
} from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import ModelDenyApplyArm from './ModelDenyApplyArm';
import {
  NOT_MEASURED,
  APPLY_ARM_CLAIM,
  RULE_OPTIONS,
  TONE_CLASS,
  applyReadiness,
  attachmentClaim,
  attributionClaim,
  completenessClaim,
  disclosures,
  documentSummary,
  exclusionGroups,
  modelFacts,
  principalPartition,
  productionBlastRadius,
  undecidableFact,
  unreachableCount,
} from './modelDenyPlanDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-4 shadow-sm';
const CHIP = 'inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border';

function ruleLabel(id: string): string {
  return RULE_OPTIONS.find(r => r.id === id)?.label ?? id;
}

export default function ModelDenyPlanPanel() {
  const [selected, setSelected] = useState<ModelDenyRule>('gate_verdict_fail');
  const [plan, setPlan] = useState<AwsModelDenyPlanResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const build = useCallback((rule: ModelDenyRule) => {
    setLoading(true);
    setError(null);
    governEnforcementApi
      .modelDenyPlan(rule)
      .then(setPlan)
      .catch(e => setError(e instanceof Error ? e.message : 'The plan read did not answer'))
      .finally(() => setLoading(false));
  }, []);

  /** The plan on screen was built for whichever rule the BACKEND applied, not this select. */
  const stale = !!plan && plan.rule !== selected;

  const derived = useMemo(() => {
    if (!plan) return null;
    return {
      attachment: attachmentClaim(plan),
      blast: productionBlastRadius(plan),
      facts: modelFacts(plan),
      judged: undecidableFact(plan),
      attribution: attributionClaim(plan),
      principals: principalPartition(plan),
      exclusions: exclusionGroups(plan),
      unreachable: unreachableCount(plan),
      completeness: completenessClaim(plan),
      doc: documentSummary(plan),
      readiness: applyReadiness(plan),
      notes: disclosures(plan),
    };
  }, [plan]);

  return (
    <div className="space-y-4">
      <div className={CARD}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Icon name="document-text" className="w-4 h-4 text-slate-500" />
              What a deny would cover
            </h4>
            <span
              className="text-xs text-slate-500 cursor-help"
              title="Builds the exact IAM policy document a preventive control would attach, the models it would deny and the roles it would reach. It attaches nothing. Each build re-runs a 720h invocation-log query and a paginated role enumeration, measured at about 4 seconds, so it runs when you ask rather than on arrival."
            >
              Built on request, because each build re-reads the account
            </span>
          </div>
          {loading ? (
            <PendingDataBadge api="govern/enforcement/model-deny-plan" />
          ) : plan ? (
            <LiveDataBadge live={plan.live} source={plan.source} detail={plan.note ?? plan.source} />
          ) : null}
        </div>

        <div className="mt-3 flex items-end gap-2 flex-wrap">
          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wide font-medium text-slate-500">
              Which models to deny
            </span>
            <select
              value={selected}
              onChange={e => setSelected(e.target.value as ModelDenyRule)}
              className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-800 min-w-[16rem]"
              title={RULE_OPTIONS.find(r => r.id === selected)?.hint}
            >
              {RULE_OPTIONS.map(r => (
                <option key={r.id} value={r.id} title={r.hint}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <button
            onClick={() => build(selected)}
            disabled={loading}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 text-white text-xs font-medium rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors"
          >
            <Icon name="play" className="w-3.5 h-3.5" />
            {loading ? 'Reading the account' : plan ? 'Build it again' : 'Build the plan'}
          </button>
          {/* CLAMPED, NOT SLICED. A `.slice(0, 96)` here rendered "...for. A mode" - a
              sentence cut mid-word, which reads as a broken string rather than as
              deliberate truncation. `line-clamp` shortens what is DRAWN and leaves the
              string whole, which is the same rule this module applies to data: shrink what
              you render, never what the value holds. */}
          <span
            className="text-[11px] text-slate-500 cursor-help line-clamp-2 max-w-sm"
            title={RULE_OPTIONS.find(r => r.id === selected)?.hint}
          >
            {RULE_OPTIONS.find(r => r.id === selected)?.hint}
          </span>
        </div>

        {error ? (
          <div className="mt-3 rounded-lg border border-slate-300 border-dashed bg-slate-50 px-3 py-2 text-xs text-slate-700">
            <span className="font-medium">The plan was not built.</span> {error}
          </div>
        ) : null}

        {stale ? (
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <span className="font-medium">Everything below was built for a different choice</span>
            {' — '}
            {ruleLabel(plan!.rule)}. Build it again to see {ruleLabel(selected)}.
          </div>
        ) : null}
      </div>

      {plan && derived ? (
        <>
          <div className={`rounded-xl border-2 p-4 ${derived.attachment.tone === 'critical' ? 'border-rose-300 bg-rose-50' : 'border-slate-300 border-dashed bg-slate-50'}`}>
            <div className="flex items-start gap-3">
              <Icon
                name={derived.attachment.kind === 'contract_conflict' ? 'exclamation-triangle' : 'information-circle'}
                className={`w-5 h-5 mt-0.5 shrink-0 ${derived.attachment.kind === 'contract_conflict' ? 'text-rose-600' : 'text-slate-500'}`}
              />
              <div className="min-w-0">
                <div className="text-sm font-semibold text-slate-900">{derived.attachment.headline}</div>
                <div className="text-xs text-slate-700 mt-1 leading-snug">{derived.attachment.detail}</div>
                <div className="text-[11px] text-slate-600 mt-2 leading-snug">
                  <span className="font-medium">{APPLY_ARM_CLAIM.headline}.</span>{' '}
                  {APPLY_ARM_CLAIM.detail}
                </div>
              </div>
            </div>
          </div>

          <div className={`rounded-xl border-2 p-4 ${TONE_CLASS[derived.blast.tone]}`}>
            <div className="flex items-start gap-3">
              <span className="text-2xl font-semibold tabular-nums shrink-0">{derived.blast.value}</span>
              <div className="min-w-0">
                <div className="text-sm font-semibold">{derived.blast.headline}</div>
                <div className="text-xs mt-1 leading-snug">{derived.blast.detail}</div>
              </div>
            </div>
          </div>

          <div className={CARD}>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <h4 className="text-sm font-semibold text-slate-900">
                Built for: {ruleLabel(plan.rule)}
              </h4>
              <span
                className={`${CHIP} ${TONE_CLASS[derived.judged.tone]} cursor-help max-w-xs`}
                title={derived.judged.headline}
              >
                <span className="line-clamp-1">{derived.judged.headline}</span>
              </span>
            </div>
            {/* Every tile's VALUE and TONE come from `modelFacts`, which is where the
                liveness decision belongs — it is pure and a gate drives it over real
                payloads. Until 2026-11-20 two of these four were array lengths, so a
                degrade painted `0` emerald here; see that function's docblock. */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 mt-3">
              {derived.facts.map(f => (
                <div key={f.label} className={`rounded-lg border px-3 py-2 cursor-help ${TONE_CLASS[f.tone]}`} title={f.tip}>
                  <div className="text-lg font-semibold tabular-nums">{f.value}</div>
                  <div className="text-[10px] uppercase tracking-wide font-medium opacity-80">{f.label}</div>
                </div>
              ))}
            </div>
            {/* UNCLAMPED, AND BELOW THE TILES IT QUALIFIES. The chip above carries the same
                sentence but is `line-clamp-1 max-w-xs`, so the words that matter most —
                "the model read failed" — could be the ones cut off. A caveat a reader has
                to hover to finish is not a caveat when it is the only thing standing
                between them and four numbers. Rendered only on the unmeasured arm. */}
            {derived.judged.kind === 'nothing_measured' && (
              <div className="mt-2 rounded-lg border border-slate-300 border-dashed bg-slate-50 px-3 py-2 text-[11px] text-slate-700 leading-snug">
                <span className="font-medium">{derived.judged.headline}.</span>{' '}
                The four figures above are dashes rather than zeros: the model inventory read
                did not answer, so the deny set is unknown rather than empty.
              </div>
            )}
            <div className="mt-2 text-[11px] text-slate-600 cursor-help" title={derived.attribution.headline}>
              {derived.attribution.headline}
            </div>
            {plan.undenyable.length > 0 ? (
              <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                <span className="font-medium">{plan.undenyable.length} selected models are not covered by the document</span>
                {' — '}
                <span className="cursor-help" title={plan.undenyable.join(', ')}>
                  they cannot be named as a model ARN, so a deny would not stop them
                </span>
              </div>
            ) : null}
          </div>

          {plan.models_denied.length > 0 ? (
            <div className={CARD}>
              <details>
                <summary className="text-sm font-semibold text-slate-900 cursor-pointer">
                  The {plan.models_denied.length} models and the evidence that selected each
                </summary>
                <div className="overflow-x-auto mt-3">
                  <table className="min-w-full text-xs">
                    <thead>
                      <tr className="text-left text-slate-500 border-b border-slate-200">
                        <th className="py-1.5 pr-3 font-medium">Model</th>
                        <th className="py-1.5 pr-3 font-medium">Why</th>
                        <th className="py-1.5 pr-3 font-medium">Gate</th>
                        <th className="py-1.5 pr-3 font-medium">Approved</th>
                        <th className="py-1.5 pr-3 font-medium">Called</th>
                        <th className="py-1.5 font-medium">Covered</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.models_denied.map(m => (
                        <tr key={m.model_id} className="border-b border-slate-100 last:border-0">
                          <td className="py-1.5 pr-3 font-mono text-[11px] text-slate-800">{m.model_id}</td>
                          <td className="py-1.5 pr-3 text-slate-700">
                            <span
                              className={m.retirement_status_unknown ? 'cursor-help underline decoration-dotted' : undefined}
                              title={m.retirement_status_unknown
                                ? 'The decision store did not answer for this model, so whether it was already retired is unknown and this reason may be the wrong one.'
                                : m.reason}
                            >
                              {m.reason}
                            </span>
                          </td>
                          <td className="py-1.5 pr-3 text-slate-600">{m.gate_verdict ?? NOT_MEASURED}</td>
                          <td className="py-1.5 pr-3 text-slate-600">
                            {m.approved === null ? NOT_MEASURED : m.approved ? 'yes' : 'no'}
                          </td>
                          <td className="py-1.5 pr-3">
                            {m.in_use === null ? (
                              <span className="text-slate-500">{NOT_MEASURED}</span>
                            ) : m.denied_in_production ? (
                              <span className="text-rose-700 font-medium">serving traffic</span>
                            ) : (
                              <span className="text-slate-600">no</span>
                            )}
                          </td>
                          <td className="py-1.5">
                            {m.resource_arn ? (
                              <span className="text-slate-600 cursor-help" title={m.resource_arn}>yes</span>
                            ) : (
                              <span className="text-amber-700 font-medium">no ARN</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </div>
          ) : null}

          <div className={CARD}>
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <h4 className="text-sm font-semibold text-slate-900">{derived.principals.headline}</h4>
              <span className={`${CHIP} ${TONE_CLASS[derived.completeness.tone]} cursor-help`} title={derived.completeness.headline}>
                <Icon name="exclamation-triangle" className="w-3 h-3" />
                A floor, not a complete list
              </span>
            </div>
            <div className="text-xs text-slate-700 mt-1 leading-snug">{derived.principals.detail}</div>
            {derived.unreachable !== null ? (
              <div
                className="mt-2 text-[11px] text-slate-700 cursor-help"
                title="Measured against the role patterns the write grant declares. A role outside it could not be written to by this deployment even with an approval in hand, so it is the set enforcement cannot reach today."
              >
                <span className="font-medium">{derived.unreachable}</span> of the discovered roles
                could not be written to by this deployment at all
              </div>
            ) : null}
            {derived.principals.inPlan.length > 0 ? (
              <div className="mt-3">
                <div className="text-[10px] uppercase tracking-wide font-medium text-slate-500 mb-1">
                  Would be written to
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {derived.principals.inPlan.map(p => (
                    <PrincipalChip key={p.role} principal={p} />
                  ))}
                </div>
              </div>
            ) : null}
            {derived.exclusions.length > 0 ? (
              <details className="mt-3">
                <summary className="text-xs font-medium text-slate-700 cursor-pointer">
                  {derived.principals.excluded.length} discovered and left out, by reason
                </summary>
                <div className="mt-2 space-y-2">
                  {derived.exclusions.map(g => (
                    <div key={g.reason} className="text-[11px] text-slate-700">
                      <span className="font-medium tabular-nums">{g.count}</span> — {g.label}
                    </div>
                  ))}
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {derived.principals.excluded.map(p => (
                      <PrincipalChip key={p.role} principal={p} />
                    ))}
                  </div>
                </div>
              </details>
            ) : null}
          </div>

          <div className={CARD}>
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <Icon name="document-text" className="w-4 h-4 text-slate-500" />
                {derived.doc.name}
              </h4>
              <span className={`${CHIP} border-slate-200 bg-white text-slate-600 cursor-help`} title={plan.policy_document_note}>
                {derived.doc.headline}
              </span>
            </div>
            {derived.doc.json ? (
              <details className="mt-3">
                <summary className="text-xs font-medium text-slate-700 cursor-pointer">
                  Show the literal bytes
                </summary>
                <pre className="mt-2 text-[10px] bg-slate-900 text-slate-100 rounded-lg p-3 overflow-x-auto max-h-80 overflow-y-auto">
                  {derived.doc.json}
                </pre>
              </details>
            ) : null}
            <div className={`mt-3 rounded-lg border px-3 py-2 text-[11px] ${TONE_CLASS[derived.readiness.tone]}`}>
              <div className="font-medium">{derived.readiness.headline}</div>
              {derived.readiness.reasons.length > 0 ? (
                <ul className="mt-1.5 space-y-1 list-disc list-inside">
                  {derived.readiness.reasons.map(r => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>

          <div className={CARD}>
            <details>
              <summary className="text-sm font-semibold text-slate-900 cursor-pointer">
                What a deny must never block, and how all of this was measured
              </summary>
              <div className="mt-3 space-y-2">
                {plan.never_block.map(n => (
                  <div key={n} className="text-[11px] text-slate-700 leading-snug">
                    <Icon name="shield-check" className="w-3 h-3 inline mr-1 text-emerald-600" />
                    {n}
                  </div>
                ))}
                {derived.notes.map(d => (
                  <div key={d.label} className="text-[11px] text-slate-600 leading-snug">
                    <span className="font-medium text-slate-700">{d.label}:</span> {d.text}
                  </div>
                ))}
              </div>
            </details>
          </div>

          {/* ══════════════ THE APPLY ARM ══════════════
              MOUNTED ONLY ONCE A PLAN EXISTS, deliberately. The estimate keys off the
              plan's idempotency key, and offering an "estimate the write" control before
              anything has been planned would invite a reader to ask whether a blast radius
              they have not seen could be written. It also keeps the expensive read off the
              arrival path: this panel is already click-to-fetch for cost reasons, and the
              estimate is more expensive than the plan.

              IT IS PASSED THE SELECTED RULE, not the plan object. The server recomputes the
              plan from the rule and compares its own key against the one submitted, so
              handing the arm a plan to trust would defeat the staleness check that is the
              whole purpose of the key. */}
          <ModelDenyApplyArm rule={selected} />
        </>
      ) : null}
    </div>
  );
}

/**
 * One role, with its class, its reach and the reason it is in or out — all in the tooltip.
 *
 * `within_write_grant` is rendered as a visible mark rather than only a tooltip, because it
 * is a capability fact: a role this deployment cannot write to is not a role an approval
 * could unlock.
 */
function PrincipalChip({ principal }: { principal: AwsAffectedPrincipal }) {
  const tone = principal.in_plan
    ? 'border-amber-200 bg-amber-50 text-amber-800'
    : 'border-slate-200 bg-slate-50 text-slate-600';
  const tip = [
    `Class: ${principal.role_class}`,
    `Found by: ${principal.discovered_via}`,
    principal.within_write_grant
      ? 'This deployment could write a policy to it.'
      : 'This deployment could NOT write a policy to it, with or without an approval.',
    principal.exclusion_detail ?? '',
    principal.models.length > 0 ? `Observed calling: ${principal.models.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <span className={`${CHIP} ${tone} cursor-help font-mono text-[10px]`} title={tip}>
      {!principal.within_write_grant ? <Icon name="lock-closed" className="w-3 h-3" /> : null}
      {principal.role}
    </span>
  );
}

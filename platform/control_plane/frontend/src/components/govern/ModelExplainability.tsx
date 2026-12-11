/**
 * ModelExplainability — "Explainability" tab for Model Management.
 *
 * THREE sections, model-scoped:
 *   1. Feature Attribution — EXACT Shapley values, MEASURED. Plus the live Clarify job
 *      list, and one badged fixture (quality dimensions).
 *   2. Drift Explainability (root-cause drivers; links to Monitoring for trends). Fixture,
 *      and specifically SEEDED PRNG output — see the badge on DriftSection.
 *   3. Decision Audit Trail (per-decision record; no integrity attestation — the
 *      rows carry an opaque record id, not a digest. See AuditSection.)
 *
 * Bias & fairness has its own first-class tab (see BiasFairness.tsx).
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * 2026-11-16: THE ATTRIBUTIONS ARE MEASURED NOW, AND FIVE BLOCKS WERE DELETED
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * THIS FILE'S OWN DOCBLOCK USED TO SAY, correctly at the time:
 *
 *     "ONE read on this surface is measured: `ClarifyJobsPanel` fetches SageMaker Clarify
 *      processing jobs ... EVERYTHING ELSE on all five sections is a fixture out of
 *      `explainData.ts`"
 *
 * Two reads are measured now. `FeatureAttributionPanel` calls
 * `GET /govern/sagemaker/feature-attribution`, which returns EXACT Shapley values computed
 * from real `InvokeEndpoint` calls against a live endpoint — 2^4 = 16 of them per explained
 * instance, billed and CloudTrail-logged, which is why it is fetched ONCE on mount and
 * never polled.
 *
 * WHY THAT ROUTE EXISTS INSTEAD OF A CLARIFY JOB, because the obvious fix is unavailable:
 * `create_processing_job` with the Clarify image returns `ValidationException: SageMaker
 * Clarify processing is in maintenance mode and is not available to new customers`. A valid
 * `analysis_config.json` has sat unused in S3 since 2026-09-01 with an empty results prefix
 * beside it — whoever prepared that job hit the same wall, which is the real reason the
 * attributions on this surface were invented. The route is AWS's own documented replacement
 * (`clarify-availability-change`, "Replacing model explainability").
 *
 * FIVE BLOCKS WERE DELETED RATHER THAN RE-BADGED. Each had no data source and no path to
 * one, and a badge on an invented number is weaker than not rendering it:
 *
 *   LIME weights          no AWS service emits LIME; Clarify never did either
 *   Anchor rules          nothing produces Anchor rules for a model
 *   Counterfactuals       nothing runs a what-if against a decision boundary
 *   Adverse-action notice an invented applicant beside a real bureau's real address and
 *                         phone, in the shape of an issued ECOA consumer record
 *   Explained prediction  a fabricated prompt AND a fabricated completion. REPLACED, not
 *                         merely deleted: the explained instance, `f(baseline)` and `f(x)`
 *                         now come off the measured response.
 *
 * The SHAP / LIME / Anchor method strip went with them — there is one attribution method
 * on this surface now and it is the measured one, so a three-button chooser would be
 * offering a choice between one real thing and two deleted ones.
 *
 * THREE RESPONSE FIELDS MUST REACH THE SCREEN AND ARE GATED INDIVIDUALLY:
 *   `efficiency_gap`   the Shapley efficiency axiom requires `sum(phi) == f(x) -
 *                      f(baseline)`. There is no sampling here, so a non-zero gap means the
 *                      computation is WRONG rather than imprecise. Rendering it is what
 *                      makes the card self-verifying instead of merely plausible.
 *                      MEASURED 1.11e-16 on this endpoint, which is ONE double-precision
 *                      epsilon (2^-53) from summing four doubles — hence
 *                      `EFFICIENCY_TOLERANCE` rather than a `=== 0` test. A hard
 *                      zero-compare would have painted a correct computation red.
 *   `baseline`         phi is defined relative to a reference point and every attribution
 *                      changes with it, so the baseline renders beside each value.
 *   `dataset_caveat`   the attributions are real and the model's FEATURES are synthetic.
 *                      Different claims; the first is easy to present as the second. It
 *                      renders as a visible amber block, never as a `title=`.
 *
 * And `live: false` renders UNMEASURED. The route's refusal arms return an EMPTY
 * attribution list, not zeroes, because a flat set of zero attributions reads as "no
 * feature mattered" — a finding the data does not support. Note the distinction: an
 * INDIVIDUAL measured phi of exactly 0.0 is real and does render (f4 is one).
 *
 * ── HOW MUCH OF THIS SURFACE IS PROSE, and where the sentences went ───────────────────
 * REDUCED 2026-11-09 from 7 rendered paragraphs to 0, against the user's complaint that
 * this module had become wordy (recorded in src/tests/test_model_prose_density.test.ts).
 * Nothing was deleted — the house technique is **shrink what you RENDER, never what the
 * derive RETURNS** — so each sentence moved to the element it qualifies:
 *
 * SUPERSEDED IN PART 2026-11-15. One of those moves went one step too far, and the reason
 * given for it was true in only ONE of the Clarify panel's three states. The scope of the
 * live read is RENDERED again — see "WHAT THE LIVE BADGE SCOPES" at the bottom of this
 * block. The line superseded is "the Clarify method footer -> `title=` ..." in the list
 * immediately below; it is kept, not deleted, because its argument was right about the
 * state it was measured in and the correction is only legible beside it.
 *
 *   the five-section enumeration   -> `title=` on the "Explainability" heading. It was a
 *                                     restatement of the sub-nav strip directly below it.
 *   the Clarify method footer      -> `title=` on the Clarify panel heading. It was the
 *                                     THIRD copy of that statement on one card: the badge
 *                                     tooltip and the empty state both already say it.
 *   SHAP base -> final             -> a `span` on one row with the finding below. A measured
 *                                     number was never body copy.
 *   Clarify is in maintenance mode -> an amber `cursor-help` chip that KEEPS THE FINDING ON
 *                                     SCREEN ("Clarify in maintenance mode — values
 *                                     illustrative") with the full statement on hover. A
 *                                     degraded-capability sentence is a finding, not
 *                                     reference material, so it is not hover-only.
 *   LIME confidence, Anchor
 *   precision/coverage, the
 *   notice's instrument and date   -> `div`s. All four are numbers or metadata.
 *
 * FOUR THINGS WERE ALREADY `div`s AND STAY RENDERED, unchanged: the Clarify empty state
 * (the entire content of its container, with nothing for a tooltip to hang off), the LIME
 * interpretation, the drift summary, and BOTH footers of the Decision Audit Trail — the
 * second of which is the statement that this view makes no integrity claim. Hiding that
 * behind a hover would be the most misleading edit possible on this file.
 * (The LIME interpretation is gone with the LIME block, 2026-11-16. The other three stand.)
 *
 * ── WHAT THE LIVE BADGES SCOPE, and why a `title=` could not carry it ──────────────────
 * CORRECTED 2026-11-16: there are TWO measured reads, not one. The paragraph that stood
 * here said "ONE read on this surface is measured: `ClarifyJobsPanel` ... EVERYTHING ELSE
 * on all five sections is a fixture out of `explainData.ts`". `FeatureAttributionPanel` is
 * the second, and it is the one a reader came to this tab for.
 *
 * WHAT IS STILL A FIXTURE: the quality-dimension scores, the drift section and the audit
 * section — and two of those are not even static fixtures but SEEDED PRNG OUTPUT:
 * `buildDrift` computes each feature's PSI as `0.12 + seeded(...) * 0.2`, and
 * `buildDecisions` the audit rows. So the drift section renders an invented number beside a
 * real significance threshold ("> 0.25 significant"), which is now the most
 * measurement-like unmeasured thing in the file.
 *
 * The Clarify badge used to sit at the TOP of the attribution section, directly above an
 * explained prediction, a SHAP chart, a LIME weight list and an Anchor rule set, none of
 * which it covered. The scope statement was hover-only on the panel heading, and a `title=`
 * cannot carry it for three reasons, in increasing order of how much they matter:
 *
 *   1. A reader scrolled down to a bar chart does not hover a heading three blocks up.
 *   2. The statement was only ever VISIBLE in the panel's EMPTY state. That is the state it
 *      was measured in, which is why moving it to a tooltip looked free — but as soon as
 *      the account HAS Clarify jobs the table replaces the empty state and the only
 *      scoping on screen disappears. The customer most likely to read the attributions as
 *      real is exactly the one running Clarify.
 *   3. Scoping a live badge is a FINDING about what is and is not measured, not reference
 *      material, so it follows the same rule as the maintenance-mode chip below and the
 *      audit trail's no-integrity-claim footer: it stays on screen.
 *
 * So the scope line is unconditional (it renders over the loading, empty AND table states),
 * and every fixture-backed block carries its OWN `MockDataBadge scope="illustrative"` at
 * its own heading — the point of reading. `integration=` on each names what would have to
 * be wired for that block to become measured, which is the actionable half.
 *
 * THE SCOPE LINE'S TEXT ALSO HAD TO CHANGE, AND THAT IS THE SHARPEST LESSON HERE. It read
 * "Every feature attribution below it — the explained prediction, SHAP, LIME and Anchor —
 * is illustrative". Correct when written; FALSE the moment the Shapley read landed. It no
 * longer uses a POSITIONAL word either ("below it"), because the blocks were reordered in
 * the same change and a positional claim rots silently when they are.
 *
 * Enforced by src/tests/test_model_explainability_seeded_marking.test.ts, whose population
 * is DERIVED three independent ways (the `Section` union, the `SECTIONS` strip, and the
 * `section ===` render guards must agree) so a fourth section cannot be added unbadged.
 */

import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from './icons';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell,
} from 'recharts';
import { tooltipStyle } from './mockData';
import {
  MODEL_EXPLAINABILITY, EXPLAIN_MODELS,
  type QualityDimension,
} from './explainData';
import {
  governSageMakerApi,
  type AwsClarifyJobsResponse,
  type FeatureAttributionResponse,
} from '../../api/client';
import { LiveDataBadge, MockDataBadge, ProvenanceBadge } from './DataSourceIndicator';

type Section = 'attribution' | 'drift' | 'audit';

const SECTIONS: { id: Section; label: string }[] = [
  { id: 'attribution', label: 'Feature Attribution' },
  { id: 'drift', label: 'Drift Drivers' },
  { id: 'audit', label: 'Decision Audit' },
];

const card = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 p-5 shadow-sm';
const heading = 'text-sm font-semibold text-slate-900';

export default function ModelExplainability({ modelId: propModelId, onNavigateTab }: { modelId?: string; onNavigateTab?: (tab: string) => void } = {}) {
  // Use the shared dossier model when provided; otherwise stand alone with a local selector.
  const [localModelId, setLocalModelId] = useState(EXPLAIN_MODELS[0].id);
  const modelId = propModelId && MODEL_EXPLAINABILITY[propModelId] ? propModelId : localModelId;
  const [section, setSection] = useState<Section>('attribution');
  const data = MODEL_EXPLAINABILITY[modelId];

  return (
    <div className="space-y-6">
      {/* Intro (model is chosen by the shared dossier pill when embedded) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {/* The section enumeration is restated by the sub-nav immediately below it, so it
              lives on the heading it qualifies rather than as body copy above it. Rewritten
              2026-11-16: it used to enumerate five sections including "adverse-action
              transparency" and "counterfactuals", both of which were deleted. */}
          <h2
            className="text-sm font-semibold text-slate-900 cursor-help underline decoration-dotted decoration-slate-300"
            title="Exact Shapley feature attribution, drift root-cause, and a per-decision audit trail — one section each, in the strip below. Bias & fairness testing has its own tab."
          >
            Explainability
          </h2>
          {/* The cross-tab link stays RENDERED: it is navigation, not reference material,
              and other surfaces document it as this module's route into Bias & Fairness. */}
          <div className="text-[11px] text-slate-500">
            Bias &amp; fairness testing has its own <Link to="/govern/models?tab=bias" className="text-blue-600 hover:text-blue-700 font-medium">tab →</Link>.
          </div>
        </div>
        {!propModelId && (
          <label className="flex items-center gap-2 text-xs text-slate-600">
            Model
            <select
              value={modelId}
              onChange={e => setLocalModelId(e.target.value)}
              className="px-3 py-1.5 border border-slate-200 rounded-lg text-sm focus:outline-none focus:border-blue-500"
            >
              {EXPLAIN_MODELS.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </label>
        )}
      </div>

      {/* Section sub-nav */}
      <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-xl overflow-x-auto" role="tablist">
        {SECTIONS.map(s => (
          <button
            key={s.id}
            role="tab"
            aria-selected={section === s.id}
            onClick={() => setSection(s.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${
              section === s.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {section === 'attribution' && <AttributionSection dimensions={data.qualityDimensions} />}
      {section === 'drift' && <DriftSection drift={data.drift} onNavigateTab={onNavigateTab} />}
      {section === 'audit' && <AuditSection decisions={data.decisions} />}
    </div>
  );
}

/* Live SageMaker Clarify explainability jobs — the job list + status is real
   (ListProcessingJobs).

   THE SECOND HALF OF THIS COMMENT WAS A PLAN THAT CANNOT BE EXECUTED. It read: "the
   SHAP / LIME / Anchor attributions below stay illustrative until Clarify SHAP output is
   parsed from S3". There will never be Clarify SHAP output in S3 on this account —
   `create_processing_job` refuses with "maintenance mode ... not available to new
   customers", which is why `clarify-results/` beside the uploaded `analysis_config.json`
   has been empty since 2026-09-01. The attributions are measured now, by
   `FeatureAttributionPanel`, via AWS's documented replacement. */
const CLARIFY_STATUS_STYLE: Record<string, string> = {
  Completed: 'bg-emerald-100 text-emerald-700',
  InProgress: 'bg-blue-100 text-blue-700',
  Failed: 'bg-rose-100 text-rose-700',
  Stopping: 'bg-amber-100 text-amber-700',
  Stopped: 'bg-slate-200 text-slate-600',
};

function ClarifyJobsPanel() {
  const [data, setData] = useState<AwsClarifyJobsResponse | null>(null);
  const [loading, setLoading] = useState(true);

  // Single graceful fetch — a failure leaves data null so the panel badges the
  // source honestly and the illustrative attributions below still render.
  useEffect(() => {
    let cancelled = false;
    governSageMakerApi.clarifyJobs()
      .then(res => { if (!cancelled) setData(res); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const live = !!data?.live;
  const jobs = data?.jobs ?? [];

  return (
    <div className={card}>
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <Icon name="beaker" className="w-4 h-4 text-orange-500" />
          {/* The panel's method footer used to print this below the table as a third copy of
              what the badge and the empty state already say. It qualifies the whole panel,
              so it is the heading's tooltip now. */}
          <h3
            className={`${heading} cursor-help underline decoration-dotted decoration-slate-300`}
            title="Job list & status are live from SageMaker Clarify (ListProcessingJobs). This account cannot CREATE a Clarify job — create_processing_job returns ValidationException: maintenance mode, not available to new customers — so the feature attributions come from AWS's documented replacement instead, on its own card with its own badge."
          >
            SageMaker Clarify explainability jobs
          </h3>
          {live
            ? <LiveDataBadge source="SageMaker" detail="ListProcessingJobs — Clarify job list & status" />
            : <MockDataBadge integration="SageMaker Clarify: ListProcessingJobs" />}
        </div>
        {live && data && (
          <div className="flex items-center gap-2 text-[10px]">
            <span className="text-slate-500">{data.total} jobs</span>
            <span className="text-emerald-600">{data.completed} done</span>
            <span className="text-blue-600">{data.in_progress} running</span>
            {data.failed > 0 && <span className="text-rose-600">{data.failed} failed</span>}
          </div>
        )}
      </div>

      {/* THE SCOPE OF THIS CARD'S LIVE BADGE, RENDERED IN EVERY STATE.
          This used to be visible only in the empty state below, with a `title=` on the
          heading as the sole scoping once the table rendered — so the account that HAS
          Clarify jobs was the one shown an unscoped `Live` pill above four blocks of
          fixtures. It is unconditional now and sits between the badge and the data it
          qualifies. A `div`, not a `<p>`: this file's prose ceiling is 0.

          REWRITTEN 2026-11-16, because the second sentence went FALSE. It said "Every
          feature attribution below it — the explained prediction, SHAP, LIME and Anchor —
          is illustrative, and each is badged at its own heading." The attributions are
          measured now and LIME and Anchor no longer exist. The replacement also drops the
          positional word "below", since the cards were reordered in the same change and a
          positional claim is the kind that rots without anything going red. */}
      <div className="text-[10px] text-slate-500 bg-slate-50/70 rounded-lg px-2.5 py-1.5 border border-slate-100 mb-3">
        The <span className="font-semibold text-slate-600">Live</span> read on this card covers the
        {' '}<span className="font-semibold text-slate-600">Clarify job list and status only</span>.
        {' '}The exact Shapley attributions are a separate measured read with their own badge; the
        {' '}quality-dimension scores are illustrative and badged at their own heading.
      </div>

      {loading ? (
        <div className="text-[11px] text-slate-400">Loading Clarify jobs…</div>
      ) : jobs.length === 0 ? (
        <div className="text-[11px] text-slate-500 bg-slate-50 rounded-lg p-3 border border-slate-100">
          {/* The scope sentence is NOT repeated here — it renders unconditionally above, and
              printing it twice on one card is the duplication the 2026-11-09 reduction was
              right to remove. What stays is the half that is specific to the empty state:
              what was read, and what to do about it. */}
          {live
            ? 'No SageMaker Clarify explainability jobs found in this account.'
            : 'SageMaker Clarify not reachable. Run a Clarify explainability job to populate live job status.'}
        </div>
      ) : (
        <div className="max-h-56 overflow-auto rounded-lg border border-slate-100">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/70">
                <th scope="col" className="text-left py-2 px-3 font-medium">Clarify job</th>
                <th scope="col" className="text-center py-2 px-3 font-medium">Status</th>
                <th scope="col" className="text-right py-2 px-3 font-medium">Created</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map(j => (
                <tr key={j.job_arn} className="border-t border-slate-100">
                  <td className="py-2 px-3 font-medium text-slate-700 truncate max-w-[220px]" title={j.job_name}>{j.job_name}</td>
                  <td className="py-2 px-3 text-center">
                    <span className={`text-[9px] font-semibold px-2 py-0.5 rounded ${CLARIFY_STATUS_STYLE[j.job_status] ?? 'bg-slate-200 text-slate-600'}`}>
                      {j.job_status}
                    </span>
                  </td>
                  <td className="py-2 px-3 text-right tabular-nums text-slate-500">
                    {j.creation_time ? new Date(j.creation_time).toLocaleDateString() : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ───────── 1. Feature Attribution ─────────
 *
 * WAS A THREE-METHOD CHOOSER OVER ONE FIXTURE (SHAP / LIME / Anchor buttons, a fabricated
 * prompt-and-completion card, a chart of four invented SHAP values, five invented LIME
 * weights and four invented Anchor rules). It is one MEASURED attribution now, plus the
 * live Clarify job list, plus one badged fixture. The method strip went with LIME and
 * Anchor: offering a choice between one real method and two deleted ones is not a choice.
 */
function AttributionSection({ dimensions }: { dimensions: Record<string, QualityDimension> }) {
  return (
    <div className="space-y-4">
      {/* ORDER IS DELIBERATE. The measured attribution is first because it is what a reader
          opened this tab for; the Clarify job list follows as the record of what this
          account tried to run and cannot. The previous order put the Clarify card first and
          its scope line said the attributions "below it" were illustrative — which is why
          that line no longer makes a positional claim. */}
      <FeatureAttributionPanel />
      <ClarifyJobsPanel />
      <QualityDimensionsCard dimensions={dimensions} />
    </div>
  );
}

/**
 * The route behind the measured attributions, rendered as the badge's source so a reader
 * can go and re-derive the numbers. Not a display string: it is the path.
 */
const ATTRIBUTION_API = '/govern/sagemaker/feature-attribution';

/**
 * The instance explained on arrival, in the endpoint's column order (f1,f2,f3,f4).
 *
 * A real high-risk point the live model scores at 0.978 against a baseline of 0.0014, so
 * the attributions are large enough to read off a chart. Pinned rather than user-chosen
 * because every change of instance costs another 16 billed endpoint invocations.
 */
const ATTRIBUTION_INSTANCE = '49,29,19,12';

/**
 * How close to zero `efficiency_gap` must be to read as EXACT.
 *
 * NOT COSMETIC, AND NOT A TOLERANCE FOR ERROR. The Shapley efficiency axiom requires
 * `sum(phi) == f(x) - f(baseline)` exactly, and there is no sampling in this computation to
 * be imprecise about — so a real gap means the computation is WRONG. But summing four
 * IEEE-754 doubles is not exact arithmetic: the live endpoint measured
 * `efficiency_gap: 1.11e-16`, which is one double-precision epsilon (2^-53). A `=== 0`
 * test would therefore have painted a provably correct computation red and told the reader
 * not to trust it. 1e-9 is seven orders of magnitude above that accumulation floor (1e-16)
 * and eight below the smallest NON-ZERO attribution this endpoint returned (0.085), so it
 * separates float noise from a real defect without being able to absorb one. The number is
 * rendered beside the gap, not hidden here.
 */
const EFFICIENCY_TOLERANCE = 1e-9;

/**
 * EXACT Shapley feature attributions, measured against a live SageMaker endpoint.
 *
 * `GET /govern/sagemaker/feature-attribution`. See this file's header for why this exists
 * instead of a Clarify job, and `services/govern_model_attribution_service.py` for the
 * ValidationException and the AWS citation.
 */
function FeatureAttributionPanel() {
  const [data, setData] = useState<FeatureAttributionResponse | null>(null);
  const [loading, setLoading] = useState(true);

  // ONE fetch on mount, deliberately never polled and never refetched on a prop change:
  // each call issues 2^n real InvokeEndpoint invocations against a live endpoint (16 for
  // this four-feature model), every one billed and CloudTrail-logged. A failure leaves
  // `data` null so the panel badges the source honestly and renders UNMEASURED.
  useEffect(() => {
    let cancelled = false;
    governSageMakerApi.featureAttribution(ATTRIBUTION_INSTANCE)
      .then(res => { if (!cancelled) setData(res); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  // THE ONLY HANDLE THE NUMBERS ARE READ THROUGH. Non-null ONLY when the payload answered
  // AND its own `live` flag is true, so no code path can render an attribution out of a
  // refusal arm. Deliberately a narrowed `const` rather than a `live` boolean: a boolean
  // leaves `data` nullable at every use site below and invites a `data!`, which is exactly
  // how a refusal arm's empty list becomes a row of zeroes on screen.
  const measured = data && data.live === true ? data : null;
  const gap = measured?.efficiency_gap;
  const gapExact = typeof gap === 'number' && Math.abs(gap) <= EFFICIENCY_TOLERANCE;
  const chartRows = (measured?.attributions ?? []).map(a => ({ name: a.feature, value: a.shap_value }));

  return (
    <div className={card}>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <Icon name="scale" className="w-4 h-4 text-blue-600" />
          <h3 className={heading}>Feature attribution — exact Shapley values</h3>
          {/* Three arms, not two: `loading && !data` is PENDING, not "not connected". The
              `source` is the route itself so the badge names where to re-derive it. */}
          <ProvenanceBadge
            loading={loading && !data}
            live={!!measured}
            source={ATTRIBUTION_API}
            detail={measured?.method}
            integration="GET /govern/sagemaker/feature-attribution — exact Shapley values over 2^n real InvokeEndpoint calls against ava-govern-fraud-endpoint. AWS's documented replacement for SageMaker Clarify, which refuses to run on this account."
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[10px]">
          {measured && (
            <span className="text-slate-500 tabular-nums" title="Real, billed, CloudTrail-logged sagemaker-runtime:InvokeEndpoint calls. 2^n per explained instance, memoised so a coalition is never priced twice.">
              {measured.endpoint_calls} real InvokeEndpoint calls
            </span>
          )}
          {/* The maintenance-mode finding STAYS ON SCREEN, as it did before this card was
              measured — but it is no longer a caveat about invented values. It is the reason
              this card exists at all. */}
          <span
            className="text-amber-700 bg-amber-50 border border-amber-200/60 rounded px-1.5 py-0.5 cursor-help underline decoration-dotted"
            title="SageMaker Clarify refuses to run here: create_processing_job with the Clarify image returns ValidationException: SageMaker Clarify processing is in maintenance mode and is not available to new customers. These attributions therefore come from AWS's own documented replacement (clarify-availability-change, 'Replacing model explainability'), computed exactly rather than via the shap library's KernelSHAP sampling."
          >
            Clarify refuses to run here — this is AWS's documented replacement
          </span>
        </div>
      </div>

      {/* THE DATASET CAVEAT, VISIBLE AND NOT A TOOLTIP.
          "SageMaker really computed this" and "this tells you about production" are
          different claims, and the first is easy to present as the second. A `title=` is
          not a substitute for a visible marker; this repo has shipped that substitution
          before. The sentence is read off the RESPONSE rather than restated here, so there
          is exactly one copy of it and it cannot drift from what the service says. It
          renders ABOVE the state branch, so there is no state in which a reader reaches the
          numbers without passing it. */}
      {data && (
        <div className="text-[10px] text-amber-800 bg-amber-50 rounded-lg px-2.5 py-1.5 border border-amber-200/60 mb-3">
          <span className="font-semibold">Real attributions, synthetic features — </span>
          {data.dataset_caveat}
        </div>
      )}

      {/* WHICH MODEL THIS EXPLAINS, AND IT IS NOT THE ONE IN THE PILL ABOVE.
          The old fixture implicitly claimed to be about the selected model, because the
          selector drove `MODEL_EXPLAINABILITY[modelId]` and the fixture came out of it.
          The measured read cannot: it explains one deployed SageMaker endpoint, named on
          the response, while the selector lists Bedrock foundation models. Leaving that
          unsaid would publish exact Shapley values for an XGBoost endpoint under a heading
          a reader has just set to "Claude Opus 4.7" — a sharper version of the same
          mistake the invented values were. The endpoint is read off `source` rather than
          hard-coded, so it cannot drift from what was actually invoked. */}
      {measured && (
        <div className="text-[10px] text-slate-600 bg-slate-50/70 rounded-lg px-2.5 py-1.5 border border-slate-100 mb-3">
          <span className="font-semibold text-slate-700">Not the model selected above. </span>
          These attributions explain{' '}
          <span className="font-mono text-slate-700">{measured.source}</span>
          {' '}— a Bedrock foundation model takes no per-feature tabular input, so there is nothing
          {' '}on it to attribute this way.
        </div>
      )}

      {loading && !data ? (
        <div className="text-[11px] text-slate-400">Computing exact Shapley values — 16 endpoint invocations…</div>
      ) : !measured ? (
        /* UNMEASURED, AND SPECIFICALLY NOT ZERO. The route's refusal arms return an EMPTY
           attribution list rather than zeroes, because a flat set of zero attributions
           reads as "no feature mattered" — a finding this data does not support. The arm
           therefore renders no numbers at all, and says so. */
        <div className="text-[11px] bg-slate-50 rounded-lg p-3 border border-slate-100 space-y-1">
          <div className="font-semibold text-slate-600">Feature attribution unmeasured — nothing was computed.</div>
          <div className="text-slate-500">{data?.note ?? 'The attribution read did not answer, so this card has no attributions to show.'}</div>
          <div className="text-slate-400">No attribution is rendered as zero. A flat set of zero values would read as &ldquo;no feature mattered&rdquo;, which is a finding this read does not support.</div>
        </div>
      ) : (
        <div className="space-y-3">
          {/* THE EXPLAINED PREDICTION, off the measured response. This card used to render a
              fabricated prompt AND a fabricated completion under this label — the sharpest
              block on the old surface, because it had the shape of a captured inference.
              Both predictions and both points are real now. */}
          <div className="flex flex-wrap items-center gap-2 bg-slate-50 rounded-lg px-2.5 py-2 border border-slate-100">
            <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Explained prediction</span>
            <span className="text-[10px] text-slate-500 tabular-nums">
              f(baseline) <span className="font-semibold text-slate-700">{measured.baseline_prediction?.toFixed(5) ?? '—'}</span>
            </span>
            <Icon name="arrow-right" className="w-3.5 h-3.5 text-slate-400" strokeWidth={2} />
            <span className="text-[10px] text-slate-500 tabular-nums">
              f(x) <span className="font-semibold text-emerald-700">{measured.instance_prediction?.toFixed(5) ?? '—'}</span>
            </span>
            <span className="ml-auto text-[10px] text-slate-400 tabular-nums">
              instance [{measured.instance.join(', ')}] vs baseline [{measured.baseline.join(', ')}]
            </span>
          </div>

          {/* THE SELF-VERIFICATION, AND THE REASON THIS CARD IS PUBLISHABLE.
              The efficiency axiom is an arithmetic identity over the SAME endpoint calls
              that produced the attributions, so unlike a sampled approximation it cannot be
              satisfied by a plausible-looking wrong answer. Fetching it and not rendering it
              would leave the reader with numbers that merely look right. */}
          <div className="flex flex-wrap items-center gap-2 bg-slate-50 rounded-lg px-2.5 py-2 border border-slate-100">
            <span className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide">Efficiency check</span>
            <span className="text-[10px] text-slate-500 tabular-nums">
              |sum(phi) &minus; (f(x) &minus; f(baseline))| ={' '}
              <span className="font-semibold text-slate-700">
                {typeof gap === 'number' ? gap.toExponential(2) : 'not reported'}
              </span>
            </span>
            {typeof gap === 'number' && (
              <span
                className={`text-[9px] font-semibold px-1.5 py-0.5 rounded cursor-help ${gapExact ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}`}
                title={gapExact
                  ? 'The Shapley efficiency axiom holds: the attributions sum to f(x) - f(baseline) within one double-precision epsilon. There is no sampling in this computation, so this is not an approximation being close enough — it is the identity holding.'
                  : 'The attributions do NOT sum to f(x) - f(baseline). There is no sampling here, so a gap this size means the computation is WRONG rather than imprecise. Do not read the attributions below as evidence.'}
              >
                {gapExact ? 'exact — axiom holds' : 'failed — the computation is wrong, not imprecise'}
              </span>
            )}
            <span className="ml-auto text-[10px] text-slate-400 tabular-nums" title="A non-zero gap means the computation is wrong rather than imprecise, so the only tolerance allowed is IEEE-754 accumulation over four addends. 1e-9 is seven orders of magnitude above that floor (1e-16 measured) and eight below the smallest non-zero attribution this endpoint returned (0.085).">
              float tolerance {EFFICIENCY_TOLERANCE.toExponential(0)}
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <ResponsiveContainer width="100%" height={190}>
              <BarChart data={chartRows} layout="vertical" margin={{ left: 5, right: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis type="number" tick={{ fill: '#94a3b8', fontSize: 9 }} />
                <YAxis dataKey="name" type="category" width={48} tick={{ fill: '#475569', fontSize: 10 }} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="value" barSize={16} radius={[0, 4, 4, 0]}>
                  {chartRows.map((r, i) => <Cell key={i} fill={r.value >= 0 ? '#10b981' : '#dc2626'} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>

            {/* THE BASELINE RENDERS IN ITS OWN COLUMN, BESIDE THE VALUE IT IS CONTRASTED
                WITH. A Shapley value is defined relative to a reference point and every
                attribution changes with it, so phi without its baseline is not a weaker
                statement — it is not a statement. */}
            <div className="overflow-auto rounded-lg border border-slate-100">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-[10px] text-slate-400 uppercase tracking-wide bg-slate-50/70">
                    <th scope="col" className="text-left py-2 px-3 font-medium">Feature</th>
                    <th scope="col" className="text-right py-2 px-3 font-medium">Value</th>
                    <th scope="col" className="text-right py-2 px-3 font-medium">Baseline</th>
                    <th scope="col" className="text-right py-2 px-3 font-medium">Shapley phi</th>
                  </tr>
                </thead>
                <tbody>
                  {measured.attributions.map(a => (
                    <tr key={a.feature} className="border-t border-slate-100">
                      <td className="py-2 px-3 font-medium text-slate-700">{a.feature}</td>
                      <td className="py-2 px-3 text-right tabular-nums text-slate-700">{a.value}</td>
                      <td className="py-2 px-3 text-right tabular-nums text-slate-500">{a.baseline_value}</td>
                      <td className={`py-2 px-3 text-right tabular-nums font-semibold ${a.shap_value > 0 ? 'text-emerald-700' : a.shap_value < 0 ? 'text-rose-700' : 'text-slate-500'}`}>
                        {a.shap_value > 0 ? '+' : ''}{a.shap_value.toFixed(6)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="text-[10px] text-slate-400 px-3 py-2 border-t border-slate-100">
                Each phi is the feature's exact marginal contribution averaged over all 16 coalitions,
                measured against the baseline in the column beside it. A phi of exactly 0.000000 is a
                measured result, not a missing one.
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * THE ONE FIXTURE LEFT IN THIS SECTION, and the reason it was not deleted with the other
 * four: unlike LIME, Anchor, the counterfactuals and the adverse-action notice, these four
 * scores HAVE a path to a measurement. An LLM-as-judge run produces exactly this shape, and
 * this module already reads live LLM quality on another tab. It is not wired here, so it is
 * badged, and its percentages were moved off emerald onto amber in the same change — the
 * measured attribution card above now owns the emerald/rose signing, and a fixture should
 * not wear the colour of a measurement standing next to one.
 */
function QualityDimensionsCard({ dimensions }: { dimensions: Record<string, QualityDimension> }) {
  return (
    <div className={card}>
      <div className="flex items-center gap-2 mb-3">
        <h3 className={heading}>Quality dimensions</h3>
        <MockDataBadge
          scope="illustrative"
          integration="Per-dimension quality scores from an LLM-judge run or a model quality report. These four scores and their explanations are a fixture (QUALITY_DIMENSIONS_FIXTURE in explainData.ts) — no endpoint on this surface returns them. Unlike the LIME, Anchor, counterfactual and adverse-action blocks deleted on 2026-11-16, this block has a path to a measurement: an LLM-as-judge evaluation."
        />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
        {Object.entries(dimensions).map(([dim, d]) => (
          <div key={dim} className="bg-slate-50 rounded-lg p-2.5 border border-slate-100">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-slate-700 capitalize">{dim.replace(/_/g, ' ')}</span>
              <span className="text-[11px] font-bold text-amber-700">{Math.round(d.score * 100)}%</span>
            </div>
            <div className="text-[9px] text-slate-500 mt-0.5">{d.explanation}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
/* ───────── 2. Drift Drivers ───────── */
function DriftSection({ drift, onNavigateTab }: { drift: typeof MODEL_EXPLAINABILITY[string]['drift']; onNavigateTab?: (tab: string) => void }) {
  const statusColor = drift.status === 'stable' ? 'text-emerald-600' : drift.status === 'drifting' ? 'text-amber-600' : 'text-rose-600';
  return (
    <div className="space-y-4">
      <div className={card}>
        <div className="flex items-center justify-between gap-3 mb-1">
          <div className="flex items-center gap-2">
            <h3 className={heading}>Drift root-cause</h3>
            {/* The worst juxtaposition in the file once the attribution badges were in: every
                PSI here is `0.12 + seeded(...) * 0.2` out of `buildDrift`, printed beside the
                real 0.25 significance threshold and a stable/drifting verdict derived from the
                same PRNG. The module DOES have a live drift read on the Monitoring tab, which
                is exactly why a reader would assume this one is live too. */}
            <MockDataBadge
              scope="illustrative"
              integration="Per-feature PSI against the training window, from a SageMaker Model Monitor data-quality job. These PSI values, their contributions and the stable/drifting verdict are generated by the seeded PRNG in explainData.ts (buildDrift) — they are invented numbers, not a drift measurement. The live drift trend lines are on the Monitoring tab."
            />
          </div>
          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${drift.status === 'stable' ? 'bg-emerald-100 text-emerald-700' : drift.status === 'drifting' ? 'bg-amber-100 text-amber-700' : 'bg-rose-100 text-rose-700'}`}>
            {drift.status}
          </span>
        </div>
        <div className="flex flex-wrap gap-4 text-[11px] text-slate-500 mb-3">
          <span>Overall PSI: <span className={`font-bold ${statusColor}`}>{drift.overallPsi.toFixed(3)}</span> <span className="text-slate-400">(&gt;0.25 significant)</span></span>
          <span>{drift.window}</span>
        </div>
        <div className="space-y-2">
          {drift.drivers.map((d, i) => (
            <div key={i} className="bg-slate-50 rounded-lg p-2.5 border border-slate-100">
              <div className="flex items-center justify-between mb-1">
                <span className="text-[11px] font-semibold text-slate-700">{d.feature}</span>
                <div className="flex items-center gap-2">
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">PSI {d.psi.toFixed(3)}</span>
                  <span className="text-[10px] text-slate-500 w-10 text-right">{Math.round(d.contribution * 100)}%</span>
                </div>
              </div>
              <div className="h-1.5 rounded-full bg-slate-200 overflow-hidden mb-1">
                <div className="h-full rounded-full bg-blue-500" style={{ width: `${d.contribution * 100}%` }} />
              </div>
              <div className="text-[9px] text-slate-500">{d.shiftDescription}</div>
            </div>
          ))}
        </div>
        <div className="text-[10px] text-slate-500 mt-3">{drift.summary}</div>
      </div>
      <div className="text-[10px] text-slate-400 px-1">
        This view explains <em>why</em> the input distribution is shifting. For drift trend lines and quality/hallucination signals over time, see{' '}
        {onNavigateTab
          ? <button onClick={() => onNavigateTab('monitoring')} className="text-blue-600 hover:text-blue-700 font-medium">Monitoring →</button>
          : <Link to="/govern/models?tab=monitoring" className="text-blue-600 hover:text-blue-700">Monitoring</Link>}.
      </div>
    </div>
  );
}

/* ───────── 3. Decision Audit ─────────
 *
 * This table makes NO integrity claim, by design. The header used to read
 * "Tamper-evident · SHA-256 integrity per record" over a per-row `sha256:…`
 * string and an INTACT/TAMPERED verdict, none of which existed: the string was
 * 12 characters of seeded PRNG output (see `buildDecisions` in explainData.ts)
 * and the verdict was `i === 3`. Same defect as the random number that was
 * labelled SHA-256 in AuditIncidents.tsx. The record id survives because it is a
 * useful opaque row label; it is never presented as a digest.
 */
function AuditSection({ decisions }: { decisions: typeof MODEL_EXPLAINABILITY[string]['decisions'] }) {
  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h3 className={heading}>Decision Audit Trail</h3>
          {/* NARROWED 2026-11-12, to stop the next reader wiring the WRONG log — which is
              what an audit of this file recommended and what I nearly did.
              `GET /govern/enforcement/decisions` is live and now carries an honest
              `decisions_measured` triple, so it LOOKS like the backing store for a table
              called "Decision Audit Trail". It is not: `EnforcementDecision` is
              AGENT-ACTION scoped (`agent_id`, `scope_level`, `action_type`, `tool`,
              `risk_tier`, `disposition`) with no model id, no explainability method and no
              use case, while these rows are per-MODEL approval decisions. There is no join
              key between the two populations, so joining them would invent a relationship
              — the same defect as a compliance view that joins on nothing.
              The badge now names the SHAPE that is missing rather than implying that any
              available decision log would do. */}
          <MockDataBadge integration="Per-model approval decisions with the explainability method that justified them. No such store exists: /govern/enforcement/decisions is agent-action scoped (no model id, no method) and /govern/models/changes records state changes, not approval rationale — neither is this population" />
        </div>
        <span className="text-[10px] text-slate-400">Seeded records · no integrity attestation</span>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-[11px] text-slate-400 uppercase tracking-wide bg-slate-50/50">
            <th scope="col" className="py-2.5 px-5 text-left font-medium">Run / Time</th>
            <th scope="col" className="py-2.5 px-3 text-left font-medium">Decision</th>
            <th scope="col" className="py-2.5 px-3 text-left font-medium">Method</th>
            <th scope="col" className="py-2.5 px-3 text-left font-medium">Use Case</th>
            <th scope="col" className="py-2.5 px-3 text-left font-medium">Inputs</th>
            <th scope="col" className="py-2.5 px-3 text-left font-medium">Actor</th>
            <th scope="col" className="py-2.5 px-5 text-left font-medium">Record id</th>
          </tr>
        </thead>
        <tbody>
          {decisions.map(d => (
            <tr key={d.runId} className="border-t border-slate-100 hover:bg-slate-50/60 transition-colors">
              <td className="py-2.5 px-5">
                <div className="font-mono text-[10px] text-slate-700">{d.runId}</div>
                <div className="text-[10px] text-slate-400">{d.timestamp.replace('T', ' ').replace('Z', '')}</div>
              </td>
              <td className="py-2.5 px-3"><span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${d.decision === 'Approved' ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}`}>{d.decision}</span></td>
              <td className="py-2.5 px-3 text-[11px] text-slate-600">{d.method}</td>
              <td className="py-2.5 px-3 text-[11px] text-slate-600">{d.useCase}</td>
              <td className="py-2.5 px-3 text-[11px] text-slate-500">{d.inputsSummary}</td>
              <td className="py-2.5 px-3 text-[11px] text-slate-500">{d.actor}</td>
              <td className="py-2.5 px-5">
                <span
                  className="font-mono text-[10px] text-slate-500"
                  title="Opaque identifier for this row. Not a digest — it is not derived from the record's contents and cannot detect a change to them."
                >
                  {d.recordId}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="px-5 py-3 text-[10px] text-slate-500 border-t border-slate-100 space-y-1">
        <div>
          Each row records the inputs summary, explanation method, actor, and timestamp for one decision — the
          content SR 11-7, ECOA, and the EU AI Act expect a decision file to hold. The record id is an opaque
          label for the row, not a digest, a signature, or a chain of custody.
        </div>
        <div className="text-slate-400">
          So nothing here can show that a record was not altered. A tamper-evident decision trail needs a
          server-side digest signed over the stored record at write time; AVA does not have that capability
          yet, so no integrity claim is made on this view. These rows are seeded illustrations, not recorded
          decisions.
        </div>
      </div>
    </div>
  );
}

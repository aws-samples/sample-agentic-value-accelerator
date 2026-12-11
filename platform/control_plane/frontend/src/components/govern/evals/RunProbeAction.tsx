/**
 * RunProbeAction — the only button in the Govern model module that spends money.
 *
 * `POST /api/v1/govern/evals/jobs` creates real Bedrock model-evaluation jobs. Bedrock
 * has no dry run: RUNNING THE EVALUATION IS THE SPEND, every dataset record is inferred
 * on the evaluated model, and for an LLM-as-a-judge metric every record is inferred AGAIN
 * on the judge once per metric — so the 150-record / 4-metric probe this surface plans is
 * 150 model inferences plus 600 judge inferences per model. There is no undo and no
 * refund. The sequence is therefore PLAN → SHOW COST → CONFIRM → APPLY, and the cost is
 * on screen before the confirmation control exists.
 *
 * THIS COMPONENT DECIDES NOTHING. Every rule — whether the total is a total, whether a
 * plan still covers the current selection, whether the role permits, whether a name
 * collision is an error — lives in `runProbeDerive.ts` and is asserted over the real
 * measured payload in `src/tests/test_run_probe_derive.test.ts`. vitest here has no
 * jsdom, so logic left in JSX would be untestable; `tsc` cannot tell a null from a zero.
 *
 * WHAT CARRIES A LIVE BADGE AND WHAT MUST NOT. The dataset S3 object, its pinned
 * VersionId, the record count and the metric names are READ from AWS and are measured.
 * Every dollar figure is an ESTIMATE built from those reads plus a 4-chars-per-token rule
 * of thumb and a PROXY for the output length (which is unknowable before the run), so it
 * carries an explicit estimate chip instead — never a Live badge.
 *
 * RBAC. The endpoint is `require_role(Role.OPERATOR)` on BOTH directions: a plan is free
 * but a VIEWER is still refused with 403. So the plan button is disabled with the reason
 * rather than offered and then rejected. A role read that FAILED is UNKNOWN and is also
 * disabled — unknown is not permission.
 *
 * PROSE: FOUR PARAGRAPHS TO ZERO, 2026-11-09, and nothing was deleted. The user's
 * complaint about this module was *"there is so much text ... it should be very clear what
 * we are trying to do"*, and the sharpest version of it applies HERE: a confirm screen that
 * scrolls is one nobody reads to the end of, so body copy on a billable surface actively
 * costs money. All four went to the places `test_model_prose_density.test.ts` prescribes —
 * the header subtitle into the `Billable & irreversible` tooltip (the plan button already
 * said all three of its facts), the unconfigured block's cost-is-not-zero sentence onto a
 * chip with its method in the tooltip and its three env vars into a collapsed `<details>`,
 * and the pre-plan state into a one-line `cursor-help` chip.
 *
 * TWO THINGS THAT MUST STAY RENDERED, and did. The backend's `note` on the unconfigured arm
 * is the measured sentence naming the missing variable, so it is a `div` rather than a
 * tooltip. And the whole of section 2b — the figure, the `Estimate` chip, the `qualifier`
 * and the `Assumptions behind this figure` list — is untouched: an estimate whose
 * assumptions are invisible gets quoted as a price. Shrink what you RENDER, never what
 * `runProbeDerive` RETURNS; that file is where every one of these sentences is gated.
 *
 * Mounted by the lead into ModelManagement.tsx. No required props.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  governEvalSubmitApi,
  governModelOnboardingApi,
  userApi,
} from '../../../api/client';
import type {
  AwsEvalJobSubmitResponse,
  AwsModelOnboardingResponse,
  AwsModelOnboardingRow,
} from '../../../api/client';
import { Icon } from '../icons';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
// The lifecycle-date derivation lives in ../loop/modelLoopDerive, where it is value-gated.
// This file's own rule is that logic does not live in JSX because vitest here has no jsdom
// — a days-remaining subtraction with a `?? 0` is exactly that kind of logic.
import { sunsetDetail } from '../loop/modelLoopDerive';
// The scope resolver and the predicate per finding. ONE module owns both, so this surface
// cannot define a second version of "in production with no evaluation" — which it did, and
// the two sets differed. See the note on the preselect below.
import { resolveScope, scopeRows } from '../onboarding/modelOnboardingDerive';
// The age of the cached read behind the scope banner's approval count.
import { ReadAgeNote, readFreshnessDetail } from '../models/ReadFreshness';
import {
  CONFIRM_PHRASE,
  COST_IS_AN_ESTIMATE,
  applyGate,
  confirmationSatisfied,
  costTotal,
  costTotalLabel,
  isNotConfigured,
  itemOutcome,
  planAssumptions,
  planGate,
  planSummary,
  pricedCoverage,
  probeStage,
  requestKey,
  toSubmitRequest,
} from './runProbeDerive';
import type { ItemOutcome, PlannedState, ProbeRequest } from './runProbeDerive';

/** The backend's own per-request cap (`plan_or_submit_jobs(max_jobs=10)`). Past it the
 *  server plans the first ten and says so; this surface says so first. */
const SERVER_MODEL_CAP = 10;

const OUTCOME_STYLE: Record<ItemOutcome, { label: string; cls: string; title: string }> = {
  // NOT red, and not called an error: a name collision means the idempotency guard
  // worked, nothing was submitted and nothing was billed. Re-planning is safe.
  'skipped-existing': {
    label: 'already exists',
    cls: 'bg-sky-50 text-sky-700 border-sky-200',
    title:
      'A job of this name already exists, so nothing was submitted and nothing was ' +
      'billed. Idempotent: re-planning is safe.',
  },
  submitted: {
    label: 'submitted',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    title: 'Created in Bedrock. This job is billing.',
  },
  failed: {
    label: 'refused',
    cls: 'bg-rose-50 text-rose-700 border-rose-200',
    title: 'Bedrock refused this job. Nothing was billed for it.',
  },
  planned: {
    label: 'would run',
    cls: 'bg-slate-50 text-slate-600 border-slate-200',
    title: 'Not submitted. This is what an apply would create.',
  },
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline gap-2 text-[11px]">
      <span className="text-slate-400 shrink-0 w-28">{label}</span>
      <span className="text-slate-700 min-w-0 break-all">{children}</span>
    </div>
  );
}

/** "not measured", never a zero. Used for every nullable figure on this surface. */
function NotMeasured({ why }: { why: string }) {
  return (
    <span className="text-slate-400 italic" title={why}>
      not measured
    </span>
  );
}

export default function RunProbeAction({ scope, onClearScope }: {
  /**
   * `?scope=` VERBATIM — the `AttentionKey` of the finding that sent the reader here.
   *
   * The overview's "2 in production with NO evaluation -> Submit an evaluation" act has
   * carried `in_use_unevaluated` since the scope model landed, and THIS SURFACE WAS
   * DROPPING IT: the act arrived, the section rendered all 134 candidates, and the reader
   * had to find the two again. Half a wire is worse than none, because the URL claims a
   * filter the screen does not apply.
   *
   * Resolved against the rows this component already reads, so it costs no extra request.
   */
  scope?: string | null;
  onClearScope?: () => void;
} = {}) {
  const [roleLevel, setRoleLevel] = useState<number | null>(null);
  const [roleRead, setRoleRead] = useState(false);
  const [rows, setRows] = useState<AwsModelOnboardingRow[] | null>(null);
  /**
   * The WHOLE onboarding response, beside `rows`, because `resolveScope` needs the measured
   * flags and not just the population.
   *
   * Synthesising a response around `rows` would mean inventing `evals_measured` /
   * `approvals_measured` / `invocations_measured` from constants — and a constant `true`
   * there makes an unmeasured scope resolve as `matched_none`, which is precisely the
   * collapse the resolver exists to prevent. Same object, one read.
   */
  const [spine, setSpine] = useState<AwsModelOnboardingResponse | null>(null);
  const [rowsLive, setRowsLive] = useState(false);
  const [rowsLoading, setRowsLoading] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);

  const [planned, setPlanned] = useState<PlannedState | null>(null);
  const [planning, setPlanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [ackUnknownCost, setAckUnknownCost] = useState(false);
  // One instant for the lifecycle tooltips, captured at mount.
  const [nowMs] = useState(() => Date.now());

  // --- role. A FAILED read leaves roleLevel null = UNKNOWN, which the gate treats as
  // "disabled with a reason", never as VIEWER (a negative finding) and never as
  // permission.
  useEffect(() => {
    let cancelled = false;
    userApi
      .getCurrentUser()
      .then(u => {
        if (!cancelled) setRoleLevel(typeof u.role_level === 'number' ? u.role_level : null);
      })
      .catch(() => {
        /* stays null: UNKNOWN */
      })
      .finally(() => {
        if (!cancelled) setRoleRead(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // --- the candidate population, from the onboarding spine (one canonical row per
  // model), so this surface does not maintain a second model list of its own.
  useEffect(() => {
    let cancelled = false;
    governModelOnboardingApi
      .get()
      .then(r => {
        if (cancelled) return;
        setRows(r.rows ?? []);
        setSpine(r);
        setRowsLive(!!r.live);
        // Preselect the actual gap: models this account INVOKES that have never been
        // evaluated.
        //
        // ROUTED THROUGH `scopeRows` SINCE 2026-11-09, AND IT WAS A THIRD COPY OF THE
        // PREDICATE. This read `row.in_use === true && !row.evaluated`, while the derive
        // that owns this finding uses `in_use === true && gate_verdict === 'not_evaluated'`
        // (`ungovernedInProduction`). Those are NOT the same set: `evaluated` and
        // `gate_verdict` are independent fields on the row, so a model the leaderboard
        // scored but whose verdict has not been read back carries `evaluated: true` with
        // `gate_verdict: 'not_evaluated'` — counted by the overview row, missed by this
        // preselect. The overview said "2 need evaluating" and this control could preselect
        // a different two.
        //
        // One predicate now, in the derive, which is also what makes the scope banner below
        // agree with the row the reader clicked.
        const gap = scopeRows('in_use_unevaluated', r.rows ?? [])
          .slice(0, SERVER_MODEL_CAP)
          .map(row => row.model_id);
        setSelected(gap);
      })
      .catch(() => {
        /* rows stays null; the picker reports the failed read rather than an empty list */
      })
      .finally(() => {
        if (!cancelled) setRowsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const request: ProbeRequest = useMemo(
    () => ({
      modelIds: selected,
      // null = use the server's configured probe dataset and metric set. Deliberately not
      // a value invented here: the dataset decides the baseline and the metric set decides
      // both the cost and whether the result is comparable to anything.
      datasetS3Uri: null,
      metricNames: [],
      judgeModelId: null,
      jobNamePrefix: 'ava-probe',
    }),
    [selected],
  );

  const stage = probeStage({ planned, currentRequest: request, planning, applying });
  const pGate = planGate(roleRead ? roleLevel : null, selected.length, planning || applying);
  const aGate = applyGate({
    planned,
    currentRequest: request,
    confirmed: confirmationSatisfied(typed),
    acknowledgedUnknownCost: ackUnknownCost,
    roleLevel: roleRead ? roleLevel : null,
    inFlight: planning || applying,
  });

  const summary = planSummary(planned?.response ?? null);
  const total = costTotal(planned?.response?.total_estimate ?? null);
  const label = costTotalLabel(total);
  const coverage = pricedCoverage(planned?.response?.total_estimate ?? null);
  const assumptions = planAssumptions(planned?.response ?? null);

  const toggle = useCallback((modelId: string) => {
    setSelected(prev =>
      prev.includes(modelId) ? prev.filter(m => m !== modelId) : [...prev, modelId],
    );
    // Changing the selection invalidates any plan: its cost no longer describes what
    // would be submitted. The gate catches this via requestKey anyway; clearing the typed
    // confirmation stops a stale "RUN AND BILL" from carrying over.
    setTyped('');
    setAckUnknownCost(false);
  }, []);

  const runPlan = useCallback(() => {
    setPlanning(true);
    setError(null);
    const key = requestKey(request);
    governEvalSubmitApi
      .plan(toSubmitRequest(request))
      .then((resp: AwsEvalJobSubmitResponse) => setPlanned({ requestKey: key, response: resp }))
      .catch(e => setError(e instanceof Error ? e.message : 'Plan failed'))
      .finally(() => setPlanning(false));
  }, [request]);

  /** THE BILLABLE CALL. Guarded by `aGate.allowed`, which requires a plan bound to this
   *  exact request, a cost the operator has seen, and the typed phrase. */
  const runApply = useCallback(() => {
    if (!aGate.allowed) return;
    setApplying(true);
    setError(null);
    const key = requestKey(request);
    governEvalSubmitApi
      .apply(toSubmitRequest(request))
      .then((resp: AwsEvalJobSubmitResponse) => setPlanned({ requestKey: key, response: resp }))
      .catch(e => setError(e instanceof Error ? e.message : 'Submit failed'))
      .finally(() => {
        setApplying(false);
        setTyped('');
      });
  }, [aGate.allowed, request]);

  /**
   * THE SCOPE, resolved against the rows this component already read.
   *
   * `resolveScope` owns every arm, including the two that matter: a scope whose underlying
   * read did not answer is `unmeasured` and NEVER an empty list, and one that genuinely
   * selects nothing is `matched_none`. Identical row counts, opposite meanings — so this
   * branches on `kind` and never on `rows.length`.
   */
  const scopeView = useMemo(() => resolveScope(scope ?? null, spine), [scope, spine]);

  const candidates = useMemo(() => {
    if (!rows) return [];
    // SCOPED ONLY ON THE `applied` ARM. Every other arm falls back to the full list on
    // purpose: an unreadable scope must not empty the chooser, because a reader who cannot
    // select a model cannot act at all. The banner says which arm fired.
    const base = scopeView.kind === 'applied' ? scopeView.rows : rows;
    // Rank the gap first: invoked-and-unevaluated, then unevaluated, then the rest.
    const score = (r: AwsModelOnboardingRow) =>
      (r.in_use === true && !r.evaluated ? 0 : r.evaluated ? 2 : 1);
    return [...base].sort(
      (a, b) => score(a) - score(b) || (b.invocations ?? 0) - (a.invocations ?? 0),
    );
  }, [rows, scopeView]);

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
            <Icon name="beaker" className="w-4 h-4 text-indigo-500" />
            Run an evaluation
            {/* THE SUBTITLE IS IN HERE NOW. It said what this creates, that a plan is
                free and that the apply is the spend — all three already stated by the
                button beside it ("Plan the run (free)" and its own tooltip), so printing
                them as body copy was paying for the same sentence twice on a surface
                whose confirm screen must not scroll. */}
            <span
              className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 cursor-help"
              title="Creates real Bedrock model-evaluation jobs against the pinned probe dataset. Bedrock has no dry run: running the evaluation IS the cost, and it cannot be undone. Plan first — a plan is free and bills nothing; the apply is the spend."
            >
              <Icon name="currency-dollar" className="w-3 h-3" />
              Billable &amp; irreversible
            </span>
          </h3>
        </div>
        {rowsLoading ? (
          <PendingDataBadge api="govern/models/onboarding" />
        ) : (
          <LiveDataBadge
            live={rowsLive}
            source="govern/models/onboarding"
            detail={readFreshnessDetail(
              'The candidates come from the model onboarding read: one canonical row per model.',
              spine?.cached_age_seconds,
            )}
          />
        )}
        {/* THE SCOPE BANNER BELOW PUBLISHES AN APPROVAL COUNT, which is why this surface
            needs the age even though its job is to pick a model: `resolveScope` renders
            "N of M models - in production with no approval", and that is the exact number a
            recorded approval was mistaken for failing to move. Silent while fresh; see
            `../models/ReadFreshness.tsx`. Guarded on `spine` because a read that did not
            answer has no age and `rowsLive` already says so. */}
        {spine && <ReadAgeNote age={spine.cached_age_seconds} />}
      </div>

      {/* ── WHY THIS LIST IS SHORT — the carried finding ─────────────────────
          Above the selector because it explains the selector. Four of the five `kind`s fall
          back to the full list, so without this a reader could not tell a scope that applied
          from one that failed to resolve — they differ by nothing visible but the count. */}
      {scopeView.headline !== null && (
        <div
          className={`rounded-lg border px-3 py-2 mb-2 text-[11px] flex items-start justify-between gap-3 ${
            scopeView.kind === 'applied'
              ? 'border-indigo-200 bg-indigo-50/70 text-indigo-900'
              : scopeView.kind === 'matched_none'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-slate-300 border-dashed bg-slate-50 text-slate-700'
          }`}
        >
          <span className="min-w-0">
            <span className="font-medium">
              {scopeView.kind === 'applied' ? 'Showing the models you clicked' : 'Showing everything'}
            </span>
            {' — '}
            {scopeView.headline}
          </span>
          {onClearScope && scopeView.kind === 'applied' && (
            <button
              type="button"
              onClick={() => onClearScope()}
              className="shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded border border-indigo-200 bg-white text-indigo-800 hover:bg-indigo-50 transition-colors"
              title="Drop the filter and choose from every model the onboarding read returned. The cost estimate and the two confirmation flags are unchanged either way - this only widens the list."
            >
              Show all {scopeView.total}
            </button>
          )}
        </div>
      )}

      {/* ── 1. SELECT ───────────────────────────────────────────────────────── */}
      <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
        <div className="flex items-center justify-between gap-2 mb-2">
          <div className="text-[11px] font-medium text-slate-700">
            Models to evaluate — one model is one job
          </div>
          <div className="text-[10px] text-slate-500 tabular-nums">
            {selected.length} selected
            {rows ? ` of ${rows.length}` : ''}
          </div>
        </div>

        {!rowsLoading && !rows ? (
          <div className="text-[11px] text-slate-600">
            <span className="font-medium">The list of models could not be read</span>, so
            there is nothing to select here. This is a failed read, not an empty estate.
          </div>
        ) : null}

        {rows ? (
          <div className="max-h-44 overflow-y-auto pr-1 space-y-0.5">
            {candidates.map(r => {
              const isGap = r.in_use === true && !r.evaluated;
              return (
                <label
                  key={r.model_id}
                  className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-white cursor-pointer"
                >
                  <input
                    type="checkbox"
                    className="shrink-0"
                    checked={selected.includes(r.model_id)}
                    onChange={() => toggle(r.model_id)}
                  />
                  <span className="text-[11px] font-mono text-slate-700 truncate flex-1">
                    {r.model_id}
                  </span>
                  {isGap ? (
                    <span
                      className="text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 shrink-0"
                      title="This account invokes this model and it has never been evaluated. Preselected because it is the gap."
                    >
                      in use, never evaluated
                    </span>
                  ) : null}
                  {r.evaluated ? (
                    <span className="text-[9px] text-slate-400 shrink-0 tabular-nums">
                      {r.eval_job_count} job(s)
                    </span>
                  ) : null}
                  {r.lifecycle && r.lifecycle.toUpperCase() !== 'ACTIVE' ? (
                    // The tooltip is the only place this badge can say anything, and it
                    // matters here more than on a read-only surface: this is the control
                    // that SPENDS money, and paying for 150 inferences plus 600 judge
                    // inferences against a model that stops serving in three weeks is a
                    // decision the operator should be able to see before clicking.
                    //
                    // It used to read `AWS end-of-life ${r.eol_date}` against a field that
                    // held `legacyTime` — the date AWS MARKED the model, 181-185 days
                    // earlier — printed as a raw ISO instant. Both dates are now named,
                    // with the countdown taken from `endOfLifeTime`, and an absent date
                    // says so instead of leaving the badge with no tooltip at all.
                    <span
                      className="text-[9px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 shrink-0"
                      title={sunsetDetail(r, nowMs)}
                    >
                      {r.lifecycle}
                    </span>
                  ) : null}
                </label>
              );
            })}
          </div>
        ) : null}

        {selected.length > SERVER_MODEL_CAP ? (
          <div className="mt-2 text-[11px] text-amber-700 flex items-start gap-1.5">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-px shrink-0" />
            <span>
              The endpoint caps a request at {SERVER_MODEL_CAP} models and plans only the
              first {SERVER_MODEL_CAP}. The plan below will therefore cover fewer jobs than
              you selected, and will say so.
            </span>
          </div>
        ) : null}

        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            onClick={runPlan}
            disabled={!pGate.allowed}
            className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border font-medium transition-colors ${
              pGate.allowed
                ? 'bg-white text-slate-800 border-slate-300 hover:bg-slate-100'
                : 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
            }`}
            title={pGate.reason ?? 'Plan the run. Free: nothing is submitted and nothing is billed.'}
          >
            <Icon name={planning ? 'arrow-path' : 'document-text'} className="w-3.5 h-3.5" />
            {planning ? 'Planning…' : planned ? 'Re-plan' : 'Plan the run (free)'}
          </button>
          {!pGate.allowed && pGate.reason ? (
            <span className="text-[11px] text-slate-500 flex items-start gap-1">
              <Icon name="lock-closed" className="w-3.5 h-3.5 mt-px shrink-0 text-slate-400" />
              {pGate.reason}
            </span>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-700">
          {error}
        </div>
      ) : null}

      {/* ── 2a. NOT WIRED UP. An unset env var, not a failure, and not a $0 run. ─ */}
      {planned && isNotConfigured(planned.response) ? (
        <div className="mt-3 rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-[11px] text-slate-700">
          <div className="font-medium flex items-center gap-1.5 flex-wrap">
            <Icon name="information-circle" className="w-3.5 h-3.5 text-slate-400" />
            Evaluation is not configured on this deployment
            {/* PROMOTED OFF THE THIRD PARAGRAPH AND ONTO THE HEADING. An unconfigured
                plan reading as a $0.00 run is the one thing this arm exists to prevent,
                and that sentence used to open a grey paragraph below the backend's note —
                the least-read position on the block. It is a chip now, so it is on screen
                whether or not anyone reads further, and the method behind it (why no
                dataset is substituted) is in the tooltip. */}
            <span
              className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 cursor-help"
              title="Nothing was submitted and no cost was estimated — the cost is UNKNOWN here, not zero. This surface does not substitute a dataset of its own: the dataset decides the drift baseline, so guessing one would invent the measurement."
            >
              cost UNKNOWN, not zero
            </span>
          </div>
          {/* THE BACKEND'S OWN REASON STAYS RENDERED, not tucked into a tooltip: it is
              the measured sentence naming which variable is missing, and it sits on the
              one surface that spends money. A `div`, not a paragraph — the same exception
              the alarm panel makes for its `limitation` string, for the same reason. */}
          <div className="mt-1">
            {planned.response.note ??
              'The backend refused to plan because the probe dataset or the evaluation ' +
                'service role is unset.'}
          </div>
          {/* The remediation is reference material: nobody reading this block needs the
              three variable names until they go and set them. Collapsed, with the count
              on the summary so it is not a mystery drawer. */}
          <details className="mt-1">
            <summary className="cursor-pointer text-slate-500">
              3 environment variables to set, then re-plan
            </summary>
            <div className="mt-1 space-y-0.5 text-slate-500">
              <div>
                <code className="text-[10px]">GOVERN_EVAL_PROBE_DATASET_S3_URI</code>
              </div>
              <div>
                <code className="text-[10px]">GOVERN_EVAL_ROLE_ARN</code>
              </div>
              <div>
                <code className="text-[10px]">GOVERN_EVAL_OUTPUT_S3_URI</code>
              </div>
              <div>
                see <code className="text-[10px]">docs/ava-govern-model-evaluation-setup.md</code>
              </div>
            </div>
          </details>
        </div>
      ) : null}

      {/* ── 2b. THE COST, BEFORE ANY CONFIRMATION CONTROL EXISTS ────────────── */}
      {planned && summary && !isNotConfigured(planned.response) ? (
        <>
          <div
            className={`mt-3 rounded-lg border p-3 ${
              planned.response.applied
                ? 'border-emerald-200 bg-emerald-50/60'
                : 'border-slate-200 bg-white'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="text-[11px] font-medium text-slate-700 flex items-center gap-1.5">
                <Icon name="currency-dollar" className="w-3.5 h-3.5 text-slate-400" />
                {planned.response.applied ? 'Submitted' : 'Estimated cost of this run'}
              </div>
              {/* Deliberately NOT a LiveDataBadge: a derived figure must never sit under
                  one. The reads behind it are badged separately below. */}
              <span
                className="inline-flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 cursor-help"
                title={COST_IS_AN_ESTIMATE}
              >
                <Icon name="information-circle" className="w-3 h-3" />
                Estimate
              </span>
            </div>

            <div className="mt-1.5 flex items-baseline gap-2 flex-wrap">
              {label.prefix ? (
                <span className="text-[11px] uppercase tracking-wide text-amber-700 font-semibold">
                  {label.prefix}
                </span>
              ) : null}
              {label.amount !== null ? (
                <span
                  className={`text-2xl font-semibold tabular-nums ${
                    label.isFloor ? 'text-amber-700' : 'text-slate-900'
                  }`}
                >
                  {label.amount}
                </span>
              ) : (
                <span className="text-lg font-semibold text-slate-500">UNKNOWN</span>
              )}
              {coverage ? (
                <span className="text-[11px] text-slate-500 tabular-nums">
                  {coverage.priced} of {coverage.total} job(s) priced
                </span>
              ) : (
                <span className="text-[11px] text-slate-400 italic">
                  priced coverage not reported
                </span>
              )}
            </div>

            {label.qualifier ? (
              <div className="mt-1.5 rounded border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-800 flex items-start gap-1.5">
                <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-px shrink-0" />
                <span>{label.qualifier}</span>
              </div>
            ) : null}

            <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="rounded border border-slate-200 bg-slate-50 px-2 py-1.5">
                <div className="text-sm font-semibold tabular-nums text-slate-900">
                  {summary.modelInferenceCalls ?? '—'}
                </div>
                <div className="text-[9px] uppercase tracking-wide text-slate-500">
                  model inferences
                </div>
              </div>
              <div className="rounded border border-slate-200 bg-slate-50 px-2 py-1.5">
                <div className="text-sm font-semibold tabular-nums text-slate-900">
                  {summary.judgeInferenceCalls ?? '—'}
                </div>
                <div
                  className="text-[9px] uppercase tracking-wide text-slate-500"
                  title="records x metrics. Zero when no judge model is configured."
                >
                  judge inferences
                </div>
              </div>
              <div className="rounded border border-slate-200 bg-slate-50 px-2 py-1.5">
                <div className="text-sm font-semibold tabular-nums text-slate-900">
                  {summary.recordCount ?? (
                    <NotMeasured why="The dataset could not be read, so the record count is unknown — not zero." />
                  )}
                </div>
                <div className="text-[9px] uppercase tracking-wide text-slate-500">
                  records
                </div>
              </div>
              <div className="rounded border border-slate-200 bg-slate-50 px-2 py-1.5">
                <div className="text-sm font-semibold tabular-nums text-slate-900">
                  {summary.metricCount ?? '—'}
                </div>
                <div
                  className="text-[9px] uppercase tracking-wide text-slate-500"
                  title="Cost scales with records x metrics, so the metric count is the largest single lever."
                >
                  metrics
                </div>
              </div>
            </div>

            {/* ASSUMPTIONS, INLINE. Not a tooltip: an estimate whose assumptions are
                invisible gets quoted as a price. */}
            {assumptions.length ? (
              <div className="mt-2">
                <div className="text-[10px] uppercase tracking-wide text-slate-400 font-medium">
                  Assumptions behind this figure
                </div>
                <ul className="mt-1 space-y-0.5">
                  {assumptions.map(a => (
                    <li key={a} className="text-[11px] text-slate-600 flex items-start gap-1.5">
                      <span className="text-slate-300 mt-px">•</span>
                      <span>{a}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          {/* ── 3. WHAT WAS READ (this part IS measured) ──────────────────────── */}
          <div className="mt-3 rounded-lg border border-slate-200 bg-white p-3">
            <div className="flex items-start justify-between gap-2 mb-1.5">
              <div className="text-[11px] font-medium text-slate-700">Dataset and metric set</div>
              <LiveDataBadge
                live={planned.response.live && summary.datasetReadable}
                source={planned.response.source}
                detail="s3:GetObject on the probe dataset + the job plan the backend returned."
              />
            </div>
            <div className="space-y-1">
              <Row label="dataset">
                {summary.datasetS3Uri ? (
                  <code className="text-[10px]">{summary.datasetS3Uri}</code>
                ) : (
                  <NotMeasured why="The planned jobs do not all name the same dataset object." />
                )}
              </Row>
              <Row label="version pinned">
                {summary.datasetPinned ? (
                  <>
                    <code className="text-[10px]">{summary.datasetVersionId}</code>
                    <span className="ml-1.5 text-[10px] text-emerald-700">
                      immutable bytes — the run is reproducible
                    </span>
                  </>
                ) : (
                  <span className="text-amber-700">
                    NOT pinned — the bucket reports no S3 VersionId, so this run cannot cite
                    immutable bytes and a drift series built on it is not a series.
                  </span>
                )}
              </Row>
              <Row label="records">
                {summary.recordCount ?? (
                  <NotMeasured why="The dataset read failed, so the record count is UNKNOWN — not zero. Nothing would be submitted." />
                )}
              </Row>
              <Row label="metric set">
                {summary.metricNames.length ? (
                  <>
                    {summary.metricNames.join(', ')}
                    <span
                      className="ml-1.5 text-[9px] px-1 py-px rounded bg-violet-50 text-violet-700 border border-violet-200"
                      title="GOVERN_EVAL_PROBE_METRICS. A human chose this set; nothing in the account derives it. Changing it changes both the cost and whether the result is comparable to the existing series, which is why this surface shows it rather than editing it."
                    >
                      POLICY
                    </span>
                  </>
                ) : (
                  <NotMeasured why="The plan returned no metric names." />
                )}
              </Row>
              {summary.judgeModelId ? (
                <Row label="judge model">
                  <code className="text-[10px]">{summary.judgeModelId}</code>
                </Row>
              ) : null}
            </div>
          </div>

          {/* ── 4. THE JOBS ──────────────────────────────────────────────────── */}
          <div className="mt-3">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wide text-slate-400">
                  <th className="pb-1 pr-2 font-medium">Job</th>
                  <th className="pb-1 pr-2 font-medium">Model</th>
                  <th className="pb-1 font-medium">State</th>
                </tr>
              </thead>
              <tbody>
                {planned.response.jobs.map(j => {
                  const outcome = itemOutcome(j);
                  const style = OUTCOME_STYLE[outcome];
                  return (
                    <tr key={j.job_name} className="border-t border-slate-100 align-top">
                      <td className="py-1.5 pr-2 font-mono text-[10px] text-slate-600 break-all">
                        {j.job_name}
                        {j.job_arn ? (
                          <div className="text-slate-400">id {j.job_arn}</div>
                        ) : null}
                        {j.error ? <div className="text-rose-600">{j.error}</div> : null}
                      </td>
                      <td className="py-1.5 pr-2 font-mono text-[10px] text-slate-700 break-all">
                        {j.model_id}
                      </td>
                      <td className="py-1.5">
                        <span
                          className={`inline-block text-[9px] px-1.5 py-0.5 rounded border whitespace-nowrap ${style.cls}`}
                          title={style.title}
                        >
                          {style.label}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {summary.skippedExisting > 0 ? (
              <div className="mt-1.5 text-[11px] text-sky-700 flex items-start gap-1.5">
                <Icon name="check-circle" className="w-3.5 h-3.5 mt-px shrink-0" />
                <span>
                  {summary.skippedExisting} of {summary.jobCount} job(s) already exist, so
                  nothing was submitted for them and nothing was billed. The endpoint is
                  idempotent by job name and by a deterministic request token — re-planning
                  and retrying after a timeout are both safe.
                </span>
              </div>
            ) : null}
          </div>

          {planned.response.note ? (
            <div className="mt-2 text-[11px] text-slate-600 rounded border border-slate-200 bg-slate-50 px-2 py-1.5">
              {planned.response.note}
            </div>
          ) : null}

          {/* ── 5. CONFIRM — exists only once the cost above has been rendered ── */}
          {stage === 'review' || stage === 'applying' ? (
            <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50/60 p-3">
              <div className="text-[11px] font-medium text-rose-800 flex items-center gap-1.5">
                <Icon name="exclamation-triangle" className="w-3.5 h-3.5" />
                Running this plan creates {summary.submittable} Bedrock evaluation job(s) and
                bills immediately. There is no dry run and no undo.
              </div>

              {total.kind !== 'known' ? (
                <label className="mt-2 flex items-start gap-2 text-[11px] text-rose-800 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={ackUnknownCost}
                    onChange={e => setAckUnknownCost(e.target.checked)}
                  />
                  <span>
                    I understand the total cost of this run is{' '}
                    {total.kind === 'floor'
                      ? 'UNKNOWN and higher than the floor shown above'
                      : 'UNKNOWN — no figure can be given'}
                    , and I am authorising it anyway.
                  </span>
                </label>
              ) : null}

              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={typed}
                  onChange={e => setTyped(e.target.value)}
                  placeholder={CONFIRM_PHRASE}
                  aria-label={`Type ${CONFIRM_PHRASE} to confirm`}
                  className="text-xs font-mono px-2 py-1.5 rounded-lg border border-rose-300 bg-white w-44"
                />
                <button
                  type="button"
                  onClick={runApply}
                  disabled={!aGate.allowed}
                  className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border font-medium transition-colors ${
                    aGate.allowed
                      ? 'bg-rose-600 text-white border-rose-700 hover:bg-rose-700'
                      : 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
                  }`}
                  title={aGate.reason ?? 'Submit the plan above. This bills.'}
                >
                  <Icon name={applying ? 'arrow-path' : 'play'} className="w-3.5 h-3.5" />
                  {applying ? 'Submitting…' : 'Run and bill'}
                </button>
                <span className="text-[10px] text-slate-500">
                  Type <code className="font-mono">{CONFIRM_PHRASE}</code> exactly.
                </span>
              </div>

              {!aGate.allowed && aGate.reason ? (
                <div className="mt-1.5 text-[11px] text-slate-600">{aGate.reason}</div>
              ) : null}
            </div>
          ) : null}

          {stage === 'applied' ? (
            <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] text-emerald-800">
              <span className="font-medium">
                {planned.response.submitted_count} job(s) submitted
              </span>
              , {planned.response.skipped_count} skipped as already existing,{' '}
              {planned.response.failed_count} refused. Scores appear on the leaderboard once
              Bedrock completes the jobs; the dataset version above is what they are
              measured against.
            </div>
          ) : null}
        </>
      ) : null}

      {/* THE PRE-PLAN STATE, which is a chip and not a paragraph. Three sentences saying
          nothing has happened yet is the shape the loop view's read-status card was fixed
          for: a full block whose content is "no finding" on the arm a reader sees FIRST,
          every visit. The whole statement is still here, in the tooltip. */}
      {!planned && !planning ? (
        <div
          className="mt-3 text-[11px] text-slate-500 flex items-center gap-1.5 cursor-help"
          title="Nothing has been planned, so no cost has been estimated and nothing can be submitted. The plan call is free: it reads the dataset, pins its S3 version and prices the run, and submits nothing."
        >
          <Icon name="information-circle" className="w-3.5 h-3.5 shrink-0 text-slate-400" />
          Nothing planned yet — no cost estimated, nothing submittable
        </div>
      ) : null}
    </div>
  );
}

/**
 * ModelApprovalPanel — the live Approval Pipeline for a model.
 *
 * REPLACES A FABRICATION. `ModelDrawer.tsx` rendered "AI Governance Approval Pipeline —
 * 9/9 gates complete" from `MODEL_DETAILS[id].approvalChain`, a hand-typed array in
 * `mockData.ts` whose nine steps are all `'approved'` with January 2026 dates. It carried no
 * badge: the drawer's only `LiveDataBadge`s are on Deployed Inventory and Runtime, so nothing
 * on screen told a reader the chain was invented. This panel reads four real surfaces instead
 * and every number here is either measured or explicitly marked NOT MEASURED.
 *
 * Mounts with NO required props. With `modelId`/`modelName` it scopes to one model (the
 * drawer); without them it shows the fleet-wide posture (the management page).
 *
 * All non-trivial logic lives in `modelApprovalDerive.ts` so it is VALUE-assertable — `tsc`
 * cannot tell a null from a false, so only the gate in
 * `src/tests/test_model_approval_derive.test.ts` (38 assertions, 31 mutations, 31 killed)
 * stops `approved ?? false`.
 *
 * ## THE THREE WRITES HERE DO NOT SIT AT ONE LEVEL, AND THAT IS WHY THEY ARE GATED APART
 *
 * Read off the decorators in `backend/src/api/routes/approval_requests.py`, not assumed:
 *
 *   - `POST /approval-requests/{id}/approve` — `require_role(Role.ADMIN)`   (:389-395)
 *   - `POST /approval-requests/{id}/deny`    — `require_role(Role.ADMIN)`   (:402-408)
 *   - `POST /approval-requests`              — `require_role(Role.OPERATOR)` (:156-161)
 *
 * So an OPERATOR may OPEN a request on this screen and may not DECIDE it. A single
 * panel-level gate would have to pick one of those, and either choice is wrong on screen:
 * at ADMIN it hides a control the server would accept, at OPERATOR it offers two the
 * server refuses. Two gates, one per act.
 *
 * THIS IS ALSO THE DISAGREEMENT THE PER-ACTION ROWS ABOVE ALREADY REPORT. The live model
 * policy names OPERATOR as the approver while approve/deny require ADMIN — see
 * `describeDecisionAuthority` and the "approver roles disagree" chip. The affordance now
 * mirrors the ENFORCED level, which is the one that decides whether a click lands.
 *
 * None of this is a security boundary: these endpoints are outside the `/govern/` prefix
 * and reached through `components/approvals/api.ts`, whose own `req()` surfaces the
 * server's 403 into `actionError` — still the enforcement, and still rendered.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../icons';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import {
  approvalPoliciesApi,
  approvalRequestsApi,
  type ApprovalRequest,
} from '../../approvals/api';
import {
  governModelOnboardingApi,
  type AwsModelOnboardingResponse,
} from '../../../api/client';
import {
  approvalPicker,
  deriveGovernance,
  deriveApprovalDecision,
  deriveQueue,
  resolveSpineSelection,
  deriveApprovalCoverage,
  describeMode,
  describeDecisionAuthority,
  type MatchedPolicy,
  type PolicyStoreState,
  type GovernanceAssessment,
} from './modelApprovalDerive';
// The scope resolver lives with `AttentionKey`, which IS the scope vocabulary — one module
// owns both the finding ids and what each one selects, so the overview row and this panel
// cannot disagree about what "in production with no approval" means.
import { resolveScope } from '../onboarding/modelOnboardingDerive';
// How old the cached approval read is. This panel writes approvals AND renders a count of
// them, so it is the one surface where a pre-write answer is read right next to the button
// that caused the write.
import { ReadAgeNote, readFreshnessDetail } from '../models/ReadFreshness';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

interface Props {
  /**
   * The model this panel is about. A seeded drawer id (`haiku-4-5`) resolves by name; a
   * canonical catalog id (`anthropic.claude-haiku-4-5-20251001-v1:0`) resolves EXACTLY.
   * Omit for the estate-wide posture.
   */
  modelId?: string | null;
  /** Seeded drawer display name (e.g. `Claude Haiku 4.5`). Used to resolve the row. */
  modelName?: string | null;
  /**
   * SUPPLIED BY THE APPROVE SECTION, OMITTED BY THE DRAWER — and it is what makes the
   * create / approve / deny controls reachable by a person at all.
   *
   * Measured in the browser on 2026-11-04: `/govern/models/approve` mounted this panel with
   * no model, so `canonicalId` was null, so the per-action policy rows, the decision card's
   * model scope and the "Open deploy approval request" control all took their null arms —
   * ZERO buttons matching /open deploy approval/ on the page. The whole create path existed
   * in this file and was reachable from no screen; the only approval this estate carries was
   * recorded by hand against the API.
   *
   * With this callback the panel renders a chooser over the rows IT ALREADY READS (no second
   * request) and calls back to write `?model=`. A URL may PRESELECT, a URL may never ACT:
   * this changes the selection and nothing else, and every write below still opens from
   * local state on a click and asks for a second confirmation.
   */
  onSelectModel?: (modelId: string) => void;
  /**
   * `?scope=` VERBATIM — the `AttentionKey` of the finding that sent the reader here, or
   * null when they arrived by the tab bar.
   *
   * WHAT IT DOES: narrows the chooser to the rows that finding counted, and says so. The
   * overview row "7 in production with no approval" used to land here with no query at
   * all, so the reader saw all 131 models and had to re-derive the seven; the panel's own
   * ranking preselected one of them, which looked like carried context and was two
   * orderings coinciding.
   *
   * WHAT IT DOES NOT DO: act. It selects rows for a read, exactly as `?model=` already
   * does, and every write below still opens from local state on a click and asks for its
   * own confirmation. Passed VERBATIM rather than parsed by the caller, so an unrecognised
   * token can be reported as unrecognised instead of silently becoming "no scope".
   */
  scope?: string | null;
  /**
   * Drop the scope and show the whole catalog. A READ widening, like every other arm here.
   *
   * Separate from `onSelectModel` because they write different params and the reader may
   * want either independently: clearing the filter must not also change which model is
   * selected, or the act they came to perform moves under them.
   */
  onClearScope?: () => void;
}

/**
 * The actions probed, because they DISAGREE and the disagreement is the finding.
 * Measured 2026-11-02 against the live policy table: of five model actions, only `deploy`
 * matches a policy — `invoke`, `delete`, `register` and `update` all return `{"matches":[]}`
 * and therefore fail open. `delete` is included because it is the highest-consequence
 * ungoverned action, and a panel that showed only `deploy` would imply the model is governed.
 */
const PROBED_ACTIONS = ['deploy', 'invoke', 'delete'] as const;
type ProbedAction = (typeof PROBED_ACTIONS)[number];

/**
 * Everything an action row used to print as three stacked paragraphs, as ONE tooltip.
 *
 * WHY, and it is sharper on a write surface than anywhere else. Three paragraphs times
 * three actions is NINE blocks of body copy sitting above the confirm controls below, and a
 * confirm screen that scrolls is one nobody reads to the end of. The row keeps what is a
 * FINDING — the verdict pill, the badge, and a chip when there is a gap — and the method,
 * the attribution and the role disagreement move here, which is what this repo means by
 * "carry the method with the number": available and verifiable, not permanently visible.
 *
 * NOTHING IS RE-TYPED AND NOTHING IS DROPPED. Every line is read back out of
 * `modelApprovalDerive`, where the VALUE gate lives (`test_model_approval_derive.test.ts`
 * asserts `attribution` contains "FAILS OPEN" on the fail-open arm and "NOT MEASURED" on
 * the unread one). Shrinking what this file RENDERS cannot shrink what that derive returns.
 */
function actionTip(action: ProbedAction, g: GovernanceAssessment): string {
  const lines = [`${action}: ${g.label}`, g.attribution, `Mode: ${describeMode(g.primary)}`];
  const authority = describeDecisionAuthority(g.primary);
  if (authority) lines.push(authority);
  lines.push(`Method: ${g.method}`);
  return lines.join('\n\n');
}

/**
 * The one chip an action row may carry, and the two cases CANNOT co-occur: the role
 * disagreement needs a policy to have matched, and the fail-open arm is the absence of one.
 *
 * Both are kept on screen as a few words rather than tucked entirely into the row tooltip,
 * because both are consequences a reader must see without hovering: that an action requires
 * no sign-off at all, and that the role a policy names as accountable cannot actually record
 * the decision. The sentence behind each one is in its own `title=`.
 */
function actionChip(g: GovernanceAssessment): { text: string; tip: string } | null {
  const authority = describeDecisionAuthority(g.primary);
  if (authority) return { text: 'approver roles disagree', tip: authority };
  if (g.verdict === 'ungoverned_open') return { text: 'no sign-off required', tip: g.attribution };
  return null;
}

/**
 * WHY THERE IS NO PER-MODEL VERDICT, as a short status line and the full sentence behind it.
 *
 * FOUR different reasons produce the fleet-wide card and no two are the same fact: the model
 * read failed, it answered and does not carry the model the URL named, a chooser is on
 * screen and nothing is picked, or there is no chooser at all. Collapsing any pair would
 * report a failed read as a clean "not in the catalog" — or, since 2026-11-04, would report
 * "pick one" as a broken read. So the SHORT form distinguishes all four as well, and the
 * long form moved into a `title=` instead of standing as four lines of body copy above a
 * policy list.
 *
 * The word "spine" came out of all of these strings on 2026-11-04 and must not come back:
 * it is this module's internal name for the joined model record and it means nothing to a
 * reader.
 */
function noVerdictReason(input: {
  modelId?: string | null;
  modelListAnswered: boolean;
  choosable: boolean;
  preselectReason: string;
}): { short: string; full: string } {
  const { modelId, modelListAnswered, choosable, preselectReason } = input;
  if (modelId) {
    return modelListAnswered
      ? {
        short: 'Not in the model list',
        full: `The model list answered and does not carry ${modelId}, so there is no catalog `
          + 'id to evaluate a policy against. Showing the policies that would apply.',
      }
      : {
        short: 'The model list did not answer',
        full: 'The model list did not answer, so this model has no catalog id to evaluate a '
          + 'policy against. Its approval state is NOT MEASURED. Showing the policies that '
          + 'would apply.',
      };
  }
  if (choosable) {
    return {
      short: 'No model chosen yet',
      full: 'No model is chosen yet, so there is nothing to evaluate a policy against. '
        + preselectReason,
    };
  }
  return {
    short: 'Inventory, not a verdict',
    full: 'Inventory, not a verdict: a policy is evaluated against one model id and one '
      + 'action. Open a model to see its match.',
  };
}

export default function ModelApprovalPanel({
  modelId, modelName, onSelectModel, scope, onClearScope,
}: Props) {
  const [storeState, setStoreState] = useState<PolicyStoreState>('unreadable');
  const [modelPolicies, setModelPolicies] = useState<MatchedPolicy[]>([]);
  const [requests, setRequests] = useState<ApprovalRequest[] | null>(null);
  const [queueWarning, setQueueWarning] = useState<string | null>(null);
  const [spine, setSpine] = useState<AwsModelOnboardingResponse | null>(null);
  const [matches, setMatches] = useState<Partial<Record<ProbedAction, MatchedPolicy[] | null>>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  /**
   * TWO LEVELS, ONE IDENTITY READ. See the docblock: deciding is ADMIN, opening is
   * OPERATOR, and the server is the authority for both.
   *
   * `roleRead ? roleLevel : null` on both, so the first paint takes `role-unknown` — its
   * own state with its own sentence. Collapsing it to read-only would tell an admin whose
   * identity read had not yet landed that they lack a role they hold.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const decideGate = roleGate(
    roleRead ? roleLevel : null, 'ADMIN', 'Approving or denying a request',
  );
  const openGate = roleGate(
    roleRead ? roleLevel : null, 'OPERATOR', 'Opening an approval request',
  );

  // ── the policy store, the queue and the spine ──────────────────────────────
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.allSettled([
      approvalPoliciesApi.list(),
      approvalRequestsApi.list(),
      governModelOnboardingApi.get(),
    ]).then(([p, r, s]) => {
      if (cancelled) return;
      if (p.status === 'fulfilled') {
        // `warning` is the ONLY discriminator the HTTP surface offers between "the table is
        // real and holds these policies" and "no table name is configured, here is []".
        setStoreState(p.value.warning ? 'unconfigured' : 'readable');
        setModelPolicies(
          (p.value.policies as MatchedPolicy[]).filter(
            (x) => x.resource_kind === 'model' || x.resource_kind === '*',
          ),
        );
      } else {
        setStoreState('unreadable');
        setModelPolicies([]);
      }
      if (r.status === 'fulfilled') {
        setRequests(r.value.requests);
        setQueueWarning(r.value.warning ?? null);
      } else {
        setRequests(null);
        setQueueWarning(null);
      }
      setSpine(s.status === 'fulfilled' ? s.value : null);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [reloadKey]);

  // ── WHICH MODEL THIS PANEL IS ABOUT, in one place, URL FIRST ────────────────
  //
  // The chooser is built from the rows this panel ALREADY read, so offering it costs no
  // extra request. It is only built when a caller supplied `onSelectModel` — the drawer is
  // already scoped to one model and must not grow a chooser.
  //
  // MEMOISED on the one read it derives from, unlike its siblings below. Those are O(1) or
  // one pass; this one sorts the catalog and runs `deriveApprovalDecision` per row (133 rows
  // on the live account), and this component re-renders on every `busy` / `confirming`
  // keystroke of the write controls.
  /**
   * THE SCOPE, resolved against the rows this panel already read.
   *
   * `resolveScope` owns every arm, including the two that matter: a scope whose underlying
   * read did not answer is `unmeasured` and NEVER an empty list, and a scope that genuinely
   * selects nothing is `matched_none`. Those two have identical row counts and opposite
   * meanings, which is why the panel branches on `kind` and never on `rows.length`.
   */
  const scopeView = useMemo(() => resolveScope(scope ?? null, spine), [scope, spine]);

  /**
   * The chooser's rows. SCOPED ONLY WHEN THE SCOPE ACTUALLY APPLIED.
   *
   * Every other arm falls back to the full list on purpose: an unreadable scope must not
   * silently empty the chooser, because a reader who cannot select a model cannot act at
   * all. The banner says which arm fired, so a short list and a full one are never
   * confusable.
   */
  const pickerRows = scopeView.kind === 'applied' ? scopeView.rows : (spine?.rows ?? null);

  const picker = useMemo(() => approvalPicker({
    rows: pickerRows,
    approvalsMeasured: spine?.approvals_measured === true,
    invocationsMeasured: spine?.invocations_measured === true,
    // The BACKEND's own count stays the denominator for the urgent set even when the
    // chooser is scoped: it is the published figure this panel is checked against, and
    // swapping it for the filtered length would make the agreement check vacuous.
    publishedUnapproved: spine?.funnel?.in_use_unapproved ?? null,
  }), [pickerRows, spine]);
  const choosable = typeof onSelectModel === 'function';

  // PRECEDENCE: a named model WINS, even when it resolves to nothing. Falling back to the
  // preselect in that case would render a different model's verdicts under a URL naming
  // this one — the silent substitution `resolveSpineSelection` exists to prevent. The
  // "answered but does not carry this model" arm below is the honest answer instead.
  const named = modelId
    ? resolveSpineSelection(spine?.rows ?? null, { id: modelId, name: modelName ?? modelId })
    : null;
  const usingPreselect = named === null && choosable && picker.preselect !== null;
  const spineMatch = named ?? (
    usingPreselect
      ? {
        row: picker.preselect,
        candidateCount: 1,
        candidateIds: [picker.preselect!.model_id],
        exact: true,
      }
      : { row: null, candidateCount: 0, candidateIds: [], exact: false }
  );
  const canonicalId = spineMatch.row?.model_id ?? null;
  // The label a created request carries. The catalog's own display name beats the seeded
  // one and both beat the raw id, which is what a reader would otherwise see in the queue.
  const decisionLabel = modelName ?? spineMatch.row?.display_name ?? canonicalId;

  // ── the per-action policy match, only once we have a canonical id ──────────
  useEffect(() => {
    if (!canonicalId) { setMatches({}); return; }
    let cancelled = false;
    Promise.allSettled(
      PROBED_ACTIONS.map((a) => approvalPoliciesApi.match('model', canonicalId, a)),
    ).then((results) => {
      if (cancelled) return;
      const next: Partial<Record<ProbedAction, MatchedPolicy[] | null>> = {};
      PROBED_ACTIONS.forEach((a, i) => {
        const res = results[i];
        next[a] = res.status === 'fulfilled' ? (res.value.matches as MatchedPolicy[]) : null;
      });
      setMatches(next);
    });
    return () => { cancelled = true; };
  }, [canonicalId, reloadKey]);

  const queue = deriveQueue({ requests, warning: queueWarning, resourceId: canonicalId });
  const coverage = deriveApprovalCoverage({
    rows: spine?.rows ?? null,
    approvalsMeasured: !!spine?.approvals_measured,
  });
  const decision = deriveApprovalDecision({
    approved: spineMatch.row?.approved,
    // A model the spine does not carry has NO approval state. Forcing `approvalsMeasured`
    // false in that case is what keeps "we never found this model" out of the
    // "no approval on record" bucket.
    approvalsMeasured: !!spine?.approvals_measured && !!spineMatch.row,
    approvalSource: spineMatch.row?.approval_source ?? null,
  });

  const act = useCallback(
    async (key: string, fn: () => Promise<unknown>) => {
      setBusy(key);
      setActionError(null);
      try {
        await fn();
        setConfirming(null);
        setReloadKey((k) => k + 1);
      } catch (e) {
        setActionError(e instanceof Error ? e.message : 'Request failed');
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  const governedFor = (a: ProbedAction): GovernanceAssessment =>
    deriveGovernance({ storeState, matches: matches[a], action: a });

  // The panel as a whole is Live only when the policy store answered. A degraded store makes
  // every verdict in here an unknown, and an unknown must not sit under a green pill.
  const panelLive = storeState === 'readable';

  // `spine === null` is the read-failed arm, and it is passed as its own boolean rather than
  // re-derived inside the helper, so there is one place that decides what "the model list
  // answered" means.
  const noVerdict = noVerdictReason({
    modelId,
    modelListAnswered: spine !== null,
    choosable,
    preselectReason: picker.preselectReason,
  });

  /**
   * The two sentences the queue card used to print beneath itself, on the pill that already
   * carries the verdict.
   *
   * BOTH ARMS ARE STILL STATED IN FULL, including the denominator. `queue.label` already
   * distinguishes them on screen ("Queue not measured" / "No pending decisions"), so what
   * moved here is the explanation and not the finding — but an empty queue that reads as a
   * broken one, or a broken one that reads as empty, is the defect this card exists to avoid,
   * so neither sentence is shortened on the way in.
   */
  const queueTip = queue.state === 'not_measured'
    ? 'The request table did not answer. This is not an empty queue, and nothing here should '
      + 'be read as "nothing is pending".'
    : queue.state === 'empty'
      ? 'The request table answered with no pending rows'
        + (queue.totalReturned > 0 ? ` (${queue.totalReturned} returned, none pending)` : '')
        + '. Nothing is awaiting a decision.'
      : `${queue.pendingCount} request${queue.pendingCount === 1 ? '' : 's'} awaiting a `
        + 'decision. Each row names the policy that opened it, the role and quorum it needs, '
        + 'and when it expires.';

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <div className="text-sm font-semibold text-slate-900">Approval Pipeline</div>
        {panelLive
          ? <LiveDataBadge source="DynamoDB approval-policies / approval-requests" />
          : <MockDataBadge integration="DynamoDB approval-policies (store did not answer)" />}
      </div>

      {loading ? (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4 text-xs text-slate-500">
          Reading the approval store...
        </div>
      ) : (
        <div className="space-y-3">
          {/* ══════════ WHY THIS LIST IS SHORT — the carried finding ══════════
              Rendered ABOVE the chooser because it explains the chooser. Four of the five
              `kind`s fall back to the full list, so without this banner a reader could not
              tell a scope that applied from a scope that failed to resolve — and those
              differ by nothing visible except the row count. */}
          {scopeView.headline !== null && (
            <div
              className={`rounded-lg border px-3 py-2 text-[11px] flex items-start justify-between gap-3 ${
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
              {onSelectModel && scopeView.kind === 'applied' && (
                <button
                  type="button"
                  onClick={() => onClearScope?.()}
                  className="shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded border border-indigo-200 bg-white text-indigo-800 hover:bg-indigo-50 transition-colors"
                  title="Drop the filter and choose from every model in the catalog. The decision controls are unchanged either way - this only widens the list."
                >
                  Show all {scopeView.total}
                </button>
              )}
            </div>
          )}

          {/* ══════════ WHO ARE WE DECIDING ABOUT — the control that was missing ══════════
              Same mechanism as the "Inspecting model" pill on the Evaluate and Evidence
              sections: a `<select>` whose only effect is to write `?model=`, which the
              section reads back and hands down here. Reused rather than re-invented so the
              module has ONE way to say which model a surface is about.

              ONE DIFFERENCE, AND IT IS THE REASON THAT PILL COULD NOT JUST BE EXTENDED
              HERE. That pill chooses from `MODELS`, the illustrative list, and coerces an
              unknown `?model=` to `MODELS[0]`. The decision recorded on this screen is
              written against a CANONICAL catalog id, so the list has to be the catalog the
              backend joins on — which this panel has already read. Nothing is coerced:
              an id no row carries takes the "does not carry this model" arm below. */}
          {choosable && picker.groups.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              <label className="text-[11px] text-slate-500" htmlFor="approval-model-choice">
                Deciding on
              </label>
              <select
                id="approval-model-choice"
                value={canonicalId ?? ''}
                onChange={(e) => { if (e.target.value) onSelectModel!(e.target.value); }}
                className="px-3 py-1.5 border border-slate-200 rounded-lg text-sm font-medium text-slate-800 bg-white focus:outline-none focus:border-blue-500 max-w-full"
              >
                {canonicalId === null && <option value="">Choose a model</option>}
                {picker.groups.map((g) => (
                  <optgroup key={g.key} label={`${g.label} · ${g.options.length}`}>
                    {g.options.map((o) => (
                      <option key={o.row.model_id} value={o.row.model_id}>{o.text}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
              {/* WHY THIS ONE, disclosed. A default the address bar does not name is still
                  a choice this screen made on the reader's behalf. */}
              {usingPreselect && (
                <span
                  className="text-[10px] px-2 py-0.5 rounded bg-slate-100 text-slate-600 cursor-help"
                  title={picker.preselectReason}
                >
                  preselected
                </span>
              )}
              <span
                className="text-[10px] text-slate-500 cursor-help tabular-nums"
                title={picker.method}
              >
                {picker.urgentText}
              </span>
              {/* Its own badge: this count comes off the model list, not the policy store
                  the panel header badges, and an unanswered read must not inherit a green
                  pill from a different source. */}
              {picker.urgentMeasured
                ? <LiveDataBadge source="govern/models/onboarding" />
                : (
                  /* Named for WHICH half is missing: this count needs the approval read AND
                     the invocation read, and either one failing makes it unknown rather
                     than zero. `picker.method` on the chip beside it says which. */
                  <MockDataBadge
                    integration="govern/models/onboarding (approval or invocation read did not answer)"
                  />
                )}
            </div>
          )}

          {/* ── Per-action governance. deploy and invoke DISAGREE, which is the finding. ── */}
          {canonicalId ? (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm divide-y divide-slate-100">
              {PROBED_ACTIONS.map((a) => {
                const g = governedFor(a);
                /* ONE ROW, ONE LINE. The attribution ALWAYS travels with the verdict —
                   "auto-approved by policy X" and "auto-approved because nothing matched"
                   are opposite facts about whether anyone is accountable — so it travels in
                   `actionTip`, with the mode and the method, and the chip carries whichever
                   consequence a reader must see without hovering. The named approver and the
                   enforced approver can disagree: measured, the model policy names OPERATOR
                   while approve/deny require ADMIN. */
                const chip = actionChip(g);
                return (
                  <div key={a} className="px-4 py-3 cursor-help" title={actionTip(a, g)}>
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2 min-w-0">
                        <Icon
                          name={g.verdict === 'governed' ? 'shield-check' : g.verdict === 'ungoverned_open' ? 'exclamation-triangle' : 'circle'}
                          className={`w-4 h-4 shrink-0 ${
                            g.verdict === 'governed' ? 'text-violet-500'
                              : g.verdict === 'ungoverned_open' ? 'text-amber-500' : 'text-slate-400'
                          }`}
                        />
                        <span className="text-xs font-medium text-slate-900 font-mono">{a}</span>
                        {chip && (
                          <span
                            className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 shrink-0 cursor-help"
                            title={chip.tip}
                          >
                            {chip.text}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${g.className}`}>
                          {g.label}
                        </span>
                        {g.live
                          ? <LiveDataBadge source="approval-policies/match" />
                          : <MockDataBadge integration="approval-policies/match" />}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
              <div className="flex items-center justify-between mb-2">
                <div className="text-xs font-semibold text-slate-900">
                  Policies that can govern a model
                </div>
                {panelLive
                  ? <LiveDataBadge source="approval-policies/list" />
                  : <MockDataBadge integration="approval-policies/list" />}
              </div>
              {/* Fleet-wide there is no single resource_id to evaluate, so this is the policy
                  INVENTORY for kind `model`, NOT a verdict for any particular model. Said
                  plainly, because an inventory rendered as a verdict is the old defect — and
                  said in FOUR words with the full sentence in the `title=`, because four
                  lines of body copy above a policy list is the thing that made this surface
                  unreadable. All four arms stay distinguishable in the short form too; see
                  `noVerdictReason`. */}
              <div
                className="text-[11px] font-medium text-slate-600 mb-2 cursor-help"
                title={noVerdict.full}
              >
                {noVerdict.short}
              </div>
              {storeState !== 'readable' ? (
                <span
                  className="inline-block text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-800 cursor-help"
                  title="The policy store did not answer, so policy coverage is NOT MEASURED. An empty list here would be a read failure rendered as a clean sheet, which is why this says unknown rather than none."
                >
                  Policy coverage not measured
                </span>
              ) : modelPolicies.length === 0 ? (
                /* THE ONE SENTENCE ON THIS CARD THAT STAYS RENDERED. It is the consequence of
                   a measured absence on a surface that also offers writes, and the house makes
                   exactly this exception (see the `alarms/EolAlarmPlanPanel.tsx` note in
                   test_model_prose_density): a consequence near a write control is rendered,
                   as a `div` and not as a paragraph of body copy. */
                <div className="text-[11px] text-amber-700">
                  No policy covers resource_kind &quot;model&quot;. The approval engine FAILS OPEN, so
                  every model action proceeds with no sign-off.
                </div>
              ) : (
                <ul className="space-y-1.5">
                  {modelPolicies.map((p) => (
                    <li key={p.policy_id} className="flex items-start gap-2">
                      <Icon name="shield-check" className="w-3.5 h-3.5 text-violet-500 mt-0.5 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[11px] text-slate-800">{p.name}</div>
                        <div className="text-[10px] text-slate-500 font-mono">
                          {p.resource_kind}:{p.resource_pattern} · {p.action_pattern} · {p.required_role} x{p.quorum} · {p.sla_hours}h SLA
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* ── The decision on record ───────────────────────────────────────── */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-slate-900">
                {canonicalId ? 'Decision on record' : 'Approval coverage'}
              </div>
              <div className="flex items-center gap-2">
                <span className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                  canonicalId ? decision.className : 'bg-slate-100 text-slate-600'
                }`}>
                  {canonicalId
                    ? decision.label
                    /* null numerator renders as text, never as 0: "0 approved" over a blind
                       read is the most flattering available lie. */
                    : coverage.text}
                </span>
                {(canonicalId ? decision.live : coverage.approvedCount !== null)
                  ? <LiveDataBadge
                      source="govern/models/onboarding"
                      detail={readFreshnessDetail(spine?.note, spine?.cached_age_seconds)}
                    />
                  : <MockDataBadge integration="govern/models/onboarding (approval read)" />}
                {/* ══ THE SHARPEST PLACE IN THE MODULE FOR THIS, AND THE REASON IT IS HERE ══
                    The measured defect was: record an approval in this panel, re-read, see
                    the approval count unmoved, conclude the write failed. That write and
                    that stale count are on ONE screen - this one. A decision recorded here
                    now clears the backend cache, so the honest reading of a non-zero age is
                    "nobody has recorded a decision since this loaded"; without the age that
                    sentence cannot be formed at all. Silent while fresh, per
                    `models/ReadFreshness.tsx`. Guarded on `spine` because a read that did
                    not answer has no age and the Demo badge already says so. */}
                {spine && <ReadAgeNote age={spine.cached_age_seconds} />}
              </div>
            </div>
            {/* NOT PROSE: the id a decision is RECORDED AGAINST. It stays on screen for that
                reason and is a `div` because it was never a paragraph of body copy. */}
            {canonicalId && (
              <div className="text-[10px] text-slate-400 mt-1.5 font-mono break-all">{canonicalId}</div>
            )}
            {/* One line for both chips, so the variant disclosure and the fleet figure sit
                beside each other instead of stacking into two more blocks. Guarded as a
                whole: the fleet-wide arm has neither and must not pay for an empty row. */}
            {canonicalId && (
              <div className="flex items-center gap-2 flex-wrap mt-1.5">
                {spineMatch.candidateCount > 1 && (
                  /* Measured: three catalog rows share the name "Nova Pro" and they do NOT
                     agree on stage. The COUNT stays on screen because the disclosure is that
                     a choice was made; which variant was chosen, the other ids, and the fact
                     that the write lands on the id rather than the name are in the `title=`. */
                  <span
                    className="text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 cursor-help tabular-nums"
                    title={`${spineMatch.candidateCount} catalog rows share this display name and they do not agree on stage, so showing the base variant: ${canonicalId}. A decision recorded here is written against that id, not against the name. The others: ${spineMatch.candidateIds.slice(1).join(', ')}`}
                  >
                    {spineMatch.candidateCount} variants share this name
                  </span>
                )}
                {/* The fleet figure WITH its denominator, which `coverage.text` always
                    carries and never renders as a bare 0. What moved into the `title=` is
                    its scope — that it counts every model, not the one selected above. */}
                <span
                  className="text-[11px] text-slate-500 cursor-help tabular-nums"
                  title={`Across every model this module tracks, not just the one selected above. ${decision.method}`}
                >
                  {coverage.text}
                </span>
              </div>
            )}
          </div>

          {/* ── The live queue. Empty must read as "none pending", never "not set up". ── */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-4">
            <div className="flex items-center justify-between mb-2">
              <div className="text-xs font-semibold text-slate-900">
                Pending decisions{canonicalId ? ' for this model' : ''}
              </div>
              <div className="flex items-center gap-2">
                {/* THE VERDICT IS THE PILL, the explanation is its tooltip. `queue.label`
                    already separates "Queue not measured" from "No pending decisions" on
                    screen, which is the distinction that must never collapse; `queueTip`
                    carries both sentences in full, denominator included. */}
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded cursor-help ${
                    queue.state === 'pending' ? 'bg-amber-100 text-amber-800'
                      : queue.state === 'empty' ? 'bg-emerald-50 text-emerald-700'
                      : 'bg-slate-100 text-slate-600'
                  }`}
                  title={queueTip}
                >
                  {queue.label}
                </span>
                {queue.live
                  ? <LiveDataBadge source="approval-requests/list" />
                  : <MockDataBadge integration="approval-requests/list" />}
              </div>
            </div>

            {/* WHY THE DECIDE BUTTONS ARE DEAD, ON SCREEN and not only in their `title=`.
                Guarded on `pending` as well as on the reason: with nothing awaiting a
                decision there are no Approve/Deny buttons to explain, and a lock notice
                about an act no control offers reads as a second, invented refusal.
                A `div`, never a `<p>` — this file's prose ceiling is 0. */}
            {queue.state === 'pending' && decideGate.reason && (
              <div className="mb-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
                <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>{decideGate.reason}</span>
              </div>
            )}

            {queue.state === 'pending' && (
              <ul className="divide-y divide-slate-100">
                {queue.rows.map((r) => {
                  const approveKey = `approve:${r.request_id}`;
                  const denyKey = `deny:${r.request_id}`;
                  return (
                    <li key={r.request_id} className="py-2 first:pt-0 last:pb-0">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[11px] font-medium text-slate-900 truncate">
                            {r.resource_label || r.resource_id} · <span className="font-mono">{r.action}</span>
                          </div>
                          <div className="text-[10px] text-slate-500">
                            {/* WHICH policy opened this request, never just "pending". */}
                            {r.policy_name || 'no policy named on the request'} · {r.required_role} x{r.quorum}
                            {' · '}requested by {r.requested_by} · expires {r.expires_at.slice(0, 10)}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {/* BOTH STAGES CARRY THE GATE, not just the confirm. A live
                              "Approve" that only dies at "Confirm approve" walks a
                              read-only user one click further into an act they cannot
                              take. `decideGate` — approve and deny are both ADMIN. */}
                          {confirming === approveKey ? (
                            <button
                              type="button"
                              disabled={busy !== null || !decideGate.allowed}
                              title={decideGate.reason ?? undefined}
                              onClick={() => act(approveKey, () => approvalRequestsApi.approve(r.request_id, 'Approved from the model Approval Pipeline'))}
                              className="text-[10px] font-semibold px-2 py-1 rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
                            >
                              {busy === approveKey ? 'Approving...' : 'Confirm approve'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busy !== null || !decideGate.allowed}
                              title={decideGate.reason ?? undefined}
                              onClick={() => { setConfirming(approveKey); setActionError(null); }}
                              className="text-[10px] font-semibold px-2 py-1 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 disabled:opacity-50"
                            >
                              Approve
                            </button>
                          )}
                          {confirming === denyKey ? (
                            <button
                              type="button"
                              disabled={busy !== null || !decideGate.allowed}
                              title={decideGate.reason ?? undefined}
                              onClick={() => act(denyKey, () => approvalRequestsApi.deny(r.request_id, 'Denied from the model Approval Pipeline'))}
                              className="text-[10px] font-semibold px-2 py-1 rounded bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50"
                            >
                              {busy === denyKey ? 'Denying...' : 'Confirm deny'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busy !== null || !decideGate.allowed}
                              title={decideGate.reason ?? undefined}
                              onClick={() => { setConfirming(denyKey); setActionError(null); }}
                              className="text-[10px] font-semibold px-2 py-1 rounded bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 disabled:opacity-50"
                            >
                              Deny
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {/* Open a request for a model that IS governed for deploy but has none open.
                An explicit click, never a URL: a URL may preselect, a URL may never act. */}
            {canonicalId
              && governedFor('deploy').verdict === 'governed'
              && queue.state === 'empty'
              && decision.state !== 'approved' && (
              <div className="mt-2 pt-2 border-t border-slate-100">
                {/* `openGate`, NOT `decideGate`: creating a request is OPERATOR, so an
                    operator may open one here and still not decide it. Its own notice,
                    beside its own control, because the two sentences name different roles
                    and a shared one would be false about whichever act it did not name. */}
                {openGate.reason && (
                  <div className="mb-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 flex items-start gap-2">
                    <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>{openGate.reason}</span>
                  </div>
                )}
                {confirming === 'open' ? (
                  <button
                    type="button"
                    disabled={busy !== null || !openGate.allowed}
                    title={openGate.reason ?? undefined}
                    onClick={() => {
                      const p = governedFor('deploy').primary;
                      return act('open', () => approvalRequestsApi.create({
                        resource_kind: 'model',
                        resource_id: canonicalId,
                        resource_label: decisionLabel ?? canonicalId,
                        action: 'deploy',
                        justification: 'Opened from the model Approval Pipeline',
                        ...(p ? { policy_id: p.policy_id, policy_name: p.name, required_role: p.required_role, quorum: p.quorum, sla_hours: p.sla_hours } : {}),
                      }));
                    }}
                    className="text-[10px] font-semibold px-2 py-1 rounded bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50"
                  >
                    {busy === 'open' ? 'Opening...' : 'Confirm: open deploy approval request'}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy !== null || !openGate.allowed}
                    title={openGate.reason ?? undefined}
                    onClick={() => { setConfirming('open'); setActionError(null); }}
                    className="text-[10px] font-semibold px-2 py-1 rounded bg-violet-50 text-violet-700 border border-violet-200 hover:bg-violet-100 disabled:opacity-50"
                  >
                    Open deploy approval request
                  </button>
                )}
              </div>
            )}

            {/* THE OUTCOME OF A WRITE, so it is rendered and never hovered-for: a failed
                approve/deny/create may have left nothing recorded, and a reader who cannot
                see that will assume the decision landed. Not body copy — the API's own
                message — and a `div` rather than a paragraph. */}
            {actionError && (
              <div className="text-[11px] text-rose-700 mt-2">{actionError}</div>
            )}
          </div>

          {/* ── Method. Carried with the numbers, never separated from them. ── */}
          <div className="text-[10px] text-slate-400 leading-relaxed">
            <div>Method: {queue.method}</div>
            {canonicalId && <div>{governedFor('deploy').method}</div>}
            <div>{decision.method}</div>
            {choosable && <div>{picker.method}</div>}
            {spine?.note && <div>Model list note: {spine.note}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Approval CONDITIONS for one use case, and the approval DECISIONS attributed to it.
 *
 * Two gate requirements have had no signal at all until this store existed - REQ-21
 * "Conditions documented" and REQ-29 "All conditions verified" - and a third, REQ-20
 * "Approval decision recorded", had no way to join an approval row to a use case. This panel
 * is the only screen that writes the first store and the only one that reads either.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * FOUR STATES, AND COLLAPSING ANY PAIR OF THEM IS THE DEFECT THIS FILE EXISTS TO PREVENT
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 *   live && total === 0        a MEASURED ABSENCE. The store answered and holds none. REQ-21
 *                              is UNMET - and REQ-29 has NO VERDICT, because there is
 *                              nothing for "all verified" to range over. One fact, two
 *                              different answers, and this is the case where they diverge.
 *   live && unverified > 0     `all_verified: false`. A measured finding, with the count.
 *   live && unverified === 0   `all_verified: true`, and only here.
 *   !live                      UNKNOWN. The empty list is the absence of a MEASUREMENT, not
 *                              the absence of conditions, and must never be drawn as "no
 *                              conditions recorded".
 *
 * THE SOURCE DEFECT, QUOTED, BECAUSE IT IS THE WHOLE POINT. The platform this methodology
 * came from checked REQ-29 as `all(c['status'] == 'Active' for c in conditions) if
 * conditions else True`. So a use case with NOTHING recorded PASSED "All conditions
 * verified". That is `all([])` wearing a governance verdict. The backend model now refuses
 * to be constructed with `all_verified=True` and `total=0` at all; this panel is the other
 * half, because a null that renders as a tick is the same false pass one layer up.
 *
 * SO `documented` AND `all_verified` ARE RENDERED AS TWO SEPARATE ANSWERS, always, and a
 * null is rendered as "no verdict" WITH ITS REASON - never as `false`, and never as a dash
 * with nothing beside it. A dash is what an operator cannot interpret, and `false` turns a
 * failed read into a finding about somebody's work.
 *
 * ── AND A ZERO DECISION COUNT IS A FLOOR, NOT A MEASUREMENT ──────────────────────────────
 * `decided_auto` counts audit-only AUTO-approvals written at creation by the registry and
 * deploy paths - real rows an operator needs to see, and decisions nobody took.
 * `unattributed_decided` counts recorded decisions STORE-WIDE that carry no attribution at
 * all; the attribute is sparse, so any of them could be about this use case. That is what
 * makes a zero here a floor, and it is why the remainder is rendered beside the count
 * unconditionally rather than only when the count is zero.
 *
 * ── THE WRITE IS ROLE-GATED, AND `gate` TRAVELS WHOLE ────────────────────────────────────
 * Both writes are `require_role(Role.OPERATOR)` server-side, so offering them to a VIEWER
 * buys a 403 instead of an answer. The gate is computed once here and passed to the two
 * form components as a `RoleGate` OBJECT: passing `gate.allowed` would satisfy a census
 * while the blocker sentence - the only thing that tells a read-only user why the control is
 * dead - never reaches the component that renders it. `roleLevel === null` is a THIRD state
 * and stays distinct, because a failed identity read is not read-only permission.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  useCasePortfolioApi,
  type ApprovalCondition,
  type UseCaseApprovalsResponse,
  type UseCaseConditionsResponse,
} from '../../../api/client';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED } from '../KpiProvenance';
import { useCallerRole } from '../useCallerRole';
import { roleGate, type RoleGate } from '../rbacGate';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** The substance floor the server applies. Mirrored so the form can SAY it, not guess it. */
const CONDITION_TEXT_MIN = 12;

/**
 * The one sentence a null verdict gets when the READ failed, used by both rows.
 *
 * Shared deliberately: `documented` and `all_verified` are null for the SAME reason on a
 * dead read, and two differently-worded copies of one reason is how they come to disagree.
 * The empty-population reason is NOT shared, because that one is specific to REQ-29.
 */
const NO_VERDICT_UNREAD =
  'No verdict — nothing was measured, so this is not a finding about the use case.';

/**
 * A write refusal, with the server's OWN sentence and the status that produced it.
 *
 * 409 AND 503 GET DISTINCT MESSAGES AND THAT IS THE WHOLE REASON THIS FUNCTION EXISTS.
 * They mean opposite things: a 409 says the state has already moved and the operator should
 * stop, a 503 says nothing about the request is wrong and the same payload would have
 * worked a second earlier. Collapsing them into one "failed" toast sends the operator to
 * fix the wrong thing - and a 503 rendered as a conflict would have them hunting for a
 * verification that never happened.
 *
 * The server `detail` is surfaced rather than replaced: each route writes its own reason,
 * and the backend's own docstring argues that the four codes exist precisely so they are
 * not collapsed.
 *
 * EXPORTED so the 409/503 split can be graded without driving a failing write. It is pure,
 * which is the only reason that is possible.
 */
export function conditionWriteRefusal(e: unknown): string {
  const err = e as { response?: { status?: number; data?: { detail?: unknown } } };
  const status = err.response?.status;
  const detail = typeof err.response?.data?.detail === 'string' ? err.response.data.detail : null;
  const fallback = e instanceof Error ? e.message : 'The write was refused.';
  if (status === 409) {
    return `Already verified (409). ${detail ?? 'This condition already carries a verification.'} `
      + 'The first verifier and instant are kept on purpose: a second verification would '
      + 'overwrite the only evidence that anybody independent checked the obligation.';
  }
  if (status === 503) {
    return `The conditions store could not be read (503), so the verification was REFUSED `
      + `rather than applied. ${detail ?? ''} Nothing about this request is wrong — the same `
      + 'payload would have been accepted a second earlier. Nothing has changed; try again.';
  }
  if (status === 404) {
    return `No such condition under this use case (404). ${detail ?? ''}`;
  }
  if (status === 400 || status === 422) {
    return `Refused (${status}). ${detail ?? fallback}`;
  }
  return detail ?? fallback;
}

/** Icon + tone for a three-valued verdict. `null` is slate, never rose: it is not a failure. */
function verdictLook(v: boolean | null): { icon: IconName; cls: string } {
  if (v === true) return { icon: 'check-circle', cls: 'text-emerald-600' };
  if (v === false) return { icon: 'x-circle', cls: 'text-rose-600' };
  return { icon: 'minus-circle', cls: 'text-slate-400' };
}

/**
 * One gate requirement's answer: the label, the verdict, and the reason it reads that way.
 *
 * The REASON is required rather than optional. A verdict rendered alone is what gets read as
 * "this control is in place"; a null rendered alone is a dash nobody can act on.
 */
function VerdictRow({ requirement, label, verdict, sentence }: {
  requirement: string;
  label: string;
  verdict: boolean | null;
  sentence: string;
}) {
  const look = verdictLook(verdict);
  return (
    <div className="flex items-start gap-2 text-[11px]">
      <Icon name={look.icon} className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${look.cls}`} />
      <div className="min-w-0">
        <span className="font-mono text-[10px] text-slate-400 mr-1.5">{requirement}</span>
        <span className="font-medium text-slate-800">{label}</span>
        <div className="text-[10px] text-slate-600">{sentence}</div>
      </div>
    </div>
  );
}

/**
 * THE HONESTY BLOCK. Exported and PURE so it can be rendered at each of the four states
 * without a network read - an SSR render never runs `useEffect`, so a gate that could only
 * reach this through the panel's own fetch would grade the loading state instead.
 */
export function ConditionsVerdictBlock({ data }: { data: UseCaseConditionsResponse }) {
  // GATED ON THE READ, NOT MERELY BADGED. A badge beside a list does not stop the empty list
  // asserting a fact, and this is the pair the whole file exists to keep apart.
  if (!data.live) {
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <LiveDataBadge live={false} source={data.source} detail={data.note ?? undefined} />
          <span className="text-[11px] font-semibold text-slate-700">
            Conditions: {NOT_MEASURED}
          </span>
        </div>
        <div className="text-[11px] text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 space-y-1">
          <div>
            The approval-conditions store could not be read, so whether this use case has any
            conditions is unknown rather than none.
          </div>
          <div>
            Nothing is listed below because nothing was measured, not because there are no
            conditions. An empty list under a failed read is the absence of a measurement.
          </div>
          {data.note && <div className="text-slate-500">{data.note}</div>}
          <div className="text-slate-500">
            Read reported source <span className="font-mono">{data.source}</span>.
          </div>
        </div>
        <div className="space-y-1.5">
          <VerdictRow
            requirement="REQ-21"
            label="Conditions documented"
            verdict={null}
            sentence={NO_VERDICT_UNREAD}
          />
          <VerdictRow
            requirement="REQ-29"
            label="All conditions verified"
            verdict={null}
            sentence={NO_VERDICT_UNREAD}
          />
        </div>
      </div>
    );
  }

  const measuredAbsence = data.total === 0;
  const headline = measuredAbsence
    ? 'The store was read and this use case has no approval conditions recorded. That is a '
      + 'measured absence rather than a clean sheet.'
    : data.unverified > 0
      ? `${data.unverified} of ${data.total} recorded conditions are still unverified.`
      : `Every one of the ${data.total} recorded conditions has been verified.`;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <LiveDataBadge live={data.live} source={data.source} detail={data.note ?? undefined} />
        <span className="text-[11px] font-semibold text-slate-700 tabular-nums">
          {data.total} recorded · {data.verified} verified · {data.unverified} unverified
        </span>
      </div>
      <div className="text-[11px] text-slate-700">{headline}</div>
      {measuredAbsence && (
        // SAID SEPARATELY AND EXPLICITLY, because one fact gives two answers here and the
        // second one is the one that gets dropped. REQ-21 is unmet; REQ-29 is not met and
        // not unmet - it has no verdict.
        <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          Separately: &quot;all conditions verified&quot; has NO verdict here, because an
          empty set has nothing for the claim to range over. This is not a pass.
        </div>
      )}
      {data.note && <div className="text-[10px] text-slate-500">{data.note}</div>}
      <div className="space-y-1.5">
        <VerdictRow
          requirement="REQ-21"
          label="Conditions documented"
          verdict={data.documented}
          sentence={
            data.documented === true
              ? 'Yes — at least one condition is recorded against this use case.'
              : data.documented === false
                ? 'No — the store was read and found none. A measured absence, so this one is work somebody can do.'
                : NO_VERDICT_UNREAD
          }
        />
        <VerdictRow
          requirement="REQ-29"
          label="All conditions verified"
          verdict={data.all_verified}
          sentence={
            data.all_verified === true
              ? `Yes — all ${data.total} recorded conditions carry a verification with an actor and an instant.`
              : data.all_verified === false
                ? `No — ${data.unverified} of ${data.total} are still unverified.`
                : 'No verdict — there is nothing to verify. Reporting a pass would be the vacuous truth the source platform shipped.'
          }
        />
      </div>
    </div>
  );
}

/**
 * The approval decisions attributed to this use case, with the floors beside them.
 *
 * Exported and pure for the same reason as the block above.
 */
export function AttributedApprovalsBlock({ data }: { data: UseCaseApprovalsResponse }) {
  if (!data.live) {
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <LiveDataBadge live={false} source={data.source} detail={data.note ?? undefined} />
          <span className="text-[11px] font-semibold text-slate-700">
            Approval decisions: {NOT_MEASURED}
          </span>
        </div>
        <div className="text-[11px] text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 space-y-1">
          <div>
            The approval store could not be read, so no decision count is available for this
            use case. Every figure is unknown rather than zero.
          </div>
          {data.note && <div className="text-slate-500">{data.note}</div>}
        </div>
        <VerdictRow
          requirement="REQ-20"
          label="Approval decision recorded"
          verdict={null}
          sentence={NO_VERDICT_UNREAD}
        />
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <LiveDataBadge live={data.live} source={data.source} detail={data.note ?? undefined} />
        <span className="text-[11px] font-semibold text-slate-700 tabular-nums">
          {data.total} attributed · {data.pending} pending · {data.approved} approved ·{' '}
          {data.denied} denied · {data.withdrawn} withdrawn
        </span>
      </div>

      <VerdictRow
        requirement="REQ-20"
        label="Approval decision recorded"
        verdict={data.decision_recorded}
        sentence={
          data.decision_recorded === true
            ? 'Yes — at least one approve/deny decision was recorded by an approver and attributed to this use case.'
            : data.decision_recorded === false
              ? 'No — a complete read of the queue found no recorded decision attributed to this use case.'
              : data.truncated
                ? 'No verdict — the read did not reach the end of the table, so every figure here is a floor and a False could be contradicted by the rows that were not read.'
                : NO_VERDICT_UNREAD
        }
      />

      {/* THE FLOOR, RENDERED UNCONDITIONALLY BESIDE THE COUNT.
          A zero recorded-decision count must never appear on its own: the attribution is
          sparse, so unattributed recorded decisions store-wide could be about this use case,
          and the count is a floor whatever its value. Rendering the remainder only when the
          count is zero would make the floor look like a special case rather than the rule. */}
      <div className="text-[11px] text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 space-y-1">
        <div className="tabular-nums">
          <span className="font-semibold">{data.decided_recorded}</span> recorded decision(s)
          attributed here — a FLOOR, not a total.{' '}
          <span className="font-semibold">{data.unattributed_decided}</span> recorded
          decision(s) store-wide carry no use-case attribution at all, and any of them could
          be about this use case.
        </div>
        <div className="tabular-nums">
          <span className="font-semibold">{data.decided_auto}</span> auto-approval(s) are
          counted separately: audit-only rows written at creation by the registry or deploy
          path, which are decisions nobody took and can never satisfy REQ-20.
          {data.decided_unknown > 0 && (
            <span>
              {' '}
              <span className="font-semibold">{data.decided_unknown}</span> decided row(s)
              predate the provenance field, so where their decision came from is unknown
              rather than recorded.
            </span>
          )}
        </div>
        <div className="text-slate-500 tabular-nums">
          Denominator: {data.store_total} queue row(s) read store-wide, of which{' '}
          {data.unattributed_total} carry no attribution of any status.
        </div>
        {data.truncated && (
          <div className="text-amber-800">
            The scan did not reach the end of the table, so every figure above is a floor.
          </div>
        )}
        {data.note && <div className="text-slate-500">{data.note}</div>}
      </div>

      <div className="text-[11px] text-slate-700">
        {data.decided_review_bodies.length === 0 ? (
          <span>
            No body has recorded a decision for this use case. REQ-17 asks which committee
            reviewed it, and that is a different question from whether any decision exists —
            an auto-approval names no body that decided anything.
          </span>
        ) : (
          <span>
            Recorded by:{' '}
            {data.decided_review_bodies.map((b, i) => (
              <span key={b} className="font-medium text-slate-800">
                {i > 0 ? ', ' : ''}
                {b}
              </span>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Record a condition. OPERATOR.
 *
 * THE CHARACTER REQUIREMENT IS VISIBLE RATHER THAN A SILENT DISABLE. The server refuses
 * anything under the substance floor with a 422, and a dead button with no stated reason is
 * the shape an operator reads as a broken screen. There is deliberately no `state` control:
 * a condition that could be born verified would let one call both impose an obligation and
 * discharge it.
 *
 * EXPORTED, and it renders entirely on the first paint, so a gate can assert that a
 * read-only caller sees the blocker SENTENCE and not merely a dead button.
 */
export function AddConditionForm({ useCaseId, gate, onAdded }: {
  useCaseId: string;
  gate: RoleGate;
  onAdded: () => void;
}) {
  const [text, setText] = useState('');
  const [sourceRequestId, setSourceRequestId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const trimmed = text.trim();
  const tooShort = trimmed.length < CONDITION_TEXT_MIN;

  const submit = async () => {
    if (tooShort) return;
    setSubmitting(true);
    setErr(null);
    setOk(null);
    try {
      await useCasePortfolioApi.addCondition(useCaseId, {
        text: trimmed,
        // Only when typed. A blank here would record a link to a queue row that does not
        // exist, and a wrong link reads as provenance.
        ...(sourceRequestId.trim() ? { source_approval_request_id: sourceRequestId.trim() } : {}),
      });
      setOk('Recorded, unverified. A verification is a second call by a second actor.');
      setText('');
      setSourceRequestId('');
      onAdded();
    } catch (e: unknown) {
      setErr(conditionWriteRefusal(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="border-t border-slate-200/60 pt-3 space-y-2">
      <div className="text-xs font-semibold text-slate-900">Record a condition</div>
      <div className="text-[10px] text-slate-500">
        The obligation itself, in enough words that whoever discharges it later can tell
        whether they have. The server stamps who recorded it and when; a client-supplied
        author on a governance record is a client-supplied audit trail.
      </div>
      <textarea
        value={text}
        onChange={e => setText(e.target.value)}
        rows={2}
        maxLength={2000}
        aria-label="Condition text"
        placeholder="e.g. Quarterly bias re-test signed off by the model owner before each release"
        className="w-full border border-slate-300 rounded-lg px-2 py-1.5 text-xs"
      />
      <div className="text-[10px] text-slate-500 tabular-nums">
        {tooShort
          ? `At least ${CONDITION_TEXT_MIN} characters are required and ${trimmed.length} have been typed. `
            + 'The floor is not a quality bar — it stops the field being used as a checkbox, '
            + 'because "TBD" or "ok" cannot be discharged or disputed later.'
          : `${trimmed.length} characters. Maximum 2000.`}
      </div>
      <label className="block text-[10px] text-slate-600">
        Source approval request id <span className="text-slate-400">(optional)</span>
        <input
          value={sourceRequestId}
          onChange={e => setSourceRequestId(e.target.value)}
          placeholder="the queue row this came out of, if there was one"
          className="mt-0.5 w-full border border-slate-300 rounded px-2 py-1 text-xs font-mono"
        />
      </label>
      {!gate.allowed && gate.reason && (
        <div className="flex items-start gap-2 text-[10px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2 py-1.5">
          <Icon name="lock-closed" className="w-3 h-3 mt-0.5 shrink-0 text-slate-400" />
          <span>{gate.reason}</span>
        </div>
      )}
      {err && (
        <div className="text-[10px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1.5">
          {err}
        </div>
      )}
      {ok && (
        <div className="text-[10px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-2 py-1.5">
          {ok}
        </div>
      )}
      <button
        type="button"
        onClick={submit}
        disabled={!gate.allowed || tooShort || submitting}
        className="text-xs px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400"
      >
        {submitting ? 'Recording…' : 'Record condition'}
      </button>
    </div>
  );
}

/**
 * One condition, with its verification state and - while unverified - the verify control.
 *
 * `verified_by` / `verified_at` are rendered beside the state because the only interesting
 * question about a condition is whether anybody INDEPENDENT checked it, and a state without
 * an actor renders as a verification by a blank.
 *
 * EXPORTED so both states can be rendered directly. The verify FORM sits behind a toggle,
 * so a static render reaches the collapsed state only — that limit is stated rather than
 * discovered later, and the form's own gating is graded through `AddConditionForm`, which
 * renders its blocker on the first paint.
 */
export function ConditionRow({ useCaseId, condition, gate, onVerified }: {
  useCaseId: string;
  condition: ApprovalCondition;
  gate: RoleGate;
  onVerified: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const verified = condition.state === 'verified';

  const submit = async () => {
    setSubmitting(true);
    setErr(null);
    try {
      await useCasePortfolioApi.verifyCondition(useCaseId, condition.condition_id, { note });
      setOpen(false);
      setNote('');
      onVerified();
    } catch (e: unknown) {
      // 409 and 503 arrive here with DIFFERENT sentences and are not collapsed.
      setErr(conditionWriteRefusal(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="py-2 space-y-1">
      <div className="flex items-start gap-2">
        <Icon
          name={verified ? 'check-circle' : 'exclamation-triangle'}
          className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${verified ? 'text-emerald-600' : 'text-amber-600'}`}
        />
        <div className="min-w-0 flex-1">
          <div className="text-[11px] text-slate-800">{condition.text}</div>
          <div className="text-[10px] text-slate-500">
            Set by {condition.set_by} on {condition.set_at.slice(0, 10)}
            {condition.source_approval_request_id
              ? <span> · from approval <span className="font-mono">{condition.source_approval_request_id}</span></span>
              : <span> · no approval row cited, so this came from outside the queue</span>}
          </div>
          <div className="text-[10px]">
            {verified ? (
              <span className="text-emerald-700">
                Verified by {condition.verified_by ?? 'an unrecorded actor'} on{' '}
                {(condition.verified_at ?? '').slice(0, 10) || 'an unrecorded date'}
                {condition.verification_note ? ` · ${condition.verification_note}` : ' · no evidence note recorded'}
              </span>
            ) : (
              <span className="text-amber-700">
                Unverified — outstanding since it was imposed. Nobody has recorded a discharge.
              </span>
            )}
          </div>
        </div>
        {!verified && !open && (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="text-[10px] text-indigo-700 hover:underline shrink-0"
          >
            Record verification
          </button>
        )}
      </div>
      {!verified && open && (
        <div className="ml-5 border border-slate-200 rounded-lg bg-slate-50/70 p-2 space-y-2 max-w-xl">
          <div className="text-[10px] text-slate-500">
            The server stamps who verified it and when. A note is optional on purpose: a
            mandatory note on every discharge produces &quot;done&quot; on every row, which
            looks like evidence.
          </div>
          <input
            value={note}
            onChange={e => setNote(e.target.value)}
            maxLength={2000}
            aria-label="Verification note"
            placeholder="Optional evidence or caveat"
            className="w-full border border-slate-300 rounded px-2 py-1 text-xs"
          />
          {!gate.allowed && gate.reason && (
            <div className="flex items-start gap-2 text-[10px] text-slate-600 bg-white border border-slate-200 rounded px-2 py-1.5">
              <Icon name="lock-closed" className="w-3 h-3 mt-0.5 shrink-0 text-slate-400" />
              <span>{gate.reason}</span>
            </div>
          )}
          {err && (
            <div className="text-[10px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1.5">
              {err}
            </div>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={submit}
              disabled={!gate.allowed || submitting}
              className="text-[11px] px-2.5 py-1 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400"
            >
              {submitting ? 'Recording…' : 'Verify'}
            </button>
            <button
              type="button"
              onClick={() => { setOpen(false); setErr(null); }}
              className="text-[11px] text-slate-500 hover:text-slate-800"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The condition list, GATED ON THE READ rather than on the row count.
 *
 * EXTRACTED AFTER A SURVIVING MUTATION. The gate used to be `{conditions?.live && …}` in the
 * panel's own JSX, which a static render never reaches, so loosening it to `{conditions && …}`
 * - rendering rows out of a failed read - killed no test. The rule now lives with the list it
 * governs and can be rendered on its own.
 *
 * `live` IS ABOUT THE READ, NOT THE ROWS. The backend returns an empty list on a failed read
 * today, so the realistic blast radius is small - but the response TYPE permits rows beside
 * `live: false`, and a surface that renders them would be publishing stale content under a
 * Demo badge. The gate is cheap and the type is the thing that has to be safe.
 */
export function ConditionsList({ useCaseId, data, gate, onVerified }: {
  useCaseId: string;
  data: UseCaseConditionsResponse;
  gate: RoleGate;
  onVerified: () => void;
}) {
  if (!data.live || data.conditions.length === 0) return null;
  return (
    <div className="border-t border-slate-200/60 divide-y divide-slate-100">
      {data.conditions.map(c => (
        <ConditionRow
          key={c.condition_id}
          useCaseId={useCaseId}
          condition={c}
          gate={gate}
          onVerified={onVerified}
        />
      ))}
    </div>
  );
}

export default function UseCaseConditionsPanel({ useCaseId }: { useCaseId: string }) {
  const [conditions, setConditions] = useState<UseCaseConditionsResponse | null>(null);
  const [approvals, setApprovals] = useState<UseCaseApprovalsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [conditionsError, setConditionsError] = useState<string | null>(null);
  const [approvalsError, setApprovalsError] = useState<string | null>(null);

  // ROLE GATING. Both writes are OPERATOR server-side. `roleLevel === null` is UNKNOWN and
  // keeps its own sentence, because defaulting it to VIEWER would tell an admin they lack a
  // role they hold, and defaulting it to permitted offers an act the server will refuse.
  const { roleLevel } = useCallerRole();
  const gate = roleGate(roleLevel, 'OPERATOR', 'Recording an approval condition');

  const load = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    // SETTLED SEPARATELY, NOT `Promise.all`. These are two different reads answering two
    // different questions; failing both because one failed would turn one outage into two
    // unknowns, and the conditions store is the one this panel exists to write.
    Promise.allSettled([
      useCasePortfolioApi.conditions(useCaseId),
      useCasePortfolioApi.approvals(useCaseId),
    ]).then(([c, a]) => {
      if (cancelled) return;
      if (c.status === 'fulfilled') { setConditions(c.value); setConditionsError(null); } else {
        // Left NULL rather than replaced with an empty response. An empty
        // `UseCaseConditionsResponse` would render as a measured absence, which is exactly
        // the pair this file refuses to collapse.
        setConditions(null);
        setConditionsError(
          c.reason instanceof Error ? c.reason.message : 'The conditions read failed.',
        );
      }
      if (a.status === 'fulfilled') { setApprovals(a.value); setApprovalsError(null); } else {
        setApprovals(null);
        setApprovalsError(
          a.reason instanceof Error ? a.reason.message : 'The approvals read failed.',
        );
      }
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [useCaseId]);

  useEffect(() => load(), [load]);

  return (
    <div className={`${CARD} p-4 space-y-3`}>
      <div>
        <div className="text-sm font-semibold text-slate-900">
          Approval conditions and decisions
        </div>
        <div className="text-[11px] text-slate-500">
          The obligations imposed at an approval, whether anybody has discharged them, and
          which decisions the queue has attributed to this use case. &quot;Conditions
          documented&quot; and &quot;all conditions verified&quot; are two separate answers
          and are never folded into one.
        </div>
      </div>

      {loading && <div className="text-[11px] text-slate-500">Reading the conditions store…</div>}

      {!loading && (
        <div className="space-y-3">
          {conditions ? (
            <ConditionsVerdictBlock data={conditions} />
          ) : (
            <div className="flex items-start gap-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
              <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                The conditions read did not complete, so nothing is shown in its place —
                neither a verdict nor an empty list. {conditionsError}
              </span>
            </div>
          )}

          {/* The list gates itself on the read — see `ConditionsList`. */}
          {conditions && (
            <ConditionsList
              useCaseId={useCaseId}
              data={conditions}
              gate={gate}
              onVerified={load}
            />
          )}

          <AddConditionForm useCaseId={useCaseId} gate={gate} onAdded={load} />

          <div className="border-t border-slate-200/60 pt-3">
            <div className="text-xs font-semibold text-slate-900 mb-1.5">
              Approval decisions attributed to this use case
            </div>
            {approvals ? (
              <AttributedApprovalsBlock data={approvals} />
            ) : (
              <div className="flex items-start gap-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>
                  The approvals read did not complete, so no decision count is shown — not
                  even a zero. {approvalsError}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

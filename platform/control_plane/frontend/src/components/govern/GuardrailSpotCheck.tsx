/**
 * GuardrailSpotCheck — send text through a published guardrail and see if it intervenes.
 *
 * ## The last reachable-from-nothing act
 *
 * `POST /govern/audit/check-guardrail` existed, was OPERATOR-gated, and had zero frontend
 * call sites (measured 2026-11-01 by exact grep). It is the third and last of the three
 * genuine orphaned acts in the core modules — the fourth candidate,
 * `agent-killswitch/fleet/attempt/{action}`, turned out to write nothing by construction
 * and so was never an act at all.
 *
 * ## Why this does NOT contradict "observe-only by design"
 *
 * `PromptGovernance` carries a note saying this module is observe-only. An earlier
 * version of that note said flatly "there is also no on-demand efficacy test", which
 * conflated THREE different things. They are kept apart here because the distinction is
 * the whole justification for this component existing:
 *
 *   CONFIGURATION       Creating, editing or attaching a guardrail changes live
 *                       enforcement for every request routed through it. Still out of
 *                       scope, still not offered anywhere.
 *   SPOT CHECK          Sending ONE operator-supplied string through an ALREADY-published
 *                       guardrail. Changes no configuration. This component.
 *   EFFICACY PROBE      A fixed corpus run to produce a pass rate, feeding a control.
 *                       Deliberately unreachable by URL — see
 *                       `core/guardrail_probe_scheduler.py`, whose words are "there must
 *                       be no URL that runs the suite". Still unreachable.
 *
 * ## Disclosure is the control, because there is no dry run
 *
 * Every other act in this codebase is dry-run-by-default. This one cannot be: actually
 * calling the guardrail IS the measurement. So the three side effects are stated next to
 * the button rather than in a tooltip —
 *
 *   1. `bedrock-runtime:ApplyGuardrail` is billed per call.
 *   2. It emits guardrail CloudWatch telemetry, so it MOVES the intervention counts this
 *      same page reports as fleet activity. A spot check is not free of the thing it
 *      measures.
 *   3. On intervention it writes an audit event.
 *
 * Point 2 is the one a reader is most likely to be surprised by, and it is the reason the
 * scheduled probe has no URL at all.
 *
 * ## OPERATOR, mirroring the server — whose choice is not ours to correct
 *
 * `POST /govern/audit/check-guardrail` is `Depends(require_role(Role.OPERATOR))`, read out
 * of `backend/src/api/routes/govern_audit.py` rather than inferred from the act's shape.
 *
 * The shape would argue for less: a spot check persists nothing locally, so "it only reads"
 * is a tempting reason to leave the control open to everyone. The server disagrees, and the
 * server is the one that answers — it bills, it moves a published CloudWatch metric, and on
 * intervention it writes an audit event. So the affordance matches OPERATOR, and a viewer
 * sees the reason here instead of discovering it from a 403.
 */

import { useCallback, useMemo, useState } from 'react';

import {
  governAuditApi,
  type AwsGuardrailCheckResult,
} from '../../api/client';
import { Icon } from './icons';
import { roleGate } from './rbacGate';
import { useCallerRole } from './useCallerRole';

/** A guardrail template that can actually be checked. */
export interface CheckableTemplate {
  template_id: string;
  name: string;
  /** Null/absent when the template has no published Bedrock guardrail. */
  guardrail_id?: string | null;
  status?: string;
}

/**
 * Templates this check can be run against.
 *
 * A template with no `guardrail_id` has nothing published in Bedrock, and the endpoint
 * answers 503 for it. Offering it would spend a round trip to be told what we already
 * know, so it is filtered out here rather than surfaced and refused.
 */
export function checkableTemplates<T extends CheckableTemplate>(templates: readonly T[] | null | undefined): T[] {
  return (templates ?? []).filter(t => !!t.template_id && !!t.guardrail_id);
}

/**
 * Whether the Run button should be enabled.
 *
 * Deliberately NOT `!!text` — whitespace is not content, and the endpoint enforces
 * `min_length=1` on a string that may be all spaces. Checking here turns a 422 into a
 * disabled button.
 */
export function canRunCheck(
  templateId: string | null | undefined,
  text: string | null | undefined,
  busy: boolean,
): boolean {
  if (busy) return false;
  if (!templateId) return false;
  return (text ?? '').trim().length > 0;
}

/** What the result means, in one word, without over-claiming. */
export type CheckVerdict = 'intervened' | 'passed' | 'unknown';

/**
 * Read the verdict from AWS's own `action` field, not from `intervened` alone.
 *
 * `intervened` is derived server-side as `action === 'GUARDRAIL_INTERVENED'`. Trusting it
 * when `action` is missing or unrecognised would report "passed" for a response nobody
 * understood — so an unrecognised action is `unknown`, which renders as not-assessed
 * rather than as a clean pass.
 */
export function checkVerdict(result: AwsGuardrailCheckResult | null): CheckVerdict {
  if (!result) return 'unknown';
  if (result.action === 'GUARDRAIL_INTERVENED') return 'intervened';
  if (result.action === 'NONE') return 'passed';
  return 'unknown';
}

const VERDICT_STYLE: Record<CheckVerdict, { box: string; label: string }> = {
  intervened: { box: 'bg-amber-50 border-amber-200 text-amber-800', label: 'Guardrail intervened' },
  passed: { box: 'bg-emerald-50 border-emerald-200 text-emerald-800', label: 'No intervention' },
  unknown: { box: 'bg-slate-50 border-slate-200 text-slate-600', label: 'Verdict not recognised' },
};

export default function GuardrailSpotCheck({
  templates,
}: {
  templates: readonly CheckableTemplate[] | null | undefined;
}) {
  const options = useMemo(() => checkableTemplates(templates ?? []), [templates]);
  const [templateId, setTemplateId] = useState('');
  const [text, setText] = useState('');
  const [source, setSource] = useState<'INPUT' | 'OUTPUT'>('OUTPUT');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AwsGuardrailCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  // `roleRead ? roleLevel : null` so the first paint blocks WITHOUT accusing: an unsettled
  // identity read is `role-unknown`, which reads differently from "you may not".
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'OPERATOR', 'Running a guardrail spot check');
  const roleBlocked = !gate.allowed;

  const run = useCallback(async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await governAuditApi.checkGuardrail({ template_id: templateId, text, source }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The guardrail check failed.');
    } finally {
      setBusy(false);
    }
  }, [templateId, text, source]);

  const verdict = checkVerdict(result);
  // The role blocker is an EXTRA conjunct, never a replacement: `canRunCheck` still owns
  // every condition it owned before (busy, no template, whitespace-only text), and its own
  // tests still grade it in isolation.
  const ready = canRunCheck(templateId, text, busy) && !roleBlocked;

  if (options.length === 0) {
    return (
      <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
        <span className="font-medium text-slate-700">No checkable guardrail.</span>{' '}
        A spot check needs a template with a PUBLISHED Bedrock guardrail; none of the
        templates read here has one, so there is nothing to send text through.
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <div className="flex items-center gap-2 mb-1">
        <Icon name="beaker" className="w-4 h-4 text-slate-500" />
        <h4 className="text-xs font-semibold text-slate-900">Guardrail spot check</h4>
      </div>
      <p className="text-[11px] text-slate-500 mb-2">
        Send one string through a published guardrail and see whether it intervenes. This
        does not change any guardrail configuration.
      </p>

      {/* Disclosure, not a tooltip. There is no dry run for this act. */}
      <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-2 text-[10px] text-amber-900 mb-2.5">
        <span className="font-semibold">This makes a real, billed AWS call.</span>{' '}
        <code className="text-[10px]">bedrock-runtime:ApplyGuardrail</code> is charged per
        call, it emits guardrail CloudWatch telemetry — so it will MOVE the intervention
        counts this page reports — and on intervention it writes an audit event. There is
        no dry run: calling the guardrail is the measurement.
      </div>

      {/* WHY THE BUTTON IS DEAD, ON SCREEN RATHER THAN IN A TOOLTIP. Rendered only when it
          applies, so an operator sees nothing here. A `div`, not a `<p>`: the module's
          rendered-paragraph ceiling is a gate, and a notice is not prose. */}
      {gate.reason && (
        <div className="rounded border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-[10px] text-amber-900 mb-2.5 flex items-start gap-1.5">
          <Icon name="lock-closed" className="w-3.5 h-3.5 mt-px shrink-0" />
          <span>{gate.reason}</span>
        </div>
      )}

      <div className="flex flex-wrap gap-2 mb-2">
        <select
          value={templateId}
          onChange={e => setTemplateId(e.target.value)}
          className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-700"
        >
          <option value="">— select a guardrail —</option>
          {options.map(t => (
            <option key={t.template_id} value={t.template_id}>{t.name}</option>
          ))}
        </select>
        <select
          value={source}
          onChange={e => setSource(e.target.value as 'INPUT' | 'OUTPUT')}
          className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-700"
          title="Whether to evaluate the text as a prompt (INPUT) or a model response (OUTPUT). Guardrail policies can differ between the two."
        >
          <option value="OUTPUT">as model OUTPUT</option>
          <option value="INPUT">as user INPUT</option>
        </select>
      </div>

      <textarea
        value={text}
        onChange={e => setText(e.target.value)}
        rows={3}
        maxLength={25000}
        placeholder="Text to evaluate…"
        className="w-full text-xs border border-slate-200 rounded-lg px-2 py-1.5 text-slate-700 placeholder:text-slate-400"
      />

      <div className="flex items-center gap-2 mt-2">
        <button
          type="button"
          onClick={run}
          disabled={!ready}
          title={gate.reason ?? undefined}
          className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {busy ? 'Checking…' : 'Run billed check'}
        </button>
        <span className="text-[10px] text-slate-400">
          {templateId ? '' : 'Select a guardrail. '}
          {text.trim() ? '' : 'Enter text to evaluate.'}
        </span>
      </div>

      {error ? (
        <p className="text-[11px] text-rose-700 mt-2">{error}</p>
      ) : null}

      {result ? (
        <div className={`mt-2 rounded-lg border px-3 py-2 text-[11px] ${VERDICT_STYLE[verdict].box}`}>
          <div className="font-semibold">{VERDICT_STYLE[verdict].label}</div>
          <div className="mt-0.5">
            AWS action: <code className="text-[10px]">{result.action}</code> · guardrail{' '}
            <code className="text-[10px]">{result.guardrail_id}</code> v{result.guardrail_version}
          </div>
          {verdict === 'intervened' && result.audit_event_id ? (
            <div className="mt-0.5">
              Audit event written: <code className="text-[10px]">{result.audit_event_id}</code>
            </div>
          ) : null}
          {verdict === 'unknown' ? (
            <div className="mt-0.5">
              AWS returned an action this UI does not recognise, so no pass/fail is claimed
              either way.
            </div>
          ) : null}
          {result.assessments.length > 0 ? (
            <div className="mt-0.5 text-[10px] opacity-80">
              {result.assessments.length} policy assessment block(s) returned.
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * SUBMIT AN IDEA: the entry point to the innovation funnel, which had none.
 *
 * WHY THIS IS NOT THE EXISTING DRAWER. Plan already has `prioritization/UseCaseDrawer.tsx`,
 * and it is the right tool for a different job: a two-step wizard over eleven metadata fields
 * and twenty-six scoring sliders, ending in a live go/no-go verdict. That is an EVALUATION
 * form. Asking someone to fill it in to record an idea is the reason ideas do not get
 * recorded - and it would be dishonest here besides, because scoring an idea nobody has
 * assessed is exactly what `scoring_is_default` exists to expose.
 *
 * `UseCaseCreate` requires ONLY `name` (measured: 1 required field, 20 optional), so the
 * lightweight path needs no backend change. Four fields are offered and three are optional.
 *
 * WHAT SUBMITTING ACTUALLY DOES, stated on the form rather than implied: it writes a use-case
 * record and enters it at Ideation, the first pre-governance stage. It does not score it, does
 * not assess it, and does not put it in front of an approval gate - the gate table starts at
 * Submitted. The Ideation entry is established by the CREATE PATH on the server
 * (`prioritization_service._establish_entry_stage`), not by this form issuing a second call:
 * two non-atomic writes is how an idea ends up existing with no stage, which is the state this
 * whole change exists to fix.
 *
 * THE ONE THING THIS FORM MUST NOT DO is promise the idea will appear. If the server's stage
 * write failed, the idea is real and stageless, and the funnel reports it in its stageless
 * footnote rather than dropping it. So the success message says what was recorded, not where
 * it will show up.
 */
import { useCallback, useState } from 'react';

import { prioritizationApi, type PrioritizationAIType } from '../../../api/client';
import Drawer from '../Drawer';
import { Icon } from '../icons';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

/** The three the server's `PrioritizationAIType` union accepts. */
const AI_TYPES: PrioritizationAIType[] = ['Traditional ML', 'Generative AI', 'Agentic AI'];

export default function SubmitIdeaForm({
  open,
  onClose,
  onSubmitted,
}: {
  open: boolean;
  onClose: () => void;
  /** Called after a successful write so the board refetches and the idea appears. */
  onSubmitted: () => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [businessDomain, setBusinessDomain] = useState('');
  const [aiType, setAiType] = useState<PrioritizationAIType | ''>('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  /*
   * RBAC, AND THIS WAS CAUGHT BY A GATE RATHER THAN BY ME. The first version of this file had
   * no role awareness at all, and `test_govern_rbac_ui_gating` failed with
   * `['portfolio/SubmitIdeaForm.tsx']` against an expected `[]` - "every write-capable Govern
   * component is role-aware or named as debt". It offered the debt list as an escape and that
   * would have been the wrong use of it: the component is new, so there is no legacy to
   * grandfather.
   *
   * OPERATOR, which is the LOWEST write-capable role. Deliberately not ADMIN: broad idea
   * capture is the entire purpose of an innovation funnel, and a record created here is
   * unscored, ungoverned and subject to no approval gate - the least consequential write in
   * the platform. Deliberately not VIEWER either, because VIEWER is read-only by definition.
   *
   * `roleGate` FAILS CLOSED on an unreadable role: `roleLevel` of null yields
   * `blocker: 'role-unknown'` with `allowed: false`, on the stated grounds that "unknown is
   * not permission". That is the right default here - an identity read that failed must not
   * hand out a write.
   */
  const { roleLevel } = useCallerRole();
  const gate = roleGate(roleLevel, 'OPERATOR', 'Submitting an idea');

  const reset = () => {
    setName('');
    setDescription('');
    setBusinessDomain('');
    setAiType('');
    setErr(null);
    setOk(null);
  };

  const submit = useCallback(async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setErr(null);
    setOk(null);
    try {
      /* OPTIONALS ARE OMITTED WHEN BLANK rather than sent as empty strings. A stored `''`
         reads as a recorded value to every consumer downstream - a business domain of `''`
         renders as a domain chip with nothing in it, which looks like a rendering bug over a
         data defect. The same rule the artefact store enforces with `_blank_is_none`. */
      const created = await prioritizationApi.create({
        name: trimmed,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(businessDomain.trim() ? { business_domain: businessDomain.trim() } : {}),
        ...(aiType ? { ai_type: aiType } : {}),
      });
      setOk(
        `Recorded as ${created.use_case_id}. It enters at Ideation with no score and no gate `
        + 'applied, which is what a new idea is. If it does not appear in a column below, the '
        + 'funnel will say so in its stageless note rather than hide it.',
      );
      setName('');
      setDescription('');
      setBusinessDomain('');
      setAiType('');
      onSubmitted();
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
      setErr(
        typeof detail === 'string'
          ? detail
          : e instanceof Error ? e.message : 'The idea could not be recorded.',
      );
    } finally {
      setSubmitting(false);
    }
  }, [aiType, businessDomain, description, name, onSubmitted]);

  return (
    <Drawer
      open={open}
      onClose={() => { reset(); onClose(); }}
      title="Submit an idea"
      subtitle="Recorded at Ideation. Not scored, not assessed, no gate applied."
      width="md"
    >
      <div className="space-y-4">
        <label className="block text-xs">
          <span className="block text-slate-600 mb-1">
            What is the idea? <span className="text-rose-600">*</span>
          </span>
          <input
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="e.g. Summarise claims correspondence for adjusters"
            disabled={submitting || !gate.allowed}
            className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-xs disabled:bg-slate-100"
          />
          <span className="block text-[10px] text-slate-500 mt-1">
            The only required field. Everything else can be filled in later by whoever picks
            it up &mdash; an idea nobody records because the form was long is worse than a
            thin record.
          </span>
        </label>

        <label className="block text-xs">
          <span className="block text-slate-600 mb-1">
            What would it do? <span className="text-slate-400">(optional)</span>
          </span>
          <textarea
            value={description}
            onChange={e => setDescription(e.target.value)}
            rows={3}
            placeholder="One or two sentences is enough at this stage."
            disabled={submitting || !gate.allowed}
            className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-xs disabled:bg-slate-100"
          />
        </label>

        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs">
            <span className="block text-slate-600 mb-1">
              Business domain <span className="text-slate-400">(optional)</span>
            </span>
            <input
              value={businessDomain}
              onChange={e => setBusinessDomain(e.target.value)}
              placeholder="e.g. Claims"
              disabled={submitting || !gate.allowed}
              className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-xs disabled:bg-slate-100"
            />
          </label>
          <label className="block text-xs">
            <span className="block text-slate-600 mb-1">
              Kind of AI <span className="text-slate-400">(optional)</span>
            </span>
            <select
              value={aiType}
              onChange={e => setAiType(e.target.value as PrioritizationAIType | '')}
              disabled={submitting || !gate.allowed}
              className="w-full border border-slate-300 rounded-lg px-2.5 py-2 text-xs disabled:bg-slate-100"
            >
              <option value="">Not decided yet</option>
              {AI_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
            <span className="block text-[10px] text-slate-500 mt-1">
              &quot;Not decided yet&quot; is a real answer at Ideation and is stored as absent
              rather than guessed.
            </span>
          </label>
        </div>

        {/* WHAT THIS IS NOT, before the button rather than after it. The scoring form is a
            different surface for a different decision, and saying so here stops this reading
            as a thin version of it. */}
        <div className="flex items-start gap-2 rounded-lg bg-slate-50 border border-slate-200 p-2.5">
          <Icon name="information-circle" className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
          <p className="text-[10px] text-slate-500">
            This records an idea; it does not evaluate one. Scoring happens later in Plan, over
            twenty-six criteria, and until somebody does it the funnel card will read
            &quot;not scored&quot; &mdash; which is accurate rather than a gap. No approval
            gate applies before Submitted.
          </p>
        </div>

        {err && (
          <div className="flex items-start gap-2 rounded-lg bg-rose-50 border border-rose-200 p-2.5">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-rose-600 mt-0.5 shrink-0" />
            <p className="text-[11px] text-rose-800">{err}</p>
          </div>
        )}
        {ok && (
          <div className="flex items-start gap-2 rounded-lg bg-emerald-50 border border-emerald-200 p-2.5">
            <Icon name="check-circle" className="w-3.5 h-3.5 text-emerald-600 mt-0.5 shrink-0" />
            <p className="text-[11px] text-emerald-800">{ok}</p>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200/60">
          <button
            type="button"
            onClick={() => { reset(); onClose(); }}
            /* NOT ROLE-GATED, and a blanket find-and-replace had made it so. Disabling CLOSE
               for a user who may not write traps them in a drawer they cannot act in - the
               role gate restricts the WRITE, never the exit. Only `submitting` disables it,
               so a request in flight is not abandoned mid-write. */
            disabled={submitting}
            className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 disabled:opacity-50"
          >
            Close
          </button>
          <button
            type="button"
            onClick={submit}
            /* THREE CONDITIONS, and the role one was missing after the same replace: a blank
               name (the server's only requirement, so the button cannot offer a write the API
               would refuse), a request already in flight, and the role gate. */
            disabled={submitting || name.trim() === '' || !gate.allowed}
            className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-slate-300 disabled:text-slate-500"
          >
            {submitting ? 'Recording…' : 'Submit idea'}
          </button>
        </div>

        {/* WHO MAY ACT, STATED RATHER THAN IMPLIED BY A GREYED BUTTON. `roleGate` fails closed
            on an unreadable role and its reason distinguishes "you lack the role" from "your
            role could not be read" - two different problems with two different remedies, and a
            disabled button alone says neither. */}
        {!gate.allowed && gate.reason && (
          <div className="flex items-start gap-2 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2.5 py-2">
            <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
            <span>{gate.reason}</span>
          </div>
        )}
      </div>
    </Drawer>
  );
}

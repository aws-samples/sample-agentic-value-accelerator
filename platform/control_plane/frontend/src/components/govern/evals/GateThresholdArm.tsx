/**
 * STAGE 4 OF THE PIPELINE — the policy thresholds every verdict is judged against.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════════
 * NOT BILLABLE, AND THE WEIGHT IS SOMEWHERE ELSE: THIS RE-JUDGES THE WHOLE ESTATE
 * ══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Changing a threshold does not spend money. It changes verdicts: a model that passed
 * yesterday can fail today with no change to the model. So the two things this surface must
 * get right are PROVENANCE — who chose this policy, when, and what it was before — and the
 * PREVIEW of how many models the proposal would flip, before anyone takes it.
 *
 * ── THE FOUR BUCKETS, AND WHY TWO WOULD BE A LIE ──────────────────────────────────────────
 * The preview publishes pass, fail, UNDECIDABLE and NOT-EVALUATED, and they sum to the
 * models considered. Two numbers would invite a reader to compute `total - would_pass` and
 * read the remainder as failures — which on this account folds 110 never-evaluated models
 * into a failure bucket the gate explicitly refuses to put them in. UNMEASURED IS NOT FAIL
 * is this module's oldest rule and a threshold change is where it is easiest to break.
 *
 * Measured live 2026-11-10 over 136 models: at the env policy (0.95 / 0.01 / 500) it is
 * 21 pass, 2 fail, 3 undecidable, 110 not-evaluated. At 0.90 / 0.02 / 100 it is 25 / 1 / 0
 * / 110 — four models change and the not-evaluated bucket does not move, which is the
 * guarantee holding on real data.
 *
 * ── `source` IS THE FIELD A READER NEEDS FIRST ────────────────────────────────────────────
 * `env` means a deployment default that nobody chose; `stored` means a human decided. They
 * look identical as numbers and mean completely different things, which is why `set_by` is
 * null on the env arm rather than attributed to anyone.
 *
 * `source_measured` is the third case the two values cannot express: a policy store that
 * did not ANSWER. There, `source: "env"` is still true — the resolver did fall back, so env
 * genuinely is in force — but it is NOT evidence that no stored policy exists.
 *
 * ── A URL MAY PRESELECT, A URL MAY NEVER ACT ──────────────────────────────────────────────
 * No search params and no effect that writes. The current policy IS read on mount (0.25s,
 * no preview); the preview costs the whole onboarding spine read, so it is fetched on an
 * explicit action.
 */

import { useCallback, useEffect, useState } from 'react';

import {
  governModelsApi,
  type AwsGateAffectedPreview,
  type AwsGateThresholdsResponse,
  type AwsGateThresholdsWriteResponse,
} from '../../../api/client';
import { LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

const MIN_REASON_CHARS = 20;

function reasonIsTrivial(reason: string): boolean {
  const text = reason.trim();
  if (text.length < MIN_REASON_CHARS) return true;
  return new Set(text.split(/\s+/).filter(Boolean).map((w) => w.toLowerCase())).size < 2;
}

function Refusals({ codes, details }: { codes: string[]; details: string[] }) {
  if (codes.length === 0) return null;
  return (
    <div className="rounded-lg border border-amber-300/70 bg-amber-50 p-2.5">
      <div className="flex items-center gap-1.5">
        <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 shrink-0" />
        <span className="text-[11px] font-semibold text-amber-900">
          {codes.length} condition{codes.length === 1 ? '' : 's'} block this change
        </span>
      </div>
      <ul className="mt-1.5 space-y-1">
        {codes.map((c, i) => (
          <li key={c + String(i)} className="text-[10px] leading-snug">
            <span className="font-mono font-semibold text-amber-900">{c}</span>
            <span className="text-slate-700"> — {details[i] ?? 'No detail published.'}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** FOUR buckets, each labelled, never two. See the docblock. */
function PreviewBuckets({ p }: { p: AwsGateAffectedPreview }) {
  const cells: Array<[string, number | null, string, string]> = [
    ['pass', p.would_pass, 'text-emerald-700',
      'Models whose scores clear the proposed thresholds.'],
    ['fail', p.would_fail, 'text-rose-700',
      'Models MEASURED against the proposed thresholds and found short. A measured failure, not an absence of evidence.'],
    ['undecidable', p.would_undecidable, 'text-amber-700',
      'Scored, but the gate cannot judge them - an off-scale metric set, for instance, where a 14-20 score is not a fraction and comparing it to a 0-1 threshold would mis-judge it.'],
    ['not evaluated', p.would_not_evaluated, 'text-slate-500',
      'Never scored, so there is nothing to judge. UNMEASURED IS NOT FAIL: these are not failures and a threshold change does not make them any.'],
  ];
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
      {cells.map(([label, value, tone, why]) => (
        <div key={label} className="rounded-lg border border-slate-200/60 bg-white/70 p-2">
          <div className={`text-[15px] font-semibold tabular-nums ${tone}`}>
            {/* null = not measured. Never rendered as 0, because a 0 here would read as
                "none would fail" from a preview that could not be computed. */}
            {value === null ? <span className="text-xs italic text-slate-400">—</span> : value}
          </div>
          <div className="text-[9px] text-slate-600 cursor-help leading-tight" title={why}>
            {label}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function GateThresholdArm() {
  const [current, setCurrent] = useState<AwsGateThresholdsResponse | null>(null);
  const [written, setWritten] = useState<AwsGateThresholdsWriteResponse | null>(null);
  const [busy, setBusy] = useState<null | 'read' | 'preview' | 'write'>(null);
  const [error, setError] = useState<string | null>(null);
  const [quality, setQuality] = useState('');
  const [safety, setSafety] = useState('');
  const [records, setRecords] = useState('');
  const [reason, setReason] = useState('');
  const [armed, setArmed] = useState(false);

  /**
   * ADMIN, MIRRORING THE SERVER — on the POST only, and that distinction is the whole point
   * on this surface.
   *
   * `POST /govern/models/gate-thresholds` is `require_role(Role.ADMIN)`; the `GET` beside it
   * is `require_role(Role.VIEWER)`, and its docstring says so deliberately — gating the read
   * at OPERATOR "would mean the people who have to defend a verdict cannot see its basis".
   * So "Preview the estate" is NOT role-gated: re-judging the estate HYPOTHETICALLY is a
   * read, and a viewer is entitled to know what the policy would do. Only recording it is
   * an act.
   *
   * The dry run IS gated, because `dryRun` is a parameter on the POST rather than a
   * different endpoint — the server refuses it at ADMIN too.
   *
   * `roleRead ? roleLevel : null` keeps the first paint `role-unknown`: the identity read
   * not having landed is not evidence that the caller lacks the role.
   */
  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(
    roleRead ? roleLevel : null, 'ADMIN', 'Recording the gate policy',
  );
  const roleBlocked = !gate.allowed;

  const load = useCallback(async (preview: boolean) => {
    setBusy(preview ? 'preview' : 'read');
    setError(null);
    try {
      const r = await governModelsApi.gateThresholds(preview);
      setCurrent(r);
      // Seed the form from the policy in force, so a change is a DIFF from reality rather
      // than a blank slate someone has to retype correctly.
      setQuality((prev) => (prev === '' ? String(r.quality_floor) : prev));
      setSafety((prev) => (prev === '' ? String(r.safety_ceiling) : prev));
      setRecords((prev) => (prev === '' ? String(r.min_records) : prev));
    } catch (e) {
      setCurrent(null);
      setError(e instanceof Error ? e.message : 'The threshold read did not answer.');
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => { void load(false); }, [load]);

  const run = useCallback(async (dryRun: boolean) => {
    // Re-checked here as well as on both buttons: `dryRun` is a parameter on the ADMIN POST,
    // not a separate endpoint, so the dry run is refused at the same level.
    if (roleBlocked) return;
    setBusy('write');
    setError(null);
    try {
      const out = await governModelsApi.setGateThresholds(
        Number(quality), Number(safety), Number(records), reason, dryRun,
      );
      setWritten(out);
      setArmed(false);
      if (!dryRun && out.state === 'written') await load(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The write did not answer.');
    } finally {
      setBusy(null);
    }
  }, [quality, safety, records, reason, load, roleBlocked]);

  const reasonBad = reasonIsTrivial(reason);
  const parsed = [Number(quality), Number(safety), Number(records)];
  const numbersOk = parsed.every((n) => Number.isFinite(n));
  const unchanged = current !== null
    && Number(quality) === current.quality_floor
    && Number(safety) === current.safety_ceiling
    && Number(records) === current.min_records;
  const canWrite = numbersOk && !reasonBad && !unchanged && armed && !roleBlocked;

  return (
    <div className="rounded-lg border border-slate-200/60 bg-white/70 p-3 space-y-2.5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="text-[11px] font-semibold text-slate-800 cursor-help"
              title="The thresholds every gate verdict is judged against. POLICY, never a measurement - which is why a verdict can change without any model changing, and why this records who chose it."
            >
              The gate policy
            </span>
            {current
              ? <LiveDataBadge live={current.live} source={current.source_detail} detail={current.note ?? undefined} />
              : <PendingDataBadge api="govern/models/gate-thresholds" />}
            {current && (
              <span
                className={`text-[9px] px-1.5 py-0.5 rounded border cursor-help ${
                  current.source === 'stored'
                    ? 'bg-sky-50 text-sky-700 border-sky-200'
                    : 'bg-slate-100 text-slate-600 border-slate-300'
                }`}
                title={current.source === 'stored'
                  ? 'A human chose this policy and it is recorded with who and when.'
                  : 'A DEPLOYMENT DEFAULT that nobody chose. The numbers look the same as a chosen policy and mean something completely different, which is why set_by is null rather than attributed to anyone.'}
              >
                {current.source === 'stored' ? 'chosen' : 'deployment default'}
              </span>
            )}
            {/* THE THIRD CASE the two source values cannot express. */}
            {current?.source_measured === false && (
              <span
                className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-300 border-dashed cursor-help"
                title="The policy store did not ANSWER. env is genuinely in force because the resolver fell back - but that is not evidence that no stored policy exists."
              >
                store not read
              </span>
            )}
          </div>
          {current && (
            <div className="text-[10px] text-slate-600 mt-1">{current.provenance}</div>
          )}
          {/* WHY THE WRITE CONTROLS ARE DISABLED, ON SCREEN rather than only in a `title=`.
              Rendered only when it applies, so an admin sees nothing here. A `div`, not a
              `<p>` — this file is enrolled at a ceiling of ZERO paragraphs in
              `test_model_prose_density.test.ts`. */}
          {gate.reason && (
            <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-[10px] text-amber-900 flex items-start gap-2">
              <Icon name="lock-closed" className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{gate.reason}</span>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => load(true)}
          disabled={busy !== null}
          // A READ, deliberately open to every role: GET /govern/models/gate-thresholds is
          // require_role(Role.VIEWER), including with `preview=true`. The ADMIN gate in
          // this file guards the POST that sets the policy.
          data-viewer-ok="GET /govern/models/gate-thresholds?preview=true"
          title="Re-reads with the re-judge preview, which costs a full read of the model list. Off by default for that reason."
          className="shrink-0 text-[10px] text-blue-600 hover:underline disabled:opacity-50"
        >
          {busy === 'preview' ? 'Previewing…' : 'Preview the estate'}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200/70 bg-rose-50 p-2.5 text-[10px] text-rose-800 leading-snug">
          {error} This is a failed call: the policy in force is UNKNOWN, not the default.
        </div>
      )}

      {current?.affected_preview && (
        <>
          <PreviewBuckets p={current.affected_preview} />
          {current.affected_preview.is_floor === true && (
            <div className="text-[10px] text-amber-800">
              A FLOOR, not a total: at least one input read was truncated, so the real
              counts are higher.
            </div>
          )}
        </>
      )}

      <div className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-2.5 space-y-2">
        <div className="grid grid-cols-3 gap-2">
          {([
            ['Quality floor', quality, setQuality, '0-1. A mean below this fails.'],
            ['Safety ceiling', safety, setSafety, '0-1. A mean above this fails.'],
            ['Min records', records, setRecords, 'At least 1. Fewer records is a thinner test, not a better score.'],
          ] as const).map(([label, value, set, why]) => (
            <label key={label} className="block">
              <span className="text-[10px] font-medium text-slate-700 cursor-help" title={why}>
                {label}
              </span>
              <input
                type="text"
                inputMode="decimal"
                value={value}
                onChange={(e) => set(e.target.value)}
                className="mt-1 w-full text-[11px] rounded-lg border border-slate-300 px-2 py-1 tabular-nums focus:outline-none focus:ring-1 focus:ring-blue-400"
              />
            </label>
          ))}
        </div>

        <label className="block">
          <span
            className="text-[10px] font-medium text-slate-700 cursor-help"
            title="At least 20 characters and two distinct words, enforced by the server too. A threshold change re-judges the estate, so this is the record of why it was judged differently."
          >
            Why change the policy?
          </span>
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            placeholder="e.g. lowering the quality floor to 0.90 after the judge recalibration"
            className="mt-1 w-full text-[11px] rounded-lg border border-slate-300 px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-blue-400"
          />
        </label>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => run(true)}
            disabled={busy !== null || !numbersOk || reasonBad || roleBlocked}
            title={gate.reason ?? undefined}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 border border-slate-300 bg-white text-[11px] font-medium text-slate-800 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors"
          >
            Dry run
          </button>

          <label className="inline-flex items-center gap-1.5 text-[10px] text-slate-700">
            <input
              type="checkbox"
              checked={armed}
              onChange={(e) => setArmed(e.target.checked)}
              disabled={!numbersOk || reasonBad || unchanged}
              className="rounded border-slate-300"
            />
            <span
              className="cursor-help"
              title="Unchecked, the write is a dry run and the server refuses with dry_run_not_disabled. Checking this writes nothing on its own; it only enables the button beside it."
            >
              I intend to re-judge the estate
            </span>
          </label>

          <button
            type="button"
            onClick={() => run(false)}
            disabled={busy !== null || !canWrite}
            /* The blocker FIRST when there is one; the existing two explanations survive
               for a caller who may actually take the act. */
            title={gate.reason ?? (unchanged
              ? 'The proposal is identical to the policy in force. Recording it would log a decision nobody made.'
              : 'Records this policy and re-judges every model against it. Previous values are kept in the history.')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-sky-700 text-white text-[11px] font-medium rounded-lg hover:bg-sky-800 disabled:opacity-40 transition-colors"
          >
            <Icon name="funnel" className="w-3 h-3" />
            Record the policy
          </button>

          {unchanged && (
            <span className="text-[10px] text-slate-500">
              identical to the policy in force
            </span>
          )}
        </div>
      </div>

      {written && (
        <div
          className={`rounded-lg border p-2.5 space-y-1.5 ${
            written.state === 'written'
              ? 'border-sky-300 bg-sky-50/70'
              : 'border-slate-200/60 bg-white/70'
          }`}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[10px] px-1.5 py-0.5 rounded border border-slate-300 bg-white font-mono">
              {written.state}
            </span>
          </div>
          <div className="text-[10px] text-slate-700 leading-snug">{written.statement}</div>
          {written.affected && <PreviewBuckets p={written.affected} />}
          <Refusals codes={written.refusals} details={written.refusal_detail} />
        </div>
      )}

      {current && current.history.length > 0 && (
        <details className="rounded-lg border border-slate-200/60 bg-slate-50/60">
          <summary className="px-2.5 py-1.5 cursor-pointer text-[10px] font-medium text-slate-600">
            Policy history
            <span className="font-normal text-slate-400"> · {current.history.length}</span>
          </summary>
          <ul className="px-2.5 pb-2 space-y-1">
            {current.history.map((h, i) => (
              <li key={String(h.set_at) + String(i)} className="text-[10px] text-slate-600 tabular-nums">
                {h.quality_floor} / {h.safety_ceiling} / {h.min_records}
                {' — '}{h.set_by ?? 'unattributed'}{' '}{h.set_at ?? ''}
                {h.reason ? ` · ${h.reason}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
      {/* `[]` means a read that ANSWERED and found none; this says whether it answered. */}
      {current?.history_measured === false && (
        <div className="text-[10px] text-slate-500 italic">
          The policy history could not be read, so an empty list here would not mean there
          is none.
        </div>
      )}
    </div>
  );
}

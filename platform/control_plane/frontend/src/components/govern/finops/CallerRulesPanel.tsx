/**
 * Customer-editable caller rules: map a Bedrock caller identity to a use case.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * WHAT THESE ARE WORTH, SAID ON THE SURFACE RATHER THAN ONLY IN A COMMENT
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 * Measured 2026-11-18 across both spend regions: of $2,273.82 of apportioned Bedrock
 * spend, **$1.65 (0.1%)** sat in a principal KIND a use-case rule may legitimately claim.
 * 97.1% was one human IAM user; the rest was evaluation jobs, AVA's own platform tooling
 * and a Bedrock console role. So this panel is correct for a customer estate with real
 * workloads, and on a dev account it will honestly govern almost nothing.
 *
 * The panel says that itself, because a rule editor that looks important next to a table
 * of 677 "unmapped" callers invites an operator to spend an afternoon mapping eval jobs to
 * business use cases that never ran them.
 *
 * ══════════════════════════════════════════════════════════════════════════════════════
 * THREE THINGS IT REFUSES TO DO
 * ══════════════════════════════════════════════════════════════════════════════════════
 *
 *  1. **It does not read a 200 as a write.** The route returns `written: false` with a
 *     reason for an invalid pattern, a missing author, an unreadable existing rule set, or
 *     the rule cap. A refusal is a successful request that changed nothing, and this repo
 *     has shipped three buttons that reported success and wrote nothing.
 *  2. **It does not render "no rules" over an unreadable store.** `live: false` means the
 *     read failed, which is UNKNOWN; `provisioned: false` means the table does not exist
 *     yet, which is a measurement of an empty set. Different states, different sentences.
 *  3. **It does not disable by tooltip.** `roleGate` drives a real `disabled` attribute,
 *     because a tooltip is not a control — and the route is ADMIN-gated regardless, since
 *     a rule reassigns real money between use cases.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  governCostApi,
  type AwsCallerRulesResponse,
  type AwsCallerRuleWriteResponse,
} from '../../../api/client';
import { LiveDataBadge, MockDataBadge } from '../DataSourceIndicator';
import { Icon } from '../icons';
import { roleGate } from '../rbacGate';
import { useCallerRole } from '../useCallerRole';

/**
 * What sentence describes the store's state. Exported so a gate gramps the three states
 * apart rather than scanning JSX for one of them.
 *
 * THE THREE ARE NOT INTERCHANGEABLE:
 *   `unreadable`    the read failed. We do not know what rules are in force.
 *   `unprovisioned` the table does not exist. No rules CAN exist. A measurement.
 *   `readable`      we read it, and `rules` is what is in force.
 */
export function ruleStoreState(
  data: Pick<AwsCallerRulesResponse, 'live' | 'provisioned'> | null,
): 'unreadable' | 'unprovisioned' | 'readable' | 'unread' {
  if (data === null) return 'unread';
  if (!data.live) return 'unreadable';
  if (!data.provisioned) return 'unprovisioned';
  return 'readable';
}

/** A write is only an act when the server says it wrote. */
export function writeOutcome(
  r: AwsCallerRuleWriteResponse | null,
): 'none' | 'written' | 'refused' {
  if (!r) return 'none';
  return r.written ? 'written' : 'refused';
}

export default function CallerRulesPanel() {
  const [data, setData] = useState<AwsCallerRulesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<AwsCallerRuleWriteResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ rule_id: '', pattern: '', use_case_id: '', specificity: 5 });

  const { roleLevel, read: roleRead } = useCallerRole();
  const gate = roleGate(roleRead ? roleLevel : null, 'ADMIN', 'Editing caller rules');
  // Block without ACCUSING until the identity read settles: `role-unknown` is a real
  // state, and an admin must not be told "you lack a role" on the first paint.
  const roleBlocked = !gate.allowed;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await governCostApi.callerRules());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The rule store could not be read.');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const submit = useCallback(async () => {
    setBusy(true);
    setOutcome(null);
    try {
      const r = await governCostApi.putCallerRule({
        rule_id: form.rule_id || form.pattern,
        pattern: form.pattern,
        use_case_id: form.use_case_id,
        specificity: form.specificity,
      });
      setOutcome(r);
      if (r.written) {
        setForm({ rule_id: '', pattern: '', use_case_id: '', specificity: 5 });
        await load();
      }
    } catch (e) {
      setOutcome({
        written: false, rule_id: form.rule_id || form.pattern,
        message: e instanceof Error ? e.message : 'The rule could not be written.',
        live: true, source: 'caller-rule-store',
      });
    } finally {
      setBusy(false);
    }
  }, [form, load]);

  const remove = useCallback(async (ruleId: string) => {
    setBusy(true);
    setOutcome(null);
    try {
      setOutcome(await governCostApi.deleteCallerRule(ruleId));
      await load();
    } catch (e) {
      setOutcome({
        written: false, rule_id: ruleId,
        message: e instanceof Error ? e.message : 'The rule could not be deleted.',
        live: true, source: 'caller-rule-store',
      });
    } finally {
      setBusy(false);
    }
  }, [load]);

  const state = ruleStoreState(data);
  const formReady = form.pattern.trim().length > 0 && form.use_case_id.trim().length > 0;

  return (
    <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-200/60">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="text-sm font-medium text-slate-900">Caller rules</p>
          {data && (data.live
            ? <LiveDataBadge source={data.source} detail={data.note ?? undefined} live />
            : <MockDataBadge integration="caller-rule store (unreadable)" />)}
        </div>
        {/* The honest framing, on screen and not only in a comment. */}
        <p className="text-xs text-slate-500 mt-1 max-w-3xl">
          Map a caller identity to a use case, so attribution can name a use case rather
          than only a principal. On this estate <strong>$1.65 of $2,273.82</strong> of spend
          sits in a kind a rule may claim, so rules will govern very little here — they
          matter on an estate whose Bedrock spend comes from application workloads.
        </p>
      </div>

      {/* ── the three store states, each with its own sentence ── */}
      <div className="px-5 py-4 border-b border-slate-200/60">
        {loading && <p className="text-sm text-slate-500">Reading the rule store…</p>}
        {!loading && error && (
          <p className="text-sm text-rose-700">
            {error} This is <strong>not</strong> a finding that you have no rules — the read
            failed.
          </p>
        )}
        {!loading && !error && state === 'unreadable' && (
          <p className="text-sm text-amber-700">
            The rule store could not be read, so which rules are in force is{' '}
            <strong>unknown</strong>. {data?.note}
          </p>
        )}
        {!loading && !error && state === 'unprovisioned' && (
          <p className="text-sm text-slate-600">
            No rule store is provisioned yet, so <strong>no rules can exist</strong>. That is
            a measurement, not a failed read — Terraform creates{' '}
            <code className="bg-slate-100 px-1 rounded">
              fsi-control-plane-govern-caller-rules
            </code>{' '}
            and has not applied here.
          </p>
        )}
        {!loading && !error && state === 'readable' && data && (
          <p className="text-sm text-slate-600">
            {data.rules.length === 0
              ? 'The rule store is provisioned and empty: no caller rule has been written.'
              : `${data.rules.length} rule(s) in force, of a cap of ${data.max_rules}.`}
          </p>
        )}
      </div>

      {/* ── existing rules ── */}
      {state === 'readable' && data && data.rules.length > 0 && (
        <div className="overflow-x-auto border-b border-slate-200/60">
          <table className="w-full text-sm">
            <thead className="bg-slate-50/80">
              <tr className="text-left text-xs font-medium text-slate-500 uppercase tracking-wide">
                <th className="px-5 py-3">Pattern</th>
                <th className="px-5 py-3">Use case</th>
                <th className="px-5 py-3 text-right">Specificity</th>
                <th className="px-5 py-3">Set by</th>
                <th className="px-5 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.rules.map(r => (
                <tr key={r.rule_id} className="hover:bg-slate-50/60">
                  <td className="px-5 py-3">
                    <code className="text-xs bg-slate-100 px-1 rounded">{r.pattern}</code>
                    {r.label && <p className="text-xs text-slate-500 mt-0.5">{r.label}</p>}
                  </td>
                  <td className="px-5 py-3 text-slate-900">{r.use_case_id}</td>
                  <td
                    className="px-5 py-3 text-right text-slate-700 tabular-nums"
                    title="Higher wins when two rules match. Two rules of EQUAL specificity naming different use cases is a conflict and is refused rather than resolved by order. Convention-derived rules sit at 0."
                  >
                    {r.specificity}
                  </td>
                  <td className="px-5 py-3 text-xs text-slate-500">{r.set_by || '—'}</td>
                  <td className="px-5 py-3 text-right">
                    <button
                      onClick={() => void remove(r.rule_id)}
                      disabled={busy || roleBlocked}
                      title={roleBlocked ? (gate.reason ?? undefined) : 'Remove this rule'}
                      className="text-sm font-medium text-rose-600 hover:text-rose-700 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── add a rule ── */}
      <div className="px-5 py-4 space-y-3">
        <p className="text-xs font-medium text-slate-700">Add a rule</p>
        {/* A `div`, NOT a `<p>`, and that is a rule rather than a style preference:
            `test_model_prose_density.test.ts` counts rendered paragraphs per file against a
            ceiling, so a blocked-reason notice landing as a paragraph makes someone raise a
            ceiling to accommodate it and the prose gate quietly loses a notch.
            `test_govern_rbac_ui_gating.test.ts` enforces it, and caught this file. */}
        {roleBlocked && (
          <div className="text-xs text-amber-700">{gate.reason}</div>
        )}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
          <input
            value={form.pattern}
            onChange={e => setForm({ ...form, pattern: e.target.value })}
            disabled={roleBlocked || busy}
            placeholder="pattern, e.g. ai-trust-production-workload"
            title="A regex matched against the FULL caller identity, so it can key on the role, the STS session name, or both. A pattern that matches every caller is refused."
            className="md:col-span-2 px-3 py-1.5 text-sm rounded-lg border border-slate-200 disabled:bg-slate-50"
          />
          <input
            value={form.use_case_id}
            onChange={e => setForm({ ...form, use_case_id: e.target.value })}
            disabled={roleBlocked || busy}
            placeholder="use case id"
            className="px-3 py-1.5 text-sm rounded-lg border border-slate-200 disabled:bg-slate-50"
          />
          <input
            type="number"
            value={form.specificity}
            onChange={e => setForm({ ...form, specificity: Number(e.target.value) })}
            disabled={roleBlocked || busy}
            min={0}
            max={1000}
            title="Higher wins when two rules match."
            className="px-3 py-1.5 text-sm rounded-lg border border-slate-200 disabled:bg-slate-50"
          />
        </div>
        <button
          onClick={() => void submit()}
          disabled={roleBlocked || busy || !formReady}
          title={roleBlocked ? (gate.reason ?? undefined) : 'Store this rule'}
          className="px-4 py-1.5 text-sm font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {busy ? 'Working…' : 'Store rule'}
        </button>

        {/* A REFUSAL IS A 200 THAT CHANGED NOTHING. Read `written`, never the status code. */}
        {writeOutcome(outcome) === 'refused' && outcome && (
          <div className="flex items-start gap-2 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
            <Icon name="exclamation-triangle" className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              <strong>Nothing was written.</strong> {outcome.message}
            </span>
          </div>
        )}
        {writeOutcome(outcome) === 'written' && outcome && (
          <div className="flex items-start gap-2 text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-3">
            <Icon name="check-circle" className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{outcome.message}</span>
          </div>
        )}
      </div>
    </div>
  );
}
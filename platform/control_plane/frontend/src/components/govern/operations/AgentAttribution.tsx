/**
 * AgentAttribution — which agents are attributable to an approved use case, and which are not.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `governInventoryGateApi` has been sitting in `api/client.ts` with a fully and correctly
 * typed response (`AwsInventoryGateStatus`, every count already `number | null` with "THE
 * NULL IS THE POINT" written on it) and NO component rendered it. The measurement landed;
 * the surface did not. This is that surface.
 *
 * It reads `GET /govern/inventory-gate/status` and nothing else. The sibling `enforce`
 * write path is deliberately NOT wired here: it suspends agents, it is dry-run by default
 * server-side, and a read-only attribution screen is not the place to put a fleet action
 * behind one click.
 *
 * THREE BUCKETS, NEVER TWO — AND THE THIRD ONE IS THE WHOLE POINT
 * --------------------------------------------------------------
 *   IN INVENTORY      the tag was READ and resolves to a registered use case.
 *   MEASURED ABSENCE  the tag was READ and is not there. **This is the finding.** A
 *                     deployed agent no approved use case claims.
 *   UNREADABLE        the tag could NOT be read — denied, errored, or there was no ARN to
 *                     read tags on. UNKNOWN, which is not an absence.
 *
 * Collapsing the third into the second is the exact defect this split exists to prevent:
 * it converts an IAM or resolver gap into a governance finding, and it does so in the
 * alarming direction. An unreadable tag is not an untagged agent.
 *
 *   in_inventory + measured_absence + unreadable === total   (the partition)
 *   scope_measured = in_inventory + measured_absence         (the honest denominator)
 *
 * `total` is NOT the denominator for "N of the fleet are unattributed", because `total`
 * includes the agents nothing could look at. `scope_measured` is, and the screen prints it
 * next to every share it shows. When `unreadable > 0` the first two counts are FLOORS over
 * `scope_measured`, and the panel says so rather than leaving it to be inferred.
 *
 * EVERY COUNT IS NULLABLE AND A MEASURED ZERO MUST SURVIVE
 * -------------------------------------------------------
 * `null` means the read did not happen; `0` means it happened and found none. Those are
 * different facts and this file never lets them render the same. In particular a
 * `measured_absence` of `0` is excellent news and must print `0` — so the tests here are
 * `=== null`, never truthiness, because `0` is falsy and `count || '—'` would hide the one
 * number a reader most wants to trust. Equally `unreadable === 0` is the GOOD state (every
 * agent's attribution was established) and is rendered as such, not as an absence.
 *
 * WHAT IT READS TODAY, AND WHY IT IS NOT HARD-CODED
 * ------------------------------------------------
 * Measured 2026-10-26 against the governed region (the payload's own `region` field says
 * `us-east-1`, and the container's `GOVERN_AWS_REGION` agrees): 38 total, 23 in inventory,
 * 8 measured absence, 7 unreadable. All 7 unreadable are classic `bedrock-agent` rows with
 * `scope_source: "tags-no-arn"` — a MISSING ARN rather than an AccessDenied, i.e. a
 * resolver gap, not a tagging gap and not a permission denial.
 *
 * A target of 30 attributed / 8 unattributed / 0 unreadable has been stated for after the
 * tag-read path lands (23 + 7 = 30, which is consistent with those 7 already carrying the
 * tag). Nothing here is written against that target: this screen renders whatever the
 * backend currently returns, so if the buckets move it moves with them and if they are
 * wrong it shows them wrong rather than showing the number someone hoped for.
 */

import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import {
  governInventoryGateApi,
  type AwsInventoryGateAgent,
  type AwsInventoryGateStatus,
} from '../../../api/client';
// The bucket arithmetic lives in a pure module so it can be TESTED on both halves — an
// unmeasured count is excluded AND a measured zero survives. See `attributionDerive.ts`.
import { completeness, fmtOpt, partitions as bucketsPartition, share } from './attributionDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

const MEMBERSHIP_LABEL: Record<string, string> = {
  'in-inventory': 'In inventory',
  'measured-absence': 'Measured absence',
  unreadable: 'Unreadable',
};

const MEMBERSHIP_CLASS: Record<string, string> = {
  'in-inventory': 'text-emerald-700 bg-emerald-50 border-emerald-100',
  'measured-absence': 'text-rose-700 bg-rose-50 border-rose-100',
  unreadable: 'text-slate-600 bg-slate-100 border-slate-200',
};

function BucketCard({
  label,
  value,
  of,
  meaning,
  tone,
  testId,
}: {
  label: string;
  value: number | null;
  of: string;
  meaning: string;
  tone: 'emerald' | 'rose' | 'slate';
  testId: string;
}) {
  const unmeasured = value === null;
  const valueTone = unmeasured
    ? 'text-slate-400'
    : { emerald: 'text-emerald-700', rose: 'text-rose-700', slate: 'text-slate-700' }[tone];
  return (
    <div className={`rounded-lg border p-3 ${unmeasured ? 'border-slate-200 bg-slate-50/60' : 'border-slate-200/60 bg-white/60'}`} data-testid={testId}>
      <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`text-2xl font-bold tabular-nums mt-0.5 ${valueTone}`}>{fmtOpt(value)}</div>
      <div className="text-[10px] text-slate-500 mt-0.5">{of}</div>
      <div className="text-[10px] text-slate-500 mt-1 leading-snug">{meaning}</div>
      {unmeasured && (
        <div className="mt-1">
          <NotMeasuredChip title="This count was not measured. It is excluded, not zero — a failed read must never be indistinguishable from a measured zero." />
        </div>
      )}
    </div>
  );
}

function AgentRow({ agent }: { agent: AwsInventoryGateAgent }) {
  const cls = MEMBERSHIP_CLASS[agent.membership] ?? 'text-slate-600 bg-slate-100 border-slate-200';
  return (
    <tr className="border-t border-slate-100">
      <td className="py-1.5 px-3">
        <div className="text-[11px] font-medium text-slate-800 truncate max-w-[220px]" title={agent.name}>
          {agent.name}
        </div>
        <div className="text-[10px] text-slate-400 font-mono truncate max-w-[220px]" title={agent.agent_id}>
          {agent.agent_id}
        </div>
      </td>
      <td className="py-1.5 px-3 text-[10px] text-slate-500">{agent.platform}</td>
      <td className="py-1.5 px-3">
        <span className={`text-[10px] font-semibold uppercase tracking-wide border rounded px-1.5 py-0.5 ${cls}`}>
          {MEMBERSHIP_LABEL[agent.membership] ?? agent.membership}
        </span>
      </td>
      <td className="py-1.5 px-3">
        {/* A null `use_case_id` means TWO different things and must be read with
          * `membership`, never alone: no tag (a finding) or no readable tag (unknown). */}
        {agent.use_case_id ? (
          <span className="text-[11px] font-mono text-slate-700">{agent.use_case_id}</span>
        ) : agent.membership === 'measured-absence' ? (
          <span className="text-[11px] text-rose-700">no use-case tag</span>
        ) : (
          <span className="text-[11px] text-slate-400">{NOT_MEASURED} not established</span>
        )}
      </td>
      <td className="py-1.5 px-3 text-[10px] text-slate-500 font-mono">{agent.scope_source}</td>
      <td className="py-1.5 px-3">
        <div className="text-[10px] text-slate-600">{agent.verdict}</div>
        <div className="text-[10px] text-slate-400 leading-snug max-w-[260px]">
          {agent.verdict_detail}
        </div>
      </td>
    </tr>
  );
}

/**
 * Whether the EXECUTION-ROLE WALK happened, which is what the four enforceability figures
 * and the role-failure sentence rest on.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════
 * THE DEFECT: FOUR FIELDS THE BACKEND LEAVES AT ZERO, AND ONE SENTENCE THAT DENIES A
 * FAILURE IN A READ WHERE NOTHING WAS READ
 * ════════════════════════════════════════════════════════════════════════════════════════
 *
 * `InventoryGateStatus` nulls SIX counts on a degrade and leaves FOUR as non-nullable
 * `int = 0`. Read out of the backend on 2026-11-20:
 *
 *   `services/govern_inventory_gate_service.py:281-292` — the `not discovered.live` arm
 *   returns `total/in_inventory/measured_absence/unreadable/scope_measured/roles_measured/
 *   roles_total = None`, `live=False`, and a note saying in writing *"Every count is None,
 *   not 0: a failed read is not a measured empty estate."*
 *
 *   `models/govern_inventory_gate.py:330/338/346/365` — `enforceable_count`,
 *   `blocked_by_shared_role`, `collateral_if_role_shared` and `role_failures` are
 *   `int = Field(0, …)`. They are NOT in that null list, so they fall back to their
 *   defaults and the degraded payload carries four well-typed zeros.
 *
 * This file's own `fmtOpt` helper exists for exactly this hazard and protects the six; the
 * four were rendered with `.toLocaleString()` directly. So a failed read published:
 *
 *   Enforceable  **0**   ·  Blocked by shared role  **0** (amber)
 *   Collateral if role-blind  **0** (rose)  ·  "**No role read failed**"
 *
 * The last one is the worst of the four because it is PROSE, in the affirmative, about a
 * read in which not one role was looked at. `role_failures > 0 ? n failed : 'No role read
 * failed'` is a two-arm test over a three-state fact — the same shape as this module's own
 * `completeness()`, which exists in `attributionDerive.ts` because merging "measured zero"
 * with "nobody looked" is the bug.
 *
 * ════════════════════════════════════════════════════════════════════════════════════════
 * WHY `roles_measured !== null` AND NOT JUST `live`
 * ════════════════════════════════════════════════════════════════════════════════════════
 * `roles_measured` is documented as *"None when the walk was not attempted"* and is the
 * field that specifically describes THIS dimension — so it stays correct if a future
 * backend keeps the inventory live while the role walk is skipped. `live` is required as
 * well, as the floor: it is the degrade arm's own signal and the only one guaranteed to be
 * false on it.
 */
export function roleWalkWasMeasured(
  d: Pick<AwsInventoryGateStatus, 'live' | 'roles_measured'> | null | undefined,
): boolean {
  return (
    !!d
    && d.live === true
    && d.roles_measured !== null
    && d.roles_measured !== undefined
  );
}

export default function AgentAttribution() {
  const [data, setData] = useState<AwsInventoryGateStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await governInventoryGateApi.status();
      setData(resp);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The inventory-gate read failed.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // `loading && !data`, not bare `loading`.
  if (loading && !data) {
    return (
      <div className={`${CARD} p-8 text-center`} data-testid="agent-attribution-loading">
        <Icon name="spinner" className="w-5 h-5 text-slate-400 mx-auto animate-spin" />
        <p className="text-[12px] text-slate-500 mt-2">
          Reading agent tags and execution roles…
        </p>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className={`${CARD} p-4 border-rose-200`} data-testid="agent-attribution-error">
        <div className="flex items-center gap-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-600" />
          <h3 className="text-sm font-semibold text-slate-800">The inventory-gate read failed</h3>
        </div>
        <p className="text-[11px] text-slate-600 mt-1">
          {error} No attribution counts are shown: a failed read is not an empty inventory and
          not a clean one.
        </p>
        <button
          type="button"
          onClick={() => void load()}
          className="mt-2 text-[11px] font-semibold text-indigo-600 hover:text-indigo-700"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) return null;

  const partitions = bucketsPartition(data);

  /**
   * THREE completeness states, not two.
   *
   * A boolean here would merge `complete` with `unknown`, and that merge is the bug:
   * `!(unreadable > 0)` is TRUE both when every agent's attribution was established and
   * when nobody looked, because `null > 0` is FALSE in JS. Only the first earns a green
   * "complete".
   */
  const state = completeness(data.unreadable);

  // Did the execution-role walk happen at all? The four enforceability figures below are
  // non-nullable `int = 0` on the wire, so on a degrade they are zeros nobody measured —
  // see `roleWalkWasMeasured` for the model and service lines.
  const roleWalkMeasured = roleWalkWasMeasured(data);
  const roleWalkReason =
    data.note
    ?? 'The agent inventory itself could not be read, so no execution role was resolved. '
      + 'These are not measured zeros.';

  const agents = data.agents ?? [];
  const ordering: Record<string, number> = {
    'measured-absence': 0,
    unreadable: 1,
    'in-inventory': 2,
  };
  const sorted = [...agents].sort(
    (a, b) => (ordering[a.membership] ?? 9) - (ordering[b.membership] ?? 9)
  );
  const visible = showAll ? sorted : sorted.slice(0, 15);

  return (
    <div className="space-y-4" data-testid="agent-attribution-view">
      {/* ── Header ─────────────────────────────────────────────────────────────── */}
      <div className={`${CARD} p-4`}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Agent attribution</h2>
            <p className="text-[12px] text-slate-600 mt-0.5 max-w-3xl leading-snug">
              Which deployed agents are attributable to an approved use case, measured from
              the <code>ava:use-case-id</code> resource tag rather than from anything AVA was
              told. An untagged agent is detectable from AWS alone, which is what makes it
              evidence.
            </p>
          </div>
          <div className="flex flex-col items-end gap-1">
            <LiveDataBadge
              live={data.live}
              source={data.source}
              detail={`${fmtOpt(data.scope_measured)} of ${fmtOpt(data.total)} agents' attribution established`}
            />
            <span className="text-[10px] text-slate-500">
              {data.region ? `region ${data.region}` : 'region not reported'}
            </span>
          </div>
        </div>
      </div>

      {/* ── The three buckets ──────────────────────────────────────────────────── */}
      <div className={`${CARD} p-4`} data-testid="attribution-buckets">
        <div className="flex items-center gap-2 mb-1">
          <h3 className="text-sm font-semibold text-slate-800">
            Three buckets over {fmtOpt(data.total)} agent(s)
          </h3>
          {!partitions && (
            <span className="text-[10px] font-semibold uppercase tracking-wide text-rose-700 bg-rose-50 border border-rose-100 rounded px-1.5 py-0.5">
              Does not partition
            </span>
          )}
        </div>
        <p className="text-[11px] text-slate-500 mb-3 leading-snug">
          An unreadable tag is <span className="font-semibold">not</span> an absent tag.
          Counting the third bucket inside the second would turn a permission or resolver gap
          into a governance finding, in the alarming direction.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <BucketCard
            testId="bucket-in-inventory"
            label="In inventory"
            value={data.in_inventory}
            of={`${share(data.in_inventory, data.scope_measured)} of attribution established`}
            meaning="Tag READ and resolves to a registered use case."
            tone="emerald"
          />
          <BucketCard
            testId="bucket-measured-absence"
            label="Measured absence — the finding"
            value={data.measured_absence}
            of={`${share(data.measured_absence, data.scope_measured)} of attribution established`}
            meaning="Tag READ and not present. A deployed agent no approved use case claims."
            tone="rose"
          />
          <BucketCard
            testId="bucket-unreadable"
            label="Unreadable — unknown"
            value={data.unreadable}
            of={
              data.unreadable === null
                ? 'not measured'
                : data.unreadable === 0
                  ? 'every agent established'
                  : `${share(data.unreadable, data.total)} of the fleet`
            }
            meaning="Tag could NOT be read: denied, errored, or no ARN to read tags on. Not an absence."
            tone="slate"
          />
        </div>

        {/* The denominator statement. This is the sentence the counts above are only safe
          * to read next to. */}
        <div
          className={`mt-3 rounded-lg border px-3 py-2 ${
            state === 'floor' ? 'border-amber-200 bg-amber-50' : 'border-slate-200/60 bg-slate-50/60'
          }`}
          data-testid="attribution-denominator"
        >
          {state === 'floor' ? (
            <p className="text-[11px] text-amber-900 leading-snug">
              <span className="font-semibold">
                The first two counts are FLOORS, not shares of the fleet.
              </span>{' '}
              {fmtOpt(data.unreadable)} agent(s) had no readable attribution, so the honest
              denominator is <span className="font-semibold">{fmtOpt(data.scope_measured)}</span>{' '}
              (attribution established), not {fmtOpt(data.total)} (every agent). Dividing by
              the fleet total would quietly treat every unreadable agent as attributed.
            </p>
          ) : state === 'complete' ? (
            <p className="text-[11px] text-slate-600 leading-snug">
              <span className="font-semibold text-emerald-700">Complete.</span> Every agent&apos;s
              attribution was established, so <code>scope_measured</code> equals{' '}
              <code>total</code> and the two counts above are shares of the whole fleet rather
              than floors. The zero here is a measured zero, not an absence of measurement.
            </p>
          ) : (
            <p className="text-[11px] text-slate-600 leading-snug">
              The unreadable count was not measured, so it is unknown whether these counts
              cover the fleet. Read them as floors.
            </p>
          )}
        </div>

        {/* Completeness flags published by the backend, rendered rather than assumed. */}
        <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="flex items-start gap-2">
            <Icon
              name={partitions ? 'check-circle' : 'exclamation-triangle'}
              className={`w-4 h-4 mt-0.5 flex-shrink-0 ${partitions ? 'text-emerald-600' : 'text-rose-600'}`}
            />
            <div>
              <div className="text-[11px] font-semibold text-slate-700">
                {partitions ? 'Buckets partition the fleet' : 'Buckets do NOT partition the fleet'}
              </div>
              <div className="text-[10px] text-slate-500 leading-snug">
                Backend&apos;s own flag: <code>partitions = {String(data.partitions)}</code>.
                Recomputed here from the counts as a cross-check.
              </div>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <Icon
              name={data.tag_dimension_complete ? 'check-circle' : 'minus-circle'}
              className={`w-4 h-4 mt-0.5 flex-shrink-0 ${data.tag_dimension_complete ? 'text-emerald-600' : 'text-slate-400'}`}
            />
            <div>
              <div className="text-[11px] font-semibold text-slate-700">
                {data.tag_dimension_complete
                  ? 'Tag dimension fully walked'
                  : 'Tag dimension NOT fully walked'}
              </div>
              <div className="text-[10px] text-slate-500 leading-snug">
                {data.tag_dimension_complete
                  ? 'Every agent that could be listed had its tags attempted.'
                  : 'Some agents were not reached by the tag walk at all, so even the unreadable count is a floor.'}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ── Enforceability, and the blast radius that blocks it ────────────────── */}
      <div className={`${CARD} p-4`} data-testid="attribution-enforceability">
        <h3 className="text-sm font-semibold text-slate-800 mb-1">
          What could be enforced, and what a shared role would take with it
        </h3>
        <p className="text-[11px] text-slate-500 mb-3 leading-snug">
          Enforcement acts on an execution ROLE, not on an agent, so an agent sharing its role
          with agents that are not findings cannot be acted on without denying those too. That
          is a blocker, and it is counted rather than enforced through.
        </p>
        {/* THE DEGRADE BANNER, carrying the server's own note. Rendered above the figures
            rather than replacing the grid, so the four tiles keep their labels and a reader
            can see WHICH numbers are missing — the labels are the finding's vocabulary and
            deleting them would make the gap invisible. */}
        {!roleWalkMeasured && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
            <Icon name="exclamation-triangle" className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-500" />
            <p className="text-[11px] text-amber-900 leading-snug">
              <span className="font-semibold">
                No execution role was resolved, so none of these four figures exists.
              </span>{' '}
              {roleWalkReason} The payload carries{' '}
              <code className="bg-amber-100 px-1 rounded">0</code> for all four because they
              are non-nullable on the wire — a schema default, not a measurement. In
              particular a zero here is <strong className="font-semibold">not</strong> a
              finding that nothing is enforceable and{' '}
              <strong className="font-semibold">not</strong> a finding that no role is
              shared.
            </p>
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {/* Every tile goes through `fmtOpt` on a null now — the helper this file wrote for
              exactly this hazard, applied to the six nullable counts above and never to
              these four. The COLOUR is withheld with the number: an amber 0 and a rose 0
              still assert "measured, and the answer is none". */}
          <div className="rounded-lg border border-slate-200/60 bg-white/60 p-3">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              Enforceable
            </div>
            <div
              className={`text-xl font-bold tabular-nums mt-0.5 ${
                roleWalkMeasured ? 'text-slate-800' : 'text-slate-400'
              }`}
              title={roleWalkMeasured ? undefined : roleWalkReason}
            >
              {fmtOpt(roleWalkMeasured ? data.enforceable_count : null)}
            </div>
            <div className="text-[10px] text-slate-500 leading-snug">
              Findings whose role is theirs alone
            </div>
          </div>
          <div className="rounded-lg border border-slate-200/60 bg-white/60 p-3">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              Blocked by shared role
            </div>
            <div
              className={`text-xl font-bold tabular-nums mt-0.5 ${
                roleWalkMeasured ? 'text-amber-700' : 'text-slate-400'
              }`}
              title={roleWalkMeasured ? undefined : roleWalkReason}
            >
              {fmtOpt(roleWalkMeasured ? data.blocked_by_shared_role : null)}
            </div>
            <div className="text-[10px] text-slate-500 leading-snug">
              Findings that cannot be acted on in isolation
            </div>
          </div>
          <div className="rounded-lg border border-slate-200/60 bg-white/60 p-3">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              Collateral if role-blind
            </div>
            <div
              className={`text-xl font-bold tabular-nums mt-0.5 ${
                roleWalkMeasured ? 'text-rose-700' : 'text-slate-400'
              }`}
              title={roleWalkMeasured ? undefined : roleWalkReason}
            >
              {fmtOpt(roleWalkMeasured ? data.collateral_if_role_shared : null)}
            </div>
            <div className="text-[10px] text-slate-500 leading-snug">
              Agents that are NOT findings and would be denied anyway
            </div>
          </div>
          <div className="rounded-lg border border-slate-200/60 bg-white/60 p-3">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              Roles resolved
            </div>
            <div className="text-xl font-bold tabular-nums text-slate-800 mt-0.5">
              {fmtOpt(data.roles_measured)}
              <span className="text-sm font-normal text-slate-400"> / {fmtOpt(data.roles_total)}</span>
            </div>
            {/* THREE ARMS. This was `role_failures > 0 ? n failed : 'No role read failed'`
                — a two-arm test over a three-state fact, so a read that resolved NO role
                printed the affirmative sentence "No role read failed". Same merge of
                "measured zero" with "nobody looked" that `completeness()` exists to
                prevent, one card over. */}
            <div className="text-[10px] text-slate-500 leading-snug">
              {!roleWalkMeasured ? (
                <span className="cursor-help text-slate-400" title={roleWalkReason}>
                  {NOT_MEASURED} no role read was attempted
                </span>
              ) : data.role_failures > 0 ? (
                `${data.role_failures} role read(s) failed`
              ) : (
                'No role read failed'
              )}
            </div>
          </div>
        </div>

        {data.role_groups.length > 0 && (
          <div className="mt-3 overflow-hidden rounded-lg border border-slate-200/60">
            <table className="w-full text-[11px]">
              <thead className="bg-slate-50">
                <tr className="text-left text-slate-500">
                  <th className="py-1.5 px-3 font-semibold">Execution role</th>
                  <th className="py-1.5 px-3 font-semibold text-right">Occupants</th>
                  <th className="py-1.5 px-3 font-semibold text-right">Findings</th>
                  <th className="py-1.5 px-3 font-semibold text-right">Collateral</th>
                  <th className="py-1.5 px-3 font-semibold">Exclusive</th>
                </tr>
              </thead>
              <tbody>
                {data.role_groups.map((g, i) => (
                  <tr key={g.role_name ?? g.role_arn_masked ?? `role-${i}`} className="border-t border-slate-100">
                    <td className="py-1.5 px-3 font-mono text-slate-700 truncate max-w-[260px]">
                      {g.role_name ?? g.role_arn_masked ?? 'role not resolved'}
                    </td>
                    <td className="py-1.5 px-3 text-right tabular-nums text-slate-700">
                      {g.occupants.length}
                    </td>
                    <td className="py-1.5 px-3 text-right tabular-nums text-rose-700">
                      {g.absent_count}
                    </td>
                    <td className="py-1.5 px-3 text-right tabular-nums text-amber-700">
                      {g.collateral_count}
                    </td>
                    <td className="py-1.5 px-3 text-slate-600">
                      {g.exclusive ? 'Yes' : 'No — shared'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── Per-agent detail ───────────────────────────────────────────────────── */}
      {agents.length > 0 && (
        <div className={`${CARD} overflow-hidden`} data-testid="attribution-agent-table">
          <div className="px-4 py-2.5 border-b border-slate-200/60 flex items-center justify-between gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-slate-800">
              Per-agent attribution ({agents.length})
            </h3>
            <span className="text-[10px] text-slate-500">
              Findings first, then unknowns, then attributed
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead className="bg-slate-50">
                <tr className="text-left text-slate-500">
                  <th className="py-1.5 px-3 font-semibold">Agent</th>
                  <th className="py-1.5 px-3 font-semibold">Platform</th>
                  <th className="py-1.5 px-3 font-semibold">Membership</th>
                  <th className="py-1.5 px-3 font-semibold">Use case</th>
                  <th className="py-1.5 px-3 font-semibold">Tag source</th>
                  <th className="py-1.5 px-3 font-semibold">Enforcement verdict</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((a) => (
                  <AgentRow key={a.agent_id} agent={a} />
                ))}
              </tbody>
            </table>
          </div>
          {sorted.length > visible.length && (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="w-full px-4 py-2 text-[11px] font-semibold text-indigo-600 hover:bg-indigo-50 border-t border-slate-200/60"
            >
              Show all {sorted.length} agents
            </button>
          )}
        </div>
      )}

      {data.note && (
        <div className={`${CARD} p-4`} data-testid="attribution-note">
          <h3 className="text-sm font-semibold text-slate-800 mb-1">What the backend reports</h3>
          <p className="text-[11px] text-slate-600 leading-relaxed">{data.note}</p>
        </div>
      )}
    </div>
  );
}

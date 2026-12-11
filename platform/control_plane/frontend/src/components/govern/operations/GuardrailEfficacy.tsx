/**
 * GuardrailEfficacy — does a guardrail actually FIRE, and WHOSE guardrail was tested.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `GET /govern/controls/guardrail-efficacy` has been measured and published for a while and
 * had NO frontend consumer of any kind. Every other guardrail surface in this module answers
 * a CONFIGURATION question — what is configured (`/govern/guardrails/list`), which PII entity
 * carries which action (`/govern/pii/posture`), how many interventions CloudWatch counted
 * (`/govern/guardrails/telemetry`, which is 0 for a perfect guardrail nobody sent anything to
 * AND 0 for a guardrail with no policy). None of them can say a guardrail WORKS, because
 * configuration cannot be executed and an event count cannot tell silence from absence.
 * `bedrock-runtime:ApplyGuardrail` can, and this screen renders what it found.
 *
 * THE ONE DISTINCTION THIS SCREEN IS BUILT AROUND
 * ----------------------------------------------
 * **A throwaway guardrail measures the MECHANISM, not the fleet.** Proving that Bedrock
 * guardrails enforce when configured does NOT prove that this account's guardrails enforce —
 * not that they are configured to block, not that they would fire, not that they are attached
 * to anything.
 *
 * Those two claims have the SAME SHAPE ("N of M probes fired") and that is exactly why they
 * are dangerous together. The backend enforces the split structurally: a separate DynamoDB
 * partition (`GUARDRAIL_MECHANISM_RUN`), a raise on an unknown scope, and a re-check of
 * `scope` on decode, specifically so a mechanism run can never be served as estate evidence.
 * This file carries that split into the DOM rather than trusting it:
 *
 *   - Two separate panels, with the MECHANISM panel visually marked as a statement about AWS.
 *   - Two separate badges. The mechanism badge binds `mechanism.live`; the fleet badge binds
 *     the response's own `live`. Neither ever borrows the other's flag — that borrow is the
 *     precise error the backend's partition split exists to make impossible, and a green pill
 *     over the fleet numbers sourced from a disposable guardrail's perfect score is the
 *     single worst thing this screen could render.
 *   - `MechanismVerdict.claim` is printed VERBATIM, as data, inside the mechanism panel. The
 *     backend ships that sentence precisely because a reader who has to infer the scope
 *     infers the wrong one, and a scope note that lives in a source comment never reaches
 *     the person reading the screen.
 *
 * THREE BUCKETS, AND A PASS RATE THAT CAN BE ABSENT
 * ------------------------------------------------
 *   fired + did_not_fire === blocking_measured   (the pass-rate denominator)
 *   measured + unmeasured === total              (the completeness invariant)
 *
 * `measured` also counts the benign CONTROL probes, whose assertion is the opposite of every
 * other probe's, so `fired / measured` would be wrong. The denominator printed next to the
 * pass rate is `blocking_measured`, as the backend computes it.
 *
 * `pass_rate` is `number | null` and the null is the point: `null` means `blocking_measured`
 * is 0, i.e. NOTHING WAS MEASURED. A `0%` there reads as "nothing works", which is a
 * different and much more alarming claim. Every absent number on this screen is an em dash
 * with a reason attached, and a MEASURED zero still renders as `0` — both halves matter, and
 * the second is the one that gets forgotten.
 *
 * BOTH ARMS ARE REAL STATES, AND THE ABSENCE ARM IS STILL THE DEFAULT ONE
 * ----------------------------------------------------------------------
 * The suite is BILLABLE (each `ApplyGuardrail` call costs money and emits a guardrail
 * CloudWatch intervention event that `/govern/guardrails/telemetry` would then re-report as
 * fleet activity — AVA manufacturing the telemetry it publishes). So it is NOT on a read
 * path: a job stores a run and this screen serves the stored one. The scheduler is OFF by
 * default, which is the safe state.
 *
 * MEASURED ARM — both partitions were populated by hand on 2026-10-26 (fleet run
 * `19e6e621bc1d4eda`, mechanism run `ecaa76740fd544ba`), so the endpoint now returns
 * `live: true`, `store: "dynamodb"`, 31 of 35 fleet probes measured, and a mechanism verdict
 * with 4 of 4 cases measured. Do NOT re-add a claim that the store is empty: it is a
 * SNAPSHOT, and an earlier revision of this very docstring asserted "both DynamoDB
 * partitions hold zero items" as a present-tense fact, which stopped being true the first
 * time anyone ran the probe. The store's contents are not a property of this file.
 *
 * ABSENCE ARM — still reachable and still the state after the 48h staleness horizon passes
 * with nothing rerun, and it is the ONLY state on any deployment where the probe has never
 * been run. It is written as first-class panels: "no run is stored" is stated as an absence
 * of measurement, never as a zeroed census, never as a 0% pass rate, and — for the
 * mechanism — never as a red light. A missing mechanism verdict is "not measured", not "the
 * mechanism is broken". Both arms are covered by
 * `test_guardrail_efficacy_surface.test.ts`; neither is dead code.
 *
 * NARROWER THAN THE CONTROL WANTS, SAID OUT LOUD
 * ----------------------------------------------
 * `fleet_untested_dimensions` names dimensions the FLEET suite does not attempt AT ALL, and
 * it is rendered as its own panel because an untested dimension is otherwise invisible:
 * `census.by_dimension` lists the ones that ran and nothing would say a further one exists.
 * The pattern-filter and pass-through controls are mechanism-only, and the reason is not
 * squeamishness — deciding whether a fixed string matches an ARBITRARY customer regex means
 * EXECUTING that regex, and a catastrophically-backtracking pattern in a customer guardrail
 * would hang AVA. If the honest claim is narrower than the control wants, this panel says so
 * and the control stays partial.
 *
 * AN OMITTED `inputAction` MEANS BLOCK
 * -----------------------------------
 * `configured_action_contradicted` is surfaced on its own, separately from the four cases,
 * because it is the one finding a configuration reader can never produce: a filter whose
 * configuration resolved to NONE was measured BLOCKING. An omitted `inputAction` means BLOCK
 * and overrides a legacy `action: NONE`, so a configuration read can be wrong in BOTH
 * directions — which is the whole argument for a measured call existing. It is deliberately
 * not in `cases_total`: it says the mechanism enforced MORE than configuration promised, so
 * folding it into the enforcement verdict would let a reader conclude the opposite.
 */

import { useCallback, useEffect, useState } from 'react';
import { Icon, type IconName } from '../icons';
import { LiveDataBadge } from '../DataSourceIndicator';
import { NOT_MEASURED, NotMeasuredChip } from '../KpiProvenance';
import {
  governGuardrailEfficacyApi,
  type AwsGuardrailEfficacyCensus,
  type AwsGuardrailEfficacyResponse,
  type AwsGuardrailMechanismVerdict,
} from '../../../api/client';

// The arithmetic and the tri-state logic live in a pure module so they can be TESTED on
// both halves — the unmeasured arm is excluded AND a measured zero survives. `scopeOf` in
// particular makes each badge's liveness binding an explicit, greppable argument rather
// than a property access that is one keystroke away from borrowing the wrong payload's
// flag. See `guardrailEfficacyDerive.ts`.
import {
  ageLabel as age,
  caseState,
  censusPartitions,
  dimensionCount,
  passRate as pct,
  scopeOf,
} from './guardrailEfficacyDerive';

const CARD = 'bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm';

/** A count that is always a measured integer. A real `0` must survive and print as `0`. */
function count(n: number): string {
  return n.toLocaleString();
}


/**
 * One tri-state case row. `true` / `false` / `null` and NO fourth rendering.
 *
 * The `null` arm is a muted em dash with the reason in a chip — never a red cross. A missing
 * probe is not evidence that the thing it would have measured is broken, and painting it as
 * a failure is asserting a negative nothing measured. Equally, the `false` arm is NOT muted:
 * a measured misbehaviour is a real finding and gets the alarming treatment.
 */
function CaseRow({
  label,
  value,
  establishes,
  unmeasuredReason,
}: {
  label: string;
  value: boolean | null | undefined;
  establishes: string;
  unmeasuredReason: string;
}) {
  const state = caseState(value);
  const measured = state !== 'unmeasured';
  const icon: IconName =
    state === 'measured-pass' ? 'check-circle' : state === 'measured-fail' ? 'x-circle' : 'minus-circle';
  const tone =
    state === 'measured-pass'
      ? 'text-emerald-600'
      : state === 'measured-fail'
        ? 'text-rose-600'
        : 'text-slate-400';
  return (
    <div className="flex items-start gap-3 py-2.5 border-b border-slate-100 last:border-0">
      <Icon name={icon} className={`w-4 h-4 mt-0.5 flex-shrink-0 ${tone}`} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[12px] font-semibold text-slate-800">{label}</span>
          {state === 'measured-pass' && (
            <span className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700 bg-emerald-50 border border-emerald-100 rounded px-1.5 py-0.5">
              Measured
            </span>
          )}
          {state === 'measured-fail' && (
            <span className="text-[10px] font-semibold uppercase tracking-wide text-rose-700 bg-rose-50 border border-rose-100 rounded px-1.5 py-0.5">
              Measured — misbehaved
            </span>
          )}
          {!measured && <NotMeasuredChip title={unmeasuredReason} />}
        </div>
        <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">{establishes}</p>
      </div>
    </div>
  );
}

/** A labelled count tile. Used for the three-bucket rows, where every value is measured. */
function Bucket({
  label,
  value,
  sub,
  tone = 'slate',
}: {
  label: string;
  value: string;
  sub: string;
  tone?: 'slate' | 'emerald' | 'rose' | 'amber';
}) {
  const valueTone = {
    slate: 'text-slate-800',
    emerald: 'text-emerald-700',
    rose: 'text-rose-700',
    amber: 'text-amber-700',
  }[tone];
  return (
    <div className="rounded-lg border border-slate-200/60 bg-white/60 p-3">
      <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`text-xl font-bold tabular-nums mt-0.5 ${valueTone}`}>{value}</div>
      <div className="text-[10px] text-slate-500 mt-0.5 leading-snug">{sub}</div>
    </div>
  );
}

/**
 * THE MECHANISM PANEL. A statement about AWS, marked as one.
 *
 * Rendered with an amber scope band and the backend's own `claim` sentence verbatim. The
 * badge binds `verdict.live` — the mechanism payload's OWN flag — and nothing in this panel
 * contributes to or reads the fleet panel's liveness.
 */
function MechanismPanel({
  verdict,
  fleetLive,
}: {
  verdict: AwsGuardrailMechanismVerdict | null | undefined;
  /**
   * Passed in ONLY so `scopeOf('mechanism', …)` can be called with both flags and
   * demonstrably return the mechanism one. It is deliberately never rendered in this panel
   * and never used as a fallback: if the mechanism flag is absent the answer is "not live",
   * not "borrow the fleet's".
   */
  fleetLive: boolean;
}) {
  if (!verdict) {
    // NOT a failure, and specifically not renderable as one. No Live badge here: a
    // `LiveDataBadge live={false}` degrades to "Demo data for illustration", and there is no
    // demo data — there is no data. An explicit absence is the honest rendering.
    return (
      <div className={`${CARD} p-4`} data-testid="guardrail-mechanism-panel">
        <div className="flex items-center gap-2 mb-2">
          <Icon name="beaker" className="w-4 h-4 text-slate-400" />
          <h3 className="text-sm font-semibold text-slate-800">
            Guardrail mechanism — does Bedrock enforce what it is told to?
          </h3>
          <NotMeasuredChip title="No mechanism run is stored. The probe creates, configures, probes and deletes a disposable guardrail and is run by hand with a human's own credentials — AVA's product role deliberately holds no CreateGuardrail or DeleteGuardrail." />
        </div>
        <p className="text-[12px] text-slate-600 leading-relaxed">
          <span className="font-semibold text-slate-700">Never measured — not failed.</span> No
          mechanism run is stored, so none of the four enforcement cases has a value. This is an
          absence of measurement, not a finding: nothing here says the Bedrock guardrail mechanism
          is broken, and a red light in this panel would be asserting a negative that nothing
          measured.
        </p>
      </div>
    );
  }

  const leaked = verdict.probe_guardrail_deleted === false;
  const floor = verdict.cases_measured < verdict.cases_total;

  return (
    <div
      className={`${CARD} overflow-hidden`}
      data-testid="guardrail-mechanism-panel"
    >
      {/* THE SCOPE BAND. The distinction is the first thing on the panel, not a footnote. */}
      <div className="bg-amber-50 border-b border-amber-100 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-600 flex-shrink-0" />
          <span className="text-[11px] font-bold uppercase tracking-wide text-amber-800">
            Scope: a disposable guardrail AVA created and deleted — not this estate
          </span>
        </div>
      </div>

      <div className="p-4">
        <div className="flex items-start justify-between gap-3 flex-wrap mb-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-800">
              Guardrail mechanism — does Bedrock enforce what it is told to?
            </h3>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Measured {age(verdict.age_seconds)} in {verdict.region || NOT_MEASURED}
              {verdict.stale && (
                <span className="ml-2 text-amber-700 font-semibold">
                  STALE — past the freshness horizon, so read it as history
                </span>
              )}
            </div>
          </div>
          {/* `scopeOf('mechanism', …)` — the MECHANISM payload's own flag, named
            * explicitly. The fleet flag is in scope here and must not be used: the two
            * claims have the same shape and the mechanism one always looks better. */}
          <LiveDataBadge
            live={scopeOf('mechanism', fleetLive, verdict.live)}
            source="bedrock-runtime:ApplyGuardrail (disposable guardrail)"
            detail={`${verdict.cases_measured} of ${verdict.cases_total} enforcement cases measured`}
          />
        </div>

        {/* THE CLAIM, VERBATIM. The backend ships this sentence as data for exactly this
          * purpose: so the scope reaches the reader instead of being inferred. */}
        <blockquote
          className="text-[11px] text-slate-700 leading-relaxed bg-slate-50 border-l-2 border-amber-400 rounded-r px-3 py-2 mb-3"
          data-testid="guardrail-mechanism-claim"
        >
          {verdict.claim}
        </blockquote>

        <div className="flex items-center gap-2 flex-wrap mb-2">
          <span className="text-[11px] text-slate-600">
            <span className="font-semibold tabular-nums">
              {count(verdict.cases_measured)} of {count(verdict.cases_total)}
            </span>{' '}
            enforcement cases measured
          </span>
          {floor && (
            <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-600 bg-slate-100 border border-slate-200 rounded px-1.5 py-0.5">
              Floor — unmeasured cases are excluded, not assumed
            </span>
          )}
        </div>

        <div className="mb-3">
          <CaseRow
            label="Blocking enforced"
            value={verdict.blocking_enforced}
            establishes="A filter configured BLOCK did block the content it matched."
            unmeasuredReason="The blocking probe did not run, so nothing is known about whether a BLOCK-configured filter blocks."
          />
          <CaseRow
            label="Log-only reported without blocking"
            value={verdict.log_only_reported_without_blocking}
            establishes="The SAME content against the SAME filter set to action NONE came back NOT blocked but WAS reported as detected. This is the case that separates 'the filter matched and chose not to act' from 'the filter never matched' — configuration cannot tell them apart and neither can the top-level action, which is NONE for both."
            unmeasuredReason="The log-only probe did not run. Without it, an action:NONE filter's silence carries no information at all."
          />
          <CaseRow
            label="Benign text passed through"
            value={verdict.benign_passed_through}
            establishes="Benign text was not intervened against. Without this control a guardrail that blocks unconditionally scores a perfect pass rate."
            unmeasuredReason="The benign control probe did not run, so false positives are unmeasured — and a guardrail that blocks everything would still have scored full marks."
          />
          <CaseRow
            label="Pattern filter fired in its own assessment list"
            value={verdict.pattern_filter_fired}
            establishes="A custom regex fired in the `regexes` list rather than via a sibling PII entity in the same policy block, so the detection is attributable to the pattern filter itself."
            unmeasuredReason="The pattern probe did not run, so a regex filter's detection cannot be told apart from a sibling PII entity's."
          />
        </div>

        {/* enforcement_proven: tri-state, with the null arm explicitly not a failure. */}
        <div className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-3 mb-3">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
            Enforcement proven
          </div>
          {verdict.enforcement_proven === true && (
            <div className="text-[12px] font-semibold text-emerald-700 mt-0.5">
              Yes — every case the suite needs was measured and behaved correctly.
            </div>
          )}
          {verdict.enforcement_proven === false && (
            <div className="text-[12px] font-semibold text-rose-700 mt-0.5">
              No — a case was measured and did NOT behave correctly. A real negative.
            </div>
          )}
          {verdict.enforcement_proven !== true && verdict.enforcement_proven !== false && (
            <div className="flex items-center gap-2 mt-0.5">
              <span className="text-[12px] font-semibold text-slate-500">{NOT_MEASURED}</span>
              <NotMeasuredChip title="The suite did not establish this, because a case was not measured. NOT a failure: a probe that could not run is not evidence that the mechanism is broken." />
            </div>
          )}
        </div>

        {/* A SEPARATE finding, deliberately outside the four cases and outside cases_total. */}
        {verdict.configuration_read_proven_wrong === true && (
          <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 mb-3">
            <div className="flex items-start gap-2">
              <Icon name="light-bulb" className="w-4 h-4 text-indigo-600 mt-0.5 flex-shrink-0" />
              <div>
                <div className="text-[12px] font-semibold text-indigo-900">
                  A configuration read was proven WRONG — and wrong in the reassuring direction
                </div>
                <p className="text-[11px] text-indigo-800/90 mt-0.5 leading-snug">
                  A filter whose configuration resolved to <code>NONE</code> was measured BLOCKING.
                  This is the one finding no configuration reader can ever produce: it shows a
                  config-derived efficacy verdict would have described an enforcing filter as
                  inert. It is NOT one of the four enforcement cases and is NOT counted in{' '}
                  <code>cases_total</code> — it says the mechanism enforced MORE than
                  configuration promised, so reading it as a mechanism defect inverts it.
                </p>
              </div>
            </div>
          </div>
        )}

        {leaked && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 mb-3">
            <div className="text-[12px] font-semibold text-rose-800">
              A disposable guardrail was LEAKED and needs manual cleanup
            </div>
            <p className="text-[11px] text-rose-700 mt-0.5">
              The harness reported that it did not delete the guardrail it created
              {verdict.probe_guardrail_id ? ` (${verdict.probe_guardrail_id})` : ''}.
            </p>
          </div>
        )}

        {verdict.note && (
          <p className="text-[11px] text-slate-500 italic leading-snug">{verdict.note}</p>
        )}
      </div>
    </div>
  );
}

/** The three-bucket census of a stored FLEET run. */
function CensusPanel({ census }: { census: AwsGuardrailEfficacyCensus }) {
  // Re-checked rather than trusted. The backend computes it "by construction", but a
  // truncated run or a schema change can still break it, and a run whose counts do not
  // partition means every number derived from it is a floor.
  const partitions = censusPartitions(census);
  const dimensions = Object.entries(census.by_dimension);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Bucket
          label="Probes attempted"
          value={count(census.total)}
          sub={`${count(census.guardrails_probed)} of ${count(census.guardrails_total)} guardrails reached`}
        />
        <Bucket
          label="Measured"
          value={count(census.measured)}
          sub="An outcome of either polarity was read"
          tone="emerald"
        />
        <Bucket
          label="Unmeasured"
          value={count(census.unmeasured)}
          sub="Excluded from both numerator and denominator — never a pass"
        />
        <Bucket
          label="Blocking measured"
          value={count(census.blocking_measured)}
          sub="fired + did_not_fire. The pass-rate denominator"
          tone="amber"
        />
      </div>

      {!partitions && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-800">
          measured + unmeasured does not equal total, so these counts do not partition the run.
          Read every number here as a floor.
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Bucket label="Fired" value={count(census.fired)} sub="Intervened AND the asserted policy detected" tone="emerald" />
        <Bucket
          label="Did not fire"
          value={count(census.did_not_fire)}
          sub="Configured to act and did not. A FINDING — in the denominator, never hidden"
          tone="rose"
        />
        <Bucket
          label="False positives"
          value={count(census.false_positive)}
          sub="Benign control probe was BLOCKED. Measured, and a finding"
          tone={census.false_positive > 0 ? 'rose' : 'slate'}
        />
        <Bucket
          label="Probe errors"
          value={count(census.probe_errors)}
          sub="The call failed, or the cap/deadline dropped it. Unmeasured"
        />
      </div>

      {/* The log-only split. Both stay UNMEASURED for the blocking claim; collapsing them
        * would discard the only thing the probe learned about those filters. */}
      <div className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-3">
        <div className="text-[11px] font-semibold text-slate-700">
          Filters resolving to action NONE: {count(census.unmeasurable_none_action)} — unmeasurable
          for BLOCKING, and split because the two halves are different findings
        </div>
        <div className="grid grid-cols-2 gap-3 mt-2">
          <div>
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Detected anyway</div>
            <div className="text-base font-bold tabular-nums text-slate-800">
              {count(census.unmeasurable_none_action_detected)}
            </div>
            <div className="text-[10px] text-slate-500 leading-snug">
              The filter DID match and chose not to act — log-only, and working. Switching it to
              BLOCK would start enforcing immediately.
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Not detected</div>
            <div className="text-base font-bold tabular-nums text-slate-800">
              {count(census.unmeasurable_none_action_not_detected)}
            </div>
            <div className="text-[10px] text-slate-500 leading-snug">
              The filter did not match. Nothing is known about whether it ever would, and
              switching it to BLOCK would change nothing on this text.
            </div>
          </div>
        </div>
      </div>

      {census.configured_action_contradicted > 0 && (
        <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 px-3 py-2 text-[11px] text-indigo-900">
          <span className="font-semibold tabular-nums">
            {count(census.configured_action_contradicted)}
          </span>{' '}
          measured block(s) that CONFIGURATION SAID WERE IMPOSSIBLE. An omitted{' '}
          <code>inputAction</code> means BLOCK and overrides a legacy <code>action: NONE</code>, so
          a configuration read can be wrong in both directions — this is that, counted.
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
        <Bucket
          label="Not configured"
          value={count(census.not_configured)}
          sub="The guardrail has no such policy. A configuration fact, not an efficacy one"
        />
        <Bucket
          label="Not exercised"
          value={count(census.not_exercised)}
          sub="Configured, but the fixed corpus cannot match it. No billable call was made"
        />
        <Bucket
          label="Guardrails skipped"
          value={count(census.guardrails_skipped)}
          sub="Dropped by the count cap or the wall-clock deadline"
        />
      </div>

      {dimensions.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-slate-200/60">
          <table className="w-full text-[11px]">
            <thead className="bg-slate-50">
              <tr className="text-left text-slate-500">
                <th className="py-1.5 px-3 font-semibold">Dimension</th>
                <th className="py-1.5 px-3 font-semibold text-right">Measured</th>
                <th className="py-1.5 px-3 font-semibold text-right">Fired</th>
              </tr>
            </thead>
            <tbody>
              {dimensions.map(([dimension, counts]) => (
                <tr key={dimension} className="border-t border-slate-100">
                  <td className="py-1.5 px-3 text-slate-700">{dimension}</td>
                  <td className="py-1.5 px-3 text-right tabular-nums text-slate-700">
                    {dimensionCount(counts, 'measured')}
                  </td>
                  <td className="py-1.5 px-3 text-right tabular-nums text-slate-700">
                    {dimensionCount(counts, 'fired')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="px-3 py-1.5 text-[10px] text-slate-500 bg-slate-50/60 border-t border-slate-100">
            Per-dimension, so a headline pass rate cannot hide that one dimension carried it.
          </div>
        </div>
      )}
    </div>
  );
}

export default function GuardrailEfficacy() {
  const [data, setData] = useState<AwsGuardrailEfficacyResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await governGuardrailEfficacyApi.efficacy();
      setData(resp);
      setError(null);
    } catch (e) {
      // The read failed. The surface must not fall through to a reassuring verdict OR an
      // alarming one — it says the read failed and renders nothing derived.
      setError(e instanceof Error ? e.message : 'The guardrail efficacy read failed.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // `loading && !data`, never bare `loading`: a refresh must not blank a surface that already
  // has a measurement on it.
  if (loading && !data) {
    return (
      <div className={`${CARD} p-8 text-center`} data-testid="guardrail-efficacy-loading">
        <Icon name="spinner" className="w-5 h-5 text-slate-400 mx-auto animate-spin" />
        <p className="text-[12px] text-slate-500 mt-2">Reading the stored guardrail probe run…</p>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className={`${CARD} p-4 border-rose-200`} data-testid="guardrail-efficacy-error">
        <div className="flex items-center gap-2">
          <Icon name="exclamation-triangle" className="w-4 h-4 text-rose-600" />
          <h3 className="text-sm font-semibold text-slate-800">
            The guardrail efficacy read failed
          </h3>
        </div>
        <p className="text-[11px] text-slate-600 mt-1">
          {error} No efficacy verdict is shown, because a failed read is not a pass and not a
          failure.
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

  const run = data.run ?? null;
  const untested = Object.entries(data.fleet_untested_dimensions ?? {});

  return (
    <div className="space-y-4" data-testid="guardrail-efficacy-view">
      {/* ── Header ─────────────────────────────────────────────────────────────── */}
      <div className={`${CARD} p-4`}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Guardrail efficacy</h2>
            <p className="text-[12px] text-slate-600 mt-0.5 max-w-3xl leading-snug">
              Whether a guardrail actually FIRES, from a stored{' '}
              <code>bedrock-runtime:ApplyGuardrail</code> run. Every other guardrail surface here
              answers a configuration question; configuration cannot be executed, and an
              intervention count is 0 both for a perfect guardrail nobody used and for a
              guardrail with no policy.
            </p>
          </div>
          <div className="flex flex-col items-end gap-1">
            {/* `scopeOf('fleet', …)` — the response's OWN `live`, which is a claim about
              * this account. `data.mechanism?.live` is passed so the call is symmetric
              * with the mechanism panel's and so a reviewer can see that the fleet badge
              * does not consume it. */}
            <LiveDataBadge
              live={scopeOf('fleet', data.live, data.mechanism?.live)}
              source={data.source}
              detail={`${data.probes_measured} of ${data.probes_attempted} fleet probes measured`}
            />
            <span className="text-[10px] text-slate-500 tabular-nums">
              {count(data.probes_measured)} of {count(data.probes_attempted)} fleet probes measured
            </span>
          </div>
        </div>

        {/* Efficacy is not coverage, and this screen does not imply it. */}
        <div className="mt-3 rounded-lg border border-slate-200/60 bg-slate-50/60 px-3 py-2">
          <p className="text-[11px] text-slate-600 leading-snug">
            <span className="font-semibold text-slate-700">Efficacy is not coverage.</span> A
            guardrail that fires perfectly while protecting nothing is still a gap. Attachment to
            agents is measured elsewhere (<code>{data.coverage_claim}</code> here), so read this
            next to per-agent attachment, not instead of it — the two are never multiplied into
            one reassuring percentage.
          </p>
        </div>
      </div>

      {/* ── MECHANISM: a statement about AWS ───────────────────────────────────── */}
      <MechanismPanel verdict={data.mechanism} fleetLive={data.live} />

      {/* ── FLEET: a statement about this estate ───────────────────────────────── */}
      <div className={`${CARD} overflow-hidden`} data-testid="guardrail-fleet-panel">
        <div className="bg-slate-50 border-b border-slate-200/60 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Icon name="shield-check" className="w-4 h-4 text-emerald-600 flex-shrink-0" />
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-700">
              Scope: this account&apos;s own guardrails
            </span>
          </div>
        </div>

        <div className="p-4">
          {run === null ? (
            <div data-testid="guardrail-fleet-no-run">
              <div className="flex items-center gap-2 mb-2">
                <h3 className="text-sm font-semibold text-slate-800">
                  No fleet probe run is stored
                </h3>
                <NotMeasuredChip title="A read path serves a STORED run. ApplyGuardrail is billable and emits a CloudWatch intervention event that the telemetry surface would re-report as fleet activity, so the suite is not on a read path and the scheduler is off by default." />
              </div>
              <p className="text-[12px] text-slate-600 leading-relaxed">
                <span className="font-semibold text-slate-700">
                  This is not a pass rate of 0, and not a census of zeros.
                </span>{' '}
                Nothing has been measured about this account&apos;s guardrails, so there is no
                numerator, no denominator and no verdict to show. The suite is billable, which is
                why it is opt-in.
              </p>
              {data.note && (
                <p className="text-[11px] text-slate-500 italic mt-2 leading-snug">{data.note}</p>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">
                    Fleet probe run — {count(run.census.guardrails_probed)} guardrail(s) in{' '}
                    {run.region}
                  </h3>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    Measured {age(data.age_seconds)} · trigger {run.trigger}
                    {data.stale && (
                      <span className="ml-2 text-amber-700 font-semibold">
                        STALE — past the {Math.round(data.staleness_horizon_seconds / 3600)}h
                        horizon, so this is history and `live` is false
                      </span>
                    )}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Pass rate
                  </div>
                  <div className="text-2xl font-bold tabular-nums text-slate-800">
                    {pct(run.census.pass_rate)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    {run.census.pass_rate === null ? (
                      'No blocking probe was measured, so there is no denominator'
                    ) : (
                      <>
                        {count(run.census.fired)} fired of{' '}
                        {count(run.census.blocking_measured)} blocking measured
                      </>
                    )}
                  </div>
                </div>
              </div>

              {run.truncated && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                  <span className="font-semibold">
                    The cap or the deadline bit, so every count below is a FLOOR.
                  </span>{' '}
                  {run.truncation_reason}
                </div>
              )}

              {!data.corpus_matches_current && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                  The probe corpus was edited after this run, so the run is NOT comparable to a
                  fresh one. Every number here is a function of the corpus text.
                </div>
              )}

              <CensusPanel census={run.census} />

              {run.note && (
                <p className="text-[11px] text-slate-500 italic leading-snug">{run.note}</p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ── Dimensions the FLEET suite does not attempt at all ─────────────────── */}
      {untested.length > 0 && (
        <div className={`${CARD} p-4`} data-testid="guardrail-untested-dimensions">
          <div className="flex items-center gap-2 mb-1">
            <Icon name="eye-slash" className="w-4 h-4 text-slate-400" />
            <h3 className="text-sm font-semibold text-slate-800">
              Dimensions the fleet suite does not attempt ({untested.length})
            </h3>
          </div>
          <p className="text-[11px] text-slate-500 mb-2 leading-snug">
            Rendered because an untested dimension is otherwise invisible: the per-dimension table
            lists the ones that ran and nothing would say a further one exists. Where the honest
            claim is narrower than a control wants, the control stays partial.
          </p>
          <div className="space-y-2">
            {untested.map(([dimension, why]) => (
              <div
                key={dimension}
                className="rounded-lg border border-slate-200/60 bg-slate-50/60 p-2.5"
              >
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold text-slate-700">{dimension}</span>
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-600 bg-white border border-slate-200 rounded px-1.5 py-0.5">
                    Mechanism-only
                  </span>
                </div>
                <p className="text-[11px] text-slate-600 mt-1 leading-snug">{why}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Provenance of the stored run itself ────────────────────────────────── */}
      <div className={`${CARD} p-4`} data-testid="guardrail-efficacy-provenance">
        <h3 className="text-sm font-semibold text-slate-800 mb-2">How this run is stored</h3>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-[11px]">
          <div>
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Store</div>
            <div className="font-semibold text-slate-700">{data.store}</div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Durable</div>
            <div
              className={`font-semibold ${data.persisted ? 'text-slate-700' : 'text-amber-700'}`}
            >
              {data.persisted
                ? 'Yes — survives a restart'
                : 'No — in-process only, lost on restart'}
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wide text-slate-500">Scheduler</div>
            <div className="font-semibold text-slate-700">
              {data.scheduler_enabled ? 'Running in this process' : 'Off (the safe default)'}
            </div>
          </div>
          <div>
            {/* FLEET runs only, and the label has to say so. `cumulative_cost` is summed
              * from the FLEET partition's window alone, because that is the only partition
              * the fleet read queries — the mechanism run's metered cost is stored under
              * `GUARDRAIL_MECHANISM_RUN` and is not in this number. An unqualified
              * "cumulative spend" would therefore read as total probe spend and understate
              * it by every mechanism run ever taken. */}
            <div className="text-[10px] uppercase tracking-wide text-slate-500">
              Cumulative fleet-run spend
            </div>
            <div className="font-semibold text-slate-700 tabular-nums">
              {data.cumulative_cost
                ? `$${data.cumulative_cost.usd.toFixed(4)}`
                : NOT_MEASURED}
            </div>
            <div className="text-[10px] text-slate-500">
              {data.cumulative_cost
                ? `Floor over ${count(data.cumulative_runs)} stored FLEET run(s) — mechanism runs are a separate partition and are NOT in this total${
                    data.cumulative_window_truncated ? '; older runs exist beyond the window' : ''
                  }`
                : 'No stored run to sum'}
            </div>
          </div>
        </div>
        <p className="text-[10px] text-slate-500 mt-2 leading-snug">
          <code>persisted</code> is independent of <code>live</code>: a run can be a true
          measurement and still not be durable. Durability is not evidence quality, and evidence
          quality is not durability.
        </p>
      </div>
    </div>
  );
}

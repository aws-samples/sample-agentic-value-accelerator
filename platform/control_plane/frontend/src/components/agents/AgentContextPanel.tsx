/**
 * The per-agent expand panel on /registry/agents.
 *
 * NO LOGIC LIVES HERE. Every decision - which badge a section gets, whether a value is
 * measured or absent or inexpressible, whether the act-on link is enabled - comes from
 * `agentContextDerive`. That is the house pattern (`fleetActionDerive.ts` is the
 * precedent) and it exists because logic inside JSX cannot be mutation-tested: a gate can
 * only prove a rule it can call.
 *
 * THE RULE THIS PANEL EXISTS TO HOLD. A section is badged from ITS OWN `live`, never from
 * the envelope's. `sectionBadge()` takes no envelope parameter, so badging from the
 * envelope is unrepresentable rather than merely discouraged - Cedar being unreadable
 * leaves `network` fully populated and Live-badged.
 *
 * FOUR ABSENCES, NOT ONE, all rendered differently:
 *   not-measured    the read did not answer
 *   not-reported    it answered and AWS omitted the key
 *   not-assessed    declared in the registry schema, never written
 *   not-expressible AWS has no such field on this platform
 * A guardrail on an AgentCore runtime is the last of those, not a missing reading, and
 * collapsing it into "—" with no explanation is its own small lie.
 *
 * `LiveDataBadge live={false}` renders the word "Demo", which is the wrong word for an
 * absent measurement, so an unmeasured section gets `NotMeasuredChip` instead.
 *
 * FOUR WAYS THIS PANEL RENDERED MORE CONFIDENCE THAN ITS DATA SUPPORTED (all closed here)
 * --------------------------------------------------------------------------------------
 * 1. A DEGRADED 200 RENDERED THE FULL CONFIDENT GRID. `build_agent_context` returns HTTP
 *    200 with `live: false`, a `note`, `sections_measured: []` and NO section keys at all
 *    when `GetRegistryRecord` throws (`agent_context_service.py:605-615`). The amber arm was
 *    gated on `error || !ctx`, and that response is neither — so nine sections rendered
 *    their absence vocabulary as if nine reads had been attempted and had come back empty.
 *    The arm is now also taken when `measuredSections(ctx)` is empty, which is exactly the
 *    shape of that response and cannot be reached by a successful record read (a successful
 *    read always makes `identity` live).
 *
 * 2. `ctx.note` WAS RENDERED NOWHERE. The backend writes the most important sentence on the
 *    screen into it — "this is not a statement about the agent" on the total-degrade path,
 *    and the degraded sections BY NAME on the partial path — and the panel discarded it.
 *    Both arms print it now.
 *
 * 3. TWO CALL SITES PASSED A LITERAL LIVENESS FLAG. The join rows and the
 *    `ava_control_metadata` rows read `fieldView(true, meta?.avaKillSwitch, …)` — a
 *    hard-coded flag, which jumps the liveness-before-presence ordering that
 *    `agentContextDerive.fieldView` calls load-bearing.
 *    On a section the response omitted entirely, those rows asserted "AWS did not return
 *    this key" and "declared but never written" when the truth was that nobody looked. Both
 *    now pass `hasSectionData(section)` — the same predicate `sectionBadge` uses for a
 *    declared section, so a row can never claim more than its own section badge. Note the
 *    deliberate consequence: a record that reads fine but carries NO `customMetadata` gets
 *    "not measured" rather than "not assessed" on those six rows, because that is precisely
 *    what its section badge already says.
 *
 * 4. TEMPLATE STRINGS DEFEATED THE ABSENCE VOCABULARY. `fieldView` branches on
 *    `undefined`/`null`/`''`, and a template literal is none of those — so
 *    `` `${occ.fleet_agents_read} / ${occ.fleet_agents_total}` `` rendered the literal text
 *    "undefined / undefined" as a MEASURED fact, and `policy_count / enforcing_policy_count`
 *    did the same in a region with no gateway. Composites are now one row per value, so each
 *    absence is its own absence. Interpolation is allowed only inside a `format` callback,
 *    which `fieldView` invokes after the presence check has already passed.
 *
 * AND THE ONE NUMBER WITH A CLOCK ON IT
 * -------------------------------------
 * `role_occupancy` is the only section carrying its OWN `measured_at`, it can be up to 45s
 * older than the envelope's `read_at` (service-side cache) or 9s newer, and the header
 * prints one timestamp for everything. `occupancyAge`, `occupancyRenderable` and
 * `ROLE_OCCUPANCY_MAX_AGE_SEC` existed and were referenced NOWHERE outside the derive file,
 * so the ceiling was unwired: `blastRadiusText` with a `measured_at` of 2020 still returned
 * the reassuring "Denying this role stops 1 agent — this one" while `occupancyRenderable`
 * returned false for the same input. The sentence is now gated on the staleness check and
 * `measured_at` is its own row.
 */

import { useEffect, useState } from 'react';

import { Icon } from '../govern/icons';
import { LiveDataBadge } from '../govern/DataSourceIndicator';
import { NotMeasuredChip } from '../govern/KpiProvenance';
import { ActOnAgentLink } from '../govern/ActOnAgentLink';
import {
  ABSENCE_LABEL,
  ARMED_LABEL,
  GATEWAY_SCOPE_NOTE,
  PROVENANCE_VERDICT_LABEL,
  ROLE_OCCUPANCY_MAX_AGE_SEC,
  SECTION_META,
  SECTION_ORDER,
  armedView,
  blastRadiusText,
  deepLinkTarget,
  displayArn,
  envelopeDisagrees,
  fieldView,
  hasSectionData,
  joinBadge,
  measuredSections,
  notExpressible,
  occupancyAge,
  occupancyRenderable,
  provenanceVerdict,
  sectionBadges,
  type BadgeClass,
  type FieldView,
  type SectionId,
} from './agentContextDerive';
import { agentsApi, type AgentContextResponse } from './api';

/** One label/value row. `view` already decided what to show and why. */
function Row({ label, view }: { label: string; view: FieldView }) {
  return (
    <div className="flex items-start justify-between gap-3 py-1.5 border-b border-slate-100 last:border-0">
      <span className="text-xs text-slate-500 shrink-0">{label}</span>
      <span className="text-xs text-slate-900 text-right break-all" title={view.title}>
        {view.state === 'measured' ? (
          view.text
        ) : (
          <span className="text-slate-400">
            {view.text}
            <span className="ml-1.5 text-[10px] uppercase tracking-wide text-slate-400">
              {view.label}
            </span>
          </span>
        )}
      </span>
    </div>
  );
}

/**
 * The badge for one section. `scoped` is its own class on purpose: a gateway-wide fact is
 * neither measured-about-this-agent nor unmeasured, and rendering it as Live would make it
 * read as a property of the agent.
 */
function SectionBadge({ cls, source }: { cls: BadgeClass; source: string }) {
  if (cls === 'measured') return <LiveDataBadge live source={source} />;
  if (cls === 'scoped') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200"
        title={`${GATEWAY_SCOPE_NOTE}. Source: ${source}`}
      >
        <Icon name="globe-alt" className="h-3 w-3" />
        Gateway-wide
      </span>
    );
  }
  if (cls === 'declared') {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 ring-1 ring-slate-200"
        title={`Declared by AVA, not measured now. Source: ${source}`}
      >
        <Icon name="pencil-square" className="h-3 w-3" />
        Declared
      </span>
    );
  }
  return <NotMeasuredChip title={`No measurement. Source attempted: ${source}`} />;
}

function SectionShell({
  id,
  cls,
  source,
  note,
  children,
}: {
  id: SectionId;
  cls: BadgeClass;
  source: string;
  note?: string | null;
  children?: React.ReactNode;
}) {
  const meta = SECTION_META[id];
  return (
    <section className="rounded-lg border border-slate-200/70 bg-white/70 p-3">
      <header className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Icon name={meta.icon} className="h-4 w-4 text-slate-400 shrink-0" />
          <h4 className="text-xs font-semibold text-slate-900 truncate">{meta.label}</h4>
        </div>
        <SectionBadge cls={cls} source={source} />
      </header>
      {meta.scopeNote && (
        <p className="mb-2 text-[11px] font-medium text-amber-700">{meta.scopeNote}</p>
      )}
      <p className="mb-2 text-[11px] text-slate-500">{meta.purpose}</p>
      {children}
      {note && <p className="mt-2 text-[11px] text-slate-500 italic">{note}</p>}
    </section>
  );
}

export function AgentContextPanel({ recordId }: { recordId: string }) {
  const [ctx, setCtx] = useState<AgentContextResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    agentsApi
      .context(recordId)
      .then((r) => {
        if (!cancelled) setCtx(r);
      })
      .catch((e: unknown) => {
        // A failed fetch must NOT fall through to a cheerful empty panel. The defect this
        // guards against is live elsewhere in this app: a catch that left state null and
        // let a ternary render the emerald "all clear" arm.
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [recordId]);

  if (loading) {
    return (
      <div className="p-4 text-xs text-slate-500">Reading governance context…</div>
    );
  }

  // A DEGRADED 200 IS NOT A SUCCESS, and it was reaching the confident grid.
  //
  // `measuredSections` is derived from the nine section triples, not from the envelope's
  // self-report, so it is the same predicate the badges use. Empty means every section is
  // 'unmeasured' - which on this backend means the record read itself threw and no section
  // object was built at all. A successful record read always produces a live `identity`, so
  // this cannot fire on a partial degrade: eight dead sections and a live identity still
  // render the grid, because identity really was measured.
  const measured = ctx ? measuredSections(ctx) : [];
  const nothingMeasured = !!ctx && measured.length === 0;

  if (error || !ctx || nothingMeasured) {
    return (
      <div className="m-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
        <div className="flex items-center gap-1.5">
          <Icon name="exclamation-triangle" className="h-4 w-4 text-amber-600" />
          <span className="text-xs font-semibold text-amber-900">
            Context not measured
          </span>
        </div>
        <p className="mt-1 text-[11px] text-amber-800">
          {error ?? 'The context read returned nothing.'} This is not a statement about
          this agent&apos;s governance posture — nothing was read, so nothing is known.
        </p>
        {ctx && (
          <p className="mt-1 text-[11px] text-amber-800">
            The response arrived but measured 0 of {SECTION_ORDER.length} sections.
          </p>
        )}
        {/* The backend's own sentence, which this panel used to discard. */}
        {ctx?.note && (
          <p className="mt-1 text-[11px] text-amber-900">{ctx?.note}</p>
        )}
      </div>
    );
  }

  const badges = sectionBadges(ctx);
  const link = deepLinkTarget({
    fleetAgentId: ctx.fleet_agent_id ?? null,
    platform: ctx.platform ?? null,
    joinBasis: ctx.join?.join_basis ?? null,
  });
  const identity = ctx.identity;
  const join = ctx.join;
  const runtime = ctx.runtime;
  const network = ctx.network;
  const control = ctx.control;
  const occ = ctx.role_occupancy;
  const cedar = ctx.gateway_cedar;
  const disc = ctx.discovery;
  const meta = ctx.ava_control_metadata;
  const armed = armedView(control);

  // THE STALENESS CEILING, FINALLY WIRED. `nowMs` is read once so the age row, the
  // renderability gate and the withheld copy all describe the same instant.
  const nowMs = Date.now();
  const occFresh = occupancyRenderable(occ, nowMs);
  const occAge = occupancyAge(occ, nowMs);
  const blastRadius = blastRadiusText(occ);

  return (
    <div className="space-y-3 bg-slate-50/60 p-3">
      {envelopeDisagrees(ctx) && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 p-2.5">
          <p className="text-[11px] text-rose-900">
            <strong>Contradictory response.</strong> The envelope reports sections as
            measured that carry <code>live: false</code>. Treat every value below as
            unverified and report this.
          </p>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] text-slate-500">
          Envelope read at {ctx.read_at ?? 'unknown time'} · measured{' '}
          {ctx.sections_measured?.length ?? 0} of {SECTION_ORDER.length} sections.{' '}
          <span className="text-slate-400">
            One timestamp for the request, not for each reading — execution-role occupancy
            carries its own and prints it below.
          </span>
        </p>
        <ActOnAgentLink
          killSwitchId={link.killSwitchId}
          agentLabel={identity?.display_name || identity?.record_name || recordId}
          disabledReason={link.disabledReason}
        />
      </div>

      {/* The envelope's own degrade statement, which names the unmeasured sections. */}
      {ctx.note && (
        <p className="rounded-lg border border-slate-200 bg-white/70 p-2.5 text-[11px] text-slate-600">
          {ctx.note}
        </p>
      )}

      <div className="grid gap-3 md:grid-cols-2">
        <SectionShell id="identity" cls={badges.identity} source={identity?.source ?? ''} note={identity?.note}>
          <Row label="Record id" view={fieldView(identity?.live, identity?.record_id)} />
          <Row label="Record ARN" view={fieldView(identity?.live, identity?.record_arn, { format: (v) => displayArn(v as string) })} />
          <Row label="Name" view={fieldView(identity?.live, identity?.record_name)} />
          <Row label="Display name" view={fieldView(identity?.live, identity?.display_name)} />
          <Row label="Type" view={fieldView(identity?.live, identity?.record_type)} />
          <Row label="Status" view={fieldView(identity?.live, identity?.status)} />
          <Row
            label="Created by auto-detection"
            view={fieldView(identity?.live, PROVENANCE_VERDICT_LABEL[provenanceVerdict(identity)])}
          />
          <Row label="Schema compliance (AWS verdict)" view={fieldView(identity?.live, identity?.schema_compliance)} />
        </SectionShell>

        <SectionShell id="join" cls={joinBadge(join)} source={join?.source ?? ''} note={join?.note}>
          {/* `hasSectionData`, never a literal: an omitted section must read "not measured",
              not "AWS did not return this key". A join that READ carries `join_basis` on
              every branch of `_join`, so a bare triple here means the read did not answer. */}
          <Row label="Fleet agent id" view={fieldView(hasSectionData(join), join?.fleet_agent_id, { absence: 'not-reported' })} />
          <Row label="Join basis" view={fieldView(hasSectionData(join), join?.join_basis)} />
          <Row label="Source runtime ARN" view={fieldView(hasSectionData(join), join?.source_runtime_arn, { format: (v) => displayArn(v as string) })} />
        </SectionShell>

        <SectionShell id="control" cls={badges.control} source={control?.source ?? ''} note={control?.note}>
          <Row
            label="Kill switch"
            view={{
              state: armed === 'unknown' ? 'not-measured' : 'measured',
              text: ARMED_LABEL[armed],
              label: armed === 'unknown' ? ABSENCE_LABEL['not-measured'] : '',
              title:
                armed === 'unknown'
                  ? 'IAM could not be read. This is NOT a statement that the kill switch is off.'
                  : 'Read from iam:ListRolePolicies now.',
            }}
          />
          <Row label="Execution role" view={fieldView(control?.live, control?.role_arn)} />
          <Row label="Inline policies on role" view={fieldView(control?.live, control?.inline_policy_count)} />
          {control?.deny_scope_caveat && (
            <p className="mt-2 rounded bg-amber-50 p-2 text-[11px] text-amber-800">
              {control.deny_scope_caveat}
            </p>
          )}
        </SectionShell>

        <SectionShell id="role_occupancy" cls={badges.role_occupancy} source={occ?.source ?? ''} note={occ?.note}>
          <Row label="Role" view={fieldView(occ?.live, occ?.role_name)} />
          <Row label="Agents on this role" view={fieldView(occ?.live, occ?.agents_on_this_role)} />
          <Row label="Dedicated to this agent" view={fieldView(occ?.live, occ?.dedicated)} />
          {/* ONE ROW PER VALUE. The composite `${read} / ${total}` was a template literal,
              which `fieldView` can only ever classify as measured - so a response missing
              either number published the string "undefined / undefined" under a Live badge. */}
          <Row label="Fleet agents read" view={fieldView(occ?.live, occ?.fleet_agents_read)} />
          <Row label="Fleet agents total" view={fieldView(occ?.live, occ?.fleet_agents_total)} />
          {/* THIS SECTION'S OWN CLOCK. The header's `read_at` is the request's, and this
              reading can be up to 45s older than it. */}
          <Row label="Occupancy measured at" view={fieldView(occ?.live, occ?.measured_at)} />
          <Row
            label="Reading age"
            view={fieldView(occ?.live, occAge.ageSec, { format: (v) => `${String(v)}s` })}
          />
          {occFresh && blastRadius && (
            <p className="mt-2 rounded bg-slate-100 p-2 text-[11px] font-medium text-slate-700">
              {blastRadius}
            </p>
          )}
          {!occFresh && (
            <p className="mt-2 rounded bg-amber-50 p-2 text-[11px] text-amber-800">
              <strong>Blast radius withheld.</strong> A blast radius is the number an
              operator reads immediately before denying a role, so it is only published as
              present-tense state when the read answered, carried its own timestamp, and is
              no more than {ROLE_OCCUPANCY_MAX_AGE_SEC}s old. At least one of those failed —
              the three rows above say which. Re-expand the row to take a fresh reading.
            </p>
          )}
        </SectionShell>

        <SectionShell id="runtime" cls={badges.runtime} source={runtime?.source ?? ''} note={runtime?.note}>
          <Row label="Status" view={fieldView(runtime?.live, runtime?.status)} />
          <Row label="Version" view={fieldView(runtime?.live, runtime?.version)} />
          <Row label="Platform version" view={fieldView(runtime?.live, runtime?.platform_version)} />
          <Row label="Protocol" view={fieldView(runtime?.live, runtime?.server_protocol)} />
          <Row label="Artifact" view={fieldView(runtime?.live, runtime?.artifact_kind)} />
          <Row label="Failure reason" view={fieldView(runtime?.live, runtime?.failure_reason)} />
          <Row
            label="Guardrail binding"
            view={notExpressible(
              'An AgentCore runtime has no guardrail field in GetAgentRuntime. Classic Bedrock agents do — the two are not the same cell.',
            )}
          />
        </SectionShell>

        <SectionShell id="network" cls={badges.network} source={network?.source ?? ''} note={network?.note}>
          <Row label="Network mode" view={fieldView(network?.live, network?.network_mode)} />
          <Row label="VPC config" view={fieldView(network?.live, network?.network_mode_config, { absence: 'not-reported' })} />
          <Row label="Inbound authorizer configured" view={fieldView(network?.live, network?.authorizer_configured)} />
          <Row label="Header allowlist" view={fieldView(network?.live, network?.request_header_allowlist, { absence: 'not-reported' })} />
        </SectionShell>

        <SectionShell id="ava_control_metadata" cls={badges.ava_control_metadata} source={meta?.source ?? ''} note={meta?.note}>
          {/* `hasSectionData`, never a literal. "Declared but never written" is a claim
              about the registry; it may only be made when the registry was actually read.
              This is the same predicate `sectionBadge` applies to a declared section, so
              these rows can never claim more than the badge above them. */}
          <Row label="Reconciled at" view={fieldView(hasSectionData(meta), meta?.avaLastReconciledAt, { absence: 'not-assessed' })} />
          <Row label="Kill switch (declared)" view={fieldView(hasSectionData(meta), meta?.avaKillSwitch, { absence: 'not-assessed' })} />
          <Row label="Role shared (declared)" view={fieldView(hasSectionData(meta), meta?.avaExecutionRoleShared, { absence: 'not-assessed' })} />
          <Row label="Restrict role" view={fieldView(hasSectionData(meta), meta?.avaRestrictRole, { absence: 'not-assessed' })} />
          <Row label="Guardrail" view={fieldView(hasSectionData(meta), meta?.avaGuardrail, { absence: 'not-assessed' })} />
          <Row label="Require fields" view={fieldView(hasSectionData(meta), meta?.avaRequireFields, { absence: 'not-assessed' })} />
        </SectionShell>

        <SectionShell id="discovery" cls={badges.discovery} source={disc?.source ?? ''} note={disc?.note}>
          <Row label="Record status" view={fieldView(disc?.live, disc?.status)} />
          <Row label="Discoverable" view={fieldView(disc?.live, disc?.discoverable)} />
          <Row label="Auto-approval rules" view={fieldView(disc?.live, disc?.auto_approval_rules)} />
          {disc?.reason && <p className="mt-2 text-[11px] text-slate-500">{disc.reason}</p>}
        </SectionShell>

        <SectionShell id="gateway_cedar" cls={badges.gateway_cedar} source={cedar?.source ?? ''} note={cedar?.note}>
          <Row label="Policy engine" view={fieldView(cedar?.live, cedar?.engine_id)} />
          <Row label="Engine status" view={fieldView(cedar?.live, cedar?.engine_status)} />
          <Row label="Mode" view={fieldView(cedar?.live, cedar?.mode)} />
          {/* Split for the same reason as the occupancy pair: in a region with no gateway
              the composite printed "undefined / undefined" as a measured fact. A measured
              `0` here is a real finding and still renders as 0. */}
          <Row label="Policies" view={fieldView(cedar?.live, cedar?.policy_count)} />
          <Row label="Enforcing policies" view={fieldView(cedar?.live, cedar?.enforcing_policy_count)} />
          <Row label="Gateway authorizer" view={fieldView(cedar?.live, cedar?.authorizer_type)} />
          {cedar?.per_agent_reason && (
            <p className="mt-2 rounded bg-amber-50 p-2 text-[11px] text-amber-800">
              <strong>Not attributable to one agent.</strong> {cedar.per_agent_reason}
            </p>
          )}
          {!!cedar?.cedar_statements?.length && (
            <div className="mt-2">
              <p className="mb-1 text-[11px] font-medium text-slate-600">
                Cedar statements, verbatim (account id masked):
              </p>
              {cedar.cedar_statements.map((s, i) => (
                <pre
                  key={i}
                  className="mb-1 overflow-x-auto rounded bg-slate-900 p-2 text-[10px] leading-relaxed text-slate-100"
                >
                  {s}
                </pre>
              ))}
            </div>
          )}
        </SectionShell>
      </div>
    </div>
  );
}

export default AgentContextPanel;

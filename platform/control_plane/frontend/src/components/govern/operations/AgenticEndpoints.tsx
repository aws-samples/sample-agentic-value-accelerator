/**
 * AgenticEndpoints — governance for agentic AI tooling in the hands of CITIZEN DEVELOPERS.
 *
 * Amazon Quick on desktop, Claude Cowork, Microsoft Copilot and their kin: people who did
 * not traditionally code and now use these for productivity work AND coding assistance.
 * Distinct from the agentic *coding* tooling under Developer AI, which assumes a repo.
 *
 * WHAT THE GOVERNABLE RISK ACTUALLY IS
 * ------------------------------------
 * Not "a business user sent an email". It is REAL AUTOMATION REACHING REAL SYSTEMS with no
 * repo, no pull request, no code review, no SAST, no CI, no change record in the path. That
 * is not evasion — this tooling was never in scope for any of those controls. So the tab is
 * built around two questions, in this order:
 *
 *   1. Does this person AUTHOR something that runs?  (the authoring capability group)
 *   2. Did any engineering control stand between authoring and running?  (sdlc_provenance)
 *
 * `authoring_without_sdlc_control` is the money number and is rendered as the most severe
 * tile on the page: software is in production that no engineering process ever saw.
 *
 * NONE IS NOT UNKNOWN, AND THEY ARE NEVER SUMMED
 * ----------------------------------------------
 * `sdlc_provenance: 'none'` is a FINDING — we looked and no control applied. `'unknown'` is
 * a COLLECTION GAP — we never collected provenance. Adding them would either inflate the
 * finding with unmeasured records or soften the finding into a measurement problem. They
 * render in separate groups, in different colours, with different captions, and there is no
 * code path in this file that adds them together.
 *
 * The primitive the Developer AI surface lacks, and the reason this is its own tab, is an
 * endpoint identity that is not an EC2 instance — a laptop, a VDI, a phone — plus an
 * authored artifact with no SDLC provenance at all.
 *
 * WHY THIS TAB IS BUILT AROUND ITS OWN LIMITS
 * ------------------------------------------
 * AVA ships no endpoint collector. Until a customer wires one (SSM Inventory, Intune, Jamf,
 * an EDR feed), the backend returns `live:false` with `records: []` and a note naming what
 * to connect. So the honest first-run state of this tab is EMPTY — and an empty inventory
 * is absence of collection, never evidence of a clean estate. There is deliberately no mock
 * row, no seeded example, and nothing added to mockData.ts: a governance section populated
 * with invented rows is exactly the failure the Govern deep-audit waves have been removing.
 *
 * Consequences of that, visible in the code below:
 *   • Coverage renders BEFORE findings. "3 risky agents" is meaningless without "out of 12
 *     of 4,000 devices we can see".
 *   • `pct === null` renders "no denominator", NEVER 0%. Those are opposite readings: 0% is
 *     a control that is failing, no denominator is nothing to control.
 *   • `risk_score === null` renders "not scored", NEVER 0. A 0 would sort an uncollected
 *     agent to the safe end of every risk-ranked view.
 *   • `artifacts_authored === null` renders "uncounted", NEVER 0. "We could not count what
 *     this person built" and "this person built nothing" are opposite readings.
 *   • `coverage.blind_spots` comes from the backend as prose and is printed verbatim.
 *   • Every capability / permission / sanction bucket is always shown, including zeros. A
 *     missing `unknown` bucket reads as "no unknowns", the opposite of an absent measurement.
 *   • `local_exec` is called out as the highest risk in the enum: it runs an arbitrary local
 *     executable with caller-supplied environment variables (where credentials get injected)
 *     and produces no cloud audit record at all.
 *   • The header badge COUNTS measured coverage dimensions rather than OR-ing them, so one
 *     live signal cannot badge the whole tab as Live.
 */

import { useMemo, useState } from 'react';
import { Icon, type IconName } from '../icons';
import StatCard from '../StatCard';
import { MockDataBadge, LiveDataBadge, PendingDataBadge } from '../DataSourceIndicator';
import {
  useEucInventory,
  type EucInventoryResponse,
  type EucAgentRecord,
  type EucAgentCapability,
  type EucCapability,
  type SdlcProvenance,
  type CollectorSource,
  type IdentityConfidence,
  type PermissionState,
  type SanctionState,
  type CoverageRatio,
} from './useOperationsApi';

// ────────────────────────────────────────────────────────────────────────────────
// Display metadata. Every enum is spelled out in full so a `Record<Enum, …>` keeps the
// compiler responsible for completeness — a new backend enum member cannot silently
// render as blank or fall into a safe-looking default.
// ────────────────────────────────────────────────────────────────────────────────

interface Meta {
  label: string;
  chip: string;
  hint: string;
  icon: IconName;
}

/**
 * Which of the two capability groups a member belongs to.
 *
 * AUTHORING answers "is this person producing software that runs?" — that is what makes
 * someone a citizen developer, and it is the only thing that makes the SDLC-provenance
 * question apply at all. DEVICE answers "what can the tool reach while doing it?".
 */
type CapabilityGroup = 'authoring' | 'device';

/** Capability display metadata, carrying its group so grouping cannot drift from the enum. */
interface CapabilityMeta extends Meta {
  group: CapabilityGroup;
}

/**
 * Capabilities, AUTHORING group first, each group ordered most dangerous first. Risk lives
 * here, not in the tool's name: "Quick desktop is approved" says nothing, "Quick desktop
 * authors a flow that writes to the CRM and never passed a review" is the governable fact.
 *
 * The `Record<EucCapability, CapabilityMeta>` and the `group` field together make the
 * compiler responsible for completeness in BOTH directions: a new backend capability cannot
 * render as blank, and it cannot fall out of both group strips either, because the render
 * order below is derived from this object's keys rather than hand-maintained.
 */
const CAPABILITY_META: Record<EucCapability, CapabilityMeta> = {
  // ── Authoring: what makes a citizen developer ──────────────────────────────
  data_source_binding: {
    label: 'Binds system of record',
    chip: 'bg-rose-100 text-rose-700',
    icon: 'server-stack',
    group: 'authoring',
    hint:
      'Binds an authored automation to a system of record — a production database, a CRM, an ERP, a finance system. Authoring against a sandbox is a training exercise; authoring against production is a change to a production system made entirely outside change management. This is the capability that tells the two apart.',
  },
  agent_publishing: {
    label: 'Publishes to others',
    chip: 'bg-rose-100 text-rose-700',
    icon: 'share',
    group: 'authoring',
    hint:
      'Shares an authored agent or automation with other people. The blast-radius capability: the author’s unreviewed artifact becomes a dependency for colleagues who never saw how it was built and who reasonably assume someone vetted it.',
  },
  automation_authoring: {
    label: 'Authors automation',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'arrow-path-rounded-square',
    group: 'authoring',
    hint:
      'Builds a flow or automation that runs unattended — Quick Flows, Power Automate, a Copilot Studio agent, a scheduled Cowork task. Higher consequence than ad-hoc code because it persists and fires without the author present, so a mistake repeats on a schedule rather than once.',
  },
  code_authoring: {
    label: 'Authors code',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'code-bracket',
    group: 'authoring',
    hint:
      'Generates code or scripts that get run somewhere. The governance gap is not that the code exists, it is that it reached a runtime without passing a pull request, a reviewer, a SAST scan or a pipeline. An author with no collected SDLC provenance is unreviewed by default, because nothing in the path would have reviewed it.',
  },
  // ── Device: what the tool can reach ────────────────────────────────────────
  local_exec: {
    label: 'Local exec',
    chip: 'bg-rose-100 text-rose-700',
    icon: 'command-line',
    group: 'device',
    hint:
      'HIGHEST RISK. Runs a local MCP server as a process — an arbitrary executable (python, npx, node, uvx) with arguments and environment variables. Env vars are where credentials get injected, and this path exists only on the user-configured desktop, so it produces NO CloudTrail record. The admin-managed remote-MCP path does not support local stdio.',
  },
  mail_send: {
    label: 'Mail send',
    chip: 'bg-rose-100 text-rose-700',
    icon: 'envelope',
    group: 'device',
    hint:
      'Sends mail as the user — outbound impersonation, and the most common consequential action. Broken out from SaaS connector for that reason.',
  },
  scheduled_autonomy: {
    label: 'Scheduled autonomy',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'clock',
    group: 'device',
    hint:
      'Acts on a schedule with no human present. Stored permissions apply to scheduled agents too, so a grant made once keeps applying unattended.',
  },
  temp_dir_access: {
    label: 'Temp dir access',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'folder',
    group: 'device',
    hint:
      'Reaches system temp directories REGARDLESS of folder grants (C:\\TEMP, C:\\TMP on Windows; /tmp, /var/tmp, /usr/tmp elsewhere). Tracked separately because it means a folder-grant attestation alone overstates containment.',
  },
  saas_connector: {
    label: 'SaaS connector',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'link',
    group: 'device',
    hint:
      'OAuth-connected third-party service (Slack, Outlook, Gmail). Actions happen SaaS-side, so they are invisible to AWS telemetry entirely.',
  },
  local_file_read: {
    label: 'Local file read',
    chip: 'bg-sky-100 text-sky-700',
    icon: 'document-text',
    group: 'device',
    hint:
      'Reads explicitly granted folders. Each grant can carry its own keyword-search, semantic-search and knowledge-graph-extraction toggles.',
  },
  knowledge_index: {
    label: 'Knowledge index',
    chip: 'bg-sky-100 text-sky-700',
    icon: 'circle-stack',
    group: 'device',
    hint:
      'Indexes content into a searchable store or knowledge graph — a data residency and retention question, not just an access one.',
  },
  remote_mcp: {
    label: 'Remote MCP',
    chip: 'bg-emerald-100 text-emerald-700',
    icon: 'plug',
    group: 'device',
    hint:
      'Calls an admin-created remote MCP integration. The governable path: per-connector Create/Update, Share and Use permissions exist. Steer users here and treat local exec as the exception to detect.',
  },
};

/**
 * Capability render order, derived from the object above so nothing can be omitted by hand:
 * authoring group first (it is what makes someone a citizen developer), then device access,
 * each highest-risk-first. local_exec still leads the device group.
 */
const CAPABILITY_ORDER = Object.keys(CAPABILITY_META) as EucCapability[];

/** The two group strips. Derived, never hand-listed — see the note on CAPABILITY_META. */
const AUTHORING_CAPABILITIES = CAPABILITY_ORDER.filter(
  (k) => CAPABILITY_META[k].group === 'authoring'
);
const DEVICE_CAPABILITIES = CAPABILITY_ORDER.filter((k) => CAPABILITY_META[k].group === 'device');

/**
 * SDLC provenance metadata.
 *
 * `kind` is the load-bearing field and the reason this is not a flat four-bucket strip:
 *   'finding' — we looked at the control path and this is what we found.
 *   'gap'     — we never collected the control path, so there is nothing to find yet.
 *
 * `none` (finding) and `unknown` (gap) are rendered in separate groups with separate
 * captions and are NEVER added together anywhere in this file. Summing them would either
 * inflate a finding with unmeasured records or dilute a finding into a measurement problem.
 */
interface SdlcMeta extends Meta {
  kind: 'finding' | 'gap';
  /** One line stating what the bucket asserts, shown under the count. */
  reads: string;
}

const SDLC_META: Record<SdlcProvenance, SdlcMeta> = {
  none: {
    label: 'No control at all',
    chip: 'bg-rose-100 text-rose-700',
    icon: 'exclamation-triangle',
    kind: 'finding',
    reads: 'Measured: no review, scan, pipeline or change record in the path',
    hint:
      'FINDING. Authored and run with no engineering control in the path at all — no repo, no pull request, no reviewer, no SAST, no CI, no change record. This is the headline number of this surface, and it is NOT the same as "we did not collect provenance". Never add it to the unknown bucket.',
  },
  partial: {
    label: 'Partial control',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'circle-half',
    kind: 'finding',
    reads: 'Measured: some control applied, named rather than rounded up',
    hint:
      'FINDING. Some control applied — version-controlled but unreviewed, or reviewed but never scanned. Deliberately named rather than rounded up to Governed, because "it was in git" is not "it was reviewed".',
  },
  governed: {
    label: 'Governed',
    chip: 'bg-emerald-100 text-emerald-700',
    icon: 'check-badge',
    kind: 'finding',
    reads: 'Measured: landed in a repo, or passed a pipeline, review or change record',
    hint:
      'FINDING. The artifact landed in a repo, or passed a pipeline, a review or a change record. The only bucket that means an engineering control actually saw this software.',
  },
  unknown: {
    label: 'Not collected',
    chip: 'bg-slate-100 text-slate-600',
    icon: 'eye-slash',
    kind: 'gap',
    reads: 'Not measured: no provenance was collected for these authors',
    hint:
      'COLLECTION GAP, not a finding. Provenance was never collected, so whether any review or scan applied is unknown rather than satisfied. The backend scores this as risk-bearing rather than clean, but it is deliberately kept out of the "no control" number: a gap in measurement is not evidence of a missing control.',
  },
};

/**
 * Findings first, most severe first; the collection gap is rendered separately. Both lists
 * are derived from `SDLC_META` so a new provenance member cannot silently miss the strip,
 * and cannot land in the findings group without someone declaring it a finding.
 */
const SDLC_ORDER = Object.keys(SDLC_META) as SdlcProvenance[];
const SDLC_FINDING_ORDER = SDLC_ORDER.filter((k) => SDLC_META[k].kind === 'finding');
const SDLC_GAP_ORDER = SDLC_ORDER.filter((k) => SDLC_META[k].kind === 'gap');

const PERMISSION_META: Record<PermissionState, Meta> = {
  always_allow: {
    label: 'Always allow',
    chip: 'bg-rose-100 text-rose-700',
    icon: 'check-circle',
    hint: 'A standing grant. The capability runs with no prompt and no per-use decision.',
  },
  ask_each_time: {
    label: 'Ask each time',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'hand-raised',
    hint: 'A human confirms each use. Meaningful control, but it depends on the human.',
  },
  always_deny: {
    label: 'Always deny',
    chip: 'bg-emerald-100 text-emerald-700',
    icon: 'no-symbol',
    hint: 'Explicitly blocked.',
  },
  unknown: {
    label: 'Not collected',
    chip: 'bg-slate-100 text-slate-600',
    icon: 'eye-slash',
    hint:
      'No permission state was collected. Distinct from Always deny — absence of a grant record is NOT evidence of denial.',
  },
};

const SANCTION_META: Record<SanctionState, Meta> = {
  sanctioned: {
    label: 'Sanctioned',
    chip: 'bg-emerald-100 text-emerald-700',
    icon: 'check-badge',
    hint: 'The organisation has blessed this tool/capability pairing.',
  },
  unsanctioned: {
    label: 'Unsanctioned',
    chip: 'bg-rose-100 text-rose-700',
    icon: 'exclamation-triangle',
    hint: 'Not approved. Belongs in the Shadow AI queue, not a clean inventory list.',
  },
  pending_review: {
    label: 'Pending review',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'clock',
    hint: 'Submitted, not yet decided.',
  },
  unknown: {
    label: 'Sanction unknown',
    chip: 'bg-slate-100 text-slate-600',
    icon: 'eye-slash',
    hint: 'No sanction decision is recorded. Unmeasured, not approved.',
  },
};

const IDENTITY_META: Record<IdentityConfidence, Meta> = {
  federated: {
    label: 'Federated',
    chip: 'bg-emerald-100 text-emerald-700',
    icon: 'finger-print',
    hint:
      'Resolved to a directory principal — IAM Identity Center, Entra, Okta. Strong enough for attestation.',
  },
  inferred: {
    label: 'Inferred',
    chip: 'bg-amber-100 text-amber-700',
    icon: 'user-circle',
    hint:
      'Tied to a person via a secondary join (device owner, session name). Usable for triage, NOT for attestation or disciplinary evidence.',
  },
  unattributable: {
    label: 'Unattributable',
    chip: 'bg-rose-100 text-rose-700',
    icon: 'eye-slash',
    hint:
      'An action was observed but no human can be named. A governance finding in its own right — never silently folded into another user\u2019s totals.',
  },
};

/**
 * Look up collector metadata without trusting the union to be complete.
 *
 * `Record<CollectorSource, Meta>` only enforces exhaustiveness against the union as the
 * FRONTEND declares it. When the backend gained a `cloudwatch_logs` collector and this
 * union had not caught up, tsc stayed green and the missing entry was unreachable until a
 * real record arrived from that collector — at which point `COLLECTOR_META[c].hint` threw
 * and the error boundary blanked the entire tab.
 *
 * A governance surface must not be taken down by an enum it does not recognise yet. An
 * unknown collector is rendered as exactly that — named, neutral, and honest that we cannot
 * describe its coverage — rather than crashing or being silently dropped (dropping it would
 * understate the estate, which is the failure mode this module exists to prevent).
 */
function collectorMeta(source: CollectorSource | string): Meta {
  return (
    COLLECTOR_META[source as CollectorSource] ?? {
      label: String(source || 'unknown collector'),
      chip: 'bg-slate-100 text-slate-600',
      icon: 'question-mark-circle',
      hint:
        `This record came from a collector this build does not recognise ("${source}"). The ` +
        `record is shown because omitting it would understate the estate, but its coverage ` +
        `cannot be described here. Update CollectorSource and COLLECTOR_META to match the ` +
        `backend enum.`,
    }
  );
}

const COLLECTOR_META: Record<CollectorSource, Meta> = {
  cloudwatch_logs: {
    label: 'CloudWatch agent',
    chip: 'bg-indigo-100 text-indigo-700',
    icon: 'cloud',
    hint:
      'A redacted device digest written by the on-device collector script and shipped to a log group by the CloudWatch agent, read here with Logs Insights. Endpoint-sourced, so it reports what is CONFIGURED on the device — not what was invoked. The agent is only the transport; the script does the redaction, emitting environment-variable NAMES and counts, never values.',
  },
  ssm_inventory: {
    label: 'SSM Inventory',
    chip: 'bg-indigo-100 text-indigo-700',
    icon: 'cloud',
    hint:
      'AWS Systems Manager. Inventory is metadata-ONLY, so aws:file proves a config file exists and when it changed but cannot read which MCP servers are inside it. Contents need a custom-inventory script.',
  },
  intune: {
    label: 'Intune',
    chip: 'bg-indigo-100 text-indigo-700',
    icon: 'computer-desktop',
    hint: 'Microsoft Intune device inventory.',
  },
  jamf: {
    label: 'Jamf',
    chip: 'bg-indigo-100 text-indigo-700',
    icon: 'computer-desktop',
    hint: 'Jamf Pro macOS/iOS management.',
  },
  edr: {
    label: 'EDR',
    chip: 'bg-indigo-100 text-indigo-700',
    icon: 'shield-check',
    hint: 'CrowdStrike / Defender-class endpoint agent.',
  },
  cloudtrail: {
    label: 'CloudTrail',
    chip: 'bg-sky-100 text-sky-700',
    icon: 'archive-box',
    hint:
      'Cloud-side truth for AWS-native tools. For Amazon Quick that means eventSource quicksight.amazonaws.com and the InvokeAction data event, which is OFF by default and needs advanced event selectors.',
  },
  network_egress: {
    label: 'Network egress',
    chip: 'bg-sky-100 text-sky-700',
    icon: 'signal',
    hint:
      'Proxy/DNS evidence. Proves usage with no endpoint agent at all — the only signal available for an unmanaged device.',
  },
  manual: {
    label: 'Manual',
    chip: 'bg-slate-100 text-slate-600',
    icon: 'pencil',
    hint: 'Operator-entered. Never counts toward live coverage.',
  },
};

/** The collectors a customer can wire. Named explicitly in the empty state so the tab is
 *  actionable rather than merely blank. */
const COLLECTOR_OPTIONS: { name: string; icon: IconName; what: string; caveat: string }[] = [
  {
    name: 'AWS Systems Manager Inventory',
    icon: 'cloud',
    what: 'The AWS-native reference implementation. Associate an inventory collection on your managed nodes.',
    caveat:
      'Inventory is metadata-only: aws:file proves an agent config file exists and when it changed, but cannot read which MCP servers are inside it. Reading contents needs a custom-inventory script — two stages, two fidelities.',
  },
  {
    name: 'Microsoft Intune',
    icon: 'computer-desktop',
    what: 'Windows and mobile device inventory, including installed applications and their versions.',
    caveat: 'Covers enrolled devices only. A BYOD laptop off the tenant is invisible to it.',
  },
  {
    name: 'Jamf Pro',
    icon: 'device-phone-mobile',
    what: 'macOS and iOS inventory — serials, OS versions, installed applications.',
    caveat: 'Same enrolment boundary as Intune.',
  },
  {
    name: 'EDR feed (CrowdStrike / Defender)',
    icon: 'shield-check',
    what: 'Process-level visibility, which is the only channel that reliably sees a local MCP server actually execute.',
    caveat: 'Usually needs an export or streaming API rather than a console report.',
  },
];

// ────────────────────────────────────────────────────────────────────────────────
// Small presentational helpers
// ────────────────────────────────────────────────────────────────────────────────

function Chip({ meta, showIcon = false }: { meta: Meta; showIcon?: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold ${meta.chip}`}
      title={meta.hint}
    >
      {showIcon && <Icon name={meta.icon} className="w-3 h-3" />}
      {meta.label}
    </span>
  );
}

/**
 * Per-tile provenance, mirroring OpsOverview's `KpiSource`.
 *
 * A tile fed by a non-live payload carries its own Demo badge, so the header badge can state
 * the split without any individual number passing itself off as measured.
 */
function TileSource({ live, sub, need }: { live: boolean; sub: string; need: string }) {
  if (live) return <>{sub}</>;
  return (
    <span className="flex flex-col gap-0.5">
      <span>{sub}</span>
      <span className="inline-flex"><MockDataBadge integration={need} /></span>
    </span>
  );
}

/**
 * One coverage ratio as a canonical StatCard tile.
 *
 * Note the `=== null` test on `pct`. A `pct` of 0 is a real measured zero — a control that
 * is failing — and must not be swallowed by a falsy check that lumps it in with "there was
 * no denominator", which is the opposite reading.
 */
function CoverageTile({ ratio, live }: { ratio: CoverageRatio; live: boolean }) {
  const measured = ratio.pct !== null;
  const variant = !measured
    ? 'muted'
    : ratio.complete
      ? 'success'
      : ratio.pct === 0
        ? 'danger'
        : 'warning';

  return (
    <StatCard
      label={ratio.label}
      value={
        measured ? (
          <span className="tabular-nums">{ratio.pct}%</span>
        ) : (
          <span className="text-slate-400" title="The denominator is zero, so there is no percentage to state. This is not 0% coverage.">
            &mdash;
          </span>
        )
      }
      variant={variant}
      sub={
        <span className="flex flex-col gap-0.5">
          <span className="tabular-nums">
            {ratio.covered} / {ratio.total} {ratio.unit}
          </span>
          {!measured && (
            <span className="text-slate-500">
              No denominator &mdash; nothing of this kind was found to measure
            </span>
          )}
          {ratio.note && <span className="text-slate-500 leading-snug">{ratio.note}</span>}
          {!live && (
            <span className="inline-flex">
              <MockDataBadge integration="Connect an endpoint collector (SSM, Intune, Jamf, EDR)" />
            </span>
          )}
        </span>
      }
    />
  );
}

/**
 * A bucket strip with every key of the enum present, so a zero renders as a visible zero
 * rather than an absent row. An absent `unknown` bucket reads as "no unknowns", which is the
 * opposite of "we did not measure".
 */
function BucketStrip<T extends string>({
  title,
  counts,
  meta,
  order,
  highlight,
}: {
  title: string;
  counts: Record<string, number>;
  meta: Record<T, Meta>;
  order: T[];
  /** Key to mark as the highest-risk member of the enum, whatever its count. */
  highlight?: T;
}) {
  return (
    <div>
      <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
        {title}
      </div>
      <div className="flex flex-wrap gap-2">
        {order.map((key) => {
          const m = meta[key];
          // `?? 0` deliberately: every bucket is always rendered.
          const count = counts[key] ?? 0;
          const isHighlight = highlight === key;
          return (
            <div
              key={key}
              title={m.hint}
              className={`px-2.5 py-1.5 rounded-lg border ${
                isHighlight
                  ? 'border-rose-300 bg-rose-50'
                  : count > 0
                    ? 'border-slate-200 bg-white'
                    : 'border-slate-100 bg-slate-50'
              }`}
            >
              <div className="flex items-center gap-2">
                <Icon
                  name={m.icon}
                  className={`w-3.5 h-3.5 ${isHighlight ? 'text-rose-600' : count > 0 ? 'text-slate-500' : 'text-slate-300'}`}
                />
                <span
                  className={`text-sm font-bold tabular-nums ${
                    isHighlight ? 'text-rose-700' : count > 0 ? 'text-slate-900' : 'text-slate-400'
                  }`}
                >
                  {count}
                </span>
                <span className={`text-[11px] ${isHighlight ? 'text-rose-700 font-medium' : 'text-slate-600'}`}>
                  {m.label}
                </span>
                {isHighlight && (
                  <span className="text-[9px] font-semibold uppercase tracking-wide text-rose-600">
                    highest risk
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * One SDLC provenance bucket.
 *
 * The `kind` drives the visual language, not just the colour:
 *   findings get a solid border and a measured-value treatment;
 *   the collection gap gets a DASHED border — the same convention MockDataBadge uses for
 *   "this is not a measurement" — plus an explicit "not measured" micro-label.
 *
 * The denominator stays visible as `n of N authoring agents` rather than collapsing to a
 * percentage, matching CoverageTile: a ratio cannot quietly become a fabricated 100%.
 */
function SdlcTile({
  bucket,
  count,
  authoringAgents,
}: {
  bucket: SdlcProvenance;
  count: number;
  authoringAgents: number;
}) {
  const m = SDLC_META[bucket];
  const isGap = m.kind === 'gap';
  // `none` is the one bucket that is a headline finding, so it is the most severe tile in
  // the strip whenever it is non-zero. A zero still renders — as a zero, not as absence.
  const severe = bucket === 'none' && count > 0;

  return (
    <div
      title={m.hint}
      className={`rounded-lg border px-3 py-2 ${
        severe
          ? 'border-rose-300 bg-rose-50 ring-1 ring-rose-200'
          : isGap
            ? 'border-slate-300 border-dashed bg-slate-50'
            : count > 0
              ? 'border-slate-200 bg-white'
              : 'border-slate-100 bg-slate-50'
      }`}
    >
      <div className="flex items-center gap-2">
        <Icon
          name={m.icon}
          className={`w-3.5 h-3.5 ${
            severe ? 'text-rose-600' : count > 0 ? 'text-slate-500' : 'text-slate-300'
          }`}
        />
        <span
          className={`text-sm font-bold tabular-nums ${
            severe ? 'text-rose-700' : count > 0 ? 'text-slate-900' : 'text-slate-400'
          }`}
        >
          {count}
        </span>
        <span className={`text-[11px] ${severe ? 'text-rose-700 font-medium' : 'text-slate-600'}`}>
          {m.label}
        </span>
        <span
          className={`text-[9px] font-semibold uppercase tracking-wide ${
            isGap ? 'text-slate-500' : severe ? 'text-rose-600' : 'text-slate-400'
          }`}
        >
          {isGap ? 'not measured' : 'finding'}
        </span>
      </div>
      <div className="text-[10px] text-slate-500 mt-1 leading-snug">{m.reads}</div>
      <div className="text-[10px] text-slate-400 mt-0.5 tabular-nums">
        {authoringAgents > 0 ? (
          <>
            {count} of {authoringAgents} authoring agent{authoringAgents === 1 ? '' : 's'}
          </>
        ) : (
          <span title="No agent with an authoring capability has been reported, so there is no denominator for this bucket. That is a collection state, not a clean estate.">
            no authoring agent reported &mdash; no denominator
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * The SDLC provenance strip: all four buckets, always, over the AUTHORING denominator.
 *
 * Two things this must never do, both of which the layout enforces structurally rather than
 * by convention:
 *   1. Count over `total_records`. The SDLC question does not apply to a read-only
 *      productivity tool, so the denominator is `authoring_agents` and the strip says so.
 *   2. Put `none` and `unknown` in the same row, same colour, or same total. They live in
 *      two captioned groups separated by a rule, and no sum of them is computed anywhere.
 */
function SdlcProvenanceStrip({
  counts,
  authoringAgents,
  totalRecords,
  live,
}: {
  counts: Record<string, number>;
  authoringAgents: number;
  totalRecords: number;
  live: boolean;
}) {
  // `?? 0` deliberately: the backend omits empty buckets, and an absent `unknown` bucket
  // would read as "nothing unmeasured", the opposite of what an absent measurement means.
  const noneCount = counts['none'] ?? 0;
  const unknownCount = counts['unknown'] ?? 0;

  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 flex-wrap mb-1.5">
        <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide">
          SDLC provenance of authored artifacts
        </div>
        <div className="text-[10px] text-slate-500">
          Counted over{' '}
          <span className="font-semibold text-slate-700 tabular-nums">
            {authoringAgents} authoring agent{authoringAgents === 1 ? '' : 's'}
          </span>{' '}
          only &mdash; not all{' '}
          <span className="tabular-nums">{totalRecords}</span> inventoried agent
          {totalRecords === 1 ? '' : 's'}. A read-only productivity tool authors nothing, so
          the question does not apply to it.
        </div>
      </div>

      <div className="rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-3 space-y-3">
        <div>
          <div className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide mb-1.5 flex items-center gap-1.5">
            <Icon name="document-check" className="w-3.5 h-3.5 text-slate-500" />
            Measured &mdash; what the control path actually was
          </div>
          <div className="flex flex-wrap gap-2">
            {SDLC_FINDING_ORDER.map((bucket) => (
              <SdlcTile
                key={bucket}
                bucket={bucket}
                count={counts[bucket] ?? 0}
                authoringAgents={authoringAgents}
              />
            ))}
          </div>
        </div>

        {/* A rule, not a gap in spacing. The split between a finding and a missing
            measurement is the single most important distinction on this panel. */}
        <div className="border-t border-slate-200 pt-3">
          <div className="text-[10px] font-semibold text-slate-600 uppercase tracking-wide mb-1.5 flex items-center gap-1.5">
            <Icon name="eye-slash" className="w-3.5 h-3.5 text-slate-500" />
            Not measured &mdash; a collection gap, never a finding
          </div>
          <div className="flex flex-wrap gap-2">
            {SDLC_GAP_ORDER.map((bucket) => (
              <SdlcTile
                key={bucket}
                bucket={bucket}
                count={counts[bucket] ?? 0}
                authoringAgents={authoringAgents}
              />
            ))}
          </div>
        </div>

        <p className="text-[10px] text-slate-600 leading-snug border-t border-slate-200 pt-2">
          <span className="font-semibold text-slate-700">
            These two groups are never added together.
          </span>{' '}
          <span className="font-semibold text-rose-700 tabular-nums">{noneCount}</span> agent
          {noneCount === 1 ? '' : 's'} authored software with no engineering control in the path
          &mdash; that is a measured finding. A separate{' '}
          <span className="font-semibold text-slate-700 tabular-nums">{unknownCount}</span> agent
          {unknownCount === 1 ? '' : 's'} had no provenance collected at all &mdash; that is a gap
          in what we can see. Summing them would either overstate the finding or excuse it, so
          no number on this page does.
          {!live && (
            <>
              {' '}
              <span className="inline-flex align-middle">
                <MockDataBadge integration="A collector that reports sdlc_provenance — usually an endpoint feed joined to your repo, pipeline and change systems" />
              </span>
            </>
          )}
        </p>
      </div>
    </div>
  );
}

/**
 * Artifact count for one record. `null` is "uncounted" and renders as an em-dash.
 *
 * The same `=== null` discipline as `risk_score` and `pct`, for the same reason: a 0 here
 * would read as "this citizen developer built nothing", which is the opposite of "no
 * collector could tell us what they built". Most collectors cannot see this at all.
 */
function ArtifactsAuthored({ count }: { count: number | null | undefined }) {
  if (count === null || count === undefined) {
    return (
      <span
        className="inline-flex items-center gap-1 text-slate-500"
        title="Uncounted: no collector reported an artifact count for this principal. This is NOT zero — 'we could not count what they built' and 'they built nothing' are opposite readings."
      >
        <span className="text-slate-400 font-semibold">&mdash;</span> artifacts uncounted
      </span>
    );
  }
  return (
    <span
      className="tabular-nums"
      title="Scripts, flows or agents this principal authored in the window, as reported by the collector."
    >
      {count} artifact{count === 1 ? '' : 's'} authored
    </span>
  );
}

/**
 * Per-record SDLC provenance.
 *
 * Three visually distinct outcomes, on purpose:
 *   `none`    → solid rose badge, the same weight as the Local exec badge. A finding.
 *   `unknown` → DASHED slate badge. A missing measurement, and it must not look like a
 *               finding or like a pass.
 *   otherwise → the bucket's own chip.
 *
 * When the record has no authoring capability the field is shown as not-applicable rather
 * than hidden, so a reader can tell "the question does not apply here" apart from "we
 * decided not to show you".
 */
function SdlcRecordChip({ provenance, authors }: { provenance: SdlcProvenance; authors: boolean }) {
  const m = SDLC_META[provenance];

  if (!authors) {
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium bg-slate-50 text-slate-500 border border-slate-200"
        title="This agent has no authoring capability, so the SDLC-provenance question does not apply to it. The backend still carries the field and deliberately ignores it in scoring."
      >
        <Icon name="minus" className="w-3 h-3" />
        SDLC n/a &middot; authors nothing
      </span>
    );
  }

  if (provenance === 'none') {
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-rose-600 text-white"
        title={m.hint}
      >
        <Icon name={m.icon} className="w-3 h-3" />
        No SDLC control
      </span>
    );
  }

  if (provenance === 'unknown') {
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-600 border border-dashed border-slate-400"
        title={m.hint}
      >
        <Icon name={m.icon} className="w-3 h-3" />
        SDLC not collected
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold ${m.chip}`}
      title={m.hint}
    >
      <Icon name={m.icon} className="w-3 h-3" />
      SDLC: {m.label}
    </span>
  );
}

/** Risk bands match the platform scale: Critical 75-100, High 50-74, Medium 25-49, Low 0-24. */
function riskBand(score: number): { label: string; chip: string } {
  if (score >= 75) return { label: 'Critical', chip: 'bg-rose-100 text-rose-700' };
  if (score >= 50) return { label: 'High', chip: 'bg-amber-100 text-amber-700' };
  if (score >= 25) return { label: 'Medium', chip: 'bg-sky-100 text-sky-700' };
  return { label: 'Low', chip: 'bg-emerald-100 text-emerald-700' };
}

/**
 * Risk score cell. `null` is "not scored", rendered as an em-dash — never 0.
 *
 * The backend returns null when a record arrived with no capabilities, so there was nothing
 * to weight. A 0 here would claim the agent was assessed and found harmless, and would sort
 * it to the safe end of a risk-ranked table.
 */
function RiskScore({ score }: { score: number | null }) {
  if (score === null) {
    return (
      <span
        className="inline-flex items-center gap-1.5 text-[11px] text-slate-500"
        title="Not scored: too little was collected to score this agent honestly. An unscored agent is not a safe agent — this is not a zero."
      >
        <span className="text-base font-semibold text-slate-400">&mdash;</span>
        not scored
      </span>
    );
  }
  const band = riskBand(score);
  return (
    <span className="inline-flex items-center gap-2">
      <span className="text-base font-semibold text-slate-900 tabular-nums">{score}</span>
      <span className={`px-1.5 py-0.5 rounded text-[9px] font-semibold ${band.chip}`}>{band.label}</span>
    </span>
  );
}

function fmtDate(value?: string | null): string {
  if (!value) return 'not observed';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// ────────────────────────────────────────────────────────────────────────────────
// Record row
// ────────────────────────────────────────────────────────────────────────────────

function CapabilityDetail({ cap }: { cap: EucAgentCapability }) {
  const meta = CAPABILITY_META[cap.capability];
  const isExec = cap.capability === 'local_exec';
  return (
    <div
      className={`rounded-lg border px-3 py-2 ${isExec ? 'border-rose-200 bg-rose-50/60' : 'border-slate-200 bg-white'}`}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <Icon name={meta.icon} className={`w-3.5 h-3.5 ${isExec ? 'text-rose-600' : 'text-slate-500'}`} />
        <span className={`text-[12px] font-medium ${isExec ? 'text-rose-800' : 'text-slate-800'}`}>
          {meta.label}
        </span>
        <Chip meta={PERMISSION_META[cap.permission]} />
        <Chip meta={SANCTION_META[cap.sanction]} />
        {isExec && (
          <span
            className="text-[9px] font-semibold uppercase tracking-wide text-rose-700"
            title={meta.hint}
          >
            no cloud audit record
          </span>
        )}
      </div>
      <dl className="mt-1.5 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-1 text-[11px]">
        <div className="md:col-span-2">
          <dt className="text-slate-500">Evidence</dt>
          <dd className="text-slate-700">{cap.evidence}</dd>
        </div>
        {cap.detail && (
          <div className="md:col-span-2">
            <dt className="text-slate-500">Detail</dt>
            <dd className="font-mono text-[10px] text-slate-600 break-all">{cap.detail}</dd>
          </div>
        )}
        <div>
          <dt className="text-slate-500">Last exercised</dt>
          <dd className="text-slate-700">
            {cap.last_exercised ? (
              fmtDate(cap.last_exercised)
            ) : (
              <span title="Unobserved, NOT unused. Most EUC channels cannot see when a capability was actually exercised.">
                Unobserved &mdash; not the same as unused
              </span>
            )}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function RecordRow({ rec }: { rec: EucAgentRecord }) {
  const [open, setOpen] = useState(false);
  const hasExec = rec.capabilities.some((c) => c.capability === 'local_exec');
  // Whether the SDLC question applies at all. Mirrors the backend's authoring set exactly,
  // and both sides derive it from the same group metadata rather than a second hand-list.
  const authors = rec.capabilities.some(
    (c) => CAPABILITY_META[c.capability].group === 'authoring'
  );
  // The defining finding of this surface: real automation authored, nothing in the path.
  const uncontrolledAuthoring = authors && rec.sdlc_provenance === 'none';
  const caps = useMemo(
    () =>
      [...rec.capabilities].sort(
        (a, b) => CAPABILITY_ORDER.indexOf(a.capability) - CAPABILITY_ORDER.indexOf(b.capability)
      ),
    [rec.capabilities]
  );

  return (
    <div
      className={
        hasExec || uncontrolledAuthoring
          ? 'bg-rose-50/40'
          : rec.needs_attention
            ? 'bg-amber-50/40'
            : undefined
      }
    >
      <div className="flex items-start justify-between gap-3 px-4 py-3 hover:bg-white/70 transition-colors">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <Icon name="cpu-chip" className="w-4 h-4 text-slate-400 flex-shrink-0" />
            <span className="text-sm font-medium text-slate-900">{rec.tool}</span>
            {rec.tool_version && (
              <span className="text-[10px] font-mono text-slate-400">{rec.tool_version}</span>
            )}
            {rec.vendor && <span className="text-[10px] text-slate-400">{rec.vendor}</span>}
            <Chip meta={SANCTION_META[rec.sanction]} />
            <Chip meta={IDENTITY_META[rec.identity_confidence]} />
            <SdlcRecordChip provenance={rec.sdlc_provenance} authors={authors} />
            {hasExec && (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-rose-600 text-white"
                title={CAPABILITY_META.local_exec.hint}
              >
                <Icon name="command-line" className="w-3 h-3" />
                Local exec
              </span>
            )}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            {rec.principal ?? (
              <span
                className="text-rose-600"
                title="No human can be named for this record. Not folded into anyone else's totals."
              >
                No principal resolved
              </span>
            )}
            {' · '}
            {rec.endpoint ? (
              <span title={collectorMeta(rec.endpoint.collector).hint}>
                {rec.endpoint.hostname ?? rec.endpoint.endpoint_id}
                {rec.endpoint.os_platform ? ` (${rec.endpoint.os_platform}${rec.endpoint.os_version ? ` ${rec.endpoint.os_version}` : ''})` : ''}
                {rec.endpoint.managed ? ' · managed' : ' · unmanaged'}
              </span>
            ) : (
              <span title="The record came from a cloud-only signal, so the device behind it is genuinely unknown rather than assumed absent.">
                Device unknown (cloud-only signal)
              </span>
            )}
            {' · seen '}
            {fmtDate(rec.last_seen)}
            {/* Only stated where authoring makes it meaningful. An artifact count against a
                read-only tool would invite the reader to compare zeros that mean nothing. */}
            {authors && (
              <>
                {' · '}
                <ArtifactsAuthored count={rec.artifacts_authored} />
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
            {caps.map((c, i) => (
              <Chip key={`${c.capability}-${i}`} meta={CAPABILITY_META[c.capability]} showIcon />
            ))}
            {caps.length === 0 && (
              <span className="text-[10px] text-slate-500 italic">
                No capabilities collected for this record
              </span>
            )}
            {rec.collectors.map((c) => (
              <Chip key={c} meta={collectorMeta(c)} />
            ))}
          </div>
          {rec.needs_attention && rec.attention_reason && (
            <div className="flex items-start gap-1.5 mt-1.5 text-[11px] text-amber-800">
              <Icon name="exclamation-triangle" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
              <span>{rec.attention_reason}</span>
            </div>
          )}
        </div>
        <div className="flex flex-col items-end gap-1.5 flex-shrink-0">
          <RiskScore score={rec.risk_score} />
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            className="text-xs text-blue-600 hover:text-blue-700 font-medium"
            aria-expanded={open}
          >
            {open ? 'Hide evidence' : 'Evidence'}
          </button>
        </div>
      </div>
      {open && (
        // Every capability states what earned it. A capability claim without its evidence is
        // an assertion, and this tab's whole point is not making those.
        <div className="px-4 pb-3 pt-1 bg-white/70 border-t border-slate-100 space-y-2">
          {caps.length > 0 ? (
            caps.map((c, i) => <CapabilityDetail key={`${c.capability}-detail-${i}`} cap={c} />)
          ) : (
            <div className="text-[11px] text-slate-600">
              The collector reported this agent with no capabilities, so there is nothing to
              weight and the record is deliberately left unscored.
            </div>
          )}
          <dl className="grid grid-cols-1 md:grid-cols-3 gap-x-6 gap-y-1 text-[11px] pt-1">
            <div>
              <dt className="text-slate-500">SDLC provenance</dt>
              <dd className="text-slate-700">
                {authors ? (
                  <span title={SDLC_META[rec.sdlc_provenance].hint}>
                    {SDLC_META[rec.sdlc_provenance].label}
                    <span className="text-slate-400">
                      {' '}
                      &middot;{' '}
                      {SDLC_META[rec.sdlc_provenance].kind === 'gap'
                        ? 'not measured'
                        : 'measured finding'}
                    </span>
                  </span>
                ) : (
                  <span title="No authoring capability was collected for this agent, so no engineering control was expected to apply. The field is carried but not scored.">
                    Not applicable &mdash; authors nothing
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Artifacts authored</dt>
              <dd className="text-slate-700">
                <ArtifactsAuthored count={rec.artifacts_authored} />
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">First seen</dt>
              <dd className="text-slate-700">{fmtDate(rec.first_seen)}</dd>
            </div>
            <div>
              <dt className="text-slate-500">Device owner</dt>
              <dd className="text-slate-700">{rec.endpoint?.owner_principal ?? 'not resolved'}</dd>
            </div>
            <div>
              <dt className="text-slate-500">Device identity confidence</dt>
              <dd className="text-slate-700">
                {rec.endpoint ? IDENTITY_META[rec.endpoint.identity_confidence].label : 'no device record'}
              </dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────────
// Empty state — the honest first-run view
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Rendered whenever the inventory has no records. Deliberately NOT a spinner and NOT a set
 * of sample rows: it names the collectors that produce this contract, states the caveat for
 * each, and prints the backend's own note verbatim so the reason is the backend's reason and
 * not a UI guess.
 */
function CollectorSetupPanel({ data }: { data: EucInventoryResponse }) {
  return (
    <div className="px-5 py-6">
      <div className="flex items-start gap-3 mb-4">
        <div className="w-10 h-10 rounded-lg bg-slate-100 flex items-center justify-center flex-shrink-0">
          <Icon name="computer-desktop" className="w-5 h-5 text-slate-400" />
        </div>
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-slate-800">
              No endpoint collector has reported
            </span>
            <PendingDataBadge api="POST /api/v1/govern/euc/ingest" />
          </div>
          <p className="text-[12px] text-slate-600 mt-1 max-w-3xl leading-snug">
            This is absence of collection, <span className="font-semibold">not</span> absence of
            risk. AVA ships no endpoint agent on purpose &mdash; governing citizen-developer
            tooling should not require you to deploy another one. Point whatever you already run
            at the ingest endpoint and this inventory becomes live. Note what an empty inventory
            specifically does <span className="font-semibold">not</span> say: it does not say
            nobody is authoring automations against production systems. That question is
            unanswered here, not answered clean.
          </p>
        </div>
      </div>

      {/* The backend's own explanation, verbatim. It knows which failure it hit — the store
          being absent, unreachable, or reachable-but-silent are three different problems. */}
      {data.note && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 mb-4">
          <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">
            Backend report &middot; source: {data.source}
          </div>
          <p className="text-[11px] text-slate-700 leading-snug">{data.note}</p>
        </div>
      )}

      <div className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide mb-2">
        Connect any one of these
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {COLLECTOR_OPTIONS.map((opt) => (
          <div key={opt.name} className="rounded-lg border border-slate-200 bg-white px-4 py-3">
            <div className="flex items-center gap-2">
              <Icon name={opt.icon} className="w-4 h-4 text-indigo-600" />
              <span className="text-[12px] font-semibold text-slate-800">{opt.name}</span>
            </div>
            <p className="text-[11px] text-slate-600 mt-1 leading-snug">{opt.what}</p>
            <p className="text-[11px] text-amber-800 mt-1.5 leading-snug flex gap-1.5">
              <Icon name="information-circle" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
              <span>{opt.caveat}</span>
            </p>
          </div>
        ))}
      </div>

      {/* The authoring question, and an honest account of why it is the hard one. A collector
          that reports only "Quick desktop is installed" cannot answer it at all. */}
      <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50/50 px-4 py-3">
        <div className="flex items-center gap-2 mb-1.5">
          <Icon name="code-bracket" className="w-4 h-4 text-amber-700" />
          <span className="text-[11px] font-semibold text-amber-900 uppercase tracking-wide">
            To answer the authoring question, a collector must report three more things
          </span>
        </div>
        <ul className="space-y-1.5 text-[11px] text-amber-900/90">
          <li className="flex gap-2">
            <span className="text-amber-600 flex-shrink-0">&bull;</span>
            <span>
              <span className="font-mono text-[10px] bg-white/70 px-1 rounded">capabilities</span>{' '}
              from the authoring group &mdash; code authoring, automation authoring, agent
              publishing, system-of-record binding. Without one of these, the agent is a
              productivity tool and the SDLC question does not apply to it.
            </span>
          </li>
          <li className="flex gap-2">
            <span className="text-amber-600 flex-shrink-0">&bull;</span>
            <span>
              <span className="font-mono text-[10px] bg-white/70 px-1 rounded">
                sdlc_provenance
              </span>{' '}
              &mdash; whether any engineering control stood between authoring and running.
            </span>
          </li>
          <li className="flex gap-2">
            <span className="text-amber-600 flex-shrink-0">&bull;</span>
            <span>
              <span className="font-mono text-[10px] bg-white/70 px-1 rounded">
                artifacts_authored
              </span>{' '}
              &mdash; how many scripts, flows or agents this principal produced in the window.
              Send <span className="font-mono text-[10px]">null</span>, never{' '}
              <span className="font-mono text-[10px]">0</span>, when you could not count: this UI
              renders null as &ldquo;uncounted&rdquo; and a 0 would claim the person built
              nothing.
            </span>
          </li>
        </ul>
        <div className="mt-2.5 pt-2.5 border-t border-amber-200">
          <div className="text-[11px] font-semibold text-amber-900">
            Be warned: <span className="font-mono text-[10px]">sdlc_provenance</span> is the
            hardest field in this contract to populate honestly.
          </div>
          <p className="text-[11px] text-amber-900/90 mt-1 leading-snug">
            An endpoint agent can see that a tool is installed and what it is permitted to do. It
            almost never sees whether what the tool produced met a control, because the control
            lives in a different system entirely. In practice this field comes from a join, and
            that join is customer-specific:
          </p>
          <ul className="mt-1.5 space-y-1 text-[11px] text-amber-900/90">
            <li className="flex gap-2">
              <Icon name="code-bracket-square" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
              <span>
                <span className="font-semibold">Repo host</span> (GitHub, GitLab, CodeCommit)
                &mdash; did the artifact land in version control at all, and was there a reviewed
                pull request?
              </span>
            </li>
            <li className="flex gap-2">
              <Icon name="arrow-path-rounded-square" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
              <span>
                <span className="font-semibold">Pipeline / CI</span> (CodePipeline, GitHub
                Actions, Jenkins) &mdash; did it pass a build, a test suite, a SAST scan? Repo
                without pipeline is exactly what <span className="font-mono text-[10px]">partial</span>{' '}
                exists to express.
              </span>
            </li>
            <li className="flex gap-2">
              <Icon name="clipboard-document-check" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
              <span>
                <span className="font-semibold">Change system</span> (ServiceNow, Jira, Systems
                Manager Change Manager) &mdash; is there a change record for the moment this
                started running against production?
              </span>
            </li>
            <li className="flex gap-2">
              <Icon name="squares-plus" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0 mt-px" />
              <span>
                <span className="font-semibold">The authoring platform&rsquo;s own admin API</span>{' '}
                (Quick Flows, Power Platform, Copilot Studio) &mdash; what this person actually
                published and to whom. This is usually the only source that can populate{' '}
                <span className="font-mono text-[10px]">artifacts_authored</span> as a real count.
              </span>
            </li>
          </ul>
          <p className="text-[11px] text-amber-900/90 mt-2 leading-snug">
            Until that join exists, report{' '}
            <span className="font-mono text-[10px]">sdlc_provenance: &quot;unknown&quot;</span> and
            leave it there. It is scored as risk-bearing, and this page renders it as a collection
            gap in its own dashed group &mdash; visibly separate from{' '}
            <span className="font-mono text-[10px]">&quot;none&quot;</span>, which is a measured
            finding. Guessing{' '}
            <span className="font-mono text-[10px]">&quot;governed&quot;</span> to fill the field
            would issue a clean bill of health nobody earned.
          </p>
        </div>
      </div>

      <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
        <div className="text-[10px] font-semibold text-slate-500 uppercase tracking-wide mb-1">
          Also worth wiring
        </div>
        <ul className="space-y-1 text-[11px] text-slate-600">
          <li className="flex gap-2">
            <Icon name="signal" className="w-3.5 h-3.5 text-slate-400 flex-shrink-0 mt-px" />
            <span>
              Proxy or DNS egress logs. They prove usage with no endpoint agent at all, which
              is the only signal available for an unmanaged or BYOD device.
            </span>
          </li>
          <li className="flex gap-2">
            <Icon name="archive-box" className="w-3.5 h-3.5 text-slate-400 flex-shrink-0 mt-px" />
            <span>
              CloudTrail data events for AWS-native tools. For Amazon Quick this is the
              InvokeAction data event on the action connector, which is off by default and
              needs advanced event selectors — without it, connector actions such as sending
              mail as the user are not recorded at all.
            </span>
          </li>
        </ul>
      </div>
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────────
// Main component
// ────────────────────────────────────────────────────────────────────────────────

const WINDOWS = [7, 30, 90] as const;

interface Props {
  /**
   * True when rendered as a tab of the AI Ops hub, which already supplies a page
   * header and badge. Without this the tab stacked TWO headers — "AI Ops" above
   * "Citizen Developer AI" — each with its own data badge, which read as two
   * pages fused together rather than one capability. Same convention as
   * InvestigationQueue, the other component with a tab and a standalone life.
   */
  embedded?: boolean;
}

export default function AgenticEndpoints({ embedded = false }: Props) {
  const [days, setDays] = useState<number>(30);
  // The MDM device total. Held separately from the draft input so a keystroke does not
  // trigger a refetch, and 0 means "no denominator supplied" rather than "zero devices".
  const [knownDevices, setKnownDevices] = useState<number>(0);
  const [deviceDraft, setDeviceDraft] = useState<string>('');

  const { loading, data, error, live, refetch } = useEucInventory(days, knownDevices);

  const coverage = data ? data.coverage : null;

  // Authoring agents whose provenance was never collected. Read and rendered ONLY as a
  // measurement gap: it is never added to `authoring_without_sdlc_control`, which counts the
  // `none` bucket alone. `?? 0` because the backend omits empty buckets, and an absent
  // `unknown` bucket would read as "nothing unmeasured" — the opposite of the truth.
  const sdlcUnknown = data?.by_sdlc_provenance['unknown'] ?? 0;

  // COUNT the coverage dimensions, do not OR them. A dimension is live only when the payload
  // says live AND that ratio has a real denominator — otherwise one measured signal would
  // badge the whole tab Live while three others had nothing behind them.
  const dimensions = useMemo(() => {
    if (!coverage) return [] as { key: string; ratio: CoverageRatio }[];
    return [
      { key: 'endpoints', ratio: coverage.endpoints },
      { key: 'permissions', ratio: coverage.permissions },
      { key: 'cloud_telemetry', ratio: coverage.cloud_telemetry },
      { key: 'identity', ratio: coverage.identity },
    ];
  }, [coverage]);

  const liveDimensions = dimensions.filter((d) => live && d.ratio.pct !== null).length;
  const totalDimensions = 4;
  const allLive = live && liveDimensions === totalDimensions;

  const applyDeviceCount = () => {
    const parsed = Number.parseInt(deviceDraft, 10);
    setKnownDevices(Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            {/* Embedded as an AI Ops tab the hub supplies the page title and the tab strip
                already reads "Citizen Developer AI", so repeating it here produced two
                stacked headings. The BADGE is kept in both modes on purpose: it reports
                THIS surface's liveness, and the hub header cannot say that for it — EUC is
                the one AI Ops source that is not live, and inheriting a hub badge would
                hide exactly that. */}
            {!embedded && (
              <h1 className="text-lg font-semibold text-slate-900">Citizen Developer AI</h1>
            )}
            {/* States the split rather than claiming Live because one signal is measured. */}
            {allLive ? (
              <LiveDataBadge source="Endpoint collector" live={allLive} />
            ) : liveDimensions > 0 ? (
              <span
                className="inline-flex items-center gap-1.5 text-[10px] font-semibold px-2 py-1 rounded-full bg-amber-100 text-amber-800"
                title={`${liveDimensions} of ${totalDimensions} coverage dimensions have a measured denominator. Tiles without one are marked Demo individually.`}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                Mixed ({liveDimensions} of {totalDimensions} live)
              </span>
            ) : (
              <MockDataBadge integration="Connect an endpoint collector — SSM Inventory, Intune, Jamf, or EDR" />
            )}
          </div>
          <p className="text-[12px] text-slate-500 mt-0.5 max-w-3xl leading-snug">
            Citizen-developer AI tooling — Amazon Quick on desktop, Claude Cowork, Copilot —
            in the hands of people who did not traditionally code and now use these for
            productivity work and coding assistance. Governed by what each agent can DO, not
            by the product&rsquo;s name, because the risk is real automation reaching real
            systems with no repo, review, scan or change record in the path. Read coverage
            before findings: this counts what collectors reported, never the whole workforce.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex gap-1 p-1 bg-slate-100/80 rounded-xl" role="tablist" aria-label="Look-back window">
            {WINDOWS.map((w) => (
              <button
                key={w}
                type="button"
                role="tab"
                aria-selected={days === w}
                onClick={() => setDays(w)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${
                  days === w ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {w}d
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={refetch}
            className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
            title="Re-read the endpoint inventory"
          >
            <Icon name="arrow-path" className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {loading && !data ? (
        <div className="space-y-4 animate-pulse">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            {[...Array(4)].map((_, i) => (
              <div key={i} className="h-24 bg-slate-200 rounded-xl" />
            ))}
          </div>
          <div className="h-48 bg-slate-200 rounded-xl" />
        </div>
      ) : error || !data || !coverage ? (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
          <div className="flex items-start gap-2 text-[12px] text-slate-700 bg-slate-50 rounded-lg px-4 py-3">
            <Icon name="exclamation-triangle" className="w-4 h-4 text-amber-500 flex-shrink-0" />
            <span>
              {error ?? 'The endpoint inventory endpoint returned no payload.'} The inventory is
              therefore <span className="font-semibold">unknown</span>, not empty &mdash; nothing
              below should be read as a clean estate.
            </span>
          </div>
        </div>
      ) : (
        <>
          {/* THE MONEY NUMBER, first on the page.
              `authoring_without_sdlc_control` counts `none` and ONLY `none`: authoring
              agents where an engineering control was looked for and none was found. The
              uncollected-provenance count sits beside it as a deliberately non-severe,
              dashed-treatment tile so the two can never be read — or added — as one figure. */}
          <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
            <StatCard
              className={`lg:col-span-2 ${
                data.authoring_without_sdlc_control > 0 ? 'ring-2 ring-rose-400' : ''
              }`}
              size="lg"
              label="Authoring with no SDLC control"
              value={
                <span className="tabular-nums">{data.authoring_without_sdlc_control}</span>
              }
              variant={data.authoring_without_sdlc_control > 0 ? 'danger' : 'muted'}
              icon={<Icon name="shield-exclamation" className="w-5 h-5 text-rose-500" />}
              sub={
                <span className="flex flex-col gap-0.5">
                  {data.authoring_without_sdlc_control > 0 ? (
                    <span className="text-rose-800">
                      {data.authoring_without_sdlc_control} of {data.authoring_agents} authoring
                      agent{data.authoring_agents === 1 ? '' : 's'} put software into use with no
                      repo, pull request, review, SAST, CI or change record in the path. Nobody
                      did anything wrong &mdash; none of those controls were ever in scope for
                      this tooling.
                    </span>
                  ) : data.authoring_agents === 0 ? (
                    <span className="text-slate-500">
                      No authoring agent has reported, so this zero is absence of collection, not
                      evidence that controls applied.
                    </span>
                  ) : (
                    <span className="text-slate-500">
                      No authoring agent came back as &ldquo;no control&rdquo;. Read that beside
                      the uncollected count to the right before treating it as clean.
                    </span>
                  )}
                  <span className="text-slate-500">
                    Counts <span className="font-mono">none</span> only. The{' '}
                    {sdlcUnknown} with uncollected provenance are a separate measurement gap and
                    are never added into this number.
                  </span>
                  {!live && (
                    <span className="inline-flex">
                      <MockDataBadge integration="A collector that reports sdlc_provenance — an endpoint feed joined to your repo, pipeline and change systems" />
                    </span>
                  )}
                </span>
              }
            />
            <StatCard
              label="Citizen developers authoring"
              value={<span className="tabular-nums">{data.authoring_agents}</span>}
              variant={data.authoring_agents > 0 ? 'info' : 'muted'}
              icon={<Icon name="code-bracket" className="w-4 h-4 text-blue-500" />}
              sub={
                <TileSource
                  live={live}
                  sub={`Agents that author code, automations, published agents or system-of-record bindings · of ${data.total_records} inventoried`}
                  need="Connect an endpoint collector (SSM, Intune, Jamf, EDR)"
                />
              }
            />
            {/* Deliberately `muted`, never `danger`. This is what we failed to measure, and
                styling it as a finding is exactly the conflation this panel exists to avoid. */}
            <StatCard
              className="border-dashed"
              label="Provenance not collected"
              value={<span className="tabular-nums">{sdlcUnknown}</span>}
              variant="muted"
              icon={<Icon name="eye-slash" className="w-4 h-4 text-slate-400" />}
              sub={
                <span className="flex flex-col gap-0.5">
                  <span>
                    A collection gap, <span className="font-semibold">not</span> a finding.
                    Authoring agents whose control path was never collected, so whether any
                    review or scan applied is unknown rather than satisfied.
                  </span>
                  <span className="text-slate-500">
                    Never added to the severe tile on the left.
                  </span>
                </span>
              }
            />
          </div>

          {/* Headline counts. Each tile carries its own provenance so a non-live payload can
              never present a count as measured. */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <StatCard
              label="Agents inventoried"
              value={data.total_records}
              variant={data.total_records > 0 ? 'default' : 'muted'}
              icon={<Icon name="cpu-chip" className="w-4 h-4 text-slate-400" />}
              sub={
                <TileSource
                  live={live}
                  sub={`${Object.keys(data.by_tool).length} distinct tool${Object.keys(data.by_tool).length === 1 ? '' : 's'} · ${data.window_days}d window`}
                  need="Connect an endpoint collector (SSM, Intune, Jamf, EDR)"
                />
              }
            />
            <StatCard
              label="Needs attention"
              value={data.needs_attention_count}
              variant={data.needs_attention_count > 0 ? 'danger' : 'muted'}
              icon={<Icon name="exclamation-triangle" className="w-4 h-4 text-rose-500" />}
              sub={
                <TileSource
                  live={live}
                  sub="Unsanctioned, unattributable, unmanaged, or local-exec capable"
                  need="Connect an endpoint collector (SSM, Intune, Jamf, EDR)"
                />
              }
            />
            <StatCard
              label="Endpoints reporting"
              value={data.endpoints_reporting}
              variant={data.endpoints_reporting > 0 ? 'info' : 'muted'}
              icon={<Icon name="computer-desktop" className="w-4 h-4 text-blue-500" />}
              sub={
                <TileSource
                  live={live}
                  sub="Devices that produced at least one record"
                  need="Connect an endpoint collector (SSM, Intune, Jamf, EDR)"
                />
              }
            />
            <StatCard
              label="Unattributable actions"
              value={coverage.unattributable_actions}
              variant={coverage.unattributable_actions > 0 ? 'danger' : 'muted'}
              icon={<Icon name="eye-slash" className="w-4 h-4 text-rose-500" />}
              sub={
                <TileSource
                  live={live}
                  sub="Observed activity naming no human"
                  need="Connect an endpoint collector (SSM, Intune, Jamf, EDR)"
                />
              }
            />
          </div>

          {/* COVERAGE FIRST. The counts above and the records below are unreadable without
              it: zero findings from zero visibility and zero findings from full visibility
              are the same number. */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5">
            <div className="flex items-start justify-between gap-4 flex-wrap mb-3">
              <div>
                <div className="flex items-center gap-2">
                  <Icon name="viewfinder-circle" className="w-4 h-4 text-indigo-600" />
                  <span className="text-sm font-semibold text-slate-900">
                    How much of the workforce estate this covers
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1 max-w-3xl leading-snug">
                  Denominators are kept rather than collapsed into a percentage. Where a
                  denominator is zero the tile says &ldquo;no denominator&rdquo; instead of
                  0% &mdash; a failing control and nothing to control are opposite readings.
                </p>
              </div>
              {/* The endpoint denominator is a fact only the customer's MDM holds. Asking for
                  it is more honest than assuming the devices we saw are all the devices. */}
              <div className="flex items-end gap-2">
                <label className="flex flex-col gap-1">
                  <span className="text-[10px] font-medium text-slate-500 uppercase tracking-wide">
                    Managed devices (from your MDM)
                  </span>
                  <input
                    type="number"
                    min={0}
                    inputMode="numeric"
                    value={deviceDraft}
                    onChange={(e) => setDeviceDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') applyDeviceCount();
                    }}
                    placeholder="not supplied"
                    className="w-36 px-3 py-1.5 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </label>
                <button
                  type="button"
                  onClick={applyDeviceCount}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-600 hover:bg-slate-50 transition-colors"
                  title="Supplying the managed-device total turns endpoint coverage into a real percentage. Leaving it blank keeps the ratio honestly denominator-free."
                >
                  Apply
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {dimensions.map((d) => (
                <CoverageTile key={d.key} ratio={d.ratio} live={live} />
              ))}
            </div>

            {/* Blind spots, verbatim from the backend, ABOVE the findings. An empty list is
                itself a claim, so the backend always populates it. */}
            {coverage.blind_spots.length > 0 && (
              <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50/60 px-4 py-3">
                <div className="flex items-center gap-2 mb-1.5">
                  <Icon name="eye-slash" className="w-3.5 h-3.5 text-amber-700" />
                  <span className="text-[11px] font-semibold text-amber-900 uppercase tracking-wide">
                    What this cannot tell you
                  </span>
                </div>
                <ul className="space-y-1.5">
                  {coverage.blind_spots.map((spot, i) => (
                    <li key={i} className="text-[11px] text-amber-900/90 leading-snug flex gap-2">
                      <span className="text-amber-600 flex-shrink-0">&bull;</span>
                      <span>{spot}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Unattributed activity is a finding, not a rounding error. Shown prominently
                and separately from the identity ratio it must be read beside. */}
            {coverage.unattributable_actions > 0 && (
              <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3">
                <div className="flex items-start gap-2">
                  <Icon name="exclamation-circle" className="w-4 h-4 text-rose-600 flex-shrink-0 mt-px" />
                  <div>
                    <div className="text-[12px] font-semibold text-rose-900">
                      {coverage.unattributable_actions} observed action
                      {coverage.unattributable_actions === 1 ? '' : 's'} name no human
                    </div>
                    <p className="text-[11px] text-rose-800 mt-0.5 leading-snug">
                      These cannot be reviewed with the person who took them, cannot support an
                      attestation, and have deliberately not been folded into any named
                      user&rsquo;s totals. Read this beside the{' '}
                      &ldquo;{coverage.identity.label}&rdquo; ratio above: identity coverage of{' '}
                      {coverage.identity.pct === null ? 'no denominator' : `${coverage.identity.pct}%`}{' '}
                      is what produced them.
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Capability risk summary, in two groups with AUTHORING first.
              Authoring capability is what makes someone a citizen developer; device access is
              what the tool can reach while they do it. Every bucket is rendered including
              zeros, and local_exec stays marked as the highest risk within the device group
              regardless of its count. */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm p-5 space-y-4">
            <div>
              <div className="flex items-center gap-2">
                <Icon name="bolt" className="w-4 h-4 text-amber-600" />
                <span className="text-sm font-semibold text-slate-900">Capability risk</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1 max-w-3xl leading-snug">
                What each agent can DO, which is where the risk lives. Read in two groups:
                what the person <span className="font-semibold">authors</span>, then what the
                tool can <span className="font-semibold">reach</span>. A zero below is a
                rendered zero, not an omitted row &mdash; a missing bucket would read as
                &ldquo;none of those&rdquo; when the truth may be &ldquo;not measured&rdquo;.
              </p>
            </div>

            {/* ── Group 1: AUTHORING ─────────────────────────────────────────────── */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/40 p-4 space-y-3">
              <div className="flex items-center gap-2">
                <Icon name="code-bracket" className="w-4 h-4 text-indigo-600" />
                <span className="text-[12px] font-semibold text-slate-900">
                  Authoring &mdash; is this person producing software that runs?
                </span>
              </div>
              <p className="text-[11px] text-slate-500 max-w-3xl leading-snug">
                This group is the definition of the population. Someone who authors an
                automation that writes to a system of record has made a production change; the
                only question left is whether any engineering control saw it, which is the strip
                below this one.
              </p>

              <BucketStrip
                title="Authoring capability"
                counts={data.by_capability}
                meta={CAPABILITY_META}
                order={AUTHORING_CAPABILITIES}
              />

              <SdlcProvenanceStrip
                counts={data.by_sdlc_provenance}
                authoringAgents={data.authoring_agents}
                totalRecords={data.total_records}
                live={live}
              />
            </div>

            {/* ── Group 2: DEVICE ACCESS ─────────────────────────────────────────── */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/40 p-4 space-y-3">
              <div className="flex items-center gap-2">
                <Icon name="computer-desktop" className="w-4 h-4 text-slate-600" />
                <span className="text-[12px] font-semibold text-slate-900">
                  Device access &mdash; what the tool can reach while they do it
                </span>
              </div>

              <div className="rounded-lg border border-rose-200 bg-rose-50/60 px-4 py-3">
                <div className="flex items-start gap-2">
                  <Icon name="command-line" className="w-4 h-4 text-rose-600 flex-shrink-0 mt-px" />
                  <div>
                    <div className="text-[12px] font-semibold text-rose-900">
                      Local exec is the capability to hunt:{' '}
                      {data.by_capability['local_exec'] ?? 0} record
                      {(data.by_capability['local_exec'] ?? 0) === 1 ? '' : 's'}
                    </div>
                    <p className="text-[11px] text-rose-800 mt-0.5 leading-snug">
                      It runs an arbitrary local executable &mdash; python, npx, node, uvx
                      &mdash; with arguments and caller-supplied environment variables, which is
                      exactly where credentials get injected. The admin-managed remote-MCP path
                      does not support local stdio, so this exists only on the user-configured
                      desktop and produces{' '}
                      <span className="font-semibold">no cloud audit record at all</span>. A zero
                      here is only as trustworthy as endpoint coverage above.
                    </p>
                  </div>
                </div>
              </div>

              <BucketStrip
                title="Device capability"
                counts={data.by_capability}
                meta={CAPABILITY_META}
                order={DEVICE_CAPABILITIES}
                highlight="local_exec"
              />
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <BucketStrip
                title="By sanction"
                counts={data.by_sanction}
                meta={SANCTION_META}
                order={['unsanctioned', 'pending_review', 'sanctioned', 'unknown']}
              />
              <BucketStrip
                title="By identity confidence"
                counts={data.by_identity_confidence}
                meta={IDENTITY_META}
                order={['unattributable', 'inferred', 'federated']}
              />
            </div>
          </div>

          {/* Records — or the collector setup panel. Never a spinner, never a sample row. */}
          <div className="bg-white/80 backdrop-blur-sm rounded-xl border border-slate-200/60 shadow-sm overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2">
                <Icon name="rectangle-stack" className="w-4 h-4 text-slate-500" />
                <span className="text-xs font-semibold text-slate-700">
                  Agent records ({data.total_records})
                </span>
                {live ? (
                  <LiveDataBadge source="Endpoint collector" live={live} />
                ) : (
                  <MockDataBadge integration="Connect an endpoint collector — SSM Inventory, Intune, Jamf, or EDR" />
                )}
              </div>
              <span className="text-[10px] text-slate-500">
                Ranked by risk score; unscored records sort last, not first
              </span>
            </div>
            {data.records.length > 0 ? (
              <div className="divide-y divide-slate-200 max-h-[36rem] overflow-y-auto">
                {data.records.map((rec, i) => (
                  <RecordRow key={`${rec.tool}-${rec.endpoint?.endpoint_id ?? 'no-device'}-${i}`} rec={rec} />
                ))}
              </div>
            ) : (
              <CollectorSetupPanel data={data} />
            )}
          </div>

          {data.note && data.records.length > 0 && (
            <p className="text-[11px] text-slate-500 leading-snug">
              <span className="font-semibold text-slate-600">Source:</span> {data.source} &mdash;{' '}
              {data.note}
            </p>
          )}
        </>
      )}
    </div>
  );
}

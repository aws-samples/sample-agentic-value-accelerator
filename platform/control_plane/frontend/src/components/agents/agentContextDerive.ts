/**
 * agentContextDerive — every honesty rule for the Registry → Agents expand panel.
 *
 * WHY THIS FILE EXISTS AT ALL
 * ---------------------------
 * vitest here runs `src/**\/*.test.ts` with no jsdom and no react-testing-library, so a
 * rule written inside JSX is untestable by construction. `fleetActionDerive.ts` and
 * `agentKillSwitchDerive.ts` set the precedent: the renderer holds markup, this module
 * holds every decision that could be wrong, and the gates assert against this module.
 *
 * THE DEFECT THIS PANEL EXISTS TO CLOSE, AND THE ONE IT MUST NOT INTRODUCE
 * -----------------------------------------------------------------------
 * `/registry/agents` rendered name/runtime/description and nothing else: `record_arn` was
 * declared in `api.ts` and rendered nowhere, and no control, network or policy state
 * reached the screen at all. That type-boundary strip was the original defect.
 *
 * The opposite failure is worse and is what most of this file guards. The agent fleet has
 * facts at three different scopes, and two of them are NOT properties of one agent:
 *
 *   - per-agent   — `GetRegistryRecord`, `GetAgentRuntime`, the kill-switch IAM read.
 *   - gateway-wide — the Cedar engine, its mode, its policies. ONE engine, ONE gateway,
 *     and `principal` is visibly unconstrained in both live statements. Rendering
 *     "ENFORCE" inside an agent's panel without the scope printed beside it would claim
 *     this agent is governed by Cedar. Measured: 0 of 31 runtimes reference the gateway in
 *     any field, the gateway's `authorizerType` is NONE, CloudWatch publishes no
 *     principal/identity/agent dimension across all 92 decision series, and AVA never
 *     calls `IsAuthorized` — it is a pure observer. So per-agent Cedar attribution does
 *     not exist at any layer.
 *   - account-wide — `ActiveSessionCount` has one stream. Not rendered here at all.
 *
 * `SECTION_META[id].scope` carries that distinction as data, and `sectionBadges` returns
 * `'scoped'` rather than `'measured'` for anything wider than one agent. A `'scoped'`
 * section MUST print its scope in its own header; `SECTION_META[id].scopeNote` is the
 * string to print and the renderer is gated on using it.
 *
 * THREE ABSENCES THAT ARE NOT THE SAME CLAIM
 * ------------------------------------------
 * Every field on this surface can be absent for three unrelated reasons, and collapsing
 * them is how a UI tells a lie it was never asked to tell:
 *
 *   1. The section's read did not answer      → `not-measured`. "Unknown."
 *   2. The read answered; AWS omitted the key  → `not-reported`. "AWS did not return it."
 *   3. A declared field nobody ever wrote      → `not-assessed`. "No verdict exists."
 *
 * and a fourth that is not an absence at all: a field AWS has no concept of
 * (`not-expressible` — a guardrail binding for an AgentCore runtime is not a missing
 * reading, there is no such member in the 23-member `GetAgentRuntime` shape).
 *
 * None of the four may render as `0`, `false`, `"none"`, or an empty cell. Conversely a
 * MEASURED `0` and a MEASURED `false` are real findings and must survive: `0 of 31`
 * runtimes carry an authorizer, and that zero is the whole point of the row. `fieldView`
 * therefore branches on `undefined`/`null`, never on truthiness — the `or 0` class of bug
 * is wrong in both directions and has 165 backend / 812 frontend precedents in this repo.
 */

import { killSwitchAgentId } from '../govern/agentKillSwitchDerive';
import type { IconName } from '../govern/icons';
import type {
  AgentContextResponse,
  AgentListResponse,
  AvaControlMetadataSection,
  ControlSection,
  CuratedAgent,
  IdentitySection,
  JoinSection,
  RegisteredAgent,
  RoleOccupancySection,
  SectionTriple,
} from './api';

// ─── Section identity, scope and intrinsic badge class ──────────────────────

export type SectionId =
  | 'identity'
  | 'ava_control_metadata'
  | 'join'
  | 'runtime'
  | 'network'
  | 'control'
  | 'role_occupancy'
  | 'gateway_cedar'
  | 'discovery';

/**
 * Render order. Identity first, then what AVA merely asserts, then the join that makes the
 * rest meaningful, then the measured AWS reads, and the gateway-wide section LAST so the
 * reader has passed every per-agent fact before meeting one that is not.
 */
export const SECTION_ORDER: readonly SectionId[] = [
  'identity',
  'ava_control_metadata',
  'join',
  'runtime',
  'network',
  'control',
  'role_occupancy',
  'gateway_cedar',
  'discovery',
] as const;

/** How wide a section's facts actually are. `'agent'` is the only one that may read as a property of the agent. */
export type SectionScope = 'agent' | 'gateway' | 'account';

/**
 * Whether a section's values are READINGS or ASSERTIONS.
 *
 * `'declared'` is not a lesser form of `'measured'`; it answers a different question.
 * `avaKillSwitch="verified_available"` is a string AVA wrote into `customMetadata` at
 * reconcile time. `control.armed` is an IAM read taken now. They can disagree, and when
 * they do the honest surface shows both with their provenance rather than picking one —
 * which is why `ava_control_metadata` and `control` are separate sections and the renderer
 * is gated on not grouping them.
 */
export type SectionKind = 'measured' | 'declared';

export interface SectionMeta {
  label: string;
  icon: IconName;
  scope: SectionScope;
  kind: SectionKind;
  /** Printed in the header of any section whose scope is wider than one agent. Empty for `'agent'`. */
  scopeNote: string;
  /** One line on what the section is, in the operator's terms. */
  purpose: string;
}

export const SECTION_META: Record<SectionId, SectionMeta> = {
  identity: {
    label: 'Registry record',
    icon: 'document-text',
    scope: 'agent',
    kind: 'measured',
    scopeNote: '',
    purpose: 'The AWS Agent Registry record itself, read with GetRegistryRecord.',
  },
  ava_control_metadata: {
    label: 'AVA control metadata',
    icon: 'tag',
    scope: 'agent',
    kind: 'declared',
    scopeNote: '',
    purpose:
      'Fields AVA wrote into the record at reconcile time. Assertions with a timestamp, not readings taken now.',
  },
  join: {
    label: 'Fleet join',
    icon: 'link',
    scope: 'agent',
    kind: 'measured',
    scopeNote: '',
    purpose: 'How this registry record is tied to a live runtime, and on whose authority.',
  },
  runtime: {
    label: 'Runtime',
    icon: 'cpu-chip',
    scope: 'agent',
    kind: 'measured',
    scopeNote: '',
    purpose: 'The live AgentCore runtime or Bedrock agent behind the record.',
  },
  network: {
    label: 'Network and inbound auth',
    icon: 'globe-alt',
    scope: 'agent',
    kind: 'measured',
    scopeNote: '',
    purpose: 'Reachability and whether anything authenticates an inbound invoke.',
  },
  control: {
    label: 'Kill switch',
    icon: 'shield-check',
    scope: 'agent',
    kind: 'measured',
    scopeNote: '',
    purpose: 'Whether an IAM Deny is attached to this agent’s execution role right now.',
  },
  role_occupancy: {
    label: 'Execution-role blast radius',
    icon: 'user-group',
    scope: 'agent',
    kind: 'measured',
    scopeNote: '',
    purpose:
      'How many agents share this execution role — i.e. how many stop if you deny it, which is rarely one.',
  },
  gateway_cedar: {
    label: 'Cedar policy engine',
    icon: 'scale',
    scope: 'gateway',
    kind: 'measured',
    scopeNote: 'Gateway-wide — not specific to this agent',
    purpose:
      'The one Cedar engine attached to the one gateway. Nothing here is attributable to a single agent.',
  },
  discovery: {
    label: 'Discoverability',
    icon: 'magnifying-glass',
    scope: 'agent',
    kind: 'measured',
    scopeNote: '',
    purpose:
      'Whether the discovery plane would return this record. Derived from control-plane fields, not from a discovery call.',
  },
};

/** The literal header string a wider-than-agent section must print. Gated in the tests. */
export const GATEWAY_SCOPE_NOTE = 'Gateway-wide — not specific to this agent';

// ─── Badge classes ──────────────────────────────────────────────────────────

/**
 * The four ways a section can be labelled.
 *
 *   - `measured`   — read from AWS in this request. Live badge.
 *   - `declared`   — an AVA assertion or a schema declaration. Demo/declared badge plus the
 *                    reconcile timestamp, because an assertion without its age is useless.
 *   - `scoped`     — measured, but gateway-wide or account-wide. Live badge ONLY with the
 *                    scope printed in the header.
 *   - `unmeasured` — the read did not answer. A Not-measured chip. Never `0`, never
 *                    `false`, never "not armed". A `LiveDataBadge live={false}` renders the
 *                    word "Demo", which is the wrong word for an absent measurement; the
 *                    house handling is `NotMeasuredChip` (AgentKillSwitchPanel.tsx:460-465).
 */
export type BadgeClass = 'measured' | 'declared' | 'scoped' | 'unmeasured';

/**
 * The badge class for ONE section, from THAT section's own triple.
 *
 * Deliberately has no parameter for the envelope. The backend's top-level `live` describes
 * the registry-record read and NOTHING else; eight sections degrade independently, so the
 * envelope cannot speak for any of them. Making the envelope unreachable from here is
 * stronger than a comment telling the next author not to pass it.
 */
export function sectionBadge(id: SectionId, section: SectionTriple | null | undefined): BadgeClass {
  // Absent section object: the backend did not include it at all. Unknown, not empty.
  if (!section) return 'unmeasured';

  // A DECLARED SECTION IS CLASSIFIED BEFORE THE LIVENESS GATE, and the order matters.
  //
  // This function previously returned 'unmeasured' on `live !== true` FIRST, which made the
  // 'declared' arm below unreachable - the only section with `kind: 'declared'` is
  // `ava_control_metadata`, and the backend sets `live: false` on it BY DESIGN, because a
  // declared section reporting `live: true` would claim AVA measured its own snapshot.
  //
  // The observed consequence: the panel rendered the "Not measured" chip directly above
  // populated values (`Kill switch (declared) verified_available`, a real reconcile
  // timestamp). Wrong in both directions at once - it told the operator nothing was read
  // when the record HAD been read, and it stripped the Declared chip and the reconcile
  // provenance the design requires. The envelope said `sections_declared` while the screen
  // said Not measured.
  //
  // This is the SAME ordering defect as `joinBadge` had. That one was found and fixed; this
  // sibling was not examined, and no test asserted this function's behaviour - only its
  // metadata. Both are now gated.
  //
  // A declared section whose READ genuinely failed still degrades correctly: the backend's
  // `_unmeasured()` returns the triple and NO other keys, so `hasSectionData` is false and
  // it falls through to 'unmeasured' below.
  if (SECTION_META[id].kind === 'declared' && hasSectionData(section)) return 'declared';

  // `live` is the section's own flag. `!== true` and not `!live`, so a missing/garbage flag
  // degrades to unmeasured rather than being coerced into a verdict.
  if (section.live !== true) return 'unmeasured';
  if (SECTION_META[id].scope !== 'agent') return 'scoped';
  return 'measured';
}

/**
 * Does this section carry any payload beyond its honest-degrade triple?
 *
 * The discriminator between "declared" and "the read failed": a failed read returns
 * `{live, source, note}` and nothing else. Deliberately NOT a check on the note's text -
 * the backend classifies by a `"Not measured:"` string prefix, and keying the client off
 * the same literal would couple two files through a magic string that any reworded degrade
 * would silently break.
 */
export function hasSectionData(section: SectionTriple | null | undefined): boolean {
  if (!section) return false;
  return Object.keys(section).some((k) => k !== 'live' && k !== 'source' && k !== 'note');
}

/**
 * Badge class for every section of one response.
 *
 * The renderer must read its badges from this map and never from `ctx.live`. The mutation
 * that proves the gate is to substitute the envelope flag for the section flag below: a
 * fixture with `live: true` on the envelope and `live: false` on `network` then goes from
 * `unmeasured` to `measured` and the test fails.
 */
export function sectionBadges(ctx: AgentContextResponse | null | undefined): Record<SectionId, BadgeClass> {
  const out = {} as Record<SectionId, BadgeClass>;
  for (const id of SECTION_ORDER) {
    out[id] = sectionBadge(id, ctx ? (ctx[id] as SectionTriple | null | undefined) : undefined);
  }
  return out;
}

/**
 * The join section is the one section whose class depends on a VALUE, not just its triple.
 *
 * `provenance` — AWS auto-detection wrote `provenanceSummaryList[0].sourceId`, and
 *   `provenance[]` is caller-immutable (`CreateRegistryRecord` rejects it outright). So a
 *   provenance join is AWS's own statement: MEASURED. Measured 31/31 against live runtimes.
 * `descriptor`  — `descriptors.custom.data.agent_id`, which AVA wrote. Same join, different
 *   authority: DECLARED. It is the only basis available for AVA's own record, which has no
 *   provenance at all.
 * `unresolved`  — MEASURED. We read the record and found neither basis. That is a finding,
 *   not an absence, and it is Live-badgeable the same way `0 of 31 authorizers` is.
 */
export function joinBadge(join: JoinSection | null | undefined): BadgeClass {
  if (!join) return 'unmeasured';
  // THE BASIS IS CHECKED BEFORE LIVENESS, and the order matters.
  //
  // This function previously returned 'unmeasured' on `live !== true` first, which made
  // the 'declared' branch below UNREACHABLE for the only case it was written for. A
  // descriptor join legitimately carries `live: false` — it is AVA's own assertion, and a
  // declared section reporting `live: true` would claim AVA measured its own snapshot. So
  // every descriptor join was being badged as a failed read, i.e. as though the registry
  // could not be read at all, when in fact it read fine and the link is simply AVA's
  // convention rather than AWS's.
  //
  // Checking the basis first is safe because a section whose read DID fail carries no
  // `join_basis` at all: the backend's `_unmeasured()` returns the triple and no fields.
  // So an absent basis still falls through to 'unmeasured' below.
  if (join.join_basis === 'descriptor') return 'declared';
  if (join.live !== true) return 'unmeasured';
  return 'measured';
}

// ─── Field-level absence vocabulary ─────────────────────────────────────────

/** Placeholder for a value nobody measured. Never `0`, never a colour that judges it. */
export const NOT_MEASURED = '—';

export type FieldState =
  | 'measured'
  | 'not-measured'
  | 'not-reported'
  | 'not-assessed'
  | 'not-expressible';

/** Which absence a field should claim when the section answered but the key is missing. */
export type AbsenceKind = 'not-reported' | 'not-assessed' | 'not-expressible';

export const ABSENCE_LABEL: Record<Exclude<FieldState, 'measured'>, string> = {
  'not-measured': 'not measured',
  'not-reported': 'not reported',
  'not-assessed': 'not assessed',
  'not-expressible': 'not expressible',
};

const ABSENCE_TITLE: Record<Exclude<FieldState, 'measured'>, string> = {
  'not-measured':
    'This section’s read did not answer, so this value is unknown. That is not a statement that it is zero, false or absent.',
  'not-reported':
    'The read succeeded and AWS did not return this key. A default would be a guess: absent is not a value.',
  'not-assessed':
    'The field is declared in the registry schema but has never been written. No verdict exists, which is not a clean verdict.',
  'not-expressible':
    'AWS has no field for this on this platform, so there is nothing to read now or later.',
};

export interface FieldView {
  state: FieldState;
  /** The display string. The `NOT_MEASURED` sentinel on every non-measured arm. */
  text: string;
  /** Chip label for a non-measured arm; empty string when measured. */
  label: string;
  /** Tooltip. Always populated — an unexplained em dash is its own small lie. */
  title: string;
}

function fmtValue(value: unknown, format?: (v: never) => string): string {
  if (format) return format(value as never);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.length === 0 ? '0 entries' : value.join(', ');
  return String(value);
}

/**
 * The three-plus-one arm view of one field.
 *
 * Order is load-bearing. Liveness is tested BEFORE presence: a section that did not answer
 * has no keys, and reporting that as `not-reported` would upgrade "we could not look" into
 * "AWS told us there is nothing", which is a claim we did not earn.
 *
 * `0`, `false` and `[]` are MEASURED and fall through to `fmtValue`. Only `undefined`,
 * `null` and `''` are absent — the empty string because every AWS string field in this
 * shape is either populated or omitted, and the backend's `.get(k, "")` fallbacks turn an
 * omission into `''` on the way out.
 */
export function fieldView(
  sectionLive: boolean | null | undefined,
  value: unknown,
  opts?: { absence?: AbsenceKind; format?: (v: never) => string; title?: string },
): FieldView {
  if (sectionLive !== true) {
    return {
      state: 'not-measured',
      text: NOT_MEASURED,
      label: ABSENCE_LABEL['not-measured'],
      title: opts?.title ?? ABSENCE_TITLE['not-measured'],
    };
  }
  if (value === undefined || value === null || value === '') {
    const kind = opts?.absence ?? 'not-reported';
    return {
      state: kind,
      text: NOT_MEASURED,
      label: ABSENCE_LABEL[kind],
      title: opts?.title ?? ABSENCE_TITLE[kind],
    };
  }
  return { state: 'measured', text: fmtValue(value, opts?.format), label: '', title: opts?.title ?? '' };
}

/**
 * A field AWS cannot express on this platform. Independent of any read, so it does not take
 * a liveness flag — calling it "unmeasured" would imply a future read could answer.
 *
 * The live case: an AgentCore runtime has no guardrail binding field anywhere in the
 * 23-member `GetAgentRuntime` shape. Classic Bedrock agents do
 * (`GetAgent.guardrailConfiguration`, measured 0 of 7), which is exactly why the two must
 * not share a cell.
 */
export function notExpressible(why: string): FieldView {
  return {
    state: 'not-expressible',
    text: NOT_MEASURED,
    label: ABSENCE_LABEL['not-expressible'],
    title: why,
  };
}

// ─── Tri-states that must never collapse to a boolean ───────────────────────

export type ProvenanceVerdict = 'aws-observed' | 'ava-asserted' | 'unknown';

/**
 * Who created this registry record, from `createdByAutoDetection`.
 *
 * TRI-STATE, AND IT WAS A BI-STATE UNTIL THIS FIX. The previous body was
 * `created_by_auto_detection === true ? 'aws-observed' : 'ava-asserted'`, so `'unknown'`
 * was reachable ONLY when the whole identity section had failed to read. Every absent
 * field became a positive authorship claim.
 *
 * Measured against the running backend 2026-10-29 (`GET /api/v1/agents/<id>/context`):
 * `identity.live` is `true` and `identity.created_by_auto_detection` is **`null`** — the
 * key is present and null, AWS said nothing. The old branch therefore returned
 * `'ava-asserted'`, and `AgentContextPanel.tsx:242-245` renders
 * `PROVENANCE_VERDICT_LABEL[...]` as the Row value inside a Live-badged section, so the
 * DOM read "Created by auto-detection — AVA-asserted (written by AVA)". That is a
 * client-derived authorship claim AWS never made, under a Live badge, which is the exact
 * class of defect this module was written to prevent.
 *
 * The three arms now mirror the three things the AWS field can do:
 *   `true`    → AWS auto-detection wrote the record.               `aws-observed`
 *   `false`   → AWS says it was NOT auto-detected, i.e. a caller wrote it. `ava-asserted`
 *   absent    → AWS reported nothing. `unknown`, and `unknown` is NOT a lesser verdict —
 *               it is the only honest one, and it is what the live payload produces today.
 *
 * `false` keeps its own arm rather than being folded in with absence because the two are
 * different statements by different authors, which is this file's whole thesis. Note the
 * consequence and do not "fix" it: `ava-asserted` is unreachable from the live payload
 * today, because the backend passes `record.get("createdByAutoDetection")` straight
 * through (`agent_context_service.py:149`) and AWS never returns `false`. An arm with no
 * live data is the correct outcome here; a verdict invented to fill it is not.
 */
export function provenanceVerdict(
  identity: IdentitySection | null | undefined,
): ProvenanceVerdict {
  if (!identity || identity.live !== true) return 'unknown';
  if (identity.created_by_auto_detection === true) return 'aws-observed';
  if (identity.created_by_auto_detection === false) return 'ava-asserted';
  return 'unknown';
}

/**
 * The `unknown` label is phrased as an ABSENCE and not as a verdict, because its only
 * render site (`AgentContextPanel.tsx:242`) wraps it in `fieldView(identity?.live, label)`
 * — a non-empty string, so `fieldView` classifies it `measured` and prints it as plain
 * value text with no absence chip. The label is therefore the last line of defence, and
 * "unknown" alone would read as a measured finding rather than as nothing having been read.
 */
export const PROVENANCE_VERDICT_LABEL: Record<ProvenanceVerdict, string> = {
  'aws-observed': 'AWS-observed (auto-detected)',
  'ava-asserted': 'AVA-asserted (AWS returned createdByAutoDetection=false)',
  unknown: 'Not reported — AWS returned no createdByAutoDetection',
};

export type ArmedView = 'armed' | 'not-armed' | 'unknown';

/**
 * The kill switch's armed state. **TRI-STATE, and the most dangerous field on the panel.**
 *
 * `armed: null` means IAM could not be read. Rendering that as "not armed" is a false
 * all-clear on the one control an operator checks during an incident — the exact defect
 * `govern_agent_killswitch.py:235` documents the contract to prevent. `armed: false`
 * without a live read is equally unknown: an absent reading and a measured absence are
 * different claims, which is the rule `armedDisplay` in `agentKillSwitchDerive.ts` already
 * encodes for the Govern panel. This is the same rule, so the two surfaces cannot drift.
 */
export function armedView(control: ControlSection | null | undefined): ArmedView {
  if (!control || control.live !== true) return 'unknown';
  if (control.armed === true) return 'armed';
  if (control.armed === false) return 'not-armed';
  return 'unknown';
}

export const ARMED_LABEL: Record<ArmedView, string> = {
  armed: 'ARMED — an IAM Deny is attached',
  'not-armed': 'Not armed',
  unknown: 'UNKNOWN',
};

// ─── Masking, applied client-side as well ───────────────────────────────────

const ACCOUNT_ID_RUN = /\d{12,}/g;

/**
 * Mask a 12-digit AWS account id, mirroring the backend's `mask_account_id`
 * (`core/security_utils.py:52`, `(?<!\d)(\d{12})(?!\d)` → `************`).
 *
 * CORRECTED 2026-10-29 — THE BACKEND LEAK IS CLOSED, AND THIS STAYS ANYWAY.
 *
 * An earlier version of this comment said "`_to_ui` has no mask call anywhere in the
 * module" and that `/api/v1/agents/list` returns a raw account id. Both were true when
 * written and both are now false. Measured against the running backend 2026-10-29:
 * `_to_ui` calls `mask_arn(record.get("recordArn"))` (`routes/agents.py:127`), the live
 * `record_arn` comes back as the bare resource tail (`DNpW5xmVfNYB`), and a
 * `(?<!\d)\d{12}(?!\d)` scan over the whole `/agents/list` body returns zero matches.
 *
 * It is still applied here, and the reason is no longer "the fix is in flight": the backend
 * container has no source mount, so a correct repo and a stale leaking container coexist
 * until someone rebuilds, and this page would publish whatever that container hands it.
 * Masking is idempotent and length-preserving, so the second pass costs nothing.
 *
 * `\d{12,}` with an exact-length test rather than a lookbehind: a 13-digit run is not an
 * account id and must survive untouched, which is the same boundary the backend's negative
 * lookahead draws. Length-preserving and idempotent, so double-masking is harmless.
 */
export function maskAccountIds(text: string | null | undefined): string {
  if (!text) return '';
  return text.replace(ACCOUNT_ID_RUN, (m) => (m.length === 12 ? '************' : m));
}

/** True when a string still carries a bare 12-digit account id. The gate's predicate. */
export function hasAccountId(text: string | null | undefined): boolean {
  if (!text) return false;
  const matches = text.match(ACCOUNT_ID_RUN);
  return !!matches && matches.some((m) => m.length === 12);
}

/**
 * Display form for an identifier that may be an ARN.
 *
 * Keeps the resource tail — the only part an operator can act on — and masks any account id
 * left inside it, because AWS conventions bake one into generated NAMES as well as into the
 * account segment. Measured here: 31 auto-detected records are named
 * `aws-autodetected-<12 digits>-us-east-1-<runtime>`, so the id rides inside the display
 * name and dropping the ARN's account segment alone would not have caught it.
 */
export function displayArn(value: string | null | undefined): string {
  if (!value) return '';
  if (!value.startsWith('arn:')) return maskAccountIds(value);
  const afterSlash = value.split('/').pop() ?? value;
  const tail = afterSlash.split(':').pop() ?? afterSlash;
  return maskAccountIds(tail);
}

// ─── Execution-role occupancy: the one value with a hard staleness ceiling ──

/**
 * Occupancy must never be rendered as current state past this age.
 *
 * 11 agents moved off a shared role onto per-agent `AvaAgentRuntime-<agent>` roles today,
 * and the count moved again DURING the measurements that produced this contract. A blast
 * radius is the number an operator reads immediately before denying a role; a stale one
 * says "this stops 1 agent" about an action that stops 5.
 */
export const ROLE_OCCUPANCY_MAX_AGE_SEC = 60;

export interface OccupancyAge {
  /** Seconds since `measured_at`, or null when it was absent or unparseable. */
  ageSec: number | null;
  /** True only when an age is KNOWN and exceeds the ceiling. */
  stale: boolean;
  /** True when there is no usable timestamp — which is itself disqualifying to render as now. */
  timestampMissing: boolean;
}

export function occupancyAge(
  section: RoleOccupancySection | null | undefined,
  nowMs: number,
): OccupancyAge {
  const raw = section?.measured_at;
  if (!raw) return { ageSec: null, stale: false, timestampMissing: true };
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return { ageSec: null, stale: false, timestampMissing: true };
  const ageSec = Math.floor((nowMs - t) / 1000);
  return { ageSec, stale: ageSec > ROLE_OCCUPANCY_MAX_AGE_SEC, timestampMissing: false };
}

/**
 * Whether the blast-radius number may be rendered as a present-tense fact.
 *
 * Three disqualifiers, each on its own: the section did not answer, it carries no
 * timestamp, or the timestamp is past the ceiling. A negative age (clock skew between the
 * browser and the backend) is NOT disqualifying — it cannot mean the reading is old.
 */
export function occupancyRenderable(
  section: RoleOccupancySection | null | undefined,
  nowMs: number,
): boolean {
  if (!section || section.live !== true) return false;
  const age = occupancyAge(section, nowMs);
  if (age.timestampMissing) return false;
  return !age.stale;
}

/**
 * The blast-radius sentence. Returns null when there is no measured count to speak about —
 * the caller renders a Not-measured chip rather than "1", which would be the most
 * reassuring possible guess.
 */
export function blastRadiusText(section: RoleOccupancySection | null | undefined): string | null {
  if (!section || section.live !== true) return null;
  const n = section.agents_on_this_role;
  if (typeof n !== 'number') return null;
  const read = section.fleet_agents_read;
  const total = section.fleet_agents_total;
  const denom =
    typeof read === 'number' && typeof total === 'number' && read !== total
      ? ` (over ${read} of ${total} fleet agents read)`
      : typeof total === 'number'
        ? ` (over ${total} fleet agents read)`
        : '';
  if (n === 1) return `Denying this role stops 1 agent — this one${denom}.`;
  return `Denying this role stops ${n} agents, not 1${denom}.`;
}

// ─── The act-on-agent deep link ─────────────────────────────────────────────

export interface DeepLinkTarget {
  /** Non-null only when the id is derivable without guessing. */
  killSwitchId: string | null;
  /** Why it is not actionable. Empty when it is. */
  disabledReason: string;
}

/**
 * The kill-switch id for a row or a panel, or a reason it cannot be derived.
 *
 * NEVER a bare id. `agentKillSwitchDerive.ts:80-88` documents why: the backend accepts one
 * and then probes BOTH platforms, silently picking whichever answers. Arming the wrong
 * role is worse than not arming, so an undecidable platform returns null with a reason and
 * the link renders as a non-interactive span.
 *
 * Reuses `killSwitchAgentId` rather than re-deriving the prefix. Two copies of this rule
 * would be two chances to disagree about which platform an id belongs to.
 *
 * The platform is NOT derivable from `source_runtime_arn` on the list path, and that is
 * worth stating because it looks like it should be: the backend masks that field with
 * `mask_arn`, which reduces an ARN to its resource TAIL, so the `bedrock-agentcore` service
 * segment that would discriminate the platform is gone by the time the browser sees it.
 * A row with no platform therefore renders not-actionable until the row is expanded and
 * `GetAgentRuntime` reports the platform for real.
 */
export function deepLinkTarget(input: {
  fleetAgentId?: string | null;
  platform?: string | null;
  joinBasis?: string | null;
}): DeepLinkTarget {
  const { fleetAgentId, platform, joinBasis } = input;
  if (joinBasis === 'unresolved' || joinBasis === 'unresolved_on_list') {
    return {
      killSwitchId: null,
      disabledReason:
        'This record carries no provenance and no descriptor agent id, so it is not joined to a live runtime. There is nothing to act on.',
    };
  }
  if (!fleetAgentId) {
    return {
      killSwitchId: null,
      disabledReason:
        'No fleet agent id was resolved for this record, so a kill-switch id cannot be derived. Expand the row to read the join.',
    };
  }
  if (!platform) {
    return {
      killSwitchId: null,
      disabledReason:
        'The platform is not on the list response, and a bare agent id would make the backend probe both platforms and pick whichever answered. Expand the row to read the platform.',
    };
  }
  const id = killSwitchAgentId({ id: fleetAgentId, platform });
  if (!id) {
    return {
      killSwitchId: null,
      disabledReason: `Platform "${platform}" does not map to a kill-switch id, so no control can be addressed to this agent.`,
    };
  }
  return { killSwitchId: id, disabledReason: '' };
}

// ─── Search over the already-loaded list ────────────────────────────────────

/**
 * One row's match against the search box.
 *
 * A client-side filter over the loaded array, not an API call, and the reasons are
 * measured rather than stylistic: both AWS search APIs cap `maxResults` at 20 with no
 * `nextToken` in input or output (32 records, so they structurally cannot enumerate the
 * fleet), all three discovery APIs return only APPROVED records (33 of 33 here are DRAFT,
 * because `approvalConfiguration.autoApprovalRules` is empty), and the
 * `bedrock-agentcore` search namespace cannot resolve an `agent-registry` registry at all
 * and is discontinued 2026-10-30.
 *
 * Fields searched are ONLY the ones the table renders, plus `agent_id`, which an operator
 * can read off the row's own expand panel. Matching on a hidden field makes a row appear
 * for no visible reason.
 *
 * `fleet_agent_id` was in this list and is not any more. The comment claimed it let an
 * operator paste a fleet agent id from the Govern fleet page; measured against the running
 * backend 2026-10-29, `/agents/list` rows carry 15 keys and `fleet_agent_id` is not one of
 * them — the join is resolved per record by `/agents/{id}/context`, not on the list path.
 * Searching it matched nothing and the comment said it worked, which is worse than not
 * offering it. Restore it together with the backend field, not before.
 */
export function matchesQuery(agent: RegisteredAgent, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    agent.name,
    agent.description,
    agent.runtime,
    agent.runtime_ref,
    agent.source,
    agent.status,
    agent.agent_id,
    ...(agent.capabilities || []),
  ];
  return haystack.some((f) => typeof f === 'string' && f.toLowerCase().includes(q));
}

export function filterAgents(agents: readonly RegisteredAgent[], query: string): RegisteredAgent[] {
  return agents.filter((a) => matchesQuery(a, query));
}

// ─── Three empty states that used to be one ─────────────────────────────────

/**
 * `none` means render the table.
 *
 * The three non-`none` arms were a single "No agents registered yet." panel, which is a
 * factual claim about the customer's AWS account that the page had not earned.
 *
 * `registry-unread` was then unreachable for a second reason, fixed separately: the call
 * site passed `warning: err || null` where `err` is the deploy/delete banner string, and
 * passed no `loadFailed` at all, so neither a rejected list nor the backend's own `warning`
 * could select this arm. Both now arrive via `listReadOutcome`, which is the only producer
 * of the two inputs — see its header.
 */
export type ListEmptyState = 'none' | 'registry-unread' | 'registry-empty' | 'filtered-to-zero';

export function listEmptyState(input: {
  warning?: string | null;
  loadFailed?: boolean;
  total: number;
  filtered: number;
  query: string;
}): ListEmptyState {
  // Unread wins over empty: an unread registry has no record count to report, and its `[]`
  // is the absence of a measurement rather than a measurement of absence.
  if (input.loadFailed || (input.warning && input.warning.length > 0)) return 'registry-unread';
  if (input.total === 0) return 'registry-empty';
  if (input.filtered === 0 && input.query.trim().length > 0) return 'filtered-to-zero';
  if (input.filtered === 0) return 'registry-empty';
  return 'none';
}

// ─── Honest denominators for the header ─────────────────────────────────────

/**
 * What the page may claim it is showing.
 *
 * ## THE CONTRACT CHANGED, AND WHICH HALF OF THE CHOICE THIS IS
 *
 * The previous shape published `agentRecords` / `totalRecords` / `excludedNonAgent` and a
 * `shortOfRecords` flag documented as "`shown` is smaller than the agent-record count for a
 * reason other than the filter". It could never mean that. The only call site
 * (`AgentsLanding.tsx`) passed `agent_records: mine.length` — the length of the very array
 * the filter runs over — so `shown < agentRecords` was arithmetically identical to "a filter
 * is hiding rows", i.e. the exact opposite of the documented contract. A reader who trusted
 * the doc would read a routine search as a registry shortfall.
 *
 * The fix was "source a real record count OR change the contract". **The contract is
 * changed, because the record count does not exist to source.** Measured against the running
 * backend 2026-10-29: `GET /api/v1/agents/list` returns an envelope whose key set is exactly
 * `['agents']`. `total_records`, `agent_records` and `excluded_non_agent` were declared in
 * `api.ts` and `routes/agents.py:184-190` never emits them — nor does any other code path in
 * that module. A denominator the API does not publish cannot be rendered, and a field that
 * is structurally `null` forever is the "declared ahead of its data" defect, so all three are
 * gone from both sides.
 *
 * What remains is the only denominator this page has actually measured: the number of rows
 * the list call returned. `loaded` is that, `shown` is what survived the client-side filter,
 * and `hiddenByFilter` names the one relationship between them that can occur. Nothing here
 * claims anything about the registry's record count, which the page does not know.
 */
export interface Denominators {
  /** Rows after `filterAgents`. What is on screen. */
  shown: number;
  /** Rows the list call returned. The ONLY denominator this endpoint publishes. */
  loaded: number;
  /**
   * True when the client-side filter is hiding rows.
   *
   * Named for what it computes. `filterAgents` is the only thing that can make `shown`
   * smaller than `loaded`, so this is a statement about the search box and not about AWS.
   */
  hiddenByFilter: boolean;
}

export function denominators(input: { shown: number; loaded: number }): Denominators {
  return {
    shown: input.shown,
    loaded: input.loaded,
    hiddenByFilter: input.shown < input.loaded,
  };
}

// ─── The list read, as a value the call site cannot drop on the floor ───────

/**
 * The outcome of ONE `/agents/list` settlement.
 *
 * ## Why this is a function and not four lines inside `.then()`
 *
 * It was four lines inside `.then()`, and they lost two facts. `AgentsLanding.load()` ran
 * `Promise.allSettled([...])` with `if (m.status === 'fulfilled') setMine(...)` and no
 * `else` — so a REJECTED list left `mine` at `[]` with nothing recorded, and the page
 * rendered "No agents registered yet." plus a "Browse curated agents" button over a read
 * that had failed. It also never touched `AgentListResponse.warning`, the field the backend
 * returns when `AGENT_REGISTRY_ID` is unset (`routes/agents.py:184`), whose entire purpose
 * is to stop that sentence being printed.
 *
 * `listEmptyState` already had a `registry-unread` arm for exactly this, and it was
 * UNREACHABLE from the only path that calls it: the call site passed `warning: err || null`,
 * where `err` is the banner string set by the deploy and delete handlers and by nothing on
 * the read path. The existing gate passed because it called `listEmptyState` directly with a
 * fixture the call site could not produce — a gate on a rule the product could not reach.
 *
 * So the decision moves here where a test can call it, and the call site becomes a
 * destructuring. Same reason `sectionBadge` takes no envelope: a mistake that cannot be
 * written beats a comment asking nobody to write it.
 */
export interface ListReadOutcome {
  /** Rows to render. `[]` whenever the read did not answer — never stale rows under no notice. */
  agents: RegisteredAgent[];
  /** Why the registry list is not trustworthy, verbatim for the banner. Null when it is. */
  warning: string | null;
  /** True when no row count was measured at all. Feeds `listEmptyState`'s `loadFailed`. */
  loadFailed: boolean;
}

/**
 * Classify a settled `/agents/list`.
 *
 * Three ways this read fails to produce a count, and all three are `loadFailed`:
 *   1. the promise rejected (HTTP error, timeout, network);
 *   2. it fulfilled with a `warning`, which is the backend saying it has no registry to
 *      read — a 200 that is not a measurement;
 *   3. it fulfilled and `agents` is not an array. Absent is not zero: `value.agents || []`
 *      would turn a missing key into a measured-empty registry, which is the same coercion
 *      as the `or 0` class of bug and wrong in the same direction.
 *
 * A rejection's message is carried through rather than replaced with house copy. `req()` in
 * `api.ts` already formats it as `<status>: <detail>`, and an operator can act on a 403 and
 * cannot act on "something went wrong".
 */
export function listReadOutcome(
  settled: PromiseSettledResult<AgentListResponse> | undefined,
): ListReadOutcome {
  if (!settled) {
    return { agents: [], warning: 'The registry list was never read.', loadFailed: true };
  }
  if (settled.status === 'rejected') {
    const r = settled.reason;
    const message = r instanceof Error ? r.message : String(r);
    return {
      agents: [],
      warning: `The registry list could not be read: ${message}`,
      loadFailed: true,
    };
  }
  const value = settled.value;
  if (!Array.isArray(value?.agents)) {
    return {
      agents: [],
      warning:
        'The registry list responded without an agents array, so no row count was measured.',
      loadFailed: true,
    };
  }
  const warning = value.warning && value.warning.length > 0 ? value.warning : null;
  // A warning means the backend answered ABOUT ITSELF, not about the registry. The rows it
  // sent alongside one cannot be a measurement of the registry's contents, so they are not
  // rendered as one.
  return { agents: value.agents, warning, loadFailed: warning !== null };
}

/**
 * The same classification for `/agents/curated`, which had the identical hole.
 *
 * The curated tab has no empty state at all — it maps straight into a grid — so a rejected
 * read renders as an empty "Browse Curated (0)" tab, i.e. "AWS ships no reference agents".
 * The file is on disk beside the backend (`agents_curated.json`), so a failure here is a
 * deployment fact and never a statement about AWS.
 */
export interface CuratedReadOutcome {
  agents: CuratedAgent[];
  warning: string | null;
  loadFailed: boolean;
}

export function curatedReadOutcome(
  settled: PromiseSettledResult<{ agents: CuratedAgent[]; warning?: string }> | undefined,
): CuratedReadOutcome {
  if (!settled) {
    return { agents: [], warning: 'The curated list was never read.', loadFailed: true };
  }
  if (settled.status === 'rejected') {
    const r = settled.reason;
    const message = r instanceof Error ? r.message : String(r);
    return {
      agents: [],
      warning: `The curated agent list could not be read: ${message}`,
      loadFailed: true,
    };
  }
  if (!Array.isArray(settled.value?.agents)) {
    return {
      agents: [],
      warning: 'The curated agent list responded without an agents array.',
      loadFailed: true,
    };
  }
  const warning =
    settled.value.warning && settled.value.warning.length > 0 ? settled.value.warning : null;
  return { agents: settled.value.agents, warning, loadFailed: warning !== null };
}

// ─── REMOVED: lifecycleView, and why it is not coming back as written ───────
//
// `lifecycleView(runtime)` used to live here. It branched on
// `runtime.idle_runtime_session_timeout` and `runtime.max_lifetime` against the
// fleet-uniform `900` / `28800`, and carried titles asserting "measured on 31 of 31
// runtimes".
//
// Those two keys have never been on the wire. `agent_context_service._runtime_and_network`
// builds the runtime section from an explicit key list and neither key is in it; measured
// against the running backend 2026-10-29, `runtime` came back with 14 keys and no lifecycle
// member. So the function had exactly one reachable arm — `'not-reported'` — and no caller:
// `AgentContextPanel.tsx` never imported it. A terminal derivation over absent inputs,
// whose own doc comment stated a fleet measurement as though the panel were displaying it.
//
// The fleet-uniform fact IS real (UpdateAgentRuntime's `lifecycleConfiguration` is set on
// all 31 runtimes with unaudited values). It is a FLEET statement, so it belongs on a fleet
// surface with its own measurement, not in a per-agent panel reading a key its backend does
// not send. Re-add the backend keys FIRST if this is wanted here.

// ─── Declared-but-never-written AVA fields ──────────────────────────────────

/**
 * Four fields the registry's `customMetadata` schema declares and nothing ever writes.
 *
 * They render `not-assessed`, never blank and never a clean verdict. The schema is
 * append-only (AWS rejects a rename, a removal, a retype or an un-require), so these will
 * stay declared whether or not anything starts writing them — their absence is permanent
 * until a writer exists, which is exactly the state worth showing.
 */
export const AVA_DECLARED_NEVER_WRITTEN = [
  'avaRestrictRole',
  'avaGuardrail',
  'avaRequireFields',
  'avaControlEvidenceUrl',
] as const;

/**
 * Why a Cedar policy list can never appear in this section.
 *
 * `CreateRegistry` REJECTED a first attempt that tried. The declared schema permits exactly
 * four field shapes — Text, Enum, URL, Boolean — with no nesting, no arrays, no integers
 * and no other keywords. A hard AWS limit, not a design preference, and it is the reason
 * §3.8 renders gateway Cedar as its own scoped section instead.
 */
export const AVA_METADATA_SHAPE_LIMIT =
  'The registry customMetadata schema permits only Text, Enum, URL and Boolean fields — no nesting and no arrays — so a policy list cannot be stored here. CreateRegistry rejects anything else.';

/** The reconcile timestamp that MUST accompany every declared value. Null when absent. */
export function reconciledAt(meta: AvaControlMetadataSection | null | undefined): string | null {
  const v = meta?.avaLastReconciledAt;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

// ─── Envelope-level reporting ───────────────────────────────────────────────

/**
 * Sections the response itself admits it did not measure, named rather than counted.
 *
 * Derived from the section triples, NOT from the envelope's `sections_unmeasured` list:
 * the list is the backend's summary of its own work and the triples are the work. If they
 * disagree, the triples are what the panel renders, so the triples are what the envelope
 * summary must be checked against.
 */
export function unmeasuredSections(ctx: AgentContextResponse | null | undefined): SectionId[] {
  const badges = sectionBadges(ctx);
  return SECTION_ORDER.filter((id) => badges[id] === 'unmeasured');
}

export function measuredSections(ctx: AgentContextResponse | null | undefined): SectionId[] {
  const badges = sectionBadges(ctx);
  return SECTION_ORDER.filter((id) => badges[id] !== 'unmeasured');
}

/**
 * True when the envelope's self-report disagrees with its own section triples.
 *
 * Surfaced in the UI rather than resolved silently. A response that says it measured
 * `network` while `network.live` is false is a backend contract violation, and the reader
 * should see that there is a contradiction rather than see one of the two claims picked
 * for them — the same first-test-for-a-contradiction ordering `fleetActionDerive.actionVerdict`
 * uses.
 */
export function envelopeDisagrees(ctx: AgentContextResponse | null | undefined): boolean {
  if (!ctx || !Array.isArray(ctx.sections_measured)) return false;
  const actuallyMeasured = new Set<string>(measuredSections(ctx));
  return ctx.sections_measured.some((s) => !actuallyMeasured.has(s));
}

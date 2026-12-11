// Registry Agents API client — mirrors the shape of mcp/api.ts and
// a2a/api.ts. All calls target /api/v1/agents (backed by AWS Agent
// Registry recordType=AGENT, tag Kind=agent to distinguish from A2A
// Servers which use Kind=a2a).
import axios from 'axios';

const API_BASE = import.meta.env.VITE_API_URL || '';
const PREFIX = '/api/v1/agents';

const httpClient = axios.create({
  // axios has NO default timeout, so without this a hung socket never rejects and
  // every .catch/honest-degrade branch downstream is unreachable - a page sits on a
  // skeleton forever rather than showing its error state. 60s matches api/client.ts;
  // several Govern reads legitimately take tens of seconds, so a tighter value would
  // turn real slow reads into false failures.
  timeout: 60_000,
  baseURL: API_BASE, headers: { 'Content-Type': 'application/json' },
});
httpClient.interceptors.request.use((c) => {
  const t = localStorage.getItem('auth_token'); if (t) c.headers.Authorization = `Bearer ${t}`;
  const e = localStorage.getItem('dev_user_email'); if (e) c.headers['x-user-email'] = e;
  return c;
});

async function req<T>(method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: unknown): Promise<T> {
  try {
    const r = await httpClient.request<T>({ url: `${PREFIX}${path}`, method, data: body });
    return r.data;
  } catch (e) {
    const err = e as { response?: { status?: number; data?: unknown }; message?: string };
    const detail = (err.response?.data as { detail?: string })?.detail || err.message || 'Request failed';
    throw new Error(`${err.response?.status ?? '?'}: ${detail}`);
  }
}

// ─── THE LIST ROW, AS THE BACKEND ACTUALLY SENDS IT ─────────────────────────
//
// MEASURED 2026-10-29 against the running backend, `GET /api/v1/agents/list`:
//   envelope keys : ['agents']            — and nothing else
//   row keys (15) : agent_id, auth_hint, capabilities, category, created_at, curated_id,
//                   description, name, record_arn, runtime, runtime_ref, source, status,
//                   status_raw, updated_at
//
// That is the whole contract. `_to_ui` in `routes/agents.py:101-142` is the only producer
// and it returns a literal dict of exactly those keys.
//
// EIGHT FIELDS WERE DELETED FROM THIS INTERFACE on that measurement:
//   fleet_agent_id, join_basis, source_runtime_arn, created_by_auto_detection,
//   record_version, schema_compliance, record_name, platform
//
// They were introduced under the heading "Fields the list path gained with per-agent
// context". The list path did not gain them — `_to_ui` has never emitted one, and neither
// has any other code path in that module. Their doc comments asserted live measurements
// ("Measured 31/31 on the auto-detected records", "the account id sits inside the NAME for
// 31 of 32 records") that are facts about the REGISTRY, read by
// `/agents/{id}/context`, not about this response. They are correct there and they are
// available there: see `IdentitySection` and `JoinSection` below.
//
// A type declared ahead of its data is one JSX line from a false claim, and this file has
// the receipt: `record_arn` was declared here, rendered nowhere, and a reviewer reading the
// type had no way to know the payload was unsafe. Re-add any of the eight WITH the backend
// field, in the same change.
export interface RegisteredAgent {
  agent_id: string;
  /**
   * The record's ARN, already reduced to its resource tail by the backend.
   *
   * MASK BEFORE RENDERING — and note the correction. This comment used to say
   * "`agentContextDerive.maskAccountIds` is applied at every render site". It is applied at
   * ZERO render sites, because this field is still rendered nowhere: `AgentsLanding.tsx`
   * does not display it, and the panel's ARN cells read `IdentitySection.record_arn` and
   * `JoinSection.source_runtime_arn` through `displayArn`. The claim described an
   * obligation as though it were a fact.
   *
   * It also said the deployed backend returns the real 12-digit account id. That was true
   * when written and is now false: `_to_ui` calls `mask_arn` (`routes/agents.py:127`), and
   * measured 2026-10-29 the live value is the bare tail (`DNpW5xmVfNYB`) with zero
   * `(?<!\d)\d{12}(?!\d)` matches anywhere in the response body.
   *
   * The obligation stands for whoever renders it first. The backend container has no source
   * mount, so a correct repo and a stale leaking container coexist until someone rebuilds,
   * and `maskAccountIds` is idempotent — a second pass costs nothing.
   */
  record_arn: string;
  name: string;
  runtime: string;
  runtime_ref: string;
  description: string;
  capabilities: string[];
  auth_hint: string;
  category: string;
  source: string;
  curated_id?: string;
  status: string;
  status_raw?: string;
  created_at: string;
  updated_at: string;
}

/**
 * The `/agents/list` envelope. TWO KEYS, and the second one is optional.
 *
 * `total_records` / `agent_records` / `excluded_non_agent` were declared here with a
 * comment saying they "exist so the page cannot claim 33 agents". They do not exist.
 * Measured 2026-10-29 against the running backend, the envelope key set is exactly
 * `['agents']`; `list_agents` returns `{"agents": [...]}` or `{"agents": [], "warning": …}`
 * (`routes/agents.py:176-190`) and emits no count field on either arm.
 *
 * The header consumed them through `agentContextDerive.denominators`, whose
 * `shortOfRecords` flag was documented as "short for a reason other than the filter" and
 * was fed `agent_records: mine.length` — the length of the array the filter runs over. So
 * the only denominator the page had was the row count it already held, and the flag meant
 * the exact opposite of its contract. Both sides are now honest: `denominators` publishes
 * `shown` / `loaded` / `hiddenByFilter` and claims nothing about the registry's record
 * count, which this endpoint does not publish.
 *
 * NOTE for whoever adds them: the registry does hold one `GATEWAY` record alongside the
 * `AGENT` records, so an "N agents of M records" line is worth having — it needs
 * `list_records` to return its pre-filter count, which it currently does not.
 */
export interface AgentListResponse {
  agents: RegisteredAgent[];
  /**
   * Why the registry could not be read — currently emitted only for
   * `AGENT_REGISTRY_ID is empty; registry not configured on this backend.`
   * (`routes/agents.py:184`), alongside `agents: []`.
   *
   * **Must reach the screen, and now does.** It was discarded at the fetch site, which
   * made "the backend has no registry configured" render identically to "the registry is
   * empty". `agentContextDerive.listReadOutcome` is the single reader; it treats a 200
   * carrying this field as a read that did not answer, because it is the backend
   * describing itself rather than the registry.
   */
  warning?: string;
}

// ─── Per-agent context (GET /api/v1/agents/{record_id}/context) ──────────────
//
// NINE SECTIONS, NINE TRIPLES. Each section is computed in its own try/except on the
// backend and carries its OWN `live` / `source` / `note`. The envelope's `live` describes
// the registry-record read and NOTHING ELSE — Cedar being unreadable must leave `network`
// fully populated and Live-badged. The frontend therefore badges from the section, never
// from the envelope; `agentContextDerive.sectionBadges` is the only place that decision is
// made and `test_registry_agents_expand.test.ts` mutation-proves it.

/** The honest-degrade triple every section carries. */
export interface SectionTriple {
  live: boolean;
  source: string;
  note?: string | null;
}

/** MEASURED — `agent-registry-control:GetRegistryRecord`. */
export interface IdentitySection extends SectionTriple {
  record_id?: string | null;
  /** Masked by the backend; masked again at render. */
  record_arn?: string | null;
  record_name?: string | null;
  /** Absent on all 32 auto-detected records. */
  display_name?: string | null;
  record_type?: string | null;
  /** Absent on AVA's own record — read with `.get()`, never an f-string. */
  record_version?: string | null;
  /** `DRAFT` on 33 of 33 records, which is why the discovery plane is empty. */
  status?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  created_by?: string | null;
  /**
   * TRI-STATE, and the live value is the third state.
   *
   * `true` on a record AWS org auto-detection wrote. Measured 2026-10-29 on the one record
   * this endpoint can reach: the key IS present and its value is **`null`** — AWS said
   * nothing. Absent/null is not `false`; `false` would be AWS stating the record was not
   * auto-detected, which is a different sentence by a different author.
   *
   * Never coerce it. Read it through `agentContextDerive.provenanceVerdict`, which returns
   * `'unknown'` for null — it used to return `'ava-asserted'`, and the panel printed
   * "AVA-asserted (written by AVA)" under a Live badge for a claim AWS never made.
   */
  created_by_auto_detection?: boolean | null;
  /** AWS's verdict, not AVA's. `COMPLIANT` measured 2026-10-29. */
  schema_compliance?: string | null;
}

/**
 * DECLARED — every field. These are snapshots AVA wrote at reconcile time, not readings,
 * so the whole section is Demo-badged even on a fully successful record read.
 *
 * `avaKillSwitch` and the live `control.armed` CAN disagree and must never sit in the same
 * visual group: one is an assertion, the other an IAM read. `avaExecutionRoleShared` is a
 * snapshot of a value that changed twice during the probes that measured it.
 *
 * A Cedar policy list can never live here: the registry's declared custom-metadata schema
 * permits only Text / Enum / URL / Boolean — no nesting, no arrays — and is append-only.
 */
export interface AvaControlMetadataSection extends SectionTriple {
  avaSchemaVersion?: string | null;
  avaExecutionRoleArn?: string | null;
  avaExecutionRoleShared?: boolean | null;
  avaKillSwitch?: string | null;
  avaLastReconciledAt?: string | null;
  /** Declared in the schema and never written → "not assessed", never a clean verdict. */
  avaRestrictRole?: string | null;
  avaGuardrail?: string | null;
  avaRequireFields?: string | null;
  avaControlEvidenceUrl?: string | null;
}

/**
 * `provenance` → AWS wrote it, MEASURED (31/31).
 * `descriptor`  → AVA wrote `descriptors.custom.data.agent_id`, so DECLARED. The only
 *                 basis available for AVA's own record, which has no provenance.
 * `unresolved`  → measured absence; the act-on link renders disabled with the reason.
 */
export type JoinBasis = 'provenance' | 'descriptor' | 'unresolved';

export interface JoinSection extends SectionTriple {
  fleet_agent_id?: string | null;
  join_basis?: JoinBasis | null;
  source_runtime_arn?: string | null;
  // `duplicate_record_ids` DELETED 2026-10-29. `_join` (`agent_context_service.py:225-235`)
  // returns three keys plus the triple and has never computed a duplicate set; measured
  // live, `join` came back with exactly `fleet_agent_id` / `join_basis` /
  // `source_runtime_arn` / live / source / note.
  //
  // Its comment also asserted "`hallucinator_guardian` has two records". It has ONE on this
  // endpoint: `/agents/list` is filtered to `recordType=AGENT` + tag `Kind=agent` and
  // returned a single `hallucinator_guardian` row. The two-record claim is about the
  // registry as a whole, where the org auto-detected copy carries no `Kind=agent` tag — a
  // real and useful fact, measurable only by a call nothing here makes. Finding duplicates
  // needs `SearchRegistryRecords` or an untagged `ListRegistryRecords` walk; AVA calls
  // neither today.
}

/**
 * MEASURED — `bedrock-agentcore-control:GetAgentRuntime`.
 *
 * FIVE FIELDS DELETED 2026-10-29: `require_mmds_v2`, `memory_id`, `memory_name`,
 * `idle_runtime_session_timeout`, `max_lifetime`. `_runtime_and_network`
 * (`agent_context_service.py:250-280`) builds this section from an explicit key list and
 * none of them is in it; measured live, `runtime` returned 14 keys and no lifecycle,
 * memory or MMDS member.
 *
 * `idle_runtime_session_timeout` / `max_lifetime` took `agentContextDerive.lifecycleView`
 * with them — a derivation with one reachable arm, no caller, and a doc comment asserting
 * "measured on 31 of 31 runtimes" as though the panel were showing it. `UpdateAgentRuntime`
 * does accept `lifecycleConfiguration` and all 31 runtimes carry one; that is a fleet fact
 * for a fleet surface, and it needs the backend keys first.
 */
export interface RuntimeSection extends SectionTriple {
  status?: string | null;
  version?: string | null;
  created_at?: string | null;
  last_updated_at?: string | null;
  /** 28 code / 3 container across the fleet; `code` measured on this record. */
  artifact_kind?: string | null;
  /** Masked with `mask_account_id` — the bucket NAME embeds the account. */
  code_bucket?: string | null;
  code_prefix?: string | null;
  code_entrypoint?: string | null;
  workload_identity_arn?: string | null;
  /** 0 of 31 today. A present value is a real failure; absent is not "healthy". */
  failure_reason?: string | null;
  /** Absent on 16 of 31 → "not reported". **Never `V1`.** `null` measured on this record. */
  platform_version?: string | null;
  /** Absent on 8 of 31 → "not reported". **Never defaulted.** `HTTP` measured here. */
  server_protocol?: string | null;
}

/**
 * MEASURED, and it degrades INDEPENDENTLY of Cedar — that independence is a gate.
 *
 * `network_mode` is OPTIONAL in the botocore output shape, so an absent one renders
 * "not reported", never `PUBLIC`. `authorizer_configured: false` on 31 of 31 is a genuine
 * measured absence and is Live-badgeable; the copy is "available but unused", not
 * "unavailable", because both `authorizerConfiguration` and `requestHeaderConfiguration`
 * are accepted by Create/UpdateAgentRuntime.
 */
export interface NetworkSection extends SectionTriple {
  network_mode?: string | null;
  /** Absent on 31 of 31 — VPC-only. */
  network_mode_config?: string | null;
  authorizer_configured?: boolean | null;
  request_header_allowlist?: string[] | null;
}

/** MEASURED — `source: "iam"`. */
export interface ControlSection extends SectionTriple {
  /**
   * TRI-STATE. **`null` means IAM could not be read and MUST render UNKNOWN.** Rendering
   * `null` as "not armed" is a false all-clear on the one control an operator checks
   * during an incident.
   */
  armed?: boolean | null;
  /** Role NAME only, never the ARN. */
  role_arn?: string | null;
  policy_name?: string | null;
  inline_policy_count?: number | null;
  /**
   * A property of AVA's policy DOCUMENT, not a per-agent reading: the deny list is five
   * literal actions plus `bedrock-agentcore:*` and does not cover `InvokeFlow`,
   * `InvokeInlineAgent` or `RetrieveAndGenerate`. Rendered as a section caveat.
   */
  deny_scope_caveat?: string | null;
}

/**
 * MEASURED, with its OWN timestamp and a 60s ceiling — the highest-value field in the
 * panel ("denying this role stops N agents, not 1"). Largest blast radius measured today
 * is 5. Never cached past 60s: 11 agents changed role today and the number moved again
 * mid-probe.
 */
export interface RoleOccupancySection extends SectionTriple {
  role_name?: string | null;
  agents_on_this_role?: number | null;
  agent_ids?: string[] | null;
  /**
   * `agents_on_this_role === 1`, and NOTHING to do with the role's name.
   *
   * The previous comment said "Role name starts `AvaAgentRuntime-`, i.e. a deny hits exactly
   * one agent", which described a derivation the backend does not perform:
   * `_role_occupancy` computes `len(occupants) == 1` over the fleet walk
   * (`agent_context_service.py:367`). The name is irrelevant and the inference does not
   * hold either way — measured 2026-10-29, this record's role is
   * `AmazonBedrockAgentCoreSDKRuntime-us-east-1-400c239394`, which is not an
   * `AvaAgentRuntime-` role, and `dedicated` is nonetheless `true` because the walk found
   * one occupant (1 of 38 fleet agents read).
   *
   * Read it with `agentContextDerive.occupancyRenderable`: `true` here is only a
   * present-tense fact inside the 60s ceiling, and a stale `dedicated: true` is the most
   * reassuring possible wrong answer immediately before an operator denies a role.
   */
  dedicated?: boolean | null;
  measured_at?: string | null;
  /** 38 / 38 measured 2026-10-29. Compare `fleet_agents_read` BEFORE trusting the count. */
  fleet_agents_read?: number | null;
  fleet_agents_total?: number | null;
}

/**
 * SCOPED: gateway-wide, NOT this agent. Its header must literally read
 * "Gateway-wide — not specific to this agent".
 *
 * Supporting measured facts, all rendered: 0 of 31 runtimes reference the gateway in any
 * field; `ResourceType` has exactly one member, `GATEWAY`; the gateway's `authorizerType`
 * is `NONE`; CloudWatch publishes no principal/identity/agent dimension across all 92
 * decision series. **AVA never calls `IsAuthorized` — it is a pure observer.**
 *
 * `policyEngineConfiguration` must come from `GetGateway`. `ListGateways` items do not
 * carry the key at all, so a truthiness test on a list item is a fabricated
 * "no Cedar attached" under `live: true`.
 */
export interface GatewayCedarSection extends SectionTriple {
  engine_id?: string | null;
  engine_status?: string | null;
  mode?: string | null;
  gateway_id?: string | null;
  policy_count?: number | null;
  enforcing_policy_count?: number | null;
  attachment_measured?: boolean | null;
  policy_names?: string[] | null;
  /**
   * The Cedar statement text, rendered VERBATIM. Nothing in AVA returned it before;
   * `preflight_attach` is its only reader and discards it. This is the honest alternative
   * to a fabricated per-agent panel, and it makes its own argument — `principal` is
   * visibly unconstrained in both live statements.
   */
  cedar_statements?: string[] | null;
  /** `false` measured 2026-10-29, and structurally so — see `per_agent_reason`. */
  per_agent_attributable?: boolean | null;
  per_agent_reason?: string | null;
  // `agents_referencing_gateway` DELETED 2026-10-29. `_gateway_cedar`
  // (`agent_context_service.py:470-500`) emits 13 keys plus the triple and this is not one;
  // measured live, the section carried 16 keys with no such member.
  //
  // The underlying fact — 0 of 31 runtimes reference the gateway in any field — is the
  // strongest argument on this surface for why Cedar is not per-agent attributable, so it
  // belongs in the payload. It is not there: the backend sends the DENOMINATOR
  // (`fleet_agents_total`) and the prose (`per_agent_reason`), and the numerator was a type
  // written ahead of a measurement nothing takes. Adding it means walking the runtimes for a
  // gateway reference, which `_gateway_cedar` does not do.
  /** The denominator for the zero in `per_agent_reason`. 38 measured 2026-10-29. */
  fleet_agents_total?: number | null;
  /** `NONE` measured 2026-10-29 — so no caller principal exists for a Cedar rule to bind. */
  authorizer_type?: string | null;
}

/**
 * MEASURED from the CONTROL plane — deliberately not from a discovery call.
 *
 * `discoverable: false` here is a measured control-plane fact (the record is DRAFT and the
 * discovery plane returns only APPROVED records), so it is Live-badgeable. A "0 results"
 * empty state from an actual discovery call would be a lie under a Live badge.
 */
export interface DiscoverySection extends SectionTriple {
  status?: string | null;
  discoverable?: boolean | null;
  reason?: string | null;
  /** `[]` today, which is WHY every record is DRAFT. */
  auto_approval_rules?: number | null;
}

export interface AgentContextResponse {
  record_id: string;
  fleet_agent_id?: string | null;
  platform?: 'agentcore-runtime' | 'bedrock-agent' | string | null;
  /** ISO load time of THIS response. */
  read_at?: string | null;
  // `budget_exceeded` DELETED 2026-10-29. `build_agent_context`
  // (`agent_context_service.py:591-690`) sets eight envelope keys and this is not one;
  // measured live, the envelope's scalar keys were exactly fleet_agent_id, live, platform,
  // read_at, record_id, sections_declared, sections_measured, sections_unmeasured, source.
  //
  // There IS no budget: the handler fans out unconditionally and a section degrades only on
  // its own exception. `false` under a Live badge would have asserted "every section got its
  // full read", which nothing checks.
  /**
   * Sections that read fine and are ASSERTIONS rather than readings. Measured live:
   * `['ava_control_metadata', 'join']`.
   *
   * This key WAS on the wire and was not declared here, so no caller could see it — the
   * same type-boundary strip that left `record_arn` invisible. It is the backend's third
   * bucket and it matters: declared is not unmeasured, and `sections_measured` +
   * `sections_unmeasured` do not sum to nine without it (7 + 0 + 2 measured live).
   * `envelopeDisagrees` reads `sections_measured` only, which is correct — a declared
   * section carries `live: false` by design, so folding these in would make every healthy
   * response report a contradiction.
   */
  sections_declared?: string[] | null;
  sections_measured?: string[] | null;
  sections_unmeasured?: string[] | null;
  /** **SCOPE: the registry-record read ONLY.** Never badge a section from this. */
  live: boolean;
  source: string;
  /** Enumerates unmeasured sections by name so a degrade is visible from the envelope. */
  note?: string | null;

  identity?: IdentitySection | null;
  ava_control_metadata?: AvaControlMetadataSection | null;
  join?: JoinSection | null;
  runtime?: RuntimeSection | null;
  network?: NetworkSection | null;
  control?: ControlSection | null;
  role_occupancy?: RoleOccupancySection | null;
  gateway_cedar?: GatewayCedarSection | null;
  discovery?: DiscoverySection | null;
}

export interface CuratedAgent {
  id: string;
  name: string;
  publisher: string;
  category: string;
  posture: 'official' | 'community' | string;
  runtime: string;
  runtime_ref: string;
  description: string;
  capabilities?: string[];
  auth_hint?: string;
  docs_url?: string;
}

export interface AgentCreate {
  name: string;
  runtime?: string;
  runtime_ref: string;
  description?: string;
  capabilities?: string[];
  auth_hint?: string;
  category?: string;
  source?: string;
  curated_id?: string;
}

export const agentsApi = {
  // Retyped from an inline shape to AgentListResponse. The interface was declared and
  // referenced by nothing, so `warning` and every other envelope field was invisible to
  // callers - which is the same type-boundary strip that left `record_arn` declared here
  // and rendered nowhere.
  list:     () => req<AgentListResponse>('get', '/list'),
  curated:  () => req<{ agents: CuratedAgent[]; warning?: string }>('get', '/curated'),
  get:      (id: string) => req<RegisteredAgent>('get', `/${id}`),
  /**
   * Nine sections of per-agent governance context. CALL ON EXPAND, NEVER PER ROW: the
   * role-occupancy walk behind it is ~40 AWS calls, affordable once and not affordable
   * thirty-three times.
   *
   * Badge from `ctx.<section>.live`, never from `ctx.live` - the envelope's liveness
   * describes the registry-record read and nothing else. `agentContextDerive.sectionBadge`
   * takes no envelope parameter precisely so that mistake cannot be written.
   */
  context:  (recordId: string) => req<AgentContextResponse>('get', `/${recordId}/context`),
  register: (r: AgentCreate) => req<RegisteredAgent>('post', '', r),
  remove:   (id: string) => req<void>('delete', `/${id}`),
};

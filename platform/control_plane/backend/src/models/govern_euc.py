"""Models for EUC (End User Computing) agentic-tool governance.

Governs agentic AI tooling in the hands of **citizen developers** — Amazon Quick
on desktop, Claude Cowork, Microsoft Copilot and their kin. The population is
people who traditionally did not code and had no agents, and who now use these
tools for both productivity work *and* coding assistance.

## The distinction that matters, and it is not "does this person code"

They do code, or something close enough to it: scripts, flows, automations,
agents they publish to colleagues. The line is not the artifact. The line is
that **none of the controls that govern engineering work apply to it**:

    no repo · no pull request · no code review · no SAST · no CI · no
    change management · no deployment gate · no rollback

That is not evasion. Their tooling was never in scope for any of it. So the
governable fact is not "a business user sent an email" and not "an engineer
committed code" — it is *real automation reaching real systems, authored
entirely outside the SDLC.* That sits between the two existing surfaces and is
covered by neither, which is why it earns its own record shape.

## Why this is a separate record shape and not a reuse

`govern_developer_ai` cannot represent this population, for structural reasons:

- `LocalAgentConfig` REQUIRES `repo_name` + `file_path`. Its CloudTrail branch
  already fakes both. A citizen developer's automation has no repo — that is
  the whole point of it, not an omission to paper over.
- Host attribution there is EC2-only (an `i-…` instance-id regex against
  instance-profile sessions) and the coverage denominator is SSM-managed EC2.
  A laptop or VDI is neither, so every EUC record would be `unknown_host`.
- Detection there requires an AWS-authenticated principal calling Bedrock:
  `BEDROCK_EVENT_SOURCES` admits five Bedrock sources only. Amazon Quick emits
  CloudTrail as `quicksight.amazonaws.com`, so it is filtered out before
  classification runs. The existing surface is blind to it by construction.
- Its governance vocabulary is code-REVIEW vocabulary — `ApprovalStatus` means
  "was the commit reviewed", `AutonomyLevel` means "was a human watching the
  coding session". Neither question can even be asked of an artifact that never
  entered a review system.

So this module introduces two primitives nothing else in the codebase has: **an
endpoint identity that is not an EC2 instance**, and **an authored artifact with
no SDLC provenance**.

## The honesty posture, stated up front

AVA ships no endpoint AGENT and requires none. It does ship a device-side
collector script (`platform/control_plane/scripts/euc-collector/`) that a
customer schedules themselves and that reaches AVA through the CloudWatch agent,
SSM custom inventory, or the ingest table — but until one of those three channels
actually returns a record, every response built from these models is `live=False`
with an empty record set and a note naming what to connect. That is deliberate:
a new governance section
populated with invented rows is precisely the failure the Govern deep-audit
waves have been removing, and `CODING_TOOL_INSTANCES` (7 hand-written instances
with invented user counts and risk scores) is the example not to repeat.

Records arrive by ingestion, so this surface becomes genuinely live the moment a
collector posts real inventory, and is honestly empty before that.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import List, Optional

from pydantic import BaseModel, Field

from models.govern_developer_ai import CoverageRatioModel


# ──────────────────────────────────────────────────────────────────────────────
# Identity
# ──────────────────────────────────────────────────────────────────────────────

class IdentityConfidence(str, Enum):
    """How firmly an observed agent action ties to a named human.

    First-class because the weakest link in EUC governance is attribution, and
    averaging an unattributable action into a per-user report invents precision.
    Amazon Quick makes this concrete: users provisioned directly by Quick appear
    in CloudTrail as `userIdentity: unknown`, while IAM Identity Center users
    carry full `onBehalfOf` detail. The same tenant yields both.
    """

    FEDERATED = "federated"
    """Resolved to a directory principal — IAM Identity Center, Entra, Okta."""

    INFERRED = "inferred"
    """Tied to a person via a secondary join (device owner, session name). Usable
    for triage, NOT for attestation or disciplinary evidence."""

    UNATTRIBUTABLE = "unattributable"
    """An action was observed but no human can be named. Must never be silently
    dropped or folded into another user's totals — it is a governance finding in
    its own right, and the reason `EucCoverage.unattributable_actions` exists."""


class CollectorSource(str, Enum):
    """Which channel produced a record. Deliberately tool-agnostic.

    AVA does not ship an endpoint agent and should not require a specific one.
    Guidance names SSM as the AWS-native reference implementation; Intune, Jamf
    and EDR feeds are equally valid producers of the same contract.
    """

    SSM_INVENTORY = "ssm_inventory"
    """AWS Systems Manager. Note Inventory is metadata-ONLY ("Inventory doesn't
    access proprietary information or data"), so `aws:file` proves a config file
    exists and when it changed but cannot read which MCP servers are inside it.
    Contents require a custom-inventory script. Two stages, two fidelities."""

    INTUNE = "intune"
    JAMF = "jamf"
    EDR = "edr"
    """CrowdStrike/Defender-class endpoint agent."""

    CLOUDTRAIL = "cloudtrail"
    """Cloud-side truth for AWS-native tools. For Quick this means eventSource
    `quicksight.amazonaws.com`, and the `InvokeAction` data event — which is OFF
    by default and needs advanced event selectors."""

    CLOUDWATCH_LOGS = "cloudwatch_logs"
    """A redacted device digest shipped by the CloudWatch agent to a log group and
    read with Logs Insights. Deliberately distinct from CLOUDTRAIL: this is
    endpoint-sourced and tells you what is CONFIGURED on the device, whereas
    CloudTrail is cloud-sourced and tells you what was INVOKED. Conflating them
    would let device config masquerade as evidence of use."""

    NETWORK_EGRESS = "network_egress"
    """Proxy/DNS evidence. Proves usage with no endpoint agent at all, which is
    the only signal available for an unmanaged device."""

    MANUAL = "manual"
    """Operator-entered. Never counts toward live coverage."""


# ──────────────────────────────────────────────────────────────────────────────
# Capability — the risk axis
# ──────────────────────────────────────────────────────────────────────────────

class EucCapability(str, Enum):
    """What an agent can DO on or from the endpoint.

    Risk lives here, not in the tool's name. "Quick desktop is approved" says
    nothing; "Quick desktop may execute a local command with injected
    environment variables" is the governable fact.

    Two groups. The AUTHORING group is what makes a citizen developer a citizen
    developer: they are producing artifacts that run. The DEVICE group is what
    the tool can reach while doing it. A tool with authoring capability and no
    SDLC provenance is the defining risk of this population — it means software
    is being written and run with no review, no scanning and no change control.
    """

    # ---- Authoring: the citizen-developer risk -----------------------------

    CODE_AUTHORING = "code_authoring"
    """Generates code or scripts that get run somewhere.

    The governance gap is not that the code exists, it is that it reached a
    runtime without passing a pull request, a reviewer, a SAST scan or a
    pipeline. Treat an author with no `sdlc_provenance` as unreviewed by
    default, because nothing in the path would have reviewed it."""

    AUTOMATION_AUTHORING = "automation_authoring"
    """Builds a flow or automation that runs unattended — Quick Flows, Power
    Automate, a Copilot Studio agent, a scheduled Cowork task.

    Higher consequence than ad-hoc code because it persists and fires without
    the author present, so a mistake repeats on a schedule rather than once."""

    AGENT_PUBLISHING = "agent_publishing"
    """Shares an authored agent or automation with other people.

    This is the blast-radius capability: the author's unreviewed artifact
    becomes a dependency for colleagues who never saw how it was built, and who
    reasonably assume someone vetted it."""

    DATA_SOURCE_BINDING = "data_source_binding"
    """Binds an authored automation to a system of record — a production
    database, a CRM, an ERP, a finance system.

    Authoring against a sandbox is a training exercise. Authoring against
    production is a change to a production system made outside change
    management, and this is the capability that distinguishes them."""

    # ---- Device: what the tool can reach ----------------------------------

    LOCAL_FILE_READ = "local_file_read"
    """Reads explicitly granted folders.

    Quick's UI presents per-grant keyword-search / semantic-search /
    knowledge-graph-extraction toggles, but they are NOT collected by either
    shipped device collector and must not be assumed from this member: the
    on-device grant table verified at Quick 1.0.3490
    (`allowed_folders(path, read_allowed, write_allowed, added_at)`) carries no
    such columns, so the toggles live server-side or somewhere not yet found. A
    `detail` here reports the grant COUNT, never a per-folder search mode."""

    TEMP_DIR_ACCESS = "temp_dir_access"
    """Reaches system temp directories REGARDLESS of folder grants — for Quick,
    documented as C:\\TEMP, C:\\TMP, \\TEMP, \\TMP on Windows and /tmp,
    /var/tmp, /usr/tmp elsewhere. Tracked separately because it means a
    folder-grant attestation alone overstates containment."""

    LOCAL_EXEC = "local_exec"
    """Runs a local MCP server as a process — an arbitrary executable
    (`python`, `npx`, `node`, `uvx`) with arguments and environment variables.
    The highest-risk capability in this enum: env vars are where credentials get
    injected, and the admin-managed remote-MCP path explicitly does NOT support
    local stdio, so this exists only on the user-configured desktop path and
    produces no CloudTrail record."""

    REMOTE_MCP = "remote_mcp"
    """Calls an admin-created remote MCP integration. Governable: per-connector
    permissions exist (Create/Update action, Share action, Use action). Prefer
    steering users here and treating LOCAL_EXEC as the exception to detect."""

    SAAS_CONNECTOR = "saas_connector"
    """OAuth-connected third-party service — Slack, Outlook, Gmail. Actions
    happen SaaS-side, so they are invisible to AWS telemetry."""

    MAIL_SEND = "mail_send"
    """Sends mail as the user. Broken out from SAAS_CONNECTOR because it is
    outbound impersonation and the most common consequential action."""

    SCHEDULED_AUTONOMY = "scheduled_autonomy"
    """Acts on a schedule with no human present. Quick applies stored
    permissions to scheduled agents too, so a grant made once keeps applying
    unattended."""

    KNOWLEDGE_INDEX = "knowledge_index"
    """Indexes content into a searchable store or knowledge graph — a data
    residency and retention question, not just an access one."""


class PermissionState(str, Enum):
    """The effective permission for a capability.

    Mirrors the three-tier model Amazon Quick on desktop applies uniformly to
    system tools, third-party connectors and local tools, plus an explicit
    UNKNOWN so an uncollected permission is never rendered as a safe default.
    """

    ALWAYS_ALLOW = "always_allow"
    ASK_EACH_TIME = "ask_each_time"
    ALWAYS_DENY = "always_deny"
    UNKNOWN = "unknown"
    """Not collected. Distinct from ALWAYS_DENY; absence of a grant record is
    not evidence of denial."""


class SanctionState(str, Enum):
    """Whether the organisation has blessed this tool/capability pairing."""

    SANCTIONED = "sanctioned"
    UNSANCTIONED = "unsanctioned"
    """Belongs in the Shadow AI queue, not this inventory's clean list."""

    PENDING_REVIEW = "pending_review"
    UNKNOWN = "unknown"


class SdlcProvenance(str, Enum):
    """Whether an authored artifact ever met an engineering control.

    The central question for citizen-developer tooling, and one that
    `govern_developer_ai` cannot ask: its vocabulary assumes a repo exists and
    asks whether the commit was reviewed. Here the repo usually does not exist,
    so the honest question is whether ANY control — review, scan, pipeline,
    change record — stood between authoring and running.

    A tool with authoring capability and `NONE` here is the headline finding of
    this whole surface. Not because the author did anything wrong, but because
    the organisation has software in production that no engineering process
    ever saw.
    """

    GOVERNED = "governed"
    """Landed in a repo, or passed a pipeline, review or change record."""

    PARTIAL = "partial"
    """Some control applied — version-controlled but unreviewed, or reviewed but
    never scanned. Named rather than rounded up to GOVERNED."""

    NONE = "none"
    """Authored and run with no engineering control in the path at all."""

    UNKNOWN = "unknown"
    """Not collected. Never render as GOVERNED — an uncollected provenance is
    not a clean one, and this default is deliberately risk-bearing."""


# ──────────────────────────────────────────────────────────────────────────────
# Records
# ──────────────────────────────────────────────────────────────────────────────

class EucEndpoint(BaseModel):
    """A managed (or merely observed) end-user device.

    The primitive `govern_developer_ai` lacks. `endpoint_id` is whatever the
    producing collector calls the device — an Intune device id, a Jamf serial, an
    SSM managed-node id. Deliberately opaque: normalising these across MDMs is a
    customer-specific join, and guessing it would fabricate identity.
    """

    endpoint_id: str = Field(..., description="Collector-scoped device identifier")
    collector: CollectorSource
    hostname: Optional[str] = Field(
        default=None,
        description=(
            "Device hostname as the collector reported it. NOT masked: the parser runs it "
            "through mask_arn, which only shortens strings beginning with 'arn:' and is a "
            "no-op on a hostname, so LAPTOP-JSMITH reaches the API response verbatim "
            "(measured). Suppression is a DEVICE-side control — AVA_EUC_OMIT_HOSTNAME=1 / "
            "-OmitHostname omits the key entirely — because a hostname is the join key for "
            "the whole surface and masking it here would break attribution rather than "
            "protect it. Estates whose hostnames embed a username must set that override."
        ),
    )
    os_platform: Optional[str] = Field(default=None, description="windows | macos | linux")
    os_version: Optional[str] = None
    managed: bool = Field(
        default=False,
        description="Under endpoint management. False means observed but unmanaged — "
                    "which is a finding, since no permission state can be collected from it.",
    )
    owner_principal: Optional[str] = Field(
        default=None,
        description=(
            "Directory principal of the device owner, when resolvable. Passed through "
            "mask_arn like `hostname`, so a UPN or DOMAIN\\user arrives verbatim — that is "
            "intended, since attribution is the point of this surface, but it means the log "
            "group and the API payload both hold it and both need to be treated as such."
        ),
    )
    identity_confidence: IdentityConfidence = IdentityConfidence.UNATTRIBUTABLE
    last_seen: Optional[datetime] = None


class EucAgentCapability(BaseModel):
    """One capability of one agent, with its effective permission and evidence."""

    capability: EucCapability
    permission: PermissionState = PermissionState.UNKNOWN
    sanction: SanctionState = SanctionState.UNKNOWN
    evidence: str = Field(
        ...,
        description="Why we believe this, in a reviewer's words. Never empty — an "
                    "unevidenced capability claim is indistinguishable from a guess.",
    )
    detail: Optional[str] = Field(
        default=None,
        description="Capability-specific specifics: the granted folder, the MCP command "
                    "and whether it carries environment variables, the connector name.",
    )
    last_exercised: Optional[datetime] = Field(
        default=None,
        description="When the capability was last actually USED, where observable. None "
                    "means unobserved, never 'unused' — most EUC channels cannot see this.",
    )


class EucAgentRecord(BaseModel):
    """One agentic tool, on one endpoint, for one principal.

    Identity is the triple (endpoint_id, tool, principal), mirroring the
    provenance module's (principal, tool, host) so the two inventories can be
    reconciled later without a schema migration.
    """

    principal: Optional[str] = Field(
        default=None,
        description=(
            "Directory principal. None when unattributable. Passed through mask_arn, which "
            "is a no-op on anything not starting with 'arn:' — see EucEndpoint.hostname; "
            "`user@example.com` is returned as sent."
        ),
    )
    identity_confidence: IdentityConfidence = IdentityConfidence.UNATTRIBUTABLE
    tool: str = Field(..., description="Product name, e.g. 'Amazon Quick on desktop'")
    tool_version: Optional[str] = None
    vendor: Optional[str] = None
    endpoint: Optional[EucEndpoint] = Field(
        default=None,
        description="None when the record came from a cloud-only signal, so the device "
                    "behind it is genuinely unknown rather than assumed absent.",
    )
    collectors: List[CollectorSource] = Field(
        default_factory=list,
        description="Every channel that contributed. More than one is corroboration.",
    )
    capabilities: List[EucAgentCapability] = Field(default_factory=list)
    sanction: SanctionState = SanctionState.UNKNOWN
    sdlc_provenance: SdlcProvenance = Field(
        default=SdlcProvenance.UNKNOWN,
        description=(
            "Whether artifacts this agent authors meet any engineering control. Only "
            "meaningful when the agent has an authoring capability; ignored otherwise. "
            "Defaults to UNKNOWN, which is scored as risk-bearing rather than clean."
        ),
    )
    artifacts_authored: Optional[int] = Field(
        default=None,
        description=(
            "Count of scripts, flows or agents this principal authored in the window. "
            "None means uncounted, NEVER zero — most collectors cannot see this, and a "
            "0 would read as 'this citizen developer built nothing'."
        ),
    )
    first_seen: Optional[datetime] = None
    last_seen: Optional[datetime] = None

    # Derived, never stored — see the service that builds these.
    risk_score: Optional[int] = Field(
        default=None,
        description="0-100, or None when too little was collected to score honestly. "
                    "None is not 0: an unscored agent is not a safe agent.",
    )
    needs_attention: bool = False
    attention_reason: Optional[str] = Field(
        default=None, description="Why, in one sentence, when needs_attention is true"
    )


# ──────────────────────────────────────────────────────────────────────────────
# Coverage and envelope
# ──────────────────────────────────────────────────────────────────────────────

class EucCoverage(BaseModel):
    """How much of the workforce estate this answer actually covers.

    Coverage is rendered BEFORE findings on the provenance panel, and the same
    rule applies here: "3 risky agents" is meaningless without "out of 12 of
    4,000 devices we can see".
    """

    endpoints: CoverageRatioModel = Field(..., description="Devices collected / devices known")
    permissions: CoverageRatioModel = Field(
        ..., description="Agents with a collected permission state / agents found"
    )
    cloud_telemetry: CoverageRatioModel = Field(
        ..., description="AWS-native tools with action-level audit enabled / AWS-native tools"
    )
    identity: CoverageRatioModel = Field(
        ..., description="Records resolved to a directory principal / records"
    )
    unattributable_actions: int = Field(
        default=0,
        description="Observed actions naming no human. Read alongside `identity`.",
    )
    blind_spots: List[str] = Field(
        default_factory=list,
        description="Plain-language statements of what this answer CANNOT see, printed "
                    "verbatim in the UI. An empty list is itself a claim, so populate it.",
    )


class EucInventoryResponse(BaseModel):
    """Envelope for the EUC agent inventory, carrying the honest-degrade triple."""

    records: List[EucAgentRecord] = Field(default_factory=list)
    total_records: int = 0
    by_tool: dict = Field(default_factory=dict)
    by_capability: dict = Field(default_factory=dict)
    by_sanction: dict = Field(default_factory=dict)
    by_identity_confidence: dict = Field(default_factory=dict)
    by_sdlc_provenance: dict = Field(
        default_factory=dict,
        description=(
            "Counted over AUTHORING agents only, since the question does not apply to a "
            "read-only productivity tool. `none` is a FINDING — we looked and no control "
            "applied. `unknown` is a COLLECTION GAP — we never collected provenance. "
            "MUST NOT be summed: adding them either inflates the finding with unmeasured "
            "records or softens the finding into a measurement problem. The headline "
            "figure is `authoring_without_sdlc_control`, which counts `none` alone."
        ),
    )
    authoring_agents: int = 0
    authoring_without_sdlc_control: int = Field(
        default=0,
        description=(
            "Authoring agents whose provenance is NONE. Reported separately from the "
            "`unknown` bucket so a collection gap is never presented as a finding, and a "
            "finding is never softened into a collection gap."
        ),
    )
    needs_attention_count: int = 0
    endpoints_reporting: int = 0
    coverage: EucCoverage
    window_days: int = 30

    live: bool
    source: str
    note: Optional[str] = None

# Governing agentic end-user tooling with endpoint management

How to feed AVA's **Govern → EUC** surface with real telemetry about agentic AI
tools running on employee workstations — Amazon Quick on desktop, Microsoft
Copilot, ChatGPT desktop, and their kin.

> **Scope.** This covers *end-user* agentic tooling. Agentic **coding** tooling
> (Claude Code, Cursor, Kiro, Q Developer) is governed separately under
> `/govern/developer-ai`, which detects tools from Bedrock CloudTrail activity
> and needs no endpoint agent.

---

## 1. Why cloud telemetry is not enough

For AWS-native tools, a good deal is visible from the cloud. For the desktop
tier, three things are structurally invisible, and they happen to be the
highest-risk three.

| What | Why cloud telemetry misses it |
|---|---|
| **Local MCP servers** | The desktop app runs an MCP server as a **local process** — an arbitrary executable (`python`, `npx`, `node`, `uvx`) with arguments and **environment variables**. Nothing leaves the machine, so no CloudTrail record exists. Note the admin-managed remote-MCP integration path explicitly does **not** support local stdio, so this capability exists *only* on the user-configured desktop path. |
| **Granted folders** | Folder access is enforced by OS sandboxing and recorded in on-device config. |
| **Third-party connector actions** | Slack, Outlook and Gmail actions execute SaaS-side over OAuth. AWS never sees them. |

There is one more that surprises people: Amazon Quick reaches **system temporary
directories regardless of folder grants** — `C:\TEMP`, `C:\TMP`, `\TEMP`, `\TMP`
on Windows; `/tmp`, `/var/tmp`, `/usr/tmp` elsewhere. A folder-grant attestation
alone therefore overstates containment.

And one that matters for audit: Quick desktop's MCP **Import** reads
configuration files from **Kiro, Claude Code, AIM, Antigravity and QuickWork**,
and additionally "detects compatible tools installed on your system." So an MCP
server approved for one tool becomes reachable from another **without a second
approval**. Governance boundaries are per-tool; the capability is not.

---

## 2. The collection contract

AVA ships no endpoint agent and does not require a specific one. Whatever you
already run produces the same normalised record and posts it to:

```
POST /api/v1/govern/euc/ingest      # requires OPERATOR role
GET  /api/v1/govern/euc/inventory   # requires VIEWER role
```

Both paths verified against the live OpenAPI document on 2026-10-26 (they are the only two
`euc` paths of the 554 the backend publishes). **The ingest table does not exist yet**:
`aws dynamodb describe-table --table-name fsi-control-plane-euc-agents` returns
`ResourceNotFoundException` in both `us-east-1` and `us-east-2`, and the inventory
response says so itself. The route is wired; the table needs provisioning before a POST
has anywhere to land.

One record per **(device × tool × principal)**. Risk is carried by
**capabilities**, not by the product name — "Quick desktop is approved" governs
nothing; "Quick desktop may execute a local process with injected environment
variables" is the governable fact.

```json
{
  "principal": "jdoe@example.com",
  "identity_confidence": "federated",
  "tool": "Amazon Quick on desktop",
  "tool_version": "1.4.2",
  "vendor": "AWS",
  "sanction": "sanctioned",
  "collectors": ["ssm_inventory"],
  "endpoint": {
    "endpoint_id": "<your-mdm-device-id>",
    "collector": "ssm_inventory",
    "os_platform": "windows",
    "managed": true,
    "identity_confidence": "federated"
  },
  "capabilities": [
    {
      "capability": "local_exec",
      "permission": "always_allow",
      "evidence": "mcp.json defines server 'db-tools' -> command npx, 2 env vars",
      "detail": "npx @example/db-mcp --port 8080; env: DB_URL, DB_TOKEN"
    },
    {
      "capability": "local_file_read",
      "permission": "always_allow",
      "evidence": "folder grant recorded in on-device config",
      "detail": "3 granted folders, semantic search enabled on 2"
    }
  ],
  "last_seen": "2026-09-25T14:00:00Z"
}
```

### Field rules that matter

- **`evidence` is mandatory and must be a reviewer-legible sentence.** An
  unevidenced capability claim is indistinguishable from a guess.
- **`permission: "unknown"` is correct when you did not collect it.** Do not
  default to `always_deny`. Absence of a grant record is not evidence of denial,
  and AVA scores `unknown` as *risk-bearing* precisely so an unmanaged device
  cannot look compliant.
- **`identity_confidence` is not optional thinking.** Use `federated` only when
  the principal came from your directory. Use `inferred` for a device-owner join
  — usable for triage, **not** for attestation. Use `unattributable` when no
  human can be named; AVA counts these separately rather than folding them into
  someone's totals.
- **`managed: false`** tells AVA the permission states are assumptions, and it
  escalates risk accordingly. Report it honestly.

### Capabilities

| Capability | Meaning |
|---|---|
| `local_exec` | Runs a local process with caller-supplied env vars. **Highest weight** — no cloud audit record exists. |
| `mail_send` | Sends mail as the user (outbound impersonation). |
| `scheduled_autonomy` | Acts on a schedule with no human present. |
| `saas_connector` | OAuth-connected third-party service. |
| `temp_dir_access` | Reaches system temp dirs regardless of folder grants. |
| `knowledge_index` | Indexes content into a searchable store — residency/retention. |
| `local_file_read` | Reads explicitly granted folders. |
| `remote_mcp` | Admin-created remote MCP integration. **Lowest weight** — the governed path. |

---

## 3. What to collect from a Quick desktop workstation

On-device state lives in `~/.quickwork/` (macOS) or `%USERPROFILE%\.quickwork\`
(Windows). It holds application configuration, **granted folders and their
per-folder settings**, **locally configured MCP and coding-agent servers**, and
sandbox settings.

Conversations, memory and the knowledge graph are **not** there — they are held
server-side per user. So this directory is a high-value, low-cost target that
contains configuration rather than content.

Collect:

1. **Existence and mtime** of the config files — cheap change detection.
2. **MCP server definitions** — name, `command`, arguments, and **whether
   environment variables are present** (count them; see the warning below).
3. **Granted folders** and which search/indexing modes are enabled per folder.
4. **Imported tool configs** — evidence of cross-tool capability propagation.
5. **Installed-application record** for the Quick desktop app and its version.

> **Do not exfiltrate environment variable *values*.** They are where
> credentials get injected. Collect the **names and count** only. Sending values
> to a governance store converts a visibility control into a secret-sprawl
> incident.

---

## 4. Reference implementation: AWS Systems Manager

SSM is the AWS-native producer. **It is a reference, not a requirement** — and
note most enterprises manage laptops with Intune or Jamf rather than SSM, which
needs hybrid activation for non-EC2 nodes.

### The constraint that shapes everything

**SSM Inventory is metadata-only.** The documentation is explicit: *"Inventory
doesn't access proprietary information or data."* So `aws:file` proves a config
file exists, its size, and when it changed — it **cannot** read which MCP servers
are inside it.

That forces two stages, which is the right shape anyway:

**Stage 1 — cheap change detection.** `aws:file` inventory over the `.quickwork`
directory. Catches "config changed on 240 devices this week" at near-zero cost.

```json
[{"Path": "%USERPROFILE%\\.quickwork", "Pattern": ["*.json"], "Recursive": true}]
```

**Stage 2 — contents.** A custom-inventory association: a script parses the
config and writes a JSON file that SSM Agent collects. Plugin order is preserved
*within a document*, so put the script before collection in the same document:

```json
{
  "schemaVersion": "2.2",
  "description": "Collect agentic-tool config, then run inventory.",
  "mainSteps": [
    { "action": "aws:runPowerShellScript", "name": "collectAgenticConfig",
      "inputs": { "runCommand": ["{{ commands }}"] } },
    { "action": "aws:softwareInventory", "name": "gatherInventory",
      "inputs": { "applications": "Enabled", "files": "{{ files }}",
                  "customInventory": "Enabled" } }
  ]
}
```

### Traps that will bite you

These are all documented behaviours, and each one fails quietly:

- **One inventory association per node.** Assign two or more and **none** run —
  no data, no obvious error. If SSM already does patch inventory, **extend that
  association**; do not add a second.
- **`aws:softwareInventory` cannot be invoked via Run Command.** Only via
  `ssm-associate`. It returns an explicit error otherwise.
- **Caps:** metadata for a maximum of **500 files** across all paths, and a
  maximum of **5,000 directories** scanned. Use `DirScanLimit` to bound host
  impact.
- **Custom inventory accepts strings only.** Cast numbers or the entry is
  rejected.
- **Windows needs PowerShell 3.0+**, and `%PROGRAMFILES%`-style variables work
  only when they map to a **single** path (`%PATH%` throws).
- **Aggregation** across accounts and Regions goes via S3 + Athena, which is how
  this reaches AVA.

### Other producers

| Tool | Approach |
|---|---|
| **Intune** | Proactive remediation / custom compliance script; device inventory for the app record. |
| **Jamf** | Extension Attribute reading the config; Smart Group on the result. |
| **EDR** (CrowdStrike, Defender) | Real-time process telemetry — the **best** `local_exec` signal, since it sees the MCP child process actually spawn. |

EDR deserves emphasis: it is the only channel that observes a local MCP server
*being executed* rather than merely *being configured*. Configuration is
intent; process telemetry is fact.

---

## 5. Cloud-side complement for AWS-native tools

For Amazon Quick, add cloud truth alongside the endpoint signal. Post these as
`collectors: ["cloudtrail"]`.

- **Event source is `quicksight.amazonaws.com`.** Management events are logged
  automatically. Event names follow the feature (`CreateFlow`, `UpdateAgent`);
  discover the full set by querying the source and inspecting `eventName`.
- **Data events are OFF by default** and carry the action-level truth. Enable via
  advanced event selectors on `AWS::Quicksight::ActionConnector` (emits
  `InvokeAction`), `AWS::QuickSight::Flow`, `AWS::QuickSight::FlowSession`, and —
  where the Region supports them — `AWS::Quicksight::Companion`,
  `AWS::Quicksight::CompanionAccess`, `AWS::QuickSight::Namespace`.

### Three traps that produce wrong governance data

1. **`readOnly` is always `false` on `InvokeAction`** — even for read-only
   actions such as listing emails. Risk-scoring on `readOnly` marks every mailbox
   read as a write. **Filter on `actionId` instead.**
2. **`InvokeAction` omits the action's input parameters** (email recipient,
   subject, body) **and the approval decision**. Conversation content is in
   CloudWatch vended logs — a separate source. An "audit trail" built only on
   CloudTrail looks complete and is not.
3. **Legacy-provisioned users log as `userIdentity: unknown`.** Only IAM Identity
   Center users carry `onBehalfOf` detail. Map those records to
   `identity_confidence: "unattributable"` — do **not** guess a user. This is
   also the strongest argument for federating the tenant.

Two more: data-event **resource-type support varies by Region** (a
`put-event-selectors` call including an unsupported type errors, so build one
call containing only supported types), and the **casing of `Quicksight` vs
`QuickSight` intentionally differs per resource type** — use it exactly as
documented.

### Network egress, when you have no endpoint agent

Proxy or DNS evidence proves usage on an unmanaged device. Quick desktop's
required domains include the console (`*.quicksight.aws.amazon.com`), the data
plane (`*.dp.appintegrations.*.prod.plato.ai.aws.dev`) and the enterprise gateway
(`*.desktop.enterprise.quick.aws.dev`). Post these as
`collectors: ["network_egress"]` with `managed: false`.

---

## 5b. Enabling Quick cloud-side collection (deployment steps)

AVA reads Quick's cloud side with `QuickCloudTrailCollector`
(`backend/src/services/govern_euc_quick.py`). It runs as a fourth EUC channel alongside
the CloudWatch-agent digest, SSM Inventory and the ingest table.

**The one fact that shapes all of this:** `cloudtrail:LookupEvents` returns **management
events only**. Data events are categorically absent from it. So Quick's cloud side is two
channels with very different setup costs.

### Channel A — management events. Zero setup.

Already working the moment AVA has credentials. CloudTrail Event history is always on and
retains 90 days, so these need no trail, no selectors and no spend:

| Event | Capability inferred |
|---|---|
| `CreateFlow`, `UpdateFlow`, `CreateAgent`, `UpdateAgent` | `automation_authoring` |
| `UpdateDashboardAccess`, `UpdateAnalysisAccess`, `UpdateDatasetAccess` | `agent_publishing` |
| `CreateDataSource`, `UpdateDataSource`, `Querydatabase` | `data_source_binding` |

`agent_publishing` is worth calling out: the **device** collector deliberately never emits
it, because sharing state is server-side and inferring it from "an agent exists on this
laptop" would invent a blast-radius finding. This channel is where it becomes observable
honestly.

Required IAM on AVA's role:

```
cloudtrail:LookupEvents        (Resource: *  — LookupEvents is not resource-scopable)
cloudtrail:DescribeTrails
cloudtrail:GetEventSelectors
```

**Region matters, and the four EUC channels do not all live in the same tier.** The
CloudTrail collector reads `GOVERN_AWS_REGION` (tier 2 — where the customer's Quick tenant
lives), *not* the control-plane region. Pointing `LookupEvents` at the wrong region does
not raise; it silently returns another region's empty history. This repo has already
shipped one incident from exactly that conflation.

**Corrected 2026-12-08: this paragraph said the digest log group "is in the CONTROL-PLANE
region" and that "the resolved tiers on this deployment are `AWS_REGION=us-east-2` (tier 1)
and `GOVERN_AWS_REGION=us-east-1` (tier 2)".** The measurement survives; the tier labels do
not. **The deployed control plane reads `AWS_REGION=us-east-1`** — measured 2026-12-07 from
task definition `ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set
`AWS_REGION=us-east-1` and `AWS_DEFAULT_REGION=us-east-1`), second-hand here and **not
independently re-verified**. `us-east-2` is the **local-compose** region, pinned in
`docker-compose.override.yaml`. `GOVERN_AWS_REGION=us-east-1` (tier 2) is unchanged and
correct.

So the digest group sits in the region the **local** stack resolves, not the deployed
control plane's. Measured 2026-10-26 and unchanged: `/ava/govern/euc/agent-digest` exists in
`us-east-2` (90-day retention) and `describe-log-streams` against `us-east-1` returns
`ResourceNotFoundException` — which reads as "the collector was never deployed" rather than
"wrong region", and is now the *expected* answer from the deployed control plane's own
region. Confirm which region you are in, and which stack you are asking about, before
concluding a channel is empty. The two commands below report the **local compose** stack
(where tier 1 is `us-east-2`); for the deployed stack, read the task definition:

```bash
docker compose config | grep -E 'AWS_REGION|GOVERN_AWS_REGION'   # what the container is GIVEN
docker compose logs backend | grep REGION-TIER                   # what the process RESOLVED
```

Use both. Compose precedence is **shell environment > `.env`**, so an exported `AWS_REGION`
beats the file with nothing visibly wrong in the file, and `docker compose config` is the
only honest statement of what a container receives.

### Channel B — connector actions (`InvokeAction`). Needs enabling, and is OFF by default.

`InvokeAction` is the **only** record that a connector actually ran, and therefore the only
proof of `mail_send` or `saas_connector` *use*. It is a **data event**, so no amount of
reading Channel A will surface it.

**Step 1 — turn the selectors on.** One `put-event-selectors` call containing only the
resource types your Region supports (an unsupported type makes the whole call fail):

```bash
aws cloudtrail put-event-selectors \
  --trail-name <your-trail> \
  --region <govern-region> \
  --advanced-event-selectors '[
    { "Name": "All management events",
      "FieldSelectors": [ { "Field": "eventCategory", "Equals": ["Management"] } ] },
    { "Name": "Quick connector data events",
      "FieldSelectors": [
        { "Field": "eventCategory", "Equals": ["Data"] },
        { "Field": "resources.type", "Equals": ["AWS::Quicksight::ActionConnector"] } ] },
    { "Name": "Quick flow data events",
      "FieldSelectors": [
        { "Field": "eventCategory", "Equals": ["Data"] },
        { "Field": "resources.type", "Equals": ["AWS::QuickSight::Flow"] } ] }
  ]'
```

> **Casing is load-bearing and inconsistent on purpose.** `AWS::Quicksight::ActionConnector`
> but `AWS::QuickSight::Flow`. That is how AWS documents them, and `put-event-selectors`
> errors on the wrong form. Copy them exactly.

**Step 2 — give the events a readable destination.** Data events never appear in
`LookupEvents`, so they must be read from where the trail writes them. Ship the trail to
**CloudWatch Logs** and AVA can read it with Logs Insights — the same mechanism the device
digest already uses, so no new machinery. The alternative is S3 + Athena.

**Step 3 — confirm AVA sees the configuration.** The collector probes this itself and says
so in its prose. Check the EUC response:

```bash
curl -s -m 120 http://127.0.0.1:8000/api/v1/govern/euc/inventory \
  | python -c "import sys,json,re; n=json.load(sys.stdin).get('note') or ''; m=re.search(r'cloudtrail: ([^;]+)', n); print(m.group(1) if m else 'NO cloudtrail segment in note')"
```

Three changes from the earlier one-liner, all of which have bitten: the `-m 120` matters
because this endpoint fans out over four channels and is slow on a cold cache (a short
default timeout returns nothing and reads as a dead backend); `127.0.0.1` rather than
`localhost` avoids the IPv4/IPv6 ambiguity; and the match is now guarded, because an
unguarded `re.search(...).group(1)` raises `AttributeError` when the segment is absent —
a traceback where you wanted an answer.

Run 2026-10-26 against the live backend, this prints:

```
No Quick management events in the window. Checked 10 candidate event names on the EventName axis
```

Before Step 1 the full note also reports *"No trail captures Quick data events … absence of
auditing, not absence of the action."* After Step 1 it names the trail. **That distinction
is the point of the probe** — "no connector action happened" and "you never turned on the
recording" are opposite conclusions, and only the first is a finding about your estate.

The same note reports all four channels, which is the quickest way to see where you stand.
Verbatim on 2026-10-26, abbreviated: `cloudwatch_logs:` the digest group exists but holds no
events in the window; `ssm_inventory:` inventory type `Custom:AvaEucAgents` is not
registered, "an unconfigured collector, not a clean fleet"; `manual:` the ingest table does
not exist; `cloudtrail:` as above. Top-level `live: false`, `source: no-collector-data`.
**That is the honest zero state** — nothing is reporting yet, and the note says so channel
by channel rather than rendering an empty fleet as a clean one.

### Three traps that silently produce wrong governance data

1. **`readOnly` is always `false` on `InvokeAction`** — even for read-only actions like
   listing emails. Risk-scoring on `readOnly` marks every mailbox read as a write. Filter on
   `actionId` instead.
2. **`InvokeAction` omits the action's input parameters and the approval decision.**
   Conversation content lives in CloudWatch vended logs — a separate source. An audit trail
   built only on CloudTrail looks complete and is not.
3. **Legacy Quick-provisioned users log as `userIdentity.type: Unknown`.** Only IAM Identity
   Center users carry `onBehalfOf`. AVA maps the former to
   `identity_confidence: unattributable` and keeps those records separate rather than
   back-filling a name from `Username` — federating the tenant is the real fix.

### Centralising across accounts

Quick tenants in other accounts are reached the same way the digest is: CloudWatch
cross-account observability (an OAM sink in the monitoring account, links from each source
account). Note that cross-account `logs:StartQuery` requires `Resource: "*"` — scoping it to
a log-group ARN is explicitly unsupported and fails.

### What this still cannot reach

Third-party SaaS connector actions — Slack, Outlook, Gmail — execute SaaS-side over OAuth.
**No AWS-native signal observes them**, not this collector and not the device digest. That
gap stays in AVA's coverage blind spots verbatim, and closing it needs each provider's own
audit API, which is a per-tenant integration the customer owns.

## 6. Enforcement, honestly

Detection and enforcement are different budgets, and only some of this is
enforceable:

| Surface | Lever |
|---|---|
| Quick cloud features | **Custom permissions profiles** at account, role and user level — restrict Chat agent, Create chat agents, Actions, Spaces, Knowledge bases, Flows. |
| Remote MCP connectors | Per-connector permissions: Create/Update action, Share action, Use action (Enterprise subscription). |
| **Local MCP / local exec** | **No documented admin API.** Detection plus policy only. |

The practical strategy follows from that last row: **steer users to
admin-managed remote MCP, and treat local stdio MCP as the exception you
detect.** Pair it with MDM application-control if you need a hard block.

---

## 7. What this still cannot see

State these in your own reporting; AVA prints its `blind_spots` verbatim for the
same reason.

- **Third-party SaaS connector actions** execute outside AWS. Only the SaaS
  provider's own audit API sees them.
- **Unmanaged devices** yield no permission state. Their grants are assumptions.
- **Conversation content** is server-side or in CloudWatch vended logs, never in
  the endpoint config.
- **Configuration is not use.** A configured MCP server may never have run.
  `last_exercised` is `null`, not zero — only EDR-class process telemetry closes
  this gap.
- **"Clear all data"** on the desktop app is irreversible and removes local
  config, so a device can legitimately go dark between collections.

---

## Related

- `scripts/euc-collector/` — **the shipped device-side collector and its deployment
  guide.** The reference implementation of §2's collection contract: the macOS/Linux and
  Windows collector scripts, the CloudWatch agent configs that transport the digest, the
  schedulers, and least-privilege IAM/KMS policies. Start at its `README.md`.
- `docs/ava-govern-iam-permissions.md` — IAM permissions AVA needs
- `/govern/developer-ai` — agentic **coding** tooling, detected from Bedrock CloudTrail
- `/govern/shadow-ai` — where **unsanctioned** discoveries surface
- `src/models/govern_euc.py` — the record contract, with rationale

# EUC endpoint collector — deployment and least-privilege IAM

Deploys the device-side collector that feeds AVA's **Govern → Citizen Developer AI**
surface (`/govern/euc` → `/govern/operations?tab=agentic-endpoints`) with real
telemetry about agentic AI tooling on employee workstations — Amazon Quick on
desktop and its kin.

The split that governs everything below: **the collector is the redactor, the
CloudWatch agent is only the transport.** A scheduled script inspects on-device
config, redacts, and appends **one JSON line per tool per run** to a digest file.
The agent tails that file and ships whole lines. The AVA backend reads the log
group with Logs Insights.

**Neither collector nor scheduler calls an AWS API, with one stated exception.** No
credential is read, no endpoint is contacted, and nothing is sent anywhere except by
appending to a local file. The exception is the endpoint id: `collect-euc-digest.sh` tries
the SSM registration file (`/var/lib/amazon/ssm/registration`) first precisely so it does not
have to, but if that file is unreadable it falls back to `ssm-cli get-instance-information`,
and on EC2 `ssm-cli` resolves the `i-…` id from **IMDS internally**. So the accurate claim is
*this code makes no network call*, not *no link-local call happens in any child process*. The
comment above that fallback in the collector says the same thing.

| File | What it is |
|---|---|
| `README.md` | This file. Deployment, IAM rationale, verification. |
| `collect-euc-digest.sh` | macOS + Linux collector. POSIX `sh`, runs under bash 3.2 and dash. |
| `collect-euc-digest.ps1` | Windows collector. PowerShell 5.1. |
| `schedule-unix.sh` | Registers the macOS LaunchAgent / Linux user timer or cron entry. |
| `schedule-windows.ps1` | Registers the Windows Scheduled Task; stages the agent config. |
| `cloudwatch-agent-config-unix.json` | **The Unix config to ship.** Its three `file_path` entries are exactly what `collect-euc-digest.sh` writes, and it carries the redaction `filters`. |
| `cloudwatch-agent-config-windows.json` | **The Windows config to ship.** `file_path` matches `collect-euc-digest.ps1`'s default digest, with the same `filters`. |
| `iam-device-policy.json` | Attach to the **SSM hybrid-activation service role**. |
| `iam-hybrid-activation-trust-policy.json` | The **trust policy** for that role (`--assume-role-policy-document`). |
| `iam-backend-read-policy.json` | Attach to the **AVA backend** role. |
| `kms-key-policy.json` | Key policy for the log group's CMK. Without the second statement every `PutLogEvents` fails. |

> ### Check the paths line up, then settle two open items
>
> Collector, scheduler and agent config agree on every digest path. Verify rather than
> assume, because a mismatch here presents as *"the device reports nothing"* rather
> than as an error:
>
> | | Collector | Digest path it writes | Agent config whose `file_path` matches |
> |---|---|---|---|
> | Unix | `collect-euc-digest.sh` | `/var/log/ava/euc-agent-digest.log`, or a per-user fallback | `cloudwatch-agent-config-unix.json` — all three paths |
> | Windows | `collect-euc-digest.ps1` | `C:\ProgramData\AVA\euc-agent-digest.log` | `cloudwatch-agent-config-windows.json` |
>
> Both schedulers default to the collector shipped beside them — `schedule-unix.sh` to
> `collect-euc-digest.sh` writing `/var/log/ava/euc-agent-digest.log`,
> `schedule-windows.ps1` to `collect-euc-digest.ps1` writing
> `C:\ProgramData\AVA\euc-agent-digest.log` — so **neither needs a path flag**, and
> `--install-agent-config` / `-InstallAgentConfig` installs the config that matches,
> `filters` included. Install one by hand instead and every `collect_list` entry must
> carry its own `filters` array — an entry without one ships that path's lines unfiltered
> ([§6](#the-agent-side-filters-are-defence-in-depth-and-they-fail-closed)).
>
> Both of the config-level tensions that used to be listed here are now closed in the
> shipped files, and each closure moves a prerequisite onto you:
>
> - **`retention_in_days` is gone from both configs**, because applying it needs
>   `logs:PutRetentionPolicy`, which `iam-device-policy.json` deliberately does not grant.
>   **Set retention once, centrally, on the log group** ([§2](#2-prerequisites)) — otherwise
>   the digest group never expires. Rationale in
>   [§6](#6-the-cloudwatch-agent-config-and-why-it-belongs-in-parameter-store).
> - **`log_stream_name` is `{local_hostname}`**, the one placeholder AWS documents as
>   resolving off EC2; `{instance_id}` and `{hostname}` both come from EC2 instance
>   metadata, which a workstation does not have. Streams are therefore per device, and the
>   hostname is in the stream name as well as the record — see the same section if policy
>   forbids that.

**IAM policy JSON carries no comments**, because IAM rejects unknown top-level
members. The rationale lives in [§8](#8-the-iam-policies-statement-by-statement),
and every statement carries a `Sid` that states its own intent.

---

## 1. Read this first: the credential trap

The documented path for running the CloudWatch agent on a machine that is not an
EC2 instance is to **create an IAM user, generate a long-term access key, and write
it to a file on the machine**. The agent reads it from an `[AmazonCloudWatchAgent]`
profile in the shared credentials file — an `aws_access_key_id` /
`aws_secret_access_key` pair at rest on local disk, with no expiry. AWS's own
prerequisites page flags it: *"This scenario requires IAM users with programmatic
access and long-term credentials, which presents a security risk."*

On one bastion host that is a manageable risk. **On several thousand employee
laptops it is a worse exposure than the risk this surface exists to govern.** The
whole point of the EUC surface is to find local agentic tooling that can read
granted folders and execute local processes with injected environment variables.
Handing every one of those laptops a non-expiring AWS credential — readable by
anything running as that user, and by the very local MCP servers being inventoried
— converts a visibility control into a fleet-wide credential-sprawl incident.
Rotation is also impossible in practice: you cannot re-key 10,000 laptops.

**Do not use the static-key path. Use SSM hybrid activation.**

```
  1.  Create an IAM service role for hybrid activations, trusted by ssm.amazonaws.com
        └── AmazonSSMManagedInstanceCore  (AWS managed — the SSM plumbing)
        └── iam-device-policy.json        (this directory — the three logs actions)
  2.  Create a hybrid activation  →  activation code + activation id
  3.  Register the laptop          →  amazon-ssm-agent -register …   →  node id mi-…
  4.  Install the CloudWatch agent →  Run Command: AWS-ConfigureAWSPackage
                                      (Action=Install, Name=AmazonCloudWatchAgent)
  5.  Configure and start it       →  Run Command: AmazonCloudWatch-ManageAgent
                                      (Action=configure, Mode=onPremise,
                                       Optional Configuration Source=ssm)
  6.  Point the agent at SSM's credentials in common-config.toml
```

Step 6 is the one everybody skips, and skipping it silently leaves you on the
static-key path. SSM Agent vends **temporary credentials for the hybrid role and
refreshes them every 30 minutes**; the CloudWatch agent only picks them up if
`common-config.toml` names the file SSM writes:

| | `common-config.toml` | `shared_credential_file` |
|---|---|---|
| Linux / macOS | `/opt/aws/amazon-cloudwatch-agent/etc/common-config.toml` | `/root/.aws/credentials` |
| Windows | `%PROGRAMDATA%\Amazon\AmazonCloudWatchAgent\common-config.toml` | `C:\Windows\System32\config\systemprofile\.aws\credentials` |

```toml
[credentials]
  shared_credential_profile = "default"
  shared_credential_file = "/root/.aws/credentials"
```

Two consequences of that file, both of which fail quietly:

- **The Region comes from the `config` file beside it**, not from the agent JSON.
  Set `region = us-east-1` in `/root/.aws/config` (or the Windows equivalent) or
  the agent has credentials and nowhere to send data.
- **Linux only:** the CloudWatch agent runs as `root` by default. If you set
  `run_as_user` to a non-privileged account, that account needs read access to the
  credentials file. On Windows both agents run as `SYSTEM`, so there is nothing to
  do — but **set the CloudWatch Agent service startup type to
  `Automatic (Delayed Start)`** so it starts *after* SSM Agent has written the
  credentials. Otherwise the agent starts, finds no credentials, and the first
  digest lines are dropped.

### If you already run Intune, Jamf or an EDR

Then you almost certainly should not deploy SSM to laptops at all. AVA does not
require a specific producer — see [§7](#7-the-other-two-channels). Run the same
collector from your existing management tool and write the result to the ingest
table, or post it to `/api/v1/govern/euc/ingest` first to check your producer.
The **record shape** is the same on every channel; the two ingest routes are not
interchangeable, and the exact differences are in
[§12](#the-two-differences-between-the-digest-and-post-ingest) — `POST /ingest`
validates and scores a batch but **does not persist it**, and it requires one
field the digest line does not carry. SSM is the AWS-native reference, not a
requirement, and it has no macOS hybrid build at all
([§4](#4-deploy--macos)).

---

## 2. Prerequisites

Once, centrally, before touching a laptop:

> ### Settle the Region first. `us-east-1` below is a PLACEHOLDER, not a recommendation.
>
> Every `--region us-east-1` in this section, and the `111122223333` account id and the
> `logs.us-east-1.amazonaws.com` service principal in the four shipped JSON policies, are
> placeholders you must replace. **The Region that is correct is the one in `AWS_REGION`
> (tier 1)** — see (**b**) below, and §8 for what goes wrong if the policies and the
> backend disagree.
>
> **Corrected 2026-12-08: this said `AWS_REGION` "is `us-east-2` in the demo account", and
> that the `us-east-1` commands below would create "a second group in us-east-1 that
> nothing ever reads".** Both halves were false of the DEPLOYED control plane, which reads
> **us-east-1** — measured 2026-12-07 from task definition `ava-cp-dev-110193-task:28` (all
> 4 running tasks on that revision set `AWS_REGION=us-east-1` and
> `AWS_DEFAULT_REGION=us-east-1`); not independently re-verified here. Both Terraform roots
> also default `aws_region` to us-east-1 (`infrastructure/variables.tf:4`,
> `infrastructure/environments/dev/variables.tf:59`, read 2026-12-08). `us-east-2` is the
> LOCAL-COMPOSE region only, pinned in `docker-compose.override.yaml` — so it is the right
> answer for a local stack and the wrong one for the deployment.
>
> **The consequence inverts, and that is the live gap here.** The measurement below stands
> as taken: the live group in this account is `/ava/govern/euc/agent-digest` **in us-east-2**
> (confirmed 2026-10-26; the same prefix query returned `[]` in us-east-1). Against a
> deployed backend resolving `AWS_REGION=us-east-1`, *that* is now the group nothing reads,
> and the `--region us-east-1` commands below are the ones that match the deployment. Decide
> the Region against the environment you are actually wiring — local stack or deployment —
> then substitute it everywhere.

**a. Create the log group yourself.** Do not let devices create it.

```bash
# Git Bash: without this, the leading /ava/... is rewritten to a Windows filesystem path
# on the way to the CLI and the API returns a misleading AccessDeniedException about a
# path you never named. Set it before any `aws logs` call in this file.
export MSYS_NO_PATHCONV=1

# Substitute YOUR control-plane Region for us-east-1 in all three commands.
aws logs create-log-group \
  --log-group-name /ava/govern/euc/agent-digest \
  --region us-east-1
aws logs put-retention-policy \
  --log-group-name /ava/govern/euc/agent-digest \
  --retention-in-days 90 --region us-east-1
aws logs associate-kms-key \
  --log-group-name /ava/govern/euc/agent-digest \
  --kms-key-id arn:aws:kms:us-east-1:111122223333:key/<key-id> \
  --region us-east-1
```

> **The third command has not been run in this account.** Measured 2026-10-26: the live
> group has `retentionInDays: 90` and **no `kmsKeyId`**. So the CMK guidance immediately
> below is currently guidance only, and the gap has to be closed before the first real
> device registers, because `associate-kms-key` re-encrypts nothing already stored. Recorded
> with its date in [`CLOUDWATCH-SETUP-STATE.md`](CLOUDWATCH-SETUP-STATE.md).

A device-created log group defaults to **Never expire** and no CMK. Creating it
centrally means retention and encryption are settled *before* the first byte of
device data lands, and it is why `logs:CreateLogGroup` and
`logs:PutRetentionPolicy` are absent from the device policy
([§8](#8-the-iam-policies-statement-by-statement)).

**The CMK is not optional here, and the third command is the one people drop.**
Retention without encryption is half the control: this group holds directory
principals, hostnames, MCP server command lines and granted-folder counts for the
whole fleet, and — on the day a collector regresses — whatever the collector got
wrong. `associate-kms-key` is a separate API call; `create-log-group` accepts
`--kms-key-id` too, but only at creation, so a group already created without one
must be fixed with `associate-kms-key` (it re-encrypts nothing already stored —
another reason to do this before the first device is registered). The key policy
must allow `logs.us-east-1.amazonaws.com` `kms:Encrypt*`, `kms:Decrypt*`,
`kms:ReEncrypt*`, `kms:GenerateDataKey*` and `kms:Describe*`, conditioned on
`kms:EncryptionContext:aws:logs:arn` for this log group ARN. Neither IAM policy in
this directory needs a `kms:` statement for it: devices encrypt through the service
and the backend decrypts through the service, both server-side via that key policy
([§8](#8-the-iam-policies-statement-by-statement)). A CMK whose key policy omits
the logs service principal makes `associate-kms-key` fail, or makes every
subsequent `PutLogEvents` fail — verify with one device before the fleet.

**`kms-key-policy.json` in this directory is that key policy**, so it does not have to be
written from the prose above. It carries two statements and both are load-bearing: the
account-root `kms:*` statement (drop it and the key becomes unmanageable, including by you),
and the `logs.us-east-1.amazonaws.com` statement scoped by
`kms:EncryptionContext:aws:logs:arn` to this one log group. Replace the account id and the
Region — **the Region appears inside the service principal itself**
(`logs.<region>.amazonaws.com`), which is the copy-paste this file exists to survive, and a
Region mismatch there denies every write with no hint that the key is the cause.

```bash
aws kms create-key --description "AVA Govern EUC agent digest" \
  --policy file://kms-key-policy.json --region us-east-1
```

> Git Bash mangles `/ava/...` into a Windows path on the way to the AWS CLI. Prefix
> these commands with `MSYS_NO_PATHCONV=1` when running them from Git Bash, or the
> API returns a misleading `AccessDeniedException` about a path you never named.

**b. Region: it must be the control-plane Region (tier 1).** The backend builds all three
collectors from `settings.AWS_REGION` — AVA's own Region — **not** `GOVERN_AWS_REGION`.
Re-verified 2026-10-26 in `backend/src/services/govern_euc_service.py`: line 154 resolves
`self.region` from `AWS_REGION` (falling back to the literal `us-east-2` only if it is
unset), lines 193-195 build `CloudWatchLogsCollector`, `SsmInventoryCollector` and
`DynamoDbCollector` with `self.region`, and the governed-fleet Region is read separately
into `self.govern_region` at line 166 where **no collector uses it**. The log group, the
SSM inventory and the ingest table all have to live in the tier-1 Region.

Getting this wrong cannot raise: a per-region AWS call against the wrong Region succeeds
and returns that Region's empty inventory, so the surface reports "log group does not
exist" or `no-collector-data` rather than an error. Compose precedence is **shell
environment > `.env`**, so an exported `AWS_REGION` silently wins with nothing visibly
wrong in the file:

```bash
docker compose config | grep -E 'AWS_REGION|GOVERN_AWS_REGION'
docker compose logs backend | grep REGION-TIER
```

Setting `REGION_TIERS_EXPECTED=control=<region>,governed=<region>` makes the backend assert
the pair at startup and **refuse to start** on a mismatch, which is strictly better than
discovering it from an empty panel.

**c. The names are currently fixed in code.** `GovernEucService` reads
`euc_digest_log_group`, `euc_ssm_inventory_type` and `euc_agents_table_name` off
`settings` through a `getattr(settings, name, "") or fallback` helper
(`govern_euc_service.py:150`), but **none of those fields are declared in
`core/config.py`** — re-verified 2026-10-26, a grep for all three returns nothing — so
every lookup falls through to its hard-coded default:

| Channel | Value the backend will look for |
|---|---|
| CloudWatch Logs | `/ava/govern/euc/agent-digest` |
| SSM custom inventory | `Custom:AvaEucAgents` |
| DynamoDB ingest table | `fsi-control-plane-euc-agents` |

Use exactly those. To make them configurable, add the fields to `core/config.py`
first — setting the environment variables alone changes nothing.

**d. Create the hybrid activation service role** and attach both
`AmazonSSMManagedInstanceCore` and `iam-device-policy.json` (as a customer-managed
policy). Replace the placeholder account id `111122223333` and Region `us-east-1`
in the policy with your own first.

The trust policy is `iam-hybrid-activation-trust-policy.json`: `ssm.amazonaws.com` with
`sts:AssumeRole`, bounded by `aws:SourceAccount` and `aws:SourceArn`
(`arn:aws:ssm:<region>:<account>:*`). Those two conditions are confused-deputy protection —
without them the role trusts the SSM service on behalf of *any* account, which matters more
here than usual because this role's whole purpose is to be handed out to unmanaged laptops.
Replace both placeholders; the ARN must name the Region where you create the activation.

```bash
aws iam create-role --role-name AvaEucHybridActivationRole \
  --assume-role-policy-document file://iam-hybrid-activation-trust-policy.json
aws iam attach-role-policy --role-name AvaEucHybridActivationRole \
  --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
# then attach iam-device-policy.json as a customer-managed policy
```

> **Do not attach `CloudWatchAgentServerPolicy`.** It grants the `logs:*` write
> actions on `Resource: "*"`, plus `cloudwatch:PutMetricData`, five `xray:*`
> actions and `ec2:DescribeVolumes` / `ec2:DescribeTags` — none of which a digest
> tailer uses, and all of which a laptop should not hold.

**e. Settle the network path before the first device — this is the most likely day-one
blocker on a corporate laptop, and it fails silently.** Every step above assumes the laptop
can reach AWS. On a managed estate it usually cannot, not directly:

| Needs to reach | Used by |
|---|---|
| `ssm.<region>.amazonaws.com`, `ssmmessages.<region>.amazonaws.com`, `ec2messages.<region>.amazonaws.com` | SSM Agent — registration, Run Command, credential refresh |
| `logs.<region>.amazonaws.com` | CloudWatch agent — `PutLogEvents` |

Three things to check, in this order:

1. **Egress allowlist.** A proxy or firewall that permits only an approved domain list blocks
   all four. Get them allowlisted for the Region you settled in (**b**) — not `us-east-1` by
   reflex.
2. **Configure the proxy in `common-config.toml`, not as an environment variable.** The
   CloudWatch agent's own `common-config.toml` — the same file you already have to edit for
   credentials, [§1](#1-read-this-first-the-credential-trap) step 6 — carries a `[proxy]`
   section next to `[credentials]`, all lines commented out by default:

   ```toml
   [proxy]
     http_proxy  = "{http_url}"
     https_proxy = "{https_url}"
     no_proxy    = "{domain}"
   ```

   AWS documents that the agent falls back to the system-wide `HTTP_PROXY`/`HTTPS_PROXY`/
   `NO_PROXY` variables when the section is absent, **and that the system-wide variables are
   not accessible when the agent is driven by `ssm run-command`** — which is exactly how
   [§3](#3-deploy--windows) step 3 configures and restarts it. So a machine environment
   variable that works when you test by hand stops working from Run Command. Set the section.
   SSM Agent is configured separately, through its own service environment (a systemd
   drop-in, a Windows machine variable, a launchd plist); configuring one agent and not the
   other produces the confusing state where the node is green in Fleet Manager and the log
   group stays empty.
3. **TLS inspection.** If the proxy re-signs TLS, both agents reject the substituted
   certificate unless they trust the inspecting CA. Put the corporate root in the OS trust
   store, and set `AWS_CA_BUNDLE` to a PEM containing it in the agent's service environment
   if that is not enough. (Some agent builds also expose an `[ssl] ca_bundle_path` field in
   `common-config.toml`; that field is **not** in the on-premises install reference this
   section was written from, so check your own file rather than taking it from here.) The
   symptom is an `x509: certificate signed by unknown authority` line in
   `amazon-cloudwatch-agent.log` and nothing at all in the log group.

None of this surfaces in AVA. A device blocked at the proxy is indistinguishable from a
device with no agentic tooling — `GET /inventory` reports `live=false`,
`source=no-collector-data`, which reads as *"collection is wired and your fleet is clean"*.
Prove one device end to end through [§10](#10-verification) **before** the fleet rollout,
and do it from a laptop on the corporate network rather than from a VPN-exempt admin host.

---

## 3. Deploy — Windows

> ### Two lockdowns to check on the image before you deploy
>
> **`-ExecutionPolicy Bypass` does not work when execution policy is set by Group Policy.**
> Every invocation in this section, and the Scheduled Task action `schedule-windows.ps1`
> registers, passes `-ExecutionPolicy Bypass`. That sets the **Process** scope, and
> PowerShell's precedence order is `MachinePolicy` → `UserPolicy` → `Process` →
> `CurrentUser` → `LocalMachine`: a GPO-set `AllSigned` or `Restricted` wins, and the flag is
> ignored. Run `Get-ExecutionPolicy -List` on a real corporate image before you plan a
> rollout. If a policy scope is set, the flag is not the answer — **sign both `.ps1` files
> with a code-signing certificate your estate trusts**, and deploy through your MDM. The
> failure is loud when you test by hand and silent from the task: the task exits non-zero
> every 15 minutes, the digest never grows, and AVA reports `no-collector-data`, which reads
> as a clean fleet.
>
> **Application control may put PowerShell into Constrained Language mode.** Under WDAC or
> AppLocker in enforced allowlist mode, PowerShell restricts .NET type access.
> `collect-euc-digest.ps1` uses `New-Object` and .NET types in ~39 places, including
> `New-Object Security.Principal.WindowsPrincipal` for its elevation check, and generic
> collection types. **Whether it runs under Constrained Language has not been tested** — it
> is not something this directory can claim either way. Check with
> `$ExecutionContext.SessionState.LanguageMode` on a representative image, and if it returns
> `ConstrainedLanguage`, smoke-test the collector there before the fleet rather than
> discovering it as fleet-wide silence.

**1. Register the laptop as a managed node.** In an elevated PowerShell:

```powershell
$code = "<activation-code>"; $id = "<activation-id>"
& 'C:\Program Files\Amazon\SSM\amazon-ssm-agent.exe' -register -code $code -id $id -region us-east-1
Restart-Service AmazonSSMAgent
```

Confirm it appears in Fleet Manager with an `mi-` node id. That id is the
recommended `endpoint_id` for the digest — on a hybrid node it is recorded in
`%PROGRAMDATA%\Amazon\SSM\InstanceData\registration`
(`/var/lib/amazon/ssm/registration` on Linux). Whatever the collector uses, it must
be **stable across runs**: the backend merges records on
`(endpoint_id, tool, principal)`, so an id that changes every run turns one laptop
into a new device every 15 minutes and inflates `endpoints_reporting` without bound.

**2. Deploy the whole directory machine-wide, then register the task.**

```powershell
$dest = 'C:\ProgramData\AVA\euc-collector'
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item .\* $dest -Force

powershell -ExecutionPolicy Bypass -File "$dest\schedule-windows.ps1" `
  -CollectorPath "$dest\collect-euc-digest.ps1" `
  -DigestDir 'C:\ProgramData\AVA' -DigestFileName 'euc-agent-digest.log' `
  -IntervalMinutes 15
```

`schedule-windows.ps1` already defaults to exactly those three paths, so the flags above
are explicit rather than required; pass them only when you deploy somewhere else. Add
`-InstallAgentConfig` to stage `cloudwatch-agent-config-windows.json` and hand it to the
agent in the same run — its `file_path` already reads
`C:\\ProgramData\\AVA\\euc-agent-digest.log`, the same path the collector's own header
block shows. Keep that file's `filters` array; it is the defence-in-depth layer
([§6](#6-the-cloudwatch-agent-config-and-why-it-belongs-in-parameter-store)).

`collect-euc-digest.ps1` also takes `-AllUsers` (inspect every profile, for a shared
workstation) and `-DryRun` (print the digest lines without appending — use this for the
first redaction review on a real device). It rotates at 1 MiB keeping 400 lines, and
exits `3` only when the digest file is unwritable; a device with no agentic tooling exits
`0`, because a clean device must not look like a broken scheduled task.

`schedule-windows.ps1` does scheduling only — no network calls, idempotent, safe to
re-run every MDM cycle. It refuses to register when the collector script is missing,
deliberately: a collector that exits 0 because no tool is installed is correct, and a
collector that is absent is a different fault that must not be papered over by a task
that fails quietly every 15 minutes.

The task name defaults to `\AVA\Govern-EUC-Collector` (`-TaskName`,
`-TaskPath`). `-Remove` unregisters the task and **leaves the digest in place on
purpose** — it is the only local copy of what was shipped, and the evidence you need if a
record is ever disputed.

`ProgramData` rather than a user profile is load-bearing for the task action, which must
not point into someone's home directory. It does **not** by itself make the digest
unreadable to the inventoried tool, and an earlier version of this section claimed it
did. Read the next paragraph before you deploy.

> ### Harden the digest ACL — this step is mandatory on Windows
>
> `collect-euc-digest.ps1` (`Initialize-DigestFile`) grants **`BUILTIN\Users` `Modify`,
> inherited to files**, on the digest directory when it first creates it elevated. The
> reason is real — the collector runs once per signed-in user on a shared workstation, and
> without the grant the second user's digest silently never lands — but the consequence is
> that on the shipped default every local user, and therefore **every local agentic tool
> and MCP server running as any local user**, can:
>
> - **read every other user's digest records** — directory principal, hostname, MCP server
>   command lines, environment variable names, granted-folder counts; and
> - **append arbitrary lines to the file the CloudWatch agent tails.** That is a write
>   primitive into the fleet's evidence log group held by every unprivileged process on the
>   box. A line crafted to contain `"tool":` passes the agent's `include` filter, so an
>   unprivileged local process can forge governance records, or plant another
>   application's secret in CloudWatch Logs under this device's stream. The agent-side
>   `exclude` filters ([§6](#6-the-cloudwatch-agent-config-and-why-it-belongs-in-parameter-store))
>   are shaped for a *collector bug*, not for a local adversary choosing their own payload.
> - It also voids the `-Remove` claim above that the digest is trustworthy dispute
>   evidence: a file every local user may modify proves nothing about what was shipped.
>
> Pick one before the first device, and verify:
>
> ```powershell
> # Single-user device (the common case): drop the Users grant entirely.
> icacls 'C:\ProgramData\AVA' /remove:g 'BUILTIN\Users'
> icacls 'C:\ProgramData\AVA' /inheritance:r `
>   /grant:r 'SYSTEM:(OI)(CI)F' 'BUILTIN\Administrators:(OI)(CI)F'
>
> # Shared workstation: keep per-user isolation instead of a shared file. Give each user
> # their own subdirectory and point the collector at it, then tail the glob from the
> # agent config (file_path 'C:\ProgramData\AVA\users\*\euc-agent-digest.log').
> icacls 'C:\ProgramData\AVA\users' /inheritance:r `
>   /grant:r 'SYSTEM:(OI)(CI)F' 'BUILTIN\Administrators:(OI)(CI)F' `
>   'CREATOR OWNER:(OI)(CI)F' 'BUILTIN\Users:(CI)AD'
> ```
>
> `BUILTIN\Users:(CI)AD` is append-directory-only: a user may create their own file and
> owns it, and `CREATOR OWNER` confines them to it. What must never survive is
> `BUILTIN\Users` holding read or write on *another* user's digest file.
>
> Verify with `icacls 'C:\ProgramData\AVA\euc-agent-digest.log'` and confirm no
> `BUILTIN\Users` entry with `(R)`, `(W)`, `(M)` or `(F)`. The CloudWatch agent runs as
> `SYSTEM`, so none of this affects shipping. The equivalent hole does not exist on Unix:
> `collect-euc-digest.sh` sets `umask 077`, so its digest and per-user fallback
> directories are owner-only, and the root-owned `/var/log/ava` is `0755` with `0600`
> files inside.

> If your image relocates `ProgramData`, edit `file_path` in
> `cloudwatch-agent-config-windows.json` to match. `file_path` does not expand
> environment variables, so a relocated image tails nothing and says nothing.
> `schedule-windows.ps1` warns about this; heed the warning.

**3. Install and configure the CloudWatch agent via Run Command** (from your admin
workstation, not the laptop):

```bash
aws ssm send-command --document-name AWS-ConfigureAWSPackage \
  --targets Key=tag:AvaEucCollector,Values=true \
  --parameters 'action=Install,name=AmazonCloudWatchAgent' --region us-east-1

aws ssm send-command --document-name AmazonCloudWatch-ManageAgent \
  --targets Key=tag:AvaEucCollector,Values=true \
  --parameters 'action=configure,mode=onPremise,optionalConfigurationSource=ssm,optionalConfigurationLocation=AmazonCloudWatch-ava-euc-windows,optionalRestart=yes' \
  --region us-east-1
```

**4. Point the agent at SSM's temporary credentials** —
[§1](#1-read-this-first-the-credential-trap) step 6 — and set the service to
`Automatic (Delayed Start)`.

---

## 4. Deploy — macOS

macOS is where this gets least pleasant, and it is worth being blunt about why:
**SSM Agent has no macOS build for hybrid activation.** On a Mac fleet, run
`collect-euc-digest.sh` from **Jamf** (an Extension Attribute or a policy script) and
write the result to the **ingest table** from a Jamf webhook or a small Lambda
([§7](#7-the-other-two-channels)). That path needs no AWS credential on the device at
all, which is strictly better than anything below. Post to
`/api/v1/govern/euc/ingest` to *prove the producer* — it validates, scores and reports
`persisted: false` — but nothing you post there ever reaches the inventory
([§12](#the-two-differences-between-the-digest-and-post-ingest)).

If you are deploying to Macs you already manage with the CloudWatch agent, the same
rule applies: temporary credentials or nothing.

**1. Install and schedule with `schedule-unix.sh`**, as the signed-in user:

```bash
./schedule-unix.sh --collector ./collect-euc-digest.sh --interval-minutes 15
```

It registers a launchd **LaunchAgent** (`com.ava.govern.euc-collector`) in the user's
`~/Library/LaunchAgents`, escalating with `sudo` only to create the digest directory.
`--remove` unloads it and **leaves the digest in place on purpose** — it is the only
local copy of what was shipped, and the evidence you need if a record is ever disputed.

It **refuses to run as root**, which is the correct behaviour and not an inconvenience:
a LaunchAgent, not a LaunchDaemon, is load-bearing here. A daemon runs as root with no
user context, reads root's empty home, finds no `~/.quickwork/`, and reports a clean
endpoint — the exact misreading this surface exists to prevent. If an MDM must drive it
from a root context, loop over real user homes with `AVA_EUC_TARGET_HOME`
([§5](#5-deploy--linux-vdi-cloud-desktops-workstations)) instead of relaxing this.

Add `--install-agent-config` to stage `cloudwatch-agent-config-unix.json` and hand it to
the agent in the same run. That is the config to want: its three `file_path` entries are
exactly the three paths `collect-euc-digest.sh` can write to, and it carries the
redaction `filters`. It uses `append-config`, so an agent already shipping other logs
keeps shipping them; `--replace-agent-config` switches to the destructive
`fetch-config` and warns first.

**2. The digest path is chosen at runtime, and the agent config tails all of them.**
`collect-euc-digest.sh` prefers `/var/log/ava/euc-agent-digest.log` and falls back to a
per-user directory when `/var/log/ava` is not writable — which is the *normal* case,
because the script has to run in the user's context to see `~/.quickwork` while
`/var/log` is root-owned:

| | Preferred | Per-user fallback |
|---|---|---|
| macOS | `/var/log/ava/euc-agent-digest.log` | `~/Library/Logs/ava/euc-agent-digest.log` |
| Linux | `/var/log/ava/euc-agent-digest.log` | `~/.local/state/ava/log/euc-agent-digest.log` |

`cloudwatch-agent-config-unix.json` lists all three as `collect_list` entries (the
per-user ones as globs). The agent runs as root and can read any of them. To pin one
path, set `AVA_EUC_LOG_DIR` and trim the config to match.

Two caveats on the globs. The Linux fallback honours `XDG_STATE_HOME`, so on a distro or
MDM that sets it away from `~/.local/state` the glob `/home/*/.local/state/…` matches
nothing — set `AVA_EUC_LOG_DIR` there rather than guessing. And a glob matching several
users' digests ships them all into the one `log_stream_name`, so per-device attribution
comes from the record's own `endpoint_id`, never from the stream.

**3. Full Disk Access.** macOS TCC blocks reads of some user-library paths from a
non-approved binary. Grant Full Disk Access to the script's interpreter via an MDM PPPC
payload, or the collector emits nothing and exits 0 — correctly, but silently. This is
the single most common reason a Mac reports no data.

---

## 5. Deploy — Linux (VDI, Cloud Desktops, workstations)

The straightforward case, and the one to prove the pipeline on first.

```bash
sudo -E amazon-ssm-agent -register -code "<activation-code>" -id "<activation-id>" -region us-east-1
sudo systemctl start amazon-ssm-agent

sudo install -d -m 0755 /var/log/ava
sudo install -d -m 0755 /usr/local/libexec/ava
sudo install -m 0755 collect-euc-digest.sh /usr/local/libexec/ava/collect-euc-digest.sh
```

Then schedule it, as the signed-in user — the same script as macOS, which detects the
platform from `uname`:

```bash
./schedule-unix.sh --collector /usr/local/libexec/ava/collect-euc-digest.sh \
                   --interval-minutes 15
```

It installs a **systemd user timer** (`ava-euc-collector.timer`) when `systemctl --user`
is available and falls back to a `crontab` entry otherwise; force either with
`--linux-scheduler systemd|cron`. A *user* unit, not a system unit, for the same reason
macOS needs a LaunchAgent: `$HOME` has to resolve to the human whose profile holds the
tool state.

Two things a hand-rolled unit usually gets wrong and this one does not:

- **`AccuracySec`** — without it, 10,000 timers fire on the same second. The shipped unit
  sets `AccuracySec=30s`, which lets systemd coalesce the wake-up across the fleet; raise
  it if a 15-minute cadence with 30 s of jitter is still too bursty for your log group.
- **User units do not run when nobody is logged in** unless lingering is enabled
  (`loginctl enable-linger <user>`). On a shared VDI that is the difference between
  15-minute coverage and coverage only while someone is at the desk.

Then install and configure the CloudWatch agent exactly as in
[§3](#3-deploy--windows) step 3, substituting the Linux Parameter Store parameter name.

### Collector environment overrides (`collect-euc-digest.sh`)

All optional, all validated before use. These are how an MDM supplies what the device
cannot know by itself.

> **Set them in the shell that runs `schedule-unix.sh`, not in the user's profile.** None
> of the three schedulers inherits an interactive shell: a LaunchAgent sees only the
> plist's `EnvironmentVariables` dict, a systemd user unit only its `Environment=` lines,
> and a cron job a near-empty environment. `schedule-unix.sh` therefore **copies every
> `AVA_EUC_*` variable that is set when you run it into all three**, and prints the name of
> each one it forwarded. Exporting a variable in `.bashrc` or `.zprofile` instead does
> nothing — the scheduled run never reads them, and the symptom is a digest that silently
> ignores `AVA_EUC_OMIT_HOSTNAME` or reports `identity_confidence: unattributable` forever.
> Re-run the scheduler to change one; there is no separate reload.
>
> Values containing an ampersand, angle bracket, single or double quote, backtick, dollar
> sign, percent sign or newline are **refused**, because each would break the plist XML, the
> unit quoting or the crontab line — a percent sign is a newline to cron, so it truncates
> the command. Spaces are fine. If a value genuinely needs one of those characters, write
> the variable into the plist, unit or crontab by hand.

| Variable | Use |
|---|---|
| `AVA_EUC_TARGET_HOME` | The home directory to inspect. Set this when an MDM loops the script over real user homes from a root context. |
| `AVA_EUC_LOG_DIR` | Override the digest directory entirely. Pair with a trimmed `collect_list`. Owned by `--digest-dir` when you use the scheduler, and deliberately **not** forwarded from the shell, so the path the scheduler creates and chmods cannot diverge from the one the collector writes. |
| `AVA_EUC_ENDPOINT_ID` | The MDM's own device id — an Intune device id, a Jamf serial. Takes precedence over local discovery, because it is the id your other reports join on. **Must be stable across runs and must not be a username**: the backend merges on `(endpoint_id, tool, principal)`, so an id that changes every run turns one laptop into a new device every 15 minutes. |
| `AVA_EUC_PRINCIPAL` | Directory principal, when the MDM already knows it. |
| `AVA_EUC_IDENTITY_CONFIDENCE` | `federated` or `inferred`. Defaults to `inferred` — an unstated join is not attestable. Set `federated` **only** when the principal came from your directory. |
| `AVA_EUC_SANCTION` | `sanctioned` / `unsanctioned` / `pending_review` / `unknown`. Defaults to `unknown`, because the device cannot know the organisation's stance; only the deployment that knows it may set it. |
| `AVA_EUC_OMIT_HOSTNAME=1` | For estates whose hostnames embed the username. The one variable in this table that `collect-euc-digest.ps1` also reads, because it is a fleet-wide policy rather than a Unix packaging detail — see [§6](#6-the-cloudwatch-agent-config-and-why-it-belongs-in-parameter-store). On Windows `-OmitHostname` on either script does the same thing. |
| `AVA_EUC_DIGEST_MAX_BYTES` | Rotation threshold, default 5 MiB. |

Everything else here is Unix-only: the Windows collector takes `-DigestPath`,
`-MaxDigestBytes`, `-KeepLines`, `-AllUsers` and `-OmitHostname` as parameters, and
`schedule-windows.ps1` forwards `-DigestPath` and `-OmitHostname` into the task action so a
non-default value cannot diverge from what the task actually runs.

---

## 6. The CloudWatch agent config, and why it belongs in Parameter Store

Store the agent configuration as an **SSM Parameter Store** parameter whose name
begins with `AmazonCloudWatch-`. Two reasons, and the second is the one that pays:

1. `AmazonSSMManagedInstanceCore` already grants `ssm:GetParameter` — so the device
   needs **no extra IAM permission** to fetch its own config. (This is why
   `iam-device-policy.json` contains no `ssm:GetParameter` statement. Ship the config
   as a local file instead and you have gained nothing and lost this.)
2. **A fleet-wide config change needs no redeploy.** Update the parameter, then re-run
   the `AmazonCloudWatch-ManageAgent` association or send one Run Command; every node
   fetches the new version on its next `fetch-config`. Nothing is rebuilt, repackaged
   or reinstalled.

Push `cloudwatch-agent-config-unix.json` for Unix and `cloudwatch-agent-config-windows.json`
for Windows. Check the filter coverage before every push: a `collect_list` entry without
its own `filters` array ships that path's lines unfiltered, and the omission is invisible
once the parameter is live
([§6](#the-agent-side-filters-are-defence-in-depth-and-they-fail-closed)).

```bash
# One filters array per collect_list entry. Unix has three entries, Windows one.
grep -c '"filters"'   cloudwatch-agent-config-unix.json      # must print 3
grep -c '"file_path"' cloudwatch-agent-config-unix.json      # must print the same number

aws ssm put-parameter --name AmazonCloudWatch-ava-euc-linux --type String \
  --region us-east-1 --overwrite \
  --value file://cloudwatch-agent-config-unix.json
```

Both files ship free of `_comment` members, and **do not add any inside a `collect_list`
entry.** The agent's own config schema sets `additionalProperties: false` on those
objects, so an unknown member there is a validation failure, not a tolerated comment, and
the agent rejects the whole config. Keep the rationale in this README instead.

### Three things to settle before you push the parameter

**`retention_in_days` is deliberately absent — so set retention centrally, or nothing
does.** Applying it makes the agent call `logs:PutRetentionPolicy`, which
`iam-device-policy.json` does **not** grant, so while the field was in the configs every
device logged a permission error on every fetch, forever. It is gone from all four
`collect_list` entries. That leaves one prerequisite on you: **set retention once on the log
group** ([§2a](#2-prerequisites)), or the digest group never expires. If you put the field
back instead, add `logs:PutRetentionPolicy` scoped to the digest group ARN to
`iam-device-policy.json`, and accept that any laptop can then change the retention of the
fleet's evidence store.

Two documented behaviours make central retention the safer side of that trade. Setting
`retention_in_days` on a log group that **already exists** deletes everything older than
the window, so a device could shorten the fleet's evidence history as a side effect of a
config typo. And **conflicting values for the same log group across entries stop the
agent with an error** — one shared group across two config files edited by different people
is exactly where that drift happens.

**`log_stream_name` is `{local_hostname}`, which is the only placeholder documented to
resolve off EC2.** `{instance_id}` and `{hostname}` are both documented as coming from **EC2
instance metadata**, and an on-premises laptop has no IMDS — so on this fleet neither has a
source, and the result is undocumented: either a literal `{instance_id}` stream shared by
every device, or an empty name. Per-device verification ([§10](#10-verification)) depends on
streams being distinguishable, and a single-stream fleet is untroubleshootable.
`{local_hostname}` reads the hostname from the device's own network configuration.

That does put the hostname in the stream name, and **the record does not protect you
either**: the parser runs
`endpoint.hostname` through `mask_arn`, which only shortens strings beginning with
`arn:` and is a **no-op on a hostname** (measured: `LAPTOP-JSMITH` in, `LAPTOP-JSMITH`
out, into the API response). So if policy forbids hostnames, suppress it **on the
device** *and* use `{ip_address}` for the stream, and accept the harder verification.
Both collectors honour `AVA_EUC_OMIT_HOSTNAME=1`, so an MDM sets the estate's policy
once; on Windows `collect-euc-digest.ps1 -OmitHostname` and
`schedule-windows.ps1 -OmitHostname` do the same thing without a machine-wide variable.
When it is in force the `hostname` key is **omitted from the digest entirely** rather
than sent empty — an empty value parses to `None` either way, but in the log group it
reads as a collector that could not determine the hostname rather than one told not to
send it.

**`append-config`, not `fetch-config`, on a managed laptop.** `fetch-config`
**replaces** the agent's entire configuration. On a laptop already shipping other logs
it silently stops shipping them, and nothing surfaces the loss. `schedule-windows.ps1`
defaults to `append-config` for exactly this reason and gates `fetch-config` behind
`-ReplaceAgentConfig`; only pass it on a device with no other CloudWatch agent config.

### The agent-side `filters` are defence in depth, and they fail closed

`cloudwatch-agent-config-unix.json` and `cloudwatch-agent-config-windows.json` carry an
`include` filter (`"tool"\s*:`, matching the backend's own Insights filter) and several
`exclude` filters for secret shapes — access key ids, bearer tokens, PEM blocks, long
base64 runs, absolute user paths.

They exist so that a **bug in the collector still cannot put a secret in CloudWatch
Logs.** They are not the control; the collector's redaction is. And **a filter match
drops the entire log event** — one whole device record — so they will also drop
legitimate records whose `detail` happens to contain a long opaque MCP argument or a
`/home/` path. That is the deliberate trade: losing a record is recoverable, shipping a
credential is not. The reconciliation procedure in
[§10e](#e-reconcile-dropped-events) is how you find out it happened.

**The collector is shaped so a *legitimate* record does not trip them, and this was
measured rather than reasoned about.** Replaying real collector output through the shipped
filters dropped the whole record on the first try: the secret-word `exclude` pattern needs
a `[:=]` after the word, `_ATOM` admits `:` on purpose (for `host:port` and scoped package
names), and an MCP server whose *name* contained a secret-ish word and a colon therefore
deleted its own device from the inventory — fully redacted, entirely legitimate, no error
anywhere. `defuse_agent_filter()` in `collect-euc-digest.sh` now renders that one
separator as `.` so the pattern has nothing to match, which is the same call `safe_args`
makes for `--flag=value`: **change the output's shape, never the safety net's pattern.**
If you add an `exclude` filter, replay a real digest line through it before you push the
parameter — `filters` are cheap to add and their false positives are invisible.

> **`filters` is per `collect_list` entry, not per file.** The Unix config has three
> entries and therefore three copies of the array; drop one while editing and that single
> path — most likely a per-user fallback, which is the *normal* case on Linux and macOS —
> ships unfiltered while the other two look right. `grep -c '"filters"'` must equal
> `grep -c '"file_path"'`. The device-side redaction still holds either way, but a
> single-layer control over a fleet-wide credential path is not a posture worth defending
> in a review.

**Do not truncate the digest file in place.** The agent tracks a byte offset per file;
in-place truncation is at best a reset it has to notice and at worst silent loss of
everything written before it catches up. `collect-euc-digest.sh` rotates to `.1` at
`AVA_EUC_DIGEST_MAX_BYTES`, which is the right shape.

---

## 7. The other two channels

CloudWatch Logs is the **change** channel: near-real-time, one line per run, answers
*"what changed"*. It is not the whole story, and at fleet scale it cannot be — see the
arithmetic in [§9](#9-known-limits-at-fleet-scale).

**SSM custom inventory** (`Custom:AvaEucAgents`) is the **state** channel: point in
time, answers *"what is true now"*. Inventory accepts **flat string key-values only**,
so the nested `capabilities` array cannot be stored — the device emits **one row per
(device, tool, capability)** and `SsmInventoryCollector` groups them back. Needs
`ssm:PutInventory`, already in `AmazonSSMManagedInstanceCore`. Traps:
`aws:softwareInventory` cannot be invoked via Run Command (only via an association),
and **a node assigned two inventory associations runs neither** — no data, no error.
Extend the existing association; never add a second.

`SsmInventoryCollector` reads these keys off each row, and **only these**. Every value
is a string, because Inventory accepts nothing else:

| Key | Notes |
|---|---|
| `tool` | **Required.** A row without it is counted as skipped and never becomes a record. |
| `capability` | One enum value per row ([§12](#the-exact-vocabulary)). This is what makes it one row per (device, tool, capability). |
| `permission`, `evidence`, `detail` | The capability's fields. `evidence` defaults to `SSM custom inventory <type> on <node>` when absent. |
| `principal` | Part of the grouping key `(node, tool, principal)`, so a row that omits it groups separately from one that supplies it. Never a username in `endpoint_id`'s place. |
| `identity_confidence`, `sanction`, `sdlc_provenance` | Read from the **first** row of each group; keep them identical across a group's rows or the later ones are silently ignored. |
| `tool_version`, `vendor`, `os_platform`, `os_version`, `last_seen` | Same — first row of the group wins. |
| `artifacts_authored` | Numeric **string**, or absent. `""` and absent both become `null`. Never `"0"`. |

There is no `endpoint_id` key: the device comes from the Inventory entity id (the `mi-`
or `i-` managed-node id), and `managed` is forced `true` because a node that reported
through an association is managed by definition.

**DynamoDB** (`fsi-control-plane-euc-agents`) is the **push** channel for producers
with no AWS-native path — Intune, Jamf, an EDR feed, a Lambda normalising a vendor
webhook. Write **the digest object itself** as the item, with an optional `collector`
attribute naming the real source (`intune`, `jamf`, `edr`).

> **Do not flatten it.** `DynamoDbCollector` hands each scanned item straight to
> `_record_from_object` — the same parser the digest goes through — so `endpoint` must
> stay a **Map (`M`)** and `capabilities` a **List of Maps (`L` of `M`)**. Measured
> against the parser: an item flattened to `endpoint_id` / `capability` / `permission`
> top-level attributes still parses, and arrives with **no endpoint and zero
> capabilities**. The device vanishes from `endpoints_reporting`, the record cannot be
> risk-scored, and nothing is logged, because a flat item is not malformed — it is a
> valid record that says nothing.

So the table keys **duplicate** fields rather than replace them. Partition key
`endpoint_id`, sort key `tool#principal` works, but the parser reads the device only
from `endpoint.endpoint_id` and the tool only from the top-level `tool` attribute — a
composite sort key is not a substitute for either, and a missing `tool` is the one
omission that drops the whole record. `artifacts_authored` as a DynamoDB `N` arrives as
a `Decimal` and converts cleanly; use `NULL` or omit it when uncounted, never `0`.

The backend **Scans the whole table** on every cache miss, so keep it as *current
state* — one item per (device × tool × principal), overwritten in place — not as an
append-only event log. Set a DynamoDB TTL so a decommissioned laptop ages out instead
of being reported as a live finding forever.

---

## 8. The IAM policies, statement by statement

> **Re-verified against the shipped JSON, 2026-10-26.** Every action table in this section
> matches the files exactly. `iam-device-policy.json` grants precisely
> `logs:CreateLogStream`, `logs:DescribeLogStreams` and `logs:PutLogEvents` and nothing
> else, with **both** ARN forms present on the group-scoped statement
> (`…:log-group:/ava/govern/euc/agent-digest` and the same name with a trailing `:*`) and
> the `log-stream:*` form on `PutLogEvents`. `iam-backend-read-policy.json` grants
> precisely `logs:StartQuery`, `logs:GetQueryResults`, `logs:StopQuery`,
> `ssm:GetInventory` and `dynamodb:Scan`. Both carry the placeholders `111122223333` and
> `us-east-1`; no real account id appears in any file in this directory.

Four policy documents ship here. The two **permission** policies are dissected below. The
other two are resource/trust documents whose rationale lives with the step that uses them:
`iam-hybrid-activation-trust-policy.json` ([§2d](#2-prerequisites) — `ssm.amazonaws.com`
bounded by `aws:SourceAccount` and `aws:SourceArn`) and `kms-key-policy.json`
([§2a](#2-prerequisites) — the log group's CMK, scoped by
`kms:EncryptionContext:aws:logs:arn`). All four carry the placeholders `111122223333` and
`us-east-1`; replace both in all four, and note that the Region appears **inside the service
principal** in the KMS policy.

### `iam-device-policy.json` — the laptop

Attach to the hybrid-activation service role, alongside
`AmazonSSMManagedInstanceCore`.

| Action | Resource | Why |
|---|---|---|
| `logs:CreateLogStream` | digest group | The agent creates one stream per device on first send. |
| `logs:DescribeLogStreams` | digest group | The agent checks whether its stream exists before writing. |
| `logs:PutLogEvents` | `…:log-stream:*` in that group | The digest lines themselves. |

Both ARN forms are listed for the group-scoped statement —
`…:log-group:/ava/govern/euc/agent-digest` **and** the same name with a trailing `:*`.
CloudWatch Logs defines two resource types with different ARN shapes (`log-group` and
`log-stream`), and the group's own ARN is commonly rendered with the trailing `:*`.
Listing one form is the classic way to get an `AccessDenied` that reads like a
credential problem.

**Deliberately absent:**

- **`logs:CreateLogGroup`.** Argued and rejected. Granting it to the fleet means one
  typo in a Parameter Store config creates thousands of unretained, unencrypted log
  groups — and because the agent would then *succeed*, nobody notices until the bill
  or the next audit. It also inverts the control: the log group is a governed resource
  with a retention policy, a CMK and possibly a resource policy, and none of that can
  be expressed by a device creating it on demand. Pre-create it
  ([§2a](#2-prerequisites)) and leave the permission out. The failure mode when the
  group is missing is loud and correct: the agent logs a `ResourceNotFoundException`,
  and the backend reports *"CloudWatch log group … does not exist, so no CloudWatch
  agent is shipping endpoint digests."*
- **`logs:PutRetentionPolicy`** — not needed, because the shipped configs no longer set
  `retention_in_days`. Retention is set centrally on the group instead
  ([§6](#6-the-cloudwatch-agent-config-and-why-it-belongs-in-parameter-store)). Re-adding
  the field to a config means adding this action too.
- **`logs:DescribeLogGroups`** — the agent does not need to enumerate groups it was
  told the name of.
- **`cloudwatch:PutMetricData`, `xray:*`, `ec2:Describe*`** — in
  `CloudWatchAgentServerPolicy`, unused here.
- **`ssm:GetParameter`** — already granted by `AmazonSSMManagedInstanceCore`, which
  the node cannot function without.

### `iam-backend-read-policy.json` — the AVA backend

Attach to whatever role the backend container assumes (ECS task role, EC2 instance
profile, or the local development role). **Replace `111122223333` and `us-east-1`
here too** — the Region appears in the three ARNs *and* in two `aws:RequestedRegion`
conditions, so a Region mismatch denies every statement at once rather than degrading.
It is an easy one to hit: `GovernEucService` falls back to **`us-east-2`** when
`AWS_REGION` is unset, while both shipped policies say `us-east-1`. All three channels
then fail in the same response — `start-failed:AccessDeniedException` on the digest,
`AccessDeniedException` on SSM and DynamoDB — which reads as three broken integrations
instead of one wrong Region. Confirm the Region the container actually received with
`docker compose config` ([§2b](#2-prerequisites)).

**Corrected 2026-12-08: this paragraph implied the shipped policies' `us-east-1` was the
wrong side of that mismatch. It is not.** The deployed control plane reads **us-east-1** —
measured 2026-12-07 from task definition `ava-cp-dev-110193-task:28` (all 4 running tasks
on that revision set `AWS_REGION=us-east-1`); not independently re-verified here. The
shipped policies' `us-east-1` therefore already matches the deployment, and the stale
literal is the `us-east-2` fallback in `govern_euc_service.py:154` (backend-owned, not
changed here). `us-east-2` stays correct for the local stack only, where
`docker-compose.override.yaml` pins it. The structural warning is unchanged: whichever
Region is right, the policies and the resolved `AWS_REGION` must be the same one.

| Statement | Scope | Note |
|---|---|---|
| `logs:StartQuery` | digest log group, both ARN forms | The only log group the backend may query. |
| `logs:GetQueryResults`, `logs:StopQuery` | `*`, Region-bounded | These take a `queryId`, which CloudWatch Logs does not expose as an IAM resource type, so `*` is the floor. The `aws:RequestedRegion` condition is the remaining bound. |
| `ssm:GetInventory` | `*`, Region-bounded | Inventory APIs are account-wide; there is no per-inventory-type resource ARN. |
| `dynamodb:Scan` | the ingest table ARN | `DynamoDbCollector` scans the table with no `IndexName`, so no index ARN is required. |

`logs:StopQuery` is needed, not defensive: `CloudWatchLogsCollector` stops its own
query on timeout rather than leaving it to burn a concurrency slot. Remove the action
and every timed-out inventory request leaks a running query.

> **The scoped `StartQuery` statement is correct for a single account and breaks
> cross-account collection.** If laptops report into a central logging account and you
> run AVA against an OAM monitoring account, `CloudWatchLogsCollector` switches from
> `logGroupName` to `logGroupIdentifiers` (set `euc_digest_log_group_arns` to the source
> accounts' log group ARNs — a field that, like the three names in
> [§2c](#2-prerequisites), is **not declared in `core/config.py` today**, so add it
> first). A cross-account `StartQuery` requires `logs:StartQuery` on
> `Resource: "*"`: scoping that statement to a log group ARN is explicitly not
> supported and fails. The shipped policy is deliberately left scoped, because widening
> it on every single-account deployment to serve a cross-account one is the wrong
> default. Widen the `Sid` only in the monitoring account, and restrict which log groups
> are shared in the **source** account's sharing role, which is where that control
> actually belongs. The symptom if you skip this is `start-failed:AccessDeniedException`
> in the response `note` — which reads like a missing permission, because it is one.

Not covered, because it depends on a choice you make: **a customer-managed KMS key on
the ingest table.** DynamoDB requires the *caller* to hold `kms:Decrypt` on the CMK;
add a statement for the key ARN. A CMK on the **log group** needs nothing extra —
CloudWatch Logs decrypts server-side via the key policy.

Verify with `aws iam simulate-principal-policy` rather than by reading. An
`AccessDenied` from `StartQuery` and an empty log group are indistinguishable in the UI
until you read the backend's `note`, which names which one it hit.

---

## 9. Known limits at fleet scale

`CloudWatchLogsCollector` runs `sort @timestamp desc | limit 1000`. That cap is
absolute, so at 10,000 devices reporting every 15 minutes — 40,000 lines an hour,
roughly 670 a minute — **a `days=30` request still only surfaces the most recent ~90
seconds of digests.** Raising `days` changes nothing. And the collector emits one line
*per tool*, so a device running three tools contributes three lines, not one.

This is not a limit to route around silently; it is the reason the channels are
different shapes. Above a few hundred devices:

- Use **SSM custom inventory or the ingest table** for fleet state, because both report
  current state per device rather than a time-ordered event stream.
- Drop the digest cadence to daily (or on-change) and treat CloudWatch Logs as the
  **change** signal it is described as.

The response cache is worth knowing before you debug a stale number: results are cached
for **300 s**, and `should_cache=lambda r: r.live` means a *non-live* result is never
cached. So the first digest appears on the next request, and every change after that
lags by up to five minutes.

---

## 10. Verification

Work down this list. Each step distinguishes a different failure, and the point is that
"no data" has five distinct causes.

### a. The device wrote a line

```bash
tail -n 1 /var/log/ava/euc-agent-digest.log | python3 -m json.tool
# or the per-user fallback:
tail -n 1 ~/.local/state/ava/log/euc-agent-digest.log | python3 -m json.tool
```

```powershell
Get-Content 'C:\ProgramData\AVA\euc-agent-digest.log' -Tail 1 | ConvertFrom-Json
```

An empty digest with exit code 0 is the **correct** result when the tool is not
installed — the collector emits nothing rather than guessing. Confirm the tool is
actually present (`%USERPROFILE%\.quickwork\` or `~/.quickwork/`), and on macOS confirm
Full Disk Access, before treating an empty digest as a fault.

### b. The agent is running and has temporary credentials

```bash
amazon-cloudwatch-agent-ctl -a status
tail -n 50 /opt/aws/amazon-cloudwatch-agent/logs/amazon-cloudwatch-agent.log
aws sts get-caller-identity   # must show assumed-role/<hybrid-role>/mi-…
```

On Windows the agent log is
`%PROGRAMDATA%\Amazon\AmazonCloudWatchAgent\Logs\amazon-cloudwatch-agent.log`, and
`configuration-validation.log` sits beside it.

- `ResourceNotFoundException` → [§2a](#2-prerequisites) was skipped.
- `AccessDeniedException` on `PutLogEvents` → the role has `iam-device-policy.json` but
  the ARNs still say `111122223333` / `us-east-1`.
- `AccessDeniedException` on `PutRetentionPolicy` → someone re-added `retention_in_days` to
  a config file. The shipped configs do not set it
  ([§6](#6-the-cloudwatch-agent-config-and-why-it-belongs-in-parameter-store)); either drop
  the field again or grant the action.

An `mi-` node id in `get-caller-identity` is the proof that matters: it means the agent
is on temporary credentials. A plain IAM user ARN means you are on the static-key path
from [§1](#1-read-this-first-the-credential-trap) and should stop and fix it.

### c. The digest line arrived in CloudWatch

In **Logs Insights**, against `/ava/govern/euc/agent-digest`, in the control-plane
Region, over the last 1 hour:

```
fields @timestamp, @logStream, @message
| filter @message like /"tool"/
| sort @timestamp desc
| limit 20
```

`filter @message like /"tool"/` is deliberately the backend's own filter, so a line this
query does not return is a line the backend will not read either.

Per-device coverage — which laptops are actually reporting:

```
fields @timestamp, @logStream
| filter @message like /"endpoint_id"/
| stats count(*) as digest_lines, max(@timestamp) as last_line by @logStream
| sort last_line desc
| limit 100
```

`last_line` comes back as epoch milliseconds. A stream with `digest_lines` climbing and
no `endpoint_id` means the collector is emitting records without an endpoint block:
`_record_from_object` drops the endpoint silently, so the record parses and the device
does not.

### d. Nothing leaked

**Run this, and run it again after any collector change:**

```
fields @timestamp, @logStream, @message
| filter @message like /(AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}/
    or @message like /-----BEGIN [A-Z ]{1,32}KEY-----/
    or @message like /(?i)(secret|token|password|api[_-]?key|authorization|bearer|credential)[a-z0-9_.-]{0,32}["']?\s*[:=]\s*["']?[^"',}\s]{8,}/
    or @message like /xox[abprs]-[A-Za-z0-9-]{10,}/
    or @message like /gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}/
    or @message like /sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}/
    or @message like /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/
    or @message like /[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]+:[^\/\s:@]+@/
    or @message like /[A-Za-z0-9+\/]{60,}={0,2}/
| limit 20
```

**The only acceptable result is zero rows.** A hit means a collector is emitting
environment variable *values* instead of names and a count, and you now have customer
credentials in CloudWatch Logs across the fleet — strictly worse than the risk being
governed. Stop the schedule, fix the collector, delete the log stream. Widen the pattern
to whatever secret shapes your estate actually uses; this list is a floor, not a
definition.

**Those patterns are deliberately the agent `exclude` expressions from
`cloudwatch-agent-config-unix.json`, verbatim.** Keep the two in step. A narrower
detection query than the transport filter it backstops is worse than no query, because
zero rows then reads as proof. The earlier four-pattern version of this check missed
every shape an agentic-tooling fleet actually holds — `ASIA…` session keys, `sk-…` model
API keys, `ghp_`/`github_pat_` repo tokens, `AIza…` Google keys, `eyJ…` JWTs, bare
`KEY=value` assignments, and `scheme://<user>:<pass>@host` connection strings — so an
`~/.quickwork` MCP server leaking its model API key would have returned a clean result.
If you edit a `filters` array, paste the same expression here in the same commit.

Zero rows here is necessary but **not sufficient**, because the agent's own `exclude`
filters would have dropped a leaking event before it was ever stored — which is step e.

### e. Reconcile dropped events

The agent's `exclude` filters drop the **whole** log event on a match, so a redacted-out
record and a never-collected device look identical from CloudWatch. Reconcile once per
platform after any collector or filter change:

1. Run the collector once by hand and count the lines it appended:

   ```bash
   grep -c '"tool"' /var/log/ava/euc-agent-digest.log
   ```
   ```powershell
   (Select-String -LiteralPath 'C:\ProgramData\AVA\euc-agent-digest.log' `
      -Pattern '"tool"' -AllMatches).Count
   ```

2. Wait past `force_flush_interval` (60 s in **both** shipped configs — there are two
   files, `cloudwatch-agent-config-unix.json` and `cloudwatch-agent-config-windows.json`,
   each setting it once at the `logs` level; this said "all three", which confused the two
   config files with the Unix config's three `collect_list` entries). Then count what
   arrived for that device:

   ```
   fields @logStream
   | filter @message like /"tool"/
   | stats count(*) as shipped by @logStream
   ```

3. **Shipped < appended means an exclude filter fired.** Open the local digest line and
   decide which it is: a real secret the collector should never have emitted (fix the
   collector, and do not paste the line anywhere), or a false positive — the long-base64
   and `/home/` patterns are the usual culprits, matching an opaque MCP argument or a
   path. Narrow the *content*, not the pattern.

Do the comparison over one run, not a long window: digest rotation at 5 MiB and log
retention make exact equality meaningless over days.

### f. AVA flipped to live

```bash
curl -s "http://localhost:8000/api/v1/govern/euc/inventory?days=1" \
  | python -c "import json,sys; d=json.load(sys.stdin); print(d['live'], d['source']); print(d['note'])"
```

`GET /inventory` requires the VIEWER role. Locally the dev auth bypass grants ADMIN with
no header at all, so the call works as written; against a deployed environment add
`-H "Authorization: Bearer $TOKEN"`.

| `live` | `source` | Means |
|---|---|---|
| `false` | `no-collector` | No channel was even readable. The `note` names which failed and how. |
| `false` | `no-collector-data` | A channel was read and was empty. Collection is wired; no device has reported. |
| `true` | `cloudwatch_logs` | Digest lines parsed. You are done here. |

`note` carries a per-channel sentence, always, for all three channels — a working channel
never hides a broken one. Read it before anything else; it distinguishes "log group
absent", "log group empty" and "`logs:StartQuery` denied", which look identical from the
UI.

Then open the surface: sidebar **Govern → Citizen Developer AI** (`/govern/euc`
redirects to `/govern/operations?tab=agentic-endpoints`).

- The header badge will read **`Mixed (3 of 4 live)`**, not Live. That is correct and not
  a bug. The tab counts four coverage dimensions and requires a real denominator for
  each; the `endpoints` ratio has none until you supply your MDM device total in the
  **known devices** input on the tab (or `?known_devices=N` on the API). Supply it and
  the badge becomes **`Live · Endpoint collector`**.
- `cloud_telemetry` will read `0 of N`. Also correct: nothing is contributing CloudTrail
  records, because device digests are endpoint-sourced. It is a measured zero rather
  than a missing denominator, which is why it still counts as one of the three live
  dimensions.
- Every tile whose input was not measured carries its own **Demo** badge. If a tile shows
  a number under a Live badge that you cannot trace to a digest line, that is a defect —
  report it.

---

## 11. What this still cannot see

Print these in your own reporting. AVA renders its `blind_spots` verbatim for the same
reason: an unstated gap reads as a clean result.

- **SaaS connector actions.** Slack, Outlook and Gmail actions execute **outside AWS**,
  over OAuth, SaaS-side. No AWS-native signal sees them at all — not CloudTrail, not the
  endpoint. Only the SaaS provider's own audit API does. The collector can prove a
  connector is *configured*; it can never tell you what it *did*.
- **Conversation content.** Held server-side per user, or in CloudWatch vended logs,
  which is a separate source. It is not in `~/.quickwork/`, and this collector does not
  attempt to reach it — by design.
- **Whether a configured MCP server ever actually ran.** Configuration is *intent*;
  execution is *fact*. The digest reports what is configured, so `last_exercised` is
  `null` — which means *unobserved*, never *unused*. Only EDR-class process telemetry
  sees the `python`/`npx`/`node`/`uvx` child process spawn, which is why an EDR feed is
  the strongest `local_exec` evidence available and why `CollectorSource.EDR` exists.
- **`agent_publishing` — the one capability in the 12-member enum that no device-side
  script can ever emit honestly.** Whether a citizen developer *shared* an authored agent
  with colleagues is a server-side fact: the sharing happens in the tool's service, and
  nothing on the laptop records who received it. Neither shipped collector emits it, and
  inferring it from "an agent config exists" would invent the blast-radius finding outright.
  It carries weight 28 in the risk model, so its absence means **every score on this channel
  is missing the sharing dimension** — unmeasured, not zero. AVA states this in
  `coverage.blind_spots` whenever no record carries it, so it cannot be read as a clean
  result. Closing it needs a cloud-side signal: CloudTrail on `quicksight.amazonaws.com`, or
  the tool's own admin API.
- **`artifacts_authored` — how much unreviewed automation a person actually built.** The
  count is window-scoped and nothing on disk is, so a device collector emits `null`, never
  `0`. Also stated in `blind_spots` when every record is uncounted.
- **`sdlc_provenance`.** No device-side script can determine this. Answering *"did any
  engineering control stand between authoring and running"* requires a **join against
  your repo, pipeline and change-management systems** — the artifact is on the laptop,
  the evidence of review is not. Emit `unknown` and mean it. AVA scores `unknown` as
  risk-bearing and reports it in a bucket separate from `none`, because a collection gap
  must never be rendered as a finding and a finding must never be softened into a
  collection gap.
- **Unmanaged devices** yield no permission state at all; their grants are assumptions,
  which is what `managed: false` tells the backend.
- **The organisation's stance.** The device cannot know whether a tool is sanctioned, so
  `sanction` defaults to `unknown` unless the deployment pushes `AVA_EUC_SANCTION`.
- **"Clear all data"** on the desktop app is irreversible and removes local config, so a
  device can legitimately go dark between collections.

---

## 12. The digest contract

Authoritative sources — read these, not this summary, before changing a collector:

- `backend/src/services/govern_euc_collectors.py` — `CloudWatchLogsCollector` and
  `_record_from_object`, which is the exact parser.
- `backend/src/models/govern_euc.py` — the record shape, the 12-member capability enum,
  and the rationale for each.
- `docs/ava-govern-euc-endpoint-telemetry.md` — the wider telemetry story, including the
  CloudTrail complement for AWS-native tools.

One JSON object per line, no pretty-printing: a multi-line object becomes multiple log
events and every one of them fails to parse. The five rules that bite:

1. **`tool` is required.** No `tool`, no record — `_record_from_object` returns `None`
   and the backend counts it as malformed. It is also what the agent's `include` filter
   matches on, so a line without it never ships either.
2. **`endpoint.endpoint_id` is required for the endpoint block to parse at all.** Omit
   it and the record still parses, without a device. Coverage then reports fewer
   endpoints than you have.
3. **`artifacts_authored` is `null` when uncounted, never `0`.** `0` reads as "this
   citizen developer built nothing", which is the opposite claim.
4. **`permission: "unknown"` is correct when you did not collect it.** Never default to
   `always_deny`; absence of a grant record is not evidence of denial, and the backend
   deliberately scores `unknown` as risk-bearing so an unmanaged device cannot look
   compliant.
5. **`evidence` must be a reviewer-legible sentence.** An unevidenced capability claim is
   indistinguishable from a guess. `detail` carries the specifics: the MCP command, env
   var **names and count**, the number of granted folders.

**The absolute rule, restated because it is the one that can cause real harm:** never
emit an environment variable **value**, token, password, API key, secret, connection
string, or file content. Names and a count only. And never emit an absolute user path
containing a username — emit a basename or a path relative to the profile directory.

Two parser notes the contract does not mention:

- **`mask_arn` only shortens strings beginning with `arn:`, and it is the only masking on
  this path.** `principal`, `endpoint.hostname` and `endpoint.owner_principal` all go
  through it, so `user@example.com` and `LAPTOP-JSMITH` reach the API response unchanged
  (measured). `EucEndpoint.hostname` is described in the model as "masked before egress";
  read that as *masked if it is an ARN*. Put in the digest only what you are willing to
  see in CloudWatch Logs *and* in an API payload — `AVA_EUC_OMIT_HOSTNAME=1` is the
  control, not the parser.
- **No `timestamp_format` is configured, deliberately.** The digest line is a bare JSON
  object with no leading timestamp; a configured-but-unmatched format makes the agent
  fall back to ingestion time silently, and a window-bounded Insights query then drops
  events that arrived late. Ingestion time is the honest behaviour here, and the
  record's own `last_seen` carries device time.

### The exact vocabulary

Every value below is looked up in an enum. There are **two** failure modes and the
difference decides whether you ever find out, so they are worth internalising before you
write a producer:

- A bad **`capability`** or **`permission`** string drops **that capability only, and
  keeps the record.** `_capability` returns `None` and the record still parses with one
  fewer entry. Measured against the parser: a record whose single capability read
  `file_read` instead of `local_file_read` arrived as a record with **zero** capabilities
  — which the service reports as "cannot be risk-scored", not as an error. The drop is
  **counted and named in the channel's `detail`** ("*N capability entr(ies) … outside the
  enum*"), because the event is not malformed and the record count alone would read as a
  clean collection. Quieter than the whole-record failure below — the response says the
  vocabulary is wrong, not which value was wrong, since the offending string is
  producer-supplied content and is deliberately never logged.
- A bad top-level **`sanction`**, **`sdlc_provenance`** or **`identity_confidence`**
  drops the **whole record**. `_record_from_object` raises, logs *"Skipping malformed EUC
  digest object"*, and the backend counts it in the malformed total and names it in the
  response `note`. Loud, and preferable.

`capability` — all 12 members, and nothing else. Both groups matter: the authoring group
is what makes a citizen developer a citizen developer, the device group is what the tool
can reach while doing it.

| Authoring | Device |
|---|---|
| `code_authoring` | `local_file_read` |
| `automation_authoring` | `temp_dir_access` |
| `agent_publishing` | `local_exec` |
| `data_source_binding` | `remote_mcp` |
| | `saas_connector` |
| | `mail_send` |
| | `scheduled_autonomy` |
| | `knowledge_index` |

Neither shipped collector emits `agent_publishing`: sharing an authored agent with
colleagues is a server-side fact, and inferring it from "an agent exists" would invent
the blast-radius finding. A producer with real sharing telemetry should emit it.

| Field | Accepted values |
|---|---|
| `permission` (per capability) | `always_allow` · `ask_each_time` · `always_deny` · `unknown` |
| `sanction` (record and capability) | `sanctioned` · `unsanctioned` · `pending_review` · `unknown` |
| `sdlc_provenance` (record) | `governed` · `partial` · `none` · `unknown` — emit `unknown` from a device, always ([§11](#11-what-this-still-cannot-see)) |
| `identity_confidence` (record and endpoint) | `federated` · `inferred` · `unattributable` |
| `collector` (DynamoDB item, `endpoint.collector` on `POST /ingest`) | `ssm_inventory` · `intune` · `jamf` · `edr` · `cloudtrail` · `cloudwatch_logs` · `network_egress` · `manual` |

Timestamps — `last_seen`, `first_seen`, `capabilities[].last_exercised` — are RFC 3339 /
ISO 8601, or `null`. `2026-09-25T14:05:11Z` and `2026-09-25T14:05:11+00:00` both parse;
**`2026-09-25 14:05:11 UTC` and `25/09/2026 14:05` reject the entire record** (measured).
`collect-euc-digest.sh` emits `date -u +%Y-%m-%dT%H:%M:%SZ` and the PowerShell collector
emits the same shape; match it rather than your platform's locale default. `null` means
*unobserved*, never *unused*.

### One line, and `capabilities` is always an array

This is a complete line, in the field order `build_record` writes it — a macOS device
running one local stdio MCP server:

```json
{"tool":"Amazon Quick on desktop","vendor":"Amazon Web Services","identity_confidence":"inferred","sanction":"unknown","sdlc_provenance":"unknown","artifacts_authored":null,"capabilities":[{"capability":"local_exec","permission":"always_allow","evidence":"The tool's MCP configuration declares a local stdio server, so it can spawn an arbitrary local process with injected environment variables.","detail":"command npx; args 2; env var name(s): PGHOST, PGDATABASE","last_exercised":null}],"last_seen":"2026-09-25T14:05:11Z","tool_version":"1.4.2","principal":"user@example.com","endpoint":{"endpoint_id":"mi-0123456789abcdef0","managed":true,"identity_confidence":"inferred","os_platform":"macos","os_version":"14.6.1","hostname":"LAPTOP-7F2A","owner_principal":"user@example.com"}}
```

It is neither wrapped nor pretty-printed here on purpose: **one object per line, no
embedded newlines**, because a pretty-printed object becomes several log events and every
one of them fails to parse. Note that `detail` carries the env var *names* and a count
and no value — that is the absolute rule above, not a stylistic choice.

**`capabilities` must be a JSON array even when it holds one element.** This is the
single most likely way to ship a producer that looks like it works:

- PowerShell 5.1 unrolls a single-element collection on assignment, and
  `ConvertTo-Json` then renders it as an **object** — `"capabilities":{...}` instead of
  `"capabilities":[{...}]`.
- Measured consequence: `_record_from_object` iterates the object's keys, hands each
  *string* to `_capability`, catches the `TypeError` and returns the record with **zero**
  capabilities. The device still appears in the inventory. Its entire risk signal is
  gone, and nothing is logged, because the record was never malformed.
- `collect-euc-digest.ps1` defends twice: it wraps in `@()` *and* re-checks the
  serialised line for `"capabilities":{` before appending, throwing if it matches. Any
  producer you write in PowerShell — an Intune script, a Lambda in PowerShell — needs
  both. A single-capability device is the common case, not the edge case: a device with
  only `temp_dir_access` collected is exactly what an unparsed config produces.

The same unrolling bites one layer earlier, on an **empty** collection: PowerShell
returns `$null` for it, and `"capabilities":null` also parses to zero capabilities. Emit
`[]` — the backend then marks the record `needs_attention` with "no capabilities
collected, so this agent cannot be risk-scored", which is the honest outcome and the one
that gets the collector fixed.

### The two differences between the digest and `POST /ingest`

The record shape is shared, so a digest line is *nearly* a valid `/ingest` body. Two
things differ, and both are silent if you assume otherwise:

1. **The body is a JSON array of records, and `endpoint.collector` is required.** The
   digest line does not carry `collector` — the CloudWatch and DynamoDB collectors inject
   it from the channel they read. `POST /ingest` validates with the model directly, where
   `EucEndpoint.collector` has no default, so posting a digest line verbatim returns
   **422 on `endpoint.collector`** (measured). Wrap the line in `[ … ]` and add
   `"collector":"jamf"` (or whichever value from the table above names your real source)
   inside the endpoint block. The call needs the **OPERATOR** role, where
   `GET /inventory` needs only VIEWER.
2. **It does not persist.** The response says `"persisted": false` and says so in its
   `note`. It exists so a producer can be verified end to end before the table is
   provisioned — the DynamoDB table is customer-owned, and writing to a table this
   service may not own would fail opaquely mid-batch. A producer that only ever posts to
   `/ingest` will leave `GET /inventory` reporting `live=false` forever. **Write the
   ingest table** ([§7](#7-the-other-two-channels)) to make the surface live.

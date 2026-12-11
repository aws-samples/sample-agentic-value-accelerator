# EUC collector — CloudWatch side: provisioned state and what remains

**This is a point-in-time state record, not a description of current behaviour.** It
records what was actually created in AWS on **2026-09-26**, verified end to end against a
real Amazon Quick on desktop install, so the agent install that follows has a known-good
target and any later failure can be isolated to the agent rather than the pipeline. Read
`README.md` for how the thing works; read this for what was standing on a given date.

Companion to `README.md` (deployment guide) and
`../../docs/ava-govern-euc-endpoint-telemetry.md` (the collection contract).

> ## Re-verified 2026-10-26 — one change, and it is a gap
>
> Re-read against AWS with `aws logs describe-log-groups` and
> `aws logs describe-log-streams`, both read-only. The 2026-09-26 record below is still
> accurate on every row it asserts. What it does **not** assert, and should:
>
> | Checked | 2026-09-26 record | 2026-10-26 measurement |
> |---|---|---|
> | Log group exists | created | **present**, `/ava/govern/euc/agent-digest` |
> | Region | `us-east-2` | **`us-east-2`** — and the prefix query returns `[]` in us-east-1, so there is no stray duplicate |
> | Retention | 90 days | **`retentionInDays: 90`** |
> | `pipeline-validation` stream | holds one real digest event | **present**, `lastEventTimestamp` set; `storedBytes` on the group is 2,248 |
> | **CMK** | *not mentioned* | **ABSENT — `kmsKeyId` is unset on the log group** |
>
> **The missing CMK is a real gap against this directory's own guidance.** `README.md` §2a
> calls `associate-kms-key` "the third command people drop" and states the CMK "is not
> optional here", because the group holds directory principals, hostnames, MCP server
> command lines and granted-folder counts for the whole fleet. The group was created
> without one and still has none. That was tolerable while the only content was one
> self-authored validation event; it must be fixed **before the first real device
> registers**, because `associate-kms-key` re-encrypts nothing already stored.
>
> Nothing else changed: no agent was installed, no scheduled task registered, so §3
> remains entirely outstanding. The write actions needed to close the CMK gap were not
> taken — this pass was read-only.

---

## 1. What exists now — as recorded 2026-09-26, re-verified 2026-10-26

| Item | Value | Verified |
|---|---|---|
| Log group | `/ava/govern/euc/agent-digest` | created; still present 2026-10-26 |
| Region | **`us-east-2`** | as created, still present 2026-10-26; no duplicate in us-east-1. **Corrected 2026-12-08: this said "matches what the backend queries"** — the deployed backend reads `AWS_REGION=us-east-1`, see §1's note below |
| Retention | **90 days** | set explicitly, not left to never-expire |
| Validation stream | `pipeline-validation` | holds one real digest event |
| **Encryption** | **no CMK** | `kmsKeyId` unset — **outstanding**, see the note above |

### Why `us-east-2` and not the governed-fleet region

The EUC surface is **control-plane scoped**, not governed-fleet scoped. `GovernEucService`
resolves its region from `AWS_REGION` (tier 1) — the resolution ORDER was re-confirmed
2026-10-26 by reading the code rather than inferring it:
`govern_euc_service.py:154` is
`self.region = region or _setting("AWS_REGION", "") or _setting("aws_region", "us-east-2")`,
so `AWS_REGION` wins and the hard-coded `us-east-2` is only the last-resort fallback. The
governed-fleet region is read separately into `self.govern_region` (line 166) and is not
what any of the three collectors is built with (lines 193-195).

The check below was run against the running backend on 2026-09-26:

```
backend will query region : us-east-2
log group it looks for    : /ava/govern/euc/agent-digest
cross-account ARNs        : (none - single account)
```

**Corrected 2026-12-08: this section said `AWS_REGION` "is `us-east-2`", and that "putting
the log group in `us-east-1` (the governed-fleet region, `GOVERN_AWS_REGION`) would produce
a log group nobody reads and a surface that reports 'does not exist' forever".** Both were
true of the environment measured on 2026-09-26 and are false of the DEPLOYED control plane,
which reads **us-east-1** — measured 2026-12-07 from task definition
`ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set `AWS_REGION=us-east-1`
and `AWS_DEFAULT_REGION=us-east-1`); not independently re-verified here. Both Terraform roots
also default `aws_region` to us-east-1 (`infrastructure/variables.tf:4`,
`infrastructure/environments/dev/variables.tf:59`, read 2026-12-08). `us-east-2` is the
LOCAL-COMPOSE region only, pinned in `docker-compose.override.yaml`.

**What that does to this record.** Everything above about *where the log group is* stands as
measured — the group was created in us-east-2 and the us-east-2 prefix query was the one that
answered. The `--region us-east-2` commands in §2, §4 and §5 are kept for that reason: they
address the resource that measurably exists. What no longer holds is the conclusion that
us-east-2 is where it BELONGS. Against the deployed backend the group is now in the region
nobody queries, which is the failure this section describes with the regions swapped. The
2026-09-26 `backend will query region : us-east-2` reading was taken against a local stack,
and that is still what a local stack resolves. If you are wiring the DEPLOYMENT, the group
has to exist in us-east-1. Re-run the check against the environment you mean rather than
assuming either one.

---

## 2. Proof the read path works

The full chain was exercised with real data, not a synthetic fixture:

1. `collect-euc-digest.ps1` run for real on this workstation → wrote a **5,346-byte**
   single-line digest to `C:\ProgramData\AVA\euc-agent-digest.log`.
2. That exact line pushed to the log group with `put-log-events`.
3. `GET /api/v1/govern/euc/inventory` then returned:

```
live         : True
source       : cloudwatch_logs
records      : 1
endpoints    : 1
tool         : Amazon Quick on desktop 1.0.3490
identity     : federated
risk_score   : 100   needs_attention: True
capabilities : temp_dir_access, local_exec, code_authoring, scheduled_autonomy,
               automation_authoring, remote_mcp, local_file_read, knowledge_index,
               saas_connector, mail_send        (10 of 12)
reason       : "Can execute a local process with caller-supplied environment variables,
                and this path emits no cloud audit record; authors software
                (automation_authoring, code_authoring) with no collected SDLC provenance"
```

**So any failure after the agent install is an agent-config problem, not a pipeline
problem.** That is the whole point of validating first.

### The honest state transition, observed

Worth knowing because it is how you diagnose this surface. The channel's own wording changed
as each precondition was met — it never reported a bare zero:

| Stage | What the channel said |
|---|---|
| Before the log group existed | "log group … **does not exist**, so no CloudWatch agent is shipping endpoint digests" |
| Log group created, no events | "**exists but contains no** agent digest events in the window. Verify the device-side script is running and the CloudWatch agent is tailing its output file" |
| Event ingested and indexed | `live: true`, `source: cloudwatch_logs`, 1 record |

"Cannot look" and "looked, found none" are different sentences. If you ever see a bare `0`
with no explanation on this surface, that is a bug.

### Logs Insights indexing lag — expect it

`put-log-events` returned a `nextSequenceToken` (accepted) and `get-log-events` showed the
event in the stream, while **Logs Insights still reported `recordsScanned: 0`** for about two
minutes. `describe-log-streams` also showed `storedBytes: 0` during that window.

So after the agent starts shipping, **wait ~2 minutes before concluding the surface is
broken.** To tell ingestion from indexing:

```bash
# Git Bash: without MSYS_NO_PATHCONV=1 the leading /ava/... is rewritten to a Windows
# path on the way to the CLI, and the API answers with a misleading
# AccessDeniedException about a path you never named.
export MSYS_NO_PATHCONV=1

# Ingested?  (immediate)
aws logs get-log-events --log-group-name /ava/govern/euc/agent-digest \
  --log-stream-name <stream> --region us-east-2 --limit 1

# Queryable?  (lags)
aws logs start-query --log-group-name /ava/govern/euc/agent-digest \
  --start-time $(( $(date +%s) - 7200 )) --end-time $(date +%s) \
  --query-string 'fields @timestamp, @message | filter @message like /"tool"/ | limit 10' \
  --region us-east-2
```

Event present but `recordsScanned: 0` → wait. Event absent → the agent is not shipping.

---

## 3. What remains — the agent install

### 3.1 Install the CloudWatch agent

Not currently installed on this workstation (verified: `C:\Program Files\Amazon\AmazonCloudWatchAgent`
absent). The agent **does** support macOS as well as Windows and Linux — `darwin/amd64` and
`darwin/arm64` packages exist, so a Mac fleet is in scope.

**Do not use the documented on-premises credential path as written.** It places a static IAM
user access key in a file on the machine. Across a laptop fleet that is a worse exposure than
the risk being governed. Use **SSM hybrid activation** instead: register the device as a
managed node, install the agent via Run Command (`AWS-ConfigureAWSPackage`), and configure it
with `AmazonCloudWatch-ManageAgent` in `onPremise` mode so it uses temporary credentials.

### 3.2 Point it at the digest file — NOT at the tool's config directory

Config is ready at `cloudwatch-agent-config-windows.json`. Confirm these three values before
applying:

```
file_path       C:\ProgramData\AVA\euc-agent-digest.log
log_group_name  /ava/govern/euc/agent-digest
region          us-east-2
```

The agent is the **transport**; `collect-euc-digest.ps1` does the redaction. Pointing the
agent at `%USERPROFILE%\.quickwork\` instead would re-ship whole config files on every edit,
carry no inventory semantics, and **export MCP environment-variable values** — which is where
credentials live.

Keep the defence-in-depth `filters` exclude regex in that config. It is a second net in case
a collector change ever emits something it should not.

### 3.3 Schedule the collector

`schedule-windows.ps1` registers a Scheduled Task (15-minute cadence). Nothing is registered
today — the digest file currently exists only because the collector was run by hand.

### 3.4 Device IAM

`iam-device-policy.json` — minimal: `logs:CreateLogStream`, `logs:PutLogEvents`,
`logs:DescribeLogStreams`, scoped to this log group's ARN. `CreateLogGroup` is **not needed**,
because the group already exists.

---

## 4. Read-side IAM, already granted

`../../infrastructure/iam/ava-govern-role.yaml` covers the backend's reads:
`logs:StartQuery`, `logs:GetQueryResults`, `logs:StopQuery`, `logs:DescribeLogGroups` —
all four re-confirmed present in `AVAGovernCloudWatch`'s `CloudWatchLogsRead` on
2026-10-26.

Also closed on 2026-09-26, because code already called them without a grant:
**`ssm:GetInventory`** (the EUC SSM channel — without it that channel reports "unconfigured
collector" for what is really a permissions failure), `ssm:ListInventoryEntries`, the two
Service Quotas history actions, and the CloudTrail Lake query actions. All still granted
(`AVAGovernOperations`'s `SSMInventoryRead` and `ServiceQuotasRead`,
`AVAGovernCloudTrail`'s `CloudTrailLakeQuery`).

> **But that template cannot currently be deployed with every capability enabled.** Its
> eleven inline policies total **at least 11,865 characters against IAM's 10,240-character
> aggregate inline limit**, so a default stack is expected to fail with `LimitExceeded`
> (measured 2026-10-26 — see
> [`../../infrastructure/iam/README.md`](../../infrastructure/iam/README.md#this-template-no-longer-fits-the-inline-policy-limit)).
> The EUC reads live in `AVAGovernCloudWatch` and `AVAGovernOperations`, both small
> policies, so they are not the cause and they survive any of the documented workarounds —
> but "already granted" means *granted in the template*, not *granted on a deployed role*.
> There is no deployed role: `aws iam get-role --role-name AVAGovernRole` returned
> `NoSuchEntity` again on 2026-10-26, and the backend reads AWS as an IAM user. The
> standalone `iam-backend-read-policy.json` in this directory is the alternative that does
> not depend on that template at all.

**Cross-account note:** if devices later report into a central logging account, a
cross-account `logs:StartQuery` needs `Resource: "*"` in the monitoring account — scoping that
statement to the log-group ARN is explicitly unsupported and fails. Set
`euc_digest_log_group_arns` to the source-account ARNs and AVA switches to
`logGroupIdentifiers` automatically.

---

## 5. Cleanup

The validation event is real data from this workstation (redacted metadata — env var *names*
and counts only, never values). To remove it:

```bash
aws logs delete-log-stream --log-group-name /ava/govern/euc/agent-digest \
  --log-stream-name pipeline-validation --region us-east-2
```

Leaving it is harmless and keeps a known-good reference event for comparison.

To tear the whole thing down:

```bash
aws logs delete-log-group --log-group-name /ava/govern/euc/agent-digest --region us-east-2
```

The surface then reverts to reporting "log group does not exist" — correctly.

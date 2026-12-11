# The CloudWatch agent configs, and why they look like this

Companion to `cloudwatch-agent-config-windows.json` and `cloudwatch-agent-config-unix.json`.
JSON has no comments, so the reasoning lives here. The collector itself, the digest contract
and the capability mapping are documented in `README.md` -- this file covers only the
transport and the scheduling glue (`schedule-windows.ps1`, `schedule-unix.sh`).

> **Re-verified against both shipped configs, 2026-10-26. Every structural claim below
> holds.** Measured: the Unix config has **three** `collect_list` entries and **three**
> `filters` arrays (so `grep -c '"filters"'` equals `grep -c '"file_path"'`, the check
> §2 asks for); the Windows config has **one** of each and no wildcard entry;
> `log_stream_name` is `{local_hostname}` on all **four** entries across the two files;
> `auto_removal` is explicitly `false` on all four; `publish_multi_logs: true` appears on
> exactly the two per-user glob entries; `run_as_user: "root"` is set in the Unix config
> only; and **neither file contains `region`, `retention_in_days`, `timestamp_format` or
> `multi_line_start_pattern`** -- each of which §4 explains as a deliberate omission
> rather than an oversight. The device policy still grants exactly
> `logs:CreateLogStream`, `logs:DescribeLogStreams` and `logs:PutLogEvents`.

> ### Which Region, and why this file cannot tell you
>
> Neither config carries a `region` (§4.1 -- in `onPremise` mode the agent would ignore it),
> so the Region is set once in `common-config.toml` on the device. **The value must be
> AVA's control-plane Region, tier 1 (`AWS_REGION`), not the governed-fleet Region
> (`GOVERN_AWS_REGION`)**, because `GovernEucService` builds all three collectors from
> `AWS_REGION`.
>
> **Corrected 2026-12-08: this said "In the demo account that is us-east-2".** The DEPLOYED
> control plane reads **us-east-1** -- measured 2026-12-07 from task definition
> `ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set
> `AWS_REGION=us-east-1`); not independently re-verified here. `us-east-2` is the
> local-compose region only, pinned in `docker-compose.override.yaml`. The rest of that
> sentence stands as measured: the live digest log group really is in us-east-2 (confirmed
> 2026-10-26) -- which now means the group and the deployed backend sit in DIFFERENT
> Regions. Read that as the mismatch described just below, not as a reassurance.
>
> A Region mismatch here is silent in both directions: the agent ships to a group nobody
> queries, and the backend queries a group nobody ships to, and both report an empty
> estate rather than an error. `README.md` §2b is the authority; the dated state record is
> [`CLOUDWATCH-SETUP-STATE.md`](CLOUDWATCH-SETUP-STATE.md).

---

## 1. The agent is the TRANSPORT. The collector is the REDACTOR.

Every decision about *what leaves the device* is made in `collect-euc-digest.sh` (and its
Windows counterpart). The CloudWatch agent is a log tailer: it reads lines and ships them.
Keeping that boundary sharp is the whole design, and it is why **the agent is never pointed
at the tool's own config directory** (`%USERPROFILE%\.quickwork\`, `~/.quickwork/`, or any
equivalent):

1. **Those files are rewritten, not appended.** The agent tracks a byte offset per file. A
   rewrite resets it, so the agent re-ships the entire file on every edit and the log group
   fills with duplicates of the same state.
2. **They contain MCP environment variable VALUES.** That is where credentials get injected.
   Shipping them into CloudWatch Logs converts a visibility control into a fleet-wide
   secret-sprawl incident -- strictly worse than the risk being governed.
3. **The agent has no inventory semantics.** No "file changed" event, no mtime, no directory
   listing. It cannot answer the question this surface actually asks.

The same reasoning is already written down in the module docstring of
`backend/src/services/govern_euc_collectors.py`; these configs are the device-side half of
that contract.

## 2. The `filters` array is defence in depth, not the control

It exists for exactly one scenario: **a bug in the collector**. If redaction regresses, the
agent still refuses to put the value in Logs. It is not a substitute for redacting at the
source and must never be treated as one -- it cannot see inside a value it does not
recognise.

Filters are evaluated in order and an event ships only if it passes **all** of them. They
are repeated on **every** `collect_list` entry on purpose: `filters` is a per-entry field, so
a config with three file paths and filters on one of them has two unfiltered paths.

| # | Type | Catches |
|---|---|---|
| 1 | include `"tool"\s*:` | Anything that is not a digest line. Cheapest filter, so it goes first -- order affects agent CPU. Also the belt to the brace: if `file_path` is ever mis-edited to a tool config file or the agent's own log, this alone ships nothing. Mirrors `CloudWatchLogsCollector`'s own Insights filter. |
| 2 | exclude keyword-adjacent value | `SECRET_X=`, `password: `, `api-key = `, `Authorization: ` followed by 8+ characters of value. |
| 3 | exclude `bearer <token>` | `Bearer` plus whitespace plus 16+ token characters, which filter 2 misses because there is no `:` or `=`. |
| 4 | exclude URL userinfo | `scheme://<user>:<pass>@host` -- a credential with no keyword and no recognisable shape, which filters 2, 3 and 5 all miss. Remote MCP endpoints are part of what the digest reports, so this is the shape most likely to arrive by accident. |
| 5 | exclude known secret shapes | AWS access key ids, Slack `xox*`, GitHub `gh*_` and `github_pat_`, `sk-`, `AIza`, JWTs, PEM key headers. Filter 2 cannot catch these: a leaked value whose *key* is not a secret-ish word is invisible to a keyword rule. |
| 6 | exclude 60+ char unbroken base64 run | A long **standard**-alphabet blob, whatever its key. The class is `[A-Za-z0-9+/]`, so it is narrower than "any opaque blob" -- see the accepted misses below, because base64**url** and dotted tokens break the run and ship. Nothing legitimate in this schema is a 60-character run with no quote, comma or separator. |
| 7 | exclude absolute user paths | `C:\Users\<name>`, `\Users\<name>` with no drive letter, `\\server\home$\<name>`, `/home/<name>`, `/Users/<name>`, `/export/home/<name>`. Enforces the second absolute rule at the transport: emit a basename or a relative path, never a path carrying a username. |

### Why filter 2 requires a *value*, not just the keyword

A keyword-only exclude would drop legitimate records. The digest is *required* to report
environment variable **names**, and a name like `DB_TOKEN` contains `token`. A keyword-only
rule would therefore delete exactly the endpoints with the highest `local_exec` risk -- and
delete them **silently**, leaving a risky device absent from the inventory, which the UI
reads as a clean estate. That is the precise failure the Govern honesty posture exists to
prevent: absence of collection is not a clean estate.

So filter 2 keeps the same keyword set and additionally requires the keyword to sit next to
something value-shaped: an optional name suffix, an optional quote, `:` or `=`, then 8+
characters containing no quote, comma, brace or whitespace.

Measured against the live filter expressions in these files:

| Digest content | Result |
|---|---|
| `"detail": "env var names: API_KEY, DB_TOKEN; count 2"` | ships |
| `"env_var_names": ["API_KEY","DB_PASSWORD_NAME_LONG"], "env_var_count": 2` | ships |
| `"detail": "2 remote integrations; bearer credentials not stored on device"` | ships |
| `"detail": "env: DB_TOKEN=gAAAAABm9xQ2ZkR1cnQ"` | **dropped** |
| `"detail": "granted folder /home/jdoe/Documents"` | **dropped** |
| `"detail": "header Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6..."` | **dropped** |
| `"detail": "remote https://mcp.example.com/sse"` | ships |
| `"detail": "remote https://user:p4ssw0rd@mcp.example.com/sse"` | **dropped** (filter 4) |
| a raw `mcpServers` config object with an `env` block | **dropped** (fails filter 1) |

**The threshold is 8 characters because `unknown` is 7.** `unknown` is the most common
legitimate value in this schema -- `permission`, `sanction` and `sdlc_provenance` all
default to it -- so a 6- or 7-character threshold would drop `"authorization": "unknown"`
and its relatives.

`identity_confidence` is **not** one of them, and the exception is not pedantic. Its enum is
`federated` · `inferred` · `unattributable` and it has **no `unknown` member**. Emitting
`"identity_confidence":"unknown"` -- at the record level or inside `endpoint` -- makes
`IdentityConfidence(...)` raise inside `_record_from_object`, which discards the **entire
device record** and reports it only as one unparseable event. Its absent value is
`unattributable`, 14 characters, so no filter threshold is in play either way. `README.md`
carries the full enum table; emit one of those three or omit the field.

### Why filter 7 does not require a drive letter

It used to. The expression was `[a-z]:[\\/]{1,2}users[\\/]{1,2}|/home/|/users/`, and measured
against JSON-escaped digest lines that shipped three shapes that all carry a username:

| Digest content | Old filter | Now |
|---|---|---|
| `folder C:\Users\<user>\Docs` | dropped | dropped |
| `folder \Users\jdoe\Docs` (drive-relative) | **shipped** | dropped |
| `folder \\fs01\home$\jdoe` (redirected home) | **shipped** | dropped |
| `folder \\fs01\users\jdoe` | **shipped** | dropped |
| `folder /home/jdoe/Documents` | dropped | dropped |
| `folder /export/home/jdoe` | dropped | dropped |

The redirected-home case is not exotic: on a Windows estate with folder redirection a granted
folder legitimately *is* a UNC path into `home$`, and that is exactly the path shape that
carries the username. The expression is now
`(?i)([a-z]:)?[\\/]{1,2}(users|home)[$]?[\\/]{1,2}[^"',}\s\\/]+` -- the drive letter is
optional, `users` and `home` share one branch, and `home$` is accepted.

Widening an **exclude** filter costs whole device records if it over-matches, so this was
measured in both directions before it changed. It drops none of: a `detail` listing
`@modelcontextprotocol/server-github`, the `<a user home directory>` label the collector emits
for a home grant, basenames that happen to *be* `users` or `home`, `/usr/local/bin/helper`,
prose containing `users home area`, env var names `HOME_DIR` and `USERS_FILE`, or a 56-char
hyphenated folder name. A separator is required immediately before `users`/`home`, which is
what keeps every one of those shipping.

### The three accepted misses, stated plainly

- **A secret value shorter than 8 characters** passes filter 2. Filters 5 and 6 may still
  catch it by shape; otherwise it ships. Redact at the source.
- **A leaked value under a harmless key** (`{"FOO": "hunter2hunter2"}`) passes filters 2-5
  unless its shape is recognisable. Only the collector can prevent this.
- **A base64url or dotted token under a harmless key** passes filter 6 however long it is.
  The class is `[A-Za-z0-9+/]`, so `-`, `_` and `.` break the run: a 64-character base64url
  token and a Google `ya29.` token both ship. Measured, not assumed. Filter 6 was **not**
  widened to `[A-Za-z0-9+/_-]` on purpose -- `atom()` in the collector admits up to 96
  characters of `[A-Za-z0-9@._:+/-]`, so a long hyphenated or underscored folder or package
  name would then match and the whole device record would vanish silently. A silent drop of a
  real device is the worse failure. Redact at the source.

### Two rules for whoever edits the collector

- Emit env var **names** and a count inside `detail`, as the shipped collectors do
  (`"detail":"command npx; 1 environment variable(s) named FASTMCP_LOG_LEVEL"`). Do **not**
  invent a top-level `env_var_names` array: `EucAgentCapability` has exactly six fields --
  `capability`, `permission`, `sanction`, `evidence`, `detail`, `last_exercised` -- and
  pydantic **ignores** anything else, so an array there is discarded without a warning and
  the names never reach the UI. Row 2 of the table above is a filter demonstration only, not
  a field of the contract.

  Both forms are equally safe against filter 2, and for the same reason: the separators
  between names (`, `) and the text that follows them break the 8-character value run, so
  names of any length ship.
- Do **not** write `<keyword>: <value>` prose inside `evidence` or `detail`. A sentence such
  as `"authorization: always_allow"` trips filter 2 and loses the whole record. Write
  `"permission is always_allow"` instead.

### Detecting a silent drop

A filter match drops the **entire log event**, which is one whole device record.
Fail-closed is the right default, but it means the exclude filters are the only place a line
can vanish between the device and Logs. AWS documents the behaviour usefully: a dropped
event stays in the host's file and is simply not sent. So reconciliation is possible, and it
is the check to run after any collector change:

```bash
# On the device: how many digest lines exist locally.
wc -l /var/log/ava/euc-agent-digest.log

# In the account: how many arrived. A gap is a filter drop, not a collection gap.
aws logs start-query \
  --log-group-name /ava/govern/euc/agent-digest \
  --start-time "$(date -d '-1 day' +%s)" --end-time "$(date +%s)" \
  --query-string 'fields @timestamp | stats count() by bin(1h)'
```

`amazon-cloudwatch-agent-ctl -a status` and the agent's own log confirm the agent is running
and reading the file at all, which is the other way this goes quiet.

---

## 3. Installing

The CloudWatch agent supports Windows, Linux **and macOS** (`darwin/amd64` and
`darwin/arm64` `.pkg` installers). Install the agent first; these scripts do not.

```powershell
# Windows, as the signed-in user
powershell -ExecutionPolicy Bypass -File .\schedule-windows.ps1 -InstallAgentConfig
```

```bash
# macOS (launchd LaunchAgent) or Linux (systemd user timer, cron fallback)
./schedule-unix.sh --install-agent-config
```

Both are idempotent, make no network calls, and can be re-run from MDM on every check-in.
Omit the flag and the script prints the exact `amazon-cloudwatch-agent-ctl` command instead
of running it. `--remove` / `-Remove` unregisters and deliberately leaves the digest file in
place: it is the operator's only local copy of what was shipped.

### Verified agent paths

| | Windows | Linux / macOS |
|---|---|---|
| Control script | `$Env:ProgramFiles\Amazon\AmazonCloudWatchAgent\amazon-cloudwatch-agent-ctl.ps1` | `/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl` |
| Agent's own config | `$Env:ProgramData\Amazon\AmazonCloudWatchAgent\amazon-cloudwatch-agent.json` | `/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json` |
| Region and credentials | `$Env:ProgramData\Amazon\AmazonCloudWatchAgent\common-config.toml` | `/opt/aws/amazon-cloudwatch-agent/etc/common-config.toml` |

Both scripts stage their copy of the config **outside** the agent's own config directory,
because AWS documents that the agent may remove the file at that location during restarts
and configuration updates -- which turns a reboot into a silently unconfigured device.

### `append-config`, not `fetch-config`

`fetch-config` **replaces** the agent's entire configuration. On a managed laptop already
shipping other logs, running it here silently stops all of them. Both scripts default to
`append-config`, which merges; `--replace-agent-config` / `-ReplaceAgentConfig` opts into
the destructive verb and warns first.

`-m onPremise` is the mode for anything that is not an EC2 instance -- i.e. every
workstation this targets.

---

## 4. Five things that fail quietly

1. **`-m onPremise` ignores the JSON's `region` field.** AWS documents it as used only when
   an EC2 instance is monitored; off EC2 the agent reads the Region from the
   `AmazonCloudWatchAgent` profile in `common-config.toml`. That is why neither config file
   contains a `region` -- it would be a misleading no-op. Both schedule scripts warn when
   the file is missing, because a device with no profile ships nothing and reports no error
   worth noticing.

2. **Neither config sets `retention_in_days`, and that is the fix, not an omission.**
   Retention is set **once, centrally** on `/ava/govern/euc/agent-digest`
   (`aws logs put-retention-policy`, README §2). Three documented behaviours make the device
   configs the wrong place for it:

   - the agent calls `logs:PutRetentionPolicy` to apply it, and `iam-device-policy.json`
     deliberately does not grant that action -- so with the field present every laptop
     logged an access-denied error on every config fetch, forever;
   - **differing values for the same log group stop the agent with an error**, and these two
     files share one group, so the field had to stay in lockstep across four entries in two
     files edited by different people;
   - setting retention on a log group that **already exists** immediately deletes events
     older than the new window, which made any laptop's config typo a delete on the fleet's
     evidence store.

   If you put the field back, put `logs:PutRetentionPolicy` scoped to the digest group in
   the device policy, set the identical value in all four entries, and accept that third
   point.

3. **`retention_in_days` is not the only field that needs a permission.** The device policy
   grants `CreateLogStream`, `DescribeLogStreams` and `PutLogEvents` on the digest group and
   nothing else -- deliberately, so no laptop can reshape the evidence store. It does **not**
   grant `CreateLogGroup`, so **the log group must exist before the first device reports.**
   An unconfigured account gives an access-denied in the agent's own log and an empty
   surface, which reads as a clean estate.

4. **Wildcard `file_path` plus concurrent writers loses data.** AWS documents that when a
   wildcard matches files in different directories that change within a short period, the
   agent ships only the most recently modified one. The per-user entries in the Unix config
   (`/Users/*/...`, `/home/*/...`) are exactly that shape, and every user's collector fires
   on the same quarter hour. `publish_multi_logs: true` is set on them as the documented
   mitigation, **but the precise multi-writer semantics have not been measured here** -- so
   both schedule scripts work to make the machine-wide single-file path
   (`/var/log/ava/euc-agent-digest.log`, `C:\ProgramData\AVA\euc-agent-digest.log`) the one
   the collector actually uses, which has no such failure mode. Treat the per-user globs as
   the fallback they are.

   The Windows config has **no** wildcard entry, because `collect-euc-digest.ps1` has no
   per-user fallback -- it writes `C:\ProgramData\AVA\euc-agent-digest.log` and nothing else.
   A glob with no producer would cost the agent directory scans (AWS names wildcards as a
   CPU cause) and imply a path that is never written. Add one only if the Windows collector
   grows a fallback.

5. **The Linux agent runs as `cwagent` by default, not root.** The per-user digest paths sit
   inside home directories, which `cwagent` generally cannot read, so
   `cloudwatch-agent-config-unix.json` sets `run_as_user: root`. That is a real privilege
   increase, accepted because the alternative is a device that goes dark with no error
   anywhere. If your fleet keeps the digest on the machine-wide path only, drop
   `run_as_user` and grant `cwagent` read access to `/var/log/ava` instead.

### `log_stream_name` is `{local_hostname}`, not `{instance_id}`

Every entry in both files uses `{local_hostname}`. This is the one placeholder AWS documents
as resolving **off** EC2: `{local_hostname}` reads the hostname from the device's own network
configuration, while `{hostname}` and `{instance_id}` are documented as coming from **EC2
instance metadata**, which a workstation in `onPremise` mode does not have. What an
unresolvable `{instance_id}` produces there is undocumented, and both plausible outcomes are
bad: a literal `{instance_id}` stream that every device in the fleet shares, or an empty
stream name the API rejects.

Two things this does not change:

- **Device identity still comes from the digest body, not the stream name.**
  `_record_from_object` keys the endpoint on `endpoint.endpoint_id`, and the backend queries
  by log group (`StartQuery` with `logGroupName`), never by stream. The stream name is for
  the operator.
- **The hostname is already in the record.** Using it in the stream name discloses nothing
  new. If policy forbids hostnames anywhere, set `AVA_EUC_OMIT_HOSTNAME=1` on the device
  *and* switch the stream to `{ip_address}` -- and accept that per-device verification gets
  harder, because an address moves between networks.

### Why no `timestamp_format`

Omitted deliberately, so the agent stamps each event with the time it read the line. A
timestamp format would make the agent lift a time out of the JSON body instead -- and since
`last_seen` is device-reported, a clock-skewed or stale digest would land outside the
backend's 30-day query window and read as an absent endpoint.

### Why no `multi_line_start_pattern`

One object per line makes it unnecessary, and it would be actively harmful: a truncated or
blank line would be glued onto the *previous* event, corrupting a good record instead of
arriving as its own bad one. `CloudWatchLogsCollector` counts unparseable events and
discloses them -- "N event(s) could not be parsed and were skipped rather than guessed" -- so
a malformed line should stay malformed and visible.

### Why `auto_removal` is explicitly `false`

It is already the default, but the wrong value here would delete the operator's local digest,
which is the only copy of what was shipped and the evidence if a record is disputed. It is
also documented not to remove a file that is continuously appended, so `true` would be a
no-op that reads as intent. `collect-euc-digest.sh` does its own size-bounded rotation to
`.log.1`, which the agent does not tail -- a rename leaves the already-shipped bytes behind
and the agent resumes on the fresh file, so no line ships twice.

---

## 5. Scheduling choices

15 minutes, on all three platforms.

| Platform | Mechanism | Missed-run behaviour |
|---|---|---|
| Windows | Scheduled Task, `-Once` trigger with a 15-minute repetition, `StartWhenAvailable`, `IgnoreNew`, 2-minute random delay | catches up after sleep |
| macOS | per-user LaunchAgent, `StartInterval 900`, `RunAtLoad` | launchd coalesces missed runs into one on wake |
| Linux | systemd **user** timer, `OnCalendar=*:0/15`, `Persistent=true`, `RandomizedDelaySec=120` | catches up after suspend |
| Linux fallback | cron `*/15` | **does not catch up** -- warned about at install time |

Three deliberate choices:

- **A missed run is not a clean endpoint.** `StartWhenAvailable` and `Persistent=true` exist
  because a laptop that sleeps through its slot would otherwise report nothing, and nothing
  renders as an uncollected endpoint at best and a clean one at worst.
- **Jitter, not precision.** At 10k devices, every host calling `PutLogEvents` on the quarter
  hour is a self-inflicted throttle.
- **Runs as the user, never as root or SYSTEM.** The state being read lives in one human's
  profile, so a root-scheduled collector would read root's empty home and report a clean
  device. `schedule-unix.sh` refuses to install when invoked as root for exactly that reason,
  and the Windows task is registered `Limited`, not `Highest`: nothing the collector does
  needs privilege, and a 15-minute elevated job parsing user-writable JSON is a bad trade.

The scheduler fails loudly when the collector script is missing, rather than registering a
job that fails every 15 minutes. That is the one asymmetry worth naming: **the collector must
exit 0 when a tool is absent** (absent tool means emit nothing, not fail), but a missing
*collector* is a deployment error and must surface at install time.

Four more things the schedulers have to get right, each of which was a silent failure:

- **`--interval-minutes` is not free-form on Linux.** `OnCalendar`'s minute field is 0..59, so
  `*:0/90` is a parse error, not a 90-minute timer -- and the failure lands on
  `systemctl enable --now`, *after* the unit files are written, leaving a half-installed
  schedule. Intervals of an hour or more are emitted in the hour field instead
  (`*-*-* 0/2:00:00`), and anything that is neither under an hour nor a whole number of hours
  is refused up front. cron has its own check: it needs a divisor of 60.
- **Deploy paths with spaces.** Every generated reference is quoted -- `ExecStart`,
  `WorkingDirectory` and `ReadWritePaths` in the systemd unit, and the crontab line, which
  `/bin/sh` word-splits. `schedule-unix.sh` also refuses a collector path containing
  `& < > " ' \` $ %`, because those cannot be represented in a launchd plist and a crontab
  line at the same time.
- **The runner log is capped; the digest is capped by the collector.** launchd and cron only
  ever append the collector's stdout and stderr to `runner.log`, so on a device that warns
  every run it would grow without limit. `schedule-unix.sh` rotates it at 1 MiB on every run
  of the installer -- which is the only moment it executes, so a device that never re-runs
  the installer is bounded only by how often it warns.
- **A Windows Scheduled Task is machine-wide, but this one runs as one user.** On a shared
  device the second person to run `schedule-windows.ps1` replaces the first person's task via
  `-Force`, and that user simply stops appearing. The script now warns and names the fix
  (`-TaskName 'Govern-EUC-Collector-<user>'`). Unix has no equivalent problem: LaunchAgents,
  `systemctl --user` timers and crontabs are per-user by construction.

`-InstallAgentConfig` also **checks the result** of `amazon-cloudwatch-agent-ctl`.
`$ErrorActionPreference = 'Stop'` does not catch a non-zero exit from another script, so the
install used to report success whether the agent took the config or rejected it. A zero exit
is still only necessary, not sufficient -- `-a status` is the statement that proves it.

### The digest's own permissions are part of the threat model

The filters above govern what reaches CloudWatch Logs. The digest sitting on the device is a
separate exposure, and on a shared machine it was the wider one: the file holds `principal`
(a directory identity), the hostname, granted-folder basenames, environment variable NAMES
and permission modes. None of that is a secret. All of it is recon.

- **Unix: `0640`, not `0644`.** Both schedule scripts once justified others-read by saying
  every user's collector appends to the one machine-wide file. That was never true of the
  mode: `0644` grants others *read*, never write, so a second user could not append to a file
  owned by the first one anyway -- `resolve_log_dir()` finds `/var/log/ava` unwritable and
  takes that user's own `0700` fallback. The world bit bought nothing and disclosed
  everything, so it is gone. The shipped config sets `run_as_user: root`, and root reads any
  mode. **If you take the least-privilege route in §4.5 and drop `run_as_user`, pass
  `--digest-group <cwagent's group>`** -- otherwise a `0640` digest is unreadable by the agent
  and the device goes dark with no error anywhere.
- **Windows: inherited ACEs are removed.** A directory under `C:\ProgramData` inherits an ACE
  granting `BUILTIN\Users` read, so granting the collector user Modify and stopping there left
  one user's digest readable by every account on the machine. `schedule-windows.ps1` now
  grants (collector user Modify, LocalSystem Full, Administrators Full) and *then* runs
  `icacls /inheritance:r`, in that order so a failure leaves the directory no more restricted
  than the agent can read. LocalSystem and Administrators are named by SID (`*S-1-5-18`,
  `*S-1-5-32-544`) so this does not break on a localised Windows build. On a device where two
  people both installed, each holds an explicit Modify ACE and can still read the shared
  digest; what this closes is every *other* account.
- **`collect-euc-digest.sh` still hard-codes `0644` in two places** -- `ensure_digest`, and the
  `cp -p` failure branch of its rotation. The first is inert while the scheduler pre-creates
  the file and `cp -p` carries `0640` across a normal rotation, but that fallback branch
  re-widens the mode. Those two lines have to move with the scheduler's.
- **`Initialize-DigestFile` in `collect-euc-digest.ps1` grants `BUILTIN\Users:Modify`** when it
  creates the directory itself while elevated. That is *write*, not just read: any local
  account could then append a line the agent ships, or overwrite another device's record.
  It is unreachable when `schedule-windows.ps1` created the directory first, which is the
  documented install order, but it should not stay as a fallback.
- **The scheduler's runner log is `0600`.** `schedule-unix.sh` pre-creates it after its own
  rotation instead of letting cron's `022` umask create it, because it is the one file in the
  design that is *not* redacted -- it carries the collector's raw stderr, so a traceback puts
  an absolute `/home/<name>/...` path in it. Nothing ships it: no `file_path` in either config
  matches its name, which is why it lives outside every digest directory.

**A local user can write the digest by design.** On Unix the owner can, on Windows every
collector user can, and any user can create `~/Library/Logs/ava/euc-agent-digest.log` or
`~/.local/state/ava/log/euc-agent-digest.log`, which the per-user globs pick up. So a line in
this log group is attested by *the device*, not by a trusted collector: the backend must keep
treating `endpoint_id`, `sanction` and the capability list as device-reported claims.
Unprivileged users are the population being governed, and nothing at this layer can change
that -- which is the argument for keeping the per-device IAM policy write-only
(`iam-device-policy.json` grants `CreateLogStream`, `DescribeLogStreams`, `PutLogEvents` and
no read), so a laptop can add to the group but cannot read the fleet back out.

---

## Related

- `README.md` -- the collector, the digest contract and the capability mapping.
- `platform/control_plane/docs/ava-govern-euc-endpoint-telemetry.md` -- the SSM Inventory and
  CloudTrail channels and their traps.
- `platform/control_plane/backend/src/services/govern_euc_collectors.py` --
  `CloudWatchLogsCollector` and `_record_from_object`, which is literally what parses each
  line shipped by these configs.

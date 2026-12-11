#Requires -Version 5.1
<#
.SYNOPSIS
    Registers the AVA Govern EUC collector as a Scheduled Task and prepares the digest
    file the CloudWatch agent tails.

.DESCRIPTION
    THE AGENT IS THE TRANSPORT. THE COLLECTOR IS THE REDACTOR.

    Everything that decides *what leaves the device* happens in the collector script this
    task runs. The CloudWatch agent only tails one append-only file and ships whole lines.
    That split is deliberate, and it is why the agent is never pointed at the agentic
    tool's own config directory (`%USERPROFILE%\.quickwork\` and friends):

      * those files are REWRITTEN, not appended, so the agent would re-ship the whole file
        on every edit and the log group would fill with duplicates;
      * they carry MCP environment variable VALUES, which is exactly where credentials
        live, and shipping those into Logs is strictly worse than the risk being governed;
      * the agent has no inventory semantics at all -- no "file changed" event, no mtime,
        no listing -- so it cannot answer the question the surface actually asks.

    The agent-side `filters` in cloudwatch-agent-config-windows.json are defence in depth,
    not the control. They exist so that a BUG in the collector still cannot put a secret in
    CloudWatch Logs. A filter match drops the entire log event, i.e. one whole device
    record -- fail-closed by design. See README.md for the reconciliation procedure that
    detects a silent drop.

    This script does scheduling only. It makes no network calls. It is idempotent: run it
    every MDM cycle if you like.

.PARAMETER CollectorPath
    The collector script to run. Defaults to the sibling collect-euc-digest.ps1. Deploy the
    whole directory to a machine-wide path (ProgramData, not a user profile) before
    registering, so the task action does not point into someone's home directory.

.PARAMETER OmitHostname
    Register the task with the collector's -OmitHostname switch, so `endpoint.hostname`
    never leaves the device. The backend runs that field through mask_arn, which only
    shortens strings beginning with "arn:" and is a no-op on a hostname, so it reaches
    CloudWatch Logs and the API response verbatim -- this is the control, not the parser.
    Equivalent to AVA_EUC_OMIT_HOSTNAME=1 machine-wide, which the collector also honours;
    the switch is here so the estate's policy can be set without a machine-wide variable.
    Pair it with `{ip_address}` for log_stream_name, or the stream name reintroduces the
    hostname the record no longer carries.

.PARAMETER InstallAgentConfig
    Also stage cloudwatch-agent-config-windows.json and hand it to the CloudWatch agent
    with `append-config`. Off by default because it restarts the agent.

.PARAMETER ReplaceAgentConfig
    Use `fetch-config` instead of `append-config`. DESTRUCTIVE: fetch-config REPLACES the
    agent's whole configuration, so on a managed laptop that already ships other logs it
    silently stops shipping them. Only pass this on a device with no other CloudWatch
    agent configuration.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\schedule-windows.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\schedule-windows.ps1 -Remove
#>
[CmdletBinding()]
param(
    # Windows counterpart of collect-euc-digest.sh. Pass -CollectorPath if it lands under a
    # different name; this script refuses to register a task pointing at a missing file.
    [string] $CollectorPath    = (Join-Path $PSScriptRoot 'collect-euc-digest.ps1'),
    # Must match -DigestPath in collect-euc-digest.ps1 and file_path in
    # cloudwatch-agent-config-windows.json. Windows resolves case-insensitively, but the
    # agent matches its own patterns, so keep the casing identical in all three places.
    [string] $DigestDir        = 'C:\ProgramData\AVA',
    [string] $DigestFileName   = 'euc-agent-digest.log',
    [string] $TaskPath         = '\AVA\',
    [string] $TaskName         = 'Govern-EUC-Collector',
    [ValidateRange(1, 1440)]
    [int]    $IntervalMinutes  = 15,
    # Forwarded to the collector as -OmitHostname. Use it where the naming convention embeds
    # the username: `endpoint.hostname` goes through mask_arn in the backend, which only
    # shortens strings beginning with "arn:" and is a no-op on a hostname, so whatever the
    # collector emits reaches CloudWatch Logs and the API response verbatim. Equivalent to
    # setting AVA_EUC_OMIT_HOSTNAME=1 machine-wide, which the collector also honours.
    [switch] $OmitHostname,
    [switch] $InstallAgentConfig,
    [switch] $ReplaceAgentConfig,
    [switch] $Remove
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$DigestPath   = Join-Path $DigestDir $DigestFileName
$AgentCtl     = Join-Path $env:ProgramFiles 'Amazon\AmazonCloudWatchAgent\amazon-cloudwatch-agent-ctl.ps1'
$AgentConfig  = Join-Path $PSScriptRoot 'cloudwatch-agent-config-windows.json'
# Built from $env:ProgramData rather than hard-coded, and cased to match $DigestDir. Unlike
# file_path inside the agent config -- which the agent does not expand and so must stay
# literal -- this path is only ever consumed by this script and by the ctl command it runs,
# so on a relocated-ProgramData image it should follow the machine instead of pointing at a
# C:\ProgramData that may not be writable.
$StagedConfig = Join-Path $env:ProgramData 'AVA\euc-collector\cloudwatch-agent-config-windows.json'

function Write-Step { param([string] $Message) Write-Host "[euc-collector] $Message" }
function Write-Warn { param([string] $Message) Write-Warning "[euc-collector] $Message" }

# ---- Removal ---------------------------------------------------------------------------
# Deliberately leaves the digest file in place. It is the operator's only local copy of
# what was shipped, and it is the evidence you need if a record is ever disputed.
if ($Remove) {
    $existing = Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Confirm:$false
        Write-Step "Unregistered $TaskPath$TaskName."
    } else {
        Write-Step "No task at $TaskPath$TaskName; nothing to remove."
    }
    Write-Step "Digest left in place at $DigestPath (delete it yourself if you mean to)."
    exit 0
}

# ---- Preconditions ---------------------------------------------------------------------
# Fail loudly HERE rather than let a scheduled task fail silently every 15 minutes. The
# collector is allowed to exit 0 when a tool is absent; a missing collector is a different
# thing and must not be registered.
if (-not (Test-Path -LiteralPath $CollectorPath -PathType Leaf)) {
    throw "Collector script not found at '$CollectorPath'. Pass -CollectorPath, or deploy the euc-collector directory before registering."
}
$CollectorPath = (Resolve-Path -LiteralPath $CollectorPath).Path

# The agent config hard-codes C:\ProgramData because file_path does not expand environment
# variables. On a relocated-ProgramData image the paths diverge and the agent silently
# tails nothing, so say so now rather than debug an empty log group later.
if ($env:ProgramData -and $env:ProgramData -ne 'C:\ProgramData') {
    Write-Warn "ProgramData resolves to '$env:ProgramData' but the agent config hard-codes 'C:\ProgramData'. Edit file_path in cloudwatch-agent-config-windows.json to match, or the agent will tail nothing."
}

# Same class of silent failure, one level up: -DigestDir / -DigestFileName move the file this
# script creates and ACLs, and the task action below passes the result to the collector with
# -DigestPath, but the agent config cannot expand anything and names one literal path. Say so
# here rather than let an operator debug an empty log group. Mirrors the equivalent check in
# schedule-unix.sh.
$AgentConfigPath = 'C:\ProgramData\AVA\euc-agent-digest.log'
if ($DigestPath -ne $AgentConfigPath) {
    Write-Warn "Digest path is '$DigestPath' but cloudwatch-agent-config-windows.json names '$AgentConfigPath'. Edit file_path to match or the agent will tail nothing."
}

# ---- Digest file -----------------------------------------------------------------------
# One machine-wide file, and the agent config names it without a wildcard. That is not
# cosmetic: AWS documents that when file_path contains a wildcard and several matching files
# in DIFFERENT directories change within a short period, the agent ships only the most
# recently modified one. A per-user glob would be exactly that shape, with every user's task
# firing on the same quarter hour -- so on a shared device it could silently drop all but one
# person's digest, and a missing record reads as a clean endpoint. Making this path writable
# by the collector's user is what keeps the fleet off that shape.
#
# Pre-creating the file also stops the agent logging a missing-file warning on every scan,
# and lets us fix the ACL once instead of inheriting whatever the collector runs under.
if (-not (Test-Path -LiteralPath $DigestDir -PathType Container)) {
    New-Item -ItemType Directory -Path $DigestDir -Force | Out-Null
    Write-Step "Created $DigestDir."
}
if (-not (Test-Path -LiteralPath $DigestPath -PathType Leaf)) {
    New-Item -ItemType File -Path $DigestPath -Force | Out-Null
    Write-Step "Created empty digest at $DigestPath."
}

# The collector runs as the signed-in user (it has to: the state it reads lives in that
# user's profile), while the CloudWatch agent runs as LocalSystem and can read anything.
# So the only grant needed is append/modify for the user. /grant:r replaces this
# identity's ACE rather than stacking a new one on every run, which also means a second
# collector user's ACE from their own install survives this run untouched.
#
# The second call is the one that matters for disclosure. A directory under C:\ProgramData
# INHERITS an ACE granting BUILTIN\Users read, so granting the collector user Modify and
# stopping there left one user's digest readable by every account on the machine -- and the
# digest carries principal (a directory identity), hostname, granted-folder basenames,
# environment variable NAMES and permission modes. /inheritance:r drops those inherited
# ACEs. It also drops the inherited SYSTEM and Administrators grants, so both have to be
# named explicitly, and they are named by SID rather than by name so this does not break on
# a localised Windows build: S-1-5-18 is LocalSystem, the account the CloudWatch agent
# service runs as and therefore the only reader that has to keep working, and
# S-1-5-32-544 is Administrators, kept so support can still read the evidence file.
#
# Grant first, restrict second: if the second call fails the directory is merely as
# permissive as it was before, never locked away from the agent.
#
# On a shared device where two people both installed, each has an explicit Modify ACE, so
# they can still read each other's lines in the one shared digest. This closes the much
# wider hole -- every OTHER account on the box, including ones that never ran the collector.
#
# The collector user's Modify is (OI)(NP), NOT (OI)(CI). It must not descend into
# SUBDIRECTORIES of $DigestDir, because $StagedConfig lives in one of them
# (AVA\euc-collector\) and so does the collector script itself. The CloudWatch agent runs
# as LocalSystem and loads that staged config: a non-admin who can rewrite it can have the
# agent tail any file on the device -- a raw mcp_config.json with its env VALUES, for
# instance -- and ship it to CloudWatch Logs with the exclude filters removed. That turns
# the one grant this script has to make into a privilege escalation with log exfiltration
# on the end of it. An inheritable Modify would also let one collector user rewrite the
# script that every other user's scheduled task runs.
#
# Measured with icacls: (OI)(CI)M leaves the identity (I)(M) on
# euc-collector\cloudwatch-agent-config-windows.json, and (OI) alone does too -- a
# subdirectory still takes an inherit-only copy that reaches the files inside it. (NP) is
# what stops the descent. (RX,WD) on the folder itself is what remains needed: create the
# digest, and create the .1 archive that rotation renames it to.
#
# The third ACE, (OI)(CI)(IO)(RX), is what keeps the /inheritance:r below from breaking the
# task. Dropping the inherited ACEs also drops BUILTIN\Users read from every subdirectory,
# and the collector script the task runs as this limited user normally lives in one of them
# (euc-collector\), so without an explicit read grant the scheduled task would stop being
# able to read its own script. Read, deliberately, and not write.
#
# Verified as a standard user against this exact ACE set: append to the digest OK, rename
# the digest for rotation OK, read the collector script OK, overwrite the collector script
# DENIED, create a new file next to it DENIED.
#
# Consequence to know: -InstallAgentConfig now needs elevation, because staging into
# euc-collector\ is a write into a subdirectory. It restarts the agent service anyway, so it
# already did.
$identity = "$env:USERDOMAIN\$env:USERNAME"
try {
    & icacls.exe $DigestDir /grant:r "${identity}:(RX,WD)" "${identity}:(OI)(CI)(IO)(RX)" "${identity}:(OI)(NP)(M)" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls grant exit $LASTEXITCODE" }
    Write-Step "Granted Modify on the digest files in $DigestDir to $identity (plus LocalSystem and Administrators). Subdirectories get read only: the staged CloudWatch agent config lives in one, and the agent that loads it runs as LocalSystem."
} catch {
    Write-Warn "Could not set the ACL on $DigestDir ($_). If the collector cannot append, re-run this script elevated."
}
try {
    & icacls.exe $DigestDir /inheritance:r | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls inheritance exit $LASTEXITCODE" }
    Write-Step "Removed inherited ACEs from $DigestDir, so BUILTIN\Users can no longer read the digest."
} catch {
    Write-Warn "Could not remove inherited ACEs from $DigestDir ($_). The digest stays readable by every local account on this device, which on a shared machine discloses one user's principal, hostname, granted folders and env var names. Re-run this script elevated, or restrict it through your MDM."
}

# ---- Scheduled Task ---------------------------------------------------------------------
# -NoProfile because a user profile script must never be able to change what the collector
# does. -NonInteractive so a stray Read-Host cannot hang the task until the next interval.
#
# -DigestPath is passed EXPLICITLY. The collector has its own default and would otherwise
# keep writing C:\ProgramData\AVA\euc-agent-digest.log no matter what -DigestDir said -- so
# this script would have created and ACL'd one path while the collector wrote another, and
# the only symptom would be an unwritable digest or an empty log group.
$action = New-ScheduledTaskAction `
    -Execute (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
    -Argument ("-NoProfile -NonInteractive -ExecutionPolicy Bypass " +
               "-File `"$CollectorPath`" -DigestPath `"$DigestPath`"" +
               $(if ($OmitHostname) { ' -OmitHostname' } else { '' })) `
    -WorkingDirectory (Split-Path -Parent $CollectorPath)

# A -Once trigger with a repetition is the only shape that gives a sub-daily interval.
# RepetitionDuration must be finite on some Windows builds, so 10 years stands in for
# "forever" -- long enough that the device will be retired first.
$trigger = New-ScheduledTaskTrigger `
    -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) `
    -RepetitionDuration (New-TimeSpan -Days 3650)

# Jitter matters at fleet scale: 10k devices all reading config and appending on the
# quarter hour is a self-inflicted PutLogEvents throttle.
if ($trigger.PSObject.Properties.Name -contains 'RandomDelay') {
    $trigger.RandomDelay = 'PT2M'
}

# StartWhenAvailable catches the run missed while the laptop was asleep -- without it a
# device that only wakes between quarter-hours reports nothing and reads as a clean
# endpoint, which is the exact misreading this surface exists to prevent.
# IgnoreNew rather than Parallel: two collectors appending to one digest interleave lines.
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

# Interactive, and deliberately NOT -RunLevel Highest. The collector reads one user's
# profile and appends one line; nothing it does needs administrator, and a 15-minute
# elevated task that parses attacker-writable JSON is a worse trade than the data is worth.
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited

# A Scheduled Task is machine-wide but this one runs as ONE user, and -Force below replaces
# whatever is already registered under this name. On a shared device the second person to run
# this script would therefore silently unregister the first person's collector, and that
# device's other user would simply stop appearing -- which the surface reads as a clean
# endpoint. Unix has no equivalent problem: a LaunchAgent, a systemd --user timer and a user
# crontab are all per-user by construction.
$existingTask = Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
    $existingUser = $existingTask.Principal.UserId
    if ($existingUser -and ($existingUser -ne $identity)) {
        Write-Warn "$TaskPath$TaskName is already registered for '$existingUser' and is about to be replaced with one that runs as '$identity'. $existingUser then stops being collected on this device. If both accounts need collecting, re-run with a per-user -TaskName (for example -TaskName 'Govern-EUC-Collector-$env:USERNAME')."
    }
}

try {
    Register-ScheduledTask `
        -TaskPath $TaskPath -TaskName $TaskName `
        -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
        -Description "AVA Govern: collect redacted agentic-tool state into $DigestPath for the CloudWatch agent to ship." `
        -Force | Out-Null
} catch {
    throw "Could not register $TaskPath$TaskName ($_). Creating a task folder usually needs elevation -- re-run this script elevated, or deploy the task through your MDM."
}
Write-Step "Registered $TaskPath$TaskName, every $IntervalMinutes minute(s) as $identity."

# ---- CloudWatch agent configuration (opt-in) --------------------------------------------
if ($InstallAgentConfig) {
    if (-not (Test-Path -LiteralPath $AgentCtl -PathType Leaf)) {
        throw "CloudWatch agent control script not found at '$AgentCtl'. Install the agent first; the Scheduled Task above is registered and will keep writing the digest until you do."
    }
    if (-not (Test-Path -LiteralPath $AgentConfig -PathType Leaf)) {
        throw "Agent config not found at '$AgentConfig'."
    }

    # Staged outside the agent's own config directory on purpose: AWS documents that the
    # agent may remove the file at that location during restarts and config updates, which
    # turns a reboot into a silently unconfigured device.
    New-Item -ItemType Directory -Path (Split-Path -Parent $StagedConfig) -Force | Out-Null
    Copy-Item -LiteralPath $AgentConfig -Destination $StagedConfig -Force

    $verb = if ($ReplaceAgentConfig) { 'fetch-config' } else { 'append-config' }
    if ($ReplaceAgentConfig) {
        Write-Warn "fetch-config REPLACES the agent's entire configuration. Any other log or metric this device ships will stop."
    }
    # -m onPremise is the mode for anything that is not an EC2 instance, which is every
    # workstation this collector targets.
    #
    # The result is CHECKED. $ErrorActionPreference = 'Stop' does not catch a non-zero exit
    # from another script or a native command, so this previously printed "Ran ..." whether
    # the agent took the config or rejected it -- an install that reads as done while the
    # device ships nothing is the exact failure this whole file is written to avoid.
    # LASTEXITCODE is zeroed first so a stale 0 from icacls above cannot stand in for a
    # result the ctl script never returned.
    $global:LASTEXITCODE = 0
    $ctlOutput = & $AgentCtl -a $verb -m onPremise -s -c "file:$StagedConfig" 2>&1
    $ctlExit   = $LASTEXITCODE
    foreach ($line in $ctlOutput) { Write-Host "  $line" }
    if ($ctlExit -ne 0) {
        throw "amazon-cloudwatch-agent-ctl -a $verb exited $ctlExit. The Scheduled Task is registered and the digest keeps growing locally, but nothing is shipping. Fix the agent, then re-run with -InstallAgentConfig."
    }
    Write-Step "Ran amazon-cloudwatch-agent-ctl -a $verb -m onPremise -s -c file:$StagedConfig"
    # The ctl script does not always set an exit code, so a zero above is necessary and not
    # sufficient. This is the statement that actually proves the agent is running the config.
    Write-Step "Confirm the agent took it: & '$AgentCtl' -a status"
} else {
    Write-Step 'Agent config NOT installed (pass -InstallAgentConfig). To do it by hand:'
    Write-Host ""
    Write-Host "  Copy-Item '$AgentConfig' '$StagedConfig' -Force"
    # Printed exactly as this script would run it. The earlier form put the quotes inside the
    # argument (file:'...'), which is not the same token and is not what is tested above.
    Write-Host "  & '$AgentCtl' -a append-config -m onPremise -s -c `"file:$StagedConfig`""
    Write-Host ""
}

# The agent reads its Region and credentials from common-config.toml in onPremise mode --
# the `region` field inside the JSON config is documented as unused off EC2. A device with
# no profile ships nothing and reports no error worth noticing.
$commonConfig = Join-Path $env:ProgramData 'Amazon\AmazonCloudWatchAgent\common-config.toml'
if (-not (Test-Path -LiteralPath $commonConfig -PathType Leaf)) {
    Write-Warn "No common-config.toml at $commonConfig. In onPremise mode the agent takes its Region and credentials from the AmazonCloudWatchAgent profile there, not from the JSON config. Without it nothing reaches /ava/govern/euc/agent-digest."
}

Write-Step "Done. Verify with: Get-ScheduledTaskInfo -TaskPath '$TaskPath' -TaskName '$TaskName'"

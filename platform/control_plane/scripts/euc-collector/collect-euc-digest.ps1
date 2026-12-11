#Requires -Version 5.1
<#
.SYNOPSIS
    Device-side collector for AVA Govern -> EUC. Appends one redacted JSON line per
    agentic end-user tool to a digest file that the CloudWatch agent tails.

.DESCRIPTION
    Reads on-device configuration for agentic end-user tooling, maps what it finds to
    the capability enum in backend/src/models/govern_euc.py, redacts it, and appends one
    JSON object per line to $DigestPath. The CloudWatch agent ships that file to log
    group /ava/govern/euc/agent-digest, and CloudWatchLogsCollector reads it back with
    Logs Insights (see backend/src/services/govern_euc_collectors.py, _record_from_object).

    Why a script and not "point the agent at the config directory": the agent is a log
    tailer. Config files are rewritten rather than appended, so the agent would re-ship
    whole files on every edit; it has no inventory semantics; and raw agentic-tool config
    contains MCP environment variable VALUES, which is where credentials live. So the
    device redacts first and the agent tails the redacted result.

    The agent config that tails this file is cloudwatch-agent-config-windows.json in this
    directory, installed by schedule-windows.ps1 -InstallAgentConfig. Do NOT hand-write a
    collect_list entry from a fragment pasted out of a comment: the shipped entry carries a
    `filters` array (defence in depth against a bug in THIS script putting a secret in
    CloudWatch Logs), an entry without one ships that path unfiltered, and a fragment in a
    comment is the one copy that drifts. `log_stream_name` in particular is a deployment
    decision with a documented trap on a non-EC2 device - see README.md section 6 before
    changing it, and do not substitute `{hostname}`, which resolves from EC2 instance
    metadata and fails on a laptop for the same reason `{instance_id}` does.

    One event per line is a hard requirement of that transport, hence -Compress
    everywhere and the single-line assertion in Write-DigestLine.

.NOTES
    ABSOLUTE RULE - redaction. This script never emits an environment variable VALUE, a
    token, a password, an API key, a connection string or file content. Environment
    variables are reported as NAMES and a COUNT. A bug here ships customer credentials
    into CloudWatch Logs across the whole fleet, which is strictly worse than the risk
    being governed. Absolute paths are reduced to a basename, because they carry the
    account name of the person on the device.

    Safe to run every 15 minutes from Task Scheduler or SSM. Idempotent, no network
    calls, append-only. An absent tool is not an error: the script emits nothing for it
    and exits 0.

    A record is emitted ONLY when at least one capability was actually evidenced. A row
    with an empty capability list would be unscoreable downstream, and "installed, and we
    could not see what it can do" is a collector gap to fix rather than a digest line to
    ship.

.PARAMETER DigestPath
    Digest file the CloudWatch agent tails. Directory is created if absent.

.PARAMETER MaxDigestBytes
    Rotation threshold. A laptop must not accumulate an unbounded log. Floored at 400 KB so
    that half of it - the in-place trim's byte budget - still exceeds $MAX_LINE_BYTES. Below
    that floor a single digest line could not fit in the budget, and since a line is never
    split (a truncated JSON event is unparseable, not smaller) the trim would leave the file
    above the threshold and re-trim on every run.

.PARAMETER KeepLines
    UPPER bound on the lines retained by the in-place trim fallback when rotation by rename
    is blocked. The trim is also bounded to half of -MaxDigestBytes, and that bound usually
    binds first: a digest line runs ~5 KB, so 400 lines is ~2 MB against a 1 MB threshold.
    Without the byte bound the trim leaves the file above the threshold and never converges.

.PARAMETER AllUsers
    Collect for every user profile on the device rather than only the caller's. Implied
    when running as SYSTEM, because SYSTEM has no .quickwork of its own and a collector
    that silently finds nothing is the failure mode this flag exists to prevent.

.PARAMETER OmitHostname
    Omit endpoint.hostname from the digest. Also honoured as AVA_EUC_OMIT_HOSTNAME=1, the
    same variable collect-euc-digest.sh reads, so an MDM sets the estate's policy once for
    both platforms. Use it where the naming convention embeds the username
    (jsmith-laptop): the backend runs hostname through mask_arn, which only shortens
    strings beginning with "arn:" and is a NO-OP on a hostname, so whatever this script
    emits reaches CloudWatch Logs and the API response verbatim. endpoint_id is the merge
    key, so the hostname is convenience and never the join.

.PARAMETER DryRun
    Write the digest lines to stdout and touch no file. Use this to review exactly what
    would leave the device before enabling the scheduled task.

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\collect-euc-digest.ps1 -DryRun -Verbose
#>

[CmdletBinding()]
param(
    [string] $DigestPath = 'C:\ProgramData\AVA\euc-agent-digest.log',
    # 409600 = 2 * $MAX_LINE_BYTES. See .PARAMETER MaxDigestBytes: a smaller cap cannot be
    # honoured without splitting a JSON line, so it is rejected here rather than silently
    # producing a file that never gets under its own threshold.
    [ValidateRange(409600, 2147483647)]
    [int]    $MaxDigestBytes = 1048576,
    [ValidateRange(1, 1000000)]
    [int]    $KeepLines = 400,
    [switch] $AllUsers,
    [switch] $OmitHostname,
    [switch] $DryRun
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Every emitted string is built with the invariant culture. On a th-TH or ar-SA device a
# culture-sensitive ToString() renders a Buddhist or Hijri year, which parses as a
# timestamp centuries away and silently drops the record out of the query window.
$script:Inv = [System.Globalization.CultureInfo]::InvariantCulture

# Exit codes. 0 also covers "nothing installed" - that is a clean run, not a failure, and
# a non-zero exit there would show up as a broken scheduled task on every clean device.
$script:EXIT_OK = 0
$script:EXIT_DIGEST_UNWRITABLE = 3

# Hostname egress, resolved once. The switch and AVA_EUC_OMIT_HOSTNAME=1 are equivalent
# because collect-euc-digest.sh reads that variable and README section 6 names it as THE
# control for an estate whose hostnames embed the username - a Windows fleet that set it and
# got no effect would believe hostnames were suppressed while every device shipped them.
# There is no parser-side safety net: `endpoint.hostname` goes through mask_arn, which only
# shortens strings beginning with "arn:", so a hostname reaches CloudWatch Logs and the API
# response verbatim. When set, the key is OMITTED rather than emitted empty - the parser
# builds the field only when it is truthy, and an absent hostname is the honest shape.
$script:SuppressHostname = ($OmitHostname -or ("$env:AVA_EUC_OMIT_HOSTNAME" -eq '1'))

# ─────────────────────────────────────────────────────────────────────────────────────
# Contract constants. These strings are the wire format; the backend parses them with
# enum lookups that raise on anything unrecognised, so they are not free text.
# ─────────────────────────────────────────────────────────────────────────────────────

$CAP_CODE_AUTHORING       = 'code_authoring'
$CAP_AUTOMATION_AUTHORING = 'automation_authoring'
$CAP_DATA_SOURCE_BINDING  = 'data_source_binding'
$CAP_LOCAL_EXEC           = 'local_exec'
$CAP_LOCAL_FILE_READ      = 'local_file_read'
$CAP_TEMP_DIR_ACCESS      = 'temp_dir_access'
$CAP_REMOTE_MCP           = 'remote_mcp'
$CAP_SAAS_CONNECTOR       = 'saas_connector'
$CAP_MAIL_SEND            = 'mail_send'
$CAP_SCHEDULED_AUTONOMY   = 'scheduled_autonomy'
$CAP_KNOWLEDGE_INDEX      = 'knowledge_index'
# agent_publishing is deliberately never emitted from a device. Sharing an authored agent
# with colleagues is a server-side fact; nothing in the on-device config records it, and
# inferring it from "an agent exists" would invent the blast-radius finding.

$PERM_ALWAYS_ALLOW  = 'always_allow'
$PERM_ASK_EACH_TIME = 'ask_each_time'
$PERM_ALWAYS_DENY   = 'always_deny'
$PERM_UNKNOWN       = 'unknown'

# Ordered to match _PERMISSION_MULTIPLIER in govern_euc_service.py (allow 1.0, unknown
# 0.7, ask 0.5, deny 0.0). Merging two sightings of one capability keeps the higher
# entry, so a weaker signal can never talk a stronger one down.
$script:PermSeverity = @{
    $PERM_ALWAYS_ALLOW  = 3
    $PERM_UNKNOWN       = 2
    $PERM_ASK_EACH_TIME = 1
    $PERM_ALWAYS_DENY   = 0
}

$ID_FEDERATED      = 'federated'
$ID_INFERRED       = 'inferred'
$ID_UNATTRIBUTABLE = 'unattributable'

# Emission caps. Keep a digest line in the low kilobytes: a CloudWatch Logs event is
# capped at 256 KB and a truncated JSON line is not a smaller record, it is an unparseable
# one, so the caps are applied while building rather than to the finished string.
$MAX_TEXT_LEN      = 320
# Evidence and detail get their own, larger caps. Two sightings of one capability merge
# into one entry, and a cap tight enough to truncate the merge cost the "(names only,
# values never collected)" disclaimer off the end of a detail string during testing -
# i.e. the shortest cap silently removed the sentence that tells a reviewer the emission
# is safe.
$MAX_EVIDENCE_LEN  = 700
$MAX_DETAIL_LEN    = 700
$MAX_NAMES_LISTED  = 8
$MAX_ENV_NAMES     = 12
$MAX_ARGS_LISTED   = 4
$MAX_LINE_BYTES    = 204800
$MAX_JSON_FILE_KB  = 4096

# ─────────────────────────────────────────────────────────────────────────────────────
# Safe property access
#
# StrictMode 2.0 throws PropertyNotFoundException for a missing property on a
# PSCustomObject AND for a missing hashtable key (verified on 5.1.26100). Every value
# below comes from third-party JSON whose shape varies by product version, so all reads
# go through here. Dropping StrictMode instead would trade these throws for silent
# $nulls, which is how a renamed config key becomes "this device has no MCP servers".
# ─────────────────────────────────────────────────────────────────────────────────────

function Get-Prop {
    param($Object, [string] $Name)
    if ($null -eq $Object) { return $null }
    if ($Object -is [System.Collections.IDictionary]) {
        if ($Object.Contains($Name)) { return $Object[$Name] }
        return $null
    }
    $p = $Object.PSObject.Properties[$Name]
    if ($null -eq $p) { return $null }
    return $p.Value
}

function Get-PropNames {
    param($Object)
    if ($null -eq $Object) { return @() }
    if ($Object -is [System.Collections.IDictionary]) { return @($Object.Keys) }
    # @() is load bearing: .PSObject.Properties.Count on a property collection projects
    # Count over each member instead of counting the collection.
    return @($Object.PSObject.Properties | ForEach-Object { $_.Name })
}

function Test-Truthy {
    param($Value)
    if ($null -eq $Value) { return $false }
    if ($Value -is [bool]) { return $Value }
    $s = [string] $Value
    return ($s -match '^(?i:true|1|yes|on|enabled|auto|allow|always)$')
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Redaction
# ─────────────────────────────────────────────────────────────────────────────────────

# Key names whose VALUE must never leave the device. Matched against config keys, env var
# names and arguments shaped like key=value.
$script:SecretKeyPattern =
    '(?i)(secret|token|passw|pwd|api[_-]?key|apikey|credential|auth|bearer|session|cookie|' +
    'private[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|signature|sas|' +
    'connection[_-]?string|conn[_-]?str|dsn|license|licence|pat|jwt)'

# A flag whose NEXT argument is the credential. This one is positional on purpose: in a
# `--token <value>` pair the value carries no marker at all - typically short, no [=:]
# separator, no path, and not enough entropy for the long-run test - so every per-argument
# check below passes it, and the agent-side exclude filters key on
# `<secret-word>...[:=]...` which a SPACE-separated pair does not match either. It has to
# be dropped for standing after the flag, or it ships. Over-matching here costs one
# argument sample; under-matching ships a credential to the whole fleet's log group.
# `e`/`env` is in the list because `docker run -e GITHUB_TOKEN ...` is the common stdio
# MCP shape, and the env NAMES are already collected from the env block.
$script:SecretFlagPattern =
    '(?i)^-{1,2}(p|pw|pass|passwd|password|k|key|api[_-]?key|apikey|t|token|secret|' +
    'client[_-]?secret|cred|creds|credential|auth|authorization|bearer|h|header|headers|' +
    'u|user|username|conn|connection[_-]?string|conn[_-]?str|dsn|jwt|pat|sas|session|' +
    'cookie|signature|private[_-]?key|access[_-]?key|secret[_-]?key|license|licence|' +
    'e|env|environment)$'

# Anything that looks like material rather than a name: long opaque runs, PEM blocks, a
# URL carrying inline credentials, an AWS access key id.
$script:SecretValuePattern =
    '(?i)(-----BEGIN [A-Z ]*PRIVATE KEY|eyJ[A-Za-z0-9_-]{10,}|' +
    '\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\b[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@)'

function Test-SecretLike {
    param([string] $Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
    if ($Value -match $script:SecretValuePattern) { return $true }
    if ($Value -match $script:SecretKeyPattern -and $Value -match '[=:]') { return $true }
    # A long unbroken run of base64/hex with no separators is material, not a name. The
    # 28-char floor is above realistic package names (@scope/name-mcp-server) and below
    # every token format worth worrying about.
    if ($Value -match '^[A-Za-z0-9+/=_-]{28,}$' -and $Value -match '[0-9]' -and
        $Value -match '[A-Za-z]') { return $true }
    return $false
}

function Protect-Text {
    param([string] $Value, [int] $MaxLength = $MAX_TEXT_LEN)
    if ([string]::IsNullOrEmpty($Value)) { return '' }
    $s = $Value

    # Absolute paths first: they carry the account name of the person on the device, and
    # the digest is fleet-wide. A basename keeps the governance signal (which file) and
    # drops the identity. UNC shares lose the server name for the same reason.
    $s = [regex]::Replace($s, '(?i)\\\\[^\s\\]+\\[^\s\\]*(\\[^\s\\]*)*', {
        param($m) '...\' + (Split-Path -Leaf ($m.Value -replace '\\+$', ''))
    })
    $s = [regex]::Replace($s, '(?i)\b[a-z]:\\[^\s"'';|]*', {
        param($m) '...\' + (Split-Path -Leaf ($m.Value -replace '\\+$', ''))
    })
    $s = [regex]::Replace($s, '(?i)(^|\s)(/[^\s"'';|]{2,})', {
        param($m) $m.Groups[1].Value + '.../' + (Split-Path -Leaf $m.Groups[2].Value)
    })

    # key=value / key: value where the key names a secret. The key survives; the value
    # does not. This is the only shape in which a value is ever echoed at all.
    #
    # The separator is dropped rather than kept with a placeholder after it. The
    # CloudWatch agent config alongside this script carries a defence-in-depth exclude
    # filter for `<secret-word>...[:=]...<8+ non-space chars>`, and a marker like
    # `TOKEN=[redacted]` matches it - so the agent would silently drop the whole event on
    # account of this script's own redaction. Emitting no separator keeps the two layers
    # from fighting, and reads better for a human besides.
    $s = [regex]::Replace(
        $s, ('(' + $script:SecretKeyPattern + '[A-Za-z0-9_.-]*)\s*[=:]\s*[^\s,;]+'),
        '$1 (value withheld)')
    $s = [regex]::Replace($s, $script:SecretValuePattern, '(redacted)')

    # Control characters would break the one-event-per-line contract even after JSON
    # escaping made them legal, because a reviewer reads these strings verbatim.
    $s = [regex]::Replace($s, '[\x00-\x1F\x7F]', ' ')
    $s = [regex]::Replace($s, '\s{2,}', ' ').Trim()

    # ASCII ellipsis, not U+2026. Keeping every emitted string in ASCII means the digest
    # line is byte-identical however the CloudWatch agent and Logs Insights handle
    # encoding, and there is no upside to a prettier character in a machine-read log.
    if ($s.Length -gt $MaxLength) { $s = $s.Substring(0, $MaxLength - 3) + '...' }
    return $s
}

function Protect-Leaf {
    param([string] $Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
    $p = $Path.Trim('"', "'", ' ')
    if ($p -match '[\\/]') {
        try { $p = Split-Path -Leaf ($p -replace '[\\/]+$', '') } catch { $p = 'unnamed' }
    }
    return Protect-Text $p 96
}

function Protect-Url {
    param([string] $Url)
    # Scheme and host only. The path and query of an MCP endpoint routinely carry the
    # session token that authorises it, so neither is emitted.
    if ([string]::IsNullOrWhiteSpace($Url)) { return '' }
    try {
        $u = [uri] $Url
        return Protect-Text ($u.Scheme + '://' + $u.Host) 96
    } catch {
        return 'unparseable-url'
    }
}

# ─────────────────────────────────────────────────────────────────────────────────────
# File reading
# ─────────────────────────────────────────────────────────────────────────────────────

function Read-JsonFile {
    param([string] $Path)
    # Never throws. A config file that a product rewrote mid-read, or wrote in a shape
    # this version does not know, must cost one capability and not the whole run.
    try {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
        $item = Get-Item -LiteralPath $Path
        if ($item.Length -eq 0) { return $null }
        if ($item.Length -gt ($MAX_JSON_FILE_KB * 1024)) {
            Write-Verbose ("Skipping oversized config " + (Protect-Leaf $Path) +
                           " (" + [int] ($item.Length / 1024) + " KB)")
            return $null
        }
        return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
    } catch {
        # Observed in the wild: an mcpServers map containing an empty-string key makes
        # ConvertFrom-Json raise PSArgumentException and lose the WHOLE file, not just
        # that entry, because PowerShell cannot name a property "". Logged rather than
        # swallowed so the gap is attributable to the config and not to this collector.
        Write-Verbose ("Unparseable config " + (Protect-Leaf $Path) + ": " +
                       $_.Exception.GetType().Name +
                       ". Its contents contribute nothing to this digest.")
        return $null
    }
}

function Get-FileInfoSafe {
    param([string] $Path)
    try {
        if (-not (Test-Path -LiteralPath $Path)) { return $null }
        return (Get-Item -LiteralPath $Path)
    } catch { return $null }
}

function Format-Utc {
    param($Value)
    # Returns an ISO-8601 Z string, or $null. $null means unobserved and the backend
    # renders it as such; a fabricated "now" would read as "used a moment ago".
    if ($null -eq $Value -or ($Value -is [string] -and [string]::IsNullOrWhiteSpace($Value))) {
        return $null
    }
    try {
        if ($Value -is [datetime]) { $dt = $Value }
        else { $dt = [datetime]::Parse([string] $Value, $script:Inv) }
        # Product state files write naive local timestamps (no offset), so an unspecified
        # kind is treated as local. Stated rather than hidden because it is an assumption:
        # a device in a non-UTC zone would otherwise be reported hours out.
        if ($dt.Kind -eq [System.DateTimeKind]::Unspecified) {
            $dt = [datetime]::SpecifyKind($dt, [System.DateTimeKind]::Local)
        }
        $utc = $dt.ToUniversalTime()
        $now = [datetime]::UtcNow
        # A clock-skewed device must not report a capability exercised in the future.
        if ($utc -gt $now) { $utc = $now }
        return $utc.ToString('yyyy-MM-ddTHH:mm:ssZ', $script:Inv)
    } catch { return $null }
}

function Get-NowUtc {
    return ([datetime]::UtcNow).ToString('yyyy-MM-ddTHH:mm:ssZ', $script:Inv)
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Capability accumulation
#
# One entry per capability enum value per record. score_record() sums a weight per
# capability ENTRY, so emitting local_exec twice for two MCP servers would double the
# highest weight in the enum and inflate the device's risk score. Counts belong in
# `detail`, not in repeated entries.
# ─────────────────────────────────────────────────────────────────────────────────────

function New-CapabilityBag {
    # The comma is required. PowerShell enumerates a returned collection, so an empty
    # List comes back as $null and a one-element List comes back as its element - the
    # same unrolling that collapses `capabilities` to a JSON object, one layer earlier.
    $bag = New-Object 'System.Collections.ArrayList'
    return , $bag
}

function Add-Capability {
    param(
        [Parameter(Mandatory = $true)] $Bag,
        [Parameter(Mandatory = $true)] [string] $Capability,
        [Parameter(Mandatory = $true)] [string] $Permission,
        [Parameter(Mandatory = $true)] [string] $Evidence,
        [string] $Detail,
        [string] $LastExercised
    )
    $existing = $null
    foreach ($c in $Bag) { if ($c.capability -eq $Capability) { $existing = $c; break } }

    if ($null -eq $existing) {
        $entry = [ordered]@{
            capability     = $Capability
            permission     = $Permission
            evidence       = (Protect-Text $Evidence $MAX_EVIDENCE_LEN)
            detail         = $(if ([string]::IsNullOrWhiteSpace($Detail)) { $null }
                               else { Protect-Text $Detail $MAX_DETAIL_LEN })
            last_exercised = $(if ([string]::IsNullOrWhiteSpace($LastExercised)) { $null }
                               else { $LastExercised })
        }
        $Bag.Add($entry) | Out-Null
        return
    }

    if ($script:PermSeverity[$Permission] -gt $script:PermSeverity[$existing.permission]) {
        $existing.permission = $Permission
    }
    $existing.evidence = Protect-Text ($existing.evidence + ' ' + $Evidence) $MAX_EVIDENCE_LEN
    if (-not [string]::IsNullOrWhiteSpace($Detail)) {
        if ([string]::IsNullOrWhiteSpace([string] $existing.detail)) {
            $existing.detail = Protect-Text $Detail $MAX_DETAIL_LEN
        } else {
            $existing.detail = Protect-Text (
                [string] $existing.detail + '; ' + $Detail) $MAX_DETAIL_LEN
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($LastExercised)) {
        if ([string]::IsNullOrWhiteSpace([string] $existing.last_exercised) -or
            $LastExercised -gt [string] $existing.last_exercised) {
            $existing.last_exercised = $LastExercised
        }
    }
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Endpoint identity
# ─────────────────────────────────────────────────────────────────────────────────────

function Get-RegValue {
    param([string] $Path, [string] $Name)
    try {
        if (-not (Test-Path -LiteralPath $Path)) { return $null }
        return (Get-Prop (Get-ItemProperty -LiteralPath $Path -ErrorAction Stop) $Name)
    } catch { return $null }
}

function Get-SsmManagedInstanceId {
    # SSM Agent keeps its registration in two places depending on how the node was
    # registered. The hybrid-activation file is the documented store and carries the
    # mi- id; the registry path exists on some agent versions. Both are probed and the
    # value is shape-checked, because an endpoint_id that is not actually the SSM id
    # would silently fail to reconcile against SsmInventoryCollector's rows.
    $candidates = @()
    $reg = Join-Path $env:ProgramData 'Amazon\SSM\InstanceData\registration'
    $regJson = Read-JsonFile $reg
    if ($null -ne $regJson) {
        $candidates += @([string] (Get-Prop $regJson 'ManagedInstanceID'))
        $candidates += @([string] (Get-Prop $regJson 'instanceID'))
    }
    foreach ($key in @('HKLM:\SOFTWARE\Amazon\SSM', 'HKLM:\SOFTWARE\Amazon\SSM\Registration')) {
        foreach ($name in @('ManagedInstanceID', 'InstanceId', 'InstanceID')) {
            $candidates += @([string] (Get-RegValue $key $name))
        }
    }
    foreach ($c in $candidates) {
        if (-not [string]::IsNullOrWhiteSpace($c) -and $c -match '^(mi|i)-[0-9a-f]{8,}$') {
            return $c
        }
    }
    return $null
}

function Get-MdmProvider {
    # Only a real management authority counts. Every Windows 11 device carries
    # Enrollments subkeys for "Local Authority", "Cloud Authority" and "Deploy Authority"
    # with EnrollmentState=1; treating those as MDM would report the whole fleet as
    # managed, and `managed:true` is what tells AVA the permission states are measured
    # rather than assumed. Verified against a real device: the genuine entry here is
    # ProviderID=WMI_Bridge_SCCM_Server, EnrollmentType=12.
    try {
        $root = 'HKLM:\SOFTWARE\Microsoft\Enrollments'
        if (-not (Test-Path -LiteralPath $root)) { return $null }
        foreach ($k in (Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {
            $props = $null
            try { $props = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction Stop } catch { continue }
            $provider = [string] (Get-Prop $props 'ProviderID')
            $state = Get-Prop $props 'EnrollmentState'
            $type = Get-Prop $props 'EnrollmentType'
            if ([string]::IsNullOrWhiteSpace($provider)) { continue }
            if ($provider -match '(?i)^(local|cloud|deploy) authority$') { continue }
            if ("$state" -ne '1') { continue }
            if ($provider -match '(?i)MS DM Server|SCCM|ConfigMgr|Intune|Jamf|Workspace ?ONE|AirWatch' -or
                @('6', '12', '13') -contains "$type") {
                return $provider
            }
        }
    } catch { }
    return $null
}

function Get-EndpointFacts {
    $ssmId = Get-SsmManagedInstanceId
    $machineGuid = [string] (Get-RegValue 'HKLM:\SOFTWARE\Microsoft\Cryptography' 'MachineGuid')
    $mdm = Get-MdmProvider

    $endpointId = $null
    $idSource = $null
    if (-not [string]::IsNullOrWhiteSpace($ssmId)) {
        $endpointId = $ssmId
        $idSource = 'SSM managed instance id'
    } elseif (-not [string]::IsNullOrWhiteSpace($machineGuid)) {
        # MachineGuid survives user changes and renames, which the username does not.
        # The username is never used as an endpoint id: it is not a device identifier,
        # it changes the merge key when a device is reassigned, and it puts an
        # identity into a field the backend treats as opaque and does not mask.
        $endpointId = 'win-' + $machineGuid
        $idSource = 'Windows MachineGuid'
    }

    $ver = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $build = [string] (Get-RegValue $ver 'CurrentBuildNumber')
    $ubr = Get-RegValue $ver 'UBR'
    $display = [string] (Get-RegValue $ver 'DisplayVersion')
    $osVersion = '10.0'
    if (-not [string]::IsNullOrWhiteSpace($build)) {
        $osVersion = '10.0.' + $build
        if ($null -ne $ubr) { $osVersion += '.' + [string] $ubr }
    }
    if (-not [string]::IsNullOrWhiteSpace($display)) { $osVersion += ' (' + $display + ')' }

    return [ordered]@{
        endpoint_id     = $endpointId
        id_source       = $idSource
        os_platform     = 'windows'
        os_version      = Protect-Text $osVersion 64
        managed         = ($null -ne $mdm -or -not [string]::IsNullOrWhiteSpace($ssmId))
        mdm_provider    = $mdm
        hostname        = $(if ($script:SuppressHostname) { '' }
                            else { Protect-Text ([string] $env:COMPUTERNAME) 64 })
    }
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Principal identity
# ─────────────────────────────────────────────────────────────────────────────────────

function Get-CurrentUserSid {
    try { return ([Security.Principal.WindowsIdentity]::GetCurrent()).User.Value }
    catch { return $null }
}

function Test-RunningAsSystem {
    return ((Get-CurrentUserSid) -eq 'S-1-5-18')
}

function Test-RunningElevated {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        return (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole(
            [Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { return $false }
}

function Get-OsUpn {
    # whoami /upn is the only local, non-network way to read the directory UPN, and it
    # FAILS with exit 1 on a device that is domain-joined but not Entra-joined (verified).
    # So its failure proves nothing about the user and must not downgrade a principal the
    # tool itself already resolved.
    try {
        $out = & whoami.exe /upn 2>$null
        if ($LASTEXITCODE -ne 0) { return $null }
        $s = ([string] $out).Trim()
        if ($s -match '^[^@\s]+@[^@\s]+\.[^@\s]+$') { return $s }
    } catch { }
    return $null
}

function Get-OwnerOfPath {
    param([string] $Path)
    try {
        $owner = [string] ((Get-Acl -LiteralPath $Path).Owner)
        if ([string]::IsNullOrWhiteSpace($owner)) { return $null }
        # A profile owned by a group or a machine account names no human.
        if ($owner -match '(?i)\\(SYSTEM|Administrators|TrustedInstaller|LOCAL SERVICE|NETWORK SERVICE)$') {
            return $null
        }
        return $owner
    } catch { return $null }
}

function Resolve-Identity {
    param(
        [string] $Root,
        [bool]   $IsCurrentUser,
        [string] $ToolPrincipal,
        [bool]   $ToolPrincipalFederated
    )
    # Precedence is deliberate. The tool's own signed-in principal comes FIRST because
    # this record is about what that principal did in that tool; the OS UPN can belong to
    # a different account on a shared or re-imaged device, and using it would attribute
    # one person's automation to another. federated is claimed only when a directory
    # principal was actually resolved - never constructed from sAMAccountName@dnsdomain,
    # which is a guess that happens to be right in most tenants and wrong in the rest.
    if ($ToolPrincipalFederated -and -not [string]::IsNullOrWhiteSpace($ToolPrincipal)) {
        return [ordered]@{
            principal  = Protect-Text $ToolPrincipal 128
            confidence = $ID_FEDERATED
            source     = "the tool's own federated sign-in profile"
        }
    }
    if ($IsCurrentUser) {
        $upn = Get-OsUpn
        if (-not [string]::IsNullOrWhiteSpace($upn)) {
            return [ordered]@{
                principal  = Protect-Text $upn 128
                confidence = $ID_FEDERATED
                source     = 'the directory UPN of the signed-in account'
            }
        }
    }
    $owner = Get-OwnerOfPath $Root
    if (-not [string]::IsNullOrWhiteSpace($owner)) {
        return [ordered]@{
            principal  = Protect-Text $owner 128
            confidence = $ID_INFERRED
            source     = 'the local account that owns the tool configuration directory'
        }
    }
    if ($IsCurrentUser -and -not [string]::IsNullOrWhiteSpace($env:USERNAME)) {
        $local = $env:USERNAME
        if (-not [string]::IsNullOrWhiteSpace($env:USERDOMAIN)) {
            $local = $env:USERDOMAIN + '\' + $env:USERNAME
        }
        return [ordered]@{
            principal  = Protect-Text $local 128
            confidence = $ID_INFERRED
            source     = 'the local account running the collector'
        }
    }
    return [ordered]@{ principal = $null; confidence = $ID_UNATTRIBUTABLE
                       source = 'no directory or local account could be resolved' }
}

# ─────────────────────────────────────────────────────────────────────────────────────
# User profile discovery
# ─────────────────────────────────────────────────────────────────────────────────────

function Get-UserProfileRoots {
    # A scheduled task or SSM association runs as SYSTEM, whose USERPROFILE is
    # config\systemprofile and contains no tool config at all. A collector that only ever
    # looked at $env:USERPROFILE would therefore return nothing on exactly the devices it
    # was deployed to, and report it as a clean device.
    $roots = New-Object 'System.Collections.ArrayList'

    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE) -and
        (Test-Path -LiteralPath $env:USERPROFILE)) {
        $roots.Add([ordered]@{ path = $env:USERPROFILE; current = $true }) | Out-Null
    }

    if (-not ($AllUsers -or (Test-RunningAsSystem))) { return $roots }

    $profilesDir = [string] (Get-RegValue `
        'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList' 'ProfilesDirectory')
    if ([string]::IsNullOrWhiteSpace($profilesDir)) {
        $profilesDir = Join-Path $env:SystemDrive 'Users'
    } else {
        $profilesDir = [Environment]::ExpandEnvironmentVariables($profilesDir)
    }
    if (-not (Test-Path -LiteralPath $profilesDir)) { return $roots }

    try {
        foreach ($d in (Get-ChildItem -LiteralPath $profilesDir -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -match '(?i)^(Public|Default|Default User|All Users)$') { continue }
            $already = $false
            foreach ($r in $roots) { if ($r.path -eq $d.FullName) { $already = $true; break } }
            if (-not $already) {
                $roots.Add([ordered]@{ path = $d.FullName; current = $false }) | Out-Null
            }
        }
    } catch { }
    return $roots
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Permission mapping
# ─────────────────────────────────────────────────────────────────────────────────────

function ConvertTo-PermissionState {
    param([string] $Policy)
    # Quick's on-device tool_permissions.json uses allow_always / deny_always /
    # ask / allow_when / deny_when (verified values: global_default=allow_always,
    # per-tool policy=allow_when and allow_always). A *_when policy is gated by a
    # condition rather than granted outright, so it maps to ask_each_time - the closest
    # of the three tiers the model exposes. Anything unrecognised maps to unknown, not
    # to deny: absence of a grant record is not evidence of denial, and the backend
    # scores unknown as risk-bearing precisely so an unreadable config cannot look clean.
    if ([string]::IsNullOrWhiteSpace($Policy)) { return $PERM_UNKNOWN }
    $p = $Policy.Trim().ToLowerInvariant()
    if ($p -match '^(deny_always|deny|never|off|blocked|disabled)$') { return $PERM_ALWAYS_DENY }
    if ($p -match '^(allow_always|allow|auto|always|trusted|enabled)$') { return $PERM_ALWAYS_ALLOW }
    if ($p -match '_when$' -or $p -match '^(ask|ask_always|prompt|confirm|manual|review)$') {
        return $PERM_ASK_EACH_TIME
    }
    return $PERM_UNKNOWN
}

function Get-ToolPolicyPermission {
    param($ToolPermissions, [string[]] $ToolNames)
    # Effective permission for a group of Quick tool ids: the most permissive explicit
    # policy among them, falling back to global_default, falling back to unknown.
    if ($null -eq $ToolPermissions) { return $PERM_UNKNOWN }
    $best = $null
    $policies = Get-Prop $ToolPermissions 'tool_policies'
    foreach ($name in $ToolNames) {
        $entry = Get-Prop $policies $name
        if ($null -eq $entry) { continue }
        $state = ConvertTo-PermissionState ([string] (Get-Prop $entry 'policy'))
        if ($null -eq $best -or
            $script:PermSeverity[$state] -gt $script:PermSeverity[$best]) { $best = $state }
    }
    if ($null -ne $best) { return $best }
    return (ConvertTo-PermissionState ([string] (Get-Prop $ToolPermissions 'global_default')))
}

# ─────────────────────────────────────────────────────────────────────────────────────
# MCP config parsing (the shape shared by Quick, Kiro, Claude and Q Developer)
# ─────────────────────────────────────────────────────────────────────────────────────

function Get-McpServerSummary {
    param($McpConfig, [string] $SourceLabel)
    # Returns a summary of one mcpServers map. stdio servers (a `command`) are
    # local_exec; http/sse servers (a `url`) are remote_mcp. Environment variables are
    # counted and NAMED, never valued - that single rule is the difference between a
    # visibility control and a fleet-wide credential leak.
    $result = [ordered]@{
        source          = $SourceLabel
        stdio_active    = 0
        stdio_disabled  = 0
        remote_active   = 0
        remote_disabled = 0
        commands        = (New-Object 'System.Collections.Generic.List[string]')
        hosts           = (New-Object 'System.Collections.Generic.List[string]')
        env_names       = (New-Object 'System.Collections.Generic.List[string]')
        env_count       = 0
        arg_samples     = (New-Object 'System.Collections.Generic.List[string]')
    }
    if ($null -eq $McpConfig) { return $result }

    $servers = Get-Prop $McpConfig 'mcpServers'
    if ($null -eq $servers) { $servers = Get-Prop $McpConfig 'mcp_servers' }
    if ($null -eq $servers) { $servers = Get-Prop $McpConfig 'servers' }
    if ($null -eq $servers) { return $result }

    foreach ($name in (Get-PropNames $servers)) {
        $srv = Get-Prop $servers $name
        if ($null -eq $srv) { continue }

        $disabled = (Test-Truthy (Get-Prop $srv 'disabled')) -or
                    (Test-Truthy (Get-Prop $srv 'disable'))
        $url = [string] (Get-Prop $srv 'url')
        if ([string]::IsNullOrWhiteSpace($url)) { $url = [string] (Get-Prop $srv 'endpoint') }
        $cmd = [string] (Get-Prop $srv 'command')
        $type = [string] (Get-Prop $srv 'type')

        if (-not [string]::IsNullOrWhiteSpace($url) -or
            $type -match '(?i)^(http|https|sse|streamable[-_]?http)$') {
            if ($disabled) { $result.remote_disabled++ } else { $result.remote_active++ }
            $h = Protect-Url $url
            if ($h -and -not $result.hosts.Contains($h) -and
                $result.hosts.Count -lt $MAX_NAMES_LISTED) { $result.hosts.Add($h) | Out-Null }
        } elseif (-not [string]::IsNullOrWhiteSpace($cmd)) {
            if ($disabled) { $result.stdio_disabled++ } else { $result.stdio_active++ }
            $c = Protect-Leaf $cmd
            if ($c -and -not $result.commands.Contains($c) -and
                $result.commands.Count -lt $MAX_NAMES_LISTED) {
                $result.commands.Add($c) | Out-Null
            }
        } else {
            continue
        }

        $env = Get-Prop $srv 'env'
        foreach ($envName in (Get-PropNames $env)) {
            $result.env_count++
            $safe = Protect-Text ([string] $envName) 64
            if ($safe -and -not $result.env_names.Contains($safe) -and
                $result.env_names.Count -lt $MAX_ENV_NAMES) {
                $result.env_names.Add($safe) | Out-Null
            }
        }

        # Arguments are emitted only when they are demonstrably not material. A
        # `--token <value>` pair reaching the digest would defeat the env-var rule by
        # another route, so anything secret-shaped, path-shaped or long is dropped - and
        # so is the argument that merely STANDS AFTER a credential-named flag, because a
        # `--token <value>` pair splits the secret away from every marker the per-argument
        # tests look for. $prevArg is never reset by a skip: a value that follows a
        # credential flag must be dropped whatever else is wrong with it.
        $prevArg = ''
        foreach ($a in @(Get-Prop $srv 'args')) {
            if ($null -eq $a) { continue }
            $s = [string] $a
            $followsCredentialFlag = ($prevArg -match $script:SecretFlagPattern)
            $prevArg = $s
            if ($followsCredentialFlag) { continue }
            if ($s.Length -gt 48) { continue }
            if (Test-SecretLike $s) { continue }
            # A scoped package name (@scope/name) is the single most useful argument for
            # answering "which MCP server is this", so it is exempted from the
            # slash-means-path rule by an exact shape match. The exemption cannot admit a
            # path: it forbids backslashes, drive letters, colons and a second slash.
            $isScopedPackage = ($s -match '^@?[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$')
            if (-not $isScopedPackage -and ($s -match '[\\/]' -or $s -match '^[A-Za-z]:')) { continue }
            if ($result.arg_samples.Count -ge $MAX_ARGS_LISTED) { continue }
            $safe = Protect-Text $s 48
            if ($safe -and -not $result.arg_samples.Contains($safe)) {
                $result.arg_samples.Add($safe) | Out-Null
            }
        }
    }
    return $result
}

function Get-GrantedFolderCount {
    param([string] $DbPath)
    # Quick stores folder grants in allowed_folders.db, schema
    #   allowed_folders(path TEXT PRIMARY KEY, read_allowed INT, write_allowed INT,
    #                   added_at INT)
    # PowerShell 5.1 has no SQLite driver and this script makes no network calls, so the
    # rows cannot be read properly. A byte scan for drive-letter paths gives an upper
    # bound: SQLite leaves deleted rows in freelist pages, so a revoked grant can still
    # be counted. Reported as an upper bound in `detail` rather than as a figure.
    #
    # The count is used only to decide whether ANY grant exists. Zero matches on a
    # present database is the honest "the store exists and holds no Windows path", which
    # is why local_file_read is not emitted on the database's existence alone - the
    # verified empty case would otherwise become a fleet-wide false positive.
    $info = Get-FileInfoSafe $DbPath
    if ($null -eq $info) { return -1 }
    try {
        $bytes = [System.IO.File]::ReadAllBytes($DbPath)
        $best = 0
        foreach ($enc in @([System.Text.Encoding]::UTF8, [System.Text.Encoding]::Unicode)) {
            $text = $enc.GetString($bytes)
            $n = ([regex]::Matches($text, '(?i)[a-z]:\\')).Count
            if ($n -gt $best) { $best = $n }
        }
        return $best
    } catch {
        return -1
    }
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Amazon Quick on desktop
# ─────────────────────────────────────────────────────────────────────────────────────

function Get-QuickInstallFacts {
    # tool_version comes from the executable, not from the uninstall DisplayName. On a
    # real device that DisplayName is "Amazon Quick 1.0.3490" - the version is inside the
    # product name, and using it as `tool` would change the backend's merge key
    # (endpoint_id, tool, principal) on every upgrade and split one agent into two
    # records. The canonical name is therefore hard-coded and only tool_version moves.
    $versions = New-Object 'System.Collections.Generic.List[string]'
    $found = $false

    foreach ($dir in @(
        (Join-Path $env:LOCALAPPDATA 'Programs\quickwork'),
        (Join-Path ${env:ProgramFiles} 'Amazon Quick'),
        (Join-Path ${env:ProgramFiles(x86)} 'Amazon Quick')
    )) {
        if ([string]::IsNullOrWhiteSpace($dir) -or -not (Test-Path -LiteralPath $dir)) { continue }
        $found = $true
        try {
            foreach ($exe in (Get-ChildItem -LiteralPath $dir -Filter '*.exe' `
                              -ErrorAction SilentlyContinue)) {
                if ($exe.Name -match '(?i)uninstall') { continue }
                $v = [string] $exe.VersionInfo.FileVersion
                if (-not [string]::IsNullOrWhiteSpace($v)) { $versions.Add($v) | Out-Null }
            }
        } catch { }
    }

    foreach ($key in @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )) {
        try {
            foreach ($e in (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue)) {
                $name = [string] (Get-Prop $e 'DisplayName')
                if ($name -notmatch '(?i)\bAmazon Quick\b|\bQuick Suite\b|\bQuickWork\b') { continue }
                $found = $true
                $v = [string] (Get-Prop $e 'DisplayVersion')
                if (-not [string]::IsNullOrWhiteSpace($v)) { $versions.Add($v) | Out-Null }
            }
        } catch { }
    }

    $best = $null
    foreach ($v in $versions) {
        try {
            $parsed = [version] ($v -replace '[^0-9.]', '')
            if ($null -eq $best -or $parsed -gt $best) { $best = $parsed }
        } catch { }
    }
    return [ordered]@{
        installed = $found
        version   = $(if ($null -eq $best) { $null } else { Protect-Text $best.ToString() 32 })
    }
}

function Get-QuickConfigDirs {
    param([string] $QuickRoot)
    # On a current device the live configuration is per PROFILE, under
    # .quickwork\profiles\<data_path>\, and the files at the .quickwork root are the
    # legacy single-profile copies. Reading only the root understates the estate:
    # verified on one device, root agents.json held 1 scheduled agent and the active
    # profile held 6, and root mcp_config.json was missing the args of the same server.
    # Every profile is read, because a second profile is a second tenant.
    $dirs = New-Object 'System.Collections.ArrayList'
    $profilesFile = Join-Path $QuickRoot 'profiles.json'
    $profiles = Read-JsonFile $profilesFile
    $lastActive = [string] (Get-Prop $profiles 'last_active')

    foreach ($entry in @(Get-Prop $profiles 'entries')) {
        if ($null -eq $entry) { continue }
        $dataPath = [string] (Get-Prop $entry 'data_path')
        if ([string]::IsNullOrWhiteSpace($dataPath)) { continue }
        $leaf = Split-Path -Leaf ($dataPath -replace '[\\/]+$', '')
        $dir = Join-Path (Join-Path $QuickRoot 'profiles') $leaf
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        $dirs.Add([ordered]@{
            path     = $dir
            label    = Protect-Leaf $leaf
            provider = [string] (Get-Prop $entry 'provider')
            display  = [string] (Get-Prop $entry 'display_name')
            active   = ([string] (Get-Prop $entry 'id') -eq $lastActive)
        }) | Out-Null
    }

    if ($dirs.Count -eq 0) {
        $dirs.Add([ordered]@{
            path = $QuickRoot; label = 'default'; provider = ''; display = ''; active = $true
        }) | Out-Null
    }
    return $dirs
}

function Get-QuickRecord {
    param([string] $UserRoot, [bool] $IsCurrentUser, $Endpoint)

    $quickRoot = Join-Path $UserRoot '.quickwork'
    $install = Get-QuickInstallFacts
    $hasConfig = Test-Path -LiteralPath $quickRoot
    if (-not $hasConfig -and -not $install.installed) { return $null }
    if (-not $hasConfig) {
        # Installed but never signed in, or "Clear all data" was used - which is
        # irreversible and removes local config, so a device can legitimately go dark
        # between collections. Nothing is evidenced, so nothing is emitted.
        Write-Verbose 'Amazon Quick is installed but holds no on-device config; emitting nothing.'
        return $null
    }

    $caps = New-CapabilityBag
    $profileDirs = Get-QuickConfigDirs $quickRoot

    # --- identity, from the tool's own sign-in ---------------------------------------
    $toolPrincipal = $null
    $toolFederated = $false
    foreach ($p in $profileDirs) {
        $display = [string] $p.display
        $provider = [string] $p.provider
        if ($display -match '^[^@\s]+@[^@\s]+\.[^@\s]+$' -and
            $provider -match '(?i)enterprise|idc|identity|sso|federat|entra|okta') {
            $toolPrincipal = $display
            $toolFederated = $true
            if ($p.active) { break }
        }
    }
    $identity = Resolve-Identity -Root $quickRoot -IsCurrentUser $IsCurrentUser `
        -ToolPrincipal $toolPrincipal -ToolPrincipalFederated $toolFederated

    # --- temp_dir_access: documented, unconditional ----------------------------------
    # Quick reaches system temporary directories REGARDLESS of folder grants, so this is
    # true of every install and is the one capability that does not need a config read.
    # It is tracked separately because a folder-grant attestation alone overstates
    # containment by exactly this much.
    Add-Capability -Bag $caps -Capability $CAP_TEMP_DIR_ACCESS -Permission $PERM_ALWAYS_ALLOW `
        -Evidence ('Amazon Quick on desktop is installed, and it reaches system temporary ' +
                   'directories regardless of which folders the user granted.') `
        -Detail ('Documented reach on Windows: the TEMP and TMP directories at the drive ' +
                 'root and at the path root. Written without literal paths on purpose - ' +
                 'Protect-Text reduces any drive-letter path to a basename, so a literal ' +
                 'example would arrive mangled and read as if a user path had been scrubbed.')

    $agentLastRun = $null
    $totalScheduled = 0
    $totalTriggers = 0
    $sorSources = New-Object 'System.Collections.Generic.List[string]'
    $connectorTypes = New-Object 'System.Collections.Generic.List[string]'
    $unresolvedConnectors = 0
    $actionConnectors = 0
    $mcpSummaries = New-Object 'System.Collections.ArrayList'
    $grantCount = -1
    $kgFacts = New-Object 'System.Collections.Generic.List[string]'
    $toolPermsForPolicy = $null

    foreach ($p in $profileDirs) {
        $dir = [string] $p.path

        $toolPerms = Read-JsonFile (Join-Path $dir 'tool_permissions.json')
        if ($null -ne $toolPerms -and ($null -eq $toolPermsForPolicy -or $p.active)) {
            $toolPermsForPolicy = $toolPerms
        }

        $mcpSummaries.Add((Get-McpServerSummary (Read-JsonFile (Join-Path $dir 'mcp_config.json')) `
            ('Quick profile ' + $p.label))) | Out-Null

        # --- ACP coding agents: a coding agent spawned as a local child process -------
        $acp = Read-JsonFile (Join-Path $dir 'acp_agents.json')
        foreach ($a in @(Get-Prop $acp 'agents')) {
            if ($null -eq $a) { continue }
            if (-not (Test-Truthy (Get-Prop $a 'enabled'))) { continue }
            $cmd = Protect-Leaf ([string] (Get-Prop $a 'command'))
            $agentName = Protect-Text ([string] (Get-Prop $a 'name')) 48
            $preset = Get-Prop (Get-Prop $a 'preset_config') 'tool_permissions'
            $shell = ConvertTo-PermissionState ([string] (Get-Prop $preset 'shell'))
            $write = ConvertTo-PermissionState ([string] (Get-Prop $preset 'write'))
            $envNames = @(Get-PropNames (Get-Prop $a 'env'))

            Add-Capability -Bag $caps -Capability $CAP_LOCAL_EXEC -Permission $shell `
                -Evidence ("Quick launches the coding agent '" + $agentName + "' as a local " +
                           'process over ACP, so an arbitrary executable runs on the device ' +
                           'with no cloud audit record.') `
                -Detail ('command ' + $cmd + '; ' + $envNames.Count +
                         ' environment variable(s) declared; shell policy ' + $shell)
            Add-Capability -Bag $caps -Capability $CAP_CODE_AUTHORING -Permission $write `
                -Evidence ("The coding agent '" + $agentName + "' is wired into Quick and " +
                           'authors code on this device, outside any repository or review.') `
                -Detail ('preset write policy ' + $write + ', shell policy ' + $shell)
        }

        # --- scheduled / proactive agents --------------------------------------------
        $agentsCfg = Read-JsonFile (Join-Path $dir 'agents.json')
        $globalOn = $true
        $g = Get-Prop $agentsCfg 'global'
        if ($null -ne $g -and $null -ne (Get-Prop $g 'enabled')) {
            $globalOn = Test-Truthy (Get-Prop $g 'enabled')
        }
        $agentNames = New-Object 'System.Collections.Generic.List[string]'
        $scheduleKinds = New-Object 'System.Collections.Generic.List[string]'

        foreach ($a in @(Get-Prop $agentsCfg 'agents')) {
            if ($null -eq $a) { continue }
            if (-not (Test-Truthy (Get-Prop $a 'enabled'))) { continue }
            if (-not $globalOn) { continue }
            $totalScheduled++
            $id = Protect-Text ([string] (Get-Prop $a 'id')) 48
            if ($id -and $agentNames.Count -lt $MAX_NAMES_LISTED -and
                -not $agentNames.Contains($id)) { $agentNames.Add($id) | Out-Null }
            $kind = [string] (Get-Prop (Get-Prop $a 'schedule') 'type')
            if ($kind -and -not $scheduleKinds.Contains($kind) -and
                $scheduleKinds.Count -lt 6) { $scheduleKinds.Add((Protect-Text $kind 24)) | Out-Null }
            $totalTriggers += @(Get-Prop $a 'triggers').Count

            foreach ($fs in @(Get-Prop $a 'feed_sources')) {
                if ($null -eq $fs) { continue }
                if ($null -ne (Get-Prop $fs 'enabled') -and
                    -not (Test-Truthy (Get-Prop $fs 'enabled'))) { continue }
                $src = [string] (Get-Prop $fs 'source_id')
                if ([string]::IsNullOrWhiteSpace($src)) { continue }
                # data_source_binding requires a RECORDED per-agent binding, which
                # feed_sources is. The weaker join - "a CRM connector is installed and
                # some agent exists" - was rejected: it fires on every device with both
                # and proves neither, and this capability outranks most of the enum.
                if ($src -match '(?i)salesforce|crm|servicenow|jira|sharepoint|monday|smartsheet|airtable|sql|oracle|sap|workday|netsuite|snowflake|databricks|erp|finance|ledger') {
                    $safe = Protect-Text $src 48
                    if (-not $sorSources.Contains($safe) -and
                        $sorSources.Count -lt $MAX_NAMES_LISTED) {
                        $sorSources.Add($safe) | Out-Null
                    }
                }
            }
        }

        # last_exercised from the scheduler's own state. Most EUC channels cannot see
        # use at all, so a real run timestamp here is the difference between "configured"
        # and "fired unattended", and only the latter justifies the finding.
        try {
            $stateDir = Join-Path $dir 'scheduler_state'
            if (Test-Path -LiteralPath $stateDir) {
                foreach ($f in (Get-ChildItem -LiteralPath $stateDir -Filter '*.json' `
                                -ErrorAction SilentlyContinue)) {
                    $st = Read-JsonFile $f.FullName
                    $runs = Get-Prop $st 'total_runs'
                    if ($null -eq $runs -or [int] $runs -le 0) { continue }
                    $ts = Format-Utc (Get-Prop $st 'last_run_at')
                    if ($ts -and (-not $agentLastRun -or $ts -gt $agentLastRun)) {
                        $agentLastRun = $ts
                    }
                }
            }
        } catch { }

        if ($totalScheduled -gt 0) {
            $schedPerm = Get-ToolPolicyPermission $toolPerms `
                @('create_scheduled_agent', 'update_scheduled_agent', 'trigger_agent')
            $trigPerm = Get-ToolPolicyPermission $toolPerms `
                @('create_trigger', 'test_trigger', 'create_scheduled_agent')
            $detail = ($totalScheduled.ToString($script:Inv) + ' enabled agent(s)')
            if ($scheduleKinds.Count -gt 0) {
                $detail += '; schedule kinds ' + ($scheduleKinds -join ', ')
            }
            if ($agentNames.Count -gt 0) { $detail += '; ' + ($agentNames -join ', ') }
            Add-Capability -Bag $caps -Capability $CAP_SCHEDULED_AUTONOMY -Permission $schedPerm `
                -Evidence ('Quick has ' + $totalScheduled + ' enabled scheduled agent(s) in ' +
                           'profile ' + $p.label + ', which act with no human present using ' +
                           'permissions granted once.') `
                -Detail $detail -LastExercised $agentLastRun
            Add-Capability -Bag $caps -Capability $CAP_AUTOMATION_AUTHORING -Permission $trigPerm `
                -Evidence ('The scheduled agents and ' + $totalTriggers + ' trigger(s) in this ' +
                           'profile were authored on the device, so an automation that fires ' +
                           'unattended exists with no repository or change record behind it.') `
                -Detail $detail -LastExercised $agentLastRun
        }

        # --- OAuth / action connectors ------------------------------------------------
        $ic = Read-JsonFile (Join-Path $dir 'integrations_config.json')
        if ($null -ne $ic) {
            $metaLookup = @{}
            $meta = Get-Prop $ic 'connector_metadata'
            foreach ($cid in (Get-PropNames $meta)) {
                $t = [string] (Get-Prop (Get-Prop $meta $cid) 'connector_type')
                if (-not [string]::IsNullOrWhiteSpace($t)) { $metaLookup[$cid] = $t }
            }
            # connector_metadata is a CATALOGUE of everything the tenant could install -
            # on one verified device it held over a thousand entries. installed_connector_ids
            # is the configured set, so the catalogue is only ever used as a lookup.
            # authorized_user is present on catalogue entries and is deliberately not read:
            # it can name a different person than the device owner, and the record already
            # carries a principal resolved from the sign-in profile.
            foreach ($cid in @(Get-Prop $ic 'installed_connector_ids')) {
                if ($null -eq $cid) { continue }
                $key = [string] $cid
                if ($metaLookup.ContainsKey($key)) {
                    $t = Protect-Text $metaLookup[$key] 48
                    if (-not $connectorTypes.Contains($t)) { $connectorTypes.Add($t) | Out-Null }
                } else {
                    $unresolvedConnectors++
                }
            }
            # selected_action_connectors uses a different id space than
            # connector_metadata - all 39 entries on the verified device resolved to
            # nothing - so it is counted and never type-resolved.
            $actionConnectors += @(Get-Prop $ic 'selected_action_connectors').Count
        }

        $isettings = Read-JsonFile (Join-Path $dir 'integration_settings.json')
        if (Test-Truthy (Get-Prop $isettings 'outlook_enabled')) {
            if (-not $connectorTypes.Contains('MICROSOFT_OUTLOOK')) {
                $connectorTypes.Add('MICROSOFT_OUTLOOK') | Out-Null
            }
        }

        # --- granted folders ----------------------------------------------------------
        $c = Get-GrantedFolderCount (Join-Path $dir 'allowed_folders.db')
        if ($c -gt $grantCount) { $grantCount = $c }

        # --- knowledge / semantic index ----------------------------------------------
        $kgDb = Get-FileInfoSafe (Join-Path $dir 'knowledge_storage\knowledge_v1.db')
        if ($null -ne $kgDb) {
            $kgFacts.Add('knowledge store present, ' + [int] ($kgDb.Length / 1024) + ' KB') | Out-Null
        }
        if ($null -ne (Get-FileInfoSafe (Join-Path $dir 'kg_schema.json'))) {
            $kgFacts.Add('knowledge-graph schema defined') | Out-Null
        }
        $ingest = Read-JsonFile (Join-Path $dir 'ingestion_status.json')
        foreach ($k in (Get-PropNames $ingest)) {
            if (Test-Truthy (Get-Prop (Get-Prop $ingest $k) 'paused')) {
                $kgFacts.Add('indexing currently paused (' + (Protect-Text $k 32) + ')') | Out-Null
            }
        }
        if (Test-Path -LiteralPath (Join-Path $dir 'scheduler_state\kg-cloud-sync.json')) {
            $kgFacts.Add('a scheduled kg-cloud-sync agent exists, so the index leaves the device') |
                Out-Null
        }
    }

    # --- importable configs from other tools ------------------------------------------
    # Quick's MCP Import reads configuration from Kiro, Claude Code, AIM, Antigravity and
    # QuickWork exports, and additionally detects compatible tools installed on the
    # system. So a server approved for one tool becomes reachable from Quick without a
    # second approval, and a per-tool attestation understates the real reach.
    #
    # Only paths whose format is actually documented are probed. AIM and Antigravity are
    # named in Quick's Import list but their on-disk config locations are not documented
    # here, so nothing is emitted for them rather than guessing a path and reporting its
    # absence as a clean result.
    foreach ($probe in @(
        @{ Path = (Join-Path $UserRoot '.kiro\settings\mcp.json');        Label = 'Kiro' },
        @{ Path = (Join-Path $UserRoot '.aws\amazonq\mcp.json');          Label = 'Amazon Q Developer' },
        @{ Path = (Join-Path $UserRoot '.claude.json');                   Label = 'Claude Code' },
        @{ Path = (Join-Path $UserRoot '.mcp.json');                      Label = 'a project MCP config' },
        @{ Path = (Join-Path $UserRoot 'AppData\Roaming\Claude\claude_desktop_config.json');
           Label = 'Claude desktop' }
    )) {
        $cfg = Read-JsonFile $probe.Path
        if ($null -eq $cfg) { continue }
        $s = Get-McpServerSummary $cfg ('importable from ' + $probe.Label)
        if ($s.stdio_active -gt 0 -or $s.remote_active -gt 0) { $mcpSummaries.Add($s) | Out-Null }
    }

    # --- fold the MCP summaries into capabilities -------------------------------------
    $mcpPerm = Get-ToolPolicyPermission $toolPermsForPolicy @()
    $stdioActive = 0; $stdioDisabled = 0; $remoteActive = 0; $remoteDisabled = 0
    $cmds = New-Object 'System.Collections.Generic.List[string]'
    $hosts = New-Object 'System.Collections.Generic.List[string]'
    $envNamesAll = New-Object 'System.Collections.Generic.List[string]'
    $envTotal = 0
    $importSources = New-Object 'System.Collections.Generic.List[string]'
    $argSamples = New-Object 'System.Collections.Generic.List[string]'

    foreach ($s in $mcpSummaries) {
        $stdioActive += $s.stdio_active; $stdioDisabled += $s.stdio_disabled
        $remoteActive += $s.remote_active; $remoteDisabled += $s.remote_disabled
        $envTotal += $s.env_count
        foreach ($c in $s.commands) { if (-not $cmds.Contains($c) -and $cmds.Count -lt $MAX_NAMES_LISTED) { $cmds.Add($c) | Out-Null } }
        foreach ($h in $s.hosts) { if (-not $hosts.Contains($h) -and $hosts.Count -lt $MAX_NAMES_LISTED) { $hosts.Add($h) | Out-Null } }
        foreach ($e in $s.env_names) { if (-not $envNamesAll.Contains($e) -and $envNamesAll.Count -lt $MAX_ENV_NAMES) { $envNamesAll.Add($e) | Out-Null } }
        foreach ($a in $s.arg_samples) { if (-not $argSamples.Contains($a) -and $argSamples.Count -lt $MAX_ARGS_LISTED) { $argSamples.Add($a) | Out-Null } }
        if (($s.stdio_active + $s.remote_active) -gt 0 -and $s.source -like 'importable*') {
            $importSources.Add($s.source) | Out-Null
        }
    }

    if ($stdioActive -gt 0 -or $stdioDisabled -gt 0) {
        # A configured-but-disabled server is still a governable fact: the config exists
        # and one toggle re-enables it. It is reported at always_deny, which scores zero,
        # rather than dropped - dropping it would make the row indistinguishable from a
        # device that never configured a local server at all.
        $perm = $(if ($stdioActive -gt 0) { $mcpPerm } else { $PERM_ALWAYS_DENY })
        $detail = ($stdioActive.ToString($script:Inv) + ' active and ' + $stdioDisabled +
                   ' disabled local stdio server(s)')
        if ($cmds.Count -gt 0) { $detail += '; commands ' + ($cmds -join ', ') }
        if ($argSamples.Count -gt 0) {
            # A surviving `--token` flag with no value is deliberate and useful: it tells a
            # reviewer a credential is passed on the command line of a local process, which
            # is a finding in its own right, without carrying the credential.
            $detail += '; args (flags and safe values only) ' + ($argSamples -join ' ')
        }
        $detail += '; ' + $envTotal + ' environment variable(s)'
        if ($envNamesAll.Count -gt 0) { $detail += ' named ' + ($envNamesAll -join ', ') }
        $detail += ' (names only, values never collected)'
        $ev = ('Quick has ' + $stdioActive + ' enabled local stdio MCP server(s) configured, ' +
               'so it runs a local executable with caller-supplied environment variables ' +
               'and this path produces no CloudTrail record.')
        if ($importSources.Count -gt 0) {
            $ev += ' Some arrive through Quick MCP Import, which reads the config of these ' +
                   'already-installed tools: ' +
                   (($importSources | ForEach-Object { $_ -replace '^importable from ', '' }) -join ', ') +
                   ' - so a server approved for one tool is reachable from Quick without a ' +
                   'second approval.'
        }
        Add-Capability -Bag $caps -Capability $CAP_LOCAL_EXEC -Permission $perm `
            -Evidence $ev -Detail $detail
    }

    if ($remoteActive -gt 0 -or $remoteDisabled -gt 0 -or
        $connectorTypes.Contains('MODEL_CONTEXT_PROTOCOL')) {
        $parts = New-Object 'System.Collections.ArrayList'
        if ($remoteActive -gt 0 -or $remoteDisabled -gt 0) {
            [void] $parts.Add($remoteActive.ToString($script:Inv) + ' active and ' +
                              $remoteDisabled + ' disabled remote server(s) in local config')
        }
        if ($hosts.Count -gt 0) {
            [void] $parts.Add('hosts ' + ($hosts -join ', ') +
                              ' (scheme and host only; path and query omitted because an ' +
                              'MCP endpoint query string routinely carries its own token)')
        }
        if ($connectorTypes.Contains('MODEL_CONTEXT_PROTOCOL')) {
            [void] $parts.Add('admin-created MODEL_CONTEXT_PROTOCOL connector(s) installed')
        }
        $detail = ($parts.ToArray() -join '; ')
        Add-Capability -Bag $caps -Capability $CAP_REMOTE_MCP `
            -Permission $(if ($remoteActive -gt 0 -or $connectorTypes.Contains('MODEL_CONTEXT_PROTOCOL')) { $mcpPerm } else { $PERM_ALWAYS_DENY }) `
            -Evidence ('Quick is configured against remote MCP integrations, which is the ' +
                       'admin-governed path and carries per-connector permissions.') `
            -Detail $detail
    }

    if ($grantCount -gt 0) {
        $filePerm = Get-ToolPolicyPermission $toolPermsForPolicy `
            @('file_write', 'file_edit', 'file_copy', 'file_move', 'file_delete',
              'folder_create', 'download_file')
        Add-Capability -Bag $caps -Capability $CAP_LOCAL_FILE_READ -Permission $filePerm `
            -Evidence ('Quick holds folder grants on this device, so it reads user files ' +
                       'outside the temporary directories it can always reach.') `
            -Detail ('at most ' + $grantCount + ' granted path(s) in allowed_folders.db; the ' +
                     'exact count and the per-folder read/write flags need a SQLite driver ' +
                     'this collector does not have, and folder paths are withheld because ' +
                     'they carry the account name. File-mutating tool policies ' +
                     '(file_write, file_edit, file_delete, download_file) resolve to ' +
                     $filePerm + '; the capability enum has no write member, so that is ' +
                     'reported here rather than mapped to one that does not exist.')
    }

    if ($kgFacts.Count -gt 0) {
        $kgPerm = Get-ToolPolicyPermission $toolPermsForPolicy @('kg_edit')
        Add-Capability -Bag $caps -Capability $CAP_KNOWLEDGE_INDEX -Permission $kgPerm `
            -Evidence ('Quick maintains a local semantic index and knowledge graph on this ' +
                       'device, which is a data residency and retention question and not ' +
                       'only an access one.') `
            -Detail (($kgFacts | Select-Object -Unique) -join '; ')
    }

    $saasTypes = @($connectorTypes | Where-Object { $_ -ne 'MODEL_CONTEXT_PROTOCOL' })
    if ($saasTypes.Count -gt 0 -or $unresolvedConnectors -gt 0) {
        $connPerm = Get-ToolPolicyPermission $toolPermsForPolicy @()
        $detail = ''
        if ($saasTypes.Count -gt 0) { $detail = 'types ' + (($saasTypes | Select-Object -First $MAX_NAMES_LISTED) -join ', ') }
        if ($unresolvedConnectors -gt 0) {
            if ($detail) { $detail += '; ' }
            $detail += ($unresolvedConnectors.ToString($script:Inv) +
                        ' installed connector(s) have no local metadata, so their type is ' +
                        'unknown rather than absent')
        }
        if ($actionConnectors -gt 0) {
            $detail += '; ' + $actionConnectors + ' action connector(s) selected'
        }
        Add-Capability -Bag $caps -Capability $CAP_SAAS_CONNECTOR -Permission $connPerm `
            -Evidence ('Quick has OAuth-connected third-party services installed, whose ' +
                       'actions execute SaaS-side and are invisible to AWS telemetry.') `
            -Detail $detail
    }

    $mailTypes = @($connectorTypes | Where-Object { $_ -match '(?i)outlook|gmail|exchange|smtp|(^|_)mail' })
    if ($mailTypes.Count -gt 0) {
        $mailPerm = Get-ToolPolicyPermission $toolPermsForPolicy @()
        Add-Capability -Bag $caps -Capability $CAP_MAIL_SEND -Permission $mailPerm `
            -Evidence ('A mail connector is configured, so Quick can send mail as the user ' +
                       'and that is outbound impersonation rather than a read.') `
            -Detail ('connector type(s) ' + ($mailTypes -join ', ') +
                     '; whether a send has occurred is not recorded on the device') `
            -LastExercised $null
    }

    if ($sorSources.Count -gt 0) {
        Add-Capability -Bag $caps -Capability $CAP_DATA_SOURCE_BINDING `
            -Permission (Get-ToolPolicyPermission $toolPermsForPolicy @()) `
            -Evidence ('A scheduled agent on this device declares a feed source in a system ' +
                       'of record, so an automation authored outside change management is ' +
                       'bound to production data.') `
            -Detail ('feed sources ' + ($sorSources -join ', ')) -LastExercised $agentLastRun
    }

    return New-DigestRecord -Tool 'Amazon Quick on desktop' -Vendor 'AWS' `
        -ToolVersion $install.version -Identity $identity -Endpoint $Endpoint -Capabilities $caps
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Claude desktop
#
# In scope because the desktop app is the Cowork surface and is named in the EUC model's
# population. Only the MCP portion is read: claude_desktop_config.json's mcpServers map
# is the documented, stable shape. Cowork's own task, connector and file-access state is
# not documented in a form this script can read, so none of it is inferred - a record
# with a guessed capability is worse than a record that is honestly narrow.
#
# Microsoft Copilot is deliberately absent. Its install is detectable, but no on-device
# config expresses its connectors, its agents or its permissions, so there is nothing to
# map; a presence-only row would be unscoreable and would dilute the fleet denominator.
# Add it here when a readable config surface exists, not before.
# ─────────────────────────────────────────────────────────────────────────────────────

function Get-ClaudeDesktopRecord {
    param([string] $UserRoot, [bool] $IsCurrentUser, $Endpoint)

    $cfgPath = Join-Path $UserRoot 'AppData\Roaming\Claude\claude_desktop_config.json'
    $cfg = Read-JsonFile $cfgPath
    if ($null -eq $cfg) { return $null }

    $s = Get-McpServerSummary $cfg 'Claude desktop'
    if (($s.stdio_active + $s.stdio_disabled + $s.remote_active + $s.remote_disabled) -eq 0) {
        # The file exists and declares no MCP server - verified shape on a real device is
        # a single `preferences` key. Nothing is evidenced, so nothing is emitted.
        return $null
    }

    $caps = New-CapabilityBag
    if ($s.stdio_active -gt 0 -or $s.stdio_disabled -gt 0) {
        $detail = ($s.stdio_active.ToString($script:Inv) + ' active and ' + $s.stdio_disabled +
                   ' disabled local stdio server(s)')
        if ($s.commands.Count -gt 0) { $detail += '; commands ' + ($s.commands -join ', ') }
        $detail += '; ' + $s.env_count + ' environment variable(s)'
        if ($s.env_names.Count -gt 0) { $detail += ' named ' + ($s.env_names -join ', ') }
        $detail += ' (names only, values never collected)'
        Add-Capability -Bag $caps -Capability $CAP_LOCAL_EXEC `
            -Permission $(if ($s.stdio_active -gt 0) { $PERM_UNKNOWN } else { $PERM_ALWAYS_DENY }) `
            -Evidence ('The Claude desktop config defines local stdio MCP server(s), so it ' +
                       'runs a local executable with caller-supplied environment variables. ' +
                       'The per-tool approval state is held in the app and is not on disk, ' +
                       'so the permission is unknown rather than assumed.') `
            -Detail $detail
    }
    if ($s.remote_active -gt 0 -or $s.remote_disabled -gt 0) {
        $detail = ($s.remote_active.ToString($script:Inv) + ' active and ' + $s.remote_disabled +
                   ' disabled remote MCP server(s)')
        if ($s.hosts.Count -gt 0) { $detail += '; hosts ' + ($s.hosts -join ', ') }
        Add-Capability -Bag $caps -Capability $CAP_REMOTE_MCP `
            -Permission $(if ($s.remote_active -gt 0) { $PERM_UNKNOWN } else { $PERM_ALWAYS_DENY }) `
            -Evidence 'The Claude desktop config defines remote MCP server(s) it may call.' `
            -Detail $detail
    }

    $identity = Resolve-Identity -Root (Split-Path -Parent $cfgPath) `
        -IsCurrentUser $IsCurrentUser -ToolPrincipal $null -ToolPrincipalFederated $false

    $version = $null
    try {
        $appx = Get-AppxPackage -Name 'Claude' -ErrorAction SilentlyContinue |
                Select-Object -First 1
        if ($null -ne $appx) { $version = Protect-Text ([string] $appx.Version) 32 }
    } catch { }

    return New-DigestRecord -Tool 'Claude desktop' -Vendor 'Anthropic' -ToolVersion $version `
        -Identity $identity -Endpoint $Endpoint -Capabilities $caps
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Record assembly and emission
# ─────────────────────────────────────────────────────────────────────────────────────

function New-DigestRecord {
    param(
        [Parameter(Mandatory = $true)] [string] $Tool,
        [string] $Vendor,
        [string] $ToolVersion,
        [Parameter(Mandatory = $true)] $Identity,
        [Parameter(Mandatory = $true)] $Endpoint,
        [Parameter(Mandatory = $true)] $Capabilities
    )
    # Normalised into an ArrayList rather than with @(). Two separate PowerShell 5.1
    # behaviours meet on this line and both are silent:
    #   * @() around a System.Collections.Generic.List[object] throws "Argument types do
    #     not match" outright (verified on 5.1.26100, empty list included), which is why
    #     every collection in this script is an ArrayList.
    #   * a single-element collection assigned to a property is unrolled, and
    #     ConvertTo-Json then writes `"capabilities":{...}` instead of
    #     `"capabilities":[{...}]`. _record_from_object would iterate that dict's KEYS,
    #     hand a bare string to _capability, catch the TypeError and return a record with
    #     NO capabilities - the whole risk signal lost, with nothing logged anywhere.
    # ToArray() on an ArrayList returns object[], which survives both. The assertion in
    # ConvertTo-DigestLine is the second line of defence.
    $capArray = New-Object 'System.Collections.ArrayList'
    if ($null -ne $Capabilities) {
        if ($Capabilities -is [System.Collections.IDictionary]) {
            [void] $capArray.Add($Capabilities)
        } else {
            foreach ($c in $Capabilities) { if ($null -ne $c) { [void] $capArray.Add($c) } }
        }
    }
    if ($capArray.Count -eq 0) { return $null }

    $rec = [ordered]@{}
    $rec['tool'] = Protect-Text $Tool 96
    if (-not [string]::IsNullOrWhiteSpace($ToolVersion)) { $rec['tool_version'] = $ToolVersion }
    if (-not [string]::IsNullOrWhiteSpace($Vendor)) { $rec['vendor'] = Protect-Text $Vendor 48 }
    if (-not [string]::IsNullOrWhiteSpace([string] $Identity.principal)) {
        $rec['principal'] = [string] $Identity.principal
    }
    $rec['identity_confidence'] = [string] $Identity.confidence

    # sanction is an organisational policy fact. A device cannot know whether its
    # employer blessed a tool, and emitting "sanctioned" because the publisher is
    # reputable is exactly the invented governance signal this surface exists to remove.
    $rec['sanction'] = 'unknown'

    # sdlc_provenance is unknown, not none, and the distinction is load bearing: the
    # backend reports `none` as a FINDING (we looked, no control applied) and `unknown`
    # as a COLLECTION GAP, and refuses to sum them. A device-side script cannot see
    # whether a repository, pipeline, review or change record stood between authoring
    # and running - that evidence lives in source control and CI, not on the laptop.
    # Emitting `none` here would manufacture the headline finding of the whole surface
    # on every device that installed the tool.
    $rec['sdlc_provenance'] = 'unknown'

    # null, never 0. "Uncounted" and "this citizen developer built nothing" are opposite
    # readings, and the field is window-scoped, which nothing on disk is.
    $rec['artifacts_authored'] = $null

    if (-not [string]::IsNullOrWhiteSpace([string] $Endpoint.endpoint_id)) {
        $ep = [ordered]@{}
        $ep['endpoint_id'] = [string] $Endpoint.endpoint_id
        $ep['os_platform'] = [string] $Endpoint.os_platform
        $ep['os_version'] = [string] $Endpoint.os_version
        $ep['managed'] = [bool] $Endpoint.managed
        $ep['identity_confidence'] = [string] $Identity.confidence
        # Omitted entirely, not emitted empty, when -OmitHostname / AVA_EUC_OMIT_HOSTNAME=1
        # is in force. `"hostname":""` would parse to None anyway, but it reads in the log
        # group as a collector that failed to determine the hostname rather than one told
        # not to send it.
        if (-not [string]::IsNullOrWhiteSpace([string] $Endpoint.hostname)) {
            $ep['hostname'] = [string] $Endpoint.hostname
        }
        if (-not [string]::IsNullOrWhiteSpace([string] $Identity.principal)) {
            $ep['owner_principal'] = [string] $Identity.principal
        }
        $rec['endpoint'] = $ep
    }

    $rec['capabilities'] = $capArray.ToArray()
    $rec['last_seen'] = Get-NowUtc
    return $rec
}

function ConvertTo-DigestLine {
    param($Record)
    $line = ($Record | ConvertTo-Json -Compress -Depth 6)

    if ($line -match '"capabilities":\s*\{') {
        throw ('capabilities serialised as a JSON object instead of an array; the backend ' +
               'would parse this as zero capabilities. Wrap the collection in @().')
    }
    if ($line -notmatch '"capabilities":\s*\[') {
        throw 'capabilities is missing from the serialised record.'
    }
    if ($line -match 'System\.Collections|System\.Management\.Automation') {
        throw ('ConvertTo-Json depth was exceeded, so a nested object serialised as a type ' +
               'name. Raise -Depth.')
    }
    if ($line -match "[\r\n]") {
        throw 'the serialised record spans more than one line; the CloudWatch agent ships per line.'
    }
    return $line
}

function Initialize-DigestFile {
    param([string] $Path)
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        # Default ProgramData ACLs give the creating user full control and leave other
        # users unable to append. This collector runs once per signed-in user on a shared
        # device, so without this grant the second user's digest silently never lands.
        #
        # The grant is deliberately NOT inheritable onto CONTAINERS. This same tree is
        # where the deployment lands the collector and where schedule-windows.ps1 stages
        # the CloudWatch agent's own configuration (C:\ProgramData\ava\euc-collector\),
        # and the agent runs as LocalSystem. An (OI)(CI)Modify ACE here therefore lets any
        # local non-admin rewrite that staged config, and the next -InstallAgentConfig
        # would have the agent tail whatever file they named - raw mcp_config.json, env
        # VALUES and all - with the exclude filters removed. It also lets them rewrite the
        # collector script that every OTHER user's scheduled task then runs.
        #
        # Measured with icacls: (OI)(CI)M leaves BUILTIN\Users:(I)(M) on
        # euc-collector\cloudwatch-agent-config-windows.json, and so does (OI) alone,
        # because a subdirectory still receives an inherit-only copy that reaches the files
        # inside it. (NP) is the flag that stops the descent.
        #
        # So the folder itself gets only "add a file" - the digest, plus the .1 archive
        # that rotation renames it to - and Modify is inherited by the FILES in that one
        # folder and nowhere below it. A digest recreated after rotation picks the ACE up
        # by inheritance, so a second user can still append once the first has rotated.
        #
        # icacls with the well-known SID rather than Set-Acl with 'BUILTIN\Users': the
        # .NET FileSystemAccessRule constructor resolves the account through the domain,
        # which fails with "the trust relationship between this workstation and the primary
        # domain failed" on a laptop that is off the corporate network - exactly the device
        # this collector targets, and a failure that would leave the ACL unset.
        if (Test-RunningElevated) {
            try {
                $usersSid = '*S-1-5-32-545'
                & icacls.exe $dir /grant:r "${usersSid}:(RX,WD)" "${usersSid}:(OI)(NP)(M)" |
                    Out-Null
                if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE" }
            } catch {
                Write-Warning ('Could not grant append rights on the digest directory: ' +
                               $_.Exception.Message)
            }
        }
    }
}

function Invoke-DigestRotation {
    param([string] $Path, [int] $MaxBytes, [int] $Keep)
    $info = Get-FileInfoSafe $Path
    if ($null -eq $info -or $info.Length -le $MaxBytes) { return }

    $archive = $Path + '.1'
    try {
        if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
        Move-Item -LiteralPath $Path -Destination $archive -Force
        Write-Verbose 'Rotated the digest file.'
        return
    } catch {
        Write-Verbose ('Rename-based rotation was blocked (' + $_.Exception.GetType().Name +
                       '); trimming in place instead.')
    }

    # The CloudWatch agent holds a read handle and may block the rename. Trimming in
    # place shrinks the file, which makes the agent re-ship from offset 0 - and that is
    # survivable rather than merely tolerable: _merge in govern_euc_service.py keys
    # records on (endpoint_id, tool, principal) and dedupes capabilities by
    # (capability, permission), so a re-shipped line merges into the record it duplicates.
    #
    # The trim is bounded in BYTES, not only in lines, and that is the whole point. A real
    # digest line measures ~5 KB, so retaining $Keep=400 lines leaves ~2.1 MB - ABOVE the
    # 1 MB threshold that triggered the rotation. Measured: 3,201,600 bytes in, 2,134,400
    # bytes out, threshold 1,048,576. A line-only trim therefore never converges: the file
    # sits above the threshold forever, gets re-trimmed on every run, and every re-trim
    # makes the agent re-ship the whole retained file from offset 0 - ~2 MB of duplicate
    # PutLogEvents per device every 15 minutes, which at fleet scale is a self-inflicted
    # throttle and an ingestion bill rather than a capped log.
    try {
        $tail = @(Get-Content -LiteralPath $Path -Tail $Keep -ErrorAction Stop)
        # Half the threshold, so the file has room to grow before the next rotation instead
        # of re-rotating on the very next append.
        $budget = [Math]::Max(1, [int] ($MaxBytes / 2))
        $kept = New-Object 'System.Collections.ArrayList'
        $used = 0
        for ($i = $tail.Count - 1; $i -ge 0; $i--) {
            # +1 for the newline this line will be written with.
            $size = [System.Text.Encoding]::UTF8.GetByteCount([string] $tail[$i]) + 1
            if ($used -gt 0 -and ($used + $size) -gt $budget) { break }
            [void] $kept.Insert(0, [string] $tail[$i])
            $used += $size
            # A line is never split - a truncated JSON event is unparseable, not smaller -
            # so the newest line is always retained whole. -MaxDigestBytes is floored at
            # 2 * $MAX_LINE_BYTES precisely so that one whole line always fits the budget
            # and this cannot leave the file above the threshold.
            if ($used -ge $budget) { break }
        }
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        $text = $(if ($kept.Count -eq 0) { '' } else { (($kept.ToArray() -join "`n") + "`n") })
        [System.IO.File]::WriteAllText($Path, $text, $utf8)
        Write-Verbose ('Trimmed the digest file in place to ' + $kept.Count + ' line(s), ' +
                       $used + ' bytes.')
    } catch {
        Write-Warning ('Could not cap the digest file: ' + $_.Exception.Message)
    }
}

function Write-DigestLine {
    param([string] $Line, [string] $Path)
    $bytes = [System.Text.Encoding]::UTF8.GetByteCount($Line)
    if ($bytes -gt $MAX_LINE_BYTES) {
        # Truncating JSON produces an unparseable event rather than a smaller one, and
        # the backend would count it as malformed. Dropping it with a warning keeps the
        # malformed counter honest.
        Write-Warning ('Skipping a digest line of ' + $bytes +
                       ' bytes: it exceeds the per-event limit and cannot be truncated ' +
                       'without corrupting the JSON.')
        return
    }
    if ($DryRun) { Write-Output $Line; return }
    # UTF8Encoding($false) because Out-File -Encoding utf8 on PowerShell 5.1 writes a
    # byte-order mark, and a BOM in front of the first line makes that event unparseable.
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::AppendAllText($Path, $Line + "`n", $utf8)
}

# ─────────────────────────────────────────────────────────────────────────────────────
# Main
# ─────────────────────────────────────────────────────────────────────────────────────

function Invoke-Collection {
    $endpoint = Get-EndpointFacts
    if ([string]::IsNullOrWhiteSpace([string] $endpoint.endpoint_id)) {
        # Without a stable device id the endpoint block does not parse, the record loses
        # its merge key, and every collection would look like a new device. Better to
        # report nothing and say why.
        Write-Warning ('No stable device identifier could be read (neither an SSM ' +
                       'registration nor MachineGuid), so no digest was written. The ' +
                       'username is not used as a fallback: it is not a device identity.')
        return @()
    }
    Write-Verbose ('endpoint_id from ' + $endpoint.id_source + '; managed=' +
                   $endpoint.managed + $(if ($endpoint.mdm_provider) {
                       ' via ' + $endpoint.mdm_provider } else { '' }))

    $records = New-Object 'System.Collections.ArrayList'
    foreach ($root in (Get-UserProfileRoots)) {
        # One line per (tool, principal). Two people sharing a device are two records in
        # the backend's identity triple, and collapsing them into one line would
        # attribute one person's agents to the other.
        foreach ($probe in @('Get-QuickRecord', 'Get-ClaudeDesktopRecord')) {
            try {
                $rec = & $probe -UserRoot ([string] $root.path) `
                                -IsCurrentUser ([bool] $root.current) -Endpoint $endpoint
                if ($null -ne $rec) { $records.Add($rec) | Out-Null }
            } catch {
                # One tool's config surprise must not cost the others. The scheduler sees
                # a successful run because the other probes still produced their records.
                Write-Warning ($probe + ' failed for a profile and was skipped: ' +
                               $_.Exception.Message + ' (line ' +
                               $_.InvocationInfo.ScriptLineNumber + ')')
            }
        }
    }
    return $records
}

$exitCode = $script:EXIT_OK
try {
    $records = @(Invoke-Collection)
    if ($records.Count -eq 0) {
        Write-Verbose ('No agentic end-user tool with a readable configuration was found. ' +
                       'Emitting nothing and exiting 0 - an absent tool is a clean result.')
        exit $script:EXIT_OK
    }

    $lines = New-Object 'System.Collections.Generic.List[string]'
    foreach ($rec in $records) {
        try { $lines.Add((ConvertTo-DigestLine $rec)) | Out-Null }
        catch {
            Write-Warning ('Dropping a record that failed the digest contract check: ' +
                           $_.Exception.Message)
        }
    }
    if ($lines.Count -eq 0) { exit $script:EXIT_OK }

    if (-not $DryRun) {
        try {
            Initialize-DigestFile $DigestPath
            Invoke-DigestRotation -Path $DigestPath -MaxBytes $MaxDigestBytes -Keep $KeepLines
        } catch {
            # -ErrorAction Continue is load bearing. $ErrorActionPreference is 'Stop' for
            # this whole script, and Write-Error OBEYS it: without the override the call
            # below throws a WriteErrorException, the `exit 3` never runs, the outer catch
            # re-wraps the message, its own Write-Error throws again unhandled, and the
            # task reports exit 1. Verified on 5.1.26100 - exit 3 was unreachable.
            Write-Error ('The digest file at ' + (Protect-Leaf $DigestPath) +
                         ' is not writable: ' + $_.Exception.Message +
                         ' Run the collector elevated or as SYSTEM.') -ErrorAction Continue
            exit $script:EXIT_DIGEST_UNWRITABLE
        }
    }

    foreach ($line in $lines) { Write-DigestLine -Line $line -Path $DigestPath }
    Write-Verbose ('Wrote ' + $lines.Count + ' digest line(s).')
} catch {
    # Same override, same reason: Write-Error honours $ErrorActionPreference = 'Stop', so
    # without it this line throws out of the catch and `exit $exitCode` below is dead code.
    Write-Error ('The EUC collector failed: ' + $_.Exception.Message) -ErrorAction Continue
    $exitCode = $script:EXIT_DIGEST_UNWRITABLE
}
exit $exitCode

#!/bin/sh
# collect-euc-digest.sh — macOS/Linux device-side EUC agentic-tool collector.
#
# Discovers agentic end-user tooling on this device, maps what it finds to the
# AVA capability enum, redacts, and appends ONE JSON line per tool to a digest
# file. The CloudWatch agent tails that file and ships it to log group
# /ava/govern/euc/agent-digest; the backend reads it with Logs Insights in
# services/govern_euc_collectors.py (CloudWatchLogsCollector._record_from_object)
# and models/govern_euc.py carries the field-by-field rationale.
#
# WHY a script rather than pointing the CloudWatch agent at ~/.quickwork directly
# ------------------------------------------------------------------------------
# The agent is a log TAILER, and the config directory fails it three ways: config
# files are rewritten rather than appended (so the agent re-ships whole files on
# every edit), it has no inventory semantics at all (no "file changed" event, no
# mtime, no listing), and raw agentic-tool config contains MCP environment
# variable VALUES, which is exactly where credentials live. So the device redacts
# first and the agent only ever sees the redacted line.
#
# ABSOLUTE RULE — and the reason this script is deliberately boring
# ------------------------------------------------------------------------------
# Never emit an environment variable VALUE, token, password, API key, secret,
# connection string, or file content. Environment variable NAMES and a COUNT
# only. Never emit an absolute path containing a username — a basename or a
# relative label instead. A bug here ships customer credentials into CloudWatch
# Logs across the whole fleet, which is strictly worse than the risk being
# governed, so every value that reaches the output passes a character ALLOWLIST
# rather than an escaping attempt.
#
# Portability
# ------------------------------------------------------------------------------
# POSIX sh. macOS still ships bash 3.2 (it never moved past GPLv2), so anything
# bash-4-only — associative arrays, mapfile, ${x,,} — is unavailable. Writing to
# POSIX sh costs nothing here and also runs under dash on Debian-family Linux.
#
# Operational contract
# ------------------------------------------------------------------------------
# No network calls. Idempotent. Safe to run every 15 minutes from a launchd
# LaunchAgent, a systemd user timer, or cron. Exits 0 when no tool is installed,
# when another run holds the lock, and when an individual probe fails: a
# monitoring collector must never be the reason a scheduler reports a failure,
# because an alerting loop on the governance tool trains operators to disable it.
#
# Environment overrides (all optional, all validated before use)
# ------------------------------------------------------------------------------
#   AVA_EUC_TARGET_HOME     home directory to inspect. Set this when an MDM loops
#                           the script over real user homes from a root context.
#   AVA_EUC_LOG_DIR         override the digest directory entirely.
#   AVA_EUC_ENDPOINT_ID     the MDM's own device id (Intune device id, Jamf
#                           serial). Takes precedence over local discovery
#                           because it is the id the customer's other reports
#                           join on. MUST NOT be a username: endpoint_id is the
#                           key the backend groups devices by.
#   AVA_EUC_SANCTION        sanctioned|unsanctioned|pending_review|unknown.
#                           The device cannot know the organisation's stance, so
#                           the default is `unknown` and any other value has to
#                           be pushed by the deployment that knows it.
#   AVA_EUC_PRINCIPAL       directory principal, when the MDM already knows it.
#   AVA_EUC_IDENTITY_CONFIDENCE  federated|inferred — how the line above was
#                           obtained. Defaults to `inferred`, the conservative
#                           reading, because an unstated join is not attestable.
#   AVA_EUC_OMIT_HOSTNAME=1 for estates whose hostnames embed the username.
#   AVA_EUC_DIGEST_MAX_BYTES  rotation threshold. Default 5 MiB.

set -eu

# pipefail is deliberately NOT enabled. Every pipeline below ends in a `grep`,
# `head`, `wc` or `tr` whose "no match" exit status is a normal outcome, and
# under pipefail those become fatal under `set -e` — which would turn "this
# device has no Quick launch agent" into "the collector crashed". No logic here
# infers success from a pipeline's exit status, so pipefail buys nothing and
# costs a class of false failures.

TOOL_NAME="Amazon Quick on desktop"
TOOL_VENDOR="AWS"

warn() {
    # Operator channel only. Nothing written here ever reaches the digest, so it
    # cannot become governance data by accident.
    printf 'ava-euc-collector: %s\n' "$1" >&2
}

is_single_line() {
    # `grep -Eq '^…$'` anchors PER LINE, not per string. A multi-line override whose
    # FIRST line is shape-valid therefore passes every validator below with the rest
    # of the payload still attached, and the Python emitter's json.dumps then escapes
    # the newline and ships the remainder INSIDE the JSON string — an environment
    # variable VALUE in the digest, which is the one thing this script must never do.
    # In the degraded shell path it is worse: json_atom deletes the newline and turns
    # the payload's `=` into `_`, which also defeats the CloudWatch agent's
    # `<secret-word>…[:=]…` exclude filter, so the safety net does not fire either.
    # Every override is therefore proved to be ONE LINE before its shape is matched.
    [ "$(printf '%s' "${1:-}" | wc -l | tr -d '[:space:]')" = "0" ]
}

# ─────────────────────────────────────────────────────────────────────────────
# Facts about this device
#
# The OS probes (ioreg, sw_vers, ssm-cli, klist) live in shell because that is
# what they are for; the JSON config PARSING lives in the embedded Python below
# because hand-rolled JSON handling is where these collectors leak malformed
# lines and, worse, unredacted values.
# ─────────────────────────────────────────────────────────────────────────────

UNAME_S=$(uname -s 2>/dev/null || printf 'unknown')
case "$UNAME_S" in
    Darwin) OS_PLATFORM="macos" ;;
    Linux)  OS_PLATFORM="linux" ;;
    # The model documents os_platform as windows|macos|linux. An unrecognised
    # kernel gets an EMPTY value that is omitted from the record rather than a
    # made-up one: a wrong platform silently mis-buckets a whole fleet cohort.
    *)      OS_PLATFORM="" ;;
esac

resolve_home() {
    if [ -n "${AVA_EUC_TARGET_HOME:-}" ]; then
        printf '%s' "$AVA_EUC_TARGET_HOME"
        return 0
    fi
    if [ -n "${HOME:-}" ]; then
        printf '%s' "$HOME"
        return 0
    fi
    # launchd LaunchDaemons and some cron implementations do not set HOME, and
    # under `set -u` an unguarded $HOME would abort the run. Ask the directory.
    _u=$(id -un 2>/dev/null || printf '')
    if [ -n "$_u" ]; then
        if [ "$OS_PLATFORM" = "macos" ]; then
            dscl . -read "/Users/$_u" NFSHomeDirectory 2>/dev/null \
                | sed -n 's/^NFSHomeDirectory: *//p' | head -n 1
            return 0
        fi
        getent passwd "$_u" 2>/dev/null | cut -d: -f6 | head -n 1
    fi
}

TARGET_HOME=$(resolve_home || printf '')
if [ -z "$TARGET_HOME" ] || [ ! -d "$TARGET_HOME" ]; then
    warn "could not resolve a home directory to inspect; set AVA_EUC_TARGET_HOME"
    exit 0
fi

LOCAL_USER=$(id -un 2>/dev/null || printf '')

os_version() {
    if [ "$OS_PLATFORM" = "macos" ]; then
        _v=$(sw_vers -productVersion 2>/dev/null || printf '')
        if [ -n "$_v" ]; then
            printf 'macOS %s' "$_v"
            return 0
        fi
    fi
    if [ -r /etc/os-release ]; then
        # Read with sed rather than sourcing the file. /etc/os-release is
        # shell-fragment-compatible by spec, but sourcing it executes it, and a
        # collector that runs fleet-wide every 15 minutes should not execute
        # anything it merely wants to read.
        _v=$(sed -n 's/^PRETTY_NAME=["]\{0,1\}\([^"]*\)["]\{0,1\}$/\1/p' /etc/os-release 2>/dev/null | head -n 1)
        if [ -n "$_v" ]; then
            printf '%s' "$_v"
            return 0
        fi
    fi
    uname -r 2>/dev/null || printf ''
}

OS_VERSION=$(os_version || printf '')

HOSTNAME_VALUE=""
if [ "${AVA_EUC_OMIT_HOSTNAME:-0}" != "1" ]; then
    # The backend masks hostname before egress, but masking is tuned for ARNs and
    # account ids, not for `jdoe-mbp`. Estates whose naming convention embeds the
    # username should set AVA_EUC_OMIT_HOSTNAME=1; endpoint_id below is already a
    # stable device identity, so the hostname is convenience, not the join key.
    HOSTNAME_VALUE=$(hostname -s 2>/dev/null || uname -n 2>/dev/null || printf '')
fi

# ── endpoint_id ──────────────────────────────────────────────────────────────
# SSM managed instance id when the node is registered, else the hardware UUID.
# NEVER the username: endpoint_id is a device identity that the backend groups
# and dedupes on, and a username there both leaks the person and collapses two
# of a user's devices into one row.

ssm_managed_id() {
    # Registration file first. It is a plain local read with no agent process and
    # no IMDS involvement, which matters because this script promises no network
    # calls — including link-local ones.
    for _f in /var/lib/amazon/ssm/registration /opt/aws/ssm/registration; do
        if [ -r "$_f" ]; then
            _id=$(grep -Eo 'mi-[0-9a-f]{8,}' "$_f" 2>/dev/null | head -n 1)
            if [ -n "$_id" ]; then
                printf '%s' "$_id"
                return 0
            fi
        fi
    done
    # ssm-cli reads local agent state, but on EC2 it resolves the `i-…` id from
    # IMDS internally. That is a link-local call made by another process, not by
    # us, and it is why the file path above is tried first.
    for _c in /usr/bin/ssm-cli /opt/aws/ssm/bin/ssm-cli /snap/amazon-ssm-agent/current/ssm-cli; do
        if [ -x "$_c" ]; then
            # Matched WITH the surrounding quotes from ssm-cli's JSON rather than
            # with a \b word boundary: \b is a GNU extension and macOS ships BSD
            # grep, where it is not guaranteed.
            _id=$("$_c" get-instance-information 2>/dev/null \
                | grep -Eo '"(mi|i)-[0-9a-f]{8,}"' | head -n 1 | tr -d '"' || printf '')
            if [ -n "$_id" ]; then
                printf '%s' "$_id"
                return 0
            fi
        fi
    done
}

hardware_uuid() {
    if [ "$OS_PLATFORM" = "macos" ]; then
        ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null \
            | grep -i 'IOPlatformUUID' | head -n 1 \
            | grep -Eo '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}' \
            | head -n 1
        return 0
    fi
    # /etc/machine-id is the documented stable host id. Caveat worth knowing
    # before you debug a duplicate-endpoint report: a VM template cloned without
    # re-running systemd-machine-id-setup gives every clone the SAME id, which
    # merges a whole fleet into one endpoint record. product_uuid is the
    # tiebreaker but is root-readable only, hence the ordering.
    for _f in /etc/machine-id /var/lib/dbus/machine-id /sys/class/dmi/id/product_uuid; do
        if [ -r "$_f" ]; then
            _v=$(tr -d '[:space:]' < "$_f" 2>/dev/null || printf '')
            if [ -n "$_v" ]; then
                printf '%s' "$_v"
                return 0
            fi
        fi
    done
}

SSM_ID=$(ssm_managed_id || printf '')
ENDPOINT_ID=""
if [ -n "${AVA_EUC_ENDPOINT_ID:-}" ]; then
    # Highest precedence, because on an Intune or Jamf estate the MDM's own
    # device id is the id every other report in the customer's environment joins
    # on. The model documents endpoint_id as deliberately opaque and
    # collector-scoped for exactly this reason. Validated so a templating mistake
    # in the MDM payload cannot inject anything.
    # The bound matches the allowlist the Python side applies to the same value.
    # A longer id would pass here and then be replaced with <redacted> there,
    # silently breaking the join the id exists for.
    if is_single_line "$AVA_EUC_ENDPOINT_ID" \
       && printf '%s' "$AVA_EUC_ENDPOINT_ID" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._:-]{1,95}$'; then
        ENDPOINT_ID="$AVA_EUC_ENDPOINT_ID"
    else
        warn "AVA_EUC_ENDPOINT_ID is not id-shaped; ignoring it and falling back to a device id"
    fi
fi
if [ -z "$ENDPOINT_ID" ]; then
    ENDPOINT_ID="$SSM_ID"
fi
if [ -z "$ENDPOINT_ID" ]; then
    ENDPOINT_ID=$(hardware_uuid || printf '')
fi
# An empty ENDPOINT_ID is handled, not faked. _record_from_object drops the whole
# endpoint block when endpoint_id is missing, and the model documents that as
# "the device behind it is genuinely unknown rather than assumed absent" — which
# is the honest reading. Inventing an id from the hostname or the username would
# create a device that does not exist.

# ── managed ──────────────────────────────────────────────────────────────────
# managed=false tells the backend the permission states are assumptions and it
# escalates risk by 1.15x. So false has to be reported honestly rather than
# defaulted to true for a tidier dashboard.
MANAGED="false"
if [ -n "$SSM_ID" ]; then
    MANAGED="true"
else
    for _m in /usr/local/bin/jamf \
              "/Library/Intune/Microsoft Intune Agent.app" \
              /usr/local/munki/managedsoftwareupdate \
              /opt/jc/jumpcloud-agent; do
        if [ -e "$_m" ]; then
            MANAGED="true"
            break
        fi
    done
fi

# ── identity ─────────────────────────────────────────────────────────────────
# A local short username is NOT a directory principal. Emitting it would both
# fabricate federated identity and leak the username the endpoint_id rule above
# exists to keep out of the log group. So: a real principal or none.
PRINCIPAL=""
IDENTITY_CONFIDENCE="unattributable"

looks_like_principal() {
    is_single_line "$1" || return 1
    printf '%s' "$1" | grep -Eq '^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'
}

if [ -n "${AVA_EUC_PRINCIPAL:-}" ]; then
    if looks_like_principal "$AVA_EUC_PRINCIPAL"; then
        PRINCIPAL="$AVA_EUC_PRINCIPAL"
        case "${AVA_EUC_IDENTITY_CONFIDENCE:-}" in
            federated) IDENTITY_CONFIDENCE="federated" ;;
            # Default to the weaker claim when the deployment did not state how
            # it resolved the principal. `federated` is an attestation-grade
            # claim and must be asserted deliberately, never inherited.
            *)         IDENTITY_CONFIDENCE="inferred" ;;
        esac
    else
        warn "AVA_EUC_PRINCIPAL is not a principal-shaped value; ignoring it rather than emitting it"
    fi
fi

if [ -z "$PRINCIPAL" ] && command -v klist >/dev/null 2>&1; then
    # A live Kerberos ticket names a directory principal the KDC issued, which is
    # the one on-device signal that genuinely earns `federated`. MIT klist prints
    # "Default principal:", Heimdal (macOS) prints "Principal:" — match both.
    _k=$(klist 2>/dev/null | grep -Ei '^[[:space:]]*(Default )?Principal:' | head -n 1 \
         | sed 's/.*: *//' | tr -d '[:space:]' || printf '')
    if [ -n "$_k" ] && looks_like_principal "$_k"; then
        PRINCIPAL="$_k"
        IDENTITY_CONFIDENCE="federated"
    fi
fi

if [ -z "$PRINCIPAL" ] && [ "$OS_PLATFORM" = "macos" ] && [ -n "$LOCAL_USER" ]; then
    # A mail address on the local user record is usually a cached copy of a
    # directory attribute. Good enough for triage, so `inferred` — explicitly not
    # `federated`, because nothing here proves the directory issued it.
    _e=$(dscl . -read "/Users/$LOCAL_USER" dsAttrTypeStandard:EMailAddress 2>/dev/null \
         | sed -n 's/^EMailAddress: *//p' | head -n 1 | tr -d '[:space:]' || printf '')
    if [ -n "$_e" ] && looks_like_principal "$_e"; then
        PRINCIPAL="$_e"
        IDENTITY_CONFIDENCE="inferred"
    fi
fi

# ── sanction ─────────────────────────────────────────────────────────────────
case "${AVA_EUC_SANCTION:-}" in
    sanctioned|unsanctioned|pending_review) SANCTION="$AVA_EUC_SANCTION" ;;
    *)                                      SANCTION="unknown" ;;
esac

# ── temp directories ─────────────────────────────────────────────────────────
# Quick reaches system temp dirs REGARDLESS of folder grants, which is why
# temp_dir_access is tracked separately from local_file_read: a folder-grant
# attestation alone overstates containment.
TEMP_DIRS=""
for _t in /tmp /var/tmp /usr/tmp; do
    if [ -d "$_t" ]; then
        TEMP_DIRS="${TEMP_DIRS:+$TEMP_DIRS }$_t"
    fi
done

# ── OS-level scheduling ──────────────────────────────────────────────────────
# Config-declared schedules are handled in Python; these are the OS schedulers,
# which are knowable from here and are the stronger evidence — a launchd agent
# fires whether or not the app's own config still lists the job.

count_tool_entries() {
    # $1 = directory to list. Matching is narrow on purpose: a bare /quick/ also
    # hits QuickLook, QuickTime and quicklookd, and a false scheduled_autonomy
    # finding is a 20-point risk score on a device that has no such thing.
    if [ ! -d "$1" ]; then
        printf '0'
        return 0
    fi
    ls -1 "$1" 2>/dev/null \
        | grep -Ei 'quickwork|amazon[._-]?quick|quick[._-]?suite' \
        | grep -Evi 'quicklook|quicktime' \
        | wc -l | tr -d '[:space:]'
}

SCHED_COUNT=0
SCHED_SOURCES=""
add_sched() {
    # $1 = count, $2 = human-readable source name
    if [ "${1:-0}" -gt 0 ] 2>/dev/null; then
        SCHED_COUNT=$((SCHED_COUNT + $1))
        SCHED_SOURCES="${SCHED_SOURCES:+$SCHED_SOURCES, }$2"
    fi
}

if [ "$OS_PLATFORM" = "macos" ]; then
    add_sched "$(count_tool_entries "$TARGET_HOME/Library/LaunchAgents")" "user LaunchAgents"
    add_sched "$(count_tool_entries /Library/LaunchAgents)" "system LaunchAgents"
    add_sched "$(count_tool_entries /Library/LaunchDaemons)" "LaunchDaemons"
else
    add_sched "$(count_tool_entries "$TARGET_HOME/.config/systemd/user")" "systemd user units"
    add_sched "$(count_tool_entries /etc/systemd/system)" "systemd system units"
fi
# `crontab -l` content is never emitted — only how many lines matched. A crontab
# line can carry a credential in an argument, so the count is the whole signal.
CRON_COUNT=$(crontab -l 2>/dev/null \
    | grep -Ei 'quickwork|amazon[._-]?quick|quick[._-]?suite' \
    | grep -Evi 'quicklook|quicktime' | wc -l | tr -d '[:space:]' || printf '0')
add_sched "$CRON_COUNT" "the user crontab"

# ── application presence and version ────────────────────────────────────────
APP_PRESENT="false"
TOOL_VERSION=""
if [ "$OS_PLATFORM" = "macos" ]; then
    # Glob rather than a fixed bundle name: the shipped bundle name is not
    # something this repo has verified, and a wrong literal would report every
    # installed device as clean. An unmatched glob stays literal in sh, hence the
    # -d guard.
    for _app in /Applications/*Quick*.app "$TARGET_HOME"/Applications/*Quick*.app; do
        if [ -d "$_app" ]; then
            APP_PRESENT="true"
            TOOL_VERSION=$(defaults read "$_app/Contents/Info" CFBundleShortVersionString 2>/dev/null \
                           || printf '')
            if [ -z "$TOOL_VERSION" ] && [ -x /usr/libexec/PlistBuddy ]; then
                TOOL_VERSION=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' \
                               "$_app/Contents/Info.plist" 2>/dev/null || printf '')
            fi
            break
        fi
    done
fi
# There is no documented Linux build of the Quick desktop app, so no installed-
# application probe exists for it here. On Linux the config directory is the only
# evidence, and tool_version is omitted rather than guessed.

# ─────────────────────────────────────────────────────────────────────────────
# Digest file: location, lock, rotation
# ─────────────────────────────────────────────────────────────────────────────

# Directories and scratch files this script creates are user-private, which is what
# keeps the per-user fallback digest directory out of other users' reach. The digest
# FILE created by this script is 0600 for the same reason — see ensure_digest below
# for why world-readable bought nothing here.
umask 077

resolve_log_dir() {
    if [ -n "${AVA_EUC_LOG_DIR:-}" ]; then
        if mkdir -p "$AVA_EUC_LOG_DIR" 2>/dev/null && [ -w "$AVA_EUC_LOG_DIR" ]; then
            printf '%s' "$AVA_EUC_LOG_DIR"
            return 0
        fi
        warn "AVA_EUC_LOG_DIR is not writable; falling back to the default location"
    fi
    # /var/log/ava is the fleet-standard location and the one the shipped
    # CloudWatch agent config names first.
    if [ -d /var/log/ava ] && [ -w /var/log/ava ]; then
        printf '%s' /var/log/ava
        return 0
    fi
    if mkdir -p /var/log/ava 2>/dev/null && [ -w /var/log/ava ]; then
        printf '%s' /var/log/ava
        return 0
    fi
    # The per-user fallback is the NORMAL case, not the exception: this collector
    # has to run in the user's context to see ~/.quickwork at all, and /var/log
    # is root-owned on both platforms. ~/Library/Logs is the documented
    # user-writable log location on macOS (Console.app surfaces it); on Linux
    # XDG_STATE_HOME is the equivalent for state that should survive a reboot.
    # The shipped CloudWatch agent config globs both paths for this reason.
    if [ "$OS_PLATFORM" = "macos" ]; then
        _d="$TARGET_HOME/Library/Logs/ava"
    else
        _d="${XDG_STATE_HOME:-$TARGET_HOME/.local/state}/ava/log"
    fi
    if mkdir -p "$_d" 2>/dev/null; then
        printf '%s' "$_d"
        return 0
    fi
}

LOG_DIR=$(resolve_log_dir || printf '')
if [ -z "$LOG_DIR" ]; then
    warn "no writable digest directory; nothing collected"
    exit 0
fi

DIGEST="$LOG_DIR/euc-agent-digest.log"
LOCK_DIR="$LOG_DIR/.euc-collector.lock"
TMP_OUT="$LOG_DIR/.euc-digest.$$.tmp"
TMP_ERR="$LOG_DIR/.euc-digest.$$.err"

cleanup() {
    rm -f "$TMP_OUT" 2>/dev/null || true
    rm -f "$TMP_ERR" 2>/dev/null || true
    rm -f "$LOCK_DIR/pid" 2>/dev/null || true
    rmdir "$LOCK_DIR" 2>/dev/null || true
}

append_digest() {
    # The ONLY writer to the digest, so the one failure mode is handled in one
    # place. $1 = file whose contents to append. Returns non-zero on failure,
    # and callers must treat that as "not delivered" rather than ignoring it.
    #
    # This append is the single command in the script that touches a file another
    # user may own. On a shared device the digest is deliberately 0644 and
    # machine-wide, so user B can hold the lock — the DIRECTORY is writable, which
    # is all the lock needs — and still be unable to append to a digest that user
    # A created. A full filesystem fails identically. Under `set -e` an unguarded
    # `>>` aborts the run with a NON-ZERO status, which is exactly what the
    # operational contract at the top of this file forbids: a governance collector
    # must never be the reason launchd, systemd or cron reports a failure, because
    # an alerting loop on the monitoring tool trains operators to disable it.
    #
    # The digest path is deliberately absent from the warning. warn() is the
    # operator channel and an absolute digest path carries the account name of the
    # person on the device.
    ensure_digest
    if cat "$1" >> "$DIGEST"; then
        return 0
    fi
    warn "could not append to the digest file: it is not writable by this user, or the filesystem is full. The record was collected but NOT delivered this run."
    return 1
}

# mkdir is the POSIX atomic lock primitive — `[ -e ] && touch` races, and
# flock(1) does not exist on macOS.
if mkdir "$LOCK_DIR" 2>/dev/null; then
    trap cleanup EXIT HUP INT TERM
    printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
else
    _old=$(cat "$LOCK_DIR/pid" 2>/dev/null || printf '')
    # Validated as a bare positive integer before it reaches `kill`. A truncated
    # or foreign pid file can hold `-1`, and `kill -0 -1` is a permission probe
    # against EVERY process this user owns — it succeeds, so the run below would
    # decide a live holder exists and exit 0. That wedges collection on the device
    # permanently, and the dashboard reads a device that never reports as a clean
    # device, which is the failure mode the stale-lock break exists to prevent.
    case "$_old" in
        ''|*[!0-9]*) _old="" ;;
    esac
    if [ -n "$_old" ] && kill -0 "$_old" 2>/dev/null; then
        warn "run $_old still holds the lock; exiting 0 so the scheduler sees no failure"
        exit 0
    fi
    # A killed run leaves the directory behind, and a stale lock that is never
    # broken silently stops collection on that device forever — the worst
    # failure mode for a governance feed, because the dashboard reads it as a
    # clean device.
    warn "breaking a stale lock left by a previous run"
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    if mkdir "$LOCK_DIR" 2>/dev/null; then
        trap cleanup EXIT HUP INT TERM
        printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
    else
        warn "could not acquire the lock; exiting 0"
        exit 0
    fi
fi

DIGEST_MAX_BYTES="${AVA_EUC_DIGEST_MAX_BYTES:-5242880}"
case "$DIGEST_MAX_BYTES" in
    ''|*[!0-9]*) DIGEST_MAX_BYTES=5242880 ;;
esac

if [ -f "$DIGEST" ]; then
    _size=$(wc -c < "$DIGEST" 2>/dev/null | tr -d '[:space:]' || printf '0')
    case "$_size" in
        ''|*[!0-9]*) _size=0 ;;
    esac
    if [ "$_size" -ge "$DIGEST_MAX_BYTES" ]; then
        # Rename, never truncate in place. The CloudWatch agent tracks its read
        # offset against an open file handle; truncating under it leaves the agent
        # reading past EOF and shipping nothing at all until it restarts, which
        # presents as a device that went quiet. Renaming is the rotation the agent
        # is built to follow. One previous generation is kept so a rotation
        # between runs does not lose the window.
        if mv -f "$DIGEST" "$DIGEST.1" 2>/dev/null; then
            # Recreate by copying the rotated file and emptying the copy, rather
            # than by letting the next append create a fresh file under this
            # script's `umask 077`. `cp -p` carries the EXISTING mode and owner
            # across, which is what keeps rotation from silently re-permissioning a
            # digest an MDM deliberately set up; the copy is a new inode the agent
            # has never opened, so emptying it is safe in a way that emptying the
            # original never is. Only the fallback, where cp failed and there is no
            # mode to preserve, picks a mode, and it picks the private one.
            #
            # `printf ''` rather than `:` to do the truncating, here and in
            # ensure_digest. MEASURED: `:` is a POSIX SPECIAL built-in, and the
            # standard requires a non-interactive shell to ABORT on a redirection
            # error with a special built-in — so `: > "$DIGEST" || true` does not
            # return 1 for the `|| true` to swallow, it terminates the script with a
            # non-zero status, which is exactly what the operational contract
            # forbids. Reproduced under both dash (exit 2) and bash-as-sh (exit 1)
            # by pointing $DIGEST at a directory; `printf` is a REGULAR built-in and
            # the identical redirect leaves the shell running with status 0. This
            # matters on the real target: `#!/bin/sh` is dash on Debian-family Linux.
            if cp -p "$DIGEST.1" "$DIGEST" 2>/dev/null; then
                printf '' > "$DIGEST" 2>/dev/null || true
            else
                printf '' > "$DIGEST" 2>/dev/null || true
                chmod 0600 "$DIGEST" 2>/dev/null || true
            fi
        fi
    fi
fi

ensure_digest() {
    # Called immediately before an append, never up front: a device with no
    # agentic tool installed should leave no trace at all, so an empty digest is
    # not created speculatively.
    #
    # Created explicitly rather than implicitly by the `>>` so the mode is a
    # deliberate 0600 and not merely this script's umask.
    #
    # 0600, NOT 0644. The mode this file used to get was justified by "on a shared
    # device every user's collector appends to one machine-wide file", and 0644 does
    # not deliver that: mode 644 grants other users READ, never write, so a second
    # user's collector cannot append at 0644 any more than it can at 0600. The
    # world-readable bit therefore bought only the downside — on a shared laptop any
    # local account could read every other account's directory principal, MCP server
    # inventory, connector list and granted-folder names straight out of
    # /var/log/ava. The CloudWatch agent ships with run_as_user root, so it reads
    # 0600 fine, and this branch only fires for a file this script created, which is
    # single-owner by construction. A genuinely shared machine-wide digest needs a
    # GROUP every collector user is in plus 0660 — set up by schedule-unix.sh, which
    # pre-creates the file, so this branch never touches it.
    #
    # `printf ''`, not `:` — see the rotation block above. A redirection error on
    # the special built-in `:` aborts the shell outright, past the `|| true`, and
    # this is the exact line that did it: $DIGEST occupied by a directory, or a
    # read-only mount, turned "the collector could not write" into "the collector
    # exited non-zero" on every scheduled run.
    if [ ! -f "$DIGEST" ]; then
        printf '' > "$DIGEST" 2>/dev/null || true
        chmod 0600 "$DIGEST" 2>/dev/null || true
    fi
}

# ─────────────────────────────────────────────────────────────────────────────
# Emission
# ─────────────────────────────────────────────────────────────────────────────

find_python() {
    _cands=""
    if [ "$OS_PLATFORM" = "macos" ]; then
        # Order matters. /usr/bin/python3 on macOS is a Command Line Tools SHIM:
        # if the CLT is not installed, invoking it can raise a GUI installer
        # prompt — from a LaunchAgent, in the user's session, every 15 minutes.
        # Real interpreters are tried first, and the shim only after the CLT is
        # confirmed present.
        _cands="/opt/homebrew/bin/python3 /usr/local/bin/python3 /Library/Developer/CommandLineTools/usr/bin/python3"
        if xcode-select -p >/dev/null 2>&1; then
            _cands="$_cands /usr/bin/python3"
        fi
    else
        _cands="/usr/bin/python3 /usr/local/bin/python3"
    fi
    for _p in $_cands; do
        if [ -x "$_p" ] && "$_p" -c 'pass' >/dev/null 2>&1; then
            printf '%s' "$_p"
            return 0
        fi
    done
    # PATH last, and still proof-tested by running something.
    if command -v python3 >/dev/null 2>&1; then
        if python3 -c 'pass' >/dev/null 2>&1; then
            printf 'python3'
            return 0
        fi
    fi
}

PYTHON=$(find_python || printf '')

export AVA_EUC_TARGET_HOME_RESOLVED="$TARGET_HOME"
export AVA_EUC_LOCAL_USER_RESOLVED="$LOCAL_USER"
export AVA_EUC_OS_PLATFORM_RESOLVED="$OS_PLATFORM"
export AVA_EUC_OS_VERSION_RESOLVED="$OS_VERSION"
export AVA_EUC_HOSTNAME_RESOLVED="$HOSTNAME_VALUE"
export AVA_EUC_ENDPOINT_ID_RESOLVED="$ENDPOINT_ID"
export AVA_EUC_MANAGED_RESOLVED="$MANAGED"
export AVA_EUC_PRINCIPAL_RESOLVED="$PRINCIPAL"
export AVA_EUC_IDENTITY_RESOLVED="$IDENTITY_CONFIDENCE"
export AVA_EUC_SANCTION_RESOLVED="$SANCTION"
export AVA_EUC_TOOL_NAME_RESOLVED="$TOOL_NAME"
export AVA_EUC_TOOL_VENDOR_RESOLVED="$TOOL_VENDOR"
export AVA_EUC_TOOL_VERSION_RESOLVED="$TOOL_VERSION"
export AVA_EUC_APP_PRESENT_RESOLVED="$APP_PRESENT"
export AVA_EUC_TEMP_DIRS_RESOLVED="$TEMP_DIRS"
export AVA_EUC_SCHED_COUNT_RESOLVED="$SCHED_COUNT"
export AVA_EUC_SCHED_SOURCES_RESOLVED="$SCHED_SOURCES"
export AVA_EUC_TIMESTAMP_RESOLVED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

emitted=0

if [ -n "$PYTHON" ]; then
    # Python owns config parsing and JSON emission. Values are passed through the
    # environment rather than as arguments so nothing has to be quoted twice, and
    # output goes to a temp file first: a mid-run failure must not leave a partial
    # line in the digest, because the backend counts an unparseable event as a
    # malformed device rather than a missing one.
    #
    # stderr goes to a FILE, not /dev/null. The emitter's steady-state chatter
    # ("classified N MCP server definition(s)") must not reach the operator
    # channel — this runs every 15 minutes and cron mails stderr, so an
    # unconditional passthrough is 96 mails a device a day and operators mute the
    # job. But discarding it outright made the one case that matters undiagnosable:
    # when the emitter dies, the only signal was "the python emitter failed" with
    # no reason, on a device the engineer cannot log into. So it is kept and
    # replayed through warn() on the failure path only.
    if "$PYTHON" - > "$TMP_OUT" 2>"$TMP_ERR" <<'PY_EMIT'
"""Parse on-device agentic-tool config, map to capabilities, emit digest lines.

Stdlib only, 3.6-compatible syntax: this runs on whatever python3 the device
happens to have, including the macOS Command Line Tools build.

Redaction is STRUCTURAL, not careful. Config-sourced strings pass a character
allowlist and secret-shaped tokens are replaced wholesale; environment variable
values are never read at all, because the only function that touches an env dict
reads `.keys()`. That is deliberate: careful escaping is how a fleet-wide
collector eventually ships a credential.
"""

import json
import os
import re
import sys


def env(name, default=""):
    v = os.environ.get(name)
    return v if v else default


HOME = env("AVA_EUC_TARGET_HOME_RESOLVED")
# LOCAL_USER is used ONLY as a redaction denylist so a granted folder whose
# basename is the username cannot slip through. It is never emitted.
LOCAL_USER = env("AVA_EUC_LOCAL_USER_RESOLVED")
OS_PLATFORM = env("AVA_EUC_OS_PLATFORM_RESOLVED")
OS_VERSION = env("AVA_EUC_OS_VERSION_RESOLVED")
HOSTNAME = env("AVA_EUC_HOSTNAME_RESOLVED")
ENDPOINT_ID = env("AVA_EUC_ENDPOINT_ID_RESOLVED")
MANAGED = env("AVA_EUC_MANAGED_RESOLVED") == "true"
# `principal` is the ONLY field emitted verbatim — it never passes atom(), because an
# address has to survive intact to be joinable. So it is re-validated here, absolutely
# anchored, independently of the shell's check. The shell uses `grep -Eq '^…$'`, which
# anchors per LINE, and a multi-line value whose first line is address-shaped passed
# it with a payload attached; json.dumps would then escape the newline and ship the
# payload inside the string. Two independent checks on the one unescaped field.
_PRINCIPAL = re.compile(
    r"^[A-Za-z0-9._%+-]{1,128}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}\Z")
PRINCIPAL = env("AVA_EUC_PRINCIPAL_RESOLVED")
if PRINCIPAL and not _PRINCIPAL.match(PRINCIPAL):
    PRINCIPAL = ""
IDENTITY = env("AVA_EUC_IDENTITY_RESOLVED", "unattributable")
# The shell sets `federated` or `inferred` only inside the branches that also set a
# principal, so "a confidence without a principal" is not a state it can produce.
# Dropping a principal here has to restore that invariant, or the record would claim
# attestation-grade identity for a device it names nobody on.
if not PRINCIPAL:
    IDENTITY = "unattributable"
SANCTION = env("AVA_EUC_SANCTION_RESOLVED", "unknown")
TOOL_NAME = env("AVA_EUC_TOOL_NAME_RESOLVED", "Amazon Quick on desktop")
TOOL_VENDOR = env("AVA_EUC_TOOL_VENDOR_RESOLVED", "AWS")
TOOL_VERSION = env("AVA_EUC_TOOL_VERSION_RESOLVED")
APP_PRESENT = env("AVA_EUC_APP_PRESENT_RESOLVED") == "true"
# Intersected with a fixed allowlist rather than trusted as passed. The shell
# side only reports which of these exist, but pinning the emitted strings here
# means no environment quirk (a rewritten TMPDIR, an MSYS-style path translation)
# can put a user path into a field that is supposed to hold three constants.
_KNOWN_TEMP_DIRS = ("/tmp", "/var/tmp", "/usr/tmp")
TEMP_DIRS = [d for d in env("AVA_EUC_TEMP_DIRS_RESOLVED").split() if d in _KNOWN_TEMP_DIRS]
SCHED_SOURCES = env("AVA_EUC_SCHED_SOURCES_RESOLVED")
TIMESTAMP = env("AVA_EUC_TIMESTAMP_RESOLVED")

try:
    SCHED_COUNT = int(env("AVA_EUC_SCHED_COUNT_RESOLVED", "0"))
except ValueError:
    SCHED_COUNT = 0

# ── Redaction primitives ─────────────────────────────────────────────────────

# Tight allowlist: package names, subcommands, hostnames, version strings,
# dotted config filenames. Note there is no `=`, no whitespace, no quote and no
# backslash in the class, so nothing that matches can carry a `KEY=value` pair or
# break out of a JSON string. The leading class admits `.` and `@` because the
# two most reviewer-useful atoms here are `.quickwork/config.json` and
# `@scope/package`, and redacting those loses the legibility the field exists for.
# `\Z` rather than `$` throughout: Python's `$` also matches immediately BEFORE a
# trailing newline, so `$`-anchored allowlists accept "value\n" and the newline then
# rides into the record. `\Z` is absolute end of string and has no such hole.
_ATOM = re.compile(r"^[A-Za-z0-9._@][A-Za-z0-9@._:+/-]{0,95}\Z")
_FLAG = re.compile(r"^--?[A-Za-z0-9][A-Za-z0-9._-]{0,31}\Z")
_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}\Z")
_HTTP_HOST = re.compile(r"^https?://([A-Za-z0-9][A-Za-z0-9.-]{0,252})(?::[0-9]{1,5})?(?:[/?#]|$)")
_SECRETISH = re.compile(
    r"(key|token|secret|passw|pwd|credential|cred|bearer|session|cookie"
    r"|signature|private|sas|dsn|conn)",
    re.I,
)
# A URI is the one config scalar that carries a credential INSIDE something _ATOM
# passes intact: that class admits `:`, `/` and `@`, so
# `postgresql://user:Passw0rd@db.example.com:5432/prod` — the documented argv of the
# reference MCP postgres server, and the single most common way a real MCP config
# holds a database password — matched it character for character and was emitted
# verbatim. Any URI is now reduced to scheme + host, which is the whole governance
# fact (which third party this device reaches) and is the same reduction Protect-Url
# applies in the PowerShell twin.
_URI = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]{0,31})://(.*)\Z", re.S)
_URI_HOST = re.compile(r"^([A-Za-z0-9][A-Za-z0-9.-]{0,252})(?::[0-9]{1,5})?\Z")
# `user:password@host`, the schemeless mysql/mongo shorthand: the same credential
# without the `://` that triggers the reduction above.
_BARE_USERINFO = re.compile(r"^[^@\s]*:[^@\s]*@")
# A long unbroken run that mixes letters and digits is MATERIAL, not a name. No
# package name, subcommand or interpreter looks like this and every API-key format
# does. The 28-character floor is the one Test-SecretLike uses in the PowerShell
# twin; keep the two in step. UUIDs are exempt because a hardware id is a legitimate
# argument and is not secret-shaped.
_OPAQUE = re.compile(r"^[A-Za-z0-9+/=_-]{28,}\Z")
_UUID = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
# 12 capabilities at this bound is ~12 KB, two orders of magnitude under the
# 256 KB CloudWatch Logs event limit, so the cap is about keeping the field
# readable rather than about transport.
_MAX_DETAIL = 1000
_MAX_LISTED = 8


def uri_label(value):
    """A URI reduced to scheme + host. Userinfo, path, query and fragment are dropped.

    Returns None when the token is not URI-shaped, so the caller redacts it whole
    rather than guessing at a host.
    """
    m = _URI.match(value)
    if not m:
        return None
    scheme = m.group(1).lower()
    authority = re.split(r"[/?#]", m.group(2), maxsplit=1)[0]
    creds = "@" in authority
    if creds:
        authority = authority.rsplit("@", 1)[1]
    hm = _URI_HOST.match(authority)
    # Defused BEFORE the note below is appended, not after: the note contains the
    # word "credentials", which would make every inline-credential label look
    # secret-ish to defuse_agent_filter and mangle the `://` of an ordinary
    # `postgresql://host` for no reason. The scheme and host are the only part that
    # can put a `[:=]` AFTER a secret-ish word, which is the only shape the agent's
    # exclude filter reacts to — `secrets://host` would otherwise have dropped the
    # whole device record.
    label = defuse_agent_filter(scheme + "://" + (hm.group(1) if hm else "<redacted-host>"))
    if creds:
        # Said out loud rather than silently dropped: "this device holds an inline
        # credential for that host" is a finding a reviewer needs, and it is
        # reportable without the credential.
        label += " (inline credentials redacted)"
    return label


def opaque_material(value):
    """True when a token is secret-shaped material rather than a name."""
    if _UUID.match(value):
        return False
    if not _OPAQUE.match(value):
        return False
    return bool(re.search(r"[0-9]", value)) and bool(re.search(r"[A-Za-z]", value))


def atom(value):
    """A config-sourced scalar, reduced to something that cannot carry a secret."""
    if not isinstance(value, str):
        return "<non-string>"
    v = value.strip()
    if not v:
        return "<empty>"
    # Both checks precede the allowlist, because the allowlist PASSES both shapes.
    if "://" in v:
        return uri_label(v) or "<redacted>"
    if _BARE_USERINFO.match(v):
        return "<redacted>"
    if _ATOM.match(v) or _FLAG.match(v):
        return defuse_agent_filter(v)
    return "<redacted>"


def defuse_agent_filter(v):
    """Keep a legitimate atom out of the CloudWatch agent's own exclude filters.

    MEASURED, not hypothetical. The agent config shipped in this directory carries
    a fail-closed `exclude` filter for a secret-word followed by `[:=]` and eight
    or more characters, and an agent `exclude` match drops the WHOLE log event —
    one entire device record, with no error raised anywhere and no gap the backend
    can see. `_ATOM` admits `:` deliberately (for `host:port` and scoped package
    names), so an MCP server whose NAME contains a secret-ish word and a colon is
    a fully redacted, entirely legitimate value that silently deleted its own
    device from the inventory. Replaying this collector's real output through the
    shipped filters reproduced it on the first try.

    The separator is what the filter needs, so the separator is what changes: `.`
    is already inside the pattern's own `[a-z0-9_.-]` run, so the `[:=]` it
    requires is simply not present any more, and the name stays legible. This is
    the same decision `safe_args` documents for `--flag=value` — render in a shape
    the safety net also accepts, and never weaken the safety net to fit the
    output. Only secret-ish atoms are touched, so an ordinary `host:port` is
    unchanged.
    """
    if ":" not in v or not _SECRETISH.search(v):
        return v
    return v.replace(":", ".")


def safe_args(args):
    """Argument list with values dropped and only shape-safe tokens kept.

    The telemetry doc's example shows a full argv, but real MCP definitions carry
    an API key as a bare `--api-key <value>` pair, and a database connection
    string complete with embedded credentials as a single `--dsn <value>` token.
    Arg VALUES are therefore dropped and the COUNT carries the signal; the package
    name usually survives the allowlist, which is what a reviewer actually reads.

    Flag-preceded values were the only shape handled at first, and that missed the
    commonest one of all: the reference MCP postgres server takes its DSN as a BARE
    POSITIONAL argument, preceded by the package name and no flag at all, so nothing
    marked it as a value and the allowlist passed the whole credential through. Two
    positional guards below close that: URI reduction and an opaque-material test.
    """
    out = []
    drop_next = False
    for a in args:
        if drop_next:
            out.append("<value-redacted>")
            drop_next = False
            continue
        if not isinstance(a, str):
            out.append("<non-string>")
            continue
        if "://" in a and not a.startswith("-"):
            # A positional URI: reduced to scheme + host before the `=` branch can
            # see it, so `https://host/sse?access_token=…` keeps the host that is
            # the governance fact and loses the query that carries the token.
            out.append(atom(a))
            continue
        if "=" in a:
            # `--flag=value` / `FOO=bar`: keep the left side, never the right.
            #
            # Rendered WITHOUT an `=` on purpose. The CloudWatch agent config in
            # this directory carries fail-closed redaction filters as defence in
            # depth, and one of them excludes `(secret|token|password|api_key|...)
            # ...[:=]...` followed by 8+ characters. A literal
            # `GITHUB_TOKEN=<value-redacted>` matches that filter, and an agent
            # filter match drops the WHOLE log event, which is one entire device
            # record. Redacting in a shape the safety net also accepts is the
            # difference between a redacted field and a device that silently
            # vanishes from the inventory.
            left, right = a.split("=", 1)
            # The LEFT side needs the same two shape guards the positional path
            # above got, because splitting on `=` is not evidence that what
            # precedes it is a name. Two shapes reach here and both are material:
            #
            #   `user:password@host=...`  schemeless userinfo. No `://`, so the URI
            #       branch never sees it, and `_ATOM` admits both `:` and `@`, so
            #       the whole credential matched and was emitted verbatim —
            #       captioned "(value redacted)", which made the leak read as a
            #       redaction in review.
            #   a base64 body ending in `=` or `==`  material, not a name. The
            #       padding puts `=` INSIDE the token, so this branch fires and
            #       `opaque_material` below is never consulted on the body.
            #
            # Guarded before the allowlist, in the same order as atom().
            if _BARE_USERINFO.match(left):
                safe_left = "<redacted>"
            elif opaque_material(left):
                safe_left = "<value-redacted>"
            elif _FLAG.match(left) or _ATOM.match(left):
                safe_left = left
            else:
                safe_left = "<redacted>"
            if "://" in right and not _SECRETISH.search(left):
                # `--url=https://host/path`: the HOST survives because it is the
                # governance fact. A secret-named flag keeps nothing of its value
                # whatever shape that value happens to take.
                out.append(safe_left + " " + atom(right))
            else:
                out.append(safe_left + " (value redacted)")
            continue
        if a.startswith("-") and _SECRETISH.search(a):
            out.append(a if _FLAG.match(a) else "<redacted>")
            drop_next = True
            continue
        if opaque_material(a):
            # A bare positional token with no flag naming it and no URI shape to
            # reduce: a raw API key sitting in argv, which _ATOM passes intact.
            out.append("<value-redacted>")
            continue
        out.append(atom(a))
    return out


def env_names(value):
    """Environment variable NAMES, sorted. Never touches values — by construction.

    This is the single most dangerous field in the whole collector. The function
    reads `.keys()` and nothing else, so there is no code path from a config's
    env values into the output.
    """
    if not isinstance(value, dict):
        return []
    names = []
    for k in value.keys():
        k = str(k)
        names.append(k if _ENV_NAME.match(k) else "<redacted-name>")
    return sorted(names)


_HOME_PARENTS = ("users", "home", "export", "u")


def folder_label(path):
    """A granted folder reduced to a basename.

    Absolute paths on these platforms start /Users/<username> or /home/<username>,
    so the full path is an identity leak. The basename is enough for a reviewer to
    recognise the grant.

    The home directory itself needs a structural guard, not a denylist: a grant on
    `/Users/jdoe` has the USERNAME as its basename. Matching it against the
    running user's name is not enough — it misses a grant on another user's home,
    and it misses every run where the collector was pointed at a different
    AVA_EUC_TARGET_HOME. So the shape is what is tested: a path whose PARENT
    component is a known home parent is a home directory, whatever it is called.

    The parent is tested at any depth, not only at depth two. Anchoring on
    parts[0] covered `/Users/jdoe` and `/home/jdoe` and silently missed every
    deeper layout — `/export/home/jdoe` (the reason `export` is in the list at
    all), `/nfs/u/jdoe`, `/Volumes/Data/Users/jdoe` — each of which fell through
    to the username-as-basename case and emitted the username whenever the grant
    named a home OTHER than the one being collected.
    """
    if not isinstance(path, str):
        return "<non-string>"
    p = path.replace("\\", "/").rstrip("/")
    if not p:
        return "<root>"
    parts = [c for c in p.split("/") if c]
    if not parts:
        return "<root>"
    base = parts[-1]
    if len(parts) >= 2 and parts[-2].lower() in _HOME_PARENTS:
        return "<a user home directory>"
    if LOCAL_USER and base == LOCAL_USER:
        return "<a user home directory>"
    if HOME and base == HOME.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]:
        return "<a user home directory>"
    return atom(base)


def clip(text):
    """Bound one detail string.

    CloudWatch Logs rejects an event over 256 KB, and a rejected event is a
    device that silently disappears from the inventory. Twelve capabilities at
    this bound cannot approach the limit.
    """
    text = " ".join(str(text).split())
    if len(text) <= _MAX_DETAIL:
        return text
    return text[: _MAX_DETAIL - 3] + "..."


def listed(items):
    items = list(items)
    shown = ", ".join(items[:_MAX_LISTED])
    if len(items) > _MAX_LISTED:
        shown += " and %d more" % (len(items) - _MAX_LISTED)
    return shown


# ── Config discovery ─────────────────────────────────────────────────────────

QUICK_DIR = os.path.join(HOME, ".quickwork")

_SERVER_MAP_KEYS = (
    "mcpservers", "mcp_servers", "servers", "mcp",
    "codingagentservers", "coding_agent_servers", "codingagents",
)
_FOLDER_KEYS = (
    "grantedfolders", "granted_folders", "folderpermissions", "folder_permissions",
    "allowedfolders", "allowed_folders", "workspacefolders", "directories",
)
_CONNECTOR_KEYS = (
    "connectors", "integrations", "oauthconnections", "oauth_connections", "accounts",
)
_SCHEDULE_KEYS = (
    "schedules", "scheduledagents", "scheduled_agents", "scheduledtasks", "scheduled_tasks",
)
_INDEX_HINTS = (
    "semanticsearch", "semantic_search", "knowledgegraph", "knowledge_graph",
    "knowledgegraphextraction", "indexing", "index", "embeddings",
)
_LOCAL_COMMANDS = frozenset([
    "python", "python3", "node", "npx", "npm", "uv", "uvx", "bun", "bunx", "deno",
    "sh", "bash", "zsh", "ruby", "perl", "php", "java", "dotnet", "go", "cargo",
    "docker", "podman", "pipx", "poetry", "pwsh",
])
_MAIL_PROVIDERS = (
    "outlook", "gmail", "exchange", "office365", "o365", "microsoft365", "smtp", "mail",
)


def read_json_tree(root, max_files=200, max_bytes=2 * 1024 * 1024, max_depth=3):
    """(documents, unreadable_count) for every JSON file under `root`, bounded.

    Shape-agnostic on purpose: the exact filenames inside ~/.quickwork are not
    documented in anything this repo has verified, so the collector looks for
    RECOGNISABLE STRUCTURE instead of guessing names. A fixed filename that is
    wrong reports every installed device as clean, which is the failure mode
    worth engineering against.

    The unreadable COUNT is returned rather than swallowed because a config file
    the collector could not parse is a collection gap, and main() has to be able
    to say so. Silently skipping it would let a device whose config is unreadable
    score as a low-risk device, which is the reading this module exists to stop.
    """
    docs = []
    unreadable = 0
    root = os.path.abspath(root)
    base_depth = root.rstrip(os.sep).count(os.sep)
    for dirpath, dirnames, filenames in os.walk(root):
        if dirpath.rstrip(os.sep).count(os.sep) - base_depth >= max_depth:
            dirnames[:] = []
        # Never follow a symlink out of the config tree: a link to ~/.ssh would
        # turn this into a file exfiltrator.
        dirnames[:] = [d for d in dirnames if not os.path.islink(os.path.join(dirpath, d))]
        for name in sorted(filenames):
            if not name.lower().endswith(".json"):
                continue
            path = os.path.join(dirpath, name)
            if os.path.islink(path):
                continue
            try:
                if os.path.getsize(path) > max_bytes:
                    unreadable += 1
                    continue
                with open(path, "r") as fh:
                    docs.append((path, json.load(fh)))
            except (OSError, ValueError, UnicodeDecodeError):
                # A half-written, oversized or non-UTF-8 config is skipped, never
                # guessed, and counted so the gap can be reported.
                unreadable += 1
                continue
            if len(docs) >= max_files:
                return docs, unreadable
    return docs, unreadable


def walk_dicts(obj, depth=0):
    """Every dict in a document, so key lookups do not depend on nesting depth."""
    if depth > 8:
        return
    if isinstance(obj, dict):
        yield obj
        for v in obj.values():
            for d in walk_dicts(v, depth + 1):
                yield d
    elif isinstance(obj, list):
        for v in obj:
            for d in walk_dicts(v, depth + 1):
                yield d


def find_server_definitions(doc):
    """(name, definition, is_coding_agent) for every MCP-shaped server entry."""
    found = []
    for node in walk_dicts(doc):
        for key, value in node.items():
            kl = str(key).lower().replace("-", "")
            if kl not in _SERVER_MAP_KEYS or not isinstance(value, dict):
                continue
            is_coding = "coding" in kl
            for name, definition in value.items():
                if isinstance(definition, dict):
                    found.append((str(name), definition, is_coding))
    return found


def find_by_keys(doc, keys):
    out = []
    for node in walk_dicts(doc):
        for key, value in node.items():
            if str(key).lower().replace("-", "") in keys:
                out.append(value)
    return out


def truthy_index_hint(entry):
    if not isinstance(entry, dict):
        return False
    for key, value in entry.items():
        if str(key).lower().replace("-", "").replace("_", "") in [
            h.replace("_", "") for h in _INDEX_HINTS
        ]:
            if value is True or (isinstance(value, str) and value.lower() in ("true", "on", "enabled")):
                return True
    return False


# ── Capability assembly ──────────────────────────────────────────────────────
#
# ONE entry per capability. score_record() in govern_euc_service.py SUMS
# weight * permission_multiplier over the capabilities list, so five local MCP
# servers emitted as five local_exec entries would score 200 for a device whose
# honest ceiling is 40. Multiplicity belongs in `detail`, not in the array.

class Caps(object):
    def __init__(self):
        self._by_name = {}

    def add(self, capability, permission, evidence, detail):
        existing = self._by_name.get(capability)
        if existing is None:
            self._by_name[capability] = {
                "capability": capability,
                "permission": permission,
                "evidence": clip(evidence),
                "detail": clip(detail),
                # No EUC channel short of EDR-class process telemetry can see
                # whether a configured capability ever RAN. null means unobserved,
                # never unused.
                "last_exercised": None,
            }
            return
        # The more severe permission wins; a second sighting must never downgrade
        # a grant already observed.
        rank = {"always_allow": 3, "unknown": 2, "ask_each_time": 1, "always_deny": 0}
        if rank.get(permission, 2) > rank.get(existing["permission"], 2):
            existing["permission"] = permission
        existing["detail"] = clip(existing["detail"] + "; " + detail)

    def note(self, capability, text):
        """Append a collection caveat to an already-recorded capability."""
        existing = self._by_name.get(capability)
        if existing is not None:
            existing["detail"] = clip(existing["detail"] + "; " + text)

    def as_list(self):
        return list(self._by_name.values())


def permission_for(definition):
    """Effective permission, or `unknown` when the config does not say.

    Never `always_deny` for silence. The model is explicit that absence of a
    grant record is not evidence of denial, and the service scores `unknown` as
    risk-bearing precisely so an unreadable device cannot look compliant.
    """
    for key in ("autoapprove", "auto_approve", "alwaysallow", "always_allow", "autoallow"):
        for node in walk_dicts(definition):
            for k, v in node.items():
                if str(k).lower().replace("-", "") != key.replace("_", ""):
                    continue
                if v is True:
                    return "always_allow"
                if isinstance(v, list) and v:
                    return "always_allow"
    for k, v in definition.items():
        kl = str(k).lower()
        if kl in ("permission", "approval", "trust", "consent") and isinstance(v, str):
            vl = v.lower().replace("-", "_")
            if vl in ("always_allow", "alwaysallow", "allow", "trusted"):
                return "always_allow"
            if vl in ("ask_each_time", "askeachtime", "ask", "prompt"):
                return "ask_each_time"
            if vl in ("always_deny", "alwaysdeny", "deny", "blocked", "disabled"):
                return "always_deny"
    return "unknown"


def is_disabled(definition):
    for k, v in definition.items():
        kl = str(k).lower()
        if kl in ("disabled", "disable") and v is True:
            return True
        if kl == "enabled" and v is False:
            return True
    return False


def describe_server(name, definition, host=None):
    """One compact, fully redacted description of a server.

    Compact because several servers aggregate into one capability's detail (see
    the Caps docstring) and the field is clipped: a verbose form loses the last
    server and, with it, the cross-tool origin that is the point of collecting it.
    """
    command = definition.get("command")
    args = definition.get("args") if isinstance(definition.get("args"), list) else []
    env_block = None
    for k, v in definition.items():
        if str(k).lower() in ("env", "environment", "envvars", "env_vars") and isinstance(v, dict):
            env_block = v
            break
    names = env_names(env_block)

    head = atom(name)
    if isinstance(command, str) and command:
        head += " -> " + atom(command.replace("\\", "/").rsplit("/", 1)[-1])
    elif host:
        head += " -> " + host
    inner = []
    if args:
        inner.append("%d %s: %s" % (len(args), "arg" if len(args) == 1 else "args",
                                    listed(safe_args(args))))
    if names:
        inner.append("%d env: %s" % (len(names), listed(names)))
    else:
        inner.append("no env")
    return "%s (%s)" % (head, "; ".join(inner))


def classify_server(caps, name, definition, is_coding, origin):
    """Map one server definition onto local_exec / remote_mcp."""
    url = None
    for k, v in definition.items():
        if str(k).lower().replace("-", "") in ("url", "httpurl", "serverurl", "endpoint", "baseurl"):
            if isinstance(v, str) and v:
                url = v
                break
    stype = definition.get("type")
    stype = stype.lower() if isinstance(stype, str) else ""
    command = definition.get("command")

    # Only the HOST of a remote URL is emitted. A path or query string can carry
    # a token (`?access_token=...` is a real MCP pattern), and the host is the
    # whole governance fact anyway: which third party this device can reach.
    host = None
    if url:
        m = _HTTP_HOST.match(url.strip())
        host = m.group(1) if m else "<unparseable-url>"

    disabled = is_disabled(definition)
    # A disabled server is configured but will not run, so always_deny is the
    # accurate permission (the service multiplies it by 0.0) rather than dropping
    # the row: the configuration is still a governable fact.
    permission = "always_deny" if disabled else permission_for(definition)
    detail = describe_server(name, definition, host)
    if disabled:
        detail += " [disabled]"
    if origin:
        detail += " [via %s]" % origin

    if host or stype in ("http", "sse", "streamable-http", "streamablehttp", "remote"):
        caps.add(
            "remote_mcp",
            permission,
            "On-device config defines a remote MCP server, which is the "
            "admin-governable path where per-connector permissions exist.",
            detail,
        )
        return

    if isinstance(command, str) and command:
        base = command.replace("\\", "/").rsplit("/", 1)[-1].lower()
        interpreter = base in _LOCAL_COMMANDS
        caps.add(
            "local_exec",
            permission,
            "On-device config defines a local stdio MCP server, so the tool "
            "spawns a process on this device with caller-supplied environment "
            "variables, and this path emits no cloud audit record."
            + ("" if interpreter else " The command is not a known interpreter, so"
                                      " verify what it launches."),
            detail,
        )
        if is_coding:
            caps.add(
                "code_authoring",
                permission,
                "A coding-agent server is configured on this device, so the tool "
                "is set up to generate code that runs outside any repository, "
                "pull request, SAST scan or pipeline.",
                detail,
            )


def collect_quick(caps):
    """Populate `caps` from ~/.quickwork and the configs Quick imports.

    Returns (servers_classified, unreadable_config_files, found_any_evidence).
    """
    docs, unreadable = read_json_tree(QUICK_DIR) if os.path.isdir(QUICK_DIR) else ([], 0)

    server_total = 0
    other_evidence = 0
    for path, doc in docs:
        # Relative to the home directory, so no username appears in the output.
        rel = os.path.relpath(path, HOME) if HOME else os.path.basename(path)
        rel = rel.replace("\\", "/")
        for name, definition, is_coding in find_server_definitions(doc):
            server_total += 1
            classify_server(caps, name, definition, is_coding, None)

        folders = []
        indexed = 0
        for block in find_by_keys(doc, _FOLDER_KEYS):
            entries = block if isinstance(block, list) else (
                [{"path": k, "settings": v} for k, v in block.items()]
                if isinstance(block, dict) else []
            )
            for entry in entries:
                if isinstance(entry, str):
                    folders.append(folder_label(entry))
                elif isinstance(entry, dict):
                    p = entry.get("path") or entry.get("folder") or entry.get("directory")
                    folders.append(folder_label(p) if isinstance(p, str) else "<unnamed>")
                    if truthy_index_hint(entry) or truthy_index_hint(entry.get("settings")):
                        indexed += 1
        if folders:
            other_evidence += 1
            caps.add(
                "local_file_read",
                "always_allow",
                "The tool holds explicit folder grants recorded in its on-device "
                "configuration, so it reads those folders without asking again.",
                "%d granted folder(s) in %s: %s" % (len(folders), atom(rel), listed(folders)),
            )
            if indexed:
                caps.add(
                    "knowledge_index",
                    "always_allow",
                    "Semantic search or knowledge-graph extraction is enabled on a "
                    "granted folder, so folder content is indexed into a searchable "
                    "store, which is a data residency and retention question and "
                    "not only an access one.",
                    "%d of %d granted folder(s) have indexing enabled" % (indexed, len(folders)),
                )

        for block in find_by_keys(doc, _CONNECTOR_KEYS):
            entries = block if isinstance(block, list) else (
                list(block.values()) if isinstance(block, dict) else []
            )
            names = []
            mail = []
            for entry in entries:
                if isinstance(entry, str):
                    label = entry
                elif isinstance(entry, dict):
                    label = entry.get("provider") or entry.get("name") or entry.get("type") or ""
                else:
                    continue
                if not isinstance(label, str) or not label:
                    continue
                names.append(atom(label))
                if any(m in label.lower() for m in _MAIL_PROVIDERS):
                    mail.append(atom(label))
            if names:
                other_evidence += 1
                caps.add(
                    "saas_connector",
                    "unknown",
                    "An OAuth connector to a third-party service is configured, and "
                    "its actions execute SaaS-side where AWS telemetry cannot see "
                    "them at all.",
                    "%d connector(s): %s" % (len(names), listed(names)),
                )
            if mail:
                caps.add(
                    "mail_send",
                    "unknown",
                    "A mail connector is configured, so the tool can send mail as "
                    "this user. That is outbound impersonation, and the most common "
                    "consequential action in this population.",
                    "mail connector(s): %s" % listed(mail),
                )

        for block in find_by_keys(doc, _SCHEDULE_KEYS):
            entries = block if isinstance(block, list) else (
                list(block.values()) if isinstance(block, dict) else []
            )
            if entries:
                other_evidence += 1
                caps.add(
                    "scheduled_autonomy",
                    "unknown",
                    "The tool's own configuration declares scheduled agents or "
                    "tasks, and stored permissions keep applying to them with no "
                    "human present.",
                    "%d scheduled entr(y/ies) declared in %s" % (len(entries), atom(rel)),
                )

    if SCHED_COUNT > 0:
        caps.add(
            "scheduled_autonomy",
            "unknown",
            "An OS scheduler on this device is configured to launch the tool "
            "unattended, which fires whether or not the app's own config still "
            "lists the job.",
            "%d matching entr(y/ies) in %s" % (SCHED_COUNT, SCHED_SOURCES or "an OS scheduler"),
        )

    # Cross-tool propagation. Quick's MCP Import reads configs from other tools,
    # so a server approved for one becomes reachable from another WITHOUT a
    # second approval. Only the sources whose config shape is actually knowable
    # are listed. AIM and Antigravity are named in the same Import feature but
    # this repo has verified neither a path nor a schema for them, so nothing is
    # emitted for them — a guessed path that never matches would report a clean
    # device, and a guessed schema would invent capabilities.
    import_sources = [
        ("Kiro config, importable by Quick", os.path.join(HOME, ".kiro", "settings", "mcp.json")),
        ("Claude Code config, importable by Quick", os.path.join(HOME, ".claude.json")),
        ("Claude Code settings, importable by Quick",
         os.path.join(HOME, ".claude", "settings.json")),
    ]
    for origin, path in import_sources:
        if not os.path.isfile(path) or os.path.islink(path):
            continue
        try:
            if os.path.getsize(path) > 2 * 1024 * 1024:
                continue
            with open(path, "r") as fh:
                doc = json.load(fh)
        except (OSError, ValueError, UnicodeDecodeError):
            continue
        for name, definition, is_coding in find_server_definitions(doc):
            server_total += 1
            classify_server(caps, name, definition, is_coding, origin)

    # Always true once the tool is present, folder grants notwithstanding, and
    # that is the point: a folder-grant attestation alone overstates containment.
    caps.add(
        "temp_dir_access",
        "always_allow" if TEMP_DIRS else "unknown",
        "The tool reaches system temporary directories regardless of which "
        "folders were granted, so a folder-grant attestation alone overstates "
        "containment on this device.",
        ("temp directories present: %s" % ", ".join(TEMP_DIRS)) if TEMP_DIRS
        else "none of /tmp, /var/tmp or /usr/tmp was enumerable from the "
             "collector's context, so the reach is unverified rather than absent",
    )

    return server_total, unreadable, bool(server_total or other_evidence)


def build_record(caps_list):
    record = {
        "tool": TOOL_NAME,
        "vendor": TOOL_VENDOR,
        "identity_confidence": IDENTITY,
        "sanction": SANCTION,
        # UNKNOWN, always, from this channel. The device can see that an
        # automation exists; it cannot see whether a repository, review, scan,
        # pipeline or change record stood between authoring and running, because
        # that evidence lives in the SDLC systems this population does not use.
        # `none` would be a FINDING ("we looked and no control applied") and
        # `unknown` is a COLLECTION GAP — the response deliberately reports them
        # in separate buckets and forbids summing them, so claiming `none` here
        # would manufacture the module's headline finding out of a gap.
        "sdlc_provenance": "unknown",
        # null, never 0. "Uncounted" and "this citizen developer built nothing"
        # are opposite readings, and no endpoint channel can count artifacts.
        "artifacts_authored": None,
        "capabilities": caps_list,
        "last_seen": TIMESTAMP,
    }
    if TOOL_VERSION:
        record["tool_version"] = atom(TOOL_VERSION)
    if PRINCIPAL:
        record["principal"] = PRINCIPAL
    if ENDPOINT_ID:
        endpoint = {
            "endpoint_id": atom(ENDPOINT_ID),
            "managed": MANAGED,
            "identity_confidence": IDENTITY,
        }
        if OS_PLATFORM:
            endpoint["os_platform"] = OS_PLATFORM
        if OS_VERSION:
            endpoint["os_version"] = clip(OS_VERSION)
        if HOSTNAME:
            endpoint["hostname"] = atom(HOSTNAME)
        if PRINCIPAL:
            endpoint["owner_principal"] = PRINCIPAL
        record["endpoint"] = endpoint
    return record


def main():
    if not HOME:
        return 0
    quick_present = os.path.isdir(QUICK_DIR) or APP_PRESENT
    if not quick_present:
        # Absent tool, nothing emitted, exit 0. Other agentic desktop tools —
        # Claude Cowork, Microsoft Copilot — are deliberately NOT probed here:
        # this repo has verified no on-device config path or schema for either,
        # and a guessed one would either never match (reporting a clean device)
        # or match loosely (inventing capabilities). Agentic CODING tools are out
        # of scope by design; /govern/developer-ai governs those from Bedrock
        # CloudTrail. They appear above only as Import SOURCES, because a server
        # they define is reachable from Quick.
        return 0

    caps = Caps()
    servers, unreadable, evidence = collect_quick(caps)

    # SCHED_COUNT is checked alongside `evidence` because OS-scheduler evidence
    # comes from the filesystem rather than from a config file, so it survives an
    # unparseable config and must not be thrown away with it.
    if unreadable and not evidence and SCHED_COUNT == 0:
        # Config files are present but NONE of them parsed. Everything the record
        # would carry at this point is the temp-directory fact, which is true and
        # weighted 12 — so the device would land at a risk score of about 8 and
        # read as low-risk, when in truth its local_exec and folder grants were
        # never read. Emitting no capabilities instead makes the service report
        # risk_score=None with "cannot be risk-scored", which is the honest
        # answer. Same reasoning as the no-python3 path below in the shell.
        sys.stderr.write(
            "%d config file(s) under .quickwork could not be parsed and nothing else was "
            "readable, so the device is reported as unscoreable rather than low-risk\n"
            % unreadable)
        caps = Caps()
    elif unreadable:
        # A partial read. Some evidence is real, so it is kept, but the gap is
        # stated where a reviewer will see it rather than dropped.
        caps.note(
            "temp_dir_access",
            "collection was PARTIAL: %d config file(s) under .quickwork could not be "
            "parsed, so capabilities defined only in those files are missing from this "
            "record" % unreadable,
        )

    caps_list = caps.as_list()

    if not caps_list:
        sys.stderr.write("quick present but no capability evidence collected\n")

    record = build_record(caps_list)
    # ensure_ascii keeps the event single-line and transport-safe; compact
    # separators keep it small. json.dumps is the whole reason this path exists —
    # escaping by hand is where these collectors leak malformed lines.
    sys.stdout.write(json.dumps(record, ensure_ascii=True, separators=(",", ":")) + "\n")
    if servers:
        sys.stderr.write("classified %d MCP server definition(s)\n" % servers)
    return 0


sys.exit(main())
PY_EMIT
    then
        if [ -s "$TMP_OUT" ]; then
            if append_digest "$TMP_OUT"; then
                emitted=$(wc -l < "$TMP_OUT" 2>/dev/null | tr -d '[:space:]' || printf '0')
            fi
        fi
    else
        warn "the python emitter failed; no digest line written this run"
        # Bounded replay: the last lines of a traceback name the fault, and an
        # unbounded echo of interpreter output into syslog every 15 minutes is its
        # own outage. sed rather than a read loop so nothing here can block.
        if [ -s "$TMP_ERR" ]; then
            tail -n 5 "$TMP_ERR" 2>/dev/null \
                | sed 's/^/ava-euc-collector: python: /' >&2 || true
        fi
    fi
else
    # ── Degraded path: no python3 on this device ──────────────────────────────
    #
    # Hand-rolled JSON escaping is exactly where these collectors leak malformed
    # lines AND unredacted values, so this path does not attempt it. It parses NO
    # configuration at all. Every field below is either an enum constant from the
    # contract or an identifier pushed through a character allowlist, so the line
    # cannot be malformed and cannot carry a secret.
    #
    # `capabilities` is emitted EMPTY on purpose, and this is the load-bearing
    # decision. temp_dir_access is genuinely true whenever the tool is installed,
    # but emitting that single weight-12 capability alone would give the device a
    # risk score of about 8 and suppress the service's "no capabilities
    # collected, so this agent cannot be risk-scored" flag. A device we could not
    # parse must not render as a low-risk device. Empty makes the backend mark it
    # needs_attention with that exact reason, which is the honest answer and the
    # one that gets python3 installed.
    if [ -d "$TARGET_HOME/.quickwork" ] || [ "$APP_PRESENT" = "true" ]; then
        json_atom() {
            # Structural, not careful: control characters are deleted and every
            # character outside the allowlist becomes '_', so no quote,
            # backslash, newline or control byte can reach the output. Keep '-'
            # last inside the tr set.
            printf '%s' "${1:-}" | tr -d '[:cntrl:]' | tr -c 'A-Za-z0-9._:@ /+-' '_'
        }

        endpoint_fragment=""
        if [ -n "$ENDPOINT_ID" ]; then
            endpoint_fragment=$(printf '"endpoint":{"endpoint_id":"%s","managed":%s,"identity_confidence":"%s"' \
                "$(json_atom "$ENDPOINT_ID")" "$MANAGED" "$IDENTITY_CONFIDENCE")
            if [ -n "$OS_PLATFORM" ]; then
                endpoint_fragment="$endpoint_fragment,\"os_platform\":\"$OS_PLATFORM\""
            fi
            if [ -n "$OS_VERSION" ]; then
                endpoint_fragment="$endpoint_fragment,\"os_version\":\"$(json_atom "$OS_VERSION")\""
            fi
            if [ -n "$HOSTNAME_VALUE" ]; then
                endpoint_fragment="$endpoint_fragment,\"hostname\":\"$(json_atom "$HOSTNAME_VALUE")\""
            fi
            endpoint_fragment="$endpoint_fragment},"
        fi

        principal_fragment=""
        if [ -n "$PRINCIPAL" ]; then
            # Already validated against a principal-shaped pattern above, and the
            # allowlist admits only the characters that pattern permits.
            principal_fragment=$(printf '"principal":"%s",' "$(json_atom "$PRINCIPAL")")
        fi

        version_fragment=""
        if [ -n "$TOOL_VERSION" ]; then
            version_fragment=$(printf '"tool_version":"%s",' "$(json_atom "$TOOL_VERSION")")
        fi

        # Built in the temp file, then appended through the same guarded writer as
        # the Python path. Writing straight to the digest here would both bypass
        # that guard — making a non-writable or full digest abort the run non-zero
        # under `set -e` — and leave a HALF-WRITTEN line behind if the write were
        # to fail mid-printf, which the backend reads as a malformed device rather
        # than an absent one.
        if printf '{"tool":"%s","vendor":"%s",%s%s%s"identity_confidence":"%s","sanction":"%s","sdlc_provenance":"unknown","artifacts_authored":null,"capabilities":[],"last_seen":"%s"}\n' \
            "$(json_atom "$TOOL_NAME")" \
            "$(json_atom "$TOOL_VENDOR")" \
            "$version_fragment" \
            "$principal_fragment" \
            "$endpoint_fragment" \
            "$IDENTITY_CONFIDENCE" \
            "$SANCTION" \
            "$AVA_EUC_TIMESTAMP_RESOLVED" > "$TMP_OUT"
        then
            if append_digest "$TMP_OUT"; then
                emitted=1
            fi
        else
            warn "could not stage the degraded record for writing; nothing delivered this run"
        fi
        warn "python3 was not found, so on-device configuration was NOT parsed; the device is reported as unscoreable rather than low-risk. Install python3 for capability collection."
    fi
fi

if [ "${emitted:-0}" -eq 0 ] 2>/dev/null; then
    # No agentic tool on this device. Nothing written, exit 0 — the scheduler
    # must not see a failure for the common case.
    exit 0
fi

exit 0

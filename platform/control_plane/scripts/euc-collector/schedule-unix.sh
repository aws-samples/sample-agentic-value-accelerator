#!/usr/bin/env bash
#
# schedule-unix.sh -- register the AVA Govern EUC collector on macOS or Linux and prepare
# the digest file the CloudWatch agent tails.
#
# THE AGENT IS THE TRANSPORT. THE COLLECTOR IS THE REDACTOR.
#
# Everything that decides *what leaves the device* happens in the collector script this
# scheduler runs. The CloudWatch agent only tails one append-only file and ships whole
# lines. That split is why the agent is never pointed at the agentic tool's own config
# directory (~/.quickwork and friends):
#
#   * those files are REWRITTEN, not appended, so the agent would re-ship the whole file on
#     every edit and the log group would fill with duplicates;
#   * they carry MCP environment variable VALUES, which is exactly where credentials live,
#     and shipping those into Logs is strictly worse than the risk being governed;
#   * the agent has no inventory semantics at all -- no "file changed" event, no mtime, no
#     listing -- so it cannot answer the question the surface actually asks.
#
# The agent-side `filters` in cloudwatch-agent-config-unix.json are defence in depth, not
# the control. They exist so a BUG in the collector still cannot put a secret in CloudWatch
# Logs. A filter match drops the whole log event, i.e. one whole device record --
# fail-closed by design. README.md has the reconciliation procedure for a silent drop.
#
# This script does scheduling only. No network calls. Idempotent: safe to re-run from MDM
# on every check-in.
#
# Usage:
#   ./schedule-unix.sh                          # register (launchd on macOS, systemd/cron on Linux)
#   ./schedule-unix.sh --remove                 # unregister, leave the digest in place
#   ./schedule-unix.sh --install-agent-config   # also hand the config to the CloudWatch agent
#   ./schedule-unix.sh --linux-scheduler cron   # force cron instead of a systemd user timer
#   ./schedule-unix.sh --digest-group cwagent   # group-read the 0640 digest, for a non-root agent

set -euo pipefail

# ─── Defaults ────────────────────────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COLLECTOR="$SCRIPT_DIR/collect-euc-digest.sh"
# Must match resolve_log_dir() in collect-euc-digest.sh and file_path in
# cloudwatch-agent-config-unix.json. The collector prefers /var/log/ava and falls back to a
# per-user directory when it is not writable -- see the digest section below for why this
# script goes out of its way to make the machine-wide path the one that wins.
DIGEST_DIR="/var/log/ava"
DIGEST_FILE="euc-agent-digest.log"
# Group read on the digest. Empty by default: the shipped agent config sets run_as_user root,
# and root reads any mode. Set it only if you edited run_as_user out -- a cwagent-owned agent
# needs group read on a 0640 digest or the device goes dark with no error anywhere.
DIGEST_GROUP=""
INTERVAL_MINUTES=15
LINUX_SCHEDULER="auto"          # auto | systemd | cron
LAUNCHD_LABEL="com.ava.govern.euc-collector"
SYSTEMD_UNIT="ava-euc-collector"
CRON_MARKER="# ava-euc-collector"
AGENT_CTL="/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl"
AGENT_CONFIG="$SCRIPT_DIR/cloudwatch-agent-config-unix.json"
STAGED_CONFIG="/usr/local/etc/ava-euc-collector/cloudwatch-agent-config-unix.json"
DO_REMOVE=0
DO_INSTALL_AGENT_CONFIG=0
DO_REPLACE_AGENT_CONFIG=0

step() { printf '[euc-collector] %s\n' "$*"; }
warn() { printf '[euc-collector] WARNING: %s\n' "$*" >&2; }
die()  { printf '[euc-collector] ERROR: %s\n' "$*" >&2; exit 1; }

# ─── Arguments ───────────────────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --collector)             COLLECTOR="${2:?--collector needs a path}"; shift 2 ;;
    --digest-dir)            DIGEST_DIR="${2:?--digest-dir needs a path}"; shift 2 ;;
    --digest-group)          DIGEST_GROUP="${2:?--digest-group needs a group name}"; shift 2 ;;
    --interval-minutes)      INTERVAL_MINUTES="${2:?--interval-minutes needs a number}"; shift 2 ;;
    --linux-scheduler)       LINUX_SCHEDULER="${2:?--linux-scheduler needs systemd|cron}"; shift 2 ;;
    --remove)                DO_REMOVE=1; shift ;;
    --install-agent-config)  DO_INSTALL_AGENT_CONFIG=1; shift ;;
    # DESTRUCTIVE: fetch-config REPLACES the agent's whole configuration, so on a managed
    # host already shipping other logs it silently stops shipping them.
    --replace-agent-config)  DO_INSTALL_AGENT_CONFIG=1; DO_REPLACE_AGENT_CONFIG=1; shift ;;
    # Prints the leading comment block, whatever length it grows to, rather than a hard
    # line range that silently truncates the usage lines the next time this header changes.
    -h|--help)               awk 'NR>1 && !/^#/{exit} {print}' "${BASH_SOURCE[0]}"; exit 0 ;;
    *)                       die "Unknown argument '$1'. Try --help." ;;
  esac
done

DIGEST_PATH="$DIGEST_DIR/$DIGEST_FILE"
[[ "$INTERVAL_MINUTES" =~ ^[0-9]+$ ]] || die "--interval-minutes must be a whole number."
(( INTERVAL_MINUTES >= 1 && INTERVAL_MINUTES <= 1440 )) || die "--interval-minutes must be 1..1440."

case "$(uname -s)" in
  Darwin) PLATFORM="macos" ;;
  Linux)  PLATFORM="linux" ;;
  *)      die "Unsupported platform '$(uname -s)'. This script covers macOS and Linux; use schedule-windows.ps1 on Windows." ;;
esac

# The collector must run as the human whose profile holds the tool state, so refuse to
# install as root. A root-owned LaunchAgent or user timer would read root's empty home and
# report a clean endpoint, which is the exact misreading this surface exists to prevent.
if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  die "Run this as the signed-in user, not as root. It escalates with sudo only for the digest directory under $DIGEST_DIR."
fi
TARGET_USER="$(id -un)"
TARGET_UID="$(id -u)"

as_root() {
  if command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    die "sudo is not available and '$*' needs root. Create $DIGEST_DIR by hand (owner $TARGET_USER) and re-run."
  fi
}

# ─── Removal ─────────────────────────────────────────────────────────────────────────────
# Deliberately leaves the digest in place: it is the operator's only local copy of what was
# shipped, and it is the evidence needed if a record is ever disputed.
if (( DO_REMOVE )); then
  if [[ "$PLATFORM" == "macos" ]]; then
    plist="$HOME/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
    if [[ -f "$plist" ]]; then
      launchctl bootout "gui/$TARGET_UID" "$plist" 2>/dev/null \
        || launchctl unload "$plist" 2>/dev/null \
        || true
      rm -f "$plist"
      step "Removed LaunchAgent $LAUNCHD_LABEL."
    else
      step "No LaunchAgent at $plist; nothing to remove."
    fi
  else
    # Tested against the unit files on disk, not `systemctl list-unit-files`: on current
    # systemd that command exits 0 even when the pattern matches nothing, so it would
    # report a removal that never happened.
    if [[ -f "$HOME/.config/systemd/user/$SYSTEMD_UNIT.timer" \
       || -f "$HOME/.config/systemd/user/$SYSTEMD_UNIT.service" ]]; then
      systemctl --user disable --now "$SYSTEMD_UNIT.timer" 2>/dev/null || true
      rm -f "$HOME/.config/systemd/user/$SYSTEMD_UNIT.timer" \
            "$HOME/.config/systemd/user/$SYSTEMD_UNIT.service"
      systemctl --user daemon-reload 2>/dev/null || true
      step "Removed systemd user timer $SYSTEMD_UNIT.timer."
    fi
    if crontab -l 2>/dev/null | grep -qF "$CRON_MARKER"; then
      # `|| true` is load-bearing under `set -o pipefail`: when the collector line is the
      # ONLY line in the table, grep -v selects nothing and exits 1, which would abort the
      # script here -- after clearing the crontab but before reporting it, so --remove
      # exited non-zero on the most ordinary single-entry case.
      { crontab -l 2>/dev/null | grep -vF "$CRON_MARKER" || true; } | crontab -
      step "Removed the crontab entry."
    fi
  fi
  step "Digest left in place at $DIGEST_PATH (delete it yourself if you mean to)."
  exit 0
fi

# ─── Preconditions ───────────────────────────────────────────────────────────────────────
# Fail loudly HERE rather than let a scheduled job fail quietly every 15 minutes. The
# collector is allowed to exit 0 when a tool is absent; a missing collector is a different
# thing and must not be scheduled.
[[ -f "$COLLECTOR" ]] || die "Collector script not found at '$COLLECTOR'. Pass --collector, or deploy the euc-collector directory before registering."
[[ -x "$COLLECTOR" ]] || { chmod +x "$COLLECTOR" 2>/dev/null || die "Collector at '$COLLECTOR' is not executable and could not be chmod'd."; }
COLLECTOR="$(cd "$(dirname "$COLLECTOR")" && pwd)/$(basename "$COLLECTOR")"

# Spaces in the deploy path are handled (every generated reference below is quoted), but
# these characters are not: they would need XML escaping in the launchd plist and would
# break the quoting in the systemd unit and the crontab line. Refuse now rather than
# generate a job that fails silently every 15 minutes.
#
# $DIGEST_DIR is checked alongside $COLLECTOR because it is embedded in the same three
# places -- the plist EnvironmentVariables dict, the unit's Environment= line and the
# crontab prefix -- once AVA_EUC_LOG_DIR is plumbed through below.
for _embedded in "$COLLECTOR" "$DIGEST_DIR"; do
  case "$_embedded" in
    *'&'*|*'<'*|*'>'*|*'"'*|*"'"*|*'`'*|*'$'*|*'%'*)
      die "Path '$_embedded' contains a character that cannot be embedded safely in a launchd plist, a systemd unit or a crontab line (& < > \" ' \` \$ %). Use a path without them." ;;
  esac
done

# The digest path is baked into cloudwatch-agent-config-unix.json, which cannot expand
# variables. A mismatch means the agent tails nothing and the log group stays empty with
# no error anywhere, so refuse to pretend otherwise.
if [[ "$DIGEST_PATH" != "/var/log/ava/euc-agent-digest.log" ]]; then
  warn "Digest path is '$DIGEST_PATH' but cloudwatch-agent-config-unix.json names /var/log/ava/euc-agent-digest.log. Edit file_path to match or the agent will tail nothing."
fi

# ─── MDM-supplied overrides: forward them into the scheduled run ─────────────────────────
# The collector reads these from its OWN environment, and NONE of the three schedulers
# inherit the shell that ran this script: a LaunchAgent gets only the plist's
# EnvironmentVariables dict, a systemd user unit only its Environment= lines, and a cron job
# a near-empty environment. Before this block only AVA_EUC_LOG_DIR was plumbed through, so
# `AVA_EUC_OMIT_HOSTNAME=1 ./schedule-unix.sh` registered a job that did NOT omit the
# hostname -- the documented control was reachable only when the collector was run by hand,
# which is the one case that does not matter. Same for the two identity overrides, which are
# how an MDM turns `identity_confidence: unattributable` into a real directory principal.
#
# Forwarded only when non-empty HERE, so an unset variable stays unset in the job rather than
# arriving as an empty string the collector has to distinguish from a deliberate value.
# AVA_EUC_LOG_DIR is excluded on purpose: --digest-dir owns that one, and forwarding both
# would let the environment silently override the path this script just created and chmod'd.
PLIST_ENV_EXTRA=""
UNIT_ENV_EXTRA=""
CRON_ENV_EXTRA=""
for _fwd in AVA_EUC_TARGET_HOME AVA_EUC_ENDPOINT_ID AVA_EUC_PRINCIPAL \
            AVA_EUC_IDENTITY_CONFIDENCE AVA_EUC_SANCTION AVA_EUC_OMIT_HOSTNAME \
            AVA_EUC_DIGEST_MAX_BYTES
do
  eval "_fwd_val=\${$_fwd-}"
  [[ -n "$_fwd_val" ]] || continue
  # The same refusal as the path check above, for the same three embeddings. The collector
  # validates what the VALUES mean; this only guarantees they survive being written into a
  # plist, a unit file and a crontab line unmangled. `%` matters on its own account: cron
  # reads it as a newline, so an unchecked `%` in a principal truncates the command.
  #
  # The newline arm is $'\n' (bash ANSI-C quoting, and this script is bash, not sh). It is
  # NOT `$(printf '\n')`: command substitution strips trailing newlines, so that expands to
  # the empty string and the arm becomes `**`, which matches EVERY value -- measured, it
  # refused a plain `user@example.com`.
  case "$_fwd_val" in
    *'&'*|*'<'*|*'>'*|*'"'*|*"'"*|*'`'*|*'$'*|*'%'*|*$'\n'*)
      die "$_fwd contains a character that cannot be embedded safely in a launchd plist, a systemd unit or a crontab line (& < > \" ' \` \$ % newline). Set a value without them, or write the variable into the job by hand." ;;
  esac
  PLIST_ENV_EXTRA="$PLIST_ENV_EXTRA
    <key>$_fwd</key>
    <string>$_fwd_val</string>"
  UNIT_ENV_EXTRA="$UNIT_ENV_EXTRA
Environment=\"$_fwd=$_fwd_val\""
  CRON_ENV_EXTRA="$CRON_ENV_EXTRA$_fwd=\"$_fwd_val\" "
  # The NAME only. AVA_EUC_PRINCIPAL is a directory principal and this script's stdout is
  # captured by whatever MDM ran it.
  step "Forwarding $_fwd into the scheduled run."
done
if [[ -z "$PLIST_ENV_EXTRA$UNIT_ENV_EXTRA$CRON_ENV_EXTRA" ]]; then
  step "No AVA_EUC_* overrides set in this shell, so the job runs with AVA_EUC_LOG_DIR only. Identity will read 'unattributable' unless the collector can resolve a principal on its own -- set AVA_EUC_PRINCIPAL and AVA_EUC_IDENTITY_CONFIDENCE=federated here if your MDM knows it."
fi

# ─── Digest directory ────────────────────────────────────────────────────────────────────
# collect-euc-digest.sh resolves its own digest directory: /var/log/ava when that is
# writable, otherwise a per-user fallback. This script exists partly to make the
# machine-wide path the one that wins, and that is not cosmetic.
#
# AWS documents that when file_path contains a wildcard and several matching files in
# DIFFERENT directories change within a short period, the agent ships only the most recently
# modified one. The per-user globs in the agent config -- /Users/*/... and /home/*/... --
# are exactly that shape, and every user's collector fires on the same quarter hour. So on a
# shared device the per-user fallback can silently drop all but one person's digest, and a
# missing record reads as a clean endpoint. One machine-wide file has no such failure mode.
#
# Pre-creating the file also stops the agent logging a missing-file warning on every scan,
# and fixes owner and mode once instead of inheriting the collector's umask.
if [[ ! -d "$DIGEST_DIR" ]]; then
  as_root mkdir -p "$DIGEST_DIR"
  step "Created $DIGEST_DIR."
fi

# `stat` is not portable between macOS and Linux, and every ownership/mode change below is
# gated on reading the current value first. That gating is the point: `sudo` with no
# cached credential PROMPTS, so an unconditional chown/chmod made a re-run from MDM sit
# waiting on a password it will never get. A correctly installed device now makes zero
# sudo calls on re-run.
stat_owner() {
  if [[ "$PLATFORM" == "macos" ]]; then stat -f '%Su' "$1" 2>/dev/null || true
  else stat -c '%U' "$1" 2>/dev/null || true; fi
}
stat_mode() {
  if [[ "$PLATFORM" == "macos" ]]; then stat -f '%Lp' "$1" 2>/dev/null || true
  else stat -c '%a' "$1" 2>/dev/null || true; fi
}
stat_group() {
  if [[ "$PLATFORM" == "macos" ]]; then stat -f '%Sg' "$1" 2>/dev/null || true
  else stat -c '%G' "$1" 2>/dev/null || true; fi
}

# The collector runs as the signed-in user (it has to: the state it reads lives in that
# user's profile), so the user must be able to append. The shipped agent config sets
# run_as_user root, so readability is not the constraint here -- writability is.
#
# Be precise about what these modes buy, because an earlier comment here claimed more than
# they deliver: a 0755 directory lets exactly ONE user -- its owner -- create and append.
# No file mode makes the machine-wide digest multi-writer. On a device where a second person also runs the
# collector, that person cannot write here, so collect-euc-digest.sh takes its per-user
# fallback (~/Library/Logs/ava or $XDG_STATE_HOME/ava/log), which the Unix agent config
# globs. That is the wildcard shape documented below as lossy, so it is warned about
# rather than silently arranged. To make one file genuinely shared, put every collector
# user in a common group, chgrp the directory and the digest to it, and use 2770/0660 --
# group-shared, with no others bit, because a digest readable by every account on the box is
# a local disclosure and read by a stranger was never what made the file shareable --
# then confirm the account in the agent's run_as_user can still read it.
DIR_OWNER="$(stat_owner "$DIGEST_DIR")"
SHARED_DEVICE=0
if [[ -n "$DIR_OWNER" && "$DIR_OWNER" != "$TARGET_USER" && "$DIR_OWNER" != "root" ]]; then
  # Never chown away from another collector user: that would break THEIR collection to fix
  # ours, and each install would flip ownership back and forth.
  SHARED_DEVICE=1
  warn "$DIGEST_DIR is owned by '$DIR_OWNER', not '$TARGET_USER'. Leaving it alone: taking ownership would stop $DIR_OWNER's collector appending. This user's collector will use its per-user fallback instead, which the agent config picks up through a wildcard -- see 'Wildcard file_path plus concurrent writers' in cloudwatch-agent-transport.md. To share one file, give both users a common group and set 2770 on the directory and 0660 on the digest -- group-shared, not world-readable."
else
  [[ "$DIR_OWNER" == "$TARGET_USER" ]] || as_root chown "$TARGET_USER" "$DIGEST_DIR"
  [[ "$(stat_mode "$DIGEST_DIR")" == "755" ]] || as_root chmod 0755 "$DIGEST_DIR"
fi

if (( SHARED_DEVICE )); then
  step "Digest left as-is at $DIGEST_PATH (owner $DIR_OWNER); this user falls back to a per-user digest."
else
  [[ -f "$DIGEST_PATH" ]] || as_root touch "$DIGEST_PATH"
  FILE_OWNER="$(stat_owner "$DIGEST_PATH")"
  if [[ -n "$FILE_OWNER" && "$FILE_OWNER" != "$TARGET_USER" && "$FILE_OWNER" != "root" ]]; then
    warn "$DIGEST_PATH is owned by '$FILE_OWNER'. Leaving it alone; this user's collector will fall back to a per-user digest."
  else
    [[ "$FILE_OWNER" == "$TARGET_USER" ]] || as_root chown "$TARGET_USER" "$DIGEST_PATH"
    # 0640, NOT 0644. Nothing needs the world bit: the comment above already establishes
    # that others-read never made this file multi-writer, and the shipped agent config runs
    # the agent as root, which reads any mode. What others-read did grant was every local
    # account on the device read access to one user's digest -- principal (a directory
    # identity), hostname, granted-folder basenames, env var NAMES and permission modes.
    # That is a local disclosure on a shared machine bought for no functional gain.
    if [[ -n "$DIGEST_GROUP" ]]; then
      [[ "$(stat_group "$DIGEST_PATH")" == "$DIGEST_GROUP" ]] \
        || as_root chgrp "$DIGEST_GROUP" "$DIGEST_PATH" \
        || warn "Could not set group '$DIGEST_GROUP' on $DIGEST_PATH. If the CloudWatch agent does not run as root it cannot read a 0640 digest, and the device then goes dark with no error anywhere."
    fi
    [[ "$(stat_mode "$DIGEST_PATH")" == "640" ]] || as_root chmod 0640 "$DIGEST_PATH"
    step "Digest at $DIGEST_PATH owned by $TARGET_USER (0640${DIGEST_GROUP:+, group $DIGEST_GROUP})."
  fi
fi

# The collector's own fallback directory, which it uses if /var/log/ava ever stops being
# writable. Named here only so the systemd sandbox below does not make that fallback fail.
if [[ "$PLATFORM" == "macos" ]]; then
  FALLBACK_DIGEST_DIR="$HOME/Library/Logs/ava"
else
  FALLBACK_DIGEST_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/ava/log"
fi

# The agent reaches that fallback through two LITERAL globs in cloudwatch-agent-config-unix.json:
#   /Users/*/Library/Logs/ava/euc-agent-digest.log
#   /home/*/.local/state/ava/log/euc-agent-digest.log
# An XDG_STATE_HOME override, or a home directory that is not under /home (LDAP/autofs estates
# often use /export/home or /u), puts the fallback outside both. The collector then writes a
# perfectly good digest that nothing ever tails, and the device is absent from the inventory
# with no error on the device, in the agent or in the account -- which reads as a clean
# endpoint. Warned about here because this is the only place both paths are known at once.
case "$FALLBACK_DIGEST_DIR" in
  /Users/*/Library/Logs/ava|/home/*/.local/state/ava/log) ;;
  *) warn "The per-user fallback digest directory on this host is '$FALLBACK_DIGEST_DIR', which neither glob in cloudwatch-agent-config-unix.json matches (/Users/*/Library/Logs/ava and /home/*/.local/state/ava/log). If this user's collector ever falls back to it, the lines are written and never shipped, and the device reads as clean rather than uncollected. Add a collect_list entry for '$FALLBACK_DIGEST_DIR/$DIGEST_FILE' with the same filters, log_group_name and publish_multi_logs as the other per-user entries, or keep the machine-wide path writable." ;;
esac

# The scheduler's own stdout/stderr goes OUTSIDE every digest directory on purpose. A
# diagnostic log sitting next to the digest is one wildcard edit away from being shipped to
# Logs, and it is the one file guaranteed to contain unredacted error text.
RUNNER_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/ava-euc-collector"
RUNNER_LOG="$RUNNER_DIR/runner.log"
if [[ "$PLATFORM" == "macos" ]]; then
  RUNNER_DIR="$HOME/Library/Logs"
  RUNNER_LOG="$RUNNER_DIR/ava-euc-collector-runner.log"
fi
mkdir -p "$RUNNER_DIR"

# The digest is size-capped by the collector itself (5 MiB, one generation). This log is
# not: launchd and cron only ever append to it, so on a device that warns on every run it
# would grow without limit. Capped here, on every install and every MDM re-run, which is
# the only moment this script is executing. Renamed rather than truncated so a diagnosis in
# progress is not destroyed.
RUNNER_MAX_BYTES=1048576
if [[ -f "$RUNNER_LOG" ]]; then
  _runner_size="$(wc -c < "$RUNNER_LOG" 2>/dev/null | tr -d '[:space:]' || true)"
  [[ "$_runner_size" =~ ^[0-9]+$ ]] || _runner_size=0
  if (( _runner_size >= RUNNER_MAX_BYTES )); then
    mv -f "$RUNNER_LOG" "$RUNNER_LOG.1" 2>/dev/null || true
    step "Rotated $RUNNER_LOG (was $_runner_size bytes) to $RUNNER_LOG.1."
  fi
fi

# Pre-created with an explicit 0600, AFTER the rotation above so a just-rotated log is not
# recreated by the next append under whatever umask launchd or cron runs with -- on Linux
# that is 022, i.e. a world-readable file inside a home directory that is itself 0755 on most
# distributions. This is the ONE file in the design that is not redacted: it carries the
# collector's raw stderr, so a Python traceback puts an absolute path such as
# /home/<name>/.quickwork/config.json in it. Both `>>` and launchd's StandardOutPath keep the
# mode of an existing file, so setting it once here holds for every subsequent run.
# Nothing ships it -- no file_path in either agent config matches this name -- so the
# exposure this closes is local disclosure, not CloudWatch Logs.
[[ -f "$RUNNER_LOG" ]] || : > "$RUNNER_LOG"
chmod 0600 "$RUNNER_LOG" 2>/dev/null \
  || warn "Could not set 0600 on $RUNNER_LOG. It holds the collector's unredacted stderr, so tighten it by hand on a shared host."
[[ ! -f "$RUNNER_LOG.1" ]] || chmod 0600 "$RUNNER_LOG.1" 2>/dev/null || true

# ─── macOS: launchd LaunchAgent ──────────────────────────────────────────────────────────
if [[ "$PLATFORM" == "macos" ]]; then
  PLIST="$HOME/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
  mkdir -p "$(dirname "$PLIST")"
  INTERVAL_SECONDS=$(( INTERVAL_MINUTES * 60 ))

  # A LaunchAgent, not a LaunchDaemon: the state being read lives in this user's home, and
  # a daemon would have to guess which console user to impersonate.
  #
  # RunAtLoad gives a first sample immediately instead of up to an interval of silence.
  # StartInterval is wall-clock, and launchd coalesces the runs missed while the lid was
  # shut into one run on wake -- which is what you want from a config-state digest.
  #
  # AVA_EUC_LOG_DIR is set EXPLICITLY. The collector resolves its own digest directory and
  # would otherwise ignore --digest-dir entirely, so this script would have created, owned
  # and mode-fixed one path while the collector wrote another. resolve_log_dir() still falls
  # back on its own if this directory stops being writable, so setting it removes a
  # divergence without removing the degraded path.
  cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LAUNCHD_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$COLLECTOR</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AVA_EUC_LOG_DIR</key>
    <string>$DIGEST_DIR</string>$PLIST_ENV_EXTRA
  </dict>
  <key>StartInterval</key>
  <integer>$INTERVAL_SECONDS</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$RUNNER_LOG</string>
  <key>StandardErrorPath</key>
  <string>$RUNNER_LOG</string>
  <key>WorkingDirectory</key>
  <string>$(dirname "$COLLECTOR")</string>
</dict>
</plist>
PLIST_EOF
  chmod 0644 "$PLIST"

  # bootout-then-bootstrap is the idempotent reload: bootstrap alone fails with "service
  # already loaded" when the label is registered, which would make a re-run look broken.
  launchctl bootout "gui/$TARGET_UID" "$PLIST" >/dev/null 2>&1 || true
  if ! launchctl bootstrap "gui/$TARGET_UID" "$PLIST" 2>/dev/null; then
    launchctl unload "$PLIST" >/dev/null 2>&1 || true
    launchctl load "$PLIST" || die "launchctl could not load $PLIST."
  fi
  step "Loaded LaunchAgent $LAUNCHD_LABEL, every $INTERVAL_MINUTES minute(s) as $TARGET_USER."
  step "Verify with: launchctl print gui/$TARGET_UID/$LAUNCHD_LABEL"
fi

# ─── Linux: systemd user timer, or cron ──────────────────────────────────────────────────
if [[ "$PLATFORM" == "linux" ]]; then
  USE_SYSTEMD=0
  case "$LINUX_SCHEDULER" in
    systemd) USE_SYSTEMD=1 ;;
    cron)    USE_SYSTEMD=0 ;;
    auto)
      # A user timer needs a running user manager. On a minimal container or an SSH
      # session with no session bus, systemctl --user exits non-zero, and cron is the
      # honest fallback rather than a unit nothing will ever start.
      if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
        USE_SYSTEMD=1
      fi
      ;;
    *) die "--linux-scheduler must be auto, systemd or cron." ;;
  esac

  if (( USE_SYSTEMD )); then
    UNIT_DIR="$HOME/.config/systemd/user"
    mkdir -p "$UNIT_DIR"

    cat > "$UNIT_DIR/$SYSTEMD_UNIT.service" <<UNIT_EOF
[Unit]
Description=AVA Govern EUC collector (redacts agentic-tool state into the CloudWatch digest)
Documentation=file://$SCRIPT_DIR/README.md

[Service]
Type=oneshot
# Quoted: systemd splits ExecStart on whitespace, so an unquoted deploy path with a space
# in it produced a unit that failed every interval with "No such file or directory".
ExecStart=/bin/bash "$COLLECTOR"
WorkingDirectory="$(dirname "$COLLECTOR")"
# Set explicitly: the collector resolves its own digest directory and would otherwise ignore
# --digest-dir, so this script would prepare one path while the collector wrote another.
# resolve_log_dir() still takes its own fallback if this directory stops being writable.
Environment="AVA_EUC_LOG_DIR=$DIGEST_DIR"$UNIT_ENV_EXTRA
# The collector reads config and appends one line. Nothing it does needs privilege, and a
# 15-minute job parsing user-writable JSON is worth sandboxing on principle.
NoNewPrivileges=true
# PrivateTmp stays off: temp_dir_access is one of the capabilities being inventoried, so a
# private /tmp would hide the very thing the collector is meant to observe.
PrivateTmp=false
ProtectSystem=strict
# read-only, not tmpfs: the tool state the collector reads lives in this user's home.
# Both digest directories are then punched back through, because ProtectHome=read-only would
# otherwise make the collector's per-user fallback fail -- turning a degraded path into a
# silent no-collection.
ProtectHome=read-only
# Space-separated list, so each entry is quoted for the same reason as ExecStart above.
ReadWritePaths="$DIGEST_DIR" "$FALLBACK_DIGEST_DIR"
# Bounded so a hung parse cannot overlap the next interval.
TimeoutStartSec=120
UNIT_EOF

    # OnCalendar takes a MINUTE field of 0..59, so `*:0/90` is not a 90-minute timer, it is
    # a parse error -- and `systemctl enable --now` then fails under `set -e` with the unit
    # files already written, i.e. a half-installed schedule. --interval-minutes accepts up
    # to 1440, so intervals of an hour or more are expressed in the hour field instead.
    if (( INTERVAL_MINUTES < 60 )); then
      ON_CALENDAR="*:0/$INTERVAL_MINUTES"
    elif (( INTERVAL_MINUTES % 60 != 0 )); then
      die "OnCalendar cannot express a $INTERVAL_MINUTES-minute interval. Use a value below 60, or a whole number of hours (60, 120, ... 1440)."
    elif (( INTERVAL_MINUTES >= 1440 )); then
      ON_CALENDAR="*-*-* 00:00:00"
    else
      ON_CALENDAR="*-*-* 0/$(( INTERVAL_MINUTES / 60 )):00:00"
    fi

    # OnCalendar rather than OnUnitActiveSec so runs land on the quarter hour and a missed
    # window is obvious in `systemctl --user list-timers`. It is also what makes
    # Persistent=true meaningful: systemd only replays a missed run for calendar timers.
    # Persistent catches the run missed while suspended -- without it a laptop that sleeps
    # through its slot reports nothing and reads as a clean endpoint.
    # RandomizedDelaySec is the fleet-scale guard: 10k hosts all calling PutLogEvents on
    # the quarter hour is a self-inflicted throttle.
    cat > "$UNIT_DIR/$SYSTEMD_UNIT.timer" <<TIMER_EOF
[Unit]
Description=Run the AVA Govern EUC collector every $INTERVAL_MINUTES minute(s)

[Timer]
OnCalendar=$ON_CALENDAR
Persistent=true
RandomizedDelaySec=120
AccuracySec=30s
Unit=$SYSTEMD_UNIT.service

[Install]
WantedBy=timers.target
TIMER_EOF

    systemctl --user daemon-reload
    systemctl --user enable --now "$SYSTEMD_UNIT.timer"
    step "Enabled $SYSTEMD_UNIT.timer, every $INTERVAL_MINUTES minute(s) as $TARGET_USER."
    step "Verify with: systemctl --user list-timers $SYSTEMD_UNIT.timer"
    # Not enabled automatically: lingering needs root and changes system behaviour for the
    # whole account. Also largely moot -- the tools being governed are used interactively.
    step "To keep the timer running while $TARGET_USER is logged out: sudo loginctl enable-linger $TARGET_USER"
  else
    command -v crontab >/dev/null 2>&1 || die "Neither a systemd user manager nor crontab is available; nothing can schedule the collector on this host."
    (( INTERVAL_MINUTES <= 60 && 60 % INTERVAL_MINUTES == 0 )) \
      || die "cron cannot express a $INTERVAL_MINUTES-minute interval cleanly; pass --interval-minutes with a divisor of 60, or use --linux-scheduler systemd."

    # Rebuilt from the filtered existing table so a re-run replaces the entry instead of
    # stacking duplicates that would interleave lines in the digest.
    #
    # Both paths are quoted: cron hands the command to /bin/sh, which word-splits it, so an
    # unquoted deploy path containing a space became `/bin/bash /Library/Application` and
    # collection stopped on that device with only a cron mail to say so.
    #
    # AVA_EUC_LOG_DIR is a POSIX one-shot assignment, valid in the /bin/sh cron runs, and it
    # is set for the same reason as in the plist and the unit: the collector resolves its own
    # digest directory and would otherwise ignore --digest-dir, leaving this script preparing
    # one path while the collector wrote another.
    CRON_LINE="*/$INTERVAL_MINUTES * * * * AVA_EUC_LOG_DIR=\"$DIGEST_DIR\" $CRON_ENV_EXTRA/bin/bash \"$COLLECTOR\" >> \"$RUNNER_LOG\" 2>&1 $CRON_MARKER"
    { crontab -l 2>/dev/null | grep -vF "$CRON_MARKER" || true; printf '%s\n' "$CRON_LINE"; } | crontab -
    step "Installed the crontab entry, every $INTERVAL_MINUTES minute(s) as $TARGET_USER."
    warn "cron does not catch a run missed while the host was suspended. A laptop that sleeps through its slot reports nothing, which reads as a clean endpoint rather than an uncollected one. Prefer --linux-scheduler systemd where a user manager exists."
    step "Verify with: crontab -l | grep -F '$CRON_MARKER'"
  fi
fi

# ─── CloudWatch agent configuration (opt-in) ─────────────────────────────────────────────
if (( DO_INSTALL_AGENT_CONFIG )); then
  [[ -x "$AGENT_CTL" ]] || die "CloudWatch agent control script not found at '$AGENT_CTL'. Install the agent first; the schedule above is registered and will keep writing the digest until you do."
  [[ -f "$AGENT_CONFIG" ]] || die "Agent config not found at '$AGENT_CONFIG'."

  # Staged outside the agent's own etc/ directory on purpose: AWS documents that the agent
  # may remove the file at that location during restarts and config updates, which turns a
  # reboot into a silently unconfigured device.
  as_root mkdir -p "$(dirname "$STAGED_CONFIG")"
  as_root cp "$AGENT_CONFIG" "$STAGED_CONFIG"

  VERB="append-config"
  if (( DO_REPLACE_AGENT_CONFIG )); then
    VERB="fetch-config"
    warn "fetch-config REPLACES the agent's entire configuration. Any other log or metric this host ships will stop."
  fi
  # -m onPremise is the mode for anything that is not an EC2 instance, which is every
  # workstation this collector targets.
  as_root "$AGENT_CTL" -a "$VERB" -m onPremise -s -c "file:$STAGED_CONFIG"
  step "Ran amazon-cloudwatch-agent-ctl -a $VERB -m onPremise -s -c file:$STAGED_CONFIG"
else
  step 'Agent config NOT installed (pass --install-agent-config). To do it by hand:'
  printf '\n  sudo mkdir -p %s\n  sudo cp %s %s\n  sudo %s -a append-config -m onPremise -s -c file:%s\n\n' \
    "$(dirname "$STAGED_CONFIG")" "$AGENT_CONFIG" "$STAGED_CONFIG" "$AGENT_CTL" "$STAGED_CONFIG"
fi

# In onPremise mode the agent takes its Region and credentials from common-config.toml; the
# `region` field inside the JSON config is documented as unused off EC2. A host with no
# profile ships nothing and reports no error worth noticing.
COMMON_CONFIG_FOUND=0
for candidate in \
  /opt/aws/amazon-cloudwatch-agent/etc/common-config.toml \
  /etc/amazon/amazon-cloudwatch-agent/common-config.toml
do
  if [[ -f "$candidate" ]]; then
    COMMON_CONFIG_FOUND=1
  fi
done
if (( ! COMMON_CONFIG_FOUND )); then
  warn "No common-config.toml found. In onPremise mode the agent takes its Region and credentials from the AmazonCloudWatchAgent profile there, not from the JSON config. Without it nothing reaches /ava/govern/euc/agent-digest."
fi

step "Done. Collector: $COLLECTOR -> $DIGEST_PATH -> /ava/govern/euc/agent-digest"

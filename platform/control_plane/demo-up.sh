#!/usr/bin/env bash
# One command to bring the AVA demo up. Run from anywhere:
#
#     platform/control_plane/demo-up.sh              # stack + Vite + verify
#     platform/control_plane/demo-up.sh --traces     # also generate fresh cross-agent traces
#     platform/control_plane/demo-up.sh --no-verify  # skip demo-check.sh (faster)
#     platform/control_plane/demo-up.sh --down       # tear everything down, keep volumes
#
# Every step here exists because of a failure that cost time at least once. The comments say
# which, so nobody has to rediscover them.

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE" || exit 1

WITH_TRACES=0
RUN_VERIFY=1
DO_DOWN=0
for a in "$@"; do
  case "$a" in
    --traces)    WITH_TRACES=1 ;;
    --no-verify) RUN_VERIFY=0 ;;
    --down)      DO_DOWN=1 ;;
    -h|--help)   sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $a (try --help)" >&2; exit 2 ;;
  esac
done

ok()   { printf '  \033[0;32m[ OK ]\033[0m  %s\n' "$1"; }
info() { printf '  \033[0;34m[ -- ]\033[0m  %s\n' "$1"; }
warn() { printf '  \033[0;33m[WARN]\033[0m  %s\n' "$1"; }
die()  { printf '  \033[0;31m[FAIL]\033[0m  %s\n' "$1"; exit 1; }
step() { printf '\n\033[1;33m== %s ==\033[0m\n' "$1"; }

# ── teardown ────────────────────────────────────────────────────────────────────────────
if [ "$DO_DOWN" = 1 ]; then
  step "Tearing down"
  # Vite is a host process; compose knows nothing about it.
  for pid in $(netstat -ano 2>/dev/null | grep LISTENING | grep -oE ':300[0-9]\s+\S+\s+\S+\s+[0-9]+' | awk '{print $NF}' | sort -u); do
    taskkill //PID "$pid" //F >/dev/null 2>&1 && info "killed dev server pid $pid"
  done
  # NEVER -v: control_plane_pgdata must survive.
  docker compose down --remove-orphans >/dev/null 2>&1 && ok "containers and network removed (volumes kept)"
  docker volume ls 2>/dev/null | grep -q control_plane_pgdata && ok "control_plane_pgdata intact"
  exit 0
fi

# ── 1. Docker engine ────────────────────────────────────────────────────────────────────
step "Docker engine"
if ! docker info >/dev/null 2>&1; then
  info "daemon not responding; starting Docker Desktop (the memory reaper kills it often)"
  "/c/Program Files/Docker/Docker/Docker Desktop.exe" >/dev/null 2>&1 &
  disown 2>/dev/null || true
  for i in $(seq 1 30); do
    sleep 10
    docker info >/dev/null 2>&1 && break
  done
fi
docker info >/dev/null 2>&1 || die "Docker engine never came up. Start Docker Desktop by hand and re-run."
ok "engine $(docker info --format '{{.ServerVersion}}' 2>/dev/null)"

# ── 2. Recreate, never start ────────────────────────────────────────────────────────────
# Starting pre-existing containers after a Docker Desktop or host restart fails with
#   OCI runtime create failed: ... write sysctl key net.ipv4.ip_unprivileged_port_start
# because they hold stale network namespaces. down+up is the whole fix and costs seconds.
step "Recreating the stack"
docker compose down --remove-orphans >/dev/null 2>&1 && info "down (volumes preserved)"

# The backend image has NO source mount, so an un-rebuilt image silently serves old code.
docker compose build backend >/tmp/ava-backend-build.log 2>&1 \
  && ok "backend image rebuilt" \
  || die "backend build failed; see /tmp/ava-backend-build.log"

# Named services ONLY -- `frontend` is deliberately excluded rather than started and then
# stopped. It maps 3000:80, and Vite binds 0.0.0.0:3000, so bringing it up at all fails with
# "ports are not available ... Only one usage of each socket address" whenever Vite is already
# running. (Before vite.config.ts pinned `host: true`, Vite bound [::1] only and the two
# coexisted by accident, which is why this went unnoticed.) It also serves a host-built dist/
# that is stale unless someone ran `npm run build`, whereas Vite serves source.
docker compose up -d redis postgres gateway backend >/tmp/ava-up.log 2>&1 \
  || die "compose up failed; see /tmp/ava-up.log"
# Belt and braces: if a previous run left it up, it still has to go.
docker compose stop frontend >/dev/null 2>&1 || true
info "frontend container excluded (Vite owns :3000)"

for i in $(seq 1 24); do
  sleep 5
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://localhost:8000/health 2>/dev/null)
  [ "$code" = "200" ] && break
done
[ "${code:-}" = "200" ] && ok "backend healthy on :8000" || warn "backend not answering /health yet (cold start can take ~1min)"

# ── 3. Region sanity ────────────────────────────────────────────────────────────────────
# An ambient AWS_REGION in the shell beats .env (compose precedence: shell > .env) and has
# previously pointed tier 1 at a region holding none of the 21 tables -- silently, because a
# wrong-region DynamoDB read is an empty result, not an error.
step "Region tiers"
# Match the region by SHAPE, not field position. The tier 1 line happens to end with the
# source name so $(NF-1) was the region by luck; the tier 2 line ends with "...persisted at
# /app/data/..." and the same expression yields the word "at".
_tier_region() {
  docker compose logs backend 2>/dev/null \
    | grep -m1 "REGION-TIER   $1" \
    | grep -oE '\b[a-z]{2}-[a-z]+-[0-9]\b' | head -1
}
tier1=$(_tier_region 1)
tier2=$(_tier_region 2)
[ "$tier1" = "us-east-2" ] && ok "tier 1 control plane = us-east-2" \
                           || warn "tier 1 = ${tier1:-unknown} (expected us-east-2; is docker-compose.override.yaml present?)"
info "tier 2 governed fleet = ${tier2:-unknown}"

# ── 4. Vite on :3000 ────────────────────────────────────────────────────────────────────
# Stray dev servers from earlier sessions squat :3000/:3001 and push a new Vite to :3002,
# so you end up demoing a different port than you think.
step "Frontend dev server"
for pid in $(netstat -ano 2>/dev/null | grep LISTENING | grep -oE ':300[0-9]\s+\S+\s+\S+\s+[0-9]+' | awk '{print $NF}' | sort -u); do
  taskkill //PID "$pid" //F >/dev/null 2>&1 && info "killed stray dev server pid $pid"
done
sleep 3
# The subshell's own stdout/stderr go to /dev/null as well as the child's, and stdin comes
# from /dev/null. Without that the long-lived Vite process inherits this script's stdout, so
# anything piping this script (`demo-up.sh | tee`) never sees EOF and appears to hang forever
# after the work is actually finished.
( cd frontend && npm run dev >/tmp/ava-vite.log 2>&1 </dev/null & ) >/dev/null 2>&1 </dev/null
for i in $(seq 1 20); do
  sleep 4
  grep -q "Local:" /tmp/ava-vite.log 2>/dev/null && break
done
# Vite colourises its banner, so the port digits sit BEHIND an ANSI escape
# ("localhost:<esc>[1m3000"). Grepping for `localhost:[0-9]+` therefore never matches and
# reports a bogus "came up on :?" warning while the server is in fact on 3000. Strip the
# escapes first, and confirm against the socket rather than trusting the log alone.
port=$(sed 's/\x1b\[[0-9;]*[mGKH]//g' /tmp/ava-vite.log 2>/dev/null \
       | grep -oE 'localhost:[0-9]+' | head -1 | cut -d: -f2)
if [ "${port:-}" = "3000" ] || curl -s -o /dev/null --max-time 10 http://localhost:3000/ 2>/dev/null; then
  ok "Vite serving on :3000"
else
  warn "Vite is on :${port:-unknown}, not :3000 -- another process holds the port"
fi

# ── 5. Fresh cross-agent traces (optional) ──────────────────────────────────────────────
if [ "$WITH_TRACES" = 1 ]; then
  step "Generating fresh cross-agent traces"
  AGENT_DIR="/c/Users/gsorrels/lab/agentic-workshop/strands_agents"
  if [ -d "$AGENT_DIR" ]; then
    # unset AWS_REGION: this talks to the FLEET in us-east-1, not the control plane.
    # MSYS_NO_PATHCONV: Git Bash rewrites /aws/... log-group paths into local paths.
    ( cd "$AGENT_DIR" && MSYS_NO_PATHCONV=1 PYTHONUTF8=1 \
      env -u AWS_REGION -u AWS_DEFAULT_REGION python -u - <<'PY'
import boto3, json, time, uuid
c=boto3.client("bedrock-agentcore-control", region_name="us-east-1")
dp=boto3.client("bedrock-agentcore", region_name="us-east-1")
rs={a["agentRuntimeName"]: a["agentRuntimeId"]
    for a in c.list_agent_runtimes(maxResults=100)["agentRuntimes"]}
d=c.get_agent_runtime(agentRuntimeId=rs["universal_router"])
# One question per specialist, so the trace list shows several distinct hops.
for q in ["What does DORA require for ICT third-party risk management?",
          "What are the GDPR rules for cross-border data transfers?",
          "What does PCI DSS require for encrypting cardholder data?",
          "What does Reg BI require when recommending a security?"]:
    try:
        r=dp.invoke_agent_runtime(agentRuntimeArn=d["agentRuntimeArn"],
            runtimeSessionId="demo-"+uuid.uuid4().hex, payload=json.dumps({"prompt": q}))
        print(f"    [{r.get('statusCode')}] {q[:52]}")
    except Exception as e:
        print(f"    FAILED {q[:46]}: {type(e).__name__}")
    time.sleep(4)
PY
    ) || warn "trace generation hit an error (the demo still works, traces will be older)"
    info "spans take ~2min to land in aws/spans"
  else
    warn "agent directory not found at $AGENT_DIR; skipping"
  fi
fi

# ── 6. Verify ───────────────────────────────────────────────────────────────────────────
if [ "$RUN_VERIFY" = 1 ]; then
  step "Verifying"
  info "cold data-source prewarm takes ~2min; demo-check.sh waits for it"
  bash ./demo-check.sh verify 2>&1 | tail -12
fi

# ── 7. What to open ─────────────────────────────────────────────────────────────────────
step "Ready"
cat <<'URLS'
  http://localhost:3000/govern                     command center
  http://localhost:3000/govern/audit/traces        agent trace explorer (cross-agent hops)
  http://localhost:3000/govern/audit/posture       non-repudiation posture (21 controls)
  http://localhost:3000/govern/audit/conformance   AGENTSEC05 conformance
  http://localhost:3000/govern/data                data governance

  The three audit views each run dozens of AWS reads on a cold cache and take
  1-3 MINUTES to fill in. A sparse first paint is not a failure -- give them time
  before presenting. Everything after that is served from the TTL cache.

  Tear down with:  platform/control_plane/demo-up.sh --down
URLS

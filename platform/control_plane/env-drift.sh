#!/usr/bin/env bash
# Is the local stack serving the code that is on disk?
#
# WHY THIS EXISTS. The backend container has NO source volume mount, so a backend .py edit
# reaches the wire ONLY via an image rebuild. The obvious check - compare the image's
# creation time against the newest source mtime - is WRONG here and has misled twice:
# `docker image inspect` reports UTC while `find -printf %T` reports local, and on this
# machine (CDT, UTC-5) that is a 5-hour error in the direction that makes a STALE container
# look CURRENT. A 21:43 local edit and an 03:24Z image build are the same clock time.
#
# So this script does not compare timestamps. It asks git which commits touched
# backend/src, and it asks the RUNNING BACKEND whether it exhibits the behaviour those
# commits introduced. A behavioural probe cannot be fooled by a timezone.
#
# Usage:
#   ./env-drift.sh          # report drift, exit 1 if the stack is stale
#   ./env-drift.sh --fix    # rebuild + recreate the backend if (and only if) it is stale
#
# NOT a replacement for demo-check.sh (which verifies the stack is CORRECT) or demo-warm.sh
# (which makes it FAST). This one answers only "is it the current code".

set -uo pipefail
cd "$(dirname "$0")"

# Git Bash rewrites any argument that looks like a POSIX path, so `/api/v1/govern/...` in a
# URL becomes `C:/Program Files/Git/api/v1/govern/...` and every curl returns 000. The first
# version of this script omitted this and reported "1 stale, 8 skipped" against a backend
# that was answering those exact routes in 17-192ms - i.e. it manufactured the very drift it
# exists to detect. A detector that cries stale on a healthy stack is worse than no detector,
# because the first thing it costs you is a needless 90s rebuild.
export MSYS_NO_PATHCONV=1

API="http://127.0.0.1:8000/api/v1"
PY="backend/venv312/Scripts/python.exe"
FIX=0
[ "${1:-}" = "--fix" ] && FIX=1

PASS=0; FAIL=0; SKIP=0
ok()   { printf '  [ OK ]  %s\n' "$1"; PASS=$((PASS+1)); }
bad()  { printf '  [STALE] %s\n' "$1"; FAIL=$((FAIL+1)); }
skip() { printf '  [skip]  %s\n' "$1"; SKIP=$((SKIP+1)); }
hdr()  { printf '\n== %s ==\n' "$1"; }

# ---------------------------------------------------------------- uncommitted source
# An uncommitted backend edit can NEVER be in the image, so this needs no probe. Checked
# first because it is both the cheapest signal and the one a rebuild cannot fix on its own
# (the edit is real but unreviewed).
hdr "Uncommitted backend source"
UNCOMMITTED=$(git status --short -- ../../platform/control_plane/backend/src 2>/dev/null | grep -c . || true)
if [ "${UNCOMMITTED:-0}" -eq 0 ]; then
  ok "no uncommitted backend/src changes"
else
  bad "$UNCOMMITTED uncommitted backend/src change(s) - these are NOT in the image"
  git status --short -- ../../platform/control_plane/backend/src 2>/dev/null | sed 's/^/          /'
fi

# ---------------------------------------------------------------- behavioural probes
# Each probe names a commit, the field it introduced, and what the PRE-change value was, so
# a reader can tell "fix absent" from "endpoint broken". A probe that cannot reach the API
# SKIPS rather than failing: an unreachable backend is a different problem and reporting it
# as drift would send someone to rebuild a container that is merely down.
hdr "Does the running backend exhibit each landed change?"

probe() {  # probe <label> <path> <python-expr-on-d> <expected> <pre-change-value>
  local label="$1" path="$2" expr="$3" want="$4" pre="$5" body got
  body=$(curl -s -m 280 "$API/$path" 2>/dev/null)
  if [ -z "$body" ]; then skip "$label - no response from $path (backend down or >280s, not drift)"; return; fi
  got=$(printf '%s' "$body" | "$PY" -c "
import sys,json
try: d=json.load(sys.stdin)
except Exception: print('UNPARSEABLE'); raise SystemExit
try: print($expr)
except Exception as e: print('ABSENT')
" 2>/dev/null)
  if [ "$got" = "$want" ]; then ok "$label ($got)"
  elif [ "$got" = "UNPARSEABLE" ]; then skip "$label - response was not JSON"
  else bad "$label - got '$got', want '$want' (pre-change value was '$pre')"; fi
}

# 4eb73e5d - capacity unit mismatch. A CloudWatch hour-sum was divided by a per-second
# limit, so two rate quotas rendered 1340% and 300% CRITICAL. Fixed: they are not_assessed
# with a null pct, and usage_basis states the statistic/period behind every row.
probe "4eb73e5d capacity: rate quotas not_assessed" \
  "govern/capacity/quotas" \
  "[q['status'] for q in d.get('quotas',[]) if q.get('quota_code')=='L-B83CA9E3'][0]" \
  "not_assessed" "critical"
probe "4eb73e5d capacity: usage_basis published" \
  "govern/capacity/quotas" \
  "'yes' if any('usage_basis' in q for q in d.get('quotas',[])) else 'ABSENT'" \
  "yes" "ABSENT"

# 30d82074 - fleet four-bucket inventory. in_inventory/not_in_inventory alone could not
# distinguish an unreadable tag from an absent one, so a denied read counted as ungoverned.
probe "30d82074 fleet: inventory_measured published" \
  "govern/fleet/summary" \
  "'yes' if 'inventory_measured' in (d.get('summary') or {}) else 'ABSENT'" \
  "yes" "ABSENT"
probe "30d82074 fleet: use_case_resolution_measured published" \
  "govern/fleet/summary" \
  "'yes' if 'use_case_resolution_measured' in (d.get('summary') or {}) else 'ABSENT'" \
  "yes" "ABSENT"

# 30d82074 - invocation origin. non_fleet was a residual that silently absorbed the
# unclassifiable population; unclassified is now its own bucket and the four partition.
probe "30d82074 invocations: unclassified bucket exists" \
  "govern/models/invocations?hours=168" \
  "'yes' if 'unclassified' in (d.get('origin') or {}) else 'ABSENT'" \
  "yes" "ABSENT"
probe "30d82074 invocations: four buckets partition" \
  "govern/models/invocations?hours=168" \
  "'yes' if (lambda o: o.get('fleet_origin',0)+o.get('agentcore_build',0)+o.get('non_fleet',0)+o.get('unclassified',0)==o.get('total'))(d.get('origin') or {}) else 'NO'" \
  "yes" "ABSENT"

# 30d82074 - data-source census. countIn iterated the catalog rather than the response, so
# a catalog omission deleted a source from the numerator AND the denominator: 48/50 while
# the backend itself reported 59/63.
probe "30d82074 data sources: 63 probed" \
  "govern/data-sources/status" \
  "(d.get('summary') or {}).get('probed')" \
  "63" "50"

# e860f7c5 - the `or 0` that fabricated a ceiling from an absent AWS Value while also
# swallowing the 47 rows that carry a MEASURED 0.0. Nullable now.
probe "e860f7c5 quotas: value is nullable" \
  "govern/service-quotas/ai" \
  "'yes' if any(q.get('value') is None for q in d.get('quotas',[])) or 'by_service_matched' in d else 'ABSENT'" \
  "yes" "ABSENT"

# ---------------------------------------------------------------- frontend
hdr "Frontend: what is actually serving :3000"
PORT_PID=$(netstat -ano 2>/dev/null | grep -E ':3000[[:space:]]' | head -1 | awk '{print $NF}')
FE_STATE=$(docker compose ps -a --format '{{.Service}} {{.State}}' 2>/dev/null | awk '$1=="frontend"{print $2}')
if [ "${FE_STATE:-}" = "running" ]; then
  # Container mode: the Dockerfile only COPYs a host-built dist/, so the bundle is frozen at
  # build time and a source edit is INVISIBLE until `npm run build` + image rebuild.
  ok "frontend CONTAINER is serving (state=running)"
  echo "          NOTE: serves a host-built dist/. After any frontend/src edit:"
  echo "            (cd frontend && npm run build) && docker compose build frontend && docker compose up -d --force-recreate frontend"
  FE_MOD=$(git status --short -- ../../platform/control_plane/frontend/src 2>/dev/null | grep -c . || true)
  if [ "${FE_MOD:-0}" -gt 0 ]; then
    bad "$FE_MOD frontend/src change(s) uncommitted while the CONTAINER serves :3000 - the bundle is stale"
  fi
else
  # Vite mode: current by construction. Worth stating rather than assuming - a demo running
  # on a dev server with hot reload is a deliberate choice, not a default to discover later.
  ok "host Vite is serving :3000 (pid ${PORT_PID:-?}) - compiles live source, current by construction"
  echo "          NOTE: this is a DEV SERVER with hot reload. Frontend edits land instantly,"
  echo "          including an agent's mid-edit state. The container is the stable choice."
fi

# ---------------------------------------------------------------- verdict
hdr "Verdict"
printf '  %d current, %d stale, %d skipped\n' "$PASS" "$FAIL" "$SKIP"
if [ "$SKIP" -gt 0 ] && [ "$FAIL" -eq 0 ]; then
  echo "  INCONCLUSIVE - $SKIP probe(s) could not reach the backend. Not the same as current."
  echo "  Check: curl -m 30 http://127.0.0.1:8000/ping ; docker compose ps"
  exit 2
fi
if [ "$FAIL" -eq 0 ]; then
  echo "  The stack is serving current code."
  exit 0
fi

echo "  The stack is STALE. To update (recreate, never restart):"
echo "    docker compose build backend && docker compose up -d --force-recreate backend"
if [ "$FIX" -eq 1 ]; then
  hdr "--fix: rebuilding"
  echo "  WARNING: this drops the backend for ~90s. Anything verifying against it will fail."
  docker compose build backend && docker compose up -d --force-recreate backend
  echo "  Rebuilt. Re-run ./env-drift.sh to confirm, then ./demo-check.sh verify."
fi
exit 1

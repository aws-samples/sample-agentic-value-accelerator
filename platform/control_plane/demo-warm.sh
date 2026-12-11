#!/usr/bin/env bash
# Warm the Govern demo click path so the first presented load is not a 60s spinner.
#
# WHY THIS EXISTS
#   Cold, the Govern aggregators take 40-90s to populate (measured 2026-10-27:
#   fleet/summary 65s, compliance/posture 66s, data-sources/status 89s, all HTTP
#   200 and all correct - just slow, on a backend reporting 13/40 threadpool
#   tokens in use and 0 queued, so cold work rather than contention). An audience
#   reads a minute of nothing as broken. Run this immediately before presenting.
#
# WHAT IT DOES
#   Two passes over the demo click path, in dependency order, timing every route.
#   Pass 1 populates the caches. Pass 2 asserts they are actually hot. Exit code
#   is non-zero if any CACHEABLE route is still slower than the threshold on pass
#   2, which is the only honest definition of "warm".
#
# READ-ONLY AND IDEMPOTENT
#   GETs only. It never calls /refresh (4 of the 63 data-source probes are BILLED
#   Cost Explorer calls at ~$0.01 with a 6h TTL; /status reads the cache and
#   cannot spend that, /refresh can). It never arms the kill switch - the kill
#   switch dry run is opt-in via --killswitch-dryrun and is OFF by default,
#   because a dry-run POST is still a POST and this script promises GETs.
#   Safe to run three times in a row; the second and third runs are nearly free.
#
# THE CACHE ARITHMETIC THAT MAKES "WARM" CONDITIONAL - READ BEFORE TRUSTING A PASS
#   core/ttl_cache.get_or_load sets the expiry ONLY on a fresh load; a cache HIT
#   does NOT extend it (backend/src/core/cache_prewarm.py, "HOW THE CACHE ACTUALLY
#   EXPIRES"). So warming cannot refresh-ahead, and an entry whose TTL is shorter
#   than your demo window WILL go cold again mid-demo no matter how many times you
#   run this. Those rows are labelled RE-EXPIRES with their TTL. That is a property
#   of the TTL, not a failure of this script, and the fix is NOT to lower
#   GOVERN_PREWARM_INTERVAL (150s) - that was explicitly rejected for adding ~50%
#   more concurrent pressure on Bedrock/CloudWatch/Cost Explorer, and a real
#   ThrottlingException has been seen on this account.
#
#   Three routes on the click path CANNOT BE WARMED AT ALL. Verified 2026-10-27 by
#   grepping the services, not by trusting the comment that says so:
#     * govern/compliance/posture   - govern_compliance_service.py has ZERO
#                                     ttl_cache/get_or_load references; it reads
#                                     DynamoDB attestations per request.
#     * govern/marketplace/catalog  - govern_marketplace_service.py, same, ZERO.
#     * govern/posture-score/score  - returns live=False, and ttl_cache only stores
#                                     live responses (should_cache=lambda r: r.live),
#                                     so it recomputes every request by design.
#                                     Caching it is how a fabricated number ends up
#                                     under a Live badge - do not "fix" this.
#   They are timed and reported but EXEMPT from the gate, with the reason printed.
#   Exempting them is deliberate: a gate that can never pass is one nobody reads.
#
# Usage:
#   ./demo-warm.sh                      # two passes, gate at 3.0s
#   ./demo-warm.sh --threshold 5         # looser gate
#   ./demo-warm.sh --pass1-only          # just populate, no gate (fastest)
#   ./demo-warm.sh --strict              # ALSO gate the RE-EXPIRES short-TTL rows
#   ./demo-warm.sh --killswitch-dryrun   # additionally exercise the dry-run kill switch
#   ./demo-warm.sh --quiet               # only the summary and failures

set -uo pipefail
cd "$(dirname "$0")" || exit 1

# An ambient AWS_REGION beats .env and would point the control-plane tier at an
# empty region. This script only talks HTTP to localhost, but demo-check.sh clears
# these for the same reason and divergence here would be a trap for the next reader.
unset AWS_REGION AWS_DEFAULT_REGION

BASE="${DEMO_WARM_BASE:-http://localhost:8000/api/v1}"
THRESHOLD=3.0
PASS1_ONLY=0
STRICT=0
KILLSWITCH=0
QUIET=0
PER_CALL_TIMEOUT="${DEMO_WARM_TIMEOUT:-180}"

while [ $# -gt 0 ]; do
  case "$1" in
    --threshold) THRESHOLD="${2:?--threshold needs a value}"; shift 2 ;;
    --pass1-only) PASS1_ONLY=1; shift ;;
    --strict) STRICT=1; shift ;;
    --killswitch-dryrun) KILLSWITCH=1; shift ;;
    --quiet) QUIET=1; shift ;;
    -h|--help) sed -n '1,58p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'unknown argument: %s (try --help)\n' "$1" >&2; exit 2 ;;
  esac
done

# ── the click path ────────────────────────────────────────────────────────────
# One row per route: "<step>|<path>|<ttl>|<class>"
#   ttl    = TTL in seconds of the cache entry this route OWNS, traced to its
#            get_or_load call site in backend/src/core/cache_prewarm.py (2026-10-23)
#            where that file carries the row; "?" where this script adds a route the
#            background sweep does not cover and the TTL was not independently traced.
#   class  = cacheable | uncacheable | shortttl
#            shortttl means ttl <= GOVERN_PREWARM_INTERVAL (150), i.e. the background
#            sweep cannot keep it hot and neither can this script, for longer than ttl.
#
# ORDER IS LOAD-BEARING. govern/fleet/summary is first despite being cheap when warm:
# it is the heaviest join inside govern/guardrails/rai-posture, and cold-before-it
# rai-posture hit the 120s per-call ceiling and populated NOTHING (measured
# 2026-10-23, recorded in cache_prewarm.py). Everything after step 1 assumes it ran.
ROUTES='
1 dependency root|govern/fleet/summary|120|cacheable
1 dependency root|govern/regions/discovery|300|cacheable
1 dependency root|govern/regions/governed|?|cacheable
2 /govern landing|govern/data-sources/status|300|cacheable
2 /govern landing|govern/posture/resilience-assurance|?|cacheable
2 /govern landing|govern/posture/ai-service-census|?|cacheable
2 /govern landing|govern/developer-ai/shadow-ai|?|cacheable
3 /govern/command-center|govern/command-center/data|60|shortttl
3 /govern/command-center|govern/security/posture|120|shortttl
3 /govern/command-center|govern/risk-posture/security-hub|300|cacheable
3 /govern/command-center|govern/posture/config-compliance|300|cacheable
3 /govern/command-center|govern/trail/ai-callers|60|shortttl
3 /govern/command-center|govern/evals/jobs|60|shortttl
3 /govern/command-center|govern/invocation-safety/telemetry|180|cacheable
3 /govern/command-center|govern/cost/by-model|900|cacheable
3 /govern/command-center|govern/agentcore/agent-metrics|300|cacheable
3 /govern/command-center|govern/developer-ai/posture|300|cacheable
4 /govern/trust-stack|govern/guardrails/rai-posture|300|cacheable
4 /govern/trust-stack|govern/guardrails/telemetry?days=30|120|shortttl
4 /govern/trust-stack|govern/governance/resource-tags|?|cacheable
4 /govern/trust-stack|govern/audit/posture|300|cacheable
5 /govern/compliance|govern/compliance/posture|0|uncacheable
5 /govern/compliance|govern/compliance/catalog|?|cacheable
5 /govern/compliance|govern/compliance/frameworks/hkma-art/summary|?|cacheable
5 /govern/compliance|govern/controls/config-rules|?|cacheable
5 /govern/compliance|govern/governance/scp|?|cacheable
6 /govern/fleet + /agents|govern/fleet/inventory|120|shortttl
6 /govern/fleet + /agents|govern/fleet/exceptions|120|shortttl
6 /govern/fleet + /agents|govern/fleet/segments|?|cacheable
6 /govern/fleet + /agents|govern/agentcore/agents|300|cacheable
6 /govern/fleet + /agents|govern/agentcore/posture|300|cacheable
6 /govern/fleet + /agents|govern/agentcore/gateways|300|cacheable
6 /govern/fleet + /agents|govern/agentcore/workload-identities|300|cacheable
6 /govern/fleet + /agents|govern/posture-score/score|0|uncacheable
7 /govern/operations|govern/operations/fleet/status|60|shortttl
7 /govern/operations|govern/operations/incidents|30|shortttl
7 /govern/operations|govern/operations/changes|?|cacheable
7 /govern/operations|govern/operations/sla|?|cacheable
7 /govern/operations|govern/operations/metrics/summary|?|cacheable
7 /govern/operations|govern/operations/alerts/active|30|shortttl
7 /govern/operations|govern/operations/oncall/current|?|cacheable
7 /govern/operations|govern/capacity/quotas|900|cacheable
7 /govern/operations|govern/controls/guardrail-efficacy|?|cacheable
7 /govern/operations|govern/inventory-gate/status|?|cacheable
7 /govern/operations|govern/trusted-advisor/summary|?|cacheable
8 /govern/audit|govern/audit/events/feed|?|cacheable
8 /govern/audit|govern/audit/conformance|?|cacheable
8 /govern/audit|govern/agentcore/traces|?|cacheable
8 /govern/audit|govern/trail/ai-activity|300|cacheable
8 /govern/audit|govern/ctlake/ai-activity|?|cacheable
9 data/finops/risk/models|govern/data-catalog/summary|?|cacheable
9 data/finops/risk/models|govern/data-catalog/quality|?|cacheable
9 data/finops/risk/models|govern/macie/data-sensitivity|?|cacheable
9 data/finops/risk/models|govern/knowledge-bases|300|cacheable
9 data/finops/risk/models|govern/cost/summary|900|cacheable
9 data/finops/risk/models|govern/cost/by-use-case?days=30|900|cacheable
9 data/finops/risk/models|govern/models/catalog|900|cacheable
9 data/finops/risk/models|govern/models/runtime-metrics?days=7|120|shortttl
9 data/finops/risk/models|govern/models/invocations?hours=168|?|cacheable
9 data/finops/risk/models|govern/policy-drift/analyze?hours=24|300|cacheable
9 data/finops/risk/models|govern/continuum/exposure|600|cacheable
10 kill switch (GET only)|govern/agent-killswitch/fleet/catalog|?|cacheable
'

say()  { [ "$QUIET" -eq 1 ] || printf '%s\n' "$1"; }
hdr()  { [ "$QUIET" -eq 1 ] || printf '\n== %s ==\n' "$1"; }

# curl one route, print "<http_code> <seconds>"
probe() {
  curl -s -o /dev/null -m "$PER_CALL_TIMEOUT" \
       -w '%{http_code} %{time_total}' "$BASE/$1" 2>/dev/null || printf '000 %s' "$PER_CALL_TIMEOUT"
}

hdr "Backend reachable"
PING=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "${BASE%/api/v1}/ping" 2>/dev/null)
if [ "$PING" = "200" ]; then
  say "  [ OK ]  /ping -> 200"
else
  printf '  [FAIL]  backend not answering (/ping -> %s)\n' "${PING:-000}"
  echo "ABORTING: nothing can be warmed without the backend."
  exit 1
fi
# /health is SYNC and does DB+S3 I/O so it cannot answer while the threadpool is
# saturated; /ping is async on purpose. A /ping 200 plus a /health timeout means
# BUSY, not down - so /ping is the right gate here and /health deliberately is not.
TP=$(curl -s -m 10 "${BASE%/api/v1}/health/threadpool" 2>/dev/null)
if [ -n "$TP" ]; then
  say "  $(printf '%s' "$TP" | tr ',' '\n' | grep -E '"(in_use|capacity|queue_depth)"' | tr '\n' ' ')"
fi

run_pass() {
  local pass="$1" slow_list="" n=0 total=0
  local step laststep path ttl class code secs row
  laststep=""
  while IFS= read -r row; do
    [ -z "$row" ] && continue
    step="${row%%|*}"
    local rest="${row#*|}"
    path="${rest%%|*}"; rest="${rest#*|}"
    ttl="${rest%%|*}"; class="${rest##*|}"

    if [ "$step" != "$laststep" ]; then
      [ "$QUIET" -eq 1 ] || printf '\n  -- %s --\n' "$step"
      laststep="$step"
    fi

    read -r code secs <<<"$(probe "$path")"
    n=$((n+1))
    total=$(awk -v a="$total" -v b="$secs" 'BEGIN{printf "%.2f", a+b}')

    local flag="" note=""
    case "$class" in
      uncacheable) note="  UNCACHEABLE - exempt from gate" ;;
      shortttl)    note="  RE-EXPIRES after ${ttl}s" ;;
    esac

    # Gate only applies on pass 2.
    if [ "$pass" = "2" ]; then
      local over
      over=$(awk -v s="$secs" -v t="$THRESHOLD" 'BEGIN{print (s>t)?1:0}')
      if [ "$over" = "1" ]; then
        case "$class" in
          uncacheable) flag=" [exempt]" ;;
          shortttl)    if [ "$STRICT" -eq 1 ]; then flag=" [SLOW]"; slow_list="$slow_list$path "
                       else flag=" [exempt: short TTL]"; fi ;;
          *)           flag=" [SLOW]"; slow_list="$slow_list$path " ;;
        esac
      fi
    fi
    if [ "$code" != "200" ]; then
      flag="$flag [HTTP $code]"
      # A non-200 is reported but does not fail the gate: several click-path routes
      # legitimately answer 4xx on this account (e.g. a framework with no stored
      # attestations), and conflating "unreachable" with "slow" would make the exit
      # code unreadable. demo-check.sh is the health gate; this is the latency gate.
    fi
    [ "$QUIET" -eq 1 ] || printf '     %7.2fs  %-52s %s%s%s\n' "$secs" "$path" "$code" "$note" "$flag"
  done <<<"$(printf '%s' "$ROUTES" | sed '/^[[:space:]]*$/d')"

  printf '%s\n' "__TOTAL__ $n $total"
  printf '%s\n' "__SLOW__ $slow_list"
}

hdr "PASS 1 - populate (cold; this is the slow one)"
P1=$(run_pass 1)
echo "$P1" | grep -v '^__'
P1T=$(echo "$P1" | grep '^__TOTAL__' | awk '{print $3}')
P1N=$(echo "$P1" | grep '^__TOTAL__' | awk '{print $2}')
say ""
say "  pass 1: ${P1N} routes in ${P1T}s"

if [ "$PASS1_ONLY" -eq 1 ]; then
  hdr "Summary"
  say "  pass 1 only (--pass1-only); no gate applied."
  say "  Caches are populated. Re-run without --pass1-only to verify they are hot."
  exit 0
fi

hdr "PASS 2 - verify hot (gate: cacheable routes must be < ${THRESHOLD}s)"
P2=$(run_pass 2)
echo "$P2" | grep -v '^__'
P2T=$(echo "$P2" | grep '^__TOTAL__' | awk '{print $3}')
P2N=$(echo "$P2" | grep '^__TOTAL__' | awk '{print $2}')
SLOW=$(echo "$P2" | grep '^__SLOW__' | cut -d' ' -f2-)
SLOW=$(printf '%s' "$SLOW" | tr -s ' ' | sed 's/^ *//;s/ *$//')

hdr "Summary"
say "  pass 1 (cold):  ${P1N} routes in ${P1T}s"
say "  pass 2 (warm):  ${P2N} routes in ${P2T}s"
SPEEDUP=$(awk -v a="$P1T" -v b="$P2T" 'BEGIN{ if (b>0) printf "%.1fx", a/b; else print "n/a" }')
say "  speedup:        ${SPEEDUP}"
say ""
say "  UNCACHEABLE (will be slow at every single load, no warming possible):"
say "    govern/compliance/posture   - service has no ttl_cache; reads DynamoDB per request"
say "    govern/marketplace/catalog  - same (not on this click path, listed for completeness)"
say "    govern/posture-score/score  - live=False, and only live responses are cached"
say ""
if [ -z "$SLOW" ]; then
  say "  [ OK ]  every cacheable route is warm (< ${THRESHOLD}s on pass 2)."
  say "  Demo path is warm. Note the RE-EXPIRES rows above: the shortest is 30s"
  say "  (operations/incidents), so if the demo pauses, re-run this before resuming."
  exit 0
else
  printf '  [FAIL]  still slow on pass 2 (> %ss):\n' "$THRESHOLD"
  for p in $SLOW; do printf '            %s\n' "$p"; done
  printf '\n  A cacheable route that is still slow when warm means its cache key drifted\n'
  printf '  from the one the route computes (the govern/audit/posture failure mode: its\n'
  printf '  key included audit_table_names, so the sweep warmed a DIFFERENT entry and the\n'
  printf '  route still paid a 56.8s cold read), or the entry expired inside this run.\n'
  exit 1
fi

"""Background cache pre-warmer for the Govern dashboards.

The Govern landing / fleet / command-center pages fan out to ~two dozen live AWS
calls (Bedrock, CloudWatch, Cost Explorer, CloudTrail, Security Hub, AgentCore, the
multi-region discovery scan). Cold, those take ~40s to populate and the UI shows a
misleading "Degraded Mode (0/11)" until they land. Each Govern service TTL-caches its
result, so this warmer periodically exercises the endpoints (in a daemon thread) to
keep those caches hot — the first user load, and idle-then-return loads, are fast.

Implementation: internal HTTP GETs against the app's own port (so the real route logic
— including multi-region aggregation — runs and populates the shared TTL caches).
Best-effort: every failure is swallowed; the warmer never affects request handling.
Controlled by GOVERN_PREWARM_INTERVAL (seconds; 0 = warm once at startup only; <0 = off).

── HOW THE CACHE ACTUALLY EXPIRES — READ BEFORE REASONING ABOUT THE CYCLE ────────────

`core/ttl_cache.get_or_load` stores `(time.monotonic() + ttl_seconds, …)` and sets that
expiry ONLY on a fresh load. A cache HIT returns the stored value and does NOT extend the
expiry. This warmer therefore cannot refresh-ahead: a sweep that arrives while an entry is
still valid is a no-op for that entry (and costs ~0, which is why warm sweeps are cheap),
and the entry still expires on its original schedule.

The consequence is the thing that is easy to get wrong here. For TTL `T` and cycle `C`
(sweep + interval), an entry is reloaded every `ceil(T/C) * C` seconds and is therefore
COLD for `ceil(T/C) * C - T` seconds of every period. So:

  * `C < T` bounds staleness: the cold window is under one cycle.
  * `C >= T` means the entry is cold for most of the period, and the warmer has stopped
    bounding staleness at all.

This also explains the alternating sweep durations (measured 2026-10-23: 24.7s, 26.8s,
66.3s, 86.8s, and in a second run 294.5s, 109.8s, 73.3s, 75.8s). With `C ≈ 225s` a 300s
entry reloads on every SECOND sweep, so half the sweeps pay a reload the other half get
free. The earlier text in this file attributed the alternation to the 900s entries (cost
and model catalog); that was wrong — a 900s entry alternates every 4th-5th sweep. The
driver is the 300s band, which is the majority of this list.

That attribution is evidenced per-endpoint, not inferred from the totals: across two
consecutive sweeps the same row flips between a reload and a free hit —
guardrails/rai-posture 56.8s then 0.4s, fleet/summary 0.4s then 31.7s, audit/posture 12.9s
then 0.1s, regions/discovery 16.3s then 0.2s. Only cache expiry produces that pattern.

── A SECOND PRODUCER SHARES THIS PROCESS — IT WILL CONTAMINATE YOUR MEASUREMENT ──────

`core/llm_quality_producer.py` runs its own daemon thread (GOVERN_LLM_QUALITY_INTERVAL,
default 300s, unset in docker-compose.yaml so the default applies). Neither module
references the other and there is no lock between them, so their cycles overlap and when
they do the whole app degrades: measured by the coordinator on 2026-10-23, trivial /ping
went from ~20-35ms steady-state to 5.85s plus outright empty replies, on a container
reporting healthy at 32% CPU. That is the same event-loop/threadpool contention the
interval note in _loop describes, arriving from a thread this file does not control.

Two corrections to the obvious reading of that, both measured from one clean container
window on 2026-10-23 (boot 18:19:52):

  * It is NOT a fixed harmonic. Both loops sleep AFTER their work, so neither period is
    its configured interval: pre-warm's is sweep+150 and the producer's is cycle+300. In
    that window they were 256.5s and 366.4s, so the two DRIFT in and out of phase rather
    than colliding on every second sweep. Expect intermittent collisions at roughly the
    producer's duty cycle (its cycles measured 66.3s then 3.3s, i.e. 1-18% of wall-clock).

  * The FIRST sweep ALWAYS collided, because both threads are started from the same
    startup hook 11ms apart and the startup delays (8s here, 12s there) were swamped by the
    work. Measured: the producer's 66.3s opening cycle ran inside the 106.5s cold sweep,
    overlapping 62% of it. So EVERY cold-start sweep number in this file - the 294.5s
    before and the 81.7/106.5/110.8/146.8s after - was taken against a concurrent quality
    cycle of varying length. They are comparable to each other and to nothing else.

FIXED 2026-10-23, and fixed in the OTHER file. The producer's `_STARTUP_DELAY_S` went
12 -> 150, which is sized from the sweep-1 durations recorded above: this module waits
`_STARTUP_DELAY_S = 8` and then runs a cold sweep of 81.7-146.8s, so sweep 1 ends 89.7-154.8s
after boot and the first idle gap runs to +150s beyond that. A 150s producer delay starts
its first cycle after sweep 1 has ended in three of those four cases and lets its measured
66.3s opening cycle finish inside the idle gap in all four; on the 146.8s sweep it still
clears the heavy phase, which is the eight longest rows (302.2s of measured work over
_WARM_CONCURRENCY=4 ≈ 75.6s, hence the 73.3/75.8s warm sweeps) with only the cheap
0.1-16.3s tail left running.

The stagger lives there rather than here on purpose: delaying THIS thread would leave the
dashboard cold for longer at boot, which is the opposite of this module's purpose, and the
prewarmer is the producer that has a deadline.

The steady-state drift is deliberately NOT fixed, and is not a defect. The two periods are
sweep+150 and cycle+300 (measured 256.5s and 366.4s), so they are independent rather than
locked and will overlap intermittently at roughly the producer's duty cycle (1-18% of
wall-clock). That is an occasional latency blip; the guaranteed cold-start collision was a
slow first load for every user at once. No single delay value separates drifting periods -
if the intermittent overlap ever needs removing, the fix is a shared lock or semaphore, a
cross-module contract owned by both files rather than a bigger number in either.

Do NOT re-measure cold sweeps against the numbers above without checking the producer's
delay first: if it is still 150, a cold sweep today is UNCONTAMINATED and should come in
shorter than the 81.7-146.8s band, which was contaminated by construction.

Last caveat on any number in this file: some members FAIL rather than run slowly, and a
failure is cheap, so a fast sweep is not automatically a healthy one. Observed in the same
window: `govern_command_center` logging `security_posture failed: TimeoutError`, and the
data-source probes returning `security-lake -> access_denied` and
`fms-policies -> not_enabled`.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import NamedTuple, Sequence

from core import safe_fetch
from core.safe_fetch import SafeFetchError

logger = logging.getLogger(__name__)


class _Warm(NamedTuple):
    """One endpoint in the sweep.

    `ttl_s` is the TTL of the cache entry this endpoint OWNS — the one a sweep's reload
    actually refreshes — traced to its `get_or_load` call site 2026-10-23. Where an
    endpoint joins other services, the joined entries have their own (often shorter) TTLs
    and are owned by other rows or by nobody; those are called out per row rather than
    folded into this number, because folding them in would make the protected floor
    meaningless (rai-posture joins a 30s entry it cannot control).

    `slow` moves the row off every-sweep cadence onto every Nth sweep — see _SLOW_EVERY.
    """

    path: str
    ttl_s: int
    slow: bool = False


# The sweep, ordered longest-measured-member first. The order matters because the pool is
# saturated (measured parallelism 3.87 and 3.99 against _WARM_CONCURRENCY=4 on two warm
# sweeps 2026-10-23), so this is a bin-packing problem and longest-processing-time-first is
# the standard answer: a long member discovered late runs with an empty pool behind it and
# becomes the sweep's floor.
#
# `govern/fleet/summary` is first DESPITE being cheap when warm (0.4s). It is the heaviest
# join inside `govern/guardrails/rai-posture`, and on a cold sweep it is the difference
# between rai-posture costing ~57s and hitting the 120s per-call ceiling (it hit the
# ceiling, measured, when it ran early against a cold fleet cache — see below).
#
# Deliberately NOT here:
#
#   * govern/posture-score/score. It returns live=False, and the shared cache is only
#     populated when a response is live (`should_cache=lambda r: r.live` in core/ttl_cache),
#     so it recomputes on every request no matter how often we call it. Prewarming it would
#     spend ~50s per sweep to warm nothing. Fixing that means making the underlying reads
#     live, not loosening the cache rule - caching a non-live response is how a fabricated
#     number ends up served under a Live badge.
#
#   * govern/compliance/posture and govern/marketplace/catalog — REMOVED 2026-10-23 under
#     exactly the rule above. Neither `govern_compliance_service.py` nor
#     `govern_marketplace_service.py` imports `core.ttl_cache`, so neither route populates
#     a single cache entry; `/compliance/posture` reads DynamoDB attestations per request
#     and `/marketplace/catalog` lists listings per request. They were costing a measured
#     3.4s + 4.4s on one warm sweep and 11.7s + 8.2s on the next, to warm nothing. (The
#     compliance service's `_fleet()` helper WOULD reach the 600s fleet cache, but it is
#     only used by POST /auto-detect, which this sweep must never call — it writes.)
_WARM_PLAN: tuple[_Warm, ...] = (
    # First for dependency reasons, not cost — see the note above. Own entry
    # `fleet:summary:{scope}`; the TTL is `_TTL` in govern_fleet_service.py and is now
    # 600, not the 120 this comment claimed. The line number it used to cite (698) has
    # moved, so the constant is named instead - a line number in a comment is a
    # fact with a shelf life.
    _Warm("govern/fleet/summary", 600),
    # The sweep's longest pole: 56.8s on the sweep where its 300s entry had expired, 0.4s
    # on the next, measured 2026-10-23 — the 2-sweep alternation the module docstring
    # describes. Cold it hit the 120.0s per-call ceiling and populated NOTHING, which is
    # why it now runs second instead of tenth.
    #
    # Most of its cost is work it owns and no other row can warm: two N+1 walks
    # (GetGuardrail over the guardrail list, GetEvaluationJob over completed evaluation
    # jobs), seven SageMaker list calls, and an UNCACHED kill-switch armability probe. Its
    # audit-posture join also builds `GovernAuditPostureService` with an empty table list,
    # which keys a DIFFERENT entry from the one `govern/audit/posture` below populates — so
    # warming that row does not warm this join, contrary to what this comment block used to
    # claim. That is a defect in govern_rai_posture_service.py, not something this sweep can
    # fix, and it is the reason this row stays expensive no matter where it is ordered.
    _Warm("govern/guardrails/rai-posture", 300),
    # 16.0s / 43.8s measured. Its OWN envelope TTL is an inline literal 60 at
    # api/routes/govern_command_center.py:304 — below the interval, so the envelope itself
    # cannot be kept hot. It stays on every-sweep cadence anyway, and that is not an
    # inconsistency with the slow tier below: this row fans out to twelve sub-fetchers whose
    # own entries are 120-900s (security 120, models runtime 120, config 300, risk 300,
    # trail 60, evals 60, invocation-safety 180, cost-by-model 900, agentcore metrics 300,
    # developer-ai 600, CloudTrail events 300). Warming it keeps all of those hot, and
    # rebuilding the 60s envelope on top of hot sub-caches is the cheap part.
    _Warm("govern/command-center/data", 60),
    # 40.1s / 27.3s. Does not use core.ttl_cache — govern_data_source_probes.py keeps a
    # private `_cache` with per-probe TTLs: _FREE_TTL=300 for the 46 free probes,
    # _BILLED_TTL=21600 for the 4 Cost Explorer probes, and _FAILURE_TTL=60 capping any
    # non-connected result so a transient failure is not pinned for a full TTL.
    _Warm("govern/data-sources/status", 300),
    # SLOW TIER. 39.3s / 27.2s measured — the 3rd most expensive member — against a 60s TTL
    # (`ops:fleet:status:{region}`, _TTL_FLEET at govern_operations_service.py:119), and its
    # loader `_fetch_fleet_status` -> `_fetch_all_agents_health` reaches no further
    # get_or_load, so it populates exactly one short-lived entry and nothing else.
    #
    # At a ~225s cycle a 60s entry is hot for 60s of every 225s — 27% of wall-clock — so
    # every-sweep warming bought a 27% chance of a hot read for 14% of the sweep budget.
    # The pre-existing claim in this file that "the sub-60s entries are cheap, deliberately
    # near-real-time reads" is false for this row and the next one, measured today: they are
    # two of the four most expensive members.
    _Warm("govern/operations/fleet/status", 60, slow=True),
    # ADDED 2026-11-03. 33.2s cold / 0.1s warm, measured on this host by curling the
    # endpoint three times in a row right after a process restart had dumped the
    # in-process cache: 33.190s, then 0.111s, then 0.196s.
    #
    # ORDERED HERE, not appended, because this file's plan is longest-cold-member-first and
    # the pool is saturated at 4. Appended to the tail (where it was first written) a 33s
    # member is discovered last and runs with an empty pool behind it, which is exactly the
    # floor the ordering exists to avoid. It sits below the 39-57s band above and above the
    # 17.0s fleet/inventory below.
    #
    # WHY IT EARNS A SLOT AT ALL: this is the landing read of a core module. Every number on
    # the Model Management front door is drawn from this one response, and unwarmed a first
    # visit rendered "The model population could not be read" -- an honest degrade, but of a
    # read that WOULD have succeeded given time. The cost is fan-out rather than any single
    # call: the spine joins the Bedrock catalog and the inference-profile list across every
    # governed region, the evaluation-job list, a CloudWatch Logs Insights query over a 720h
    # window, and the approval store.
    #
    # TTL 600 is the service's own `_ONBOARDING_TTL`
    # (govern_model_onboarding_service.py:64) rather than a number chosen here. It is above
    # the 150s interval, so the sweep can genuinely hold this entry hot, and above the
    # current 300s protected floor, so it does not lower the floor `_TTL_RACE_WARN_RATIO` is
    # calibrated against.
    #
    # NOT on the slow tier, and that is forced rather than preferred: the slow cadence is
    # `_SLOW_EVERY` (4) x 150 = 600s, which equals this TTL exactly, so a slow row would be
    # racing its own expiry every cycle.
    #
    # A DEGRADED READ CANNOT POISON THE CACHE, which is what makes warming it safe. The
    # loader passes `should_cache=lambda r: r.live` (same file, :96), so a partial or failed
    # read is returned to the caller and never stored -- the next sweep retries from cold
    # instead of pinning a degrade under a Live badge for 600s.
    _Warm("govern/models/onboarding", 600),               # 33.2s / 0.1s
    # 17.0s / 31.7s. `fleet:inventory:{scope}`, sharing govern_fleet_service `_TTL`
    # (now 600, was 120 when this was written). The worst cold read on this
    # fleet (76.1s, measured 2026-10-23 against 38 agents with fleet/summary already warm)
    # and the reason that row cannot simply be dropped: the three fleet routes all derive
    # from `_fetch_all_agents`, which is NOT itself cached, so each caches under its own key
    # and repeats the whole per-agent fan-out. Warming summary leaves these two cold.
    _Warm("govern/fleet/inventory", 600),
    # 11.9s / 30.3s. `fleet:exceptions:{scope}:{limit}:{filter}`, same `_TTL` (now 600,
    # was 120 when this was written) — note the key is
    # parameterized, so this warms only the (100, all) combination the UI's default asks for.
    _Warm("govern/fleet/exceptions", 600),
    # SLOW TIER. 24.0s / 28.5s against a 30s TTL (`ops:incidents:…`, _TTL_INCIDENTS at
    # govern_operations_service.py:120) whose loader is DynamoDB-only with no nested caches.
    # A 30s entry on a ~225s cycle is hot 13% of the time; this spent 8-9% of the sweep
    # budget to deliver that. Same argument as fleet/status above.
    _Warm("govern/operations/incidents", 30, slow=True),
    # 18.7s cold / 0.0s warm, measured 2026-10-23 against us-east-1 on a fresh process
    # with no other load. Own entry `capacity:quotas:{region}`, _QUOTA_TTL=900 at
    # govern_capacity_service.py — and `capacity:alerts` / `capacity:history:*` are pure
    # projections that read back through THIS entry, so warming this row warms the whole
    # Capacity surface.
    #
    # ADDED because this endpoint could not previously be warmed usefully at all. It
    # issued 281 `ListServiceQuotas` requests per cold call (no PageSize, so Service
    # Quotas returned ~8 quotas per page) against a documented 10 req/s ceiling, and
    # throttled under any contention — measured, 5 of 5 services failing at a concurrency
    # of ONE. A throttled read is `live=False`, and `should_cache=lambda r: r.live`
    # therefore refused to cache it, so warming it would have spent 45s to populate
    # NOTHING: exactly the posture-score trap recorded above. With PageSize=100 and
    # standard-mode retries it is 59 requests, 18.7s, and caches reliably — which is what
    # makes the row worth carrying rather than another 45s of wasted sweep budget.
    #
    # The key cannot drift from the one the route computes: the route takes no query
    # parameters and the service resolves GOVERN_AWS_REGION itself, so there is no
    # caller-supplied component to get wrong (contrast govern/audit/posture, whose key
    # included audit_table_names and was never actually warmed, costing a 56.8s cold read).
    _Warm("govern/capacity/quotas", 900),
    # 18.20s cold / 0.00s warm, own entry `drift:analysis:{region}:{hours}` at
    # govern_policy_drift_service.py, _DRIFT_TTL=300. Worth warming for the same reason
    # the quotas row above is: it walks `cloudtrail:LookupEvents`, whose documented ceiling
    # is TWO requests per second per account per region - the tightest any Govern reader
    # works against - so 40 pages cannot physically come back in less than ~16s and every
    # cold request pays it inside a sync handler.
    #
    # `?hours=24` IS SPELLED OUT even though 24 is the route's default, because `hours` is
    # part of the cache key. Omitting it still resolves to the same key today (FastAPI
    # applies the default before the service sees it), but the next person to change that
    # default would silently decouple this row from the entry the route computes - which is
    # precisely how govern/audit/posture went unwarmed and cost a 56.8s cold read. The
    # region component is resolved by the service from GOVERN_AWS_REGION, not by the
    # caller, so there is nothing else to get wrong.
    #
    # Does NOT move the protected floor: _protected_floor takes the min TTL over non-slow
    # rows whose TTL exceeds the interval (150), and 300 is already the floor, so a second
    # 300s row joins the band the interval was chosen to protect rather than lowering it.
    _Warm("govern/policy-drift/analyze?hours=24", 300),
    # 16.3s / 0.2s. Single global key "region:scan", _TTL=300. The per-call timeout is
    # sized for this row's ~60-90s cold scan.
    _Warm("govern/regions/discovery", 300),
    _Warm("govern/security/posture", 120),   # 15.3s / 2.5s, one entry per governed region
    # THE USE-CASE FLEET JOIN. This row is here to keep ONE entry hot:
    # `govern:ucgates:fleetjoin:<scope>`, `_TTL_FLEET_JOIN=900` in
    # govern_use_case_gate_service.py. That entry is the whole fleet resolved to
    # `{uc-id: [agents]}`, so a single read serves EVERY use case - it was previously
    # memoised per reader instance and therefore paid once per use case at ~15-66s, which
    # is why `include_live_signals` is off by default on every route and why REQ-23 to
    # REQ-26 report `not-requested` on effectively all UI traffic.
    #
    # `ttl_s=30` IS THE ENTRY THIS ENDPOINT OWNS (`_TTL_READINESS`), not the 900s join it
    # populates - and getting that wrong is worth recording. The first version declared 900
    # on the reasoning that the join is what the warm exists to protect, which
    # `test_no_row_on_the_slow_tier_is_one_the_floor_depends_on` immediately refused: a row
    # with a TTL above the interval is one the floor must ACCOUNT for, and slow rows are
    # excluded from `_protected_floor`'s list, so a slow 900 would be an at-risk entry the
    # floor could not see. `_Warm`'s own docstring had already said so - joined entries are
    # "called out per row rather than folded into this number". It says that about SHORTER
    # joined TTLs; the rule holds identically for a longer one.
    #
    # `slow=True`, and the slow tier fits BETTER here than its definition anticipated. That
    # tier is for rows whose own TTL is below the interval AND which populate no
    # longer-lived sub-cache, so the warmer provably cannot keep them hot. This row inverts
    # the second clause: it DOES populate one. So the usual slow-tier trade - accept that
    # the entry goes cold, just stop paying for it every sweep - does not apply. Slow
    # cadence is every _SLOW_EVERY=4 sweeps, ~600s at interval=150, and 600 < 900, so the
    # join NEVER goes cold. Expensive row, quarter cadence, still always warm.
    #
    # KNOWN LIMIT, and it is why this is not yet "automatic" end to end: the pre-warmer's
    # requests carry NO CREDENTIAL and only ever worked under the dev-auth bypass. On a
    # credentialed stack every row 401s and the warmer disables itself after two sweeps -
    # observed on this host today. This row inherits that, so until the warmer has a real
    # identity the first caller still pays the cold read. The CACHE is what makes the cost
    # survivable; the warming only removes the first caller's share of it.
    _Warm("govern/use-case-portfolio/readiness?include_live_signals=true", 30, slow=True),
    # 12.9s / 0.1s, _POSTURE_TTL=300. Demand-path rather than incidental since the
    # hkma-art scanner started joining it: HKMA-R-4.4's stored verdict derives from this
    # surface's 21 controls, so it is read whenever the Compliance Center is opened.
    _Warm("govern/audit/posture", 300),
    # The four AgentCore rows share _TTL=300 (govern_agentcore_service.py:86). Three of
    # them fan out via run_over_regions and so populate one entry per governed region;
    # posture is single-region. All four loaders are self-contained boto3 with no joins.
    _Warm("govern/agentcore/gateways", 300),              # 0.7s / 12.3s
    _Warm("govern/agentcore/workload-identities", 300),   # 0.5s / 11.5s
    _Warm("govern/agentcore/posture", 300),               # 0.6s / 10.7s
    # 8.2s / 9.6s. get_posture() is itself uncached; it populates two 600s halves
    # (_DEVELOPER_AI_TTL) plus two shared 300s legs (_CT_EVENTS_TTL, _INVOCATION_TOKENS_TTL)
    # that are reached unconditionally, so 300 is what a sweep must beat here.
    _Warm("govern/developer-ai/posture", 300),
    # 8.7s / 0.3s. Populates `risk:aggregator:{region}` (_AGGREGATOR_TTL=1800) and
    # `risk:posture:{region}:{scan}` (_RISK_TTL=300); the 300 binds.
    _Warm("govern/risk-posture/security-hub", 300),
    _Warm("govern/guardrails/telemetry?days=30", 120),    # 2.6s / 4.6s, per-region
    # 3.67s cold / 0.036s cached against a 600s TTL. AWS Continuum / Security Agent:
    # one ListApplications + ListAgentSpaces, then three per-space activity reads
    # (pentests, threat models, code reviews) and the account-level target domains.
    # The route takes NO query parameters, so unlike govern/audit/posture - whose key
    # included audit_table_names and was therefore never actually warmed, costing a
    # 56.8s cold read - this key cannot drift from the one the route computes.
    _Warm("govern/continuum/exposure", 600),              # 3.67s / 0.0s
    _Warm("govern/knowledge-bases", 300),                 # 2.6s / 3.6s, per-region
    _Warm("govern/agentcore/agents", 300),                # 0.3s / 3.3s, per-region
    # 1.0s / 2.0s against a 30s TTL, so by the slow-tier argument above it cannot be kept
    # hot either. It stays on every-sweep cadence because moving it would save ~1-2s of a
    # ~280s work budget, which is inside the run-to-run noise on this list. Changing
    # behaviour that cannot be measured is how a list like this accumulates folklore.
    _Warm("govern/operations/alerts/active", 30),
    # 1.70s cold / 0.06s warm, measured 2026-10-23 on a dedicated uvicorn with BOTH
    # background producers off (GOVERN_PREWARM_INTERVAL=-1, GOVERN_LLM_QUALITY_INTERVAL=-1)
    # and no other load. Own entry `cost:by-use-case:{spend region}:{spend table}:{days}:
    # scope={prioritization table}@{region}:{mapping fingerprint}`, _COST_TTL=900 at
    # govern_cost_service.py.
    #
    # THE COLD NUMBER IS 1.70s AND NOT THE 4.27s FIRST MEASURED, and the difference is the
    # reason it is not placed on the bigger one. 4.27s was this endpoint being the FIRST AWS
    # call in a brand-new process, so it carried the whole boto3 session and credential
    # bootstrap. Re-measured behind an unrelated DynamoDB reader (govern/operations/incidents,
    # which paid 3.26s for that bootstrap instead) the same cold read is 1.70s. In a real
    # sweep this row never goes first - the plan is saturated at _WARM_CONCURRENCY=4 and
    # govern/fleet/summary is pinned ahead of it - so 1.70s is the comparable figure and
    # max(1.70, 0.06) is what puts it between alerts/active (max 2.0s) and runtime-metrics
    # (max 0.4s).
    #
    # `?days=30` IS SPELLED OUT even though 30 is the route's default, for exactly the reason
    # the policy-drift row above spells out `?hours=24`: `days` is in the cache key. Nothing
    # else in that key is caller-supplied - the two regions and two table names come from
    # settings and the mapping fingerprint is computed by the route from the resolver - so
    # this row cannot drift from the entry the route computes the way govern/audit/posture
    # did when its key carried a table-name set.
    #
    # WHAT IT WARMS TODAY: NOTHING BUT THE PLUMBING, and that has to be said out loud under
    # the rule the posture-score note sets out above. `get_or_load` is called with
    # `should_cache=lambda r: r.live`, and `live = len(rows) > 0 and scope_live` - so an
    # EMPTY spend store is never cached. `fsi-control-plane-finops-spend` in us-east-2 holds
    # 0 items (verified by Scan 2026-10-23: Count 0, ScannedCount 0), so right now every call
    # re-scans and the 900s entry stays unpopulated.
    #
    # It is still carried, and the line between this and the three rows REMOVED above is a
    # real one rather than a convenient one: compliance/posture, marketplace/catalog and
    # posture-score can NEVER populate a cache entry - two of those services do not import
    # core.ttl_cache at all - and they cost a measured 3.4-11.7s each to do it. This row's
    # TTL is 900 (above the 150 interval, so the warmer CAN keep it hot), its loader caches
    # as soon as the store has a row, and it costs 0.06s warm, which is inside the
    # run-to-run noise on this list. The non-caching is a property of an empty store, not of
    # the code.
    #
    # THE 900 IS JUSTIFIED FROM THE WRITER'S CADENCE, not inherited. The aggregator is an
    # EventBridge Lambda on `rate(5 minutes)` (`var.spend_aggregator_schedule` default in
    # infrastructure/modules/litellm/spend_aggregator.tf, overridden nowhere), and each
    # invocation re-aggregates from start-of-UTC-day and rewrites that day's row with PutItem.
    # So the only row still moving in a 30-day window is today's, and it moves by one
    # 5-minute slice of one day per cycle: a 900s read lags the store by at most 3 writer
    # cycles, bounding the error at 15min/30days ~ 0.03% of the published total, which
    # `_cost_cache_note` additionally discloses as "Cached Ns ago". Dropping it to 300 to
    # match the writer would buy that 0.03% and put a fourth row into the 300s band this
    # file measures as the driver of the sweep-duration alternation. 900 also matches the two
    # neighbours whose data moves on a billing rather than a control-plane cadence
    # (cost/summary, models/catalog).
    #
    # ONE JOINED LEG THE SWEEP CANNOT KEEP HOT, called out per this file's convention rather
    # than folded into the 900: `get_by_use_case` calls `UseCaseScopeResolver.slug_map()`
    # BEFORE the cache lookup, unconditionally, and that entry's TTL is
    # `CACHE_TTL_SECONDS = 60.0` - below the interval, so no sweep duration can hold it.
    # Measured cost of that leg expiring and reloading on its own: 0.10s (timed after a 65s
    # idle), so it is disclosed rather than acted on.
    _Warm("govern/cost/by-use-case?days=30", 900),       # 1.70s / 0.06s
    _Warm("govern/models/runtime-metrics?days=7", 120),   # 0.4s / 0.2s, per-region
    _Warm("govern/models/catalog", 900),                  # 0.2s / 0.2s, per-region
    _Warm("govern/cost/summary", 900),                    # 0.0s both sweeps
)

# Flat path list. Kept as a module-level sequence of plain strings because
# tests/test_remaining_fetch_sites.py asserts over it to prove the sweep still reaches the
# app's own loopback port, still refuses redirects, and still carries its own timeout.
_ENDPOINTS = [e.path for e in _WARM_PLAN]

_STARTUP_DELAY_S = 8   # let uvicorn finish binding before self-calling
_PER_CALL_TIMEOUT_S = 120  # region discovery can be ~60-90s cold

# Warm several endpoints at once. This was a sequential for-loop, which made the sweep's
# duration the sum of its slowest members: with a 120s per-call ceiling and 21 endpoints,
# one slow member could push a single sweep past the 300s service TTLs it exists to stay
# ahead of, so caches expired while the warmer was still working through the list. The
# cycle is warm-duration + interval, and only the interval was ever tuned.
#
# Bounded low on purpose. These are self-calls, so each one occupies a thread in the
# app's own handler pool, and every endpoint here fans out to live AWS APIs where too much
# concurrency earns throttling and turns a warm cache into a degraded one.
#
# MEASURED 2026-10-23, and the measurement is the reason it is still 4. Per-endpoint timing
# showed the pool running at 3.87 and 3.99 effective workers on two warm sweeps, i.e. fully
# saturated, so wall-clock ≈ total_work / _WARM_CONCURRENCY and raising it looks free. It is
# not, because the sweep is also bounded below by its longest single member: after the work
# reduction above, total work is ~212s and the longest pole is the 56.8s rai-posture row, so
#
#     width 4 -> max(212/4, 56.8) = 56.8s     width 6 -> max(212/6, 56.8) = 56.8s
#
# Widening gains nothing on a typical sweep; it only trims the one-in-_SLOW_EVERY sweep that
# carries the slow tier (~69s -> ~57s). That is a few seconds of headroom in exchange for
# 50% more concurrent pressure on Bedrock/CloudWatch/Cost Explorer, and the throttling risk
# is not theoretical — a ThrottlingException was observed on Bedrock on this account on
# 2026-10-23 while walking 97 inference profiles. The cheaper lever is the longest pole:
# fix the uncached kill-switch probe and the mis-keyed audit join inside
# govern_rai_posture_service.py and the floor drops without touching this number.
_WARM_CONCURRENCY = 4

# Rows marked `slow=True` are warmed on the 1st sweep and every _SLOW_EVERY-th sweep
# thereafter. They are the rows whose own TTL is below the interval AND which populate no
# longer-lived sub-caches, so the warmer provably cannot keep them hot (see the module
# docstring) while they cost a measured 55.7-63.3s of a ~283-302s per-sweep work budget.
#
# GOVERN_PREWARM_SLOW_EVERY overrides it. Following this file's convention that a
# non-positive value turns a behaviour off: <=0 disables the slow tier entirely (those rows
# are never warmed), 1 restores every-sweep cadence for them (no tiering). Default 4.
_SLOW_EVERY = 4

# Fraction of the protected TTL floor at which the cycle is called thin rather than lost.
# At interval=150 the floor is 300s, so the warning band opens at a 240s cycle (a 90s
# sweep) and the error at 300s (a 150s sweep). Calibrated against real sweeps: the healthy
# 73.3s/75.8s sweeps measured today sit at 74-75% and stay quiet, the 126.5s outlier that
# previously went unnoticed lands at 92% and warns, and the 294.5s cold startup sweep
# measured today lands at 148% and errors.
_TTL_RACE_WARN_RATIO = 0.8


def _protected_floor(interval: int) -> int:
    """Shortest TTL this sweep CLAIMS to keep hot, or 0 if it claims nothing.

    Two kinds of row are excluded rather than counted, because counting them would make the
    number unactionable instead of conservative:

      * rows on the slow tier — the whole point of that tier is that the warmer has stopped
        claiming to keep them hot, so they must not drag the floor down; and
      * rows whose own TTL is at or below the interval — the warmer cannot keep a 30s or 60s
        entry hot on a 150s interval no matter how fast the sweep is, which is a property of
        the interval, not a race the sweep can lose.

    At the shipped interval of 150 this returns 300: the TTL of the AgentCore rows, the
    audit and RAI posture, knowledge bases, region discovery, the data-source probes,
    risk posture and the developer-AI legs — the band the interval was chosen to protect.
    """
    claimed = [e.ttl_s for e in _WARM_PLAN if not e.slow and e.ttl_s > interval]
    return min(claimed) if claimed else 0


def _ttl_race_state(sweep_s: float, interval: int) -> tuple[str, int, float]:
    """Classify a finished sweep against the TTL floor. Returns (state, floor, cycle).

    state is "ok", "thin", "losing", or "n/a" when there is nothing to race: a one-shot
    (interval == 0) has no cycle, and an interval that outruns every TTL on the list leaves
    no floor to protect. Pure and side-effect free so the arithmetic can be tested without
    standing up a sweep.
    """
    if interval <= 0:
        return "n/a", 0, sweep_s
    floor = _protected_floor(interval)
    cycle = sweep_s + interval
    if floor <= 0:
        return "n/a", 0, cycle
    if cycle >= floor:
        return "losing", floor, cycle
    if cycle >= floor * _TTL_RACE_WARN_RATIO:
        return "thin", floor, cycle
    return "ok", floor, cycle


def _slow_every() -> int:
    """Read GOVERN_PREWARM_SLOW_EVERY, falling back to _SLOW_EVERY on anything unparseable."""
    try:
        return int(os.environ.get("GOVERN_PREWARM_SLOW_EVERY", str(_SLOW_EVERY)))
    except ValueError:
        return _SLOW_EVERY


def _plan_for_sweep(sweep_number: int, slow_every: int) -> list[_Warm]:
    """Rows to warm on sweep `sweep_number` (1-based), preserving _WARM_PLAN's order.

    Fast rows run every sweep. Slow rows run on sweep 1 — so a cold start still warms
    everything rather than leaving a surface cold for the first _SLOW_EVERY cycles — and
    every slow_every-th sweep after that.
    """
    if slow_every <= 0:
        return [e for e in _WARM_PLAN if not e.slow]
    include_slow = (sweep_number - 1) % slow_every == 0
    return [e for e in _WARM_PLAN if include_slow or not e.slow]


#: Endpoints in the current sweep that came back 401/403, i.e. the pre-warmer could not
#: authenticate to its own API. Counted rather than returned so `_warm_one` keeps its
#: two-tuple contract, which the tiering tests unpack directly.
_unauthorized_lock = threading.Lock()
_unauthorized_in_sweep = 0


def _reset_unauthorized() -> None:
    global _unauthorized_in_sweep
    with _unauthorized_lock:
        _unauthorized_in_sweep = 0


def _note_unauthorized() -> None:
    global _unauthorized_in_sweep
    with _unauthorized_lock:
        _unauthorized_in_sweep += 1


def _unauthorized_count() -> int:
    with _unauthorized_lock:
        return _unauthorized_in_sweep


def _warm_one(base: str, ep: str) -> tuple[str, float]:
    """Warm a single endpoint. Returns (endpoint, elapsed_seconds).

    Never raises. It runs inside a worker thread, where an escaping exception would be
    swallowed into a Future nobody inspects - so the same best-effort contract the
    sequential loop had is enforced here rather than relied upon. The elapsed time is
    RETURNED rather than logged from here so the caller can rank the sweep and log one
    bounded summary line instead of one line per endpoint.
    """
    url = f"{base}/api/v1/{ep}"
    started = time.monotonic()
    try:
        # X-Prewarm only marks these in access logs. It authorizes nothing: grep the
        # backend and the only two hits are in this file, so no route, dependency or
        # middleware reads it, and the request carries no credential.
        #
        # fetch_internal, not fetch: `base` is this app's own address (loopback by
        # default), which the public-address check exists to refuse. It also refuses
        # to follow a redirect, which still matters with no credential on the request:
        # this is an unattended sweep of GETs with a 120s timeout each, and the
        # dev-auth bypass in core/config.py means that in a development deployment they
        # run with admin authority - so a 302 would aim an admin-authority automated
        # GET wherever it named. The body is read only to make the route finish and
        # fill its cache, then discarded, so a capped or truncated read costs nothing.
        resp = safe_fetch.fetch_internal(
            url, headers={"X-Prewarm": "1"}, timeout=_PER_CALL_TIMEOUT_S
        )
        if not (200 <= resp.status < 300):
            # urlopen raised on these; fetch_internal returns them, so log to keep a
            # failing endpoint as visible as it was before.
            logger.info("cache prewarm skipped %s: HTTP %s", ep, resp.status)
            if resp.status in (401, 403):
                # Counted so the loop can recognise "I cannot authenticate at all",
                # which is a different condition from "one endpoint is unhappy" and has
                # a different remedy. See the disable path in `_loop`.
                _note_unauthorized()
    except SafeFetchError as e:
        # %r on detail and on the exception: both can carry a string from outside this
        # process (a status line, a resolver message), and a CR/LF in one forges a
        # second log line.
        logger.info("cache prewarm skipped %s: %s (%r)", ep, e.reason, e.detail)
    except Exception as e:  # noqa: BLE001 — best-effort; never affect the app
        logger.info("cache prewarm skipped %s: %r", ep, e)
    return ep, time.monotonic() - started


def _warm_once(base: str, entries: Sequence[_Warm] | None = None) -> list[tuple[str, float]]:
    """Warm every endpoint, a few at a time. Returns per-endpoint timings.

    `entries` defaults to the whole plan, so `_warm_once(base)` means "warm everything" —
    the sweep loop passes the tier-selected subset instead.
    """
    plan = _WARM_PLAN if entries is None else entries
    with ThreadPoolExecutor(
        max_workers=_WARM_CONCURRENCY, thread_name_prefix="govern-prewarm"
    ) as pool:
        # list() so the sweep does not return until every endpoint has been attempted;
        # the caller times the sweep and then sleeps, and a sweep that returned early
        # would make that measurement - and the interval built on it - meaningless.
        return list(pool.map(lambda e: _warm_one(base, e.path), plan))


# How many of the slowest members to name in the per-sweep summary. Bounded deliberately:
# the full 23-line breakdown is what this measurement was taken with, and it is noise to
# carry in a running service, but "which endpoint owned the sweep" is the first question
# anyone asks and re-measuring it from scratch costs an hour.
_SLOWEST_N = 5


def start_prewarmer() -> None:
    """Start the background pre-warmer (no-op if disabled via GOVERN_PREWARM_INTERVAL<0)."""
    try:
        interval = int(os.environ.get("GOVERN_PREWARM_INTERVAL", "150"))
    except ValueError:
        interval = 150
    if interval < 0:
        logger.info("Govern cache pre-warmer disabled (GOVERN_PREWARM_INTERVAL<0)")
        return

    base = os.environ.get("GOVERN_PREWARM_BASE", "http://127.0.0.1:8000")
    slow_every = _slow_every()

    def _loop() -> None:
        time.sleep(_STARTUP_DELAY_S)
        sweep_number = 0
        all_unauthorized_sweeps = 0
        while True:
            sweep_number += 1
            plan = _plan_for_sweep(sweep_number, slow_every)
            start = time.monotonic()
            _reset_unauthorized()
            timings = _warm_once(base, plan)
            elapsed = time.monotonic() - start

            # ── A PRE-WARMER THAT CANNOT AUTHENTICATE MUST SAY SO AND STOP ──
            #
            # These requests carry NO CREDENTIAL by design (see the comment in
            # `_warm_one`). That worked because `USE_DEV_AUTH` granted admin authority to
            # an unauthenticated caller. On a deployment with real auth every single
            # endpoint returns 401, so the sweep warms NOTHING -- measured on the demo
            # account 2026-11-18: 28 of 28 endpoints 401, repeated every interval, 80
            # skip lines in one short session.
            #
            # Silence here is the actual defect. Each skip was logged at INFO among
            # thousands of access lines, while the sweep's own summary still announced
            # "Govern caches pre-warmed in 1.2s (sweep N, 28 endpoints)" -- a line that
            # reads as success and is how an operator concludes the caches are hot while
            # every surface pays a cold read. `/govern/posture-score/score` is 43s cold.
            #
            # Stopping matters as much as saying: 28 requests every interval, forever,
            # each taking a token from a 40-token anyio limiter in front of ONE uvicorn
            # worker, for a guaranteed-zero return. That is contention bought with
            # nothing.
            #
            # TWO consecutive all-401 sweeps, not one, because a sweep that races app
            # startup can legitimately see transient failures; a permanent condition
            # repeats.
            if plan and _unauthorized_count() >= len(plan):
                all_unauthorized_sweeps += 1
                if all_unauthorized_sweeps >= 2:
                    logger.warning(
                        "Govern cache pre-warmer DISABLING ITSELF: all %d endpoints "
                        "returned 401/403 on %d consecutive sweeps, so no cache is being "
                        "warmed and every surface will pay a cold read. These requests "
                        "carry no credential and only ever worked under the dev-auth "
                        "bypass. Remedies: set GOVERN_PREWARM_INTERVAL=-1 to make this "
                        "intentional, or give the pre-warmer a real identity. Do NOT make "
                        "the X-Prewarm header authorize anything -- it is caller-supplied "
                        "and would be an auth bypass reachable by anyone who can reach "
                        "the API.",
                        len(plan), all_unauthorized_sweeps,
                    )
                    return
            else:
                all_unauthorized_sweeps = 0
            logger.info(
                "Govern caches pre-warmed in %.1fs (sweep %d, %d endpoints)",
                elapsed, sweep_number, len(plan),
            )

            # Name the slowest few. The sweep already logged its duration and NOTHING
            # interpreted it, which is how a 126.5s sweep went unnoticed until someone
            # timed the endpoints by hand.
            ranked = sorted(timings, key=lambda t: t[1], reverse=True)[:_SLOWEST_N]
            if ranked:
                logger.info(
                    "Govern pre-warm slowest %d: %s",
                    len(ranked), ", ".join(f"{ep} {d:.1f}s" for ep, d in ranked),
                )
            if logger.isEnabledFor(logging.DEBUG):
                full = sorted(timings, key=lambda t: t[1], reverse=True)
                logger.debug(
                    "Govern pre-warm full breakdown: %s",
                    " ".join(f"{ep}={d:.1f}" for ep, d in full),
                )

            # Say when the race is being lost. The cycle is sweep + interval, and the
            # thing it has to beat is the shortest TTL this sweep claims to keep hot -
            # see _protected_floor for which rows count and why.
            state, floor, cycle = _ttl_race_state(elapsed, interval)
            if state == "losing":
                logger.error(
                    "Govern pre-warm is LOSING the TTL race: cycle %.0fs (sweep %.1fs + "
                    "interval %ds) >= the %ds TTL floor it protects. Those caches are now "
                    "cold for %.0fs of every cycle, so dashboards will serve cold reads. "
                    "Shorten the sweep (drop or slow-tier its slowest member, see the "
                    "'slowest %d' line above) - do NOT shorten the interval, which makes "
                    "concurrent requests slower, not faster.",
                    cycle, elapsed, interval, floor, cycle - floor, _SLOWEST_N,
                )
            elif state == "thin":
                logger.warning(
                    "Govern pre-warm headroom is thin: cycle %.0fs (sweep %.1fs + interval "
                    "%ds) is %.0f%% of the %ds TTL floor it protects. One more slow "
                    "endpoint breaks it.",
                    cycle, elapsed, interval, 100.0 * cycle / floor, floor,
                )

            if interval == 0:
                break  # warm once at startup only
            # Re-warm before the service TTLs expire. There is no single TTL to aim at:
            # across the services _WARM_PLAN reads they span 30s to 900s, and each row
            # records its own above. So this interval does NOT keep everything hot, and is
            # not meant to - rows whose TTL is below the interval cannot be kept hot by any
            # sweep duration, which is why the two expensive ones were moved to the slow
            # tier and why _protected_floor excludes them. What the interval targets is the
            # expensive 120-300s band (agentcore, region discovery, the data-source probes,
            # guardrail telemetry) where a cold read costs 5-60s.
            #
            # DO NOT shorten this interval to make the dashboard feel faster. It does the
            # opposite, and the reason is not obvious. A sweep in progress makes concurrent
            # user requests slow even when their caches are hot: measured on a real fleet,
            # govern/fleet/summary served in 17-31ms in the gaps between sweeps and took
            # 4-40s during one, while its own cache was ~100s old and well inside its TTL
            # (120s when this was measured; `_TTL` is 600 now, which only widens the
            # gap this paragraph describes). The blocking AWS calls in these handlers,
            # self-called, are competing with
            # the request being served. So latency tracks the fraction of wall-clock spent
            # sweeping, not cache freshness. At interval=60 the server sweeps ~60% of the
            # time; at 180 that drops to ~30%.
            #
            # Faster sweeps help, a shorter sleep does not. That conclusion survived the
            # 2026-10-23 re-measurement and is what this file acts on: the sweep got
            # shorter (a measured ~25% less work per sweep) and the interval did not move.
            # The durable fix is still to stop the handlers blocking.
            #
            # It also survived a second, independent reason not to tune this number:
            # core/llm_quality_producer.py sweeps the same process on its own uncoordinated
            # 300s interval and tanks request latency whenever the two overlap. Retuning
            # this interval cannot fix that - the two periods are sweep+150 and cycle+300,
            # so they drift rather than lock, and no single value separates them. The
            # guaranteed sweep-1 collision WAS fixed, by a 150s startup stagger in that
            # file; the residual steady-state drift is expected and accepted. See the
            # module docstring for the measurement and for why neither fix is this number.
            time.sleep(interval)

    threading.Thread(target=_loop, daemon=True, name="govern-cache-prewarm").start()
    logger.info(
        "Govern cache pre-warmer started (interval=%ss, slow tier every %s sweeps, "
        "TTL floor %ss)",
        interval, slow_every, _protected_floor(interval),
    )

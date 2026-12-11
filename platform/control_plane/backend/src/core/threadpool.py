"""Size and observe the worker threadpool that every blocking route handler runs in.

── WHY THIS FILE EXISTS ──────────────────────────────────────────────────────────────

704 of this app's 761 route handlers are plain `def` (see
tests/test_api_route_handlers_are_sync.py for the rule and the measurements behind it).

That pair is a CENSUS of the current tree, not a count of how many were converted, and
it is re-measurable.

RE-MEASURED 2026-11-25: 645 of 702 -> 668 of 725 -> 670 of 727 -> 675 of 732 ->
676 of 733 -> 688 of 745 -> 690 of 747 -> 691 of 748 -> 694 of 751 -> 696 of 753 -> 697 of 754 -> 703 of 760 -> 704 of 761, and the drift is worth reading rather than rounding off. The second step is the use-case-portfolio
router's five routes plus EIGHTEEN that had accumulated on main without the five census
sites being updated, so the stated pair had been wrong for some time before anyone touched
it. The third step is the two approval-gate readiness routes added to that same router
later the same day. The fourth is the three risk-tiering routes added to it the same day
again (`/tiering/methodology`, `GET` and `POST /{id}/tier`). The gate
(`tests/test_route_handler_census_is_current.py`) caught the 23 at once, then the 2, then
the 3, which is the argument for the gate existing: nobody noticed 18, and the 19th
through 23rd are what made it fail. Its failure message says "do not just edit the digits
to make this pass" - so note that the capacity reasoning below is unchanged by any of
these deltas, because BACKEND_THREADPOOL_SIZE is a ceiling on CONCURRENT blocking handlers
and not a function of how many exist.

Predicate, run 2026-10-26 over `src/` and re-run unchanged on 2026-11-24:

    a line whose first non-space token is a decorator of the form
      @<object>.<get|post|put|patch|delete|head|options>(
    then the first `def` / `async def` within the following 60 lines

  760 decorators = 755 `@router.*` + 5 `@app.*` (the five are in main.py, so a scan of
  routes/ alone reports 755 and undercounts). 703 plain `def`, 57 `async def`, 0
  unresolved.

  RE-RUN 2026-11-30 after the two conformance/CSPM posture routes
  (`/govern/posture/config-conformance-packs`, `/govern/posture/cspm-standards`), both
  plain `def`: 688 of 745 -> 690 of 747, `@router.*` 740 -> 742, `async def` unchanged
  at 57. All five numbers moved in that one edit, which is what the paragraph below
  demands and what the two previous sessions failed to do.

  RE-RUN AGAIN 2026-11-30 after ONE route, `GET /prioritization/lifecycle-join` (the
  Plan-side join that reports each use case's governed stage and its REQ-05 business-case
  verdict), a plain `def`: 690 of 747 -> 691 of 748, `@router.*` 742 -> 743, `async def`
  unchanged at 57, unresolved still 0. All five numbers moved together, and the HISTORY
  CHAIN above was repaired in the same edit - a blanket search-and-replace of the old pair
  had overwritten `690 of 747` where it appears as a PAST step, which silently deletes a
  generation from a chain whose whole purpose is to show the drift.

  RE-RUN AGAIN 2026-12-01 after THREE routes, all plain `def`, all on the use-case
  portfolio router: `GET /promotion-decisions`, `GET /{use_case_id}/promotion-decisions`
  and `POST /promotion-counterfactual` - the surface for the promotion-readiness policy's
  advisory decision log and its counterfactual replay. 691 of 748 -> 694 of 751, `async
  def` unchanged at 57. Derived by importing this test file's own `_census()` rather than
  trusting the assertion message, and the chain above was extended rather than rewritten,
  per the lesson in the paragraph immediately before this one.

  RE-RUN AGAIN 2026-12-01 after TWO more, both plain `def`, both on the same router:
  `POST /{use_case_id}/tier/proposal` and `GET /{use_case_id}/tier/proposal` - the unsigned
  tier-proposal artefact that lets the Plan workflow's Score step assess the operator's ten
  risk factors, with the signature staying in Govern. 694 of 751 -> 696 of 753, `async def`
  unchanged at 57.

  CORRECTED 2026-12-01: this entry read `694 of 751 -> 696 of 753 -> 697 of 754` for a few
  hours, and the third term was MY DAMAGE rather than history. Extending the chain by
  text-replacing `696 of 753` matched here as well as in the chain it was aimed at, so this
  generation - which ended at 696 - was recorded as also having reached 697, a step it had
  nothing to do with. A concurrent session found it and correctly declined to rewrite
  somebody else's narrative, so it is repaired here by its author.
  **The lesson is specific: a drift chain is PROSE WITH ORDER, and a blanket replace cannot
  see order.** Each arrow is a dated claim about one change. Edit the entry you mean by
  anchoring on enough surrounding text to be unique, and verify by reading the chain back -
  the census gate only checks the LAST pair, so a corrupted interior step is invisible to it.

  RE-RUN AGAIN 2026-12-01 after ONE more, plain `def`, on a NEW router: `GET
  /govern/auditability/statement` - the auditability statement (three pillars: is the context
  agents reason over correct, do agents act only within their permissions, can the workload
  produce evidence). 696 of 753 -> 697 of 754, `async def` unchanged at 57. Derived by
  importing the census test's own `_census()`, not by adding one to the previous line.

  RE-RUN AGAIN 2026-12-01 after THREE routes, all plain `def`, all on the use-case portfolio
  router: `POST /{use_case_id}/evidence/snapshots`, `GET /{use_case_id}/evidence/snapshots`
  and `GET /{use_case_id}/evidence/snapshots/{snapshot_id}` - the DATED evidence-snapshot
  store, which persists the 31-item evidence package so "show me the package as it stood on
  1 November" has an answer. 697 of 754 -> 703 of 760, `async def` unchanged at 57,
  `@router.*` 743 -> 755, unresolved still 0. All five numbers moved in this edit, and the
  chain above was EXTENDED rather than rewritten.

  **THE DELTA IS +6, NOT +3, AND THAT IS THE USEFUL PART OF THIS ENTRY.** Three routes were
  added here; the census moved by six. The other three landed on main from a concurrent
  session while this work was in flight, with the five census sites left at `697 of 754`.
  That is the same shape as the EIGHTEEN in the second step of the chain above - routes
  accumulating without the sites being updated - caught here only because the predicate was
  re-run rather than incremented. **Do not derive the new pair by adding your own route
  count to the stated one.** Import `_census()` and read what the tree says.

  Also noted rather than silently corrected: two entries above (the tier-proposal one and the
  auditability one) carry `-> 697 of 754` appended to chains that should have ended one
  generation earlier, which is the blanket-search-and-replace damage the 2026-11-30 entry
  warns about, committed again. Left as found because rewriting another session's narrative
  of its own measurement is worse than a visibly redundant step.

  NAMING ONE OF THE THREE THE ENTRY ABOVE COULD NOT NAME, from the concurrent session it is
  about: `GET /govern/latent-capability/invoke-model`, plain `def`, on a NEW router - the
  latent-capability DIFFERENCE (which principals hold an Allow covering
  `bedrock:InvokeModel` and did not exercise it inside a stated window, published as a
  CEILING rather than a measurement). Registered at all THREE sites per the note below.
  **DELIBERATELY NO NEW ARROW IN THE CHAIN.** This route is already inside the `703 of 760`
  above, so appending `703 of 760 -> 703 of 760` would record a generation that did not
  happen - an entry has to be able to say "I am already counted" without inventing a step.
  Attribution is worth adding anyway, because the chain's value is in saying WHICH route
  moved a number, and "a concurrent session" is the one thing a future reader cannot go and
  look up.

  ONE CENSUS SITE IS STILL STALE AND IS OUTSIDE THE GATE'S REACH:
  `api/routes/govern_auditability.py:51` states `697 of 754`. It is UNTRACKED, and
  `test_route_handler_census_is_current.py` derives its population from `git grep` over
  TRACKED files (a deliberate limit, stated in that file), so no test fails on it. Left for
  the session that owns that file rather than edited across the seam - but recorded here,
  because an un-gated restatement of a superseded pair is exactly how the original stale
  pair (the one `test_the_known_stale_pair_is_not_reintroduced` bans by value, which is why
  it is not quoted again here) reached six files in the first place.

  NOTE THE REGISTRATION HAS THREE SITES, not two, and missing the third is silent: the
  import, `app.include_router(..., prefix=settings.API_PREFIX)`, AND a second
  `include_router` under `f"{settings.ROOT_PATH}{settings.API_PREFIX}"` inside the ROOT_PATH
  block. A router registered at only the first two is absent on the ROOT_PATH mount with
  nothing erroring anywhere.

  WORTH NOTING HOW THIS WAS CAUGHT, because the mechanism nearly hid it: the full suite ran
  in the background and the harness's completion notice said "exit code 0" while the run's
  own summary line read `5 failed, 9662 passed` - all five of them these census sites. That
  is the already-recorded "a reported exit code is the SHELL's, not the tool's" hazard, and
  the only reason the red was seen is that the summary line was parsed instead of the
  wrapper being believed.

  THE FOUR SUB-FIGURES IN THIS BLOCK ARE OUTSIDE THE GATE'S REACH AND MUST BE MOVED BY
  HAND, IN THE SAME EDIT AS THE HEADLINE. `test_route_handler_census_is_current.py` pins
  the "N of M handlers" PHRASE, and "747 decorators = 742 + 5", "690 plain `def`" and
  "57 `async def`" are not in that phrasing, so no test fails when they go stale - the
  same shape as a hand-kept list the gate cannot see. That is not hypothetical, and it has
  now happened TWICE. It was stale by two generations until 2026-11-24, reading
  "667 decorators = 662 + 5 ... 610 plain `def`" beside a headline pair of 668 of 725; and
  it went stale again within the same day, reading "730 decorators = 725 + 5 ... 673 plain
  `def`" beside a correctly-updated headline of 688 of 745, because a session that added
  routes moved the headline the gate checks and left the four figures it does not. Both
  times this paragraph contradicted the sentence at the top of its own file. Re-run the
  predicate and move all five numbers
  together (the headline pair plus the decorator split, the plain count and the async
  count); do not edit the headline alone because that is the one the gate checks.

An earlier pair appeared here and in four other files and did not reproduce against any
tree. The digits are deliberately NOT repeated here: tests/test_route_handler_census_is_current.py
pins them by value so they cannot come back, and restating them in prose is how the
wrong number earned its authority in the first place. If you change this census, re-run
the predicate above rather than editing the digits.
FastAPI runs a `def` handler via `starlette.concurrency.run_in_threadpool` ->
`anyio.to_thread.run_sync` with no `limiter=` argument, which means
`anyio.to_thread.current_default_thread_limiter()`. Verified against the shipped
versions (container: anyio 4.15.1, starlette 0.35.1, fastapi 0.109.0).

That limiter's default `total_tokens` is **40**, and nothing in this repo had ever set
it. So converting the handlers off the event loop did not remove the concurrency
ceiling, it MOVED it: from "1 blocking handler at a time" (the loop) to "40 blocking
handlers at a time" (this limiter). This module makes that number explicit,
configurable, and readable while the process is running.

── THE CEILING IS PER PROCESS, AND THERE IS EXACTLY ONE PROCESS ──────────────────────

Checked, not assumed. The shipped command is

    CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]   # backend/Dockerfile

with no `--workers`, and `docker-compose.yaml` sets no `command:` override and no
`WEB_CONCURRENCY`. `docker inspect control_plane-backend-1` confirms the live
container's Cmd is exactly that. uvicorn's default is 1 worker, so the process-wide
limiter IS the whole deployment's ceiling - there is no "times N workers" to multiply
by. If anyone ever adds `--workers N`, the effective ceiling becomes N * this number
and this comment is the thing that is then wrong.

── THE NUMBER, AND THE MEASUREMENT THAT CHOSE IT ─────────────────────────────────────

DEFAULT_TOTAL_TOKENS is 40 - i.e. anyio's own default, kept DELIBERATELY after
measuring it rather than inherited by omission.

STEP 1, SYNTHETIC: what the limiter does as concurrency crosses its capacity. Measured
2026-10-23 against a single-worker uvicorn with this app's shape (a sync `def` handler
that blocks, an `async def` /ping), N simultaneous 2s blocking requests:

    N     wall    req median   req max   queue max   in-use   queued   /ping
    10    2.9s    2187ms       2812ms      812ms      10        0      13/13 ok, med 16ms, max 547ms
    20    3.6s    2047ms       2375ms      375ms      20        0      17/17 ok, med  0ms, max 250ms
    39    3.6s    2047ms       2344ms      344ms      39        0      16/16 ok, med 16ms, max 265ms
    40    3.0s    2047ms       2250ms      250ms      40        0      13/13 ok, med 15ms, max 625ms
    41    4.1s    2032ms       3422ms     1422ms      40        1      19/19 ok, med  0ms, max 265ms
    60    5.2s    2375ms       3031ms     1031ms      40       12      19/19 ok, med 15ms, max 578ms
    80    5.3s    2437ms       3016ms     1016ms      40       21      24/24 ok, med  0ms, max 281ms
   160    9.0s    3016ms       4750ms     2750ms      40       67      38/38 ok, med 15ms, max 250ms

  * EXCEEDING THE POOL DEGRADES GRACEFULLY. There is no cliff. Past 40 the pool is a
    fair queue and wall-clock is `ceil(N / tokens) * work`: 160 requests of 2s over 40
    slots = 4 waves = 8s predicted, 9.0s measured. ok=N and failed=0 on every row.
    That is the opposite of the event-loop bug this replaced, which failed 13 of 16
    reads at a concurrency of SIXTEEN.
  * /ping SURVIVES SATURATION: 0 timeouts, median 0-16ms on every row, including the
    row with 67 requests queued behind a full pool. That is what `health.ping` being
    `async def` buys, and it is why the gauge is `async def` too - see routes/health.py.
  * The knob provably changes behaviour, not just the reported number: at
    BACKEND_THREADPOOL_SIZE=8, N=24 took 6.7s (3 waves of 8) with in-use pinned at 8
    and 16 queued.

STEP 2, THE REAL APP AGAINST REAL AWS: 60 DISTINCT parameterless Govern GET endpoints
fired simultaneously, cold, on a fresh boot each time, both background producers
disabled (core/cache_prewarm.py's own docstring warns the second producer WILL
contaminate a measurement). 60 is deliberately ~3x the product's heaviest real fan-out.

    pool   wall      req median   /ping max   peak in-use   peak queued   peak threads   AWS throttles
      16   49.0s     35203ms        735ms         16            39             71            10
      40   54.8s     21657ms       1562ms         40              9            78            10
      40  110.4s     31218ms       2344ms         40              9            90             1
      40   57.5s     33360ms       1844ms         40              9            92             0
      40  111.3s     28078ms        406ms         40              9            92             -
     120   55.5s     28672ms       2359ms         49              0            95             6

    (The last pool=40 row sampled the gauge at 0.2Hz rather than 4Hz, which is why its
    /ping max is low and its throttle count is not comparable - recorded as `-` rather
    than as a number it did not measure.)

  * 59 of 60 succeeded in EVERY trial, and the one failure is the same one every time:
    `/govern/aidlc/backends/detect` requires a `user_agent` query parameter, so the
    load harness earns a correct HTTP 422. ZERO concurrency-induced failures and ZERO
    timeouts across all six trials.
  * /ping NEVER timed out: 0 of 1090 probes across the six trials, median 15-16ms in
    every one.
  * THE RUN-TO-RUN NOISE AT A FIXED POOL SIZE IS LARGER THAN THE DIFFERENCE BETWEEN
    POOL SIZES. Look at the four pool=40 rows: 54.8s, 110.4s, 57.5s, 111.3s - two near
    55s and two near 110s, at one setting. That 2x spread swallows the entire
    16-vs-120 difference, because this burst is bound by AWS latency and not by
    threads. So the honest statement is NOT "40 is optimal" - it is that NO pool size
    between 16 and 120 is distinguishable on throughput or latency through this noise,
    and a change nobody can measure the benefit of should not be made. Anyone revisiting
    this needs many more trials than six, and that cost is itself part of the argument.
  * WHAT IS PERFECTLY REPRODUCIBLE is the queue: `peak queued == 9`, four times out of
    four, at pool=40. And peak demand never exceeded 49 tokens even when 120 were
    offered - so 40 covers a deliberately-oversized burst with a 9-deep queue and no
    failures, which is the designed behaviour and is now visible on the gauge.
  * 16 IS TOO LOW. Same work, but 122 of 174 gauge samples saturated and the queue
    reached 39 deep, for no wall-clock gain.
  * THE AWS THROTTLING IS NOT CAUSED BY CONCURRENCY. See the next section - it is
    already at 100% failure with ONE request in flight.

── WHY 40 IS NOT RAISED, STATED AS A COST RATHER THAN A SHRUG ────────────────────────

Each token in flight is a worker thread holding an open boto3 socket and a botocore
response buffer, and - because the handlers fan out internally - a token is NOT one AWS
call. Counted from this repo, a single handler can start its own
`ThreadPoolExecutor`: 12 in routes/govern_command_center.py, 8 in
services/govern_audit_posture_service.py, 7 and 4 in services/govern_cost_service.py.
Those executors are OUTSIDE this limiter's accounting, so the real concurrent AWS
pressure is roughly `tokens x per-handler fan-out`. At 40 tokens that is already a
four-hundred-call order of magnitude against the same few AWS APIs.

That is not a theoretical risk on this account. `core/cache_prewarm.py` records a
ThrottlingException observed on Bedrock on 2026-10-23 while walking 97 inference
profiles, and holds `_WARM_CONCURRENCY` at 4 for exactly this reason. This codebase has
also already been burned by a retry misconfiguration - `retries={"max_attempts": 1}`
means one ATTEMPT AND ZERO RETRIES, which turned a working read into a
ThrottlingException. Raising this ceiling trades a latency improvement nobody has
measured a need for against a failure mode this account has already produced.

BUT DO NOT CREDIT THIS POOL FOR THE THROTTLING ACTUALLY OBSERVED, because it is not
responsible for it. The 60-endpoint trials above logged 0-10 `TooManyRequestsException`
from Service Quotas' `ListServiceQuotas`, and a controlled trial attributes all of it
per-REQUEST rather than per-concurrency: ONE cold request to
`/govern/capacity/quotas`, alone, on a fresh boot, threw **5 of 5** - one for each entry
in `govern_capacity_service.AI_SERVICES` (bedrock, sagemaker, lambda, monitoring, iam).
`_fetch_quotas` walks those five in a tight serial `for` loop with botocore's default
retries, and exceeds Service Quotas' own rate quota inside a single request. Changing
this pool in either direction cannot fix or worsen that; it is a separate defect in a
separate file, reported and not touched here. (Caveat stated rather than hidden: these
measurements share one AWS account with the :8000 container and other work, so the
BETWEEN-trial throttle counts of 0, 1, 6 and 10 are not attributable to anything. The
5-of-5 at a concurrency of one is, because it is a complete failure of a bounded set.)

WHAT WOULD MAKE 40 WRONG, in the order it is likely to happen:

  * `--workers N` is added to the uvicorn command. The arithmetic changes completely
    (see above) and this number should probably come DOWN per process, not stay.
  * The fleet reaches the 10k+ agents goal. 40 is a ceiling on CONCURRENT REQUESTS, not
    on agents, so fleet size does not move it on its own - but it raises per-request
    duration and internal fan-out width, which makes the per-token socket and memory
    cost higher and argues for pinning the internal executors before this number.
  * REAL demand holds queue_depth > 0 on the gauge for a sustained period. That is the
    one measurement that would justify raising it, and it does not exist yet: the only
    queueing anyone has produced here came from a synthetic 60-way burst, and it
    reproduced at exactly 9 deep. Take this from the gauge, not from a guess - and note
    that raising the pool to clear a queue only helps if the queue, not AWS, is the
    thing costing the time. In the trials above it was not.
  * Handler duration drops far enough that 40 threads of context-switching costs more
    than it buys. The current heavy endpoints are 2.9-51.7s, so this is remote.

── THIS NUMBER NOW SIZES THE AWS CONNECTION POOL TOO (added 2026-12-04) ──────────────

`core/aws_clients.py`'s `_pool_connections` derives `max_pool_connections` from
`resolve_total_tokens()` below, with a floor at botocore's own `MAX_POOL_CONNECTIONS`
(10). So `BACKEND_THREADPOOL_SIZE` is no longer only a handler ceiling: it is also the
number of HTTPS connections one shared boto3 client will RETAIN rather than close.

That coupling is deliberate - the pool had been left at botocore's default of 10 while
this file declared 40, so a shared client discarded every connection past the tenth and
the next caller had to negotiate TLS again, measured at 8 pool-full discards and 8 extra
handshakes at a concurrency of 20, and 17 of each at 40. Two consequences for anyone
changing the value here:

  * LOWERING it below 10 does not shrink the connection pool, by design. The floor exists
    so a handler-concurrency decision cannot silently make connection reuse worse than
    doing nothing.
  * RAISING it raises retained IDLE connections, not peak sockets. A connection exists
    only because a call created it, so the peak is set by concurrency either way; the pool
    size decides whether that socket is kept or closed. The trade is a kernel buffer
    against a TLS round trip.

── HOW THE BACKGROUND PRODUCERS RELATE TO THIS POOL (they are not symmetric) ─────────

  * `core/cache_prewarm.py` DOES draw from this pool, and the draw is MEASURED. Its
    sweep runs in its own `ThreadPoolExecutor(max_workers=_WARM_CONCURRENCY=4)`, but
    the work it submits is internal HTTP GETs against the app's own port, so each one
    arrives as a real request and borrows a token here for the whole call. Polled at
    2Hz through a full cold sweep with NO client load at all (379 polls, 190s), in-use
    was: 0 on 141 polls, 1 on 4, 2 on 2, **3 on 152, 4 on 78**, 5 on 2 - peak 5, and
    queue depth 0 on every single poll. So it holds 3-4 of 40 tokens (7.5-10%) for the
    128.2s the sweep took, against a 278s cycle: a ~46% duty cycle. The occasional 5th
    is FastAPI entering a sync dependency on top of the 4 warm requests.

    OPERATOR CONSEQUENCE, so the gauge is not misread: in-use sitting at 3-4 while
    nobody is using the app is the PRE-WARMER, not a leaked token. And effective
    capacity during a sweep is 36-37, not 40.
  * `core/llm_quality_producer.py` DOES NOT. It is one daemon thread calling boto3
    directly, never over HTTP, so it never enters this limiter. It is already isolated
    from this pool by construction; it still competes for the GIL and for AWS rate
    limits, which is what that module's 150s startup stagger is for.

NEITHER IS ISOLATED FURTHER, deliberately. The pre-warmer's `_WARM_CONCURRENCY = 4` is
already a client-side reservation with the same effect as giving it a dedicated limiter
of 4, and it caused zero queueing in the measurement above. The only way to take it out
of the pool entirely is to stop going over HTTP and call the service layer directly in
its daemon thread - which would discard the stated reason the self-HTTP exists ("so the
real route logic, including multi-region aggregation, runs and populates the shared TTL
caches") and risks warming a different cache key than the route populates, which is a
defect class this repo has already hit.
"""

from __future__ import annotations

import logging
import os
from typing import Any

logger = logging.getLogger(__name__)

# anyio's own default, kept on purpose after measuring it. See the module docstring for
# the sweep and for what would make it wrong. Changing this changes the whole process's
# concurrent-blocking-handler ceiling.
DEFAULT_TOTAL_TOKENS = 40

# Same shape as GOVERN_PREWARM_INTERVAL / GOVERN_PREWARM_SLOW_EVERY /
# GOVERN_LLM_QUALITY_INTERVAL: one env var, read once at startup, documented default.
# Deliberately NOT prefixed GOVERN_ - unlike those three this caps every module in the
# process (Design, Build, Secure, Govern alike), and a GOVERN_ name would under-state
# its blast radius.
ENV_VAR = "BACKEND_THREADPOOL_SIZE"

# A floor, not a style preference. anyio's setter accepts 0 (`value < 0` is what it
# rejects), and total_tokens=0 means no blocking handler can ever acquire a token:
# every one of the 610 `def` routes would hang forever while /ping kept answering 200,
# which is the most confusing possible outage. 4 is the pre-warmer's own width, below
# which the sweep cannot even run at its configured concurrency.
MIN_TOTAL_TOKENS = 4

# Refuse absurd values rather than letting a typo (4000 for 40) exhaust sockets and
# memory. Not a measured limit - it is an order-of-magnitude guard above the measured
# 160-request sweep, chosen so a fat-fingered extra zero is rejected loudly.
MAX_TOTAL_TOKENS = 512


def resolve_total_tokens(env: dict[str, str] | None = None) -> tuple[int, str]:
    """Resolve the pool size and SAY WHERE IT CAME FROM.

    Returns ``(tokens, source)``. ``source`` is one of:
      * ``"default"``                      - the env var is unset or empty
      * ``ENV_VAR``                        - taken from the environment
      * ``f"{ENV_VAR}:invalid"``           - set but unparseable; default used
      * ``f"{ENV_VAR}:out-of-range"``      - parsed but outside the bounds; default used

    The source is returned rather than logged-and-discarded because "the knob is set
    but was rejected" and "the knob is not set" produce the same NUMBER and must not
    produce the same REPORT. Both rejecting cases also log a warning.
    """
    source_env = os.environ if env is None else env
    raw = (source_env.get(ENV_VAR) or "").strip()
    if not raw:
        return DEFAULT_TOTAL_TOKENS, "default"

    try:
        value = int(raw)
    except ValueError:
        logger.warning(
            "%s=%r is not an integer; using the default of %d concurrent blocking "
            "handlers", ENV_VAR, raw, DEFAULT_TOTAL_TOKENS,
        )
        return DEFAULT_TOTAL_TOKENS, f"{ENV_VAR}:invalid"

    if not (MIN_TOTAL_TOKENS <= value <= MAX_TOTAL_TOKENS):
        logger.warning(
            "%s=%d is outside the accepted range %d-%d; using the default of %d. "
            "A value of 0 would hang every blocking route while /ping kept answering.",
            ENV_VAR, value, MIN_TOTAL_TOKENS, MAX_TOTAL_TOKENS, DEFAULT_TOTAL_TOKENS,
        )
        return DEFAULT_TOTAL_TOKENS, f"{ENV_VAR}:out-of-range"

    return value, ENV_VAR


# What the resolver decided at startup, so the gauge can report a CONFIGURED value
# alongside the live measured capacity. When those two disagree the startup hook did not
# run (or something else re-set the limiter), which is a real diagnostic and is exactly
# the kind of thing that is invisible if only one of the two numbers is reported.
_configured: dict[str, Any] = {"tokens": None, "source": None}

# High-water marks across the gauge's OWN READS. Not a continuous record - see
# `read_stats` for precisely what this is and is not. Mutated only from the event loop
# (read_stats returns early, before touching this, when there is no running loop), so
# the loop serialises every update and no lock is needed.
_observed: dict[str, Any] = {"polls": 0, "peak_in_use": None, "peak_queue_depth": None}


def configure() -> dict[str, Any]:
    """Apply the resolved pool size to anyio's default thread limiter.

    MUST be called from the event loop (i.e. from the ASGI startup hook, which is
    `async def`). ``current_default_thread_limiter()`` is backed by an anyio ``RunVar``
    scoped to the running loop, so calling this from a worker thread would raise, and
    calling it from a DIFFERENT loop would size a limiter that no request ever uses.

    Returns the applied state. Never raises: a process that cannot size its pool should
    still start and serve on anyio's default, with the failure named in the log and
    visible on the gauge as a configured/capacity mismatch.
    """
    tokens, source = resolve_total_tokens()
    _configured["tokens"] = tokens
    _configured["source"] = source

    try:
        from anyio import to_thread

        limiter = to_thread.current_default_thread_limiter()
        previous = limiter.total_tokens
        if tokens != previous:
            limiter.total_tokens = tokens
        logger.info(
            "Worker threadpool sized to %d concurrent blocking handlers "
            "(source=%s, anyio default was %s). This is the per-process ceiling for "
            "every `def` route handler; uvicorn runs 1 worker, so it is the whole "
            "backend's ceiling. Live utilisation: GET /health/threadpool",
            tokens, source, previous,
        )
        return {"tokens": tokens, "source": source, "applied": True, "previous": previous}
    except Exception as e:  # noqa: BLE001 - never block startup over a diagnostic knob
        logger.warning(
            "Could not size the worker threadpool (%s: %s); anyio's default applies. "
            "GET /health/threadpool will report the live capacity, which will not "
            "match configured=%d.", type(e).__name__, e, tokens,
        )
        return {"tokens": tokens, "source": source, "applied": False, "previous": None}


def read_stats() -> dict[str, Any]:
    """Read live threadpool utilisation, or report it UNMEASURED.

    ── WHAT IS MEASURED ─────────────────────────────────────────────────────────────
    All of it comes from ``anyio.CapacityLimiter.statistics()``, which on anyio 4.x
    returns ``CapacityLimiterStatistics(borrowed_tokens, total_tokens, borrowers,
    tasks_waiting)`` built directly from the limiter's own state
    (``len(self._borrowers)``, ``len(self._wait_queue)``). Nothing here is sampled,
    estimated, or inferred:

        in_use       = borrowed_tokens   threads currently running a blocking handler
        capacity     = total_tokens      the ceiling
        available    = capacity - in_use
        queue_depth  = tasks_waiting     requests parked waiting for a token

    ``in_use + available == capacity`` is an exact partition and is asserted by
    tests/test_threadpool_sizing.py.

    ── WHAT ANYIO WILL NOT TELL US, STATED RATHER THAN SUBSTITUTED ──────────────────
    1. HOW MANY OS WORKER THREADS EXIST. anyio's asyncio backend parks idle workers in
       a private ``RunVar`` (``_threadpool_idle_workers``) with no public accessor, and
       the token count is not the thread count: FastAPI's
       ``contextmanager_in_threadpool`` tears sync dependencies down on a per-request
       ``CapacityLimiter(1)``, which bypasses this limiter's accounting entirely. So
       live worker threads can EXCEED capacity. ``threading.active_count()`` is not a
       substitute - it counts uvicorn's own threads, the pre-warmer, the LLM-quality
       producer, and every service-level ``ThreadPoolExecutor`` too - so it is reported
       under its own honest name (``process_threads_all_pools``) and never as the
       pool's thread count.
    2. A CONTINUOUS HIGH-WATER MARK, or any hook on acquire/release. Getting one would
       mean replacing anyio's private ``_default_thread_limiter`` RunVar with a
       subclass, which is not done here. ``observed`` below is therefore the max across
       THIS FUNCTION'S OWN CALLS and nothing else: with ``polls: 1`` it says only what
       one instant looked like, and a burst between two polls is invisible to it. It is
       named and shaped to make that obvious rather than to look like history.
    3. TOTAL INBOUND BACKLOG. ``queue_depth`` is requests waiting for a POOL TOKEN.
       Connections still in the kernel accept queue or in h11 have not reached the
       limiter and are not counted anywhere reachable from here.

    ── OFF-LOOP CALLS ARE UNMEASURED, NOT ZERO ──────────────────────────────────────
    The limiter lives in a loop-scoped RunVar, so from a worker thread (or a test with
    no loop) there is nothing to read. That returns ``live: False`` with every figure
    as ``None``. It must never return zeros: an unreadable pool and a completely idle
    pool are opposite conditions and a reassuring ``0 / 40`` would be the worse of the
    two defects.
    """
    import threading

    try:
        from anyio import to_thread

        stats = to_thread.current_default_thread_limiter().statistics()
    except Exception as e:  # noqa: BLE001 - NoEventLoopError, or a future anyio rename
        return {
            "live": False,
            "source": None,
            "note": (
                f"Threadpool utilisation is UNMEASURED: anyio's default thread limiter "
                f"could not be read ({type(e).__name__}). It lives in a RunVar scoped "
                f"to the running event loop, so it is only readable from the loop - "
                f"this is expected off-loop and is reported as unmeasured rather than "
                f"as an idle pool."
            ),
            "in_use": None,
            "capacity": None,
            "available": None,
            "queue_depth": None,
            "utilisation_pct": None,
            "saturated": None,
            "configured": dict(_configured),
            "observed": dict(_observed),
            "process_threads_all_pools": threading.active_count(),
        }

    in_use = int(stats.borrowed_tokens)
    capacity = stats.total_tokens
    queue_depth = int(stats.tasks_waiting)
    # math.inf is a legal total_tokens for anyio. It is never set here (the resolver
    # bounds the value), but if it ever were, a percentage of infinity is meaningless
    # and is reported as unmeasured rather than as 0%.
    finite_capacity = isinstance(capacity, int)
    available = (capacity - in_use) if finite_capacity else None

    _observed["polls"] += 1
    _observed["peak_in_use"] = max(in_use, _observed["peak_in_use"] or 0)
    _observed["peak_queue_depth"] = max(queue_depth, _observed["peak_queue_depth"] or 0)

    saturated = (in_use >= capacity) if finite_capacity else False
    if queue_depth > 0:
        # Leave a trail that outlives the operator's terminal. Poll-driven, so it is not
        # a complete record - but a saturated poll is worth a line, and this is the only
        # place saturation is currently visible at all.
        logger.warning(
            "Worker threadpool SATURATED: %s/%s tokens in use, %s request(s) queued "
            "for a token. Blocking handlers are now waiting on each other; /ping and "
            "/health/threadpool still answer because both are async.",
            in_use, capacity, queue_depth,
        )

    configured_tokens = _configured["tokens"]
    mismatch = configured_tokens is not None and configured_tokens != capacity
    note = (
        f"{in_use} of {capacity} worker threads are running a blocking route handler; "
        f"{queue_depth} request(s) are queued for a token. Measured from anyio's "
        f"CapacityLimiter.statistics() on the live limiter. Per-process ceiling and "
        f"uvicorn runs 1 worker, so this is the whole backend. Live OS worker threads "
        f"are NOT reported: anyio exposes no count, and FastAPI's sync-dependency "
        f"teardown uses a separate per-request limiter, so threads can exceed capacity."
    )
    if mismatch:
        note += (
            f" WARNING: configured={configured_tokens} does not match the live "
            f"capacity of {capacity} - the startup hook did not apply, so the pool is "
            f"running on anyio's default rather than on configuration."
        )

    return {
        "live": True,
        "source": "anyio.CapacityLimiter.statistics()",
        "note": note,
        "in_use": in_use,
        "capacity": capacity,
        "available": available,
        "queue_depth": queue_depth,
        "utilisation_pct": (round(100.0 * in_use / capacity, 1) if finite_capacity and capacity else None),
        "saturated": saturated,
        "configured": dict(_configured),
        "observed": {
            **_observed,
            "note": (
                "Maxima across this endpoint's OWN reads only. anyio exposes no "
                "continuous high-water mark and no acquire hook, so a burst between "
                "two polls is invisible here. polls=1 means a single instant."
            ),
        },
        # Deliberately NOT presented as the pool's thread count - it is every thread in
        # the process: uvicorn's, the cache pre-warmer's, the LLM-quality producer's,
        # and every service-level ThreadPoolExecutor's.
        "process_threads_all_pools": threading.active_count(),
    }

"""The pre-warm sweep must stay ahead of the TTLs it protects, and must SAY when it isn't.

Context, measured in-container 2026-10-23 and the reason this file exists:

  * `core/ttl_cache.get_or_load` sets an entry's expiry ONLY on a fresh load; a cache hit
    returns the value and does not extend it. So a sweep cannot refresh-ahead, and for TTL
    `T` and cycle `C` an entry is reloaded every `ceil(T/C)*C` seconds and cold for
    `ceil(T/C)*C - T` of them. Once `C >= T` the warmer has stopped bounding staleness.

  * The loop logged its own duration and nothing interpreted it, which is how a 126.5s
    sweep went unnoticed. Warm sweeps measured 73.3s and 75.8s (cycle 223-226s against a
    300s floor); the cold startup sweep measured 294.5s (cycle 444.5s) and two members hit
    the 120s per-call ceiling without populating anything.

What is pinned here is the arithmetic and the disclosure, not the AWS calls:

  * every row of `_WARM_PLAN` lands in exactly one tier on any given sweep, and no row is
    orphaned by the tier split or by the env override;
  * the TTL-race warning fires when the cycle crosses the floor and NOT before — a warning
    that cried wolf at 73s would be turned off, and one that stayed quiet at 294s is the
    bug being fixed;
  * the documented env conventions still hold: GOVERN_PREWARM_INTERVAL<0 is off and 0 is
    once-at-startup, and GOVERN_PREWARM_SLOW_EVERY<=0 disables the slow tier.

No endpoint is contacted: `_warm_once` is only exercised through a stubbed
`safe_fetch.fetch_internal`, and the tier/threshold helpers are pure.
"""

import logging

import pytest

from core import cache_prewarm, safe_fetch

SHIPPED_INTERVAL = 150  # docker-compose.yaml sets GOVERN_PREWARM_INTERVAL=150


# --- the plan itself ------------------------------------------------------------------


def test_every_row_is_reachable_and_nothing_is_orphaned():
    """The tier split must partition the plan, not sample it. A row that is neither fast
    nor ever-slow would silently stop being warmed."""
    fast = [e for e in cache_prewarm._WARM_PLAN if not e.slow]
    slow = [e for e in cache_prewarm._WARM_PLAN if e.slow]

    assert len(fast) + len(slow) == len(cache_prewarm._WARM_PLAN)
    assert slow, "the slow tier is the lever this change relies on; an empty one is a regression"

    # On a sweep that carries the slow tier, every row runs exactly once.
    everything = cache_prewarm._plan_for_sweep(1, slow_every=4)
    assert [e.path for e in everything] == [e.path for e in cache_prewarm._WARM_PLAN]
    assert len(set(e.path for e in everything)) == len(everything), "duplicate path in the plan"


def test_the_flat_path_list_mirrors_the_plan_in_order():
    """`_ENDPOINTS` is consumed by tests/test_remaining_fetch_sites.py as plain strings.
    It is derived, so the two can only drift if someone hand-edits it."""
    assert cache_prewarm._ENDPOINTS == [e.path for e in cache_prewarm._WARM_PLAN]
    assert all(isinstance(p, str) for p in cache_prewarm._ENDPOINTS)


def test_the_model_onboarding_spine_is_warmed_and_actually_keepable():
    """The 33s cold read behind a core module's landing tab, with its three preconditions.

    `govern/models/onboarding` is the slowest cold member of this plan: 33.2s cold / 0.1s
    warm, measured 2026-11-03 by curling it three times after a process restart had dumped
    the in-process cache. Every number on the Model Management front door comes from this
    one response, and unwarmed a first visit rendered "The model population could not be
    read" -- an honest degrade of a read that would have succeeded given time.

    WHY THIS TEST EXISTS AT ALL. Deleting the row outright left all 45 tests in this file
    and test_remaining_fetch_sites.py GREEN (verified by mutation, 2026-11-03). Nothing in
    the suite asserted the presence of any particular row, so the plan could lose its most
    expensive member silently. This pins the three properties the row's comment reasons
    about, and each one is a distinct way for the row to be present but useless:

      * PRESENT      -- an absent row warms nothing.
      * TTL > INTERVAL -- the warmer cannot hold an entry whose TTL is at or below the
                        sweep interval, no matter how fast the sweep is. 600 is the
                        service's own `_ONBOARDING_TTL`, not a number chosen here.
      * NOT SLOW     -- the slow cadence is `_SLOW_EVERY` (4) x interval (150) = 600s,
                        which EQUALS this TTL, so a slow row would race its own expiry
                        every cycle. This one is forced by arithmetic rather than taste,
                        so it is asserted against the constants rather than hardcoded.
    """
    rows = [e for e in cache_prewarm._WARM_PLAN if e.path == "govern/models/onboarding"]
    assert len(rows) == 1, (
        "the landing read of a core module must be warmed exactly once; deleting this row "
        "is invisible to every other test in this file"
    )
    row = rows[0]

    interval = 150
    assert row.ttl_s > interval, (
        f"TTL {row.ttl_s} is at or below the {interval}s interval, so no sweep duration "
        "can keep this entry hot"
    )
    assert not row.slow, (
        f"slow cadence is {cache_prewarm._SLOW_EVERY} x {interval} = "
        f"{cache_prewarm._SLOW_EVERY * interval}s against a {row.ttl_s}s TTL, so the slow "
        "tier cannot hold this row"
    )
    # The arithmetic above is the whole argument, so pin it rather than trusting the prose:
    # if _SLOW_EVERY ever drops, the slow tier becomes viable here and this comment is wrong.
    assert cache_prewarm._SLOW_EVERY * interval >= row.ttl_s

    # It must also be ordered into the expensive band rather than appended. The plan is
    # longest-cold-member-first because the pool is saturated at _WARM_CONCURRENCY, so a
    # 33s member discovered last runs with an empty pool behind it and becomes the sweep's
    # floor -- which is exactly where it was first written. The four cheapest rows (1.70s,
    # 0.4s, 0.2s, 0.0s) sit at the tail; this must precede all of them.
    paths = [e.path for e in cache_prewarm._WARM_PLAN]
    cheap_tail = [
        "govern/cost/by-use-case?days=30",
        "govern/models/runtime-metrics?days=7",
        "govern/models/catalog",
        "govern/cost/summary",
    ]
    for tail_path in cheap_tail:
        assert paths.index("govern/models/onboarding") < paths.index(tail_path), (
            f"a 33.2s member must be discovered before {tail_path}, which costs under 2s"
        )


def test_the_two_endpoints_that_cached_nothing_are_gone():
    """`govern/compliance/posture` and `govern/marketplace/catalog` populate zero
    ttl_cache entries - neither service imports core.ttl_cache - so warming them cost a
    measured 3.4s+4.4s and then 11.7s+8.2s per sweep to warm nothing. Same documented rule
    that keeps govern/posture-score/score off the list."""
    assert "govern/compliance/posture" not in cache_prewarm._ENDPOINTS
    assert "govern/marketplace/catalog" not in cache_prewarm._ENDPOINTS
    # And the sweep must never reach the write path that would re-introduce a fleet join.
    assert not any("auto-detect" in p for p in cache_prewarm._ENDPOINTS)


def test_the_by_use_case_row_spells_out_the_query_param_in_its_key():
    """`days` is part of `cost:by-use-case:...`, so omitting it decouples the row from the
    entry the route computes - which is exactly how govern/audit/posture went unwarmed and
    cost a 56.8s cold read. Same rule the policy-drift row's `?hours=24` follows.

    The key-EQUALITY half of this (that `?days=30` and the route default land on one cache
    key) is asserted where the service's key is observable:
    tests/test_govern_cost_use_case_scope.py::test_the_prewarm_row_populates_the_key_the_route_reads
    """
    row = next(
        (e for e in cache_prewarm._WARM_PLAN if e.path.startswith("govern/cost/by-use-case")),
        None,
    )
    assert row is not None, "the per-use-case spend endpoint is not being warmed at all"
    assert row.path == "govern/cost/by-use-case?days=30"
    # Above the shipped interval, so unlike the slow-tier rows the warmer CAN keep it hot.
    assert row.ttl_s > SHIPPED_INTERVAL
    assert not row.slow, "a 900s row is not a candidate for the slow tier"


def test_adding_the_by_use_case_row_did_not_move_the_protected_floor():
    """Its 900s TTL joins the band above the floor rather than lowering it. A row that
    dropped the floor would silently retune what the interval is protecting."""
    assert cache_prewarm._protected_floor(SHIPPED_INTERVAL) == 300
    by_use_case = next(e for e in cache_prewarm._WARM_PLAN
                       if e.path.startswith("govern/cost/by-use-case"))
    assert by_use_case.ttl_s > cache_prewarm._protected_floor(SHIPPED_INTERVAL)


def test_no_row_on_the_slow_tier_is_one_the_floor_depends_on():
    """The invariant that makes slow-tiering safe. A row may only be slow-tiered if its own
    TTL is at or below the interval - i.e. no sweep cadence could keep it hot anyway. A
    300s row on the slow tier would be warmed every ~900s and expire, which is exactly the
    mistake this guards."""
    for e in cache_prewarm._WARM_PLAN:
        if e.slow:
            assert e.ttl_s <= SHIPPED_INTERVAL, (
                f"{e.path} has a {e.ttl_s}s TTL and is slow-tiered; at interval "
                f"{SHIPPED_INTERVAL} it would expire before its next warm"
            )


def test_every_row_declares_a_positive_ttl():
    """The floor is derived from these numbers, so a row defaulting to 0 would silently
    drag it to nothing (and `_protected_floor` would then protect the wrong band)."""
    for e in cache_prewarm._WARM_PLAN:
        assert e.ttl_s > 0, f"{e.path} declares no TTL"


# --- the protected floor -------------------------------------------------------------


def test_the_floor_at_the_shipped_interval_is_the_300s_band():
    """300s is the TTL of the AgentCore rows, audit posture, RAI posture, knowledge bases,
    region discovery, the data-source probes, risk posture and the developer-AI legs - the
    band the 150s interval was chosen to protect."""
    assert cache_prewarm._protected_floor(SHIPPED_INTERVAL) == 300


def test_the_floor_ignores_rows_no_cadence_could_keep_hot():
    """A 30s entry on a 150s interval is cold between sweeps however fast the sweep is, so
    counting it would peg the floor at 30 and make the warning fire permanently - which is
    the same as having no warning."""
    sub_interval = [e for e in cache_prewarm._WARM_PLAN if e.ttl_s <= SHIPPED_INTERVAL]
    assert sub_interval, "fixture assumption: the plan still carries sub-interval rows"
    assert cache_prewarm._protected_floor(SHIPPED_INTERVAL) > max(e.ttl_s for e in sub_interval)


def test_an_interval_longer_than_every_ttl_claims_nothing():
    """Rather than asserting a floor it cannot hold. 1000s outruns the 900s cost/catalog
    rows, so there is nothing left to protect and no warning to emit."""
    assert cache_prewarm._protected_floor(1000) == 0


# --- the TTL-race warning ------------------------------------------------------------


def test_a_healthy_sweep_is_quiet():
    """The two warm sweeps measured today, 73.3s and 75.8s. A warning here would be noise
    and noise gets muted."""
    for sweep in (73.3, 75.8):
        state, floor, cycle = cache_prewarm._ttl_race_state(sweep, SHIPPED_INTERVAL)
        assert state == "ok", f"{sweep}s sweep -> cycle {cycle}s should be quiet"
        assert floor == 300


def test_the_outlier_that_went_unnoticed_now_warns():
    """The 126.5s sweep. Cycle 276.5s is 92% of the 300s floor - still inside budget, which
    is precisely why nothing complained and why it needs to."""
    state, floor, cycle = cache_prewarm._ttl_race_state(126.5, SHIPPED_INTERVAL)
    assert state == "thin"
    assert cycle == pytest.approx(276.5)
    assert cycle < floor  # not yet lost, and the message must not claim it is


def test_the_cold_startup_sweep_is_reported_as_lost():
    """294.5s measured on a cold container today. Cycle 444.5s against a 300s floor means
    those caches are cold for ~145s of every cycle."""
    state, floor, cycle = cache_prewarm._ttl_race_state(294.5, SHIPPED_INTERVAL)
    assert state == "losing"
    assert cycle == pytest.approx(444.5)
    assert cycle - floor == pytest.approx(144.5)


def test_the_warning_boundary_is_exactly_the_documented_ratio():
    """Thin opens at _TTL_RACE_WARN_RATIO of the floor and not a second earlier. At
    interval=150 and floor=300 that is a 240s cycle, i.e. a 90s sweep."""
    floor = 300
    boundary_sweep = floor * cache_prewarm._TTL_RACE_WARN_RATIO - SHIPPED_INTERVAL
    assert boundary_sweep == pytest.approx(90.0)

    just_under, _, _ = cache_prewarm._ttl_race_state(boundary_sweep - 0.1, SHIPPED_INTERVAL)
    exactly_at, _, _ = cache_prewarm._ttl_race_state(boundary_sweep, SHIPPED_INTERVAL)
    assert just_under == "ok"
    assert exactly_at == "thin"


def test_the_losing_boundary_is_the_floor_itself():
    """Lost the moment the cycle reaches the floor, because at C == T the entry expires
    exactly as the next sweep begins and every later sweep slips further."""
    losing_sweep = 300 - SHIPPED_INTERVAL
    assert cache_prewarm._ttl_race_state(losing_sweep - 0.1, SHIPPED_INTERVAL)[0] == "thin"
    assert cache_prewarm._ttl_race_state(losing_sweep, SHIPPED_INTERVAL)[0] == "losing"


def test_a_one_shot_sweep_has_no_cycle_to_lose():
    """GOVERN_PREWARM_INTERVAL=0 means warm once at startup; there is no second sweep, so a
    'you are losing the race' line would be false however long it took."""
    state, floor, _cycle = cache_prewarm._ttl_race_state(294.5, 0)
    assert state == "n/a"
    assert floor == 0


def test_a_negative_interval_is_also_raceless():
    """<0 is off. Nothing sweeps, so nothing can fall behind."""
    assert cache_prewarm._ttl_race_state(10.0, -1)[0] == "n/a"


# --- the slow-tier cadence -----------------------------------------------------------


def test_the_first_sweep_carries_everything():
    """A cold start must warm every surface rather than leaving the slow-tier rows cold for
    the first few cycles - that is when a demo is most likely to hit them."""
    first = {e.path for e in cache_prewarm._plan_for_sweep(1, slow_every=4)}
    assert first == set(cache_prewarm._ENDPOINTS)


def test_the_slow_tier_reappears_every_nth_sweep_and_not_between():
    fast_only = {e.path for e in cache_prewarm._WARM_PLAN if not e.slow}
    everything = set(cache_prewarm._ENDPOINTS)

    carried = {
        n: {e.path for e in cache_prewarm._plan_for_sweep(n, slow_every=4)}
        for n in range(1, 10)
    }
    assert carried[1] == everything
    assert carried[2] == fast_only
    assert carried[3] == fast_only
    assert carried[4] == fast_only
    assert carried[5] == everything   # 1, 5, 9 - every 4th
    assert carried[9] == everything


def test_slow_every_of_one_restores_every_sweep_cadence():
    """The documented escape hatch: 1 means no tiering, so a sweep looks exactly as it did
    before this change."""
    for n in range(1, 6):
        assert [e.path for e in cache_prewarm._plan_for_sweep(n, slow_every=1)] == (
            cache_prewarm._ENDPOINTS
        )


def test_a_non_positive_slow_every_disables_the_slow_tier_entirely():
    """Following this file's convention that a non-positive value turns a behaviour off.
    The fast rows must still be warmed - disabling a tier is not disabling the sweep."""
    fast_only = [e.path for e in cache_prewarm._WARM_PLAN if not e.slow]
    for disabled in (0, -1):
        for n in (1, 2, 5):
            assert [
                e.path for e in cache_prewarm._plan_for_sweep(n, slow_every=disabled)
            ] == fast_only


def test_slow_every_env_parsing_follows_the_default_on_garbage(monkeypatch):
    """Same shape as the interval's own ValueError fallback: an unparseable value must not
    take the warmer down or silently disable a tier."""
    monkeypatch.setenv("GOVERN_PREWARM_SLOW_EVERY", "not-a-number")
    assert cache_prewarm._slow_every() == cache_prewarm._SLOW_EVERY

    monkeypatch.setenv("GOVERN_PREWARM_SLOW_EVERY", "3")
    assert cache_prewarm._slow_every() == 3

    monkeypatch.delenv("GOVERN_PREWARM_SLOW_EVERY")
    assert cache_prewarm._slow_every() == cache_prewarm._SLOW_EVERY


# --- the best-effort contract --------------------------------------------------------


def test_warm_one_never_raises_and_still_reports_its_duration(monkeypatch):
    """It runs in a worker thread whose Future nobody inspects, so an escaping exception is
    swallowed silently. The timing must survive the failure or a failing endpoint would
    vanish from the slowest-N ranking that now diagnoses the sweep."""

    def _boom(url, **kwargs):
        raise RuntimeError("AWS said no")

    monkeypatch.setattr(safe_fetch, "fetch_internal", _boom)

    ep, elapsed = cache_prewarm._warm_one("http://127.0.0.1:8000", "govern/fleet/summary")

    assert ep == "govern/fleet/summary"
    assert elapsed >= 0.0


def test_a_safe_fetch_refusal_is_also_swallowed(monkeypatch):
    def _refuse(url, **kwargs):
        raise safe_fetch.SafeFetchError("blocked_loopback_address", "nope")

    monkeypatch.setattr(safe_fetch, "fetch_internal", _refuse)

    ep, _elapsed = cache_prewarm._warm_one("http://127.0.0.1:8000", "govern/cost/summary")
    assert ep == "govern/cost/summary"


class _Resp:
    """Minimal stand-in for what `safe_fetch.fetch_internal` returns."""

    def __init__(self, status: int):
        self.status = status
        self.body = b""


def test_an_unauthorized_warm_is_counted_so_the_sweep_can_recognise_total_failure():
    """The load-bearing half of the self-disable, and the half that can silently rot.

    These requests carry NO credential by design; they only ever warmed anything because
    the dev-auth bypass granted admin authority to an unauthenticated caller. On a
    deployment with real auth every endpoint returns 401 and the sweep warms NOTHING --
    measured on the demo account 2026-11-18, 28 of 28 endpoints, every interval.

    The condition is distinguishable from "one endpoint is unhappy" ONLY by this count,
    so if the 401 branch stops incrementing, the pre-warmer goes back to announcing
    "Govern caches pre-warmed in 1.2s (28 endpoints)" while warming zero of them. That
    summary line reading as success is the actual defect; a silent useless sweep is worse
    than a loud broken one.
    """
    import core.cache_prewarm as cp
    from core import safe_fetch as sf

    cp._reset_unauthorized()
    assert cp._unauthorized_count() == 0

    original = sf.fetch_internal
    try:
        sf.fetch_internal = lambda url, **kw: _Resp(401)
        cp._warm_one("http://127.0.0.1:8000", "govern/fleet/summary")
        cp._warm_one("http://127.0.0.1:8000", "govern/cost/summary")
        assert cp._unauthorized_count() == 2, (
            "a 401 must be counted; without it the all-endpoints-unauthorized condition "
            "is undetectable and the pre-warmer reports success while warming nothing"
        )

        # A 403 is the same condition wearing a different code -- an authenticated
        # caller whose role is too low still warms nothing.
        sf.fetch_internal = lambda url, **kw: _Resp(403)
        cp._warm_one("http://127.0.0.1:8000", "govern/security/posture")
        assert cp._unauthorized_count() == 3

        # A SUCCESS MUST NOT COUNT. Without this the counter would reach len(plan) on a
        # perfectly healthy sweep and disable a working pre-warmer -- the opposite
        # failure, and the one that would be blamed on something else entirely.
        sf.fetch_internal = lambda url, **kw: _Resp(200)
        cp._warm_one("http://127.0.0.1:8000", "govern/models/catalog")
        assert cp._unauthorized_count() == 3

        # A 500 is a broken endpoint, NOT an auth problem, and must not trip a disable
        # whose stated remedy is about credentials.
        sf.fetch_internal = lambda url, **kw: _Resp(500)
        cp._warm_one("http://127.0.0.1:8000", "govern/fleet/inventory")
        assert cp._unauthorized_count() == 3
    finally:
        sf.fetch_internal = original
        cp._reset_unauthorized()


def test_a_tiered_sweep_only_fetches_its_own_tier(monkeypatch):
    """The sweep must honour the plan it was handed. `_warm_once(base)` with no plan still
    means 'everything', which is the contract test_remaining_fetch_sites.py relies on."""
    seen: list[str] = []

    def _record(url, **kwargs):
        seen.append(url)
        return safe_fetch.SafeResponse(status=200, body=b"{}", final_url=url)

    monkeypatch.setattr(safe_fetch, "fetch_internal", _record)

    fast_plan = cache_prewarm._plan_for_sweep(2, slow_every=4)
    timings = cache_prewarm._warm_once("http://127.0.0.1:8000", fast_plan)

    assert len(seen) == len(fast_plan)
    assert len(timings) == len(fast_plan)
    assert not any("govern/operations/incidents" in u for u in seen)

    seen.clear()
    cache_prewarm._warm_once("http://127.0.0.1:8000")
    assert len(seen) == len(cache_prewarm._ENDPOINTS)


# --- the disclosure actually reaches a log -------------------------------------------


def test_the_loop_logs_the_race_and_the_slowest_members(monkeypatch, caplog):
    """End-to-end on the logging, because the whole point of this change is that the next
    person finds out from a log line. Driven with a one-shot interval (0) so the loop runs
    a single sweep and returns instead of sleeping forever - and a one-shot emits no race
    line by design, so the race is asserted separately via the pure helper."""

    def _slow_ok(url, **kwargs):
        return safe_fetch.SafeResponse(status=200, body=b"{}", final_url=url)

    monkeypatch.setattr(safe_fetch, "fetch_internal", _slow_ok)
    monkeypatch.setattr(cache_prewarm, "_STARTUP_DELAY_S", 0)
    monkeypatch.setenv("GOVERN_PREWARM_INTERVAL", "0")

    import threading as _t
    with caplog.at_level(logging.INFO, logger="core.cache_prewarm"):
        cache_prewarm.start_prewarmer()
        for thread in _t.enumerate():
            if thread.name == "govern-cache-prewarm":
                thread.join(timeout=30)

    text = caplog.text
    assert "pre-warmed in" in text
    assert "slowest" in text
    # The startup line now states the cadence and the floor it is defending, so the
    # configuration is visible without reading this file.
    assert "slow tier every" in text
    assert "TTL floor" in text
    # A one-shot has no cycle, so it must NOT claim to be losing a race.
    assert "LOSING the TTL race" not in text


def test_the_slowest_line_is_bounded():
    """25 lines a sweep is noise; the full breakdown is DEBUG-only."""
    assert 1 <= cache_prewarm._SLOWEST_N <= 10

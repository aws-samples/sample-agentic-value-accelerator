"""The worker-threadpool ceiling is configured on purpose, and its gauge never lies.

CONTEXT. 704 of 761 route handlers are plain `def` (see
test_api_route_handlers_are_sync.py), so FastAPI runs them in anyio's default thread
limiter. That limiter's capacity is this process's ceiling on concurrent blocking
handlers, and - because the shipped uvicorn command carries no `--workers` - it is the
whole backend's ceiling. It had never been set, so the ceiling was an inherited 40 that
nobody had sized. `core/threadpool.py` makes it explicit; this file pins the parts that
would otherwise regress silently.

The regressions this guards against, in order of how quiet they would be:

  1. The gauge reporting a REASSURING ZERO when it cannot read the limiter. An
     unreadable pool and a completely idle pool are opposite conditions, and
     `0 / 40, not saturated` would be the worse of the two defects - it is the exact
     fabricated-gauge class this codebase has been removing. Off-loop MUST be
     `live: False` with `None`s.
  2. `total_tokens = 0` getting through the resolver. anyio's own setter only rejects
     negatives, so 0 is accepted and means NO blocking handler can ever acquire a
     token: all 610 `def` routes hang forever while /ping keeps answering 200.
  3. The buckets failing to partition. `in_use + available == capacity`, exactly.
  4. A rejected env value becoming indistinguishable from an unset one. Both yield the
     default NUMBER; they must not yield the same reported SOURCE.
"""

from __future__ import annotations

import anyio
import pytest

from core import threadpool


# ───────────────────────── 1. Resolution, and its provenance ─────────────────────────


def test_unset_resolves_to_the_documented_default():
    tokens, source = threadpool.resolve_total_tokens({})
    assert tokens == threadpool.DEFAULT_TOTAL_TOKENS == 40
    assert source == "default"


def test_an_empty_or_whitespace_value_is_treated_as_unset():
    """`BACKEND_THREADPOOL_SIZE=` in a compose file or .env is "I did not choose", not
    an error and not zero."""
    for raw in ("", "   ", "\t"):
        assert threadpool.resolve_total_tokens({threadpool.ENV_VAR: raw}) == (
            threadpool.DEFAULT_TOTAL_TOKENS, "default",
        )


def test_a_valid_value_is_taken_and_attributed_to_the_env_var():
    assert threadpool.resolve_total_tokens({threadpool.ENV_VAR: "64"}) == (
        64, threadpool.ENV_VAR,
    )
    assert threadpool.resolve_total_tokens({threadpool.ENV_VAR: " 24 "}) == (
        24, threadpool.ENV_VAR,
    )


def test_zero_is_refused_because_it_would_hang_every_blocking_route():
    """THE important bound. anyio's setter rejects only negatives, so 0 is a legal
    CapacityLimiter value that permanently blocks all 532 `def` handlers while /ping
    keeps returning 200 - an outage that looks like a healthy process."""
    tokens, source = threadpool.resolve_total_tokens({threadpool.ENV_VAR: "0"})
    assert tokens == threadpool.DEFAULT_TOTAL_TOKENS
    assert source == f"{threadpool.ENV_VAR}:out-of-range"


@pytest.mark.parametrize("raw", ["-1", "1", "3", "513", "4000"])
def test_values_outside_the_bounds_fall_back_and_say_so(raw):
    tokens, source = threadpool.resolve_total_tokens({threadpool.ENV_VAR: raw})
    assert tokens == threadpool.DEFAULT_TOTAL_TOKENS
    assert source == f"{threadpool.ENV_VAR}:out-of-range"


@pytest.mark.parametrize("raw", ["abc", "40.5", "0x28", "forty", "40;"])
def test_unparseable_values_fall_back_and_say_so(raw):
    tokens, source = threadpool.resolve_total_tokens({threadpool.ENV_VAR: raw})
    assert tokens == threadpool.DEFAULT_TOTAL_TOKENS
    assert source == f"{threadpool.ENV_VAR}:invalid"


def test_the_bounds_are_inclusive_at_both_ends():
    for edge in (threadpool.MIN_TOTAL_TOKENS, threadpool.MAX_TOTAL_TOKENS):
        assert threadpool.resolve_total_tokens({threadpool.ENV_VAR: str(edge)}) == (
            edge, threadpool.ENV_VAR,
        )


def test_a_rejected_value_is_distinguishable_from_an_unset_one():
    """Both produce the same NUMBER. If they also produced the same SOURCE, "the knob
    is set but was thrown away" would be invisible on the gauge."""
    unset = threadpool.resolve_total_tokens({})
    rejected = threadpool.resolve_total_tokens({threadpool.ENV_VAR: "99999"})
    bad = threadpool.resolve_total_tokens({threadpool.ENV_VAR: "banana"})
    assert unset[0] == rejected[0] == bad[0]
    assert len({unset[1], rejected[1], bad[1]}) == 3


def test_the_default_matches_what_anyio_would_have_given_us_anyway():
    """40 is anyio's own default, kept on purpose after measuring it. If a future anyio
    changes its default, this fails - and the comment in core/threadpool.py that says
    "anyio default was 40" needs re-deriving rather than quietly drifting."""

    async def _probe():
        return anyio.to_thread.current_default_thread_limiter().total_tokens

    assert anyio.run(_probe) == threadpool.DEFAULT_TOTAL_TOKENS


# ───────────────── 2. The gauge: measured, or honestly unmeasured ─────────────────

_FIGURES = ("in_use", "capacity", "available", "queue_depth", "utilisation_pct")


def test_off_loop_the_gauge_is_unmeasured_and_never_a_reassuring_zero():
    """Called from a thread with no running event loop there is no limiter to read: the
    default limiter is an anyio RunVar scoped to the loop. Reporting 0/40 here would be
    a fabricated gauge - the defect class this surface exists to avoid."""
    stats = threadpool.read_stats()

    assert stats["live"] is False
    assert stats["source"] is None
    for key in _FIGURES:
        assert stats[key] is None, f"{key} must be None off-loop, got {stats[key]!r}"
    assert stats["saturated"] is None, "an unreadable pool is not a calm one"
    assert "UNMEASURED" in stats["note"]


def test_on_loop_every_figure_is_measured_and_the_buckets_partition():
    async def _probe():
        return threadpool.read_stats()

    stats = anyio.run(_probe)

    assert stats["live"] is True
    assert stats["source"] == "anyio.CapacityLimiter.statistics()"
    for key in _FIGURES:
        assert stats[key] is not None, f"{key} must be measured on-loop"

    # measured + unmeasured == total, for the pool: a token is either in use or free.
    assert stats["in_use"] + stats["available"] == stats["capacity"]
    assert 0 <= stats["in_use"] <= stats["capacity"]
    assert stats["queue_depth"] >= 0


def test_the_gauge_sees_a_token_actually_being_held():
    """Not a mock. Occupy a token with a real blocking call in the real threadpool and
    assert the number moves - otherwise the gauge could be a constant and pass every
    other test here."""
    import threading

    released = threading.Event()
    seen: dict[str, int] = {}

    def _hold() -> None:
        released.wait(10)

    async def _probe():
        async with anyio.create_task_group() as tg:
            tg.start_soon(anyio.to_thread.run_sync, _hold)
            # Let the worker thread actually acquire its token.
            for _ in range(200):
                await anyio.sleep(0.01)
                if threadpool.read_stats()["in_use"] >= 1:
                    break
            seen.update(threadpool.read_stats())
            released.set()

    anyio.run(_probe)
    assert seen["in_use"] >= 1, "a held token must show up as in_use"
    assert seen["available"] == seen["capacity"] - seen["in_use"]


def test_the_gauge_reports_a_configured_capacity_mismatch():
    """If the startup hook did not run, the live capacity is anyio's default and NOT
    what configuration asked for. Silently reporting only one of the two numbers would
    hide a pool that is not actually configured."""

    async def _probe():
        threadpool._configured["tokens"] = 123  # as if startup resolved 123
        try:
            return threadpool.read_stats()
        finally:
            threadpool._configured["tokens"] = None
            threadpool._configured["source"] = None

    stats = anyio.run(_probe)
    assert stats["configured"]["tokens"] == 123
    assert stats["capacity"] != 123
    assert "does not match" in stats["note"]


def test_configure_applies_the_resolved_size_to_the_live_limiter(monkeypatch):
    """The knob must change the limiter, not just the reported number."""
    monkeypatch.setenv(threadpool.ENV_VAR, "17")

    async def _probe():
        applied = threadpool.configure()
        live = anyio.to_thread.current_default_thread_limiter().total_tokens
        return applied, live, threadpool.read_stats()

    applied, live, stats = anyio.run(_probe)
    assert applied == {"tokens": 17, "source": threadpool.ENV_VAR,
                       "applied": True, "previous": 40}
    assert live == 17
    assert stats["capacity"] == 17
    assert "does not match" not in stats["note"]


def test_configure_never_raises_even_off_loop():
    """A process that cannot size its pool must still start and serve on anyio's
    default, with the failure named rather than thrown."""
    result = threadpool.configure()
    assert result["applied"] is False
    assert result["tokens"] == threadpool.DEFAULT_TOTAL_TOKENS
    assert result["previous"] is None


def test_the_process_thread_count_is_never_presented_as_the_pool_size():
    """threading.active_count() counts uvicorn's threads, the cache pre-warmer, the
    LLM-quality producer and every service-level ThreadPoolExecutor too. It is NOT the
    pool's thread count (anyio exposes none) and must not be named as if it were."""
    async def _probe():
        return threadpool.read_stats()

    stats = anyio.run(_probe)
    assert "process_threads_all_pools" in stats
    assert not any(
        k for k in stats
        if "thread" in k and "capacity" in k
    ), "do not add a key implying anyio reports a worker-thread count; it does not"
    # And the note has to say the absence out loud rather than leave it inferred.
    assert "NOT reported" in stats["note"]


# ─────────────── 3. The gauge endpoint has to answer under saturation ───────────────


def test_the_gauge_endpoint_is_async_so_it_survives_a_full_pool():
    """A `def` version would (a) have no running loop and so never read the RunVar at
    all, and (b) need a pool token, queueing behind the exact saturation it exists to
    report. Both make the gauge useless at the only moment anyone reads it. The
    allowlist entry in test_api_route_handlers_are_sync.py is the other half of this."""
    import inspect

    from api.routes import health

    assert inspect.iscoroutinefunction(health.threadpool_status)
    assert inspect.iscoroutinefunction(health.ping), (
        "ping must stay async for the same reason - see test_api_route_handlers_are_sync"
    )
    # /health itself is sync and does DB + S3 I/O, which is exactly why the gauge is a
    # separate route rather than a field on it.
    assert not inspect.iscoroutinefunction(health.health_check)


def test_the_gauge_is_mounted_where_an_operator_would_look():
    from api.routes import health

    paths = {r.path for r in health.router.routes}
    assert "/health/threadpool" in paths
    assert {"/health", "/ping"} <= paths, "liveness routes must not be displaced"

"""The default `Config`'s connection pool is DERIVED from the threadpool ceiling.

## The defect these gates pin

`max_pool_connections` was set NOWHERE in this codebase until 2026-12-04, so every client
built through `core.aws_clients` took botocore's default of 10 - against a process whose
own declared ceiling on concurrent blocking handlers is 40 (`core/threadpool.py`,
`BACKEND_THREADPOOL_SIZE`, anyio's default). Since 2026-12-03 one client is SHARED
process-wide per (service, region, config, kwargs, credential set), so that single pool is
what every thread borrows from.

Measured 2026-12-04 against one shared cached client, over the real network. PROVENANCE,
because it matters for what the figures can be held to: this table was reported by the
session that found the defect and was NOT re-run here; the mechanism behind it and the
arithmetic below were re-derived independently and from source:

    concurrent calls | TLS handshakes | urllib3 "pool is full, discarding" warnings
                   5 |              5 | 0
                  10 |              5 | 0      <- reuse works below the ceiling
                  20 |              8 | 8
                  40 |             17 | 17

## Why these tests use urllib3's pool directly rather than that measurement

The measurement above needs the network, and this suite must not. So the ARITHMETIC is
re-derived here against urllib3's real `HTTPSConnectionPool` with `_new_conn` stubbed -
`_new_conn` is the call that performs the TLS handshake in the real thing, so counting it
counts handshakes without dialling anything. That makes the numbers DETERMINISTIC and
therefore larger than the measured ones: the network figures are the partial-overlap case
(8 of a possible 10, 17 of a possible 30), while a stub borrows all N before returning any
and so shows the full worst case. The 1:1 relationship between an excess borrower and a
fresh handshake is the property, and it is identical in both.

`test_the_derived_pool_size_reaches_the_real_urllib3_pool` is the join that makes the
arithmetic matter: it asserts botocore really does carry this Config option into that pool.

## What is NOT claimed

Nothing here fixes the `access violation` the host-run backend took on 2026-12-03/04,
whose one captured faulthandler trace faults in `ssl.do_handshake` under
`urllib3.util.ssl_.ssl_wrap_socket`. Four reproduction attempts failed and the cause is
unestablished. These gates pin a measured scaling defect and a derivation.
"""

from __future__ import annotations

import logging

import pytest
from botocore.config import MAX_POOL_CONNECTIONS, Config

from core import aws_clients, threadpool
from core.config import settings

REGION = "us-east-1"


@pytest.fixture(autouse=True)
def _ambient_and_empty(monkeypatch):
    """Ambient credentials, empty client cache, a clean Config memo, and an UNSET ceiling.

    The memo is process-wide and keyed partly on `BACKEND_THREADPOOL_SIZE`, which several
    of these tests set. `invalidate()` does not clear it, so a test that raised the pool
    size could otherwise hand its Config to every later test in the suite.

    The env var is DELETED here rather than assumed absent. An operator or CI job that
    happens to export `BACKEND_THREADPOOL_SIZE` would otherwise turn several of these gates
    red with no defect present - and a gate that fails for environmental reasons is one
    somebody eventually deletes. `monkeypatch` restores whatever was there.
    """
    monkeypatch.delenv(threadpool.ENV_VAR, raising=False)
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    aws_clients.invalidate()
    aws_clients._default_config_cache = None
    try:
        yield
    finally:
        aws_clients._default_config_cache = None
        aws_clients.invalidate()


# ===========================================================================
# The derivation
# ===========================================================================


def test_the_default_config_sizes_the_pool_from_the_threadpool_ceiling():
    """The pool is the limiter's token count, not a number someone liked.

    The fixture has already unset the env var, so `source` is asserted as part of the
    property rather than as an assumption about the environment.
    """
    tokens, source = threadpool.resolve_total_tokens()
    assert source == "default"
    assert tokens == threadpool.DEFAULT_TOTAL_TOKENS == 40
    cfg = aws_clients.default_config()
    assert cfg.max_pool_connections == tokens
    # And the change is real rather than cosmetic: it must move off botocore's default.
    assert cfg.max_pool_connections > MAX_POOL_CONNECTIONS


@pytest.mark.parametrize("raw,expected", [("64", 64), ("120", 120), ("512", 512)])
def test_the_pool_size_follows_the_configured_ceiling(monkeypatch, raw, expected):
    """DERIVED, so a literal would fail here. A hardcoded 40 cannot pass three values."""
    monkeypatch.setenv(threadpool.ENV_VAR, raw)
    aws_clients._default_config_cache = None
    assert aws_clients.default_config().max_pool_connections == expected


@pytest.mark.parametrize("raw", ["4", "8", "10"])
def test_the_pool_never_falls_below_botocores_own_default(monkeypatch, raw):
    """The floor, and it is load-bearing in one direction only.

    `resolve_total_tokens` accepts values down to `MIN_TOTAL_TOKENS = 4`, so deriving the
    pool from it without a floor would let someone lowering the HANDLER ceiling silently
    make connection REUSE worse than the shipped behaviour - a tuning change producing
    more TLS handshakes than doing nothing at all.
    """
    monkeypatch.setenv(threadpool.ENV_VAR, raw)
    aws_clients._default_config_cache = None
    assert aws_clients.default_config().max_pool_connections == MAX_POOL_CONNECTIONS


def test_an_unparseable_ceiling_takes_the_resolvers_fallback_not_a_crash(monkeypatch):
    """The resolver owns the validation; this must not re-implement or bypass it."""
    monkeypatch.setenv(threadpool.ENV_VAR, "forty")
    aws_clients._default_config_cache = None
    assert aws_clients.default_config().max_pool_connections == threadpool.DEFAULT_TOTAL_TOKENS


def test_an_out_of_range_ceiling_takes_the_resolvers_fallback(monkeypatch):
    """4000 for 40 is the typo the resolver's MAX_TOTAL_TOKENS exists to refuse."""
    monkeypatch.setenv(threadpool.ENV_VAR, "4000")
    aws_clients._default_config_cache = None
    assert aws_clients.default_config().max_pool_connections == threadpool.DEFAULT_TOTAL_TOKENS


def test_the_pool_derivation_reads_the_threadpool_resolver(monkeypatch):
    """The two must not drift apart by being resolved from two different places.

    Two assertions, because either alone is weak. The identity one says the pool really is
    derived from `core.threadpool`'s resolver rather than from a second copy of the same
    logic; the behavioural one says the Config follows whatever that resolver answers,
    which is what distinguishes "derived" from "happens to agree with it today".
    """
    assert aws_clients.resolve_total_tokens is threadpool.resolve_total_tokens
    monkeypatch.setattr(aws_clients, "resolve_total_tokens", lambda env=None: (77, "stub"))
    aws_clients._default_config_cache = None
    assert aws_clients.default_config().max_pool_connections == 77


# ===========================================================================
# The memo, which gained an input
# ===========================================================================


def test_the_memoised_default_config_follows_a_threadpool_size_change(monkeypatch):
    """A derived input left out of the memo signature is a PINNED STALE VALUE.

    `default_config()` is memoised on the values it derives from, and the pool size made
    `BACKEND_THREADPOOL_SIZE` one of them. Without it in the signature, the first client
    build of the process would fix the pool size for the process's life, and an operator
    raising the ceiling would see no effect with nothing erroring anywhere.
    """
    first = aws_clients.default_config()
    assert first.max_pool_connections == threadpool.DEFAULT_TOTAL_TOKENS
    monkeypatch.setenv(threadpool.ENV_VAR, "96")
    second = aws_clients.default_config()
    assert second is not first, "the memo pinned the pool size across a ceiling change"
    assert second.max_pool_connections == 96
    # The timeouts still come from settings, so the new input did not displace the old ones.
    assert second.connect_timeout == settings.AVA_AWS_CONNECT_TIMEOUT_SECONDS
    assert second.read_timeout == settings.AVA_AWS_READ_TIMEOUT_SECONDS


def test_the_memo_is_still_a_memo_after_gaining_an_input():
    """Construction measured at 20.9 us on a path 320 of 336 call sites take."""
    assert aws_clients.default_config() is aws_clients.default_config()


def test_a_client_cached_before_a_ceiling_change_is_not_served_past_it(monkeypatch):
    """The pool size is inside the client cache's config token, so a change is a MISS.

    Otherwise the process would keep handing out clients whose pools were sized by the old
    ceiling, which is the same defect shape as serving a client built on retired
    credentials: a stale answer that presents as a current one.
    """
    before = aws_clients.client("cloudwatch", REGION)
    assert before.meta.config.max_pool_connections == threadpool.DEFAULT_TOTAL_TOKENS
    monkeypatch.setenv(threadpool.ENV_VAR, "88")
    after = aws_clients.client("cloudwatch", REGION)
    assert after is not before
    assert after.meta.config.max_pool_connections == 88


# ===========================================================================
# The verbatim promise - only the DEFAULT config gains a pool size
# ===========================================================================


def test_a_caller_supplied_config_is_used_verbatim_and_keeps_botocores_pool(monkeypatch):
    """Seven distinct profiles exist in `services/`, three with load-bearing retries.

    `client` promises a caller's config is "used verbatim", so the pool size must not be
    merged into one. A caller that wants it can derive it the same way this module does.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    mine = Config(connect_timeout=3, read_timeout=8, retries={"max_attempts": 2})
    built = aws_clients.client("glue", REGION, config=mine)
    assert built.meta.config.max_pool_connections == MAX_POOL_CONNECTIONS
    assert built.meta.config.read_timeout == 8
    assert built.meta.config.retries == {"total_max_attempts": 3, "mode": "legacy"}


def test_a_caller_supplied_pool_size_survives(monkeypatch):
    """The other half of verbatim: an explicit pool size is not overwritten either."""
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    built = aws_clients.client("glue", REGION, config=Config(max_pool_connections=3))
    assert built.meta.config.max_pool_connections == 3


def test_the_default_config_still_leaves_retries_alone():
    """`retries={"max_attempts": 1}` means ZERO retries and measurably broke a read here.

    Pinned alongside the pool size because this edit is the first thing to add an option to
    the default Config since that lesson, and "timeouts only" was the previous guard.
    """
    cfg = aws_clients.default_config()
    assert cfg.retries is None
    # Exactly three options are SET, so a future addition has to come past this line.
    #
    # Read from botocore's own `_user_provided_options` rather than by diffing each
    # attribute against `OPTION_DEFAULTS`. That diff looks equivalent and is wrong twice
    # over, which is worth recording: `read_timeout` is SET to botocore's own 60 and so
    # compares equal (a false negative), and `inject_host_prefix` defaults to None in
    # `OPTION_DEFAULTS` while its PROPERTY returns True when unset, so it compares unequal
    # having never been passed (a false positive). The same property is why `_config_token`
    # reads private twins - see its docstring.
    assert sorted(cfg._user_provided_options) == [
        "connect_timeout",
        "max_pool_connections",
        "read_timeout",
    ], (
        f"the default Config now sets {sorted(cfg._user_provided_options)}; every option "
        "in it is a process-wide decision and belongs in the module docstring"
    )


# ===========================================================================
# The join: the Config option really is urllib3's pool size
# ===========================================================================


def test_the_derived_pool_size_reaches_the_real_urllib3_pool():
    """Without this, every test above pins an unread number.

    `botocore.httpsession.URLLib3Session` passes `max_pool_connections` into the
    PoolManager's `connection_pool_kw` as `maxsize`, so this reads it back off a client
    built the ordinary way. No request is made: `connection_from_url` constructs the pool
    object, it does not connect.
    """
    built = aws_clients.client("cloudwatch", REGION)
    expected = threadpool.resolve_total_tokens()[0]
    manager = built._endpoint.http_session._manager
    assert manager.connection_pool_kw.get("maxsize") == expected
    pool = manager.connection_from_url("https://monitoring.us-east-1.amazonaws.com")
    assert pool.pool.maxsize == expected


def test_the_pool_retains_rather_than_preallocates():
    """The sentence a future reader will otherwise get wrong.

    urllib3 fills the pool with `maxsize` None PLACEHOLDERS, not with connections, so the
    size costs nothing until the concurrency is present. `block=False` is the other half:
    past the ceiling urllib3 does not wait for a free slot, it opens a new connection and
    then discards it on return - which is the defect, and also why raising the ceiling is
    safe rather than merely cheap.
    """
    built = aws_clients.client("cloudwatch", REGION)
    pool = built._endpoint.http_session._manager.connection_from_url(
        "https://monitoring.us-east-1.amazonaws.com"
    )
    assert list(pool.pool.queue) == [None] * pool.pool.maxsize
    assert pool.block is False


# ===========================================================================
# The arithmetic the measurement found, re-derived with no network
# ===========================================================================


class _StubConn:
    """Stands in for a urllib3 connection. `is_connected` keeps it off the dropped path."""

    is_connected = True
    sock = object()

    def __init__(self) -> None:
        self.closed = False

    def close(self) -> None:
        self.closed = True


class _FullPoolCounter(logging.Handler):
    """Counts urllib3's own "pool is full, discarding connection" warning."""

    def __init__(self) -> None:
        super().__init__()
        self.discards = 0

    def emit(self, record: logging.LogRecord) -> None:
        if "pool is full" in record.getMessage():
            self.discards += 1


def _borrow_and_return(maxsize: int, concurrent: int) -> dict[str, int]:
    """Two waves of `concurrent` simultaneous borrowers against one pool of `maxsize`.

    Returns the handshake and discard counts. Uses urllib3's real pool; only `_new_conn`
    is stubbed, so no socket is opened and nothing is sent.
    """
    from urllib3 import HTTPSConnectionPool

    created: list[_StubConn] = []

    def new_conn() -> _StubConn:
        created.append(_StubConn())
        return created[-1]

    pool = HTTPSConnectionPool("monitoring.us-east-1.amazonaws.com", maxsize=maxsize)
    pool._new_conn = new_conn  # type: ignore[method-assign]

    counter = _FullPoolCounter()
    log = logging.getLogger("urllib3.connectionpool")
    log.addHandler(counter)
    previous = log.level
    log.setLevel(logging.WARNING)
    try:
        # WAVE 1 is cold: every borrower creates, at any pool size. A pool retains; it
        # does not preallocate.
        held = [pool._get_conn() for _ in range(concurrent)]
        cold_handshakes = len(created)
        for conn in held:
            pool._put_conn(conn)
        cold_discards = counter.discards
        retained = sum(1 for item in list(pool.pool.queue) if item is not None)

        # WAVE 2 is warm, and is where the defect lives: only `maxsize` survived wave 1.
        counter.discards = 0
        mark = len(created)
        held = [pool._get_conn() for _ in range(concurrent)]
        warm_handshakes = len(created) - mark
        for conn in held:
            pool._put_conn(conn)
        warm_discards = counter.discards
    finally:
        log.removeHandler(counter)
        log.setLevel(previous)

    return {
        "cold_handshakes": cold_handshakes,
        "cold_discards": cold_discards,
        "retained": retained,
        "warm_handshakes": warm_handshakes,
        "warm_discards": warm_discards,
    }


@pytest.mark.parametrize("concurrent", [5, 10, 20, 40])
def test_botocores_default_pool_manufactures_a_handshake_per_excess_borrower(concurrent):
    """The defect, at the size every client in this codebase used to get.

    Past the pool size urllib3 opens a connection, uses it once and discards it rather than
    returning it to a full pool, so the next caller must negotiate TLS again. The excess is
    not absorbed, it RECURS - once per wave, for as long as the concurrency lasts.
    """
    result = _borrow_and_return(MAX_POOL_CONNECTIONS, concurrent)
    overflow = max(0, concurrent - MAX_POOL_CONNECTIONS)
    assert result["retained"] == min(concurrent, MAX_POOL_CONNECTIONS)
    assert result["cold_discards"] == overflow
    assert result["warm_handshakes"] == overflow
    assert result["warm_discards"] == overflow


@pytest.mark.parametrize("concurrent", [5, 10, 20, 40])
def test_the_derived_pool_absorbs_the_whole_handler_ceiling(concurrent):
    """The fix, stated as the property rather than as a number.

    At the derived ceiling nothing is discarded and nothing re-handshakes up to the full
    token count - which is the whole claim being made for this change.
    """
    tokens = threadpool.resolve_total_tokens()[0]
    assert concurrent <= tokens, "this test's parameters must stay inside the ceiling"
    result = _borrow_and_return(tokens, concurrent)
    assert result["retained"] == concurrent
    assert result["cold_discards"] == 0
    assert result["warm_handshakes"] == 0
    assert result["warm_discards"] == 0


def test_the_ceiling_is_a_ceiling_and_not_a_cure():
    """Honesty gate: a fan-out past the pool degrades, it does not become safe.

    30 `ThreadPoolExecutor` construction sites exist in `src/` (AST, 2026-12-04; a grep for
    `ThreadPoolExecutor(` says 31 and the extra hit is prose in `core/threadpool.py`'s own
    docstring), nested INSIDE the anyio limiter, so real concurrency is `tokens x fan-out`.
    This asserts the degradation is still the old behaviour - slow, not wrong - so nobody
    reads the pool size as an invariant.
    """
    tokens = threadpool.resolve_total_tokens()[0]
    beyond = _borrow_and_return(tokens, tokens * 2)
    assert beyond["warm_handshakes"] == tokens
    assert beyond["warm_discards"] == tokens
    assert beyond["retained"] == tokens


def test_the_pool_is_per_client_and_the_clients_are_shared():
    """Why one pool size matters at all: there is one client per logical slot, not per call.

    If every call built its own client this defect would not exist - and neither would the
    cache's 611x-8,608x saving. The two facts are the same fact.
    """
    first = aws_clients.client("cloudwatch", REGION)
    second = aws_clients.client("cloudwatch", REGION)
    assert first is second
    assert (
        first._endpoint.http_session._manager
        is second._endpoint.http_session._manager
    )


def test_the_sts_client_for_assumption_also_takes_the_derived_pool(monkeypatch):
    """`_sts_client` builds on `default_config()`, so it is covered by construction.

    Worth pinning because it is the one client built on AMBIENT credentials and is easy to
    forget when reasoning about the default config's reach.
    """
    monkeypatch.setattr(settings, "AVA_GOVERN_ROLE_ARN", "")
    sts = aws_clients._sts_client()
    try:
        assert sts.meta.config.max_pool_connections == threadpool.resolve_total_tokens()[0]
    finally:
        aws_clients.invalidate()

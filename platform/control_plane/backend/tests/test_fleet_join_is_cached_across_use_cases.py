"""The fleet join is read ONCE for the whole portfolio, and its age is disclosed.

THE DEFECT THIS CLOSES. `resolve_agents_by_use_case` reads the entire fleet and returns
`{uc-id: [agents]}` for every use case - nothing use-case-specific goes in. But it was
memoised on the READER INSTANCE, and an instance lives for exactly one `get_or_load` loader
call, so the ~15-66s fan-out was paid once PER USE CASE. That cost is the whole reason
`include_live_signals` is off by default, and the reason REQ-23 to REQ-26 report
`not-requested` on effectively all UI traffic.

WHY THE TTL IS 900 AND NOT 30. The background pre-warmer sweeps every
GOVERN_PREWARM_INTERVAL seconds (default 150) and can only hold rows whose TTL EXCEEDS that
interval. A 30s entry is unholdable by construction: the warmer would re-read continuously
and still usually miss. `test_the_fleet_ttl_exceeds_the_prewarm_interval` pins the arithmetic
rather than leaving it as a comment.

AND WHY THAT IS NOT A LICENCE TO SERVE STALE DATA SILENTLY. A 15-minute-old agent count
rendered without its age is a measurement claiming to be fresher than it is. `measured_at`
is the ORIGINAL load time on a cache hit, not the request time, and it reaches the
requirement's observed text. The test that matters most here is
`test_a_cache_HIT_reports_the_ORIGINAL_read_time_not_now`.
"""

from __future__ import annotations

import time

import pytest

from core import ttl_cache
import services.govern_use_case_gate_service as gate_mod
from models.govern_use_case_gates import UnmeasurableKind


@pytest.fixture(autouse=True)
def _clean_cache():
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


class _Join:
    """What `resolve_agents_by_use_case` returns, in the shape `_load_agents` consumes."""

    def __init__(self, live=True, by_use_case=None, measured=2, unmeasured=0):
        self.live = live
        self.by_use_case = by_use_case or {}
        self.measured = measured
        self.unmeasured = unmeasured
        self.coverage = None


class _CountingResolver:
    """Counts how many times the fleet is actually resolved."""

    def __init__(self, join: _Join):
        self.calls = 0
        self._join = join

    def __call__(self, _fleet):
        self.calls += 1
        return self._join


class _Svc:
    """The minimum of GovernUseCaseGateService that `_load_agents` touches."""

    def __init__(self, scope="table-a"):
        self.fleet = object()  # non-None: the "no fleet service" branch must not fire
        self._scope = scope


def _reader(svc, include_live=True):
    return gate_mod._Signals(svc, include_live)


# ───────────────────── the core claim ─────────────────────


def test_the_fleet_is_read_ONCE_for_many_use_cases(monkeypatch):
    """THE WHOLE POINT. Two readers, one fan-out.

    Each `_Signals` instance stands for one `get_or_load` loader call, i.e. one use case's
    readiness computation. Before the change each paid its own fleet read; the assertion
    below is 1, and it was 2.
    """
    resolver = _CountingResolver(_Join(by_use_case={"uc-aaaaaaaaaa": [{"has_policy": True}]}))
    monkeypatch.setattr(gate_mod, "resolve_agents_by_use_case", resolver)
    svc = _Svc()

    first = _reader(svc).agents()
    second = _reader(svc).agents()

    assert resolver.calls == 1, (
        f"the fleet was read {resolver.calls} times for two use cases; the join is "
        "portfolio-wide so one read must serve both"
    )
    assert first.live is True and second.live is True
    assert second.by_use_case == first.by_use_case


def test_ten_use_cases_still_cost_ONE_fleet_read(monkeypatch):
    """The cost no longer scales with the portfolio, which is what made it unaffordable."""
    resolver = _CountingResolver(_Join())
    monkeypatch.setattr(gate_mod, "resolve_agents_by_use_case", resolver)
    svc = _Svc()
    for _ in range(10):
        _reader(svc).agents()
    assert resolver.calls == 1, f"10 use cases triggered {resolver.calls} fleet reads"


def test_the_fleet_ttl_exceeds_the_prewarm_interval():
    """THE ARITHMETIC THAT JUSTIFIES THE WHOLE DESIGN, pinned rather than commented.

    `cache_prewarm` can only hold rows whose TTL exceeds its sweep interval. With the TTL
    below the interval the entry expires between sweeps, so the warmer re-reads continuously
    and a request still usually misses - which is the state a 30s TTL was in.
    """
    import os

    interval = int(os.environ.get("GOVERN_PREWARM_INTERVAL", "150"))
    # The default is the number that matters: a deployment that disables the warmer (<0)
    # still must not make this test pass vacuously.
    default_interval = 150
    assert gate_mod._TTL_FLEET_JOIN > default_interval, (
        f"_TTL_FLEET_JOIN={gate_mod._TTL_FLEET_JOIN} does not exceed the pre-warmer's "
        f"default interval of {default_interval}, so the warmer cannot hold it hot and the "
        "fleet read stays a cold cost on the request path"
    )
    assert gate_mod._TTL_FLEET_JOIN > gate_mod._TTL_READINESS, (
        "the expensive portfolio-wide read must outlive the cheap per-use-case verdict, or "
        "caching it separately buys nothing"
    )
    if interval > 0:
        assert gate_mod._TTL_FLEET_JOIN > interval, (
            f"this environment's GOVERN_PREWARM_INTERVAL={interval} exceeds the fleet TTL"
        )


# ───────────────────── honesty about age ─────────────────────


def test_a_live_fleet_read_always_carries_its_measured_at(monkeypatch):
    """`_fleet_age_suffix` returns "" when the field is absent, so this keeps it present.

    Without this the disclosure could silently disappear and the observed strings would
    simply stop mentioning the age - a measurement quietly losing its qualifier.
    """
    monkeypatch.setattr(gate_mod, "resolve_agents_by_use_case", _CountingResolver(_Join()))
    read = _reader(_Svc()).agents()
    assert read.live is True
    assert read.measured_at is not None, "a live fleet read did not record WHEN it read"
    assert read.measured_at <= time.time() + 1


def test_a_cache_HIT_reports_the_ORIGINAL_read_time_not_now(monkeypatch):
    """THE TEST THAT MAKES THE LONG TTL DEFENSIBLE.

    If a hit re-stamped `measured_at` with the request time, a 14-minute-old agent count
    would report itself as fresh, and the disclosure would be worse than absent - it would
    actively assert freshness the data does not have.
    """
    monkeypatch.setattr(gate_mod, "resolve_agents_by_use_case", _CountingResolver(_Join()))
    svc = _Svc()

    first = _reader(svc).agents()
    time.sleep(1.1)
    second = _reader(svc).agents()

    assert second.measured_at == first.measured_at, (
        "a cache hit re-stamped the read time, so cached data reports itself as fresh"
    )
    assert time.time() - second.measured_at >= 1, "the age should now be measurable"


def test_the_age_reaches_the_observed_string():
    """A qualifier nobody renders is not a qualifier."""
    read = gate_mod._AgentRead(live=True, measured_at=time.time() - 77)
    assert gate_mod._fleet_age_suffix(read) == "; fleet read 77s ago"


def test_a_missing_measured_at_degrades_to_SILENCE_not_a_wrong_number():
    """"" rather than "0s ago": claiming a fresh read is the one unacceptable answer."""
    assert gate_mod._fleet_age_suffix(gate_mod._AgentRead(live=True, measured_at=None)) == ""
    assert gate_mod._fleet_age_suffix(gate_mod._AgentRead(live=True, measured_at=0)) == ""


# ───────────────────── what must NOT be cached or shared ─────────────────────


def test_a_FAILED_fleet_read_is_not_cached(monkeypatch):
    """One transient failure must not pin the portfolio to "unknown" for 15 minutes.

    `should_cache` returns the value to this caller while refusing to store it, so the
    failure stays visible without becoming sticky - the same hook `get_or_load` documents
    for a live=False fallback.
    """
    dead = _CountingResolver(_Join(live=False))
    monkeypatch.setattr(gate_mod, "resolve_agents_by_use_case", dead)
    svc = _Svc()

    first = _reader(svc).agents()
    second = _reader(svc).agents()

    assert first.live is False and second.live is False
    assert dead.calls == 2, (
        "a dead fleet read was cached, so a transient failure would report every use case "
        "as unknown for the whole TTL window"
    )
    assert first.kind is UnmeasurableKind.READ_FAILED


def test_two_registries_do_not_share_a_fleet_join(monkeypatch):
    """Keyed on `_scope`, not a bare global.

    Two gate services pointed at two prioritization tables must not serve each other's
    joins - the hazard `_scope` itself documents: "a measurement taken against one
    account's inventory served as another's".
    """
    resolver = _CountingResolver(_Join())
    monkeypatch.setattr(gate_mod, "resolve_agents_by_use_case", resolver)

    _reader(_Svc(scope="table-a")).agents()
    _reader(_Svc(scope="table-b")).agents()

    assert resolver.calls == 2, (
        "two differently-scoped gate services shared one cached fleet join"
    )


def test_live_signals_OFF_still_reads_nothing(monkeypatch):
    """The cache must not turn the opt-in into an always-on fan-out.

    `include_live_signals=false` is the default on every route, and the point of this change
    is to make the opt-in CHEAP, not to make it unavoidable. A cached read is still a read.
    """
    resolver = _CountingResolver(_Join())
    monkeypatch.setattr(gate_mod, "resolve_agents_by_use_case", resolver)

    read = _reader(_Svc(), include_live=False).agents()

    assert resolver.calls == 0, "the fleet was read despite include_live_signals=false"
    assert read.live is False
    assert read.kind is UnmeasurableKind.NOT_REQUESTED
    assert read.measured_at is None

"""The Command Center envelope must count its sources OVER AN ATTEMPTED TOTAL.

`live_sources` was computed over a hardcoded FIVE of the twelve sources this aggregator
fetches (security_posture, runtime_metrics, risk_posture, ai_callers, invocation_safety),
with no denominator published anywhere and nothing in the field name to say which
population it was over. Measured 2026-10-23 against the governed region: all twelve
sub-payloads reported `live: true` and the envelope reported `live_sources: 5`. Neither
number was stale - they were counting different populations, and "5" against an unstated
denominator of 12 reads as a two-thirds outage.

Three things pinned here:

  * The count runs over `fetchers` itself, so it cannot fall out of step with the sources
    actually attempted - which the old hand-maintained key list had already done once (see
    the fetch_risk comment in the route).

  * `sources_total` is published alongside it, because a liveness figure over independent
    sources has to be a count over an attempted total: the same conclusion
    `ConnectorCensus` reached in multicloud_connector_service and
    `AgentCorePostureResponse.categories_measured / categories_total` reached in
    models/govern_agentcore.

  * `sources_unanswered` is NOT the complement of `live_sources`. A source that answered
    `live: false` was measured and reported no live data; a source whose fetch raised was
    never asked successfully at all. Folding them together turns "we did not look" into
    "there is nothing there".

No AWS is reached: `_get_service` is replaced wholesale, because the defect is entirely in
how the envelope summarises whatever the twelve sources returned.
"""

import time

import pytest

from api.routes import govern_command_center as mod
from core import ttl_cache

# Which (service, method) pair feeds which result key. Spelled out rather than derived so
# this test breaks loudly if a fetcher is added to the route without being counted - the
# exact drift that left risk_posture permanently uncounted.
_FETCH_MAP = {
    ("security", "get_posture"): "security_posture",
    ("models", "get_runtime_metrics"): "runtime_metrics",
    ("posture", "get_config_compliance"): "config_compliance",
    ("risk_posture", "get_posture"): "risk_posture",
    ("trail", "get_ai_callers"): "ai_callers",
    ("evals", "get_jobs"): "eval_jobs",
    ("invocation_safety", "get_telemetry"): "invocation_safety",
    ("cost", "get_by_model"): "cost_by_model",
    ("cost", "get_budgets"): "budgets",
    ("cost", "get_anomalies"): "anomalies",
    ("agentcore", "get_agent_metrics"): "agent_metrics",
    ("developer_ai", "evaluate_policy"): "policy_eval",
}

ALL_KEYS = sorted(set(_FETCH_MAP.values()))

# The five the old code counted, and the seven it silently excluded.
OLD_COUNTED = ["security_posture", "runtime_metrics", "risk_posture", "ai_callers", "invocation_safety"]
OLD_EXCLUDED = [k for k in ALL_KEYS if k not in OLD_COUNTED]


class _FakeService:
    """Answers whichever method the route's fetchers call, from a per-key outcome map."""

    def __init__(self, name, outcomes):
        self._name = name
        self._outcomes = outcomes

    def __getattr__(self, method):
        key = _FETCH_MAP[(self._name, method)]

        def call(*_args, **_kwargs):
            outcome = self._outcomes[key]
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome

        return call


def _aggregate(monkeypatch, outcomes):
    """Run the real aggregator with the twelve sources stubbed."""
    monkeypatch.setattr(mod, "_get_service", lambda name: _FakeService(name, outcomes))
    return mod._get_aggregated_data()


def _all(live=True):
    return {k: {"live": live, "source": f"fake-{k}"} for k in ALL_KEYS}


# ─────────────── 1. The measured defect: twelve live sources read as five ───────────────


def test_twelve_live_sources_are_counted_as_twelve_of_twelve(monkeypatch):
    """The live estate. Twelve sub-payloads say live; the envelope used to say 5."""
    data = _aggregate(monkeypatch, _all(live=True))

    assert data["live"] is True
    assert data["live_sources"] == 12
    assert data["sources_total"] == 12
    assert data["sources_unanswered"] == 0
    # Nothing to disclose: a full census needs no caveat, and a reflexive one would be
    # indistinguishable from a real one.
    assert data.get("note") is None


def test_the_denominator_is_published_not_left_to_be_assumed(monkeypatch):
    """A bare count has no denominator, which is how 5 could read as 5-of-12. The pair is
    the unit of meaning - the same conclusion ConnectorCensus and categories_measured /
    categories_total reached."""
    outcomes = _all(live=True)
    for key in ALL_KEYS[:4]:
        outcomes[key] = {"live": False, "source": "unavailable-fallback"}

    data = _aggregate(monkeypatch, outcomes)

    assert (data["live_sources"], data["sources_total"]) == (8, 12)
    assert "8 of 12 aggregated sources returned live data" in data["note"]


# ──────── 2. The excluded seven: the old list also produced a false live=False ────────


def test_a_source_outside_the_old_hardcoded_five_still_makes_the_envelope_live(monkeypatch):
    """The other half of the same defect, and an UNDER-claim rather than an over-claim.
    With only the seven excluded sources answering, the old loop counted 0 and set
    `live: False` over seven live payloads - and `should_cache` then declined to cache a
    perfectly good aggregate."""
    outcomes = {k: {"live": False, "source": "unavailable-fallback"} for k in OLD_COUNTED}
    outcomes.update({k: {"live": True, "source": f"fake-{k}"} for k in OLD_EXCLUDED})

    data = _aggregate(monkeypatch, outcomes)

    assert len(OLD_EXCLUDED) == 7
    assert data["live"] is True                   # was False
    assert data["live_sources"] == 7              # was 0
    assert data["sources_total"] == 12


# ─────────── 3. "Never answered" is not the same fact as "answered, no data" ───────────


def test_a_failed_fetch_is_counted_unanswered_not_merely_not_live(monkeypatch):
    """This aggregator swallows per-source failures by design (results[key] stays None).
    Collapsing that into the not-live remainder would report a source nobody could reach
    as a source that reported nothing - the distinction ConnectorCensus exists to keep."""
    outcomes = _all(live=True)
    outcomes["ai_callers"] = RuntimeError("cloudtrail down")
    outcomes["budgets"] = {"live": False, "source": "unavailable-fallback"}

    data = _aggregate(monkeypatch, outcomes)

    assert data["live_sources"] == 10
    assert data["sources_total"] == 12
    assert data["sources_unanswered"] == 1        # the raise, NOT the live=False answer
    assert data["ai_callers"] is None
    assert data["budgets"] == {"live": False, "source": "unavailable-fallback"}
    assert "1 never answered at all" in data["note"]


def test_a_payload_with_no_liveness_flag_is_not_counted_as_live(monkeypatch):
    """`is True`, not truthiness. A payload that makes no liveness claim must not have one
    read into it, and it is not 'unanswered' either - it answered."""
    outcomes = _all(live=True)
    outcomes["policy_eval"] = {"source": "fake-no-triple"}

    data = _aggregate(monkeypatch, outcomes)

    assert data["live_sources"] == 11
    assert data["sources_unanswered"] == 0


def test_a_total_outage_says_zero_of_twelve_rather_than_just_zero(monkeypatch):
    outcomes = {k: RuntimeError("everything is down") for k in ALL_KEYS}

    data = _aggregate(monkeypatch, outcomes)

    assert data["live"] is False
    assert (data["live_sources"], data["sources_total"]) == (0, 12)
    assert data["sources_unanswered"] == 12
    assert "0 of 12 aggregated sources returned live data" in data["note"]


# ─────────── 4. The cache stamp must MERGE onto the census, not replace it ───────────


def test_the_cache_stamp_does_not_destroy_the_census_note_or_mutate_the_cache():
    """The route used to do `data["note"] = f"Cached {age}s ago"`. Two bugs in one line:
    `get_or_load` returns the object the cache still HOLDS (see the immutability contract
    in core/ttl_cache), so that wrote into the cache entry, and it ASSIGNED, so it
    overwrote the loader's note. With the census now published in that field, assignment
    would have destroyed the only disclosure that the envelope was partial - and destroyed
    it inside the cache, for the whole TTL."""
    key = "command-center-data"
    cached = {
        "live": True,
        "live_sources": 8,
        "sources_total": 12,
        "sources_unanswered": 1,
        "note": "8 of 12 aggregated sources returned live data",
        "source": "aggregated",
    }
    # Seeded directly because the age has to be forced: the only alternative is sleeping
    # past the 2s threshold inside a unit test.
    ttl_cache.invalidate(key)
    ttl_cache._store[key] = (time.monotonic() + 60, time.time() - 30, cached)
    try:
        data = mod.get_command_center_data()

        assert "8 of 12 aggregated sources returned live data" in data["note"]
        assert "Cached 30s ago" in data["note"]
        # The cache entry itself is untouched, so the stamp cannot accumulate across hits.
        assert cached["note"] == "8 of 12 aggregated sources returned live data"
        assert data is not cached
    finally:
        ttl_cache.invalidate(key)


def test_a_complete_census_served_from_cache_carries_only_the_stamp():
    """`note is None` from the loader is load-bearing. A full census plus a cache hit must
    read as a cache hit, not acquire a phantom partiality caveat."""
    key = "command-center-data"
    cached = {"live": True, "live_sources": 12, "sources_total": 12, "sources_unanswered": 0,
              "source": "aggregated"}
    ttl_cache.invalidate(key)
    ttl_cache._store[key] = (time.monotonic() + 60, time.time() - 9, cached)
    try:
        data = mod.get_command_center_data()
        assert data["note"] == "Cached 9s ago"
    finally:
        ttl_cache.invalidate(key)


# ─────────── 5. The count cannot drift from the sources actually attempted ───────────


def test_every_fetcher_the_route_declares_is_in_the_counted_population(monkeypatch):
    """The old key list was maintained by hand next to the fetchers and fell out of step.
    Counting over `fetchers` is what makes that impossible, so this pins that the twelve
    this test knows about are exactly the twelve the route fetches."""
    monkeypatch.setattr(
        mod, "_get_service",
        lambda name: _FakeService(name, {k: {"live": True} for k in ALL_KEYS}),
    )
    data = mod._get_aggregated_data()

    for key in ALL_KEYS:
        assert key in data, f"{key} is not a key on the aggregated envelope"
    assert data["sources_total"] == len(ALL_KEYS)
    # Every source answered live, so the census is full. If a thirteenth fetcher is added
    # to the route and not to _FETCH_MAP, _FakeService raises KeyError and this fails
    # loudly rather than quietly counting eleven of twelve.
    assert data["live_sources"] == len(ALL_KEYS)

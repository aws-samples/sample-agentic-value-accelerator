"""The policy-drift routes must share ONE analysis-window default.

TWO THINGS THIS DEFENDS, and the second is the reason the first matters.

1. SIBLING ROUTES MUST AGREE. Three routes here (`/analyze`, `/summary`, `/offenders`)
   each carried the literal `24`. A default that drifts between endpoints answering the
   same question is how two surfaces come to disagree about the same account: one page
   says "no drift in 24h" and another "no drift in 6h", both labelled the same way.

2. THE DEFAULT MUST BE A WINDOW THAT CAN ACTUALLY BE MEASURED. Measured against the live
   demo account 2026-11-19:

       window   live   elapsed   events   outcome
          3h    True     13.3s     1688   fully measured
          6h    True     26.3s     2528   fully measured
         24h   False     61.5s        -   UNMEASURED, 6400 events discarded

   At 24h `bedrock.amazonaws.com` exhausts both the 120-page bound and the 60s budget, so
   the service refuses to analyse a partial window -- correctly -- and all four
   policy-drift routes return `live: false`. Honest, and useless.

   Raising the bound does not fix it: the walk runs at ~2.44 pages/s, so the >120 pages
   this account needs exceed two minutes, which no sync handler should hold.

A CEILING, NOT A PIN. The assertion is `<= 12`, not `== 6`, because the right value is a
property of how busy the account is and should be tunable without editing a test. What is
NOT negotiable is that it stays inside the measured-completable range -- 24 is known to
fail, and anything approaching it is a regression to a surface that reports nothing.
"""
from __future__ import annotations

import inspect

import pytest

from api.routes import govern_policy_drift as routes

#: Above this, the 24h failure mode is being approached and the surface stops being
#: measurable on a busy account. 12 leaves room to tune upward from 6 without licensing
#: a return to 24.
MAX_DEFENSIBLE_WINDOW_H = 12


def _window_defaults():
    """(function name, default) for every handler here taking an `hours` parameter."""
    out = []
    for name, fn in vars(routes).items():
        if not callable(fn) or not hasattr(fn, "__code__"):
            continue
        try:
            sig = inspect.signature(fn)
        except (TypeError, ValueError):
            continue
        param = sig.parameters.get("hours")
        if param is None:
            continue
        default = param.default
        # FastAPI wraps it in a Query object; the value lives on `.default`.
        value = getattr(default, "default", default)
        out.append((name, value))
    return out


def test_the_population_is_non_trivial():
    """Guards the gate: if no handler is found, every assertion below is vacuous."""
    found = _window_defaults()
    assert len(found) >= 3, (
        f"expected at least 3 policy-drift handlers taking `hours`, found {len(found)}: "
        f"{found}. The introspection has stopped matching the real routes."
    )


def test_every_route_shares_one_window_default():
    found = _window_defaults()
    values = {v for _n, v in found}
    assert len(values) == 1, (
        "policy-drift routes disagree about the default analysis window, so two surfaces "
        "can answer the same question over different periods while looking identical:\n  "
        + "\n  ".join(f"{n}: hours={v}" for n, v in sorted(found))
    )


def test_the_default_window_is_one_that_can_be_fully_measured():
    found = _window_defaults()
    value = found[0][1]
    assert isinstance(value, int), f"the default must be an int, got {value!r}"
    assert 1 <= value <= MAX_DEFENSIBLE_WINDOW_H, (
        f"the default analysis window is {value}h. Measured on a live account, 24h "
        f"exhausts both the 120-page bound and the 60s budget on bedrock.amazonaws.com, "
        f"so the service discards the partial window and all four policy-drift routes "
        f"report live=false. 6h completed fully in 26.3s. Keep the default inside the "
        f"range that can actually be measured; raising the page bound does not help, "
        f"because the walk runs at ~2.44 pages/s."
    )


def test_the_constant_is_what_the_routes_use():
    """The constant must be load-bearing, not decorative.

    Without this, someone could reintroduce literals that happen to agree with each other
    and with the ceiling, and the two tests above would both pass while the shared
    constant quietly stopped being used.
    """
    assert hasattr(routes, "_DEFAULT_WINDOW_H"), (
        "_DEFAULT_WINDOW_H is gone; the routes are carrying literals again."
    )
    for name, value in _window_defaults():
        assert value == routes._DEFAULT_WINDOW_H, (
            f"{name} uses hours={value} rather than _DEFAULT_WINDOW_H="
            f"{routes._DEFAULT_WINDOW_H}, so changing the constant would not change it."
        )

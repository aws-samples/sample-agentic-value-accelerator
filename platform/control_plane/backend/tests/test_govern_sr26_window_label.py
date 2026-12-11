"""SR 26-2 `evaluated_value` must never render a `None` as prose.

`_eval_audit_query` built its measured value as `f"{n} events / {b.since_days}d"`.
`SR26Binding.since_days` is `Optional[int]`, so a binding without a window
rendered "12 events / Noned" into a control's `evaluated_value` - a string a
human reads in the SR 26-2 conformance view. It RENDERS rather than raising,
which is why it survived.

The two tempting wrong fixes are both worse than the bug:

  * `b.since_days or 30` would invent a window the count never used. Verified in
    `GovernAuditService._query_events_impl`: the cutoff is applied under
    `if since_days is not None`, so None really does mean "no time filter" and
    the count really does span the whole retained log.
  * Calling it "unmeasured" would disown a count that WAS measured. None is not a
    failed read on this path.

And the half that gets forgotten: `since_days=0` is a separate, MEASURED answer -
a zero-length window, over which no event can fall - so it must render as "0d"
and must not be swallowed by a falsy test.

This module states measurements only. Whether autonomous agents are in SR 26-2's
scope is AVA's reading (the letter is about models and never mentions AI or ML);
that provenance is asserted once, in
`frontend/src/components/govern/sr26Provenance.ts`, and is deliberately not
restated in the service.
"""

from unittest.mock import MagicMock

import pytest

from models.govern_sr26 import (
    BindingKind,
    ConformanceStatus,
    SignalSource,
    SR26Binding,
    SR26Control,
)
from services.govern_sr26_service import _window_label


# ───────────────────────────── the label itself ─────────────────────────────


def test_an_absent_window_never_renders_the_word_None():
    label = _window_label(None)
    assert "None" not in label
    assert "Noned" not in label
    # It names what the count actually covered.
    assert "no window set" in label
    assert "all retained events" in label


def test_a_measured_zero_day_window_survives_as_0d():
    """The forgotten half. 0 is falsy, so any truthiness test would have
    silently replaced a real zero-length window with the default."""
    assert _window_label(0) == "0d"


def test_an_ordinary_window_is_unchanged():
    assert _window_label(30) == "30d"
    assert _window_label(90) == "90d"


def test_no_window_value_renders_a_bare_default_in_place_of_the_truth():
    """`or 30` would have been the wrong fix: it fabricates a window."""
    assert _window_label(None) != "30d"
    assert "30" not in _window_label(None)


# ──────────────────── through the real evaluation path ────────────────────


def _service():
    """A service with a stubbed audit sink. `_eval_audit_query` only needs
    `count_events`; DynamoDB is never touched by it."""
    from services.govern_sr26_service import GovernSr26Service

    audit = MagicMock()
    svc = GovernSr26Service.__new__(GovernSr26Service)
    svc.table_name = "test-sr26"
    svc.region = "us-east-1"
    svc.audit = audit
    return svc, audit


def _control(binding: SR26Binding) -> SR26Control:
    return SR26Control(
        id="SR26-INV-1", label="Inventory", agent_reframe="AVA's agent reframe",
        binding=binding,
    )


@pytest.mark.parametrize("n", [0, 12])
def test_an_unwindowed_binding_evaluates_without_leaking_None(n):
    svc, audit = _service()
    audit.count_events.return_value = n
    c = _control(SR26Binding(kind=BindingKind.AUDIT_QUERY, category="approval",
                             since_days=None, min_count=1))

    svc._eval_audit_query(c, c.binding, agent=None)

    assert "None" not in c.evaluated_value
    assert c.evaluated_value == f"{n} events / no window set (all retained events)"
    assert c.signal_source is SignalSource.LIVE
    # The count still decides the verdict; only the window LABEL changed.
    assert c.status is (ConformanceStatus.PASS if n >= 1 else ConformanceStatus.FAIL)
    # And the unbounded window was passed through to the counter as None, not as 30.
    assert audit.count_events.call_args.kwargs["since_days"] is None


def test_a_measured_zero_count_renders_as_0_not_as_unmeasured():
    """MEASURED ZERO HALF: `0 events` is a real answer that fails a min_count
    control, and it must appear in the prose as 0."""
    svc, audit = _service()
    audit.count_events.return_value = 0
    c = _control(SR26Binding(kind=BindingKind.AUDIT_QUERY, category="approval",
                             since_days=30, min_count=1))

    svc._eval_audit_query(c, c.binding, agent=None)

    assert c.evaluated_value == "0 events / 30d"
    assert c.status is ConformanceStatus.FAIL
    assert c.signal_source is SignalSource.LIVE


def test_a_zero_day_window_is_reported_as_the_window_that_was_used():
    svc, audit = _service()
    audit.count_events.return_value = 0
    c = _control(SR26Binding(kind=BindingKind.AUDIT_QUERY, category="approval",
                             since_days=0, max_count=0))

    svc._eval_audit_query(c, c.binding, agent=None)

    assert c.evaluated_value == "0 events / 0d"
    assert audit.count_events.call_args.kwargs["since_days"] == 0


def test_the_guardrail_branch_shares_the_same_window_label():
    """`_eval_guardrail` carried the identical f-string and the identical bug."""
    svc, audit = _service()
    audit.count_events.return_value = 4
    c = _control(SR26Binding(kind=BindingKind.GUARDRAIL_CHECK, category="guardrail",
                             since_days=None))

    svc._eval_guardrail(c, c.binding, agent="agent-1")

    assert "None" not in c.evaluated_value
    assert c.evaluated_value == "4 guardrail events / no window set (all retained events)"
    assert c.status is ConformanceStatus.PASS


def test_a_guardrail_signal_that_never_fired_stays_pending_not_a_pass():
    """Unrelated to the window, but the branch next door: a measured 0 here is
    'wired, nothing logged yet', which must not become a fake PASS."""
    svc, audit = _service()
    audit.count_events.return_value = 0
    c = _control(SR26Binding(kind=BindingKind.GUARDRAIL_CHECK, category="guardrail",
                             since_days=None))

    svc._eval_guardrail(c, c.binding, agent="agent-1")

    assert c.signal_source is SignalSource.PENDING
    assert c.status is ConformanceStatus.IN_PROGRESS
    assert "None" not in c.evaluated_value


# ─────────────── the service states measurements, not regulation ───────────────


def test_the_service_does_not_restate_what_the_letter_requires():
    """SR 26-2's provenance lives in ONE place, `sr26Provenance.ts`. The backend
    prose here is about MEASUREMENT - events, windows, counts, signal sources -
    so it cannot drift away from the primary source."""
    import pathlib

    import services.govern_sr26_service as mod

    text = pathlib.Path(mod.__file__).read_text(encoding="utf-8")
    lowered = text.lower()
    # Claims about the source document, as opposed to AVA's mapping of it.
    for phrase in (
        "sr 26-2 requires",
        "sr 26-2 mandates",
        "the letter requires",
        "the guidance requires",
        "supervisory letter requires",
    ):
        assert phrase not in lowered, f"regulatory claim restated in the service: {phrase!r}"
    # The reframe is attributed to AVA where it is named.
    assert "AVA's reading" in text
    assert "sr26Provenance.ts" in text

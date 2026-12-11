"""The security posture denominator: a fetcher that CRASHES must not shrink both sides.

`_fetch_posture` fans out to five per-source fetchers and appends each result. A fetcher
that raises never appends, and `sources_total` was `len(sources)` — the results that came
BACK. So a crashing fetcher was deleted from the numerator AND the denominator at the same
time, turning a true "4 of 5" into a reassuring "4 of 4".

This is the same both-directions-at-once error the data-source census had, where a catalog
omission removed a source from both sides of `48/50`. The denominator here is a constant
of the code — the number of services ATTEMPTED — so it is taken from the fetcher list.

The house convention is explicit about this: every other `sources_total` in the codebase
is documented as "Independent sources attempted" (`govern_continuum.py:367`,
`govern_rai_posture.py:233`, `govern_automated_reasoning.py:210`).

The negative test matters as much as the positive: a source that answers HONESTLY with
live=False (service not enabled, read not granted) is NOT a crash, must still count in the
denominator, and must not raise the "did not answer at all" caveat.
"""

import pytest

from models.govern_security import SecuritySourceSummary
from services.govern_security_service import GovernSecurityService


def _ok(source, total=10, critical=1, high=2, note=None):
    return SecuritySourceSummary(
        source=source, label=source.title(), dimension="Threats",
        total=total, critical=critical, high=high, live=True, note=note,
    )


def _not_enabled(source):
    return SecuritySourceSummary(
        source=source, label=source.title(), dimension="Threats",
        live=False, note=f"{source} not enabled.",
    )


def _service(**overrides):
    """A service whose five fetchers are replaced by the given callables."""
    svc = GovernSecurityService(region="us-east-1")
    defaults = {
        "_guardduty": lambda: _ok("guardduty"),
        "_macie": lambda: _ok("macie"),
        "_inspector": lambda: _ok("inspector"),
        "_access_analyzer": lambda: _ok("access-analyzer"),
        "_detective": lambda: _ok("detective"),
    }
    defaults.update(overrides)
    for name, fn in defaults.items():
        setattr(svc, name, fn)
    return svc


def _boom():
    raise RuntimeError("kaboom — a bug in the fetcher, not an AWS answer")


def test_all_five_answering_reports_five_of_five():
    r = _service()._fetch_posture()
    assert (r.sources_live, r.sources_total) == (5, 5)
    assert r.live is True
    assert r.note is None


def test_a_crashing_fetcher_stays_in_the_denominator():
    r = _service(_detective=_boom)._fetch_posture()
    # THE DEFECT: this used to be (4, 4).
    assert (r.sources_live, r.sources_total) == (4, 5)
    assert len(r.sources) == 4
    assert r.note is not None
    assert "4 of 5" in r.note or "1 of 5" in r.note
    assert "Detective" in r.note
    # The label comes from the service's own fetcher list, not from `fn.__name__`. The
    # double here is called `_boom`; if the note said "boom" an operator would be hunting
    # for an AWS service that does not exist.
    assert "boom" not in r.note.lower()
    assert "floor" in r.note


def test_two_crashing_fetchers_are_both_named():
    r = _service(_detective=_boom, _macie=_boom)._fetch_posture()
    assert (r.sources_live, r.sources_total) == (3, 5)
    assert "2 of 5" in r.note
    assert "Detective" in r.note and "Macie" in r.note


def test_an_honest_not_enabled_source_is_not_reported_as_a_crash():
    r = _service(_detective=lambda: _not_enabled("detective"))._fetch_posture()
    assert (r.sources_live, r.sources_total) == (4, 5)
    assert len(r.sources) == 5  # it ANSWERED; it just contributed nothing
    assert r.note is not None
    assert "did not answer at all" not in r.note
    assert "4 of 5" in r.note
    assert "not a zero" in r.note


def test_every_source_live_and_unfloored_keeps_the_note_silent():
    # A caveat that fires when nothing is wrong is unfalsifiable. This is the negative
    # control for the three note limbs above.
    r = _service()._fetch_posture()
    assert r.note is None


def test_a_floored_source_still_discloses_its_floor_alongside_the_rest():
    floored = _ok("inspector", note="Walk stopped at the bound, so this is a floor.")
    r = _service(_inspector=lambda: floored, _detective=_boom)._fetch_posture()
    assert "floor" in r.note
    assert "Inspector" in r.note  # the per-source label
    assert "Detective" in r.note  # the crasher
    assert (r.sources_live, r.sources_total) == (4, 5)


def test_nothing_live_is_never_a_measured_zero():
    r = _service(
        _guardduty=lambda: _not_enabled("guardduty"),
        _macie=lambda: _not_enabled("macie"),
        _inspector=lambda: _not_enabled("inspector"),
        _access_analyzer=lambda: _not_enabled("access-analyzer"),
        _detective=lambda: _not_enabled("detective"),
    )._fetch_posture()
    assert r.live is False
    assert (r.sources_live, r.sources_total) == (0, 5)
    assert "No security services returned findings" in r.note


@pytest.mark.parametrize("crashers", [1, 2, 3, 4, 5])
def test_the_denominator_is_constant_whatever_crashes(crashers):
    names = ["_guardduty", "_macie", "_inspector", "_access_analyzer", "_detective"]
    r = _service(**{n: _boom for n in names[:crashers]})._fetch_posture()
    assert r.sources_total == 5
    assert r.sources_live == 5 - crashers

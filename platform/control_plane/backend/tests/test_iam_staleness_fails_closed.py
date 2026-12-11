"""An IAM role whose last use cannot be established is STALE, not fresh.

WHAT WAS WRONG, found 2026-11-13 while sweeping §6 obligation 1 of
`docs/ava-govern-control-plane-direction.md` ("no `except: return []` on a path whose
emptiness is read as a verdict"). `_is_stale` disagreed with itself about absence:

    if dt is None:       return True    # stale — reasoned and correct
    except Exception:    return False   # NOT stale — the opposite choice, same question

Staleness is the finding, so `False` is the flattering answer. The consumer is
`stale = has_access and _is_stale(last_activity_dt)`, which drives the
"Role(s) not used in over 90 days — consider deactivating stale access" recommendation.
So a `RoleLastUsed` value that could not be parsed produced a role reading as actively
used, with no recommendation — a role nobody could vouch for looked like one in good
standing.

WHY `True` IS THE RIGHT DIRECTION HERE and not an over-correction: the output is a
RECOMMENDATION, not an act. Over-recommending a review is visible and cheap; withholding
one is silent. That asymmetry is what makes the fail-closed direction correct for this
particular consumer, and it would not automatically hold for a path that revoked access.

THE SWEEP'S OTHER FINDINGS, recorded so nobody re-derives them: 45 `except → empty`
sites exist under `services/`, `api/` and `core/`. The nine returning a bare `False` were
examined individually and seven are correct — the guardrail probe (`False` = disabled, and
the probe is billable so off is the default), the path-jail check (`False` = violation,
fails closed), PagerDuty region/token validation, connector reachability. This was the one
instance where the flattering value was also the unverified one.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from services.govern_iam_service import _STALE_DAYS, _is_stale


def test_a_missing_timestamp_is_stale() -> None:
    """Pre-existing behaviour, pinned because the fix makes the exception arm match it."""
    assert _is_stale(None) is True


def test_an_UNPARSEABLE_timestamp_is_stale_not_fresh() -> None:
    """The defect. A value this function cannot evaluate must not read as recent use."""
    assert _is_stale("not-a-datetime") is True
    assert _is_stale(object()) is True
    assert _is_stale(12345) is True


def test_the_two_kinds_of_absence_now_AGREE() -> None:
    """The specific inconsistency that was the tell.

    Compared directly rather than asserted separately: the bug was not that either arm
    was wrong in isolation, it was that one function answered the same question two ways.
    """
    assert _is_stale(None) == _is_stale("unparseable") is True


def test_a_recent_timestamp_is_NOT_stale(monkeypatch) -> None:
    """The branch that keeps the fix from being a constant `True`.

    Without this, `return True` unconditionally would pass every other test in this file.
    """
    assert _is_stale(datetime.now(timezone.utc)) is False
    assert _is_stale(datetime.now(timezone.utc) - timedelta(days=1)) is False


def test_an_old_timestamp_IS_stale() -> None:
    assert _is_stale(datetime.now(timezone.utc) - timedelta(days=_STALE_DAYS + 1)) is True


def test_the_threshold_is_crossed_in_both_directions() -> None:
    """Straddles the boundary the code actually branches on.

    A fixture entirely on one side of `_STALE_DAYS` would pass against a mutated
    comparison operator.
    """
    now = datetime.now(timezone.utc)
    just_inside = now - timedelta(days=_STALE_DAYS - 1)
    just_outside = now - timedelta(days=_STALE_DAYS + 1)
    assert _is_stale(just_inside) is False
    assert _is_stale(just_outside) is True


def test_a_naive_datetime_is_treated_as_UTC_rather_than_raising() -> None:
    """The `tzinfo` normalisation, which is the only reason the try/except exists at all.

    A naive datetime is the common case from botocore in some paths; if this raised, every
    such role would land in the exception arm and read as stale for the wrong reason.
    """
    naive_recent = datetime.now(timezone.utc).replace(tzinfo=None)
    assert _is_stale(naive_recent) is False

    naive_old = (datetime.now(timezone.utc) - timedelta(days=_STALE_DAYS + 1)).replace(tzinfo=None)
    assert _is_stale(naive_old) is True


def test_the_parse_failure_is_LOGGED_not_swallowed(caplog) -> None:
    """A malformed RoleLastUsed from iam:GetRole is itself worth knowing about.

    Previously the exception vanished with no trace, so the wrong verdict had no
    accompanying signal that anything had gone wrong.
    """
    import logging

    with caplog.at_level(logging.WARNING, logger="services.govern_iam_service"):
        assert _is_stale("not-a-datetime") is True

    assert any("could not be evaluated" in r.message for r in caplog.records), (
        "the parse failure must leave a trace; a wrong-but-silent verdict is the defect"
    )
    # And it must say the staleness is UNPROVEN rather than measured, so a reader of the
    # log does not treat it as a finding.
    assert any("not a measured staleness finding" in r.getMessage() for r in caplog.records)

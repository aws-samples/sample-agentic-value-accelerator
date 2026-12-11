"""Two fixes that nothing else in the suite can fail for.

Both are REMOVALS of a guard, which is the dangerous shape: put the guard back and
every other test still passes while the dishonesty returns.

1. `_cache_note` used to stamp a cache age only when `live` was true. An UNMEASURED
   answer served from cache therefore arrived with no age at all, so "no OTel usage
   export detected" read identically whether it had just been measured or had sat in
   the cache for the rest of the TTL. The user cannot tell a fresh failure from a
   stale one, which is the entire purpose of the stamp.

2. `_p_guardduty` used to call `guardduty:ListDetectors` and stop. A detector
   existing proves GuardDuty is switched ON; it proves nothing about the read the
   tile stands behind, which is FINDINGS. The findings read was inferred from the
   detector's existence - reasoned, presented as measured. Existence is not coverage.
"""

from __future__ import annotations

import time

import pytest
from botocore.exceptions import ClientError

from services.govern_cost_resource_service import (
    ResourceCostResponse,
    _cache_note as _cost_resource_cache_note,
)
from services.govern_developer_ai_service import _cache_note as _developer_ai_cache_note
from services.govern_data_source_probes import (
    PROBE_SPECS,
    _classify_exception,
    _classify_reading,
    _p_guardduty,
)

# Never a real AWS account id in a test.
ACCOUNT = "123456789012"


def _resource_cost(live: bool, note=None) -> ResourceCostResponse:
    return ResourceCostResponse(
        period_start="2026-10-01", period_end="2026-10-14",
        live=live, source="cost-explorer-resources" if live else "unavailable-fallback",
        note=note,
    )


# ─────────── 1. the age stamp does not depend on `live` ───────────


@pytest.mark.parametrize("live", [True, False])
def test_a_stale_answer_is_stamped_whether_or_not_it_was_measured(live):
    """THE REGRESSION. `live=False` used to return unstamped, so an unmeasured answer
    could not be told apart from a fresh failure."""
    stale = _resource_cost(live=live, note="Resource-level granularity is not enabled")
    out = _cost_resource_cache_note(stale, cached_at=time.time() - 30)

    assert "Cached 30s ago" in (out.note or ""), (
        "a cached answer must disclose its age regardless of `live`; without this an "
        "unmeasured response is indistinguishable from a fresh failure"
    )
    # The loader's own disclosure survives: merged, never replaced.
    assert "Resource-level granularity is not enabled" in out.note
    # The cache holds the object get_or_load returned, so the stamp must not land on it.
    assert stale.note == "Resource-level granularity is not enabled"
    assert out is not stale


@pytest.mark.parametrize("live", [True, False])
def test_a_fresh_load_is_never_stamped_so_absence_of_a_stamp_means_fresh(live):
    """The age gate is load-bearing in the other direction: get_or_load stamps
    cached_at on a FRESH LOAD and a cache hit does not extend the expiry, so an age
    under the threshold really is a fresh read and must carry no stamp."""
    fresh = _resource_cost(live=live, note="Resource-level granularity is not enabled")
    out = _cost_resource_cache_note(fresh, cached_at=time.time())

    assert out is fresh
    assert "Cached" not in (out.note or "")


def test_an_unmeasured_answer_with_no_note_of_its_own_still_gets_the_age():
    """`note=None` from the loader must not swallow the stamp."""
    out = _cost_resource_cache_note(_resource_cost(live=False), cached_at=time.time() - 7)
    assert out.note == "Cached 7s ago"


def test_the_developer_ai_helper_carries_the_same_fix():
    """`get_usage` caches on `r.live or fully-probed`, so a live=False answer genuinely
    DOES sit in the cache and genuinely does age. This is the call site that proves the
    bug was reachable rather than theoretical."""
    from models.govern_developer_ai import DeveloperUsageResponse

    unmeasured = DeveloperUsageResponse(
        live=False, source="cloudwatch", note="No OTel usage export detected",
    )
    out = _developer_ai_cache_note(unmeasured, cached_at=time.time() - 45)

    assert "Cached 45s ago" in (out.note or "")
    assert "No OTel usage export detected" in out.note
    assert unmeasured.note == "No OTel usage export detected"


# ─────────── 2. the GuardDuty tile measures the findings read ───────────


_GUARDDUTY_SPEC = next(s for s in PROBE_SPECS if s.source_id == "guardduty")


class _GuardDuty:
    """Minimal stand-in. Records the calls so the probe cannot pass by not calling."""

    def __init__(self, detectors, deny_findings=False):
        self.detectors = detectors
        self.deny_findings = deny_findings
        self.calls: list[str] = []

    def list_detectors(self, **_):
        self.calls.append("ListDetectors")
        return {"DetectorIds": self.detectors}

    def list_findings(self, **kwargs):
        self.calls.append("ListFindings")
        assert kwargs.get("DetectorId"), "ListFindings requires a DetectorId"
        if self.deny_findings:
            raise ClientError(
                {"Error": {"Code": "AccessDeniedException",
                           "Message": f"User arn:aws:sts::{ACCOUNT}:assumed-role/ava is not "
                                      f"authorized to perform guardduty:ListFindings"}},
                "ListFindings",
            )
        return {"FindingIds": []}


def test_the_probe_actually_calls_listfindings_not_just_listdetectors():
    """THE REGRESSION. The old probe stopped at ListDetectors and inferred the rest."""
    client = _GuardDuty(["detector-1"])
    reading = _p_guardduty(client)

    assert client.calls == ["ListDetectors", "ListFindings"]
    status, detail = _classify_reading(_GUARDDUTY_SPEC, reading)
    assert status == "connected"
    assert "measured" in (detail or "")


def test_a_visible_detector_with_an_unreadable_findings_read_is_not_connected():
    """Existence is not coverage. This is the case the old probe reported as green:
    GuardDuty on, detector present, findings unreadable, tile says CONNECTED."""
    client = _GuardDuty(["detector-1"], deny_findings=True)

    with pytest.raises(ClientError) as caught:
        _p_guardduty(client)
    assert client.calls == ["ListDetectors", "ListFindings"]

    status, code, message, remediation = _classify_exception(caught.value)
    assert status == "access_denied"
    assert code == "AccessDeniedException"
    assert remediation == "grant-iam"
    # Every AWS error string reaching a response or a log is masked first.
    assert ACCOUNT not in (message or "")


def test_no_detector_still_reads_as_not_enabled_and_never_calls_listfindings():
    """ListFindings requires a DetectorId, and `zero_means_not_enabled` is the whole
    reason this tile can say "switched off here" rather than "clean estate"."""
    client = _GuardDuty([])
    reading = _p_guardduty(client)

    assert client.calls == ["ListDetectors"]
    status, detail = _classify_reading(_GUARDDUTY_SPEC, reading)
    assert status == "not_enabled"


def test_the_probe_publishes_no_finding_count():
    """A page length is not a total (see ProbeReading). MaxResults=1 can only say
    "the call was authorized", so there is no honest count to publish and claiming
    one would re-introduce the fabrication this change removes."""
    reading = _p_guardduty(_GuardDuty(["detector-1"]))
    assert reading.exact_count is None
    assert reading.unit == "detectors"


def test_the_spec_still_declares_an_action_both_iam_gates_can_parse():
    """The `api` string gained a second operation. Both gates read `^service:Operation`
    off the front of it, so the parsed action must still be ListDetectors - and the
    second call must still be visible to a human reading the tile."""
    import re

    assert re.match(r"^([a-z0-9-]+):([A-Za-z]+)", _GUARDDUTY_SPEC.api).groups() == (
        "guardduty", "ListDetectors",
    )
    assert "ListFindings" in _GUARDDUTY_SPEC.api
    assert _GUARDDUTY_SPEC.zero_means_not_enabled is True
    assert _GUARDDUTY_SPEC.billed_usd == 0.0

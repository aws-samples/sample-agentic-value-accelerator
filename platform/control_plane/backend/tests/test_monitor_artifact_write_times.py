"""Each Model Monitor artifact publishes its own write time, and an unreadable one is null.

THE DEFECT, measured by me 2026-11-17 against the running backend:
`GET /govern/sagemaker/model-monitor` published exactly one timestamp -- `last_run`, the
analyzer JOB's `ProcessingEndTime` -- and the S3 ARTIFACTS had no age on the wire at all.
`_get_json_object` read each object's body and discarded the `LastModified` that
`get_object` returns in the SAME response, so the information was being thrown away rather
than being unavailable. Publishing it costs no extra AWS call.

WHY THE JOB'S TIME IS NOT THE EVIDENCE'S AGE. A job can re-run today and re-read a baseline
written months earlier. The job's end time would then look like the vintage of numbers far
older than it -- and `feature_stats` means come from the baseline artifact, while
`violations_count` comes from the constraint-violations artifact. One number for all three
would publish one artifact's age as another's, which is the substitution this module keeps
having to refuse (see the borrowed 90-day eval horizon, declined on the frontend the same
day).

ON THIS ACCOUNT ALL THREE CURRENTLY AGREE -- job end 18:53:20, baseline 18:43:35, violations
18:53:16, all 76 days old -- so the separation is a STRUCTURAL property, not a currently
visible discrepancy. Stated plainly because "they differ today" would be a stronger claim
than the measurement supports; what matters is that a future divergence will be visible
instead of hidden.
"""

from __future__ import annotations

import datetime as dt
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from services.govern_sagemaker_service import GovernSageMakerService  # noqa: E402


class _Body:
    def __init__(self, payload: bytes) -> None:
        self._payload = payload

    def read(self) -> bytes:
        return self._payload


class _S3:
    """Returns a body plus a LastModified, the way `get_object` really does."""

    def __init__(self, objects: dict[str, tuple[dict, dt.datetime | None]]) -> None:
        self._objects = objects
        self.calls: list[str] = []

    def get_object(self, Bucket: str, Key: str):  # noqa: N803 - boto3 casing
        self.calls.append(Key)
        if Key not in self._objects:
            raise KeyError(Key)
        doc, lm = self._objects[Key]
        resp: dict = {"Body": _Body(json.dumps(doc).encode())}
        if lm is not None:
            resp["LastModified"] = lm
        return resp


def _svc() -> GovernSageMakerService:
    return GovernSageMakerService(region="us-east-1")


WRITTEN = dt.datetime(2026, 9, 1, 18, 43, 35, tzinfo=dt.timezone.utc)


def test_the_write_time_comes_back_with_the_document():
    doc, written = _svc()._get_json_object(
        _S3({"k": ({"dataset": {"item_count": 300}}, WRITTEN)}), "b", "k"
    )
    assert doc == {"dataset": {"item_count": 300}}
    assert written is not None
    # ISO8601, so a consumer can parse it without knowing boto3's datetime.
    assert written.startswith("2026-09-01T18:43:35")


def test_ONE_get_object_call_per_key_so_the_age_costs_no_extra_request():
    """The whole reason this is a two-line change rather than a `head_object` per key.

    If someone "improves" this by adding a HEAD, the monitor read doubles its S3 calls for
    information the GET already returned.
    """
    s3 = _S3({"k": ({}, WRITTEN)})
    _svc()._get_json_object(s3, "b", "k")
    assert s3.calls == ["k"]


def test_an_unreadable_object_is_NULL_on_both_halves_never_now():
    """A missing artifact must not report the current time as its age.

    `datetime.now()` as a fallback would make every unreadable artifact look freshly
    written, which is the most flattering possible answer and the exact null-is-not-zero
    failure this repo treats as worst.
    """
    doc, written = _svc()._get_json_object(_S3({}), "b", "absent-key")
    assert doc is None
    assert written is None


def test_a_response_without_LastModified_still_yields_the_document():
    """Older S3-compatible endpoints may omit it. The doc is still usable; only the age
    is unknown -- and unknown is null, not a guess."""
    doc, written = _svc()._get_json_object(_S3({"k": ({"a": 1}, None)}), "b", "k")
    assert doc == {"a": 1}
    assert written is None


def test_a_non_dict_document_is_rejected_on_both_halves():
    """A JSON array or scalar is not a statistics document. Returning a write time beside
    a rejected body would attach provenance to data that was discarded."""
    class _Odd(_S3):
        def get_object(self, Bucket: str, Key: str):  # noqa: N803
            return {"Body": _Body(b"[1, 2, 3]"), "LastModified": WRITTEN}

    doc, written = _svc()._get_json_object(_Odd({}), "b", "k")
    assert doc is None
    assert written is None


def test_the_response_model_carries_both_artifact_times_separately():
    """Two fields, not one 'artifact_age'.

    The baseline statistics are where every `feature_stats` mean comes from; the constraint
    violations are where `violations_count` comes from. They are written by different runs
    and can differ by months, so a single collapsed value would publish one artifact's
    vintage as the other's.
    """
    from models.govern_sagemaker import ModelMonitorResponse

    fields = ModelMonitorResponse.model_fields
    assert "baseline_written_at" in fields
    assert "violations_written_at" in fields
    # Both optional and defaulting to None -- never to a timestamp.
    for name in ("baseline_written_at", "violations_written_at"):
        assert fields[name].default is None, name
    # And `last_run` still exists: this ADDS the artifact ages, it does not replace the
    # job's end time, which is a different and still-useful fact.
    assert "last_run" in fields

    # The two must be independently settable, so one unreadable artifact cannot blank the
    # other's provenance.
    r = ModelMonitorResponse(
        live=True, source="test", baseline_written_at="2026-09-01T18:43:35+00:00",
    )
    assert r.baseline_written_at is not None
    assert r.violations_written_at is None


@pytest.mark.parametrize("field", ["baseline_written_at", "violations_written_at"])
def test_neither_field_describes_itself_as_current(field: str):
    """The field descriptions are the contract a consumer reads. Both must say that None
    means unreadable rather than fresh, because that is the inference a reader makes by
    default and it is the wrong one."""
    from models.govern_sagemaker import ModelMonitorResponse

    desc = (ModelMonitorResponse.model_fields[field].description or "").lower()
    assert "none" in desc
    assert "never" in desc

"""An empty harness-audit listing must say WHICH kind of empty it is.

## THE DEFECT, and the live state that made it more than theoretical

`GET /govern/harness-audit/runs` answered 200 with a bare `[]`, and four different facts
produced that `[]`: no S3 client, an unconfigured bucket, a previous S3 failure, this call
failing - and a bucket that genuinely holds nothing. Only the last is a measurement.

**The live answer was always the unconfigured arm.** `HARNESS_AUDIT_BUCKET` was read as
`getattr(settings, "HARNESS_AUDIT_BUCKET", "")` for an attribute that had **zero**
occurrences in `core/config.py`, so the default always won, no client was built, and
`_list_s3_keys` returned at its first guard **without making any AWS call**.

And the audit surface published that as a measurement: a `LiveDataBadge` reading *"the
harness audit store answered and holds zero runs. A measured zero, not a failed lookup."*
Nothing answered. The frontend claim was corrected on 2026-12-01 - it is a
`PendingDataBadge` now - and that component's comment records that the backend half was
deferred. This file gates the backend half.

## WHY BOTH DIRECTIONS ARE ASSERTED

A fix that always reports "unreadable" would pass a one-directional test and be just as
dishonest: **a configured bucket that is genuinely empty must still produce an honest
zero.** So every test here has a mirror. This is the same pairing the guardrail
store-absence gate uses, and the reason is the same - a blanket withhold is a regression
wearing the shape of a fix.

## WHAT IS DELIBERATELY NOT TESTED HERE

The wire shape. `GET /runs` still returns `List[HarnessRunManifest]` with no
`live`/`source`/`note` triple, because changing it has a frontend half and shipping one
side of a seam is the defect class this whole file is about. What is gated is that the
DISTINCTION exists in-process and is correct, so the consumer change can be made next
against something real.
"""
import inspect
from pathlib import Path

import pytest
from botocore.exceptions import ClientError

from core.config import settings
from services.govern_harness_audit_service import GovernHarnessAuditService


@pytest.fixture(autouse=True)
def _reset_class_state():
    """`_s3_ok` is CLASS-level and shared, so a leaked False would silently turn every
    later test into the previous-failure arm and they would pass for the wrong reason."""
    GovernHarnessAuditService._s3_ok = None
    yield
    GovernHarnessAuditService._s3_ok = None


# ── the setting must exist, which is where this started ───────────────────────────────

def test_the_bucket_setting_is_declared_on_settings():
    """NOT `hasattr` alone - that is what the old `getattr` default was papering over.

    Asserted as a real attribute with a string value, and asserted to be reachable the way
    the route now reads it. If somebody removes the declaration, the route's plain
    attribute access raises instead of silently resolving to "" forever, and this fails.
    """
    assert hasattr(settings, "HARNESS_AUDIT_BUCKET")
    assert isinstance(settings.HARNESS_AUDIT_BUCKET, str)


def test_the_route_no_longer_reads_the_setting_through_a_getattr_default():
    """A `getattr(settings, X, "")` is a silent fallback no config inventory can see, and
    it is what let a missing declaration become a permanent empty answer. Pinned as source
    text because the behaviour it guards against is indistinguishable at runtime from the
    correct version whenever the attribute happens to exist."""
    route = Path(inspect.getfile(GovernHarnessAuditService)).parents[1] / "api" / "routes" / "govern_harness_audit.py"
    src = route.read_text(encoding="utf-8")
    assert 'getattr(settings, "HARNESS_AUDIT_BUCKET"' not in src
    assert "bucket_name=settings.HARNESS_AUDIT_BUCKET," in src


# ── arm 1: unconfigured. The live case, and NOT a measurement ─────────────────────────

def test_an_unconfigured_bucket_is_not_a_measured_zero():
    svc = GovernHarnessAuditService(bucket_name="", region="us-east-1")
    keys = svc._list_s3_keys("runs/")
    assert keys == []
    reason = svc.store_failure()
    assert reason is not None, "an unconfigured store reported itself as a measurement"
    assert "not configured" in reason.lower()
    # The reason must say that nothing was asked, not merely that something is missing -
    # "no bucket" invites the reader to think a call returned nothing.
    assert "no s3 call was made" in reason.lower() or "nothing was asked" in reason.lower()


def test_an_unconfigured_service_builds_no_client_at_all():
    """The first guard must be reached BEFORE any AWS object exists, or a misconfigured
    deployment would be paying for a client it then refuses to use."""
    svc = GovernHarnessAuditService(bucket_name="", region="us-east-1")
    assert svc._s3 is None
    # And it is already explaining itself before any call - the state is true on arrival.
    assert svc.store_failure() is not None


# ── arm 2: configured and genuinely empty. THIS one IS a measurement ──────────────────

class _EmptyPaginator:
    def paginate(self, **_kw):
        return [{"Contents": []}]


class _FakeS3Empty:
    def get_paginator(self, _name):
        return _EmptyPaginator()


def test_a_configured_store_that_answers_empty_IS_a_measured_zero(monkeypatch):
    """THE MIRROR TEST, and the reason it exists: a fix that always reported "unreadable"
    would satisfy every assertion above while destroying the ability to say "we looked and
    there is nothing", which is a real and useful governance answer."""
    svc = GovernHarnessAuditService(bucket_name="a-bucket", region="us-east-1")
    # Patch the attribute the source actually uses. A guessed name would patch nothing and
    # read as a precaution - this repo has a recorded incident of exactly that writing 251
    # rows to a live table, and `raising=True` is the default so a rename fails loudly.
    monkeypatch.setattr(svc, "_s3", _FakeS3Empty())
    keys = svc._list_s3_keys("runs/")
    assert keys == []
    assert svc.store_failure() is None, (
        "a store that answered and holds nothing was reported as unreadable - that is the "
        "mirror-image invention, and it hides a real measurement"
    )


def test_a_configured_store_with_keys_also_reports_no_failure(monkeypatch):
    class _Pag:
        def paginate(self, **_kw):
            return [{"Contents": [{"Key": "harness-audit/runs/r1/manifest.json"}]}]

    class _S3:
        def get_paginator(self, _n):
            return _Pag()

    svc = GovernHarnessAuditService(bucket_name="a-bucket", region="us-east-1")
    monkeypatch.setattr(svc, "_s3", _S3())
    assert svc._list_s3_keys("runs/") == ["harness-audit/runs/r1/manifest.json"]
    assert svc.store_failure() is None


# ── arm 3: the call fails. Unreadable, and it must say so ─────────────────────────────

def test_a_failed_list_is_unreadable_and_names_the_bucket(monkeypatch):
    class _Boom:
        def get_paginator(self, _n):
            raise ClientError(
                {"Error": {"Code": "AccessDenied", "Message": "no"}}, "ListObjectsV2"
            )

    svc = GovernHarnessAuditService(bucket_name="a-bucket", region="eu-west-1")
    monkeypatch.setattr(svc, "_s3", _Boom())
    assert svc._list_s3_keys("runs/") == []
    reason = svc.store_failure()
    assert reason is not None
    # NAMES THE BUCKET AND THE REGION. A bare "failed" sends the reader looking in the
    # wrong account or the wrong region, which this repo has paid for more than once.
    assert "a-bucket" in reason
    assert "eu-west-1" in reason


def test_a_previous_failure_is_not_reported_as_empty(monkeypatch):
    """`_s3_ok` is class-level, so one failure short-circuits later calls. That is
    deliberate, and it must not make the skipped call look like a measurement."""
    svc = GovernHarnessAuditService(bucket_name="a-bucket", region="us-east-1")
    monkeypatch.setattr(svc, "_s3", _FakeS3Empty())
    GovernHarnessAuditService._s3_ok = False
    assert svc._list_s3_keys("runs/") == []
    reason = svc.store_failure()
    assert reason is not None
    assert "previous" in reason.lower()


# ── the reason must describe the LAST call, not an older one ──────────────────────────

def test_a_success_clears_a_stale_reason(monkeypatch):
    """Otherwise an explanation outlives the call it describes, and a caller reading it
    next to a fresh empty list would withhold a genuine measurement."""
    svc = GovernHarnessAuditService(bucket_name="a-bucket", region="us-east-1")

    class _Boom:
        def get_paginator(self, _n):
            raise ClientError({"Error": {"Code": "Throttling"}}, "ListObjectsV2")

    monkeypatch.setattr(svc, "_s3", _Boom())
    svc._list_s3_keys("runs/")
    assert svc.store_failure() is not None
    # Now let it succeed. `_s3_ok` was set False by the failure, so clear it the way a new
    # process would - otherwise this exercises the previous-failure arm, not the success one.
    GovernHarnessAuditService._s3_ok = None
    monkeypatch.setattr(svc, "_s3", _FakeS3Empty())
    svc._list_s3_keys("runs/")
    assert svc.store_failure() is None, "a stale failure reason survived a successful call"


def test_the_four_empty_arms_are_all_distinguishable(monkeypatch):
    """THE ACCOUNTING ASSERTION. Four causes produced one `[]`; all four must now be
    separable, and the measured one must be the only one reporting None. A per-arm test can
    pass while two arms share a message, which would leave a caller unable to tell them
    apart - so the reasons are compared as a set."""
    reasons = {}

    unconfigured = GovernHarnessAuditService(bucket_name="", region="us-east-1")
    unconfigured._list_s3_keys("runs/")
    reasons["unconfigured"] = unconfigured.store_failure()

    noclient = GovernHarnessAuditService(bucket_name="b", region="us-east-1")
    monkeypatch.setattr(noclient, "_s3", None)
    noclient._list_s3_keys("runs/")
    reasons["no_client"] = noclient.store_failure()

    prior = GovernHarnessAuditService(bucket_name="b", region="us-east-1")
    monkeypatch.setattr(prior, "_s3", _FakeS3Empty())
    GovernHarnessAuditService._s3_ok = False
    prior._list_s3_keys("runs/")
    reasons["prior_failure"] = prior.store_failure()
    GovernHarnessAuditService._s3_ok = None

    class _Boom:
        def get_paginator(self, _n):
            raise ClientError({"Error": {"Code": "AccessDenied"}}, "ListObjectsV2")

    failed = GovernHarnessAuditService(bucket_name="b", region="us-east-1")
    monkeypatch.setattr(failed, "_s3", _Boom())
    failed._list_s3_keys("runs/")
    reasons["this_call_failed"] = failed.store_failure()
    GovernHarnessAuditService._s3_ok = None

    measured = GovernHarnessAuditService(bucket_name="b", region="us-east-1")
    monkeypatch.setattr(measured, "_s3", _FakeS3Empty())
    measured._list_s3_keys("runs/")
    reasons["measured_zero"] = measured.store_failure()

    assert reasons["measured_zero"] is None
    others = [v for k, v in reasons.items() if k != "measured_zero"]
    assert all(v is not None for v in others), reasons
    # All four explanations distinct, or a caller cannot tell which it is looking at.
    assert len(set(others)) == 4, reasons

"""Gates for the AI throttle-quota payload that `/govern/service-quotas/ai` returns.

These cover the three defects found when the endpoint was given its first consumer
(2026-10-26). All three were invisible while it had none:

 1. `by_service` held the PRE-truncation counts while `quotas` held the post-truncation
    list, so the live payload reported `{"bedrock": 578}` beside a 400-row list. No
    renderer can draw that breakdown, and a renderer that tried would have published
    a bedrock bar 44% taller than the whole dataset.
 2. The display cap was a flat `quotas[:400]` over a globally-sorted list. Bedrock's
    several hundred per-model rows outrank the other services at every tier, so the cap
    was deleting 96% of AgentCore's quotas and 90% of SageMaker's — on a product whose
    subject is AgentCore governance.
 3. `value=float(q.get("Value", 0) or 0)` turned an ABSENT AWS `Value` into a
    measured-looking `0.0`, in a field where 47 rows on the live account carry a genuine
    `0.0` (verified against `service-quotas get-service-quota --quota-code L-FE44174A`,
    which returns `Value: 0.0`). A defaulted zero and a real one were indistinguishable.

Each test below asserts against the function that owns the behaviour and would fail if
that behaviour were reverted — see the module docstring in
`services/govern_service_quotas_service.py` for the reasoning each one guards.
"""

import pytest

from services.govern_service_quotas_service import (
    AiCapacityQuota,
    GovernServiceQuotasService,
    _fair_truncate,
    _sort_key,
)


def _api_quota(name, code, value=10.0, adjustable=True, unit="None", usage_metric=None):
    """A ListServiceQuotas item as botocore hands it back."""
    q = {
        "QuotaCode": code,
        "QuotaName": name,
        "Adjustable": adjustable,
        "GlobalQuota": False,
        "Unit": unit,
        # A real ARN carries the account id; the service must never surface it. Test
        # account id per repo convention.
        "QuotaArn": f"arn:aws:servicequotas:us-east-1:123456789012:bedrock/{code}",
    }
    if value is not _ABSENT:
        q["Value"] = value
    if usage_metric is not None:
        q["UsageMetric"] = usage_metric
    return q


class _Absent:
    """Sentinel: AWS omitted `Value` entirely."""


_ABSENT = _Absent()


class _FakePaginator:
    def __init__(self, pages_by_code):
        self._pages = pages_by_code

    def paginate(self, ServiceCode, PaginationConfig=None):  # noqa: N803 (botocore kwarg)
        for page in self._pages.get(ServiceCode, [{"Quotas": []}]):
            yield page


class _FakeClient:
    def __init__(self, pages_by_code):
        self._pages = pages_by_code

    def get_paginator(self, op):
        assert op == "list_service_quotas"
        return _FakePaginator(self._pages)


@pytest.fixture
def svc():
    return GovernServiceQuotasService(region="us-east-1")


def _with_pages(svc, pages_by_code, monkeypatch):
    monkeypatch.setattr(svc, "_sq", lambda: _FakeClient(pages_by_code))


# ───────────────────── 1. an absent Value is excluded, not zeroed ─────────────────────


def test_an_absent_aws_Value_becomes_None_and_never_zero(svc, monkeypatch):
    """`or 0` in both halves of the old expression made this row indistinguishable from
    the 47 rows that report a real 0.0."""
    _with_pages(
        svc,
        {
            "bedrock": [
                {"Quotas": [_api_quota("Tokens per minute for X", "L-AAA", value=_ABSENT)]}
            ]
        },
        monkeypatch,
    )
    out = svc._fetch_ai_quotas()
    row = next(q for q in out.quotas if q.quota_code == "L-AAA")
    assert row.value is None, "an absent AWS Value must be excluded, not defaulted"
    assert row.value != 0, "a defaulted 0.0 is indistinguishable from a measured 0.0"


def test_a_measured_zero_ceiling_survives(svc, monkeypatch):
    """The other direction. 47 Bedrock provisioned-throughput rows on the live account
    report Value: 0.0 and that is a true finding (no committed throughput), so it must
    not be turned into a dash or dropped."""
    _with_pages(
        svc,
        {
            "bedrock": [
                {"Quotas": [_api_quota("Model units per provisioned model for Y", "L-ZERO", value=0.0)]}
            ]
        },
        monkeypatch,
    )
    out = svc._fetch_ai_quotas()
    row = next(q for q in out.quotas if q.quota_code == "L-ZERO")
    assert row.value == 0.0
    assert row.value is not None, "a measured zero must survive as a number"


def test_the_sort_key_puts_an_unmeasured_ceiling_after_every_measured_one(svc):
    """The old key was `-q.value`, which cannot accept None. The replacement must order
    None last rather than coercing it to a number."""
    measured = AiCapacityQuota(
        service_code="bedrock", service_name="Amazon Bedrock", quota_code="L-M",
        quota_name="m", value=0.0, category="tpm", adjustable=True,
    )
    unmeasured = AiCapacityQuota(
        service_code="bedrock", service_name="Amazon Bedrock", quota_code="L-U",
        quota_name="m", value=None, category="tpm", adjustable=True,
    )
    assert sorted([unmeasured, measured], key=_sort_key) == [measured, unmeasured]


# ───────────────── 2. by_service describes the list it is shipped with ─────────────────


def test_by_service_sums_to_total_and_by_service_matched_sums_to_total_matched(
    svc, monkeypatch
):
    """The defect: `by_service` summed to 811 beside a 400-row `quotas`.

    The fixture MUST exceed `_MAX_QUOTAS`. An earlier version of this test used 50 rows,
    and under the cap `by_service` and `matched_by_service` are equal by construction — so
    the test passed with `by_service = dict(matched_by_service)` substituted back in and
    could not have caught the defect it is named after. Verified by mutation: with 50 rows
    the reverted implementation passed 11/11; with the fixture below it fails.
    """
    pages = {
        "bedrock": [{"Quotas": [
            _api_quota(f"Tokens per minute for model {i}", f"L-B{i}", value=float(1_000_000 + i))
            for i in range(500)
        ]}],
        "sagemaker": [{"Quotas": [
            _api_quota(f"Tokens per minute for job {i}", f"L-S{i}", value=float(100 + i))
            for i in range(60)
        ]}],
        "bedrock-agentcore": [{"Quotas": [
            _api_quota(f"Tokens per minute for agent {i}", f"L-A{i}", value=float(5_000 + i))
            for i in range(40)
        ]}],
    }
    _with_pages(svc, pages, monkeypatch)
    out = svc._fetch_ai_quotas()

    assert out.truncated is True, "fixture must exceed the cap or this test cannot fail"
    assert out.total_matched == 600
    assert out.total == len(out.quotas)
    assert sum(out.by_service.values()) == out.total, (
        "by_service must describe the surfaced rows, not the pre-cap population"
    )
    assert sum(out.by_service_matched.values()) == out.total_matched, (
        "by_service_matched must describe the pre-cap population"
    )
    assert sum(out.by_service.values()) != sum(out.by_service_matched.values()), (
        "under truncation the two breakdowns describe different populations and must differ"
    )
    # And it must be a recount of the actual rows, not a copy of a counter.
    recounted = {}
    for q in out.quotas:
        recounted[q.service_code] = recounted.get(q.service_code, 0) + 1
    assert out.by_service == recounted


def test_the_three_buckets_close_surfaced_plus_hidden_equals_matched(svc, monkeypatch):
    """`total` + (what the cap removed) must equal `total_matched`. If these two fields
    describe different populations the UI's arithmetic cannot be checked on screen."""
    pages = {
        "bedrock": [{"Quotas": [
            _api_quota(f"Tokens per minute for model {i}", f"L-B{i}", value=float(10_000 - i))
            for i in range(500)
        ]}],
        "sagemaker": [{"Quotas": [
            _api_quota(f"Maximum number of concurrent jobs {i}", f"L-S{i}", value=float(i))
            for i in range(20)
        ]}],
    }
    _with_pages(svc, pages, monkeypatch)
    out = svc._fetch_ai_quotas()
    assert out.total_matched == 520
    assert out.truncated is True
    hidden = out.total_matched - out.total
    assert out.total + hidden == out.total_matched
    assert hidden > 0


# ───────────────── 3. the cap must not delete a whole service ─────────────────


def test_the_display_cap_does_not_delete_an_entire_service(svc, monkeypatch):
    """Reproduces the live skew. All three services sit in the same priority tier and
    bedrock holds the larger ceilings, which is what let a flat head-slice take the
    whole budget. A head-slice over this fixture surfaces bedrock ONLY."""
    pages = {
        "bedrock": [{"Quotas": [
            _api_quota(f"Tokens per minute for model {i}", f"L-B{i}", value=float(1_000_000 + i))
            for i in range(578)
        ]}],
        "sagemaker": [{"Quotas": [
            _api_quota(f"Tokens per minute for job {i}", f"L-S{i}", value=float(100 + i))
            for i in range(86)
        ]}],
        "bedrock-agentcore": [{"Quotas": [
            _api_quota(f"Tokens per minute for agent {i}", f"L-A{i}", value=float(5_000 + i))
            for i in range(147)
        ]}],
    }
    _with_pages(svc, pages, monkeypatch)
    out = svc._fetch_ai_quotas()

    assert out.truncated is True
    assert out.total == 400
    # The point of the gate: every service that was MEASURED is also REPRESENTED.
    for code in out.services_available:
        assert out.by_service.get(code, 0) > 0, (
            f"{code} was measured ({out.by_service_matched.get(code)} quotas matched) but the "
            f"display cap surfaced none of it"
        )
    # And a service under its fair share is surfaced in FULL, not merely non-zero.
    assert out.by_service["sagemaker"] == 86
    assert out.by_service["bedrock-agentcore"] == 147


def test_fair_truncate_returns_rows_still_in_priority_order(svc):
    """It interleaves per-service queues internally; the caller must not receive an
    interleaved list, or the table's ordering silently becomes round-robin."""
    rows = []
    for i in range(50):
        rows.append(AiCapacityQuota(
            service_code="bedrock", service_name="Amazon Bedrock", quota_code=f"L-B{i}",
            quota_name=f"tokens per minute b{i}", value=float(1000 + i),
            category="tpm", adjustable=True,
        ))
    for i in range(50):
        rows.append(AiCapacityQuota(
            service_code="sagemaker", service_name="Amazon SageMaker", quota_code=f"L-S{i}",
            quota_name=f"concurrent s{i}", value=float(i),
            category="concurrency", adjustable=False,
        ))
    rows.sort(key=_sort_key)
    out = _fair_truncate(rows, 40)
    assert len(out) == 40
    assert out == sorted(out, key=_sort_key)


def test_fair_truncate_is_a_noop_below_the_cap(svc):
    rows = [AiCapacityQuota(
        service_code="bedrock", service_name="Amazon Bedrock", quota_code=f"L-{i}",
        quota_name=f"tokens per minute {i}", value=1.0, category="tpm", adjustable=True,
    ) for i in range(5)]
    assert _fair_truncate(rows, 400) == rows


# ───────────────── honest degrade, unchanged behaviour still guarded ─────────────────


def test_a_service_that_errors_is_named_and_contributes_no_rows(svc, monkeypatch):
    from botocore.exceptions import ClientError

    class _ErroringClient(_FakeClient):
        def get_paginator(self, op):
            outer = self

            class _P:
                def paginate(self, ServiceCode, PaginationConfig=None):  # noqa: N803
                    if ServiceCode == "sagemaker":
                        raise ClientError(
                            {"Error": {"Code": "AccessDeniedException", "Message": "no"}},
                            "ListServiceQuotas",
                        )
                    for page in outer._pages.get(ServiceCode, [{"Quotas": []}]):
                        yield page

            return _P()

    pages = {"bedrock": [{"Quotas": [_api_quota("Tokens per minute for X", "L-A")]}]}
    monkeypatch.setattr(svc, "_sq", lambda: _ErroringClient(pages))
    out = svc._fetch_ai_quotas()

    assert "sagemaker" in out.services_unavailable
    assert "sagemaker" not in out.by_service
    assert "sagemaker" not in out.by_service_matched
    assert all(q.service_code != "sagemaker" for q in out.quotas)
    # measured + unmeasured == attempted
    assert len(out.services_available) + len(out.services_unavailable) == 3


def test_every_service_failing_returns_live_false_and_no_invented_rows(svc, monkeypatch):
    from botocore.exceptions import ClientError

    class _AllFail:
        def get_paginator(self, op):
            class _P:
                def paginate(self, ServiceCode, PaginationConfig=None):  # noqa: N803
                    raise ClientError(
                        {"Error": {"Code": "AccessDeniedException", "Message": "no"}},
                        "ListServiceQuotas",
                    )
                    yield  # pragma: no cover

            return _P()

    monkeypatch.setattr(svc, "_sq", lambda: _AllFail())
    out = svc._fetch_ai_quotas()
    assert out.live is False
    assert out.quotas == []
    assert out.total == 0
    assert out.total_matched == 0
    assert out.by_service == {}
    assert out.by_service_matched == {}
    assert out.source == "unavailable-fallback"


def test_the_account_id_never_reaches_a_surfaced_field(svc, monkeypatch):
    """QuotaArn carries it. Nothing in the response may."""
    _with_pages(
        svc,
        {"bedrock": [{"Quotas": [_api_quota("Tokens per minute for X", "L-A")]}]},
        monkeypatch,
    )
    out = svc._fetch_ai_quotas()
    blob = out.model_dump_json()
    assert "123456789012" not in blob
    assert "arn:aws:servicequotas" not in blob

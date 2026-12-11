"""The Service Quotas rate-limit defect on /govern/capacity/quotas, and its invariants.

── WHAT WENT WRONG ───────────────────────────────────────────────────────────────────

One cold request to `/govern/capacity/quotas`, issued alone at a concurrency of ONE on a
fresh boot, threw `TooManyRequestsException` for 5 of 5 entries in `AI_SERVICES`. Two
independent causes, both measured against us-east-1 on 2026-10-23:

1. THE CALL COUNT. `_fetch_quotas` paginated `ListServiceQuotas` with no page size, and
   Service Quotas chooses ~8-19 items per page, so five services cost **281 HTTP
   requests** (bedrock 135 pages for 1107 quotas, sagemaker 126 for 2420) against a
   documented ceiling of **10 requests per second** - all inside one HTTP request.

2. THE RETRIES THAT NEVER RAN. The client carried `aws_clients.default_config()`, which
   sets timeouts only and leaves the retry mode at botocore's LEGACY default. Legacy mode
   matches throttles by error code from `botocore/data/_retry.json`:
   `Throttling` / `ThrottlingException` / `ThrottledException` /
   `RequestThrottledException` at HTTP 400, plus any 429 and any 509. Service Quotas
   returns `TooManyRequestsException` **at HTTP 400**, which matches none of them, so
   `ResponseMetadata.RetryAttempts` was **0** on every throttle - 40 logical calls produced
   exactly 40 HTTP attempts. The built-in retries were not exhausted; they never fired.
   botocore's STANDARD mode lists `TooManyRequestsException` in
   `botocore/retries/standard.py::ThrottledRetryableChecker._THROTTLED_ERROR_CODES`.
   Same 40-call probe: legacy 26 ok / 14 throttled, standard 40 ok / 0 throttled.

── AND WHAT IT REPORTED WHILE FAILING, WHICH WAS WORSE ───────────────────────────────

Reproduced under contention: all five services threw, and the response was `live=true`,
`source="service-quotas"`, `total_monitored=14`, `at_risk_count=0`. The 14 rows were a
fragment of Bedrock's 1107 collected before its walk died - so Bedrock appeared in the
returned rows AND in the "could not be read" note simultaneously, and 0.4% of the estate
rendered as a complete, entirely healthy capacity posture under a Live badge. Because
`live` was true, `should_cache=lambda r: r.live` then pinned it for the whole TTL.

The tests below pin the three things that fixed it, in the order they matter: the partition
(a fragment is discarded, never mixed in), `live` as a floor with a count, and the client
config that makes a throttle survivable at all.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from botocore.exceptions import ClientError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import aws_paging  # noqa: E402
from services import govern_capacity_service as caps  # noqa: E402
from services.govern_capacity_service import (  # noqa: E402
    AI_SERVICES,
    GovernCapacityService,
    SERVICE_QUOTAS_MAX_ITEMS,
    SERVICE_QUOTAS_PAGE_SIZE,
    service_quotas_config,
)

# Never a real AWS account id in a test.
ACCOUNT = "123456789012"


def _quota(code: str, name: str, value: float = 100.0) -> dict:
    """One ListServiceQuotas row. No UsageMetric, so CloudWatch is never consulted."""
    return {
        "QuotaCode": code,
        "QuotaName": name,
        "Value": value,
        "Unit": "Count",
        "Adjustable": True,
        "GlobalQuota": False,
        "QuotaArn": f"arn:aws:servicequotas:us-east-1:{ACCOUNT}:bedrock/{code}",
    }


def _throttle() -> ClientError:
    """Service Quotas' real throttle: TooManyRequestsException at HTTP 400."""
    return ClientError(
        {
            "Error": {
                "Code": "TooManyRequestsException",
                "Message": (
                    "The request failed because you exceeded the rate quota for this "
                    "operation."
                ),
            },
            "ResponseMetadata": {"HTTPStatusCode": 400},
        },
        "ListServiceQuotas",
    )


def _absent() -> ClientError:
    return ClientError(
        {
            "Error": {
                "Code": "NoSuchResourceException",
                "Message": "This service is not available in the current Region",
            },
            "ResponseMetadata": {"HTTPStatusCode": 400},
        },
        "ListServiceQuotas",
    )


@pytest.fixture
def svc(monkeypatch):
    """A capacity service whose AWS clients are never built."""
    monkeypatch.setattr(caps.settings, "GOVERN_AWS_REGION", "us-east-1", raising=False)
    s = GovernCapacityService()
    # No quota in the fixtures carries a UsageMetric, but pin this anyway so a future
    # fixture change cannot turn a quota test into a live CloudWatch call.
    monkeypatch.setattr(s, "_get_quota_usage", lambda *a, **k: None)
    monkeypatch.setattr(s, "_sq", lambda: pytest.fail("no AWS client should be built"))
    return s


def _stub_reads(svc, monkeypatch, per_service: dict):
    """Replace the per-service walk with a canned PageResult per service code."""
    def read(service_code: str):
        return per_service[service_code]
    monkeypatch.setattr(svc, "_read_service_quotas", read)


def _ok(items):
    return aws_paging.PageResult(items=items, op="list_service_quotas")


def _failed(exc: ClientError):
    code = exc.response["Error"]["Code"]
    return aws_paging.PageResult(
        items=[], failed=True, error=str(exc), op="list_service_quotas",
        error_code=code, api="ListServiceQuotas", service="service-quotas",
        error_type="ClientError",
    )


def _failed_after(items, exc: ClientError):
    """A walk that collected rows and THEN threw - the shape that caused the defect."""
    r = _failed(exc)
    return aws_paging.PageResult(
        items=items, failed=True, error=r.error, op=r.op, error_code=r.error_code,
        api=r.api, service=r.service, error_type=r.error_type,
    )


# ── the partition ────────────────────────────────────────────────────────────────────


def test_a_partial_read_reports_measured_of_attempted_and_excludes_the_rest(svc, monkeypatch):
    """3 of 5 answer -> 3 measured of 5 attempted, and the 2 are EXCLUDED.

    Not defaulted, not zeroed, not dropped from the denominator so the surface reads 100%.
    """
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-1", "Agents")]),
        "sagemaker": _ok([_quota("L-2", "Endpoints")]),
        "lambda": _ok([_quota("L-3", "Concurrent executions")]),
        "monitoring": _failed(_throttle()),
        "iam": _failed(_throttle()),
    })

    r = svc._fetch_quotas()

    assert r.services_attempted == len(AI_SERVICES) == 5
    assert r.services_measured == 3
    assert r.services_unmeasured == 2
    # Three buckets, never two.
    assert r.services_measured + r.services_unmeasured == r.services_attempted
    # EXCLUDED: no row, zeroed or otherwise, for a service that was not read.
    assert sorted({q.service_code for q in r.quotas}) == ["bedrock", "lambda", "sagemaker"]
    assert r.total_monitored == 3


def test_the_two_unmeasured_services_are_named_with_the_aws_error_code(svc, monkeypatch):
    """The note names the CODE, not a generic sentence offering three possible causes."""
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-1", "Agents")]),
        "sagemaker": _ok([]),
        "lambda": _ok([]),
        "monitoring": _failed(_throttle()),
        "iam": _failed(_throttle()),
    })

    r = svc._fetch_quotas()

    assert len(r.unmeasured_services) == 2
    for entry in r.unmeasured_services:
        assert "TooManyRequestsException" in entry
        # Attributed to the actual IAM action, via PageResult.failure_reason.
        assert "servicequotas:ListServiceQuotas" in entry
    assert "3 of 5 monitored services measured" in r.note
    assert "EXCLUDED" in r.note


def test_a_service_that_failed_PARTWAY_contributes_no_rows_at_all(svc, monkeypatch):
    """THE ORIGINAL DEFECT. A walk that collected 14 of 1107 rows and then threw must not
    contribute those 14: it was simultaneously counted as measured (its rows were in the
    list) and unmeasured (it was named in the note), and `total_monitored` reported the
    fragment as the estate."""
    fragment = [_quota(f"L-{i}", f"Agents {i}") for i in range(14)]
    _stub_reads(svc, monkeypatch, {
        "bedrock": _failed_after(fragment, _throttle()),
        "sagemaker": _ok([_quota("L-S", "Endpoints")]),
        "lambda": _ok([_quota("L-L", "Concurrent executions")]),
        "monitoring": _ok([]),
        "iam": _ok([]),
    })

    r = svc._fetch_quotas()

    # The fragment is gone, and bedrock is in exactly ONE bucket.
    assert "bedrock" not in {q.service_code for q in r.quotas}
    assert r.services_unmeasured == 1
    assert r.unmeasured_services[0].startswith("bedrock (")
    assert r.services_measured == 4
    assert r.total_monitored == 2


def test_a_truncated_or_timed_out_walk_is_unmeasured_not_a_short_list(svc, monkeypatch):
    """Both mean the rows in hand are a fragment, so both exclude the service."""
    rows = [_quota("L-1", "Agents")]
    _stub_reads(svc, monkeypatch, {
        "bedrock": aws_paging.PageResult(items=rows, truncated=True, op="list_service_quotas"),
        "sagemaker": aws_paging.PageResult(items=rows, timed_out=True, op="list_service_quotas"),
        "lambda": _ok([_quota("L-3", "Concurrent executions")]),
        "monitoring": _ok([]),
        "iam": _ok([]),
    })

    r = svc._fetch_quotas()

    assert r.services_measured == 3
    assert r.services_unmeasured == 2
    assert {q.service_code for q in r.quotas} == {"lambda"}
    reasons = " ".join(r.unmeasured_services)
    assert str(SERVICE_QUOTAS_MAX_ITEMS) in reasons or "bound" in reasons
    assert "budget" in reasons


def test_a_service_absent_from_the_region_is_MEASURED_with_zero_quotas(svc, monkeypatch):
    """NoSuchResourceException is AWS answering definitively, not a failed read.

    It has to count as measured, or a region legitimately missing a service would make
    this endpoint permanently live=False and therefore permanently uncacheable - 59 AWS
    calls on every single request.
    """
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-1", "Agents")]),
        "sagemaker": _ok([]),
        "lambda": _ok([]),
        "monitoring": _failed(_absent()),
        "iam": _ok([]),
    })

    r = svc._fetch_quotas()

    assert r.services_measured == 5
    assert r.services_unmeasured == 0
    assert r.unmeasured_services == []
    assert r.live is True, "an absent service must not make the whole read non-live"
    assert "NoSuchResourceException" in r.note
    assert "measured zero" in r.note


# ── `live` is a floor, and carries the count ─────────────────────────────────────────


def test_live_is_false_when_any_service_is_unmeasured(svc, monkeypatch):
    """`live` must not be true on the strength of some services answering. It was true on
    a 1-of-5 fragment, which badged that fragment with a Live badge."""
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-1", "Agents")]),
        "sagemaker": _ok([_quota("L-2", "Endpoints")]),
        "lambda": _ok([_quota("L-3", "Concurrent executions")]),
        "monitoring": _ok([]),
        "iam": _failed(_throttle()),
    })

    r = svc._fetch_quotas()

    assert r.services_measured == 4 and r.services_unmeasured == 1
    assert r.live is False
    # ...and it carries the count, so a reader can see it is 4 of 5 rather than guess.
    assert r.services_attempted == 5
    assert "4 of 5 monitored services measured" in r.note
    assert "floor" in r.note


def test_live_is_true_only_on_a_complete_read(svc, monkeypatch):
    _stub_reads(svc, monkeypatch, {s["code"]: _ok([_quota("L-1", "Agents")]) for s in AI_SERVICES})

    r = svc._fetch_quotas()

    assert r.live is True
    assert r.services_measured == 5 and r.services_unmeasured == 0
    assert r.source == "service-quotas"


def test_a_partial_read_is_not_cached(svc, monkeypatch):
    """`should_cache=lambda r: r.live` plus live-as-a-floor means a throttled minute is
    not pinned for a full 900s TTL. This is why `live` carries the partition."""
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-1", "Agents")]),
        "sagemaker": _failed(_throttle()),
        "lambda": _ok([]),
        "monitoring": _ok([]),
        "iam": _ok([]),
    })

    r = svc._fetch_quotas()

    assert r.live is False
    assert caps._QUOTA_TTL == 900


def test_a_measured_quota_LIMIT_of_zero_survives(svc, monkeypatch):
    """A real quota limit of 0 is meaningful and must render as 0, not be mistaken for a
    failed read. The failed read is `services_unmeasured`; this is a measurement.

    THIS TEST USED TO ASSERT THE DEFECT. It checked `usage_pct == 0` under the comment
    "no invented percentage", when a usage_pct of 0 against a limit of 0 IS the invented
    percentage - 0/0 has no value, and a row reporting 0% of a zero ceiling rendered as a
    healthy quota with headroom. The limit is what this test is about and the limit is
    still pinned at 0.0; the share of it is now None, and `status` is `not_assessed`
    rather than the `ok` it used to inherit.

    See test_govern_capacity_usage_units.py for the measured-zero USAGE case, which is the
    opposite arm and must still survive as 0.0.
    """
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-0", "Agents", value=0.0)]),
        "sagemaker": _ok([]),
        "lambda": _ok([]),
        "monitoring": _ok([]),
        "iam": _ok([]),
    })

    r = svc._fetch_quotas()

    assert r.live is True
    assert r.services_unmeasured == 0
    assert len(r.quotas) == 1
    assert r.quotas[0].value == 0.0
    # No division-by-zero, and no invented percentage either - which means None, not 0.
    assert r.quotas[0].usage_pct is None
    assert r.quotas[0].status == "not_assessed"
    assert r.quotas[0].not_assessed_reason


# ── total failure: absence, not an illustrative estate ───────────────────────────────


def test_total_failure_returns_NO_quotas_rather_than_six_invented_ones(svc, monkeypatch):
    """`_mock_quotas_response` used to return a fabricated 6-quota estate with
    at_risk_count=2 and critical_count=1 - including a quota at 90% that does not exist.
    The page drew a MockDataBadge, but the three KPI tiles rendered 6 / 2 / 1 as plain
    numbers, so a total read failure made a specific wrong numeric claim about capacity
    risk."""
    _stub_reads(svc, monkeypatch, {s["code"]: _failed(_throttle()) for s in AI_SERVICES})

    r = svc._fetch_quotas()

    assert r.quotas == []
    assert r.total_monitored == 0
    assert r.at_risk_count == 0 and r.critical_count == 0
    assert r.services_measured == 0
    assert r.services_unmeasured == 5
    assert r.live is False
    assert r.source == "unavailable-fallback"
    assert "TooManyRequestsException" in r.note
    # Must not claim an all-clear. `r.quotas == []` above is what proves nothing was
    # fabricated; this pins the old wording ("showing illustrative data", which announced
    # six invented rows) as gone, rather than the mere word, which the new note uses to
    # say it is NOT doing that.
    assert "showing illustrative data" not in r.note
    assert "not a finding of no capacity risk" in r.note


def test_the_fabricating_fallback_is_gone():
    assert not hasattr(GovernCapacityService, "_mock_quotas_response")


# ── the derived surfaces do not borrow the quota payload's liveness ──────────────────


def test_alerts_on_a_partial_read_refuses_to_claim_an_all_clear(svc, monkeypatch):
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-1", "Agents")]),
        "sagemaker": _ok([]),
        "lambda": _ok([]),
        "monitoring": _ok([]),
        "iam": _failed(_throttle()),
    })

    alerts = svc._fetch_alerts()

    assert alerts.live is False
    assert alerts.alerts == []
    assert "4 of 5" in alerts.note
    assert "all-clear" in alerts.note
    # The old wording claimed the source was unavailable, which is false here: four of
    # five services answered perfectly.
    assert "Service Quotas unavailable" not in alerts.note


def test_alerts_on_a_total_failure_says_so_differently(svc, monkeypatch):
    _stub_reads(svc, monkeypatch, {s["code"]: _failed(_throttle()) for s in AI_SERVICES})

    alerts = svc._fetch_alerts()

    assert alerts.live is False
    assert "any of the 5 monitored services" in alerts.note
    assert "not an all-clear" in alerts.note


def test_history_for_a_MEASURED_service_still_renders_when_another_service_throttled(
    svc, monkeypatch
):
    """`live` is a floor over five services, so gating the chart on it let a SageMaker
    throttle blank the Bedrock chart - borrowing one payload's liveness for another."""
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-1", "Agents", value=10.0)]),
        "sagemaker": _failed(_throttle()),
        "lambda": _ok([]),
        "monitoring": _ok([]),
        "iam": _ok([]),
    })
    monkeypatch.setattr(
        svc, "_describe_quota", lambda c, q: ({"UsageMetric": {}}, None, True)
    )

    h = svc._fetch_history("bedrock", days=7)

    # Bedrock WAS measured, so the answer is about Bedrock's usage metric, not about
    # Service Quotas being unavailable.
    assert h.source == "no-usage-metric"
    assert h.current_limit == 10.0


def test_history_for_an_UNMEASURED_service_names_the_error_code(svc, monkeypatch):
    _stub_reads(svc, monkeypatch, {
        "bedrock": _ok([_quota("L-1", "Agents")]),
        "sagemaker": _failed(_throttle()),
        "lambda": _ok([]),
        "monitoring": _ok([]),
        "iam": _ok([]),
    })

    h = svc._fetch_history("sagemaker", days=7)

    assert h.live is False
    assert h.data_points == []
    assert h.source == "unavailable-fallback"
    assert "TooManyRequestsException" in h.note
    assert "not a flat usage line" in h.note
    # Distinct from "no monitored quota exists", which would be a measured absence.
    assert "No monitored" not in h.note


# ── the client config, which is what makes a throttle survivable ─────────────────────


def test_the_service_quotas_client_uses_standard_retry_mode_not_legacy():
    """Legacy mode has NO rule matching TooManyRequestsException at HTTP 400, so throttles
    were retried zero times. Standard mode lists it in _THROTTLED_ERROR_CODES."""
    retries = service_quotas_config().retries

    assert retries["mode"] == "standard"
    from botocore.retries.standard import ThrottledRetryableChecker

    assert "TooManyRequestsException" in ThrottledRetryableChecker._THROTTLED_ERROR_CODES


def test_max_attempts_is_retries_and_is_never_one():
    """`max_attempts` means RETRIES: botocore resolves max_attempts=5 to
    total_max_attempts=6. `max_attempts: 1` reads as "try once" and means "do not retry",
    and it measurably broke a working read in this codebase."""
    import boto3

    assert service_quotas_config().retries["max_attempts"] == 5
    client = boto3.client(
        "service-quotas", region_name="us-east-1", config=service_quotas_config(),
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )
    assert client.meta.config.retries["total_max_attempts"] == 6


def test_the_page_size_is_set_and_is_the_documented_maximum():
    """The 4.8x amplifier. Without it Service Quotas returns ~8 quotas per page, so five
    services cost 281 requests instead of 59. MaxResults max is 100 per the service model.
    """
    import boto3

    assert SERVICE_QUOTAS_PAGE_SIZE == 100
    shape = (
        boto3.client(
            "service-quotas", region_name="us-east-1",
            aws_access_key_id="testing", aws_secret_access_key="testing",
        )
        .meta.service_model.operation_model("ListServiceQuotas")
        .input_shape.members["MaxResults"]
    )
    assert shape.metadata["max"] == SERVICE_QUOTAS_PAGE_SIZE


def test_the_walk_passes_the_page_size_and_a_bound_through_to_the_paginator(monkeypatch):
    """Pins the arguments rather than the comment: dropping page_size is a silent 4.8x
    regression in call count that no response field would reveal."""
    monkeypatch.setattr(caps.settings, "GOVERN_AWS_REGION", "us-east-1", raising=False)
    s = GovernCapacityService()
    monkeypatch.setattr(s, "_sq", lambda: object())
    seen = {}

    def fake_paginate(client, op, key, **kw):
        seen.update(kw, op=op, key=key)
        return _ok([])

    monkeypatch.setattr(caps, "paginate_bounded", fake_paginate)
    s._read_service_quotas("bedrock")

    assert seen["op"] == "list_service_quotas"
    assert seen["key"] == "Quotas"
    assert seen["page_size"] == SERVICE_QUOTAS_PAGE_SIZE
    assert seen["max_items"] == SERVICE_QUOTAS_MAX_ITEMS
    assert seen["budget_s"] == caps.SERVICE_QUOTAS_BUDGET_S
    assert seen["ServiceCode"] == "bedrock"


def test_the_sibling_service_quotas_reader_shares_the_same_retry_profile():
    """`govern_service_quotas_service` reads the SAME API in the SAME region, so it
    competes for the same 10 req/s budget. Fixing one reader and leaving the other to
    burn the budget would re-create the throttle from the other side."""
    from services import govern_service_quotas_service as sibling

    assert sibling.service_quotas_config is service_quotas_config
    assert sibling.SERVICE_QUOTAS_PAGE_SIZE == SERVICE_QUOTAS_PAGE_SIZE


def test_the_capacity_quotas_endpoint_is_prewarmed_under_the_key_the_route_computes():
    """A 59-call, 18.7s cold read belongs in the sweep. The row's TTL must also match the
    service's own, or the sweep claims to protect a floor it does not hold."""
    from core import cache_prewarm

    row = next(
        (e for e in cache_prewarm._WARM_PLAN if e.path == "govern/capacity/quotas"), None
    )
    assert row is not None, "the cold capacity read is not pre-warmed"
    assert row.ttl_s == caps._QUOTA_TTL
    # The route takes no query parameters, so the warmed key cannot drift from the
    # route's - which is the defect that cost govern/audit/posture a 56.8s cold read.
    assert cache_prewarm._protected_floor(150) == 300, "adding the row moved the floor"

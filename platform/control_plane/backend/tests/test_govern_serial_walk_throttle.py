"""The self-throttling walk defect at seven more sites, and the invariants that fix it.

── THE PATTERN ───────────────────────────────────────────────────────────────────────

A service walks a list serially against a rate-limited AWS API and busts the rate quota
inside a SINGLE request. The sibling file `test_govern_capacity_quota_throttle.py` pins
the reference case on `/govern/capacity/quotas`. These are the remaining instances, and
the two compounding causes are not the same at every site - which is the finding worth
pinning here, because the obvious generalisation is WRONG:

1. **A MISSING `PageSize`.** Universal. Every paginator in this sweep omitted it, so the
   service chose the page size, and a service that chooses does not choose its maximum.
   Documented maxima, read off the botocore service model (generated from each service's
   own API spec) rather than guessed:

       organizations:ListPolicies / ListTargetsForPolicy        max=20
       sso-admin:ListPermissionSets / ...PermissionSet / ...Assignments  max=100
       bedrock-agent:ListKnowledgeBases / ListDataSources       max=1000
       bedrock-agentcore-control:ListPolicyEngines / ListPolicies  max=100
       bedrock-agentcore-control:ListGateways / ListMemories    max=1000 / 100
       glue:GetDatabases / GetTables                            max=100
       athena:ListWorkGroups                                    max=50
       cloudtrail:LookupEvents                                  max=50

2. **The retry mode - and here the reference diagnosis DOES NOT GENERALISE.** The
   Service Quotas fix found that botocore's LEGACY mode has no rule matching
   `TooManyRequestsException` at HTTP 400, so `RetryAttempts` was 0 and the built-in
   retries never fired. That is true, and it is specific to Service Quotas. Measured on
   botocore 1.43.118, one case per FRESH PROCESS, faking each service's own throttle:

       service                    code                      HTTP  legacy  standard(5)
       cloudtrail                 ThrottlingException        400     5        6
       organizations              TooManyRequestsException   400     5        6
       sso-admin                  ThrottlingException        400     5        6
       bedrock-agent              ThrottlingException        429     5        6
       bedrock-agentcore-control  ThrottledException         429     5        6
       service-quotas             TooManyRequestsException   400   **1**      6

   Four of the five retried under legacy already, for three different reasons:
   `ThrottlingException` at 400 matches legacy's `throttling_exception` rule; HTTP 429
   matches its `too_many_requests` rule whatever the code; and `organizations` is the ONE
   service carrying an explicit `TooManyRequestsException` override in
   `botocore/data/_retry.json`. Service Quotas has none of the three. So "legacy never
   retries throttles" is not a fact about legacy - it is a fact about one service, and
   `test_legacy_mode_blind_spot_is_specific_to_service_quotas` pins that so nobody
   re-derives the wrong general rule from the reference fix.

── THE HONESTY HALF, WHICH IS THE REAL BUG ───────────────────────────────────────────

Throttling was never the worst part. Measured against the live governed account on
2026-10-23, `/govern/policy-drift/analyze` walked `bedrock.amazonaws.com` to a 20-page cap
with a live NextToken still in hand - 1000 of 1859 events, 46% of the window discarded -
and returned `live=true`, `note=None`, `total_events_analyzed=1048`. Nothing read the
token after the loop, so a truncated walk was indistinguishable from a complete one, and
"1048 events analyzed, 0 drift findings" rendered as a clean bill of health over a window
three quarters unread. `compliance_gap_percentage` divided by that same truncated
denominator. The per-source failure path was `logger.debug` plus a bare `continue`, so a
source denied outright contributed zero events and left no trace.

The invariants below are the four that fix it, and they are asserted as invariants rather
than as outputs: a fragment is DISCARDED not merged, a measured zero SURVIVES,
measured + unmeasured == attempted, and `live` is a FLOOR.
"""

from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from core import cloudtrail_paging as ctp  # noqa: E402
from core.cloudtrail_paging import (  # noqa: E402
    CT_MAX_WORKERS,
    CT_PAGE_SIZE,
    LookupResult,
    cloudtrail_config,
    lookup_events_paged,
)

# Never a real AWS account id in a test.
FAKE_ACCOUNT = "123456789012"


def _throttle(code: str = "ThrottlingException", status: int = 400) -> ClientError:
    """A ClientError shaped like a real AWS throttle, with an account-bearing message.

    The message deliberately carries an ARN and a bare account id, because several of
    these assertions are about the error text NOT reaching a log or a response.
    """
    return ClientError(
        {
            "Error": {
                "Code": code,
                "Message": (
                    f"User: arn:aws:sts::{FAKE_ACCOUNT}:assumed-role/ava-govern/"
                    f"session-abc is not authorized; rate exceeded for account "
                    f"{FAKE_ACCOUNT}"
                ),
            },
            "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0},
        },
        "LookupEvents",
    )


# ─────────────────────────── 1. A fragment is discarded ───────────────────────────────


def test_a_throttled_walk_discards_its_partial_rows_and_names_the_code():
    """The core invariant: a throttle yields UNMEASURED, zero rows, and the AWS code.

    This is the exact shape that let the reference defect publish a 0.4% sample as a
    complete posture. The walk collects two full pages, then the third call throttles. The
    two pages already in hand must NOT survive - a fragment of a window is not a
    measurement of it - and the note must name `ThrottlingException` so an operator can
    tell a throttle from a missing grant from a service that is switched off.
    """
    client = MagicMock()
    client.lookup_events.side_effect = [
        {"Events": [{"EventId": f"a{i}"} for i in range(CT_PAGE_SIZE)], "NextToken": "t1"},
        {"Events": [{"EventId": f"b{i}"} for i in range(CT_PAGE_SIZE)], "NextToken": "t2"},
        _throttle(),
    ]

    result = lookup_events_paged(
        client,
        attribute_key="EventSource",
        attribute_values=["bedrock.amazonaws.com"],
        start_time=__import__("datetime").datetime(2026, 10, 22),
        parallel=False,
    )

    # The 100 events already read are GONE. Not merged, not reported as a short window.
    assert result.by_value["bedrock.amazonaws.com"] == []
    assert result.events == []
    assert result.failed == ("bedrock.amazonaws.com",)
    assert not result.complete

    # The AWS error CODE is carried structurally and reaches the note.
    assert result.failure_codes["bedrock.amazonaws.com"] == "ThrottlingException"
    assert "ThrottlingException" in result.note
    assert "UNMEASURED" in result.note
    # And the note says what the emptiness is NOT.
    assert "unknown rather than zero" in result.note

    # The AWS message tail - which carries the ARN and the account id - must not be in
    # anything publishable.
    assert FAKE_ACCOUNT not in result.note
    assert "assumed-role" not in result.note


def test_a_codeless_failure_falls_back_to_the_exception_class_not_a_synthetic_code():
    """A BotoCoreError never reached AWS, so it must not be given a fabricated code."""
    from botocore.exceptions import EndpointConnectionError

    client = MagicMock()
    client.lookup_events.side_effect = EndpointConnectionError(
        endpoint_url="https://cloudtrail.us-east-1.amazonaws.com"
    )

    result = lookup_events_paged(
        client,
        attribute_key="EventName",
        attribute_values=["InvokeModel"],
        start_time=__import__("datetime").datetime(2026, 10, 22),
        parallel=False,
    )

    assert result.failed == ("InvokeModel",)
    # The exception CLASS, which names the fault without the endpoint URL.
    assert result.failure_codes["InvokeModel"] == "EndpointConnectionError"
    assert "EndpointConnectionError" in result.note


# ─────────────────────────── 2. A measured zero survives ──────────────────────────────


def test_a_measured_zero_survives_as_complete_and_carries_no_caveat():
    """Zero events from a reachable CloudTrail is DATA, and must stay that way.

    This is the half that keeps the fix honest in the other direction. `bedrock-runtime.
    amazonaws.com` legitimately returns zero events on the reference account, because model
    invocation is a CloudTrail DATA event and appears under no eventSource unless data
    events are enabled. If that zero were treated as unmeasured, the surface would be
    permanently uncacheable and permanently badged degraded - and a reflexive caveat is
    unfalsifiable, since a reader cannot tell it from a real one.
    """
    client = MagicMock()
    client.lookup_events.return_value = {"Events": []}

    result = lookup_events_paged(
        client,
        attribute_key="EventSource",
        attribute_values=["bedrock-runtime.amazonaws.com"],
        start_time=__import__("datetime").datetime(2026, 10, 22),
        parallel=False,
    )

    assert result.events == []
    assert result.failed == ()
    assert result.complete is True
    # None is load-bearing: it is the difference between "this is the total" and "this is
    # a floor".
    assert result.note is None


# ──────────────── 3. measured + unmeasured == attempted, and 4. live is a floor ───────


def _drift_service(monkeypatch, per_source):
    """A GovernPolicyDriftService whose CloudTrail answers `per_source` per EventSource."""
    from services import govern_policy_drift_service as drift

    svc = drift.GovernPolicyDriftService.__new__(drift.GovernPolicyDriftService)
    svc.region = "us-east-1"
    svc._findings = {}
    svc._last_analysis = None

    client = MagicMock()

    def _lookup(**kwargs):
        source = kwargs["LookupAttributes"][0]["AttributeValue"]
        outcome = per_source[source]
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    client.lookup_events.side_effect = _lookup
    svc._ct = client

    policy_svc = MagicMock()
    policy_svc.list_policies.return_value = MagicMock(policies=[])
    svc._policy_svc = policy_svc
    return svc, drift


def test_drift_partitions_sources_three_ways_and_live_is_a_floor(monkeypatch):
    """One measured source, one empty-but-measured, one throttled.

    Pins all four invariants at once on the worst site in the sweep:
      * the throttled source's partial events are DISCARDED,
      * the empty source stays MEASURED,
      * measured + unmeasured == attempted (asserted in the service itself),
      * `live` is False because something was unmeasured.
    """
    from services import govern_policy_drift_service as drift

    svc, mod = _drift_service(monkeypatch, {
        # Measured, with events.
        "sagemaker.amazonaws.com": {"Events": [
            {"EventId": "e1", "EventName": "ListModels",
             "EventSource": "sagemaker.amazonaws.com",
             "CloudTrailEvent": '{"userAgent": "aws-cli/2.0"}'}
        ]},
        # Measured, empty. Must NOT become unmeasured.
        "bedrock-runtime.amazonaws.com": {"Events": []},
        # Throttled after one full page: the page must be discarded.
        "bedrock.amazonaws.com": _throttle("ThrottlingException"),
    })

    result = svc._analyze_drift_live(24)

    # `live` is a FLOOR, not "something answered". One source failed, so it is False.
    assert result.live is False

    # The throttled source contributed NOTHING. Only sagemaker's single event was counted.
    assert result.total_events_analyzed == 1

    # The note names the count, the failed source and the AWS error code...
    assert "2 of 3 AI event sources measured" in result.note
    assert "bedrock.amazonaws.com" in result.note
    assert "ThrottlingException" in result.note
    # ...declares the derived numbers a FLOOR rather than a total...
    assert "FLOOR" in result.note
    assert "EXCLUDED" in result.note
    # ...and preserves the measured zero as a measurement, not a failure.
    assert "measured zero, not a failed read" in result.note
    assert "bedrock-runtime.amazonaws.com" in result.note

    # No account id or AWS message tail anywhere in the published payload.
    assert FAKE_ACCOUNT not in (result.note or "")
    assert "assumed-role" not in (result.note or "")


def test_drift_is_live_and_complete_when_every_source_is_measured(monkeypatch):
    """The positive case: all three measured, including two measured zeros -> live=True.

    Without this, the previous test could be satisfied by a service that always reports
    `live=False`, which would be just as useless as always reporting True.
    """
    svc, _ = _drift_service(monkeypatch, {
        "bedrock.amazonaws.com": {"Events": []},
        "bedrock-runtime.amazonaws.com": {"Events": []},
        "sagemaker.amazonaws.com": {"Events": []},
    })

    result = svc._analyze_drift_live(24)

    assert result.live is True
    assert result.total_events_analyzed == 0
    assert result.source == "cloudtrail+policy-engine"
    assert "measured zero, not a failed read" in result.note
    # A complete read of an empty window is not a caveat about truncation.
    assert "FLOOR" not in result.note


def test_drift_measuring_nothing_reports_undetermined_not_zero_drift(monkeypatch):
    """Every source throttled: no findings, live=False, and NO fabricated analysis.

    `_get_mock_analysis` used to run here and invent three findings - including a CRITICAL
    "Accessed blocked path: /app/secrets/api-key.json" attributed to a named user - plus a
    150-event denominator that `_build_summary` then did arithmetic over. It is deleted;
    this pins that it stays deleted.
    """
    from services import govern_policy_drift_service as drift

    svc, mod = _drift_service(monkeypatch, {
        "bedrock.amazonaws.com": _throttle(),
        "bedrock-runtime.amazonaws.com": _throttle(),
        "sagemaker.amazonaws.com": _throttle(),
    })

    result = svc._analyze_drift_live(24)

    assert result.live is False
    assert result.findings == []
    assert result.total_events_analyzed == 0
    assert result.summary.total_findings == 0
    assert result.summary.compliance_gap_percentage == 0.0
    assert result.source == "unavailable-fallback"
    assert "UNDETERMINED" in result.note
    assert "0 of 3 sources measured" in result.note
    # The fabrication is gone, by name and by content.
    assert not hasattr(mod.GovernPolicyDriftService, "_get_mock_analysis")
    assert "api-key.json" not in (result.note or "")


def test_the_deleted_mock_analysis_is_not_resurrected():
    """No `_mock_*` / `_get_mock_*` fabrication may return to this service."""
    from services import govern_policy_drift_service as drift

    fabrications = [
        name for name in dir(drift.GovernPolicyDriftService)
        if name.startswith("_mock") or name.startswith("_get_mock")
    ]
    assert fabrications == [], (
        f"policy drift grew a fabricated-data method again: {fabrications}. An honest "
        f"degrade is an EMPTY payload with live=False, not invented findings under a badge."
    )


# ─────────────────────────── The fan-out cap ──────────────────────────────────────────


def test_cloudtrail_fan_out_is_capped_at_the_documented_rate_limit(monkeypatch):
    """`max_workers` must be min(len(values), 2) - never the caller's list length.

    `cloudtrail:LookupEvents` is documented at TWO requests per second, per account, per
    Region (CloudTrail User Guide). The pool size used to be `len(attribute_values)`, the
    one number in the function not under this module's control, and the signature takes a
    `Sequence[str]` - so a caller with eight values got eight concurrent walks of up to 40
    pages each against a 2/s ceiling.
    """
    captured = {}

    class _Pool:
        def __init__(self, max_workers=None, **kw):
            captured["max_workers"] = max_workers
            self._max = max_workers

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def submit(self, fn, *a, **kw):
            fut = MagicMock()
            fut.result.return_value = fn(*a, **kw)
            return fut

    monkeypatch.setattr(ctp, "ThreadPoolExecutor", _Pool)
    monkeypatch.setattr(ctp, "as_completed", lambda fs: list(fs))

    client = MagicMock()
    client.lookup_events.return_value = {"Events": []}

    lookup_events_paged(
        client,
        attribute_key="EventName",
        # Eight values: more than the cap, to prove the cap binds.
        attribute_values=[f"Event{i}" for i in range(8)],
        start_time=__import__("datetime").datetime(2026, 10, 22),
        parallel=True,
    )

    assert captured["max_workers"] == CT_MAX_WORKERS == 2, (
        "the CloudTrail fan-out must be capped at the API's documented 2/s ceiling, not "
        "sized from the caller's list length"
    )


def test_a_single_value_does_not_build_a_pool_at_all(monkeypatch):
    """One value is walked inline. A pool for one item is pure overhead."""
    def _boom(*a, **kw):
        raise AssertionError("built a thread pool for a single-value walk")

    monkeypatch.setattr(ctp, "ThreadPoolExecutor", _boom)

    client = MagicMock()
    client.lookup_events.return_value = {"Events": []}

    result = lookup_events_paged(
        client,
        attribute_key="EventSource",
        attribute_values=["bedrock.amazonaws.com"],
        start_time=__import__("datetime").datetime(2026, 10, 22),
        parallel=True,
    )
    assert result.complete


# ─────────────────────────── The retry profile ────────────────────────────────────────


def test_cloudtrail_config_sets_standard_mode_and_never_one_attempt():
    """`standard` explicitly, and `max_attempts` resolved to SIX total attempts.

    `max_attempts` IS RETRIES, NOT ATTEMPTS. Setting it to 1 means one retry and has
    already measurably broken a working read in this repo, so the lower bound is asserted
    rather than left to review.
    """
    cfg = cloudtrail_config()
    assert cfg.retries["mode"] == "standard", (
        "the default is legacy; the mode must be set explicitly so the retry QUOTA applies"
    )
    assert cfg.retries["max_attempts"] == 5
    assert cfg.retries["max_attempts"] > 1, "max_attempts=1 means ONE retry. Never."
    # Timeouts are still inherited rather than dropped on the floor.
    assert cfg.connect_timeout
    assert cfg.read_timeout


def test_legacy_mode_blind_spot_is_specific_to_service_quotas():
    """Legacy DOES retry four of these five throttle codes. Pin why, from botocore's data.

    This exists to stop the reference fix's conclusion being over-generalised. The claim
    "legacy mode does not retry throttles" is false; the true claim is narrower, and the
    evidence is `botocore/data/_retry.json` itself rather than a remembered measurement.
    """
    import json
    import os

    import botocore

    data = json.load(open(
        os.path.join(os.path.dirname(botocore.__file__), "data", "_retry.json"),
        encoding="utf-8",
    ))
    definitions = data["definitions"]
    default_policies = set(data["retry"]["__default__"]["policies"])

    # `ThrottlingException` at HTTP 400 IS in the default policy set - which is what
    # retries cloudtrail and sso-admin.
    assert "throttling_exception" in default_policies
    assert definitions["throttling_exception"]["applies_when"]["response"] == {
        "service_error_code": "ThrottlingException",
        "http_status_code": 400,
    }

    # ANY HTTP 429 is retryable regardless of code - which is what retries bedrock-agent
    # and bedrock-agentcore-control, whose ThrottlingException/ThrottledException shapes
    # are modelled at 429.
    assert "too_many_requests" in default_policies
    assert definitions["too_many_requests"]["applies_when"]["response"] == {
        "http_status_code": 429
    }

    # `TooManyRequestsException` at 400 is in NO default rule...
    for name, body in definitions.items():
        response = body.get("applies_when", {}).get("response", {})
        assert response.get("service_error_code") != "TooManyRequestsException", (
            f"definition {name} now matches TooManyRequestsException by default; the "
            f"Service Quotas rationale in govern_capacity_service.py needs re-measuring"
        )

    # ...except via an explicit per-service override, and `organizations` is the only
    # service in the file that carries one. That is why the Organizations SCP walk was
    # already being retried under legacy and the Service Quotas walk was not.
    org = data["retry"]["organizations"]["__default__"]["policies"]["too_many_requests"]
    assert org["applies_when"]["response"] == {
        "service_error_code": "TooManyRequestsException",
        "http_status_code": 400,
    }
    assert "service-quotas" not in data["retry"]
    assert "servicequotas" not in data["retry"], (
        "Service Quotas acquired a legacy retry override; re-measure before trusting the "
        "standard-mode rationale in govern_capacity_service.py"
    )


# ─────────────────────────── PageSize is actually set ─────────────────────────────────


@pytest.mark.parametrize(
    "module_path,constant,expected,service,operation",
    [
        ("services.govern_governance_service", "_ORG_PAGE_SIZE", 20,
         "organizations", "ListPolicies"),
        ("services.govern_identity_center_service", "_SSO_PAGE_SIZE", 100,
         "sso-admin", "ListPermissionSets"),
        ("services.govern_knowledge_bases_service", "_KB_PAGE_SIZE", 1000,
         "bedrock-agent", "ListKnowledgeBases"),
        ("api.routes.policies", "_AGENTCORE_PAGE_SIZE", 100,
         "bedrock-agentcore-control", "ListPolicyEngines"),
        ("api.routes.memory", "_MEMORY_PAGE_SIZE", 100,
         "bedrock-agentcore-control", "ListMemories"),
        ("api.routes.knowledge", "_GLUE_PAGE_SIZE", 100, "glue", "GetDatabases"),
        ("api.routes.knowledge", "_ATHENA_PAGE_SIZE", 50, "athena", "ListWorkGroups"),
    ],
)
def test_every_page_size_equals_the_operations_documented_maximum(
    module_path, constant, expected, service, operation
):
    """Each `PageSize` constant must equal the max in the service's own API spec.

    Asserted against the botocore service model rather than a hardcoded number on both
    sides, so the test fails if AWS raises a maximum and this repo keeps paging small -
    which is the exact state every one of these sites was in before the fix.
    """
    import importlib

    from botocore.session import get_session

    module = importlib.import_module(module_path)
    configured = getattr(module, constant)
    assert configured == expected

    model = get_session().get_service_model(service).operation_model(operation)
    documented = None
    for member, shape in (model.input_shape.members or {}).items():
        if member.lower() == "maxresults":
            documented = (shape.metadata or {}).get("max")
    assert documented is not None, f"{service}:{operation} has no MaxResults member"
    assert configured == documented, (
        f"{module_path}.{constant} is {configured} but {service}:{operation} documents a "
        f"maximum of {documented}; paging below the maximum is the defect this fixes"
    )


def test_cloudtrail_page_size_is_the_api_ceiling():
    """50, which CloudTrail enforces by CLAMPING rather than by an error."""
    from botocore.session import get_session

    model = get_session().get_service_model("cloudtrail").operation_model("LookupEvents")
    documented = (model.input_shape.members["MaxResults"].metadata or {}).get("max")
    assert CT_PAGE_SIZE == documented == 50


# ─────────────── The partition assert must be able to FAIL ────────────────────────────


def test_the_partition_assert_is_not_tautological():
    """`attempted` must be counted independently of the two buckets it partitions.

    Written because the first cut of this change got it wrong in four places at once:
    `attempted = len(measured) + len(unmeasured)` followed by
    `assert len(measured) + len(unmeasured) == attempted`. That restates its own inputs,
    so it can never fail - and an assert that cannot fail is worse than no assert, because
    it reads like a guard in review. The brief's rule is three buckets with
    `measured + unmeasured == attempted` ASSERTED, and the assertion only means something
    if the two sides are derived separately.

    This checks the source text rather than the behaviour, because the failure mode IS the
    shape of the code: a tautological assert passes every runtime test by construction.
    """
    import ast
    import inspect

    from api.routes import knowledge, memory, policies
    from services import govern_knowledge_bases_service, govern_policy_drift_service

    targets = [
        (knowledge, "_load_glue_databases"),
        (memory, "_load_memories"),
        (policies, "_load_policy_engines"),
        (govern_knowledge_bases_service.GovernKnowledgeBasesService,
         "_load_knowledge_bases"),
        (govern_policy_drift_service.GovernPolicyDriftService, "_analyze_drift_live"),
    ]

    for owner, func_name in targets:
        src = inspect.getsource(getattr(owner, func_name))
        tree = ast.parse(src.lstrip() if src.startswith(" ") else src)

        asserts = [n for n in ast.walk(tree) if isinstance(n, ast.Assert)]
        partition = [
            n for n in asserts
            if "do not partition" in ast.dump(n)
        ]
        assert partition, f"{func_name} lost its partition assert"

        # Find how `attempted` is bound. It must NOT be an addition of the two bucket
        # lengths, which is the tautology.
        for node in ast.walk(tree):
            if not isinstance(node, ast.Assign):
                continue
            names = [t.id for t in node.targets if isinstance(t, ast.Name)]
            if "attempted" not in names:
                continue
            assert not isinstance(node.value, ast.BinOp) or not isinstance(
                node.value.op, ast.Add
            ), (
                f"{func_name} derives `attempted` as a sum of its own buckets, so its "
                f"partition assert restates its inputs and can never fail"
            )

"""The Govern controls handlers must stay SYNC, and their boto3 clients must stay BOUNDED.

A `def` FastAPI handler runs in the threadpool, where a slow boto3 call blocks only its own
worker. An `async def` handler doing synchronous boto3 runs that call ON the single event
loop and stalls every other request in the process.

Measured 2026-10-23 against the governed region, before the fix, with ONE control at
autoDetectSource=cloudtrail: POST /api/v1/govern/controls/evaluate took 52.7s (the
CloudTrail leg alone is 38.9s, since lookup_events_paged runs to its 40-page / 40s bound),
and concurrently GET /ping went from ~15ms to 13.2s and then TIMED OUT twice at 15s. The
backend runs a single uvicorn worker, so one POST took the entire API down for the length
of the evaluation. Identical failure mode to /api/v1/agents/list (3abadea3), whose route
module carries the same "SYNC ON PURPOSE" comment.

These are cheap assertions guarding an expensive regression: `async def` reads as the
normal thing to write in FastAPI, so the fix is one word away from being undone and
nothing else in the suite would notice.

The second half is the timeout bound. With no `botocore.config.Config`, botocore defaults
to 60s connect / 60s read / 5 retries - roughly a ten-minute worst case on a single call,
which is what made the blocked event loop unrecoverable rather than merely slow.
"""

import asyncio
import inspect

from api.routes import govern_command_center
from api.routes import govern_controls
from services.govern_controls_service import GovernControlsService


# ─────────────────── 1. Nothing on this path may be a coroutine ───────────────────


def test_the_service_batch_evaluator_is_synchronous():
    """It contains no `await` at all - nine blocking boto3 evaluators and nothing else - so
    `async def` bought nothing and cost the whole event loop."""
    assert not asyncio.iscoroutinefunction(GovernControlsService.evaluate_controls)
    src = inspect.getsource(GovernControlsService.evaluate_controls)
    assert "await " not in src, "an await here means this must be reconsidered, not re-asynced"


def test_the_controls_routes_are_synchronous():
    """FastAPI runs a sync handler in its threadpool. An `async def` route awaiting a sync
    service puts the blocking work straight back on the loop, so both halves have to hold."""
    for handler in (govern_controls.evaluate_controls, govern_controls.get_config_rules):
        assert not asyncio.iscoroutinefunction(handler), (
            f"{handler.__name__} is async; it calls synchronous boto3 and will block the "
            f"event loop. See the SYNC ON PURPOSE comment above it."
        )


def test_the_command_center_aggregator_route_is_synchronous():
    """Same defect, same file family: `_get_aggregated_data` blocks on
    `future.result(timeout=30)` twelve times, so an async handler owns the loop for up to
    30s. Measured warm: ~2.7s of block."""
    assert not asyncio.iscoroutinefunction(govern_command_center.get_command_center_data)


def test_the_sync_on_purpose_comments_are_still_there():
    """The comment is the only thing that stops this being re-asynced by someone tidying
    up, so its absence is itself the regression."""
    for module in (govern_controls, govern_command_center):
        src = inspect.getsource(module)
        assert "SYNC ON PURPOSE" in src, f"{module.__name__} lost its SYNC ON PURPOSE rationale"


# ─────────────────── 2. Every client on this path is time-bounded ───────────────────


def test_controls_clients_carry_an_explicit_timeout_bound():
    """Without a Config, botocore defaults to 60s connect / 60s READ with 4 retries -
    roughly a five-minute worst case on a single call, which is what turned a blocked event
    loop from slow into unrecoverable. The established remedy is
    services/agent_registry_client.py.

    The TIMEOUTS are what this pins. The retry budget is deliberately NOT reduced: 1 retry
    was tried and measurably broke a working CloudTrail read (ThrottlingException "reached
    max retries: 1" on a 40-page LookupEvents walk), so it stays at botocore's default of
    4 retries / 5 total attempts. Asserted on the RESOLVED key because botocore rewrites
    the Config's `max_attempts` - which means RETRIES, per its own docstring - into
    `total_max_attempts = max_attempts + 1`; reading back `max_attempts` raises KeyError."""
    svc = GovernControlsService(region="us-east-1")
    for service_name in ("config", "cloudtrail", "cloudwatch", "sagemaker", "iam", "glue"):
        cfg = svc._get_client(service_name).meta.config
        assert cfg.connect_timeout == 3, service_name
        assert cfg.read_timeout == 10, service_name
        assert cfg.retries["total_max_attempts"] == 5, service_name


def test_the_client_cache_hands_back_the_same_bounded_client():
    """`_get_client` memoises per service. A second call must not quietly build an
    unbounded one."""
    svc = GovernControlsService(region="us-east-1")
    first = svc._get_client("config")
    assert svc._get_client("config") is first


# ─────────────────── 3. AWS error text never reaches a response raw ───────────────────


def test_an_aws_error_is_masked_before_it_reaches_evidence_or_source_status():
    """`ControlEvaluation.evidence` and `SourceStatus.error` are both serialized straight
    out of POST /evaluate to the browser, and a boto3 AccessDenied quotes the CALLER'S OWN
    ROLE ARN. Eight evaluator failure arms were putting that text in unmasked."""
    import boto3
    from botocore.stub import Stubber

    from models.govern_controls import ControlEvaluationRequest

    account = "123456789012"
    client = boto3.client(
        "config", region_name="us-east-1",
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )
    stub = Stubber(client)
    stub.add_client_error(
        "describe_compliance_by_config_rule",
        service_error_code="AccessDeniedException",
        service_message=(
            f"User: arn:aws:sts::{account}:assumed-role/ava-backend-role/session is not "
            f"authorized to perform: config:DescribeComplianceByConfigRule"
        ),
    )

    svc = GovernControlsService(region="us-east-1")
    svc._clients["config"] = client

    with stub:
        resp = svc.evaluate_controls(
            [ControlEvaluationRequest(id="CRI-GV-1.1.2", autoDetectSource="config")]
        )

    evidence = resp.evaluations[0].evidence
    error = resp.sources["config"].error or ""
    assert account not in evidence
    assert account not in error
    assert "assumed-role" not in evidence
    assert "assumed-role" not in error
    # Masked, not swallowed: the reason is still legible, which is the point of masking
    # rather than redacting.
    assert "AccessDenied" in evidence
    assert resp.live is False


def test_the_trail_status_warning_does_not_log_the_account_id(caplog):
    """Observed verbatim in the backend log on 2026-10-23:
    "Unknown trail: arn:aws:cloudtrail:us-east-1:<account>:trail/data-events for the user:
    <account>". A TrailNotFoundException quotes the account id TWICE - once inside an ARN
    and once bare - so mask_arn alone leaves the second copy, which is why `_safe_err`
    composes mask_arn_in_text with mask_account_id."""
    import logging

    import boto3
    from botocore.stub import Stubber

    account = "123456789012"
    client = boto3.client(
        "cloudtrail", region_name="us-east-1",
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )
    stub = Stubber(client)
    stub.add_response(
        "describe_trails",
        {"trailList": [{"Name": "data-events", "HomeRegion": "us-east-1"}]},
    )
    stub.add_client_error(
        "get_trail_status",
        service_error_code="TrailNotFoundException",
        service_message=(
            f"Unknown trail: arn:aws:cloudtrail:us-east-1:{account}:trail/data-events "
            f"for the user: {account}"
        ),
    )

    svc = GovernControlsService(region="us-east-1")
    svc._clients["cloudtrail"] = client

    with caplog.at_level(logging.WARNING), stub:
        result = svc._evaluate_cloudtrail("CRI-GV-1.1.1")

    assert account not in caplog.text
    assert "get_trail_status failed" in caplog.text    # still reported, just masked
    # The trail drops out of active_trails, which is the pre-existing conservative
    # behaviour and is not changed here.
    assert account not in result.evidence

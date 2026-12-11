"""Auto-detection must not PERSIST a control pass inferred from a resource EXISTING.

THE DEFECT
----------
`GovernComplianceService.run_auto_detection` runs nine probes. Eight of them asserted
`ControlStatus.PASS` across twenty controls from the mere existence of an AWS resource, and
`_apply_auto_detection` WRITES that verdict into the attestation table - where it is read
back later as an attestation of record and counted in the reported posture. The claim
outlived the request that made it, and a human reading the row could not tell that nothing
had been assessed. The specific inferences:

  * CloudTrail -> AIR-DET-001, NIST-MG-3.1 at confidence 0.95 (the highest in the file)
    because `DescribeTrails` returned a trail. It never read `IsLogging`, so a STOPPED trail
    passed, and it never asked whether the trail captures Bedrock data events.
  * CloudWatch -> six controls at 0.85 because `DescribeAlarms` returned anything at all -
    an alarm on an unrelated RDS instance included.
  * Cost Explorer -> LLM10-2 at 0.75 with the evidence "Cost Explorer accessible for budget
    monitoring". The only thing measured was that the API did not error. There was no
    budget, no quota, no limit - and the call carried a hardcoded, already-stale window.
  * API Gateway -> LLM10-1, AIR-PREV-008 at 0.75 because a REST API existed. Throttling
    lives on a STAGE's `methodSettings`.
  * IAM -> three least-privilege controls at 0.7 because one customer-managed policy
    existed. One policy granting Action:* on Resource:* satisfies that.
  * Secrets Manager -> LLM07-1 at 0.8 because the account holds a secret. The control
    asserts a NEGATIVE; the inference ran backwards.
  * Bedrock Agents -> FM versioning and model provenance from a bare agent list.

THE RULE BEING PINNED
---------------------
An existence check is honest evidence for a control whose claim IS existence or
readability, and fabrication for a control whose claim is coverage, enforcement,
configuration, or a negative. So these tests pin three things:

  1. Where a real measurement replaced the existence check, the measurement DECIDES: a
     stopped trail does not pass, an unthrottled stage does not pass, an alarm on an
     unrelated namespace does not pass an AI monitoring control, and a budget with no
     action does not pass "budget circuit-breakers".
  2. Where nothing is measurable from the AWS read, NO PASS is written - the row carries a
     non-passing status and an evidence string naming what is missing, which is what lets
     it overwrite the fabricated PASS a previous run persisted.
  3. A FAILED read writes NOTHING. An empty item list after a failure is an artifact of the
     failure, not a fact about the account, so it must not be attested in either direction.

Real botocore clients are driven through `botocore.stub.Stubber`, same as
test_govern_agentcore_paging.py and test_govern_agentcore_posture_envelope.py: the
behaviour under test rests on response SHAPES and on how botocore reports a denial, which a
hand-rolled fake would get to decide for itself. Note that Stubber validates each fixture
against the response shape, so a fixture missing a required member fails the TEST with
ParamValidationError - which reads like a code bug and is not one.

`self.table = None` routes every write to the in-memory store, and any probe whose client
this test does not supply takes its own `except Exception` branch, so the whole scan runs
with no AWS and no DynamoDB.
"""

from __future__ import annotations

import asyncio
import pathlib
from datetime import date, datetime, timezone

import boto3
import pytest
from botocore.stub import Stubber

from models.govern_compliance import ControlAttestation, ControlStatus
from services import govern_compliance_service as svc_module
from services.govern_compliance_service import GovernComplianceService

NOW = datetime(2026, 10, 22, tzinfo=timezone.utc)

# Never a real AWS account id in a test.
_FAKE_ACCOUNT = "123456789012"
_FAKE_TRAIL_ARN = f"arn:aws:cloudtrail:us-east-1:{_FAKE_ACCOUNT}:trail/primary"


# ─────────────────────────── harness ───────────────────────────


def _client(service):
    return boto3.client(
        service,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


@pytest.fixture(autouse=True)
def _isolated_store():
    """`_mem_attestations` and the table flags are CLASS state; snapshot and restore them."""
    saved_rows = dict(GovernComplianceService._mem_attestations)
    saved_ok = GovernComplianceService._table_ok
    saved_at = GovernComplianceService._table_failed_at
    GovernComplianceService._mem_attestations = {}
    yield
    GovernComplianceService._mem_attestations = saved_rows
    GovernComplianceService._table_ok = saved_ok
    GovernComplianceService._table_failed_at = saved_at


def _service(monkeypatch, clients):
    """A service whose only reachable AWS clients are the ones in `clients`.

    Every other probe gets a client that refuses to be built, so each takes its own
    `except Exception` branch. That keeps the test offline AND asserts that the probe under
    test owes its verdict to nothing else in the scan.
    """

    def fake_client(service, **kwargs):
        if service in clients:
            return clients[service]
        raise RuntimeError(f"{service} is not available in this test")

    monkeypatch.setattr(svc_module.boto3, "client", fake_client)
    service = GovernComplianceService(
        table_name="test-compliance",
        region="us-east-1",
        govern_region="us-east-1",
        fleet_service=None,
    )
    # Route every write to the in-memory store; see _check_table.
    service.table = None
    return service


def _run(service, source=None):
    """Run the scan; return the results keyed by (framework_id, control_id)."""
    results = asyncio.run(service.run_auto_detection())
    return {
        (r.framework_id, r.control_id): r
        for r in results
        if source is None or r.source == source
    }


def _stored(service, framework_id, control_id):
    row = service.get_attestation(framework_id, control_id)
    assert row is not None, f"nothing was persisted for {framework_id}/{control_id}"
    return row


# ─────────────────────────── fixtures ───────────────────────────


def _trail(name="primary"):
    return {
        "Name": name,
        "TrailARN": _FAKE_TRAIL_ARN,
        "HomeRegion": "us-east-1",
        "IsMultiRegionTrail": True,
    }


def _bedrock_advanced_selectors():
    """An advanced event selector that DOES put Bedrock data events in the audit record.

    `AdvancedEventSelector` requires `FieldSelectors`, and each `FieldSelector` requires
    `Field` - both enforced by botocore against the response shape.
    """
    return {
        "TrailARN": _FAKE_TRAIL_ARN,
        "AdvancedEventSelectors": [
            {
                "Name": "bedrock-data",
                "FieldSelectors": [
                    {"Field": "eventCategory", "Equals": ["Data"]},
                    {"Field": "resources.type", "Equals": ["AWS::Bedrock::AgentAlias"]},
                ],
            }
        ],
    }


def _management_only_selectors():
    return {
        "TrailARN": _FAKE_TRAIL_ARN,
        "EventSelectors": [{"ReadWriteType": "All", "IncludeManagementEvents": True}],
    }


def _alarm(namespace="AWS/Bedrock", metric="Invocations", name="alarm-1"):
    return {"AlarmName": name, "Namespace": namespace, "MetricName": metric}


def _math_alarm(namespace="AWS/Bedrock", metric="Invocations", name="math-alarm"):
    """A metric-MATH alarm: no top-level Namespace, namespaces nested under Metrics."""
    return {
        "AlarmName": name,
        "Metrics": [
            {
                "Id": "m1",
                "MetricStat": {
                    "Metric": {"Namespace": namespace, "MetricName": metric},
                    "Period": 300,
                    "Stat": "Sum",
                },
            }
        ],
    }


def _stage(name="prod", rate=None, burst=None, web_acl=None):
    stage = {"stageName": name, "deploymentId": "dep1"}
    settings = {}
    # API Gateway reports an UNSET throttle as -1 rather than omitting the key, which is the
    # exact shape that must not read as "throttling configured".
    settings["throttlingRateLimit"] = -1.0 if rate is None else float(rate)
    settings["throttlingBurstLimit"] = -1 if burst is None else int(burst)
    stage["methodSettings"] = {"*/*": settings}
    if web_acl:
        stage["webAclArn"] = web_acl
    return stage


def _budget(name="monthly", amount="500"):
    # BudgetName, TimeUnit and BudgetType are all REQUIRED by the service model.
    return {
        "BudgetName": name,
        "TimeUnit": "MONTHLY",
        "BudgetType": "COST",
        "BudgetLimit": {"Amount": amount, "Unit": "USD"},
    }


def _budget_action():
    """A fully-formed budget action - every member of `Action` is required."""
    return {
        "ActionId": "11111111-1111-1111-1111-111111111111",
        "BudgetName": "monthly",
        "NotificationType": "ACTUAL",
        "ActionType": "APPLY_IAM_POLICY",
        "ActionThreshold": {"ActionThresholdValue": 90.0, "ActionThresholdType": "PERCENTAGE"},
        "Definition": {
            "IamActionDefinition": {
                "PolicyArn": f"arn:aws:iam::{_FAKE_ACCOUNT}:policy/DenyBedrockOnBudgetBreach",
                "Roles": ["agent-runtime"],
            }
        },
        "ExecutionRoleArn": f"arn:aws:iam::{_FAKE_ACCOUNT}:role/BudgetActionRole",
        "ApprovalModel": "AUTOMATIC",
        "Status": "STANDBY",
        "Subscribers": [{"SubscriptionType": "EMAIL", "Address": "owner@example.com"}],
    }


def _sts_identity(stub):
    stub.add_response(
        "get_caller_identity",
        {
            "Account": _FAKE_ACCOUNT,
            "UserId": "AROATEST:session",
            "Arn": f"arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/AvaBackend/session",
        },
    )


def _ce_ok(stub):
    stub.add_response("get_cost_and_usage", {"ResultsByTime": []})


# ═══════════════════════ 1. CloudTrail: IsLogging decides ═══════════════════════

_CT_AUDIT = ("finos-air", "AIR-DET-001")
_CT_THIRD_PARTY = ("nist-ai-rmf", "NIST-MG-3.1")


def _cloudtrail_service(monkeypatch, script):
    ct = _client("cloudtrail")
    stub = Stubber(ct)
    script(stub)
    stub.activate()
    return _service(monkeypatch, {"cloudtrail": ct}), stub


def test_a_stopped_trail_does_not_produce_a_pass(monkeypatch):
    """THE regression. A trail exists, is returned by DescribeTrails, and is switched off.

    `StopLogging` leaves the resource in place, so the old probe's 0.95-confidence PASS was
    attainable by an account that was recording nothing at all.
    """

    def script(stub):
        stub.add_response("describe_trails", {"trailList": [_trail()]})
        stub.add_response("get_trail_status", {"IsLogging": False})

    service, stub = _cloudtrail_service(monkeypatch, script)
    detected = _run(service, source="cloudtrail")

    result = detected[_CT_AUDIT]
    assert result.detected_status is not ControlStatus.PASS
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "IsLogging=false" in result.details
    assert "NONE of the 1 examined" in result.details
    assert _stored(service, *_CT_AUDIT).status is ControlStatus.IN_PROGRESS
    # Event selectors are not even consulted for a stopped trail.
    stub.assert_no_pending_responses()


def test_a_logging_trail_without_bedrock_data_events_does_not_pass(monkeypatch):
    """Logging, and logging nothing about AI. Management events are not invocations."""

    def script(stub):
        stub.add_response("describe_trails", {"trailList": [_trail()]})
        stub.add_response("get_trail_status", {"IsLogging": True})
        stub.add_response("get_event_selectors", _management_only_selectors())

    service, _ = _cloudtrail_service(monkeypatch, script)
    detected = _run(service, source="cloudtrail")

    result = detected[_CT_AUDIT]
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "DATA-event selector" in result.details
    assert "AWS::Bedrock::*" in result.details


def test_a_logging_trail_with_bedrock_data_events_passes(monkeypatch):
    """The one shape that earns the pass, at a confidence an audit record supports."""

    def script(stub):
        stub.add_response("describe_trails", {"trailList": [_trail()]})
        stub.add_response("get_trail_status", {"IsLogging": True})
        stub.add_response("get_event_selectors", _bedrock_advanced_selectors())

    service, _ = _cloudtrail_service(monkeypatch, script)
    detected = _run(service, source="cloudtrail")

    result = detected[_CT_AUDIT]
    assert result.detected_status is ControlStatus.PASS
    # Not the 0.95 the existence check claimed: this measures the audit record, not DLP.
    assert result.confidence == pytest.approx(0.6)
    assert "IsLogging=true" in result.details
    assert "prevention half is NOT evidenced" in result.details
    assert _stored(service, *_CT_AUDIT).status is ControlStatus.PASS


def test_a_classic_data_resource_selector_is_recognised_too(monkeypatch):
    """The other selector shape: EventSelectors[].DataResources[].Type."""

    def script(stub):
        stub.add_response("describe_trails", {"trailList": [_trail()]})
        stub.add_response("get_trail_status", {"IsLogging": True})
        stub.add_response(
            "get_event_selectors",
            {
                "TrailARN": _FAKE_TRAIL_ARN,
                "EventSelectors": [
                    {
                        "ReadWriteType": "All",
                        "IncludeManagementEvents": True,
                        "DataResources": [
                            {"Type": "AWS::Bedrock::Guardrail", "Values": ["arn:*"]}
                        ],
                    }
                ],
            },
        )

    service, _ = _cloudtrail_service(monkeypatch, script)
    assert _run(service, source="cloudtrail")[_CT_AUDIT].detected_status is ControlStatus.PASS


def test_a_trail_whose_status_cannot_be_read_is_not_a_pass_and_not_a_gap(monkeypatch):
    """"Unreadable" must not collapse into "not logging", and must never pass."""

    def script(stub):
        stub.add_response("describe_trails", {"trailList": [_trail()]})
        stub.add_client_error(
            "get_trail_status",
            service_error_code="AccessDeniedException",
            service_message="not authorized to perform: cloudtrail:GetTrailStatus",
        )

    service, _ = _cloudtrail_service(monkeypatch, script)
    result = _run(service, source="cloudtrail")[_CT_AUDIT]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert result.confidence == pytest.approx(0.3)
    assert "NOT established" in result.details


def test_no_trails_at_all_is_a_measured_absence_not_a_pass(monkeypatch):
    def script(stub):
        stub.add_response("describe_trails", {"trailList": []})

    service, _ = _cloudtrail_service(monkeypatch, script)
    result = _run(service, source="cloudtrail")[_CT_AUDIT]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "No CloudTrail trail exists" in result.details


def test_a_failed_cloudtrail_read_writes_nothing(monkeypatch):
    """A throttle must not be written down as "no trails exist", in either direction."""

    def script(stub):
        stub.add_client_error(
            "describe_trails",
            service_error_code="ThrottlingException",
            service_message="Rate exceeded",
        )

    service, _ = _cloudtrail_service(monkeypatch, script)
    detected = _run(service, source="cloudtrail")

    assert detected == {}
    assert service.get_attestation(*_CT_AUDIT) is None
    assert service.get_attestation(*_CT_THIRD_PARTY) is None


def test_the_third_party_control_is_never_passed_from_cloudtrail(monkeypatch):
    """NIST-MG-3.1 is 'AI risks ... from THIRD-PARTY entities are monitored'.

    A trail in this account says nothing about a vendor. It is still WRITTEN, because the
    row has to be able to overwrite the PASS the existence check persisted - silence leaves
    that PASS standing. The frontend checklist's own autoDetectSource for it is
    'config-rules'.
    """

    def script(stub):
        stub.add_response("describe_trails", {"trailList": [_trail()]})
        stub.add_response("get_trail_status", {"IsLogging": True})
        stub.add_response("get_event_selectors", _bedrock_advanced_selectors())

    service, _ = _cloudtrail_service(monkeypatch, script)
    detected = _run(service, source="cloudtrail")

    # The audit control passed on this very same read, so this is not a blanket downgrade.
    assert detected[_CT_AUDIT].detected_status is ControlStatus.PASS
    result = detected[_CT_THIRD_PARTY]
    assert result.detected_status is not ControlStatus.PASS
    assert result.confidence == pytest.approx(0.2)
    assert "third-party entities" in result.details
    assert _stored(service, *_CT_THIRD_PARTY).status is ControlStatus.IN_PROGRESS


def test_a_stale_cloudtrail_pass_is_corrected_on_the_next_run(monkeypatch):
    """The reason this path was the dangerous half: its verdict is PERSISTED.

    A row the existence probe wrote keeps claiming PASS until something overwrites it.
    """

    def script(stub):
        stub.add_response("describe_trails", {"trailList": [_trail()]})
        stub.add_response("get_trail_status", {"IsLogging": False})

    service, _ = _cloudtrail_service(monkeypatch, script)
    GovernComplianceService._mem_attestations["finos-air#AIR-DET-001"] = ControlAttestation(
        control_id="AIR-DET-001",
        framework_id="finos-air",
        status=ControlStatus.PASS,
        notes="Auto-detected from cloudtrail: 1 CloudTrail trails active",
        auto_detected=True,
        auto_detection_source="cloudtrail",
    )

    _run(service, source="cloudtrail")

    row = _stored(service, *_CT_AUDIT)
    assert row.status is ControlStatus.IN_PROGRESS
    assert "CloudTrail trails active" not in (row.notes or "")
    assert "IsLogging=false" in (row.notes or "")


# ═══════════════════════ 2. CloudWatch: the namespace decides ═══════════════════════

_CW_MONITORING = [
    ("nist-ai-rmf", "NIST-MS-1.1"),
    ("sr26-2", "USE-2"),
    ("finos-air", "AIR-DET-004"),
]
_CW_DOW = ("finos-air", "AIR-DET-009")
_CW_DRIFT = [("finos-air", "AIR-OP-014"), ("finos-air", "AIR-OP-019")]


def _cloudwatch_service(monkeypatch, script):
    cw = _client("cloudwatch")
    stub = Stubber(cw)
    script(stub)
    stub.activate()
    return _service(monkeypatch, {"cloudwatch": cw}), stub


def test_alarms_on_unrelated_namespaces_do_not_pass_an_ai_monitoring_control(monkeypatch):
    """THE regression. Two alarms exist; neither has anything to do with AI."""

    def script(stub):
        stub.add_response(
            "describe_alarms",
            {
                "MetricAlarms": [
                    _alarm("AWS/RDS", "CPUUtilization", "rds-cpu"),
                    _alarm("AWS/EC2", "StatusCheckFailed", "ec2-health"),
                ]
            },
        )

    service, _ = _cloudwatch_service(monkeypatch, script)
    detected = _run(service, source="cloudwatch")

    for key in _CW_MONITORING + _CW_DRIFT + [_CW_DOW]:
        assert detected[key].detected_status is not ControlStatus.PASS, key
        assert detected[key].detected_status is ControlStatus.IN_PROGRESS, key
    assert "NONE of 2 CloudWatch alarms watches an AI/agent namespace" in (
        detected[_CW_MONITORING[0]].details
    )
    for framework_id, control_id in _CW_MONITORING:
        assert _stored(service, framework_id, control_id).status is ControlStatus.IN_PROGRESS


def test_an_ai_namespace_alarm_passes_the_monitoring_controls_only(monkeypatch):
    """A Bedrock alarm IS an active AI metric threshold - and is not a drift monitor."""

    def script(stub):
        stub.add_response(
            "describe_alarms",
            {"MetricAlarms": [_alarm("AWS/RDS", "CPUUtilization"), _alarm("AWS/Bedrock")]},
        )

    service, _ = _cloudwatch_service(monkeypatch, script)
    detected = _run(service, source="cloudwatch")

    for key in _CW_MONITORING:
        assert detected[key].detected_status is ControlStatus.PASS, key
        # Not the 0.85 the alarm count claimed.
        assert detected[key].confidence == pytest.approx(0.6), key
        assert "1 of 2 CloudWatch alarms watch an AI/agent namespace" in detected[key].details
        assert "per-agent alarm COVERAGE" in detected[key].details
    for key in _CW_DRIFT:
        assert detected[key].detected_status is ControlStatus.IN_PROGRESS, key
        assert detected[key].confidence == pytest.approx(0.2), key


def test_a_metric_math_alarm_namespace_is_not_missed(monkeypatch):
    """A metric-math alarm carries no top-level Namespace; the namespace is nested."""

    def script(stub):
        stub.add_response("describe_alarms", {"MetricAlarms": [_math_alarm("AWS/Bedrock")]})

    service, _ = _cloudwatch_service(monkeypatch, script)
    detected = _run(service, source="cloudwatch")

    assert detected[_CW_MONITORING[0]].detected_status is ControlStatus.PASS


def test_the_denial_of_wallet_control_needs_a_spend_or_token_alarm(monkeypatch):
    """AIR-DET-009 conjoins AI alerting AND DoW spend monitoring; half is not enough."""

    def script(stub):
        stub.add_response("describe_alarms", {"MetricAlarms": [_alarm("AWS/Bedrock")]})

    service, _ = _cloudwatch_service(monkeypatch, script)
    detected = _run(service, source="cloudwatch")

    # The alerting half passed the other three controls on this same read.
    assert detected[_CW_MONITORING[0]].detected_status is ControlStatus.PASS
    result = detected[_CW_DOW]
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "Denial-of-Wallet half is not" in result.details


def test_a_token_metric_alarm_satisfies_the_denial_of_wallet_half(monkeypatch):
    def script(stub):
        stub.add_response(
            "describe_alarms",
            {
                "MetricAlarms": [
                    _alarm("AWS/Bedrock"),
                    _alarm("AWS/Bedrock", "InputTokenCount", "token-burn"),
                ]
            },
        )

    service, _ = _cloudwatch_service(monkeypatch, script)
    result = _run(service, source="cloudwatch")[_CW_DOW]

    assert result.detected_status is ControlStatus.PASS
    assert "spend or token consumption" in result.details


def test_a_billing_alarm_alone_does_not_pass_the_denial_of_wallet_control(monkeypatch):
    """AWS/Billing is spend monitoring and is not AI system alerting."""

    def script(stub):
        stub.add_response(
            "describe_alarms",
            {"MetricAlarms": [_alarm("AWS/Billing", "EstimatedCharges", "bill")]},
        )

    service, _ = _cloudwatch_service(monkeypatch, script)
    assert _run(service, source="cloudwatch")[_CW_DOW].detected_status is ControlStatus.IN_PROGRESS


def test_a_failed_alarm_read_writes_nothing(monkeypatch):
    def script(stub):
        stub.add_client_error(
            "describe_alarms",
            service_error_code="AccessDeniedException",
            service_message="not authorized to perform: cloudwatch:DescribeAlarms",
        )

    service, _ = _cloudwatch_service(monkeypatch, script)
    detected = _run(service, source="cloudwatch")

    assert detected == {}
    for framework_id, control_id in _CW_MONITORING + _CW_DRIFT + [_CW_DOW]:
        assert service.get_attestation(framework_id, control_id) is None


# ═══════════════════════ 3. API Gateway: the stage decides ═══════════════════════

_AG_RATE = ("owasp-llm-top10", "LLM10-1")
_AG_QOS = ("finos-air", "AIR-PREV-008")


def _apigateway_service(monkeypatch, script):
    ag = _client("apigateway")
    stub = Stubber(ag)
    script(stub)
    stub.activate()
    return _service(monkeypatch, {"apigateway": ag}), stub


def test_an_api_with_an_unthrottled_stage_does_not_pass_rate_limiting(monkeypatch):
    """THE regression. The API exists; every throttle on its stage is the -1 "unset" value."""

    def script(stub):
        stub.add_response("get_rest_apis", {"items": [{"id": "api1", "name": "agents"}]})
        stub.add_response("get_stages", {"item": [_stage()]})

    service, _ = _apigateway_service(monkeypatch, script)
    detected = _run(service, source="api-gateway")

    result = detected[_AG_RATE]
    assert result.detected_status is not ControlStatus.PASS
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "NONE of the 1 API Gateway stages examined" in result.details
    assert "-1" in result.details
    assert _stored(service, *_AG_RATE).status is ControlStatus.IN_PROGRESS


def test_an_api_with_no_stage_does_not_pass_rate_limiting(monkeypatch):
    """Throttling is a stage setting, so an API with no stage throttles nothing."""

    def script(stub):
        stub.add_response("get_rest_apis", {"items": [{"id": "api1"}]})
        stub.add_response("get_stages", {"item": []})

    service, _ = _apigateway_service(monkeypatch, script)
    result = _run(service, source="api-gateway")[_AG_RATE]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "NO deployed stage" in result.details


def test_a_throttled_stage_passes_rate_limiting(monkeypatch):
    def script(stub):
        stub.add_response("get_rest_apis", {"items": [{"id": "api1"}]})
        stub.add_response("get_stages", {"item": [_stage(rate=100, burst=200)]})

    service, _ = _apigateway_service(monkeypatch, script)
    detected = _run(service, source="api-gateway")

    result = detected[_AG_RATE]
    assert result.detected_status is ControlStatus.PASS
    assert result.confidence == pytest.approx(0.6)
    assert "throttlingRateLimit / throttlingBurstLimit > 0" in result.details
    # ...but the QoS/DDoS control needs the WAF half as well.
    assert detected[_AG_QOS].detected_status is ControlStatus.IN_PROGRESS
    assert "DDoS-prevention half is not" in detected[_AG_QOS].details


def test_qos_needs_both_a_throttle_and_a_web_acl(monkeypatch):
    """AIR-PREV-008's seeded evidence is literally "Rate limits + WAF"; both are measured."""

    def script(stub):
        stub.add_response("get_rest_apis", {"items": [{"id": "api1"}]})
        stub.add_response(
            "get_stages",
            {
                "item": [
                    _stage(
                        rate=100,
                        burst=200,
                        web_acl=f"arn:aws:wafv2:us-east-1:{_FAKE_ACCOUNT}:regional/webacl/x/y",
                    )
                ]
            },
        )

    service, _ = _apigateway_service(monkeypatch, script)
    result = _run(service, source="api-gateway")[_AG_QOS]

    assert result.detected_status is ControlStatus.PASS
    assert "WAF web ACL associated" in result.details
    # The stage's webAclArn must not be echoed into a persisted evidence string.
    assert _FAKE_ACCOUNT not in result.details
    assert _FAKE_ACCOUNT not in (_stored(service, *_AG_QOS).notes or "")


def test_a_true_valued_throttle_key_is_not_counted_as_a_throttle(monkeypatch):
    """`bool` is a subclass of `int` and `True > 0`; it is not a rate limit."""

    def script(stub):
        stub.add_response("get_rest_apis", {"items": [{"id": "api1"}]})
        stage = _stage()
        stage["methodSettings"]["*/*"]["metricsEnabled"] = True
        stub.add_response("get_stages", {"item": [stage]})

    service, _ = _apigateway_service(monkeypatch, script)
    assert _run(service, source="api-gateway")[_AG_RATE].detected_status is ControlStatus.IN_PROGRESS


def test_no_rest_api_at_all_is_a_measured_absence_not_a_pass(monkeypatch):
    def script(stub):
        stub.add_response("get_rest_apis", {"items": []})

    service, _ = _apigateway_service(monkeypatch, script)
    detected = _run(service, source="api-gateway")

    for key in (_AG_RATE, _AG_QOS):
        assert detected[key].detected_status is ControlStatus.IN_PROGRESS, key
        assert "No API Gateway REST API exists" in detected[key].details


def test_a_failed_api_gateway_read_writes_nothing(monkeypatch):
    def script(stub):
        stub.add_client_error(
            "get_rest_apis",
            service_error_code="AccessDeniedException",
            service_message="not authorized to perform: apigateway:GET",
        )

    service, _ = _apigateway_service(monkeypatch, script)
    detected = _run(service, source="api-gateway")

    assert detected == {}
    for framework_id, control_id in (_AG_RATE, _AG_QOS):
        assert service.get_attestation(framework_id, control_id) is None


def test_unreadable_stages_do_not_read_as_unthrottled(monkeypatch):
    """One API's stages are denied; "unreadable" is disclosed, never silently a gap claim."""

    def script(stub):
        stub.add_response("get_rest_apis", {"items": [{"id": "api1"}, {"id": "api2"}]})
        stub.add_response("get_stages", {"item": [_stage(rate=50)]})
        stub.add_client_error(
            "get_stages",
            service_error_code="AccessDeniedException",
            service_message="not authorized",
        )

    service, _ = _apigateway_service(monkeypatch, script)
    result = _run(service, source="api-gateway")[_AG_RATE]

    assert result.detected_status is ControlStatus.PASS
    assert "Stages were unreadable on 1 API(s)." in result.details


# ═══════════════════════ 4. Cost Explorer: the budget decides ═══════════════════════

_CE_QUOTA = ("owasp-llm-top10", "LLM10-2")


def _cost_service(monkeypatch, *, ce_script, budgets_script=None, with_sts=True):
    ce = _client("ce")
    ce_stub = Stubber(ce)
    ce_script(ce_stub)
    ce_stub.activate()
    clients = {"ce": ce}

    if with_sts:
        sts = _client("sts")
        sts_stub = Stubber(sts)
        _sts_identity(sts_stub)
        sts_stub.activate()
        clients["sts"] = sts
    if budgets_script is not None:
        bud = _client("budgets")
        bud_stub = Stubber(bud)
        budgets_script(bud_stub)
        bud_stub.activate()
        clients["budgets"] = bud
    return _service(monkeypatch, clients)


def test_cost_explorer_reachability_alone_no_longer_writes_a_pass(monkeypatch):
    """THE regression. The API answers; the account defines no budget at all."""
    service = _cost_service(
        monkeypatch,
        ce_script=_ce_ok,
        budgets_script=lambda s: s.add_response("describe_budgets", {"Budgets": []}),
    )
    result = _run(service, source="cost-explorer")[_CE_QUOTA]

    assert result.detected_status is not ControlStatus.PASS
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "No AWS Budget is defined" in result.details
    assert "which measures neither" in result.details
    assert _stored(service, *_CE_QUOTA).status is ControlStatus.IN_PROGRESS


def test_a_budget_without_an_action_is_a_threshold_not_a_circuit_breaker(monkeypatch):
    """LLM10-2 is "Token / cost quotas and budget CIRCUIT-BREAKERS"."""

    def budgets(stub):
        stub.add_response("describe_budgets", {"Budgets": [_budget()]})
        stub.add_response("describe_budget_actions_for_budget", {"Actions": []})

    service = _cost_service(monkeypatch, ce_script=_ce_ok, budgets_script=budgets)
    result = _run(service, source="cost-explorer")[_CE_QUOTA]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert result.confidence == pytest.approx(0.5)
    assert "nothing enforces it" in result.details


def test_a_budget_with_an_action_passes(monkeypatch):
    def budgets(stub):
        stub.add_response("describe_budgets", {"Budgets": [_budget()]})
        stub.add_response(
            "describe_budget_actions_for_budget", {"Actions": [_budget_action()]}
        )

    service = _cost_service(monkeypatch, ce_script=_ce_ok, budgets_script=budgets)
    result = _run(service, source="cost-explorer")[_CE_QUOTA]

    assert result.detected_status is ControlStatus.PASS
    assert result.confidence == pytest.approx(0.6)
    assert "enforcing circuit-breaker" in result.details
    # Budget names leak org structure and are deliberately absent; so is the account id,
    # which rides in on the action's ExecutionRoleArn.
    assert "monthly" not in result.details
    assert _FAKE_ACCOUNT not in result.details


def test_an_unreadable_budget_list_is_not_measured_rather_than_absent(monkeypatch):
    """"budgets denied" and "no budget exists" are different claims; only one is a finding."""

    def budgets(stub):
        stub.add_client_error(
            "describe_budgets",
            service_error_code="AccessDeniedException",
            service_message=(
                f"User: arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/AvaBackend/session is not "
                "authorized to perform: budgets:ViewBudget"
            ),
        )

    service = _cost_service(monkeypatch, ce_script=_ce_ok, budgets_script=budgets)
    result = _run(service, source="cost-explorer")[_CE_QUOTA]

    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert "NOT MEASURED" in result.details
    assert "is NOT the same as there being none" in result.details
    # An AccessDenied quotes the caller's own role ARN, and this string is PERSISTED.
    assert _FAKE_ACCOUNT not in result.details
    assert "arn:aws:sts::" not in result.details
    notes = _stored(service, *_CE_QUOTA).notes or ""
    assert _FAKE_ACCOUNT not in notes
    assert "arn:aws:sts::" not in notes


def test_a_failed_cost_explorer_read_writes_nothing(monkeypatch):
    """The probe's own primary read failed, so it measured nothing and attests nothing."""

    def ce_script(stub):
        stub.add_client_error(
            "get_cost_and_usage",
            service_error_code="AccessDeniedException",
            service_message="not authorized to perform: ce:GetCostAndUsage",
        )

    service = _cost_service(monkeypatch, ce_script=ce_script, with_sts=False)
    detected = _run(service, source="cost-explorer")

    assert detected == {}
    assert service.get_attestation(*_CE_QUOTA) is None


def test_the_cost_explorer_window_is_computed_not_hardcoded():
    """The probe carried Start="2026-07-01" / End="2026-07-20" as literals.

    Two defects in one: already three months stale by 2026-10-22, and on a path out of Cost
    Explorer's retention, where it would start failing with a ValidationException that reads
    exactly like a permissions problem.
    """
    assert svc_module._cost_window(date(2026, 10, 22)) == ("2026-10-01", "2026-11-01")
    # Year rollover, and a 31-day month, both of which naive date arithmetic gets wrong.
    assert svc_module._cost_window(date(2026, 12, 5)) == ("2026-12-01", "2027-01-01")
    assert svc_module._cost_window(date(2027, 1, 31)) == ("2027-01-01", "2027-02-01")
    assert svc_module._cost_window(date(2028, 2, 29)) == ("2028-02-01", "2028-03-01")


def test_the_stale_hardcoded_window_is_gone_from_the_source():
    """A static guard: the literal must not come back by copy-paste."""
    source = pathlib.Path(svc_module.__file__).read_text(encoding="utf-8")
    # Named as fragments so this assertion does not itself reintroduce the pair.
    assert '"Start": "2026-07-01"' not in source
    assert '"End": "2026-07-20"' not in source


def test_the_probe_queries_the_current_month(monkeypatch):
    """Derived independently of `_cost_window`, so this is not a tautology."""
    today = datetime.utcnow().date()
    expected_start = date(today.year, today.month, 1).isoformat()
    expected_end = (
        date(today.year + 1, 1, 1)
        if today.month == 12
        else date(today.year, today.month + 1, 1)
    ).isoformat()

    def ce_script(stub):
        stub.add_response(
            "get_cost_and_usage",
            {"ResultsByTime": []},
            expected_params={
                "TimePeriod": {"Start": expected_start, "End": expected_end},
                "Granularity": "MONTHLY",
                "Metrics": ["UnblendedCost"],
            },
        )

    service = _cost_service(
        monkeypatch,
        ce_script=ce_script,
        budgets_script=lambda s: s.add_response("describe_budgets", {"Budgets": []}),
    )
    # Stubber raises if the request does not match expected_params, so reaching a verdict at
    # all is the assertion.
    assert _run(service, source="cost-explorer")[_CE_QUOTA].detected_status is (
        ControlStatus.IN_PROGRESS
    )


# ═══════════════════════ 5. The downgrades ═══════════════════════

_IAM_CONTROLS = [
    ("finos-air", "AIR-PREV-012"),
    ("owasp-llm-top10", "LLM08-1"),
    ("owasp-llm-top10", "LLM06-1"),
]


def test_an_iam_policy_existing_does_not_pass_least_privilege(monkeypatch):
    """One policy granting Action:* on Resource:* satisfied the old count exactly as well."""
    iam = _client("iam")
    stub = Stubber(iam)
    stub.add_response(
        "list_policies",
        {
            "Policies": [
                {
                    "PolicyName": "AdminEverything",
                    "Arn": f"arn:aws:iam::{_FAKE_ACCOUNT}:policy/AdminEverything",
                }
            ]
        },
    )
    stub.activate()
    service = _service(monkeypatch, {"iam": iam})

    detected = _run(service, source="iam")

    for key in _IAM_CONTROLS:
        result = detected[key]
        assert result.detected_status is not ControlStatus.PASS, key
        assert result.detected_status is ControlStatus.IN_PROGRESS, key
        assert result.confidence == pytest.approx(0.2), key
        assert 'Action:"*" on Resource:"*"' in result.details, key
        # The policy ARN must not ride into the persisted evidence.
        assert _FAKE_ACCOUNT not in result.details, key
        assert _stored(service, *key).status is ControlStatus.IN_PROGRESS


def test_a_failed_iam_read_writes_nothing(monkeypatch):
    iam = _client("iam")
    stub = Stubber(iam)
    stub.add_client_error(
        "list_policies",
        service_error_code="AccessDeniedException",
        service_message="not authorized to perform: iam:ListPolicies",
    )
    stub.activate()
    service = _service(monkeypatch, {"iam": iam})

    assert _run(service, source="iam") == {}
    for framework_id, control_id in _IAM_CONTROLS:
        assert service.get_attestation(framework_id, control_id) is None


_SECRETS_CONTROL = ("owasp-llm-top10", "LLM07-1")


def test_secrets_existing_cannot_establish_no_secrets_in_prompts(monkeypatch):
    """The control asserts a NEGATIVE; the offered evidence was that secrets exist."""
    sm = _client("secretsmanager")
    stub = Stubber(sm)
    stub.add_response(
        "list_secrets",
        {"SecretList": [{"Name": "ava/prod/api-key", "ARN": "arn:aws:secretsmanager:"
                         f"us-east-1:{_FAKE_ACCOUNT}:secret:ava/prod/api-key-AbCdEf"}]},
    )
    stub.activate()
    service = _service(monkeypatch, {"secretsmanager": sm})

    result = _run(service, source="secrets-manager")[_SECRETS_CONTROL]

    assert result.detected_status is not ControlStatus.PASS
    assert result.detected_status is ControlStatus.IN_PROGRESS
    assert result.confidence == pytest.approx(0.2)
    assert "inference ran backwards" in result.details
    assert "no secret value is read" in result.details
    assert _FAKE_ACCOUNT not in result.details
    assert _stored(service, *_SECRETS_CONTROL).status is ControlStatus.IN_PROGRESS


def test_a_failed_secrets_read_writes_nothing(monkeypatch):
    sm = _client("secretsmanager")
    stub = Stubber(sm)
    stub.add_client_error(
        "list_secrets",
        service_error_code="AccessDeniedException",
        service_message="not authorized to perform: secretsmanager:ListSecrets",
    )
    stub.activate()
    service = _service(monkeypatch, {"secretsmanager": sm})

    assert _run(service, source="secrets-manager") == {}
    assert service.get_attestation(*_SECRETS_CONTROL) is None


_AGENT_INVENTORY = [("nist-ai-rmf", "NIST-GV-1.6"), ("sr26-2", "GOV-1")]
_AGENT_MODEL_CLAIMS = [("finos-air", "AIR-OP-005"), ("owasp-llm-top10", "LLM03-1")]


def _agent_summary(i=1):
    # agentId, agentName, agentStatus and updatedAt are all REQUIRED by the service model.
    return {
        "agentId": f"AGENT{i}",
        "agentName": f"agent-{i}",
        "agentStatus": "PREPARED",
        "updatedAt": NOW,
        "latestAgentVersion": "3",
    }


def test_an_agent_list_is_an_inventory_but_not_model_versioning_or_provenance(monkeypatch):
    """The ONE probe where existence was part-right, so it splits rather than downgrading.

    Verified against the botocore ListAgents output shape: an `agentSummary` carries no
    foundation-model identifier at all, so the read cannot name a model - let alone its
    version or its provenance.
    """
    ba = _client("bedrock-agent")
    stub = Stubber(ba)
    stub.add_response("list_agents", {"agentSummaries": [_agent_summary(1), _agent_summary(2)]})
    stub.activate()
    service = _service(monkeypatch, {"bedrock-agent": ba})

    detected = _run(service, source="bedrock-agents")

    for key in _AGENT_INVENTORY:
        assert detected[key].detected_status is ControlStatus.PASS, key
        # Not the 0.8 the same count claimed for all four.
        assert detected[key].confidence < 0.8, key
        assert "2 Bedrock Agents" in detected[key].details, key
    assert "no foundation-model identifier" in detected[("sr26-2", "GOV-1")].details

    for key in _AGENT_MODEL_CLAIMS:
        assert detected[key].detected_status is not ControlStatus.PASS, key
        assert detected[key].detected_status is ControlStatus.IN_PROGRESS, key
        assert _stored(service, *key).status is ControlStatus.IN_PROGRESS


def test_an_empty_agent_list_does_not_pass_the_inventory_controls(monkeypatch):
    """An API answering empty shows it is reachable, not that an inventory covers the estate."""
    ba = _client("bedrock-agent")
    stub = Stubber(ba)
    stub.add_response("list_agents", {"agentSummaries": []})
    stub.activate()
    service = _service(monkeypatch, {"bedrock-agent": ba})

    detected = _run(service, source="bedrock-agents")
    for key in _AGENT_INVENTORY:
        assert detected[key].detected_status is ControlStatus.IN_PROGRESS, key


def test_a_failed_agent_read_writes_nothing(monkeypatch):
    ba = _client("bedrock-agent")
    stub = Stubber(ba)
    stub.add_client_error(
        "list_agents",
        service_error_code="ThrottlingException",
        service_message="Rate exceeded",
    )
    stub.activate()
    service = _service(monkeypatch, {"bedrock-agent": ba})

    assert _run(service, source="bedrock-agents") == {}
    for framework_id, control_id in _AGENT_INVENTORY + _AGENT_MODEL_CLAIMS:
        assert service.get_attestation(framework_id, control_id) is None


# ═══════════════════════ 6. AWS Config: honest existence ═══════════════════════

_CONFIG_CONTROL = ("finos-air", "AIR-D-002")


def test_config_rules_keep_a_pass_but_at_an_honest_confidence(monkeypatch):
    """Existence IS this row's claim - monitoring is CONFIGURED - so a PASS is honest.

    What changed is the confidence (0.85 -> 0.5) and an evidence string that states the two
    things the count does not show.
    """
    cfg = _client("config")
    stub = Stubber(cfg)
    # `Source` is REQUIRED on a ConfigRule and `Owner` is required inside it, both enforced
    # by botocore against the response shape.
    stub.add_response(
        "describe_config_rules",
        {
            "ConfigRules": [
                {
                    "ConfigRuleName": "encrypted-volumes",
                    "Source": {"Owner": "AWS", "SourceIdentifier": "ENCRYPTED_VOLUMES"},
                }
            ]
        },
    )
    stub.activate()
    service = _service(monkeypatch, {"config": cfg})

    result = _run(service, source="aws-config")[_CONFIG_CONTROL]

    assert result.detected_status is ControlStatus.PASS
    assert result.confidence == pytest.approx(0.5)
    assert "1 AWS Config rules active" in result.details
    assert "Not shown" in result.details


def test_no_config_rules_is_a_measured_absence(monkeypatch):
    cfg = _client("config")
    stub = Stubber(cfg)
    stub.add_response("describe_config_rules", {"ConfigRules": []})
    stub.activate()
    service = _service(monkeypatch, {"config": cfg})

    result = _run(service, source="aws-config")[_CONFIG_CONTROL]
    assert result.detected_status is ControlStatus.IN_PROGRESS


def test_a_failed_config_read_writes_nothing(monkeypatch):
    cfg = _client("config")
    stub = Stubber(cfg)
    stub.add_client_error(
        "describe_config_rules",
        service_error_code="AccessDeniedException",
        service_message="not authorized to perform: config:DescribeConfigRules",
    )
    stub.activate()
    service = _service(monkeypatch, {"config": cfg})

    assert _run(service, source="aws-config") == {}
    assert service.get_attestation(*_CONFIG_CONTROL) is None


# ═══════════════════════ 7. Cross-cutting invariants ═══════════════════════

#: Every (framework_id, control_id) the eight non-guardrail probes write. Listed as DATA so
#: dropping one has to be a deliberate edit to a test that explains why.
_ALL_PROBED_CONTROLS = frozenset(
    [_CT_AUDIT, _CT_THIRD_PARTY, _CONFIG_CONTROL, _CW_DOW, _CE_QUOTA, _AG_RATE, _AG_QOS]
    + _CW_MONITORING
    + _CW_DRIFT
    + _IAM_CONTROLS
    + _AGENT_INVENTORY
    + _AGENT_MODEL_CLAIMS
    + [_SECRETS_CONTROL]
)

#: HKMA ART controls written by these same eight probes, held SEPARATELY from the twenty.
#:
#: The twenty are the controls the existence-proxy defect spanned, and that count is pinned
#: below as the historical record of its scope. HKMA-R-4.2 is a later addition to the
#: CloudWatch probe - the same alarm read, a different framework - so folding it into the
#: twenty would silently rewrite what that number means. The whole-scan assertion uses the
#: union, so a new control still cannot slip into any probe unnoticed.
_HKMA_PROBED_CONTROLS = frozenset([("hkma-art", "HKMA-R-4.2")])

#: Every control any probe in this file's scope writes, for the whole-scan assertion.
_EVERY_PROBED_CONTROL = _ALL_PROBED_CONTROLS | _HKMA_PROBED_CONTROLS


def test_twenty_controls_are_covered_by_these_tests():
    """The defect spanned twenty controls across eight probes. Pin the count."""
    assert len(_ALL_PROBED_CONTROLS) == 20


def test_an_account_with_nothing_configured_passes_nothing(monkeypatch):
    """The whole-scan version of the rule: every probe answers, every answer is empty.

    Not one of the twenty may come back PASS from a successful read of an empty account.
    """
    stubs = {}
    for service_name, op, payload in (
        ("cloudtrail", "describe_trails", {"trailList": []}),
        ("config", "describe_config_rules", {"ConfigRules": []}),
        ("bedrock-agent", "list_agents", {"agentSummaries": []}),
        ("cloudwatch", "describe_alarms", {"MetricAlarms": []}),
        ("iam", "list_policies", {"Policies": []}),
        ("secretsmanager", "list_secrets", {"SecretList": []}),
        ("apigateway", "get_rest_apis", {"items": []}),
    ):
        client = _client(service_name)
        stub = Stubber(client)
        stub.add_response(op, payload)
        stub.activate()
        stubs[service_name] = client

    ce = _client("ce")
    ce_stub = Stubber(ce)
    _ce_ok(ce_stub)
    ce_stub.activate()
    stubs["ce"] = ce

    sts = _client("sts")
    sts_stub = Stubber(sts)
    _sts_identity(sts_stub)
    sts_stub.activate()
    stubs["sts"] = sts

    budgets = _client("budgets")
    bud_stub = Stubber(budgets)
    bud_stub.add_response("describe_budgets", {"Budgets": []})
    bud_stub.activate()
    stubs["budgets"] = budgets

    service = _service(monkeypatch, stubs)
    detected = _run(service)

    assert set(detected) == _EVERY_PROBED_CONTROL, (
        "a probe stopped writing a control, or started writing a new one"
    )
    passing = {k for k, v in detected.items() if v.detected_status is ControlStatus.PASS}
    assert passing == set(), f"an empty account still passes: {sorted(passing)}"
    # The three HKMA arms that join another service (A-3 / R-4.4 / R-5.1) wrote NOTHING,
    # because the fleet, audit-posture and Macie reads all failed here - no client was
    # supplied for them. That is the rule holding for a joined service exactly as it holds
    # for a boto3 call: an unanswered read is not an empty account.
    for control_id in ("HKMA-A-3", "HKMA-R-4.4", "HKMA-R-5.1"):
        assert service.get_attestation("hkma-art", control_id) is None, control_id


def test_no_evidence_string_ever_carries_an_account_id_or_an_arn(monkeypatch):
    """Every probe denied, with an AccessDenied that quotes the caller's own role ARN.

    `_emit` masks `details` as a last line of defence, because the string is both returned
    by POST /govern/compliance/auto-detect and stored on the attestation row.
    """
    denial = (
        f"User: arn:aws:sts::{_FAKE_ACCOUNT}:assumed-role/AvaBackend/session is not "
        "authorized to perform this action"
    )
    stubs = {}
    for service_name, op in (
        ("cloudtrail", "describe_trails"),
        ("config", "describe_config_rules"),
        ("bedrock-agent", "list_agents"),
        ("cloudwatch", "describe_alarms"),
        ("iam", "list_policies"),
        ("secretsmanager", "list_secrets"),
        ("apigateway", "get_rest_apis"),
    ):
        client = _client(service_name)
        stub = Stubber(client)
        stub.add_client_error(
            op, service_error_code="AccessDeniedException", service_message=denial
        )
        stub.activate()
        stubs[service_name] = client

    ce = _client("ce")
    ce_stub = Stubber(ce)
    _ce_ok(ce_stub)
    ce_stub.activate()
    stubs["ce"] = ce

    sts = _client("sts")
    sts_stub = Stubber(sts)
    _sts_identity(sts_stub)
    sts_stub.activate()
    stubs["sts"] = sts

    budgets = _client("budgets")
    bud_stub = Stubber(budgets)
    bud_stub.add_client_error(
        "describe_budgets",
        service_error_code="AccessDeniedException",
        service_message=denial,
    )
    bud_stub.activate()
    stubs["budgets"] = budgets

    service = _service(monkeypatch, stubs)
    results = asyncio.run(service.run_auto_detection())

    # Only the cost probe got far enough to write anything; the other seven read-failures
    # wrote nothing at all, which is itself the rule.
    assert {r.control_id for r in results} == {"LLM10-2"}
    for result in results:
        assert _FAKE_ACCOUNT not in result.details
        assert "arn:aws" not in result.details
        notes = _stored(service, result.framework_id, result.control_id).notes or ""
        assert _FAKE_ACCOUNT not in notes
        assert "arn:aws" not in notes


def test_a_manual_attestation_is_never_overwritten_by_a_downgrade(monkeypatch):
    """A human's verdict outranks the scanner's, in both directions.

    Including the new direction this change introduces: the scanner must not demote a
    control a reviewer has passed with real evidence.
    """
    iam = _client("iam")
    stub = Stubber(iam)
    stub.add_response(
        "list_policies", {"Policies": [{"PolicyName": "ScopedKbRead"}]}
    )
    stub.activate()
    service = _service(monkeypatch, {"iam": iam})
    GovernComplianceService._mem_attestations["owasp-llm-top10#LLM06-1"] = ControlAttestation(
        control_id="LLM06-1",
        framework_id="owasp-llm-top10",
        status=ControlStatus.PASS,
        notes="Second-line review: Cedar action scope verified against the tool manifest",
        auto_detected=False,
        updated_by="risk@example.com",
    )

    _run(service, source="iam")

    row = _stored(service, "owasp-llm-top10", "LLM06-1")
    assert row.status is ControlStatus.PASS
    assert row.updated_by == "risk@example.com"
    # The other two still took the downgrade.
    assert _stored(service, "finos-air", "AIR-PREV-012").status is ControlStatus.IN_PROGRESS

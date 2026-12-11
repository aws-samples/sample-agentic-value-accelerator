"""A zero must be a measured zero, and an unread value must stay unknown.

Two surfaces were rendering somebody else's data, and both fixes turn on the same
distinction, so both are pinned here.

**X-Ray fleet coverage.** The service graph on the Govern X-Ray surface is real,
live AWS data - and on the reference account every node in it belongs to the AWS
One Observability Workshop "PetAdoptions" sample stack, not the customer's agent
fleet. The honest replacement is a measured coverage figure, and the figure it
measures is ZERO: AgentCore runtimes emit no X-Ray segments at all. So the tests
below pin that

  * a fleet that is fully read and matches NO graph node yields
    `agents_emitting_segments == 0` with `live=True` - a measurement, not an error;
  * a fleet read that FAILS yields `agents_total is None` and
    `agents_emitting_segments is None` - unknown, never 0. If those collapsed, an
    IAM denial would render as "no agent is instrumented", which is a clean bill
    of health the account never earned.

**AgentCore evaluations.** The surface read a fabricated fixture carrying
`ACCT = '000000000000'` inside rendered ARNs. The live replacement must never
reintroduce an account-shaped value, and - the subtler trap - must never read
`status == "COMPLETED"` as success: both real runs on the account are COMPLETED
with `totalNumberOfSessions` 0 and no `evaluatorSummaries`, i.e. completed having
measured nothing. That is the supported-framework span-scope requirement showing
up in the data, not a broken job.

Stubber validates fixtures against the real response shape, so a fixture missing a
required member fails the TEST with ParamValidationError rather than revealing a
code bug. Account ids here are always 123456789012 - never a real one.
"""

from datetime import datetime, timezone

import boto3
import pytest
from botocore.stub import ANY, Stubber

from core import ttl_cache
from services.govern_evals_service import GovernEvalsService
from services.govern_xray_service import GovernXRayService

REGION = "us-east-1"
ACCOUNT = "123456789012"
NOW = datetime(2026, 5, 19, 14, 14, 27, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _clear_cache():
    """Both services memoise on a TTL, so a neighbouring test's payload would win."""
    ttl_cache.clear_all()
    yield
    ttl_cache.clear_all()


def _client(service):
    return boto3.client(
        service,
        region_name=REGION,
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


def _runtime(i):
    return {
        "agentRuntimeArn": f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}:runtime/agent-{i}",
        "agentRuntimeId": f"agent-{i}",
        "agentRuntimeVersion": "1",
        "agentRuntimeName": f"agent_{i}",
        "description": f"agent {i}",
        "lastUpdatedAt": NOW,
        "status": "READY",
    }


def _bedrock_agent(i):
    return {
        "agentId": f"BA{i:08d}",
        "agentName": f"classic_agent_{i}",
        "agentStatus": "PREPARED",
        "updatedAt": NOW,
    }


def _graph_node(name, node_type="AWS::ECS::Fargate", ref=0):
    return {
        "ReferenceId": ref,
        "Name": name,
        "Names": [name],
        "Type": node_type,
        "SummaryStatistics": {"OkCount": 10, "TotalCount": 10},
    }


def _patch_clients(monkeypatch, module, mapping):
    """Point the module's boto3.client at pre-stubbed clients, keyed by service name.

    A service absent from `mapping` raises, which is deliberate: a silently-returned
    real client would make a network call from the suite.
    """
    def fake_client(service, **_kwargs):
        if service not in mapping:
            raise AssertionError(f"unexpected boto3 client for {service!r}")
        return mapping[service]

    monkeypatch.setattr(module.boto3, "client", fake_client)


# ---------------------------------------------------------------------------
# X-Ray fleet coverage
# ---------------------------------------------------------------------------


def _coverage_stubs(runtimes, agents, graph_nodes, destination="XRay", log_groups=None):
    """Build the four stubbed clients the coverage read needs, all answering."""
    ctl = _client("bedrock-agentcore-control")
    s_ctl = Stubber(ctl)
    s_ctl.add_response(
        "list_agent_runtimes", {"agentRuntimes": runtimes}, {"maxResults": 100}
    )

    ba = _client("bedrock-agent")
    s_ba = Stubber(ba)
    s_ba.add_response("list_agents", {"agentSummaries": agents}, {"maxResults": 100})

    xray = _client("xray")
    s_xray = Stubber(xray)
    s_xray.add_response(
        "get_service_graph",
        {"Services": graph_nodes, "StartTime": NOW, "EndTime": NOW},
        {"StartTime": ANY, "EndTime": ANY},
    )
    s_xray.add_response(
        "get_trace_segment_destination",
        {"Destination": destination, "Status": "ACTIVE"},
        {},
    )

    logs = _client("logs")
    s_logs = Stubber(logs)
    s_logs.add_response(
        "describe_log_groups",
        {"logGroups": log_groups if log_groups is not None else []},
        {"logGroupNamePrefix": "/aws/bedrock-agentcore/runtimes/", "limit": 50},
    )

    for s in (s_ctl, s_ba, s_xray, s_logs):
        s.activate()
    return {
        "bedrock-agentcore-control": ctl,
        "bedrock-agent": ba,
        "xray": xray,
        "logs": logs,
    }


def test_a_fleet_that_matches_no_graph_node_is_a_measured_zero(monkeypatch):
    """0 of 38 is a MEASUREMENT: live stays True and the count is 0, not None.

    This is the whole point of the coverage read. The graph is populated - by the
    PetAdoptions sample stack - and none of it is an agent, so the honest answer is
    an emphatic, attributable zero rather than an error or an empty panel.
    """
    import services.govern_xray_service as mod

    runtimes = [_runtime(i) for i in range(31)]
    agents = [_bedrock_agent(i) for i in range(7)]
    nodes = [
        _graph_node("PetSite", "AWS::EC2::Instance", 0),
        _graph_node("PetSearch", "AWS::ECS::Fargate", 1),
        _graph_node("petlistadoptions", "AWS::ECS::Fargate", 2),
    ]
    _patch_clients(monkeypatch, mod, _coverage_stubs(runtimes, agents, nodes))

    r = GovernXRayService(region=REGION).get_fleet_coverage()

    assert r.agents_total == 38
    assert r.agentcore_runtimes == 31
    assert r.bedrock_agents == 7
    # The measured zero, and it is an int - not None, not absent.
    assert r.agents_emitting_segments == 0
    assert r.graph_nodes == 3
    assert r.unmatched_graph_nodes == 3
    # A fully-answered read is live, and says so with an equal measured/attempted pair.
    assert r.live is True
    assert r.reads_measured == r.reads_attempted == 5
    # The zero is explained, not merely reported.
    assert "Measured zero" in (r.note or "")
    assert "0 of 38" in (r.note or "")


def test_a_failed_fleet_read_is_unknown_and_never_zero(monkeypatch):
    """An unreadable fleet must not render as "no agent is instrumented".

    `agents_total` and `agents_emitting_segments` both stay None. If either became 0
    the surface would publish full-coverage-of-nothing as a clean result, which is
    exactly the failure mode this whole change exists to remove.
    """
    import services.govern_xray_service as mod

    ctl = _client("bedrock-agentcore-control")
    s_ctl = Stubber(ctl)
    s_ctl.add_client_error(
        "list_agent_runtimes", service_error_code="AccessDeniedException",
        service_message=f"not authorized in account {ACCOUNT}", http_status_code=403,
    )

    ba = _client("bedrock-agent")
    s_ba = Stubber(ba)
    s_ba.add_client_error(
        "list_agents", service_error_code="AccessDeniedException",
        service_message="not authorized", http_status_code=403,
    )

    xray = _client("xray")
    s_xray = Stubber(xray)
    s_xray.add_response(
        "get_service_graph",
        {"Services": [_graph_node("PetSite")], "StartTime": NOW, "EndTime": NOW},
        {"StartTime": ANY, "EndTime": ANY},
    )
    s_xray.add_response(
        "get_trace_segment_destination", {"Destination": "XRay", "Status": "ACTIVE"}, {}
    )

    logs = _client("logs")
    s_logs = Stubber(logs)
    s_logs.add_response(
        "describe_log_groups", {"logGroups": []},
        {"logGroupNamePrefix": "/aws/bedrock-agentcore/runtimes/", "limit": 50},
    )

    for s in (s_ctl, s_ba, s_xray, s_logs):
        s.activate()
    _patch_clients(monkeypatch, mod, {
        "bedrock-agentcore-control": ctl, "bedrock-agent": ba,
        "xray": xray, "logs": logs,
    })

    r = GovernXRayService(region=REGION).get_fleet_coverage()

    assert r.agentcore_runtimes is None
    assert r.bedrock_agents is None
    assert r.agents_total is None
    # No denominator means no numerator. Unknown, not zero.
    assert r.agents_emitting_segments is None
    assert r.unmatched_graph_nodes is None
    # The graph half still answered, so `live` is a FLOOR - and the counts prove it.
    assert r.live is True
    assert r.reads_measured == 3
    assert r.reads_attempted == 5
    assert "UNKNOWN" in (r.note or "")
    # The AWS error text is masked on its way into the note.
    assert ACCOUNT not in (r.note or "")


def test_a_cloudwatchlogs_segment_destination_is_disclosed(monkeypatch):
    """An empty graph is only evidence of a gap when segments actually go to X-Ray.

    GetTraceSegmentDestination is one call and it reports CloudWatchLogs on this
    account. Without it, "0 of 38" could be mistaken for broken instrumentation.
    """
    import services.govern_xray_service as mod

    _patch_clients(monkeypatch, mod, _coverage_stubs(
        [_runtime(0)], [], [], destination="CloudWatchLogs",
    ))

    r = GovernXRayService(region=REGION).get_fleet_coverage()

    assert r.segment_destination == "CloudWatchLogs"
    assert r.segment_destination_status == "ACTIVE"
    assert "CloudWatchLogs" in (r.note or "")
    assert "NOT evidence of missing instrumentation" in (r.note or "")


def test_span_log_groups_report_where_telemetry_actually_lands(monkeypatch):
    """The zero is paired with the positive fact: spans land in per-agent log groups.

    storedBytes answers "is it empty" in the same call, with no DescribeLogStreams
    follow-up - which is also why the prefix filter is used and not
    logGroupNamePattern, since the pattern form strips storedBytes from the response.
    """
    import services.govern_xray_service as mod

    groups = [
        {"logGroupName": "/aws/bedrock-agentcore/runtimes/a-DEFAULT", "storedBytes": 4096},
        {"logGroupName": "/aws/bedrock-agentcore/runtimes/b-DEFAULT", "storedBytes": 0},
        {"logGroupName": "/aws/bedrock-agentcore/runtimes/c-DEFAULT", "storedBytes": 128},
    ]
    _patch_clients(monkeypatch, mod, _coverage_stubs(
        [_runtime(0)], [], [], log_groups=groups,
    ))

    r = GovernXRayService(region=REGION).get_fleet_coverage()

    assert r.span_log_groups == 3
    # Measured, not inferred: one group genuinely has no retained bytes.
    assert r.span_log_groups_with_data == 2


def test_a_zero_denominator_is_not_reported_as_zero_coverage(monkeypatch):
    """No agents in the region means coverage is UNDEFINED, not 0%.

    A "0 of 0" ratio reads as a total failure. The note has to say there is no
    denominator instead.
    """
    import services.govern_xray_service as mod

    _patch_clients(monkeypatch, mod, _coverage_stubs(
        [], [], [_graph_node("PetSite")],
    ))

    r = GovernXRayService(region=REGION).get_fleet_coverage()

    assert r.agents_total == 0
    assert "no Bedrock agent or AgentCore runtime is deployed" in (r.note or "")
    assert "zero denominator" in (r.note or "")


# ---------------------------------------------------------------------------
# AgentCore evaluations
# ---------------------------------------------------------------------------


def _evaluator(eid, level="TRACE", etype="Builtin"):
    return {
        "evaluatorArn": f"arn:aws:bedrock-agentcore:::evaluator/{eid}",
        "evaluatorId": eid,
        "evaluatorName": eid,
        "description": f"{eid} description",
        "evaluatorType": etype,
        "level": level,
        "status": "ACTIVE",
        "createdAt": NOW,
        "updatedAt": NOW,
    }


def _batch_run(name):
    return {
        "batchEvaluationId": f"{name}-abc123",
        "batchEvaluationArn": (
            f"arn:aws:bedrock-agentcore:{REGION}:{ACCOUNT}:batch-evaluate/{name}-abc123"
        ),
        "batchEvaluationName": name,
        "status": "COMPLETED",
        "createdAt": NOW,
        "evaluators": [{"evaluatorId": "Builtin.GoalSuccessRate"}],
    }


def _evals_stubs(evaluators, runs, run_details, online=None):
    ctl = _client("bedrock-agentcore-control")
    s_ctl = Stubber(ctl)
    s_ctl.add_response("list_evaluators", {"evaluators": evaluators}, {"maxResults": 100})
    s_ctl.add_response(
        "list_online_evaluation_configs",
        {"onlineEvaluationConfigs": online or []},
        {"maxResults": 100},
    )

    data = _client("bedrock-agentcore")
    s_data = Stubber(data)
    s_data.add_response(
        "list_batch_evaluations", {"batchEvaluations": runs}, {"maxResults": 100}
    )
    for run, detail in zip(runs, run_details):
        s_data.add_response(
            "get_batch_evaluation", detail,
            {"batchEvaluationId": run["batchEvaluationId"]},
        )

    s_ctl.activate()
    s_data.activate()
    # The control-plane client is built TWICE in the service (catalog, then online
    # configs) and the same stubbed instance answers both, in queue order.
    return {"bedrock-agentcore-control": ctl, "bedrock-agentcore": data}


def test_completed_with_zero_sessions_is_not_a_score(monkeypatch):
    """The headline finding: COMPLETED is not success.

    Both real runs on the account report status COMPLETED with
    totalNumberOfSessions 0 and no evaluatorSummaries. `scores_produced` must be
    False and `runs_with_scores` 0, so no renderer can gate a green verdict on
    `status`. This is the supported-framework span-scope requirement in the data:
    a boto3-only agent emits no framework span scope for a built-in evaluator to
    read, so there is nothing to score.
    """
    import services.govern_evals_service as mod

    runs = [_batch_run("careBaseline"), _batch_run("simBaseline")]
    details = [
        {
            "batchEvaluationId": r["batchEvaluationId"],
            "batchEvaluationArn": r["batchEvaluationArn"],
            "batchEvaluationName": r["batchEvaluationName"],
            "status": "COMPLETED",
            "createdAt": NOW,
            "evaluationResults": {
                "numberOfSessionsCompleted": 0,
                "numberOfSessionsInProgress": 0,
                "numberOfSessionsFailed": 0,
                "totalNumberOfSessions": 0,
                "numberOfSessionsIgnored": 0,
            },
        }
        for r in runs
    ]
    _patch_clients(monkeypatch, mod, _evals_stubs(
        [_evaluator("Builtin.GoalSuccessRate", "SESSION")], runs, details,
    ))

    r = GovernEvalsService(region=REGION).get_agentcore_evaluations()

    assert r.batch_evaluation_count == 2
    assert r.runs_detail_read == 2
    # Measured zero, not None: both details were read and neither scored anything.
    assert r.runs_with_scores == 0
    for run in r.batch_evaluations:
        assert run.status == "COMPLETED"
        assert run.results_read is True
        assert run.sessions_total == 0
        assert run.scores_produced is False
        assert run.evaluator_scores == []
    assert "Do not read COMPLETED as success" in (r.note or "")
    assert "span scope" in (r.note or "")


def test_an_unread_run_detail_is_unknown_not_unscored(monkeypatch):
    """A run whose GetBatchEvaluation failed must stay None, not become False.

    False asserts "this run scored nothing", which is a finding. None says nobody
    looked. The two must not be the same value.
    """
    import services.govern_evals_service as mod

    runs = [_batch_run("careBaseline")]
    ctl = _client("bedrock-agentcore-control")
    s_ctl = Stubber(ctl)
    s_ctl.add_response(
        "list_evaluators", {"evaluators": [_evaluator("Builtin.Helpfulness")]},
        {"maxResults": 100},
    )
    s_ctl.add_response(
        "list_online_evaluation_configs", {"onlineEvaluationConfigs": []},
        {"maxResults": 100},
    )

    data = _client("bedrock-agentcore")
    s_data = Stubber(data)
    s_data.add_response(
        "list_batch_evaluations", {"batchEvaluations": runs}, {"maxResults": 100}
    )
    s_data.add_client_error(
        "get_batch_evaluation", service_error_code="ThrottlingException",
        service_message="slow down", http_status_code=429,
    )
    s_ctl.activate()
    s_data.activate()
    _patch_clients(monkeypatch, mod, {
        "bedrock-agentcore-control": ctl, "bedrock-agentcore": data,
    })

    r = GovernEvalsService(region=REGION).get_agentcore_evaluations()

    assert r.batch_evaluation_count == 1
    run = r.batch_evaluations[0]
    assert run.results_read is False
    assert run.scores_produced is None
    assert run.sessions_total is None
    # Nothing was read, so coverage is unknown rather than a measured zero.
    assert r.runs_with_scores is None
    assert r.runs_detail_read == 0


def test_a_failed_evaluation_read_is_unmeasured_not_zero_jobs(monkeypatch):
    """ListBatchEvaluations failing must not render as "no evaluations exist"."""
    import services.govern_evals_service as mod

    ctl = _client("bedrock-agentcore-control")
    s_ctl = Stubber(ctl)
    s_ctl.add_client_error(
        "list_evaluators", service_error_code="AccessDeniedException",
        service_message="denied", http_status_code=403,
    )
    s_ctl.add_client_error(
        "list_online_evaluation_configs", service_error_code="AccessDeniedException",
        service_message="denied", http_status_code=403,
    )
    data = _client("bedrock-agentcore")
    s_data = Stubber(data)
    s_data.add_client_error(
        "list_batch_evaluations", service_error_code="AccessDeniedException",
        service_message=f"denied for {ACCOUNT}", http_status_code=403,
    )
    s_ctl.activate()
    s_data.activate()
    _patch_clients(monkeypatch, mod, {
        "bedrock-agentcore-control": ctl, "bedrock-agentcore": data,
    })

    r = GovernEvalsService(region=REGION).get_agentcore_evaluations()

    assert r.batch_evaluation_count is None
    assert r.evaluator_count is None
    assert r.online_config_count is None
    assert r.batch_evaluations == []
    # Nothing answered, so the floor is honestly false rather than a cheerful live.
    assert r.live is False
    assert r.reads_measured == 0
    assert r.reads_attempted == 3
    assert "UNKNOWN (not zero)" in (r.note or "")
    assert ACCOUNT not in (r.note or "")


def test_no_arn_or_account_id_reaches_the_evaluations_response(monkeypatch):
    """The fixture this replaced rendered `000000000000` inside an ARN on screen.

    The replacement must not reintroduce an account-shaped value by any route.
    AWS hands back `batchEvaluationArn` (account-bearing) and `evaluatorArn`; the
    response carries neither, only the ids.
    """
    import services.govern_evals_service as mod

    runs = [_batch_run("careBaseline")]
    details = [{
        "batchEvaluationId": runs[0]["batchEvaluationId"],
        "batchEvaluationArn": runs[0]["batchEvaluationArn"],
        "batchEvaluationName": runs[0]["batchEvaluationName"],
        "status": "COMPLETED",
        "createdAt": NOW,
        "evaluationResults": {
            "totalNumberOfSessions": 4,
            "numberOfSessionsCompleted": 4,
            "numberOfSessionsFailed": 0,
            "numberOfSessionsIgnored": 0,
            "evaluatorSummaries": [{
                "evaluatorId": "Builtin.GoalSuccessRate",
                "statistics": {"averageScore": 0.82},
                "totalEvaluated": 4,
                "totalFailed": 0,
            }],
        },
    }]
    _patch_clients(monkeypatch, mod, _evals_stubs(
        [_evaluator("Builtin.GoalSuccessRate", "SESSION")], runs, details,
    ))

    r = GovernEvalsService(region=REGION).get_agentcore_evaluations()
    blob = r.model_dump_json()

    assert "arn:aws" not in blob
    assert ACCOUNT not in blob
    assert "000000000000" not in blob
    # A genuinely scored run is still reported as scored - the masking must not have
    # cost the measurement.
    run = r.batch_evaluations[0]
    assert run.scores_produced is True
    assert run.sessions_total == 4
    assert run.evaluator_scores[0].average_score == pytest.approx(0.82)
    assert r.runs_with_scores == 1


def test_an_omitted_statistics_block_is_none_not_a_zero_score(monkeypatch):
    """AWS omits `statistics` for an evaluator that scored nothing.

    A fabricated 0.0 there would render as a real - and catastrophic - score.
    """
    import services.govern_evals_service as mod

    runs = [_batch_run("careBaseline")]
    details = [{
        "batchEvaluationId": runs[0]["batchEvaluationId"],
        "batchEvaluationArn": runs[0]["batchEvaluationArn"],
        "batchEvaluationName": runs[0]["batchEvaluationName"],
        "status": "COMPLETED",
        "createdAt": NOW,
        "evaluationResults": {
            "totalNumberOfSessions": 2,
            "evaluatorSummaries": [
                {"evaluatorId": "Builtin.Helpfulness", "totalEvaluated": 0},
            ],
        },
    }]
    _patch_clients(monkeypatch, mod, _evals_stubs(
        [_evaluator("Builtin.Helpfulness")], runs, details,
    ))

    r = GovernEvalsService(region=REGION).get_agentcore_evaluations()
    score = r.batch_evaluations[0].evaluator_scores[0]

    assert score.average_score is None
    # No numeric score exists anywhere in the run, so it produced nothing.
    assert r.batch_evaluations[0].scores_produced is False
    assert r.runs_with_scores == 0


def test_the_live_evaluator_catalog_replaces_the_hand_typed_one(monkeypatch):
    """The catalog is read, not hardcoded, and splits Builtin from ThirdParty.

    The deleted fixture hand-typed 14 evaluators and claimed they matched the AWS
    catalog; one of them (`Builtin.ContextRelevance`) does not exist in the live
    catalog at all. Reading the catalog removes the whole class of error.
    """
    import services.govern_evals_service as mod

    evaluators = [
        _evaluator("Builtin.GoalSuccessRate", "SESSION", "Builtin"),
        _evaluator("Builtin.ToolSelectionAccuracy", "TOOL_CALL", "Builtin"),
        _evaluator("Builtin.Helpfulness", "TRACE", "Builtin"),
        _evaluator("ThirdParty.DeepEval.Bias", "TRACE", "ThirdParty"),
    ]
    _patch_clients(monkeypatch, mod, _evals_stubs(evaluators, [], []))

    r = GovernEvalsService(region=REGION).get_agentcore_evaluations()

    assert r.evaluator_count == 4
    assert r.builtin_evaluator_count == 3
    assert r.third_party_evaluator_count == 1
    assert {e.level for e in r.evaluators} == {"SESSION", "TOOL_CALL", "TRACE"}
    assert "ContextRelevance" not in {e.evaluator_id for e in r.evaluators}
    # No run existed, and that is a measurement.
    assert r.batch_evaluation_count == 0
    assert "Measured zero" in (r.note or "")

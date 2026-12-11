"""The RAI posture surface must measure more dimensions without grading any of them up.

Every test here pins one way the eight-dimension rubric could become reassuring without
becoming more true. They are the defects the surface previously shipped, or the ones its
new reads make newly possible:

  * A job DEFINITION with no run must not make a dimension measured. `GetGuardrail` and
    `ListModelBiasJobDefinitions` both answer about CONFIGURATION, and the
    existence-as-coverage conflation was just removed from eight auto-detection probes in
    this repo.
  * Zero rows must be a measured absence, distinguishable from a failed read. On the
    reference account `ListModelCards`, `ListModelBiasJobDefinitions`,
    `ListModelExplainabilityJobDefinitions` and `ListEnforcedGuardrailsConfiguration` all
    answer with zero rows, and each is a real finding that must never read as a pass.
  * An unmeasured dimension must be excluded from the numerator AND the denominator - the
    `|| 1` that let an empty registry produce a grade is what this surface was rebuilt to
    remove, and a fallback denominator one layer down would restore it.
  * `basis.dimensions_measured` must equal the dimensions actually graded.
  * No dimension may report a PASS from existence alone.

Stubber validates fixtures against the response shape, so a fixture missing a required
member fails the TEST with ParamValidationError rather than revealing a code bug. Account
ids are always 123456789012 - never a real one.

TWO SHAPE CONSTRAINTS THAT BIT, BOTH TEST-ONLY
----------------------------------------------
`bedrock.ListEvaluationJobs.jobSummaries` has `min: 1` and `max: 5` in the botocore
1.43.108 service model, and is NOT a required output member. So:

  * An empty result must OMIT the key (`_NO_EVAL_JOBS`), not pass `[]` - `[]` fails
    Stubber's validator with "Invalid length for parameter jobSummaries", which reads like
    a code bug and is not one.
  * A fixture may carry at most 5 jobs. The live API happily returns 100 per page (35 jobs
    read from the reference account in one walk), so this ceiling is a quirk of the model
    that only Stubber enforces. Do not "fix" the service to respect it.

`ListEnforcedGuardrailsConfiguration.guardrailsConfig` has `max: 1` for the same reason.
"""

import boto3
import pytest
from botocore.stub import Stubber

from core import rai_dimension_verdicts as rv
from services.govern_rai_posture_service import GovernRaiPostureService

ACCOUNT = "123456789012"
REGION = "us-east-1"

#: "No evaluation jobs" as a FIXTURE, which is the key being absent rather than `[]`.
#: `jobSummaries` carries `min: 1`, so `[]` is not a representable value in this shape.
#: The service reads `read.items`, which is `[]` either way - this is purely about what
#: Stubber will accept as a stand-in for the wire.
_NO_EVAL_JOBS: dict = {}


# ─────────────────────── The shared ladder, as pure functions ───────────────────────


def test_a_context_signal_cannot_move_a_grade():
    """7 of 7 guardrails configured + 0 of 7 agents attached is 0%, not 50%.

    The worked example from the module docstring, and the single most important property
    here: if configuration depth could grade, Safety would read "partial" on an estate
    where nothing filters anything.
    """
    attached = rv.measured_signal(
        "attach", "Agents attached", "api", 0, 7, "0 of 7", grading=True
    )
    configured = rv.measured_signal(
        "content", "Guardrails configured", "api", 7, 7, "7 of 7", grading=False
    )
    v = rv.dimension_verdict([attached, configured])
    assert v.coverage_pct == 0.0
    assert v.grade == rv.GRADE_GAP
    assert v.outcome == "fail"
    # The context signal is still counted and published - it is not discarded.
    assert (v.context_measured, v.context_total) == (1, 1)
    assert (v.grading_measured, v.grading_total) == (1, 1)


def test_a_dimension_with_only_context_signals_is_not_measured():
    """A job DEFINITION existing cannot promote a dimension to measured.

    `_sm_definition_signal` marks itself `grading=False` at its construction site, so a
    dimension whose only answering signal is a definition count has NO grading signal and
    is excluded - not graded at 100% because three definitions exist.
    """
    defs = rv.measured_signal(
        "bias-defs", "Bias job definitions", "api", 3, 3, "3 exist", grading=False
    )
    v = rv.dimension_verdict([defs])
    assert v.coverage_pct is None
    assert v.grade is None
    assert v.measured is False
    assert v.kind == rv.VERDICT_DIMENSION_NOT_MEASURED
    assert v.outcome != "pass"


def test_an_empty_population_is_unmeasured_not_zero_percent():
    """`0/0` is undefined. An account with no SageMaker endpoint has no bias share."""
    s = rv.measured_signal("runs", "Bias runs", "api", 0, 0, "nothing to monitor", grading=True)
    assert s.measured is False
    assert s.share_pct is None
    assert s.unmeasured_reason is not None
    assert rv.dimension_verdict([s]).coverage_pct is None


def test_a_measured_zero_is_distinguishable_from_a_failed_read():
    """Both are "no coverage" to a reader, and they are different facts to a verdict."""
    measured_zero = rv.measured_signal("x", "X", "api", 0, 7, "0 of 7", grading=True)
    failed = rv.unmeasured_signal("x", "X", "api", "AccessDenied", grading=True)

    assert measured_zero.measured is True
    assert measured_zero.share_pct == 0.0
    assert measured_zero.numerator == 0 and measured_zero.denominator == 7
    assert rv.dimension_verdict([measured_zero]).kind == rv.VERDICT_DIMENSION_NO_COVERAGE

    assert failed.measured is False
    # None, never 0: a zeroed numerator here would be a finding AVA invented.
    assert failed.numerator is None and failed.denominator is None
    assert rv.dimension_verdict([failed]).kind == rv.VERDICT_DIMENSION_NOT_MEASURED


def test_no_verdict_arm_can_pass_without_full_measured_coverage():
    """PASS is reachable only from 100% with every grading signal answering."""
    full = [rv.measured_signal("a", "A", "api", 7, 7, "all", grading=True)]
    assert rv.dimension_verdict(full).outcome == "pass"

    # 100% on the signals that answered, but one did not. Must not pass.
    partial_read = [
        rv.measured_signal("a", "A", "api", 7, 7, "all", grading=True),
        rv.unmeasured_signal("b", "B", "api", "refused", grading=True),
    ]
    v = rv.dimension_verdict(partial_read)
    assert v.coverage_pct == 100.0
    assert v.outcome == "partial"
    assert v.kind == rv.VERDICT_DIMENSION_INCOMPLETE
    assert v.confidence == 0.6


def test_an_unmeasured_dimension_leaves_both_sides_of_the_score():
    """Excluded from the numerator AND the denominator, and never zeroed."""
    graded = [
        ("a", rv.dimension_verdict([rv.measured_signal("s", "S", "api", 1, 2, "half", grading=True)])),
        ("b", rv.dimension_verdict([rv.unmeasured_signal("s", "S", "api", "no", grading=True)])),
    ]
    score, basis = rv.score_over_dimensions(graded)
    # 50, not 25: the unmeasured dimension is not a zero in a denominator of two.
    assert score == 50.0
    assert basis.dimensions_measured == 1
    assert basis.dimensions_total == 2
    assert basis.measured_ids == ["a"]
    assert basis.excluded_ids == ["b"]
    assert basis.fabricated is False


def test_zero_measured_dimensions_yields_no_score_not_zero():
    """There is no `|| 1`. A denominator invented to keep a percentage on screen is the
    defect this whole surface was rebuilt to remove."""
    graded = [
        (d, rv.dimension_verdict([rv.unmeasured_signal("s", "S", "api", "no", grading=True)]))
        for d in ("a", "b")
    ]
    score, basis = rv.score_over_dimensions(graded)
    assert score is None
    assert basis.fabricated is True
    assert basis.dimensions_measured == 0


def test_bands_are_one_table():
    assert rv.band_for(100.0) == rv.GRADE_STRONG
    assert rv.band_for(80.0) == rv.GRADE_STRONG
    assert rv.band_for(79.9) == rv.GRADE_PARTIAL
    assert rv.band_for(50.0) == rv.GRADE_PARTIAL
    assert rv.band_for(49.9) == rv.GRADE_GAP
    assert rv.band_for(0.0) == rv.GRADE_GAP


# ─────────────────────── The AWS reads, through Stubber ───────────────────────


def _bedrock():
    return boto3.client(
        "bedrock", region_name=REGION,
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


def _sagemaker():
    return boto3.client(
        "sagemaker", region_name=REGION,
        aws_access_key_id="testing", aws_secret_access_key="testing",
    )


def _guardrail_summary(i):
    return {
        "id": f"gr-{i}",
        "arn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:guardrail/gr-{i}",
        "status": "READY",
        "name": f"guardrail-{i}",
        "version": "DRAFT",
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z",
    }


def _guardrail_detail(i, *, content=True, topics=True, grounding=True, words=True):
    """A GetGuardrail response carrying every required member of the output shape."""
    detail = {
        "name": f"guardrail-{i}",
        "guardrailId": f"gr-{i}",
        "guardrailArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:guardrail/gr-{i}",
        "version": "DRAFT",
        "status": "READY",
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z",
        "blockedInputMessaging": "blocked",
        "blockedOutputsMessaging": "blocked",
    }
    if content:
        detail["contentPolicy"] = {"filters": [
            {"type": t, "inputStrength": "HIGH", "outputStrength": "HIGH"}
            for t in ("VIOLENCE", "PROMPT_ATTACK", "MISCONDUCT", "HATE", "SEXUAL", "INSULTS")
        ]}
    if topics:
        detail["topicPolicy"] = {"topics": [
            {"name": "Investment_Advice", "definition": "no advice", "type": "DENY"}
        ]}
    if words:
        detail["wordPolicy"] = {"managedWordLists": [{"type": "PROFANITY"}]}
    if grounding:
        detail["contextualGroundingPolicy"] = {"filters": [
            {"type": "GROUNDING", "threshold": 0.8},
            {"type": "RELEVANCE", "threshold": 0.8},
        ]}
    return detail


def _stub_sagemaker_all_empty(sm_stub):
    """Every SageMaker Responsible-AI read answers with ZERO ROWS. The reference account."""
    sm_stub.add_response("list_model_bias_job_definitions", {"JobDefinitionSummaries": []})
    sm_stub.add_response(
        "list_model_explainability_job_definitions", {"JobDefinitionSummaries": []}
    )
    sm_stub.add_response("list_monitoring_executions", {"MonitoringExecutionSummaries": []})
    sm_stub.add_response("list_monitoring_executions", {"MonitoringExecutionSummaries": []})
    sm_stub.add_response("list_model_cards", {"ModelCardSummaries": []})
    sm_stub.add_response("list_models", {"Models": []})
    sm_stub.add_response("list_endpoints", {"Endpoints": []})


def _service(bedrock, sagemaker, *, fleet=None, pii=None, ar=None, audit=None, armable=None):
    """A service with stubbed AWS clients and every in-process join neutralised.

    The joins are replaced rather than stubbed: each one imports and calls a different
    service that makes its own AWS calls, and the point of these tests is this service's
    own derivation. Each default is the UNMEASURED shape, so a test that does not supply a
    join gets "nobody answered" rather than a silent zero.
    """
    svc = GovernRaiPostureService(region=REGION)
    svc._bedrock = bedrock
    svc._sagemaker = sagemaker
    svc._load_fleet_coverage = lambda: (fleet or (None, "fleet not stubbed", None))
    svc._load_pii_posture = lambda: (pii, None if pii else "pii not stubbed")
    svc._load_automated_reasoning = lambda: (ar, None if ar else "ar not stubbed")
    svc._load_audit_posture = lambda: (audit, None if audit else "audit not stubbed")
    svc._load_killswitch_armable = lambda: (armable, "stub")
    return svc


def _dim(resp, dim_id):
    return next(d for d in resp.dimensions if d.id == dim_id)


def _signal(dim, signal_id):
    return next(s for s in dim.signals if s.id == signal_id)


@pytest.fixture
def zero_row_posture():
    """The reference-account shape: guardrails configured, nothing enforced, no ML rows."""
    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": [_guardrail_summary(i) for i in range(3)]})
        for i in range(3):
            bs.add_response("get_guardrail", _guardrail_detail(i))
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        _stub_sagemaker_all_empty(ss)
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        yield _service(br, sm)._fetch_posture()


def test_zero_rows_everywhere_is_live_and_never_a_pass(zero_row_posture):
    """Every read answered, every answer was empty, and nothing passes."""
    resp = zero_row_posture
    assert resp.live is True
    assert resp.region == REGION
    # Four of the nine sources answered here: the guardrail walk, the enforced-config
    # read, the SageMaker group and the evaluation-job list. The five in-process joins are
    # stubbed unmeasured, so `live` is explicitly a floor.
    assert resp.sources_measured == 4
    assert resp.sources_total == 9
    assert resp.sources_measured < resp.sources_total
    assert "floor" in (resp.note or "")
    for d in resp.dimensions:
        assert d.outcome != "pass", f"{d.id} reported a pass with no coverage anywhere"


def test_an_enforced_guardrail_read_of_zero_is_measured_not_failed(zero_row_posture):
    """`ListEnforcedGuardrailsConfiguration` answering `[]` is the finding, not a gap."""
    s = _signal(_dim(zero_row_posture, "safety"), "bedrock-account-enforced-guardrails")
    assert s.grading is True
    assert s.measured is True
    assert (s.numerator, s.denominator) == (0, 1)
    assert s.unmeasured_reason is None
    assert "measured zero" in s.detail
    # And it must not be conflated with AVA's own kill switch.
    assert "kill switch" in s.detail


def test_guardrail_policy_content_is_published_but_cannot_grade(zero_row_posture):
    """All three guardrails configure six harm filters, a word list, a topic and grounding.

    Every one of those is a context signal, so Safety is still graded only by attachment
    (unmeasured here) and the enforced-config read (a measured zero).
    """
    safety = _dim(zero_row_posture, "safety")
    content = _signal(safety, "guardrail-harmful-content-filters")
    assert content.grading is False
    assert (content.numerator, content.denominator) == (3, 3)
    assert content.share_pct == 100.0
    # 100% on a context signal, and the dimension is still a gap.
    assert safety.coverage_pct == 0.0
    assert safety.grade == rv.GRADE_GAP
    assert safety.grading_measured == 1  # only the enforced-config read answered

    ctrl = _dim(zero_row_posture, "controllability")
    assert _signal(ctrl, "guardrail-denied-topics").share_pct == 100.0
    ver = _dim(zero_row_posture, "veracity-robustness")
    assert _signal(ver, "guardrail-contextual-grounding").share_pct == 100.0
    # Neither can be graded by them: attachment and Automated Reasoning are both unstubbed.
    assert ctrl.grading_measured == 0 or ctrl.coverage_pct is not None
    assert ver.measured is False
    assert ver.unmeasured_reason


def test_a_bias_job_definition_without_a_run_cannot_grade_fairness():
    """The sharpest form of the rule: a definition covering 1 of 1 endpoints, zero runs.

    The definition signal reads a FULL 1/1 — bias monitoring is completely configured —
    and fairness is still a measured 0% gap, because the grading signal is the monitoring
    EXECUTION. Both signals share the endpoint denominator deliberately, so "1 of 1
    configured, 0 of 1 ever ran" is legible as one sentence.

    This is the exact promotion the rubric must refuse, and the one eight auto-detection
    probes in this repo were just fixed for.
    """
    endpoint = {
        "EndpointName": "ep-1",
        "EndpointArn": f"arn:aws:sagemaker:{REGION}:{ACCOUNT}:endpoint/ep-1",
        "CreationTime": "2026-01-01T00:00:00Z",
        "LastModifiedTime": "2026-01-01T00:00:00Z",
        "EndpointStatus": "InService",
    }
    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": []})
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        ss.add_response("list_model_bias_job_definitions", {"JobDefinitionSummaries": [
            {
                "MonitoringJobDefinitionName": "bias-def-1",
                "MonitoringJobDefinitionArn":
                    f"arn:aws:sagemaker:{REGION}:{ACCOUNT}:model-bias-job-definition/bias-def-1",
                "CreationTime": "2026-01-01T00:00:00Z",
                "EndpointName": "ep-1",
            }
        ]})
        ss.add_response(
            "list_model_explainability_job_definitions", {"JobDefinitionSummaries": []}
        )
        ss.add_response("list_monitoring_executions", {"MonitoringExecutionSummaries": []})
        ss.add_response("list_monitoring_executions", {"MonitoringExecutionSummaries": []})
        ss.add_response("list_model_cards", {"ModelCardSummaries": []})
        ss.add_response("list_models", {"Models": []})
        ss.add_response("list_endpoints", {"Endpoints": [endpoint]})
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        resp = _service(br, sm)._fetch_posture()

    fairness = _dim(resp, "fairness")
    defs = _signal(fairness, "sagemaker-bias-job-definitions")
    assert defs.grading is False
    # Fully configured, on the SAME denominator as the execution signal below.
    assert (defs.numerator, defs.denominator) == (1, 1)
    assert defs.share_pct == 100.0
    assert "not a measurement" in defs.detail

    runs = _signal(fairness, "sagemaker-bias-monitoring")
    assert runs.grading is True
    assert (runs.numerator, runs.denominator) == (0, 1)
    # 100% configured, 0% run → a measured 0% gap, and never a pass.
    assert fairness.coverage_pct == 0.0
    assert fairness.grade == rv.GRADE_GAP
    assert fairness.outcome == "fail"
    assert "fairness" in resp.basis.measured_ids


def test_no_sagemaker_population_leaves_fairness_unmeasured_not_zero():
    """Zero endpoints: there is nothing to bias-monitor, so there is no share to grade.

    `0/0` is undefined. Reporting 0% here would assert a finding about a population that
    does not exist, and reporting 100% would assert the opposite.
    """
    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": []})
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        _stub_sagemaker_all_empty(ss)
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        resp = _service(br, sm)._fetch_posture()

    for dim_id in ("fairness", "explainability", "transparency"):
        d = _dim(resp, dim_id)
        assert d.measured is False, dim_id
        assert d.coverage_pct is None and d.grade is None
        assert d.outcome != "pass"
        assert d.unmeasured_reason
        # Out of BOTH sides of the score.
        assert dim_id in resp.basis.excluded_ids
        assert dim_id not in resp.basis.measured_ids
    # Only `safety` survives here, from the enforced-guardrails read: the five in-process
    # joins are unstubbed, so every dimension that depends on one is excluded too. The
    # point of the assertion is that the basis is DERIVED from the verdicts rather than
    # asserted beside them.
    assert resp.basis.measured_ids == ["safety"]
    assert resp.basis.dimensions_measured == 1
    assert len(resp.basis.excluded_ids) == 7
    assert resp.basis.dimensions_measured + len(resp.basis.excluded_ids) == 8


def test_bias_executions_over_endpoints_is_the_grading_ratio():
    """One endpoint, no bias execution: fairness is a MEASURED 0%, a real finding."""
    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": []})
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        ss.add_response("list_model_bias_job_definitions", {"JobDefinitionSummaries": []})
        ss.add_response(
            "list_model_explainability_job_definitions", {"JobDefinitionSummaries": []}
        )
        ss.add_response("list_monitoring_executions", {"MonitoringExecutionSummaries": []})
        ss.add_response("list_monitoring_executions", {"MonitoringExecutionSummaries": []})
        ss.add_response("list_model_cards", {"ModelCardSummaries": []})
        ss.add_response("list_models", {"Models": [{
            "ModelName": "fraud-model",
            "ModelArn": f"arn:aws:sagemaker:{REGION}:{ACCOUNT}:model/fraud-model",
            "CreationTime": "2026-01-01T00:00:00Z",
        }]})
        ss.add_response("list_endpoints", {"Endpoints": [{
            "EndpointName": "fraud-endpoint",
            "EndpointArn": f"arn:aws:sagemaker:{REGION}:{ACCOUNT}:endpoint/fraud-endpoint",
            "CreationTime": "2026-01-01T00:00:00Z",
            "LastModifiedTime": "2026-01-01T00:00:00Z",
            "EndpointStatus": "InService",
        }]})
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        resp = _service(br, sm)._fetch_posture()

    fairness = _dim(resp, "fairness")
    runs = _signal(fairness, "sagemaker-bias-monitoring")
    assert runs.measured is True
    assert (runs.numerator, runs.denominator) == (0, 1)
    assert fairness.coverage_pct == 0.0
    assert fairness.grade == rv.GRADE_GAP
    assert fairness.outcome == "fail"
    assert "fairness" in resp.basis.measured_ids

    # Transparency becomes measurable for the same reason: a model population now exists.
    transparency = _dim(resp, "transparency")
    cards = _signal(transparency, "sagemaker-model-cards")
    assert (cards.numerator, cards.denominator) == (0, 1)
    assert "measured absence" in cards.detail
    # And the scope limit is stated, not left to be inferred.
    assert "Bedrock agent" in cards.detail


def test_only_completed_evaluation_jobs_are_evidence():
    """A Stopped or Failed job is not evidence that anything was evaluated.

    Three jobs, one Completed. Only the Completed one is described, so only its metric
    names reach `metrics_available` and only its model enters the denominator.
    """
    br, sm = _bedrock(), _sagemaker()
    jobs = [
        {"jobArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:evaluation-job/done", "jobName": "done",
         "status": "Completed", "creationTime": "2026-01-01T00:00:00Z",
         "jobType": "Automated", "applicationType": "ModelEvaluation",
         "modelIdentifiers": ["amazon.nova-pro-v1:0"], "evaluationTaskTypes": ["Generation"]},
        {"jobArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:evaluation-job/stopped", "jobName": "stopped",
         "status": "Stopped", "creationTime": "2026-01-01T00:00:00Z",
         "jobType": "Automated", "applicationType": "ModelEvaluation",
         "modelIdentifiers": ["amazon.nova-lite-v1:0"], "evaluationTaskTypes": ["Generation"]},
        {"jobArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:evaluation-job/failed", "jobName": "failed",
         "status": "Failed", "creationTime": "2026-01-01T00:00:00Z",
         "jobType": "Automated", "applicationType": "ModelEvaluation",
         "modelIdentifiers": ["amazon.nova-micro-v1:0"], "evaluationTaskTypes": ["Generation"]},
    ]
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": []})
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        _stub_sagemaker_all_empty(ss)
        bs.add_response("list_evaluation_jobs", {"jobSummaries": jobs})
        bs.add_response("get_evaluation_job", {
            "jobName": "done", "status": "Completed",
            "jobArn": f"arn:aws:bedrock:{REGION}:{ACCOUNT}:evaluation-job/done",
            "roleArn": f"arn:aws:iam::{ACCOUNT}:role/eval",
            "jobType": "Automated", "applicationType": "ModelEvaluation",
            "creationTime": "2026-01-01T00:00:00Z", "lastModifiedTime": "2026-01-01T00:00:00Z",
            "evaluationConfig": {"automated": {"datasetMetricConfigs": [{
                "taskType": "Generation",
                "dataset": {"name": "ds"},
                "metricNames": ["Builtin.Harmfulness", "Builtin.Faithfulness"],
            }]}},
            # `inferenceConfig` is a TAGGED UNION, so an empty dict fails the shape validator
            # with "Must set one of the following keys". Another test-only constraint.
            "inferenceConfig": {"models": [{"bedrockModel": {
                "modelIdentifier": "amazon.nova-pro-v1:0", "inferenceParams": "{}",
            }}]},
            "outputDataConfig": {"s3Uri": "s3://bucket/out"},
        })
        resp = _service(br, sm)._fetch_posture()

    ev = resp.eval_metrics
    assert ev.jobs_total == 3
    assert ev.jobs_completed == 1          # the Stopped and Failed jobs are not completed
    assert ev.jobs_described == 1
    assert ev.models_evaluated == 1        # only the completed job's model
    assert ev.metrics_available == ["Builtin.Faithfulness", "Builtin.Harmfulness"]

    # The metric-family signals are CONTEXT everywhere, so a saturated 1/1 grades nothing.
    safety = _signal(_dim(resp, "safety"), "bedrock-eval-safety-metrics")
    assert safety.grading is False
    assert (safety.numerator, safety.denominator) == (1, 1)
    assert "cannot grade estate coverage" in safety.detail
    assert _dim(resp, "safety").coverage_pct == 0.0

    # AWS publishes no builtin explainability metric; the fact is asserted, not implied.
    expl = _signal(_dim(resp, "explainability"), "bedrock-eval-explainability-metrics")
    assert expl.grading is False
    assert expl.numerator == 0
    assert "no builtin evaluator" in expl.detail


def test_a_failed_guardrail_list_is_unmeasured_not_a_configuration_finding():
    """A denied `ListGuardrails` must not render as "no guardrail configures anything"."""
    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_client_error(
            "list_guardrails", service_error_code="AccessDeniedException",
            service_message=f"User arn:aws:iam::{ACCOUNT}:role/ava is not authorized",
        )
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        _stub_sagemaker_all_empty(ss)
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        resp = _service(br, sm)._fetch_posture()

    content = _signal(_dim(resp, "safety"), "guardrail-harmful-content-filters")
    assert content.measured is False
    assert content.numerator is None       # never 0
    assert content.unmeasured_reason

    # The AccessDenied quoted the caller's own role ARN, which embeds the account id.
    assert ACCOUNT not in (resp.note or "")
    assert "this is not a report of zero" in (resp.note or "")


def test_a_per_guardrail_failure_is_counted_not_collapsed():
    """One GetGuardrail refused: it is UNMEASURED and disclosed, not "unconfigured"."""
    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": [_guardrail_summary(i) for i in range(2)]})
        bs.add_response("get_guardrail", _guardrail_detail(0))
        bs.add_client_error(
            "get_guardrail", service_error_code="ThrottlingException",
            service_message="Rate exceeded",
        )
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        _stub_sagemaker_all_empty(ss)
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        resp = _service(br, sm)._fetch_posture()

    content = _signal(_dim(resp, "safety"), "guardrail-harmful-content-filters")
    # 1 of 1 MEASURED, with the second excluded from both sides - not 1 of 2.
    assert (content.numerator, content.denominator) == (1, 1)
    assert content.unmeasured_count == 1
    assert "refused or failed for 1 of 2" in (resp.note or "")


def test_the_basis_counts_the_dimensions_actually_graded(zero_row_posture):
    """`basis.dimensions_measured` is derived from the verdicts, not asserted beside them."""
    resp = zero_row_posture
    graded = [d.id for d in resp.dimensions if d.measured]
    excluded = [d.id for d in resp.dimensions if not d.measured]
    assert resp.basis.dimensions_total == 8 == len(resp.dimensions)
    assert resp.basis.dimensions_measured == len(graded)
    assert sorted(resp.basis.measured_ids) == sorted(graded)
    assert sorted(resp.basis.excluded_ids) == sorted(excluded)
    assert resp.basis.dimensions_measured + len(resp.basis.excluded_ids) == 8
    # Every excluded dimension says why, and carries no grade.
    for d in resp.dimensions:
        if d.measured:
            assert d.coverage_pct is not None and d.grade is not None
        else:
            assert d.coverage_pct is None and d.grade is None and d.unmeasured_reason


def test_the_score_is_the_mean_of_measured_dimensions_only(zero_row_posture):
    resp = zero_row_posture
    measured = [d.coverage_pct for d in resp.dimensions if d.measured]
    if measured:
        assert resp.score_pct == pytest.approx(round(sum(measured) / len(measured), 1))
        assert resp.basis.fabricated is False
    else:
        assert resp.score_pct is None
        assert resp.basis.fabricated is True


def test_signal_counts_partition_each_dimension(zero_row_posture):
    """`grading_total + context_total == len(signals)`, and measured never exceeds total."""
    for d in zero_row_posture.dimensions:
        assert d.grading_total + d.context_total == len(d.signals)
        assert d.grading_measured <= d.grading_total
        assert d.context_measured <= d.context_total
        assert d.grading_measured == sum(1 for s in d.signals if s.grading and s.measured)
        assert d.context_measured == sum(1 for s in d.signals if not s.grading and s.measured)


def test_governance_joins_the_fleet_inventory_and_excludes_indeterminate_controls():
    """`cannot_determine` leaves BOTH sides; `ownerless` and `in_inventory` are joined."""
    class _Summary:
        total = 38
        in_inventory = 30
        not_in_inventory = 8
        ownerless = 8

    class _PostureSummary:
        met = 8
        partial = 3
        not_met = 9
        cannot_determine = 1

    class _Control:
        id = "NR-06"
        name = "S3 Object Lock on the invocation-log bucket"
        status = "not_met"

    class _Audit:
        summary = _PostureSummary()
        controls = [_Control()]

    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": []})
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        _stub_sagemaker_all_empty(ss)
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        resp = _service(
            br, sm, fleet=(None, None, _Summary()), audit=_Audit(),
        )._fetch_posture()

    gov = _dim(resp, "governance")
    inv = _signal(gov, "use-case-inventory")
    own = _signal(gov, "agent-ownership")
    ctl = _signal(gov, "non-repudiation-controls")
    assert (inv.numerator, inv.denominator) == (30, 38)
    assert (own.numerator, own.denominator) == (30, 38)
    # 20, not 21: the indeterminate control is out of the denominator too.
    assert (ctl.numerator, ctl.denominator) == (8, 20)
    assert ctl.unmeasured_count == 1
    assert "excluded from both sides" in ctl.detail
    assert gov.measured is True
    # Each signal's share is rounded to 1dp FIRST and the dimension means the rounded
    # shares, so the number on screen is reproducible from the numbers beside it. Pinned
    # with the rounding in the expression rather than against the unrounded mean (65.966),
    # because a reader checking 78.9 + 78.9 + 40.0 by hand must get the published figure.
    assert gov.coverage_pct == pytest.approx(round((78.9 + 78.9 + 40.0) / 3, 1))
    assert gov.coverage_pct == 65.9

    # The Object Lock row is context, and its stored FAIL is reported as a fail.
    lock = _signal(gov, "audit-object-lock")
    assert lock.grading is False
    assert lock.numerator == 0


def test_an_indeterminate_killswitch_probe_is_unknown_not_unarmable():
    """`None` from the simulate probe must never render as "cannot arm"."""
    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": []})
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        _stub_sagemaker_all_empty(ss)
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        resp = _service(br, sm, armable=None)._fetch_posture()
    s = _signal(_dim(resp, "controllability"), "agent-killswitch-armable")
    assert s.measured is False
    assert s.numerator is None          # NOT 0
    assert s.unmeasured_reason


def test_an_armable_killswitch_is_a_measured_one_of_one():
    br, sm = _bedrock(), _sagemaker()
    with Stubber(br) as bs, Stubber(sm) as ss:
        bs.add_response("list_guardrails", {"guardrails": []})
        bs.add_response("list_enforced_guardrails_configuration", {"guardrailsConfig": []})
        _stub_sagemaker_all_empty(ss)
        bs.add_response("list_evaluation_jobs", _NO_EVAL_JOBS)
        resp = _service(br, sm, armable=True)._fetch_posture()
    ctrl = _dim(resp, "controllability")
    s = _signal(ctrl, "agent-killswitch-armable")
    assert (s.numerator, s.denominator) == (1, 1)
    assert s.grading is True
    # Attachment is unstubbed, so controllability is graded on this signal alone and says so.
    assert ctrl.coverage_pct == 100.0
    assert ctrl.outcome == "partial"           # never a pass with a grading signal missing
    assert ctrl.verdict == rv.VERDICT_DIMENSION_INCOMPLETE
    assert "subset of what was meant to be measured" in ctrl.evidence


def test_no_account_id_reaches_any_response_field(zero_row_posture):
    """Every ARN the fixtures carry embeds 123456789012; none may egress."""
    blob = zero_row_posture.model_dump_json()
    assert ACCOUNT not in blob

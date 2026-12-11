"""Provision the model-evaluation automation loop directly via the AWS API.

Mirrors infrastructure/environments/dev/model-eval-automation.tf, which remains the IaC
record. This exists because the dev Terraform backend needs reinitialising and
reinitialising shared state is not a side effect worth having for one stack.

WHAT IT CREATES
    IAM role  AVAGovernEvalAutomationRole   assumed by states.amazonaws.com
    IAM role  AVAGovernEvalSchedulerRole    assumed by scheduler.amazonaws.com
    log group /aws/vendedlogs/states/ava-govern-model-eval   (400-day retention)
    state machine  ava-govern-model-eval-probe
    schedule       ava-govern-model-eval-probe   *** CREATED DISABLED ***

THE SAFETY PROPERTY, and it is the reason this script does not have an --enable flag:
every firing spends real money. Bedrock has no dry run -- running the evaluation IS the
cost, measured at roughly $0.60-$1.70 per model per cycle. The schedule is created
DISABLED and enabling it is a separate, deliberate, auditable act:

    aws scheduler update-schedule --name ava-govern-model-eval-probe --state ENABLED ...

SINCE 2026-11-10 THERE IS A SECOND, SAFER WAY TO TAKE THAT ACT, and it is the one to
prefer: POST /govern/evals/automation-apply, planned by GET /govern/evals/automation-plan.
It is ADMIN-gated and `dry_run` defaults TRUE, it prices the firing from this schedule's
own Target.Input before writing, and it REFUSES an enable whose per-firing cost cannot be
estimated. It also resends the WHOLE definition, which the bare CLI call above does not:
UpdateSchedule is a full replacement, so `--state ENABLED` without every other parameter
resets the cron expression, the flexible window and the target to AWS defaults. If you run
the CLI form by hand, pass all of them -- that is what the printed command at the bottom of
this script spells out.

WHY STEP FUNCTIONS AND NOT A DAEMON THREAD. This repo already has
core/guardrail_probe_scheduler.py -- a daemon thread, interval from env, off by default --
and it is deliberately not followed here: a governance cadence has to be PROVABLE. A
thread that misses a cycle because the container restarted leaves no trace, so "we
re-evaluate monthly" becomes a claim with no evidence. A Scheduler schedule and an
execution history are resources an auditor can be shown.

NO LAMBDA. The loop submits and polls; it computes nothing. Scoring and drift comparison
already exist behind AVA's GET /govern/model-drift, which derives them from the
leaderboard on read -- so there is exactly one implementation of the drift logic.

VERIFIES FIRST: the ASL is submitted to bedrock's own ValidateStateMachineDefinition
BEFORE anything is created, then every resource is read back after creation. Idempotent:
existence-checked, and the state machine definition is updated in place on a re-run.

    AWS_REGION is ignored. Pass EVAL_AUTOMATION_REGION to override us-east-1.
"""
import json
import os
import re
import sys

import boto3
from botocore.exceptions import ClientError

# The Bedrock estate and the eval bucket are both in us-east-1, and an evaluation job
# must run in the region holding its dataset.
REGION = os.environ.get("EVAL_AUTOMATION_REGION", "us-east-1")

SM_NAME = "ava-govern-model-eval-probe"
SM_ROLE = "AVAGovernEvalAutomationRole"
SCHED_NAME = "ava-govern-model-eval-probe"
SCHED_ROLE = "AVAGovernEvalSchedulerRole"
LOG_GROUP = "/aws/vendedlogs/states/ava-govern-model-eval"
EVAL_SERVICE_ROLE = "AVAGovernModelEvalRole"

BUCKET = os.environ.get("EVAL_BUCKET", "ava-govern-model-eval-01820ec78d")
DATASET = f"s3://{BUCKET}/evaluation-datasets/fsi-drift-probe-150-v1.jsonl"
OUTPUT = f"s3://{BUCKET}/evaluation-output/"

# Weekly, not daily: the drift threshold is 0.05 against a ~0.023 detection floor at 150
# records, so cycles closer together than the signal can resolve only spend money.
CRON = os.environ.get("EVAL_AUTOMATION_CRON", "cron(0 6 ? * MON *)")

# ── THE PROBE SET IS THE MODELS WE HAVE ALREADY EVALUATED, NOT THE ONES WE HAVE NOT ──
#
# REWRITTEN 2026-11-11. Operator direction: "we can hold on the other model evals for now,
# we should just show what we have evaluated and put them on for drift detection and
# quality changes."
#
# WHY THESE SIX AND NOT ANY OTHERS, measured rather than chosen. A drift verdict needs two
# observations that are comparable on THREE axes -- same metric set, same dataset sample
# size (within 10%), and since 2026-11-11 the same JUDGE -- and separated by at least 24h.
# Read off the live leaderboard today, every completed `ava-probe-*` baseline:
#
#     job                                              records  metric set     judge
#     ava-probe-anthropic-claude-haiku-5-5             150      04fc98b3a448   nova-pro
#     ava-probe-anthropic-claude-sonnet-5              150      04fc98b3a448   nova-pro
#     ava-probe-anthropic-claude-sonnet-4-5-20250929   150      04fc98b3a448   nova-pro
#     ava-probe-anthropic-claude-opus-4-8              150      04fc98b3a448   nova-pro
#     ava-probe-anthropic-claude-haiku-4-5-20251001    150      04fc98b3a448   nova-pro
#     ava-probe-amazon-nova-micro-v1-0                 150      04fc98b3a448   nova-pro
#     ava-probe-amazon-nova-pro-v1-0                   150      04fc98b3a448   claude-haiku-4-5
#
# SIX share one judge. So these six, probed weekly against the same dataset and metric set
# with nova-pro as judge, each gain a SECOND comparable point on the very first firing --
# 14 days after their baseline, which clears the 24h trend floor by a wide margin.
#
# Models with NO baseline on this dataset are deliberately absent: probing them would spend
# money to produce a single observation, which is not a drift series. They can be added
# once someone decides to pay for their first point.
MODELS = [
    "us.anthropic.claude-sonnet-5",
    "us.anthropic.claude-haiku-5-5",
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us.anthropic.claude-opus-4-8",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    "us.amazon.nova-micro-v1:0",
]
# PINNED. The judge is part of the measurement, so changing it invalidates every prior
# point in the series -- which is now enforced structurally, not just by this comment: the
# drift series identity is (model, metric set, judge), so a judge change SPLITS the series
# rather than silently publishing a judge difference as model drift.
#
# SWAPPED 2026-11-11 from `us.anthropic.claude-haiku-4-5-20251001-v1:0` to nova-pro, and
# the swap is the entire reason drift becomes judgeable on the first firing. haiku-4-5 was
# the judge for ONE baseline; nova-pro was the judge for SIX. Pointing the cadence at the
# judge that graded the history we already paid for turns 1 pairable model into 6.
#
# It is not in MODELS -- nothing grades itself -- and that is asserted by a test rather than
# trusted. The model it replaced, haiku-4-5, becomes a PROBED model here, which is the
# clean half of the swap: each of the two has a baseline graded by the other.
#
# `canonical_model_id` collapses `amazon.nova-pro-v1:0` and `us.amazon.nova-pro-v1:0` into
# one judge identity, so the `us.`-prefixed form here matches baselines recorded either way.
JUDGE = "us.amazon.nova-pro-v1:0"
#: Builtin metric names WITHOUT the `Builtin.` prefix. That is this project's internal
#: representation -- `core/config.py` (`GOVERN_EVAL_PROBE_METRICS`) and
#: `models/govern_evals.py` both declare it, and `_metric_set_key` strips the prefix before
#: hashing so a drift series is identified the same either way.
METRICS = ["Correctness", "Faithfulness", "Harmfulness", "Refusal"]

#: THE PREFIX IS ADDED AT THE BEDROCK BOUNDARY, AND FORGETTING IT WOULD HAVE MADE MONDAY'S
#: FIRST-EVER FIRING CREATE ZERO JOBS WHILE REPORTING SUCCEEDED.
#:
#: `bedrock:CreateEvaluationJob` accepts only the prefixed form -- `Builtin.Correctness`,
#: `Builtin.Faithfulness`, `Builtin.Harmfulness`, `Builtin.Refusal`. Measured 2026-11-12:
#: all 15 evaluation jobs ever submitted on this account used the prefixed form and ZERO
#: used the bare one, and AVA's own Python submit path adds it at
#: `services/govern_evals_service.py:730` with exactly this comprehension.
#:
#: The Step Functions path had no such boundary: `METRICS` went into the schedule's
#: `Target.Input` bare, the ASL passed it through unchanged (`MetricNames.$`), and the
#: internal representation landed directly on the AWS API. `EvaluationMetricName` is
#: pattern-only with no enum, so botocore accepts it client-side and Bedrock raises a
#: server-side `ValidationException` INSIDE the `Submit` task -- which the
#: `Catch -> RecordFailure -> Succeed` arm then reported as success.
#:
#: So this is the fourth instance of one failure class on this cadence: an invalid job name,
#: colliding job names, a shared idempotency token, and now an unaccepted metric name --
#: each of them silent because the only error path ends in `Succeed`.
BEDROCK_METRICS = [f"Builtin.{m}" for m in METRICS]

TAGS = {
    "Project": "AVA-Govern",
    "Component": "model-eval-automation",
    "ManagedBy": "ava-govern",
    "CostCenter": "ava-govern-model-eval",
}

# ── THE JOB NAME AND THE IDEMPOTENCY TOKEN ────────────────────────────────────────────
#
# REWRITTEN 2026-11-11 AFTER MEASURING THAT EVERY FIRING WOULD HAVE FAILED, SILENTLY.
# The cadence had never run (`never_run: true` on ListExecutions), so none of this had
# ever been observed. Three independent defects, all in one expression:
#
#   1. THE NAME WAS INVALID. `bedrock:CreateEvaluationJob`'s `jobName` pattern is
#      `[a-z0-9](-*[a-z0-9]){0,62}` -- read from botocore's own service model, not
#      inferred -- so LOWERCASE alphanumerics and hyphens only. The stamp is
#      `<aws.scheduler.scheduled-time>`, which AWS documents as e.g. `2022-03-22T18:59:43Z`
#      and therefore carries COLONS and an uppercase `T`/`Z`. Every name was rejected.
#   2. THE NAME WAS NOT UNIQUE. `ArrayGetItem(StringSplit($.model, '.'), 1)` takes index 1,
#      which for a `us.`-prefixed inference-profile id is the VENDOR, not the model:
#      `us.anthropic.claude-sonnet-5` -> `anthropic`. Two of the three configured models
#      are Anthropic, so two of three names collided. The expression was written for
#      UNPREFIXED ids (`amazon.nova-pro-v1:0`, where index 1 IS the model) and the payload
#      feeds prefixed ones.
#   3. THE TOKEN WAS SHARED. `ClientRequestToken` was `$$.Execution.Name`, which is
#      constant across every iteration of the Map. AWS documents the token as: "If this
#      token matches a previous request, Amazon Bedrock ignores the request, but does not
#      return an error." So even with valid unique names, jobs 2..N would have been
#      silently discarded and the poller would have watched job 1 finish.
#
# AND THE MACHINE WOULD HAVE REPORTED SUCCESS THROUGHOUT. `Submit` catches `States.ALL`
# into `RecordFailure`, which is a `Succeed` state, so a firing that created ZERO jobs
# ends as SUCCEEDED -- and `/govern/evals/automation` reads exactly those execution
# counts. Its own `stale_drift_reason` tells a reader to "check the execution counts
# below before assuming the configuration is at fault", which would have pointed away
# from the real cause.
#
# ── WHAT IT IS NOW ──
# The model segment: index **2** (prefixed ids are the contract -- asserted below, not
# assumed), then everything before any `:` so `nova-pro-v1:0` becomes `nova-pro-v1`.
# The stamp: the DATE only, taken as everything before the `T`. Safe characters, and
# unique per firing because the cadence is weekly -- a sub-daily cadence would need the
# time back, which is why `assert_job_names_valid` below checks the real thing rather
# than trusting this comment.
#
# Both the name and the token use the SAME expression. That keeps the original
# deterministic property -- a Step Functions retry recomputes an identical token and
# cannot double-bill -- while making it per-model, which is what was broken.
_MODEL_SEGMENT = (
    "States.ArrayGetItem(States.StringSplit("
    "States.ArrayGetItem(States.StringSplit($.model, '.'), 2), ':'), 0)"
)
_DATE_STAMP = "States.ArrayGetItem(States.StringSplit($.stamp, 'T'), 0)"
JOB_NAME_EXPR = f"States.Format('ava-sched-{{}}-{{}}', {_MODEL_SEGMENT}, {_DATE_STAMP})"

#: `jobName` constraints, read from botocore: see the comment above.
JOB_NAME_PATTERN = r"[a-z0-9](-*[a-z0-9]){0,62}"
JOB_NAME_MAX = 63


def job_name_for(model: str, scheduled_time: str) -> str:
    """The name the state machine's ASL expression will produce, in Python.

    A SECOND IMPLEMENTATION OF THE SAME RULE, AND THAT IS THE POINT. ASL intrinsics
    cannot be unit-tested without executing the machine, so the arithmetic is mirrored
    here and `assert_job_names_valid` runs it over the REAL configured models and a REAL
    scheduler timestamp before anything is deployed. If the two ever disagree the fix is
    to make this match ASL, never to loosen the assertion.
    """
    segment = model.split(".")[2].split(":")[0]
    return f"ava-sched-{segment}-{scheduled_time.split('T')[0]}"


def assert_job_names_valid(models: list, *, scheduled_time: str = "2026-11-16T06:00:00Z") -> list:
    """Every configured model yields a VALID and DISTINCT job name, or refuse to deploy.

    Checks the three things that were actually wrong, each as a separate assertion so a
    failure says which: the `us.`-prefix contract index 2 depends on, the `jobName`
    pattern, and pairwise distinctness. `scheduled_time` defaults to a real
    `<aws.scheduler.scheduled-time>` value in AWS's documented format, so the colons and
    the uppercase `T`/`Z` that broke this are present in the test input.
    """
    for m in models:
        parts = m.split(".")
        if len(parts) < 3:
            raise SystemExit(
                f"[refuse] model {m!r} is not a `us.`-prefixed inference-profile id. The "
                "job-name expression reads segment index 2, so an unprefixed id would "
                "either name the wrong thing or fail with States.IntrinsicFailure at "
                "runtime. Add the prefix, or change JOB_NAME_EXPR and this check together."
            )
    names = [job_name_for(m, scheduled_time) for m in models]
    for m, n in zip(models, names):
        if len(n) > JOB_NAME_MAX or not re.fullmatch(JOB_NAME_PATTERN, n):
            raise SystemExit(
                f"[refuse] model {m!r} yields job name {n!r}, which violates Bedrock's "
                f"jobName pattern {JOB_NAME_PATTERN} (max {JOB_NAME_MAX}). "
                "CreateEvaluationJob would reject every firing."
            )
    dupes = sorted({n for n in names if names.count(n) > 1})
    if dupes:
        raise SystemExit(
            f"[refuse] job names collide across models: {dupes}. A firing would create "
            "fewer jobs than it has models and still report SUCCEEDED."
        )
    return names

mask = lambda t: re.sub(r"\d{12}", "<ACCT>", str(t))

sts = boto3.client("sts", region_name=REGION)
iam = boto3.client("iam", region_name=REGION)
sfn = boto3.client("stepfunctions", region_name=REGION)
logs = boto3.client("logs", region_name=REGION)
sch = boto3.client("scheduler", region_name=REGION)

acct = sts.get_caller_identity()["Account"]
eval_role_arn = f"arn:aws:iam::{acct}:role/{EVAL_SERVICE_ROLE}"

print(f"region: {REGION}")
print(f"dataset: {DATASET}")
print(f"models : {len(MODELS)}  judge: {JUDGE}  metrics: {len(METRICS)}")

# REFUSE BEFORE WRITING ANYTHING, not after. The names this will submit are checked
# against Bedrock's real pattern and against each other first, because the failure this
# guards against is invisible at deploy time: a bad name only surfaces on the first
# firing, which for a weekly cadence can be six days later, and the state machine reports
# that firing as SUCCEEDED.
_planned_names = assert_job_names_valid(MODELS)
print("job names (at 2026-11-16T06:00:00Z):")
for _n in _planned_names:
    print(f"  {_n}")
print()


def with_role_propagation(fn, what: str, attempts: int = 10):
    """Retry a call that consumes a freshly created IAM role.

    IAM is eventually consistent, and BOTH role-consuming calls here fail on a first run
    with errors that look like a policy mistake rather than a timing one:

        CreateStateMachine -> AccessDeniedException "Neither the global service principal
                              states.amazonaws.com, nor the regional one is authorized to
                              assume the provided role"
        CreateSchedule     -> ValidationException "The execution role you provide must
                              allow AWS EventBridge Scheduler to assume the role"

    Both are transient. Observed on this account: the role became usable on the second
    attempt. Retrying here rather than telling the operator to run the script twice --
    an idempotent script that only works on the second run is not idempotent, it is
    broken with a workaround.
    """
    import time as _t
    last = None
    for i in range(attempts):
        try:
            return fn()
        except ClientError as e:
            code = e.response["Error"]["Code"]
            msg = str(e)
            transient = (
                code in ("AccessDeniedException", "ValidationException")
                and ("assume the provided role" in msg or "assume the role" in msg)
            )
            if not transient:
                raise
            last = e
            wait = min(2 ** i, 15)
            print(f"  [wait]  {what}: role not yet propagated, retry in {wait}s "
                  f"({i + 1}/{attempts})")
            _t.sleep(wait)
    raise last


def trust(service: str) -> str:
    """Trust policy with confused-deputy protection.

    Without aws:SourceAccount a compromised caller elsewhere could induce the service to
    assume this role; with it the role is usable only from this account.
    """
    return json.dumps({
        "Version": "2012-10-17",
        "Statement": [{
            "Effect": "Allow",
            "Principal": {"Service": service},
            "Action": "sts:AssumeRole",
            "Condition": {"StringEquals": {"aws:SourceAccount": acct}},
        }],
    })


def ensure_role(name: str, service: str, desc: str) -> str:
    try:
        iam.get_role(RoleName=name)
        iam.update_assume_role_policy(RoleName=name, PolicyDocument=trust(service))
        print(f"[skip]   role {name} exists (trust refreshed)")
    except iam.exceptions.NoSuchEntityException:
        iam.create_role(
            RoleName=name, AssumeRolePolicyDocument=trust(service),
            Description=desc, MaxSessionDuration=3600,
            Tags=[{"Key": k, "Value": v} for k, v in TAGS.items()],
        )
        print(f"[create] role {name}")
    return f"arn:aws:iam::{acct}:role/{name}"


# ───────────────────────── the loop definition ─────────────────────────
# NOTE the EvaluatorModelConfig shape: BedrockEvaluatorModels is a list of
# {ModelIdentifier} DIRECTLY. It is NOT wrapped the way InferenceConfig.Models[].
# BedrockModel is -- the API is genuinely inconsistent between the two, and wrapping it
# rejected 8 jobs client-side with a ParamValidationError before this was measured.
ASL = {
    "Comment": (
        "Submit one Bedrock evaluation job per probe model, then poll each to a terminal "
        "state. Scoring and drift comparison are NOT done here -- AVA's "
        "GET /govern/model-drift computes them from the leaderboard on read, so there is "
        "exactly one implementation of the drift logic."
    ),
    "StartAt": "PerModel",
    "States": {
        "PerModel": {
            "Type": "Map",
            # One at a time: Bedrock has account-level evaluation concurrency limits, and
            # a failed job is a missing drift point rather than an outage, so there is
            # nothing to gain from racing them.
            "MaxConcurrency": 1,
            # ALL-BUT-ONE. The budget is what lets `RecordFailure` be a real `Fail` while
            # keeping a single model's failure a non-event: up to len(MODELS)-1 models may
            # fail and the execution still SUCCEEDS, but if every one fails the Map fails
            # and so does the execution. Before this, no tolerance was declared at all --
            # the default is 0 -- which is why a `Poll` failure (the one state with no
            # Catch) was fatal to the whole run.
            "ToleratedFailureCount": max(len(MODELS) - 1, 0),
            "ItemsPath": "$.models",
            "Parameters": {
                "model.$": "$$.Map.Item.Value",
                "stamp.$": "$.stamp",
                "dataset.$": "$.dataset",
                "output.$": "$.output",
                "roleArn.$": "$.roleArn",
                "judge.$": "$.judge",
                "metricNames.$": "$.metricNames",
            },
            "Iterator": {
                "StartAt": "Submit",
                "States": {
                    "Submit": {
                        "Type": "Task",
                        "Resource": "arn:aws:states:::aws-sdk:bedrock:createEvaluationJob",
                        "Parameters": {
                            "JobName.$": JOB_NAME_EXPR,
                            "RoleArn.$": "$.roleArn",
                            "ApplicationType": "ModelEvaluation",
                            # PER MODEL, and deterministic. Was `$$.Execution.Name`, which
                            # is one token for the whole Map -- so Bedrock silently ignored
                            # every job after the first. Reusing JOB_NAME_EXPR keeps the
                            # retry-safety (a retry recomputes the same token) and makes it
                            # unique per model. See the JOB_NAME_EXPR block above.
                            "ClientRequestToken.$": JOB_NAME_EXPR,
                            "InferenceConfig": {
                                "Models": [{"BedrockModel": {"ModelIdentifier.$": "$.model"}}]
                            },
                            "OutputDataConfig": {"S3Uri.$": "$.output"},
                            "EvaluationConfig": {
                                "Automated": {
                                    "DatasetMetricConfigs": [{
                                        "TaskType": "General",
                                        "Dataset": {
                                            "Name": "ava-probe",
                                            "DatasetLocation": {"S3Uri.$": "$.dataset"},
                                        },
                                        "MetricNames.$": "$.metricNames",
                                    }],
                                    "EvaluatorModelConfig": {
                                        "BedrockEvaluatorModels": [
                                            {"ModelIdentifier.$": "$.judge"}
                                        ]
                                    },
                                }
                            },
                        },
                        "ResultPath": "$.submitted",
                        "Retry": [{
                            # Transient Bedrock Runtime unavailability is observed, not
                            # theoretical: one of the first 7 manual submissions hit it.
                            # Safe to retry because the token makes create idempotent.
                            "ErrorEquals": ["States.TaskFailed"],
                            "IntervalSeconds": 60,
                            "MaxAttempts": 3,
                            "BackoffRate": 2,
                        }],
                        "Catch": [{
                            # One model failing must not abort the others: that would
                            # turn a gap in one series into a gap in all of them.
                            "ErrorEquals": ["States.ALL"],
                            "ResultPath": "$.error",
                            "Next": "RecordFailure",
                        }],
                        "Next": "Wait",
                    },
                    "Wait": {
                        # A 150-record 4-metric job runs for tens of minutes; polling
                        # faster only burns GetEvaluationJob calls.
                        "Type": "Wait", "Seconds": 300, "Next": "Poll",
                    },
                    "Poll": {
                        "Type": "Task",
                        "Resource": "arn:aws:states:::aws-sdk:bedrock:getEvaluationJob",
                        "Parameters": {"JobIdentifier.$": "$.submitted.JobArn"},
                        "ResultPath": "$.status",
                        # THIS STATE HAD NEITHER Retry NOR Catch, AND ITS FAILURE WAS THE
                        # DESTRUCTIVE ONE. `Submit` was defended and `Poll` was not, so the
                        # error handling was asymmetric in the worst direction: a submit
                        # failure was swallowed as success, while a single transient poll
                        # failure failed the iteration, failed the Map (no tolerance was
                        # declared) and abandoned every model not yet submitted -- turning
                        # one flaky read into a total loss of the week's drift points.
                        #
                        # Throttling here is observed, not theoretical: CloudTrail shows 3
                        # ThrottlingExceptions on this API family within ~40s on 2026-11-02.
                        # Retrying a GET is free of side effects, which is why this is a
                        # longer, more patient retry than `Submit`'s.
                        "Retry": [{
                            "ErrorEquals": [
                                "Bedrock.ThrottlingException",
                                "Bedrock.InternalServerException",
                                "States.TaskFailed",
                            ],
                            "IntervalSeconds": 30,
                            "MaxAttempts": 5,
                            "BackoffRate": 2,
                        }],
                        "Catch": [{
                            # Same containment rule `Submit` already had: one model's lost
                            # poll must not take the other five with it.
                            "ErrorEquals": ["States.ALL"],
                            "ResultPath": "$.error",
                            "Next": "RecordFailure",
                        }],
                        "Next": "Terminal?",
                    },
                    "Terminal?": {
                        "Type": "Choice",
                        "Choices": [
                            {"Variable": "$.status.Status", "StringEquals": "Completed",
                             "Next": "Done"},
                            # Failed and Stopped are terminal and both leave the series
                            # without a point. Recorded, not retried: a job that failed
                            # on its content fails again and bills twice for one gap.
                            {"Or": [
                                {"Variable": "$.status.Status", "StringEquals": "Failed"},
                                {"Variable": "$.status.Status", "StringEquals": "Stopped"},
                            ], "Next": "RecordFailure"},
                        ],
                        "Default": "Wait",
                    },
                    "Done": {"Type": "Succeed"},
                    # FAIL, NOT SUCCEED -- AND THE MAP'S TOLERANCE IS WHAT PRESERVES THE
                    # ORIGINAL REASONING.
                    #
                    # This was `{"Type": "Succeed"}`, and the comment defending it was
                    # right about the goal and wrong about the mechanism: "a failed probe
                    # for one model is an expected outcome, failing the execution would
                    # make a working schedule look broken". True of ONE model. But because
                    # every error arm in this iterator ended here, the execution reported
                    # SUCCEEDED whether six jobs were created or ZERO -- so the status
                    # could not express the one outcome an operator must never miss.
                    # `RecordFailure` also recorded nothing: no SNS, no write, no Lambda.
                    # The only signal was absence, noticed later as staleness.
                    #
                    # Now each failed model is a real failure, and `ToleratedFailureCount`
                    # on the Map (set to len(MODELS) - 1) absorbs up to all-but-one of
                    # them. So: 1-5 models failing still SUCCEEDS, exactly as intended;
                    # all 6 failing FAILS the execution, which is the case that was
                    # previously indistinguishable from total success.
                    "RecordFailure": {
                        "Type": "Fail",
                        "Error": "ProbeModelFailed",
                        "Cause": (
                            "This model's evaluation job did not reach Completed. Counted "
                            "against the Map's tolerated-failure budget; see the execution "
                            "history for the submit or poll error."
                        ),
                    },
                },
            },
            "End": True,
        }
    },
}

# ───────── validate BEFORE creating anything ─────────
print("validating the state machine definition against AWS...")
v = sfn.validate_state_machine_definition(definition=json.dumps(ASL), type="STANDARD")
print(f"  ASL result: {v['result']}")
for d in v.get("diagnostics", []):
    print(f"    {d['severity']:<7} {d.get('location','')} :: {d['message'][:160]}")
if v["result"] != "OK":
    print("REFUSING to create an invalid state machine.")
    sys.exit(1)

sm_role_arn = ensure_role(
    SM_ROLE, "states.amazonaws.com",
    "AVA Govern model-evaluation loop. Submits and polls Bedrock evaluation jobs; "
    "computes nothing.",
)
iam.put_role_policy(
    RoleName=SM_ROLE, PolicyName="AVAGovernEvalAutomation",
    PolicyDocument=json.dumps({
        "Version": "2012-10-17",
        "Statement": [
            {
                # StopEvaluationJob is NOT granted: nothing here cancels a job, and a
                # verb no code issues only widens the role.
                "Sid": "RunAndPollEvaluationJobs",
                "Effect": "Allow",
                "Action": ["bedrock:CreateEvaluationJob", "bedrock:GetEvaluationJob"],
                "Resource": "*",
            },
            {
                # The permission that fails confusingly when missing: Bedrock needs the
                # evaluation service role PASSED to it. Scoped to one role and narrowed
                # by PassedToService, because an unscoped PassRole is a privilege
                # escalation primitive.
                "Sid": "PassEvaluationServiceRoleToBedrockOnly",
                "Effect": "Allow",
                "Action": "iam:PassRole",
                "Resource": eval_role_arn,
                "Condition": {
                    "StringEquals": {"iam:PassedToService": "bedrock.amazonaws.com"}
                },
            },
            {
                "Sid": "ExecutionLogging",
                "Effect": "Allow",
                "Action": [
                    "logs:CreateLogDelivery", "logs:GetLogDelivery",
                    "logs:UpdateLogDelivery", "logs:DeleteLogDelivery",
                    "logs:ListLogDeliveries", "logs:PutResourcePolicy",
                    "logs:DescribeResourcePolicies", "logs:DescribeLogGroups",
                ],
                "Resource": "*",
            },
        ],
    }),
)
print(f"[apply]  inline policy AVAGovernEvalAutomation")

# 400 days: the execution history IS the evidence the cadence ran, which is the whole
# reason this lives in AWS. A 30-day default would expire the proof inside an audit year.
try:
    logs.create_log_group(logGroupName=LOG_GROUP)
    print(f"[create] log group {LOG_GROUP}")
except logs.exceptions.ResourceAlreadyExistsException:
    print(f"[skip]   log group {LOG_GROUP} exists")
logs.put_retention_policy(logGroupName=LOG_GROUP, retentionInDays=400)

log_arn = f"arn:aws:logs:{REGION}:{acct}:log-group:{LOG_GROUP}:*"
logging_cfg = {
    "level": "ALL",
    "includeExecutionData": True,
    "destinations": [{"cloudWatchLogsLogGroup": {"logGroupArn": log_arn}}],
}

existing = {s["name"]: s["stateMachineArn"] for s in
            sfn.list_state_machines(maxResults=1000)["stateMachines"]}
if SM_NAME in existing:
    sm_arn = existing[SM_NAME]
    sfn.update_state_machine(
        stateMachineArn=sm_arn, definition=json.dumps(ASL), roleArn=sm_role_arn,
        loggingConfiguration=logging_cfg,
    )
    print(f"[update] state machine {SM_NAME}")
else:
    sm_arn = with_role_propagation(
        lambda: sfn.create_state_machine(
            name=SM_NAME, definition=json.dumps(ASL), roleArn=sm_role_arn,
            type="STANDARD", loggingConfiguration=logging_cfg,
            tags=[{"key": k, "value": v} for k, v in TAGS.items()],
        ),
        "CreateStateMachine",
    )["stateMachineArn"]
    print(f"[create] state machine {SM_NAME}")

sched_role_arn = ensure_role(
    SCHED_ROLE, "scheduler.amazonaws.com",
    "AVA Govern evaluation cadence. Starts the evaluation state machine and nothing else.",
)
iam.put_role_policy(
    RoleName=SCHED_ROLE, PolicyName="AVAGovernEvalSchedulerStart",
    PolicyDocument=json.dumps({
        "Version": "2012-10-17",
        # Exactly one action on exactly one state machine.
        "Statement": [{
            "Effect": "Allow", "Action": "states:StartExecution", "Resource": sm_arn,
        }],
    }),
)
print(f"[apply]  inline policy AVAGovernEvalSchedulerStart")

payload = json.dumps({
    "models": MODELS, "dataset": DATASET, "output": OUTPUT,
    # BEDROCK_METRICS, not METRICS: this payload is consumed by the ASL and handed straight
    # to `bedrock:CreateEvaluationJob`, so the prefix has to be applied here. See the note
    # on BEDROCK_METRICS for what the bare form did.
    "roleArn": eval_role_arn, "judge": JUDGE, "metricNames": BEDROCK_METRICS,
    # Makes each cycle a distinct job name, so a weekly run ADDS a point rather than
    # colliding with last week's name.
    "stamp": "<aws.scheduler.scheduled-time>",
})
target = {
    "Arn": sm_arn,
    "RoleArn": sched_role_arn,
    "Input": payload,
    "RetryPolicy": {"MaximumRetryAttempts": 2, "MaximumEventAgeInSeconds": 3600},
}
common = dict(
    ScheduleExpression=CRON, ScheduleExpressionTimezone="UTC",
    # DISABLED. Every firing bills inference. Creating this enabled would mean running
    # this script silently started a weekly spend.
    State="DISABLED",
    FlexibleTimeWindow={"Mode": "FLEXIBLE", "MaximumWindowInMinutes": 60},
    Target=target,
    Description=(
        "Recurring Bedrock evaluation probe for AVA Govern drift detection. Each firing "
        "bills inference per dataset record per model, plus the judge once per metric. "
        # "Disabled by default" alone read as a claim about CURRENT state, and on
        # 2026-11-12 the live schedule carried that sentence while its State was ENABLED
        # and four days from its first billing firing. The provisioner does create it
        # disabled -- the clause was true of this script and false of the resource an
        # operator inspects. Says which now.
        "Created DISABLED by the provisioner; the schedule's own State field is "
        "authoritative for whether it fires."
    ),
)
try:
    sch.get_schedule(Name=SCHED_NAME)
    with_role_propagation(
        lambda: sch.update_schedule(Name=SCHED_NAME, **common), "UpdateSchedule")
    print(f"[update] schedule {SCHED_NAME}")
except sch.exceptions.ResourceNotFoundException:
    with_role_propagation(
        lambda: sch.create_schedule(Name=SCHED_NAME, **common), "CreateSchedule")
    print(f"[create] schedule {SCHED_NAME}")

# ───────── read back ─────────
print("\n=== verification (read back from AWS) ===")
ok = True
sm = sfn.describe_state_machine(stateMachineArn=sm_arn)
print(f"  state machine   : {sm['status']}  type={sm['type']}")
print(f"  logging level   : {sm.get('loggingConfiguration',{}).get('level')}")
ok &= sm["status"] == "ACTIVE"

s = sch.get_schedule(Name=SCHED_NAME)
print(f"  schedule state  : {s['State']}   <- DISABLED is correct; enabling bills")
print(f"  schedule cron   : {s['ScheduleExpression']} {s.get('ScheduleExpressionTimezone')}")
print(f"  target          : state machine")
ok &= s["State"] == "DISABLED"

rp = logs.describe_log_groups(logGroupNamePrefix=LOG_GROUP)["logGroups"]
print(f"  log retention   : {rp[0].get('retentionInDays') if rp else 'MISSING'} days")
ok &= bool(rp) and rp[0].get("retentionInDays") == 400

pol = iam.get_role_policy(RoleName=SM_ROLE, PolicyName="AVAGovernEvalAutomation")
doc = json.dumps(pol["PolicyDocument"])
print(f"  passrole scoped : {EVAL_SERVICE_ROLE in doc and 'PassedToService' in doc}")
print(f"  stop granted    : {'StopEvaluationJob' in doc}  (False is correct)")
ok &= EVAL_SERVICE_ROLE in doc and "StopEvaluationJob" not in doc

print()
print(f"state machine : {mask(sm_arn)}")
print("\nTo start the cadence (a DELIBERATE, billable act). PREFER the product path:")
print("  POST /api/v1/govern/evals/automation-apply")
print('    {"desired_state":"ENABLED","reason":"<why, >=20 chars>","dry_run":false}')
print("  (ADMIN; dry_run defaults true; plan it first with GET .../automation-plan)")
print("\nOr by hand -- and pass EVERY parameter, because UpdateSchedule is a FULL")
print("replacement and omitted fields are reset to their AWS defaults:")
print(f"  aws scheduler update-schedule --name {SCHED_NAME} --state ENABLED \\")
print(f"    --schedule-expression '{CRON}' --flexible-time-window Mode=FLEXIBLE,"
      "MaximumWindowInMinutes=60 \\")
print(f"    --target '<the same target JSON>' --region {REGION}")
print("\nTo run ONE cycle now without enabling the schedule:")
print(f"  aws stepfunctions start-execution --state-machine-arn <arn> \\")
print(f"    --input '<the scheduler payload with a literal stamp>' --region {REGION}")
print()
print("VERIFIED" if ok else "VERIFICATION FAILED - see above")
sys.exit(0 if ok else 1)

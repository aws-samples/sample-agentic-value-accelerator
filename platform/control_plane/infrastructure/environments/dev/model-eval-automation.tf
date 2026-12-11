# =============================================================================
# Model evaluation automation — the durable half of the Govern control loop
# =============================================================================
#
# WHY THIS EXISTS IN AWS RATHER THAN IN THE BACKEND.
#
# This repo already has a pattern for scheduling a billable probe:
# backend/src/core/guardrail_probe_scheduler.py, a daemon thread with an interval from
# the environment, OFF by default. It is well-built and it is deliberately NOT followed
# here, for one reason: A GOVERNANCE CADENCE HAS TO BE PROVABLE. A daemon thread that
# misses a cycle because the container restarted leaves no trace, so "we re-evaluate our
# models monthly" becomes a claim with no evidence behind it. An EventBridge Scheduler
# schedule and a Step Functions execution history are AWS resources an auditor can be
# pointed at.
#
# It also moves the WAIT out of the request path. A Bedrock evaluation job runs for tens
# of minutes; the backend is a single uvicorn worker with a 40-token anyio threadpool, and
# holding a 20-minute poll loop in it is a self-inflicted outage.
#
# WHAT RUNS WHERE, and the division is deliberate:
#
#   Step Functions   submit the job, wait, poll to a terminal state. Durable, retried,
#                    and observable without AVA being up.
#   AVA              reads. GET /govern/model-drift already computes drift from the
#                    leaderboard ON READ, so the loop does not need to compute or store
#                    a comparison, and there is no second copy of the drift logic to
#                    drift out of sync with the first.
#
# NO LAMBDA. Step Functions calls Bedrock through the AWS SDK integration directly.
# Parsing the result JSONL would need code, but nothing here needs to parse it: scoring
# and comparison already exist behind AVA's read path.
#
# ───────────────────────── THE SAFETY PROPERTY ─────────────────────────
# `state = "DISABLED"` on the schedule, and that is not a placeholder.
# Every execution SPENDS MONEY: 150 records x 4 metrics x N models, measured at roughly
# $0.60-$1.70 per model per run. Bedrock has no dry run — running the evaluation IS the
# cost. So the schedule is created disabled and enabling it is a deliberate, separate,
# auditable act. Same inversion as the guardrail probe defaulting to off.
# =============================================================================

variable "eval_automation_enabled" {
  type        = bool
  default     = false
  description = <<-EOT
    Whether the recurring evaluation schedule is ENABLED. Defaults to false because every
    execution bills Bedrock inference for every dataset record on every model, plus the
    judge once per metric. Set true only when the cadence is intended.
  EOT
}

variable "eval_automation_cron" {
  type        = string
  default     = "cron(0 6 ? * MON *)"
  description = <<-EOT
    Schedule expression. Weekly rather than daily on purpose: the drift threshold is 0.05
    against a ~0.023 detection floor at 150 records, so runs closer together than the
    signal they can resolve only spend money. Weekly also keeps a year of history at 52
    points per model, which is a usable series.
  EOT
}

variable "eval_probe_models" {
  type = list(string)
  # ── THE MODELS WE HAVE ALREADY EVALUATED, so each firing ADDS A COMPARABLE POINT ──
  #
  # REWRITTEN 2026-11-11. `scripts/create-eval-automation.py` is authoritative and carries
  # the full measurement; this is the mirror. Keep the two in step — a test asserts it.
  #
  # A drift verdict needs two observations comparable on metric set, sample size (±10%) and
  # JUDGE, at least 24h apart. Measured off the live leaderboard: all seven completed
  # `ava-probe-*` baselines share metric set 04fc98b3a448 at 150 records, and SIX of them
  # were judged by nova-pro. These are those six, so each gains a second comparable point
  # on the FIRST firing — 14 days after its baseline.
  #
  # `us.amazon.nova-pro-v1:0` was REMOVED from this list and promoted to judge; its own
  # baseline was graded by haiku-4-5, which is now a probed model here. Models with no
  # baseline on this dataset are deliberately absent: probing them spends money to produce
  # a single observation, which is not a series.
  #
  # titan-embed-text-v2 remains deliberately absent: its output modality is EMBEDDING, so
  # there is no generated text for a judge to grade.
  default = [
    "us.anthropic.claude-sonnet-5",
    "us.anthropic.claude-haiku-5-5",
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us.anthropic.claude-opus-4-8",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    "us.amazon.nova-micro-v1:0",
  ]
  description = "Models to probe each cycle. Cost scales linearly with this list."
}

variable "eval_probe_judge" {
  type        = string
  default     = "us.amazon.nova-pro-v1:0"
  description = <<-EOT
    Judge model. PINNED, and pinning is the point: the judge is part of the measurement,
    so changing it invalidates every prior point in the drift series. That is now enforced
    structurally rather than by this note — the drift series identity is
    (model, metric set, judge), so a judge change SPLITS the series instead of publishing
    a judge difference as model drift.

    SWAPPED 2026-11-11 from claude-haiku-4-5 to nova-pro. haiku-4-5 had graded ONE existing
    baseline; nova-pro had graded SIX. Pointing the cadence at the judge that graded the
    history already paid for is what turns one pairable model into six, so drift is
    judgeable on the first firing rather than the second.

    Not a member of eval_probe_models — nothing grades itself — and asserted by a test
    rather than trusted.
  EOT
}

variable "eval_probe_metrics" {
  type        = list(string)
  default     = ["Correctness", "Faithfulness", "Harmfulness", "Refusal"]
  description = <<-EOT
    Builtin metric names without the Builtin. prefix. Four, not twelve: cost is
    records x metrics x judge call, so the metric count is the largest single lever —
    150x4 is roughly 12x cheaper than the 596x12 gate run. Two quality and two safety, so
    a probe can move in either direction. NOT comparable to the 12-metric gate runs.
  EOT
}

variable "eval_probe_dataset_s3_uri" {
  type        = string
  default     = ""
  description = <<-EOT
    The pinned probe dataset, built deterministically by
    scripts/build-eval-probe-dataset.py. Empty means the automation cannot run and is
    left unconfigured rather than guessing a dataset — the dataset IS the measurement.
  EOT
}

variable "eval_output_s3_uri" {
  type        = string
  default     = ""
  description = "Where Bedrock writes evaluation results. The eval service role must be able to write here."
}

variable "eval_service_role_arn" {
  type        = string
  default     = ""
  description = <<-EOT
    The role Bedrock ASSUMES to run the job (AVAGovernModelEvalRole, provisioned by
    scripts/create-model-eval-role.py). Distinct from the state machine's own role: the
    state machine passes this one to Bedrock, which is why it needs iam:PassRole.
  EOT
}

locals {
  eval_automation_configured = (
    var.eval_probe_dataset_s3_uri != "" &&
    var.eval_output_s3_uri != "" &&
    var.eval_service_role_arn != ""
  )
  eval_tags = {
    Project    = "AVA-Govern"
    Component  = "model-eval-automation"
    ManagedBy  = "terraform"
    CostCenter = "ava-govern-model-eval"
  }
}

# -----------------------------------------------------------------------------
# State machine execution role
# -----------------------------------------------------------------------------

resource "aws_iam_role" "eval_state_machine" {
  count = local.eval_automation_configured ? 1 : 0

  name = "AVAGovernEvalAutomationRole"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "states.amazonaws.com" }
      Action    = "sts:AssumeRole"
      # Confused-deputy protection. Without these a compromised caller elsewhere could
      # induce Step Functions to assume this role; with them it is usable only by a state
      # machine in this account.
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
  tags = local.eval_tags
}

resource "aws_iam_role_policy" "eval_state_machine" {
  count = local.eval_automation_configured ? 1 : 0

  name = "AVAGovernEvalAutomation"
  role = aws_iam_role.eval_state_machine[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # CreateEvaluationJob is the billable action; Get is how the loop learns the job
        # finished. StopEvaluationJob is NOT granted: nothing in this machine cancels a
        # job, and a verb no code issues only widens the role.
        Sid    = "RunAndPollEvaluationJobs"
        Effect = "Allow"
        Action = [
          "bedrock:CreateEvaluationJob",
          "bedrock:GetEvaluationJob",
        ]
        Resource = "*"
      },
      {
        # The permission that is easy to miss and fails confusingly: Bedrock needs the
        # evaluation SERVICE role passed to it, and without this the create fails with an
        # authorization error that reads like a Bedrock problem. Scoped to the one role
        # and narrowed by PassedToService, because an unscoped PassRole is a privilege
        # escalation primitive.
        Sid      = "PassEvaluationServiceRoleToBedrockOnly"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = var.eval_service_role_arn
        Condition = {
          StringEquals = { "iam:PassedToService" = "bedrock.amazonaws.com" }
        }
      },
      {
        Sid    = "ExecutionLogging"
        Effect = "Allow"
        Action = [
          "logs:CreateLogDelivery",
          "logs:GetLogDelivery",
          "logs:UpdateLogDelivery",
          "logs:DeleteLogDelivery",
          "logs:ListLogDeliveries",
          "logs:PutResourcePolicy",
          "logs:DescribeResourcePolicies",
          "logs:DescribeLogGroups",
        ]
        Resource = "*"
      },
    ]
  })
}

resource "aws_cloudwatch_log_group" "eval_state_machine" {
  count = local.eval_automation_configured ? 1 : 0

  name = "/aws/vendedlogs/states/ava-govern-model-eval"
  # 400 days: the execution history IS the evidence that the cadence ran, which is the
  # whole reason this lives in AWS rather than in a daemon thread. A 30-day default would
  # expire the proof well inside an annual audit cycle.
  retention_in_days = 400
  tags              = local.eval_tags
}

# -----------------------------------------------------------------------------
# The loop
# -----------------------------------------------------------------------------

resource "aws_sfn_state_machine" "model_eval_probe" {
  count = local.eval_automation_configured ? 1 : 0

  name     = "ava-govern-model-eval-probe"
  role_arn = aws_iam_role.eval_state_machine[0].arn
  tags     = local.eval_tags

  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.eval_state_machine[0].arn}:*"
    include_execution_data = true
    level                  = "ALL"
  }

  definition = jsonencode({
    Comment = join(" ", [
      "Submit one Bedrock evaluation job per probe model, then poll each to a terminal",
      "state. Scoring and drift comparison are NOT done here -- AVA's",
      "GET /govern/model-drift computes them from the leaderboard on read, so there is",
      "exactly one implementation of the drift logic."
    ])
    StartAt = "PerModel"
    States = {
      PerModel = {
        Type = "Map"
        # One model at a time. Bedrock evaluation jobs have account-level concurrency
        # limits, and a failed job here means a missing drift point rather than an
        # outage, so there is nothing to gain from racing them.
        MaxConcurrency = 1
        ItemsPath      = "$.models"
        Parameters = {
          "model.$"       = "$$.Map.Item.Value"
          "stamp.$"       = "$.stamp"
          "dataset.$"     = "$.dataset"
          "output.$"      = "$.output"
          "roleArn.$"     = "$.roleArn"
          "judge.$"       = "$.judge"
          "metricNames.$" = "$.metricNames"
        }
        Iterator = {
          StartAt = "Submit"
          States = {
            Submit = {
              Type     = "Task"
              Resource = "arn:aws:states:::aws-sdk:bedrock:createEvaluationJob"
              Parameters = {
                # ── REWRITTEN 2026-11-11. THE OLD EXPRESSION PAIR COULD NEVER HAVE WORKED ──
                #
                # Kept in one place with the reasoning because this file and
                # `scripts/create-eval-automation.py` are TWO definitions of ONE live
                # resource, and they had drifted into carrying the same three bugs. The
                # script is the authority: it holds `JOB_NAME_EXPR`, a Python mirror of the
                # arithmetic, and a pre-deploy assertion over the real model list. Change
                # it there first, then copy here.
                #
                # What was wrong, measured 2026-11-11 against a cadence that had NEVER run:
                #   1. INVALID NAME. `jobName` must match `[a-z0-9](-*[a-z0-9]){0,62}` (read
                #      from botocore's service model). `$.stamp` is
                #      `<aws.scheduler.scheduled-time>`, documented as `2022-03-22T18:59:43Z`
                #      -- colons and an uppercase T/Z. Every submission was rejected.
                #   2. NON-UNIQUE NAME. Segment index 1 of a `us.`-prefixed id is the VENDOR
                #      (`us.anthropic.claude-sonnet-5` -> `anthropic`), and two of the three
                #      configured models are Anthropic, so two names were identical. The
                #      expression was written for unprefixed ids; the payload sends prefixed.
                #   3. SHARED TOKEN. `$$.Execution.Name` is constant across the whole Map.
                #      AWS: "If this token matches a previous request, Amazon Bedrock ignores
                #      the request, but does not return an error." Jobs 2..N vanished.
                #
                # All three were silent: `Submit` catches States.ALL into `RecordFailure`,
                # which is a `Succeed` state, so a firing that created nothing reported
                # SUCCEEDED -- and that is the number AVA's automation surface reads.
                #
                # Now: model segment is index 2 with any `:` suffix dropped, and the stamp
                # is the DATE only (everything before the `T`). Unique per firing because
                # the cadence is weekly; a sub-daily cadence would need the time back, which
                # is why the script asserts the real names rather than trusting this note.
                "JobName.$"       = "States.Format('ava-sched-{}-{}', States.ArrayGetItem(States.StringSplit(States.ArrayGetItem(States.StringSplit($.model, '.'), 2), ':'), 0), States.ArrayGetItem(States.StringSplit($.stamp, 'T'), 0))"
                "RoleArn.$"       = "$.roleArn"
                "ApplicationType" = "ModelEvaluation"
                # SAME EXPRESSION AS THE NAME, deliberately: per-model (which is the fix)
                # and still deterministic, so a Step Functions retry recomputes an identical
                # token and cannot double-bill.
                "ClientRequestToken.$" = "States.Format('ava-sched-{}-{}', States.ArrayGetItem(States.StringSplit(States.ArrayGetItem(States.StringSplit($.model, '.'), 2), ':'), 0), States.ArrayGetItem(States.StringSplit($.stamp, 'T'), 0))"
                "InferenceConfig" = {
                  "Models" = [{
                    "BedrockModel" = { "ModelIdentifier.$" = "$.model" }
                  }]
                }
                "OutputDataConfig" = { "S3Uri.$" = "$.output" }
                "EvaluationConfig" = {
                  "Automated" = {
                    "DatasetMetricConfigs" = [{
                      "TaskType" = "General"
                      "Dataset" = {
                        "Name"            = "ava-probe"
                        "DatasetLocation" = { "S3Uri.$" = "$.dataset" }
                      }
                      "MetricNames.$" = "$.metricNames"
                    }]
                    # NOTE the shape: a list of {ModelIdentifier} DIRECTLY. It is NOT
                    # wrapped the way InferenceConfig.Models[].BedrockModel is -- the API
                    # is genuinely inconsistent between the two, and wrapping it here
                    # fails client-side with a ParamValidationError.
                    "EvaluatorModelConfig" = {
                      "BedrockEvaluatorModels" = [{ "ModelIdentifier.$" = "$.judge" }]
                    }
                  }
                }
              }
              ResultPath = "$.submitted"
              Retry = [{
                # Transient Bedrock Runtime unavailability is a real and observed failure
                # mode (one of the first 7 manual submissions hit it). Retrying the
                # CREATE is safe because ClientRequestToken makes it idempotent.
                ErrorEquals     = ["States.TaskFailed"]
                IntervalSeconds = 60
                MaxAttempts     = 3
                BackoffRate     = 2
              }]
              Catch = [{
                # A model that cannot be evaluated must not abort the other models'
                # probes: a missing point for one model is a gap in one series, while an
                # aborted Map is a gap in all of them.
                ErrorEquals = ["States.ALL"]
                ResultPath  = "$.error"
                Next        = "RecordFailure"
              }]
              Next = "Wait"
            }
            Wait = {
              Type = "Wait"
              # Measured: a 150-record 4-metric job takes on the order of tens of
              # minutes. Polling faster only burns GetEvaluationJob calls.
              Seconds = 300
              Next    = "Poll"
            }
            Poll = {
              Type       = "Task"
              Resource   = "arn:aws:states:::aws-sdk:bedrock:getEvaluationJob"
              Parameters = { "JobIdentifier.$" = "$.submitted.JobArn" }
              ResultPath = "$.status"
              Next       = "Terminal?"
            }
            "Terminal?" = {
              Type = "Choice"
              Choices = [
                {
                  Variable     = "$.status.Status"
                  StringEquals = "Completed"
                  Next         = "Done"
                },
                {
                  # Failed and Stopped are both terminal and both leave the series
                  # without a point. Recorded, not retried: a job that failed on its
                  # content will fail again, and retrying bills twice for the same gap.
                  Or = [
                    { Variable = "$.status.Status", StringEquals = "Failed" },
                    { Variable = "$.status.Status", StringEquals = "Stopped" },
                  ]
                  Next = "RecordFailure"
                },
              ]
              Default = "Wait"
            }
            Done = { Type = "Succeed" }
            RecordFailure = {
              Type = "Succeed"
              # Succeed, not Fail. A failed probe for one model is an expected outcome
              # that AVA surfaces as a missing/stale drift point; raising it as an
              # execution failure would make the schedule look broken when it worked.
              Comment = "Terminal non-success. The gap is visible in AVA as staleness."
            }
          }
        }
        End = true
      }
    }
  })
}

# -----------------------------------------------------------------------------
# The cadence
# -----------------------------------------------------------------------------

resource "aws_iam_role" "eval_scheduler" {
  count = local.eval_automation_configured ? 1 : 0

  name = "AVAGovernEvalSchedulerRole"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
  tags = local.eval_tags
}

resource "aws_iam_role_policy" "eval_scheduler" {
  count = local.eval_automation_configured ? 1 : 0

  name = "AVAGovernEvalSchedulerStart"
  role = aws_iam_role.eval_scheduler[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      # Exactly one action on exactly one state machine. The scheduler's whole job is to
      # start this machine; anything more is reach it does not need.
      Effect   = "Allow"
      Action   = "states:StartExecution"
      Resource = aws_sfn_state_machine.model_eval_probe[0].arn
    }]
  })
}

resource "aws_scheduler_schedule" "model_eval_probe" {
  count = local.eval_automation_configured ? 1 : 0

  name = "ava-govern-model-eval-probe"
  # DISABLED unless explicitly enabled. Every firing spends real money on inference, and
  # Bedrock has no dry run -- the evaluation IS the cost. Creating this enabled would
  # mean a `terraform apply` silently started billing on a weekly cadence.
  state                        = var.eval_automation_enabled ? "ENABLED" : "DISABLED"
  schedule_expression          = var.eval_automation_cron
  schedule_expression_timezone = "UTC"
  description = join(" ", [
    "Recurring Bedrock evaluation probe for AVA Govern drift detection.",
    "Each firing bills inference per dataset record per model, plus the judge once per",
    # Not "Disabled by default": that read as a claim about CURRENT state, and the live
    # schedule carried that sentence while its State was ENABLED and four days from its
    # first billing firing. Here the state comes from `var.eval_automation_enabled`, so the
    # only honest thing a fixed description can say is which field to trust.
    "metric. State is set by var.eval_automation_enabled; the schedule's own State field",
    "is authoritative for whether it fires."
  ])

  flexible_time_window {
    # A governance probe has no deadline. A 60-minute window lets AWS smooth the load and
    # costs nothing, since nothing downstream waits on a particular minute.
    mode                      = "FLEXIBLE"
    maximum_window_in_minutes = 60
  }

  target {
    arn      = aws_sfn_state_machine.model_eval_probe[0].arn
    role_arn = aws_iam_role.eval_scheduler[0].arn

    # The stamp makes each cycle a distinct job name, so a weekly run adds a point to the
    # series instead of colliding with last week's name.
    input = jsonencode({
      models      = var.eval_probe_models
      dataset     = var.eval_probe_dataset_s3_uri
      output      = var.eval_output_s3_uri
      roleArn     = var.eval_service_role_arn
      judge = var.eval_probe_judge
      # PREFIXED AT THE BEDROCK BOUNDARY. `var.eval_probe_metrics` holds the BARE names,
      # which is this project's internal representation (see the variable's own
      # description, and `GOVERN_EVAL_PROBE_METRICS` in core/config.py). But this payload is
      # consumed by the ASL and handed straight to `bedrock:CreateEvaluationJob`, which
      # accepts ONLY `Builtin.`-prefixed names.
      #
      # Sending the bare form here is the defect found on 2026-11-12, four days before the
      # cadence's first firing: Bedrock would have raised a ValidationException inside the
      # Submit task for every model, the Catch arm would have reported SUCCEEDED, and the
      # run would have created ZERO jobs. The Python provisioner had the identical bug and
      # is fixed the same way (`BEDROCK_METRICS` in scripts/create-eval-automation.py).
      metricNames = [for m in var.eval_probe_metrics : "Builtin.${m}"]
      stamp       = "<aws.scheduler.scheduled-time>"
    })

    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 3600
    }
  }
}

output "model_eval_automation" {
  value = local.eval_automation_configured ? {
    state_machine_arn = aws_sfn_state_machine.model_eval_probe[0].arn
    schedule_name     = aws_scheduler_schedule.model_eval_probe[0].name
    schedule_state    = aws_scheduler_schedule.model_eval_probe[0].state
    cron              = var.eval_automation_cron
    models            = var.eval_probe_models
    judge             = var.eval_probe_judge
    log_group         = aws_cloudwatch_log_group.eval_state_machine[0].name
  } : null
  description = <<-EOT
    Null when the automation is unconfigured (dataset, output or service-role ARN unset),
    which is the default. A null here means no cadence exists -- not that it exists and
    is idle.
  EOT
}

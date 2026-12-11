# ============================================================================
# ECS Cluster
# ============================================================================

resource "aws_ecs_cluster" "main" {
  name = "${var.name_prefix}-cluster"

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-cluster"
  })
}

# ============================================================================
# CloudWatch Log Group
# ============================================================================

resource "aws_cloudwatch_log_group" "ecs" {
  name              = "/ecs/${var.name_prefix}"
  retention_in_days = 7

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-logs"
  })
}

# ============================================================================
# IAM Roles
# ============================================================================

# ECS Task Execution Role (for pulling images, writing logs)
resource "aws_iam_role" "ecs_task_execution" {
  name = "${var.name_prefix}-ecs-task-execution-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "ecs-tasks.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "ecs_task_execution" {
  role       = aws_iam_role.ecs_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# ECS Task Role (for application permissions)
resource "aws_iam_role" "ecs_task" {
  name = "${var.name_prefix}-ecs-task-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "ecs-tasks.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = var.tags
}

# Policy for DynamoDB access
resource "aws_iam_role_policy" "ecs_task_dynamodb" {
  name = "dynamodb-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:DescribeTable"
        ]
        # All control-plane tables share the name_prefix, so a single prefixed
        # wildcard covers them (and any table added later, e.g. evaluations).
        # This also keeps the inline policy under IAM's 10 KB size ceiling —
        # the prior explicit per-table list had reached that limit.
        Resource = [
          "arn:aws:dynamodb:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:table/${var.name_prefix}-*",
          "arn:aws:dynamodb:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:table/${var.name_prefix}-*/index/*"
        ]
      },
      {
        # The wildcard above would otherwise include the Terraform state-lock
        # table — an invariant the old enumerated list deliberately kept: the
        # application must never be able to touch IaC state resources.
        Effect = "Deny"
        Action = "dynamodb:*"
        Resource = [
          "arn:aws:dynamodb:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:table/${var.name_prefix}-tf-lock",
          "arn:aws:dynamodb:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:table/${var.name_prefix}-tf-lock/index/*"
        ]
      }
    ]
  })
}

# Policy for Security Agent existence detection.
# The aws-security frontier agent's deploy route auto-detects whether an
# AWS::SecurityAgent::Application already exists in the account before
# zipping the IaC. Without these permissions the singleton-aware logic
# falls back to user-supplied parameters and re-creates the singleton
# resource, which then fails CFN/Terraform with "Application already exists".
resource "aws_iam_role_policy" "ecs_task_security_agent_detect" {
  name = "security-agent-detect"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          # Cloud Control API uses cloudformation:* under the hood; both
          # action namespaces must be allowed for the SDK call to succeed.
          "cloudformation:ListResources",
          "cloudformation:GetResource",
          "cloudcontrol:ListResources",
          "cloudcontrol:GetResource",
          "securityagent:GetApplication",
          "securityagent:ListApplications"
        ]
        Resource = "*"
      }
    ]
  })
}

# Policy for S3 access
resource "aws_iam_role_policy" "ecs_task_s3" {
  name = "s3-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:ListBucket",
          "s3:CreateBucket"
        ]
        Resource = [
          var.project_archives_bucket_arn,
          "${var.project_archives_bucket_arn}/*",
          var.frontend_bucket_arn,
          "${var.frontend_bucket_arn}/*",
          var.service_approval_bucket_arn,
          "${var.service_approval_bucket_arn}/*",
          "arn:aws:s3:::fsi-*",
          "arn:aws:s3:::fsi-*/*",
          "arn:aws:s3:::ava-*",
          "arn:aws:s3:::ava-*/*"
        ]
      }
    ]
  })
}

# Policy for Step Functions access
# Service-approval Path B: backend's create_run calls
# bedrock-agentcore:InvokeAgentRuntime against the v2 module's runtime.
# Scoped to runtimes under this account so the backend can't accidentally
# invoke arbitrary AgentCore runtimes elsewhere.
resource "aws_iam_role_policy" "ecs_task_agentcore_invoke" {
  name = "service-approval-agentcore-invoke"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "bedrock-agentcore:InvokeAgentRuntime",
      ]
      # Wildcard on runtime-id segment because AgentCore appends a random
      # suffix at create-time. We can't pin to a specific runtime ARN at
      # IaC-generation time without circular dependency on the v2 module.
      Resource = "arn:aws:bedrock-agentcore:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:runtime/*"
    }]
  })
}

# Evaluation module: the LLM-as-judge calls bedrock:Converse directly, and
# agents under test may run with a Bedrock Guardrail attached (guardrails-on
# vs -off A/B). Model access is account-wide foundation models + inference
# profiles; guardrails are scoped to this account.
# Managed (not inline) policy: the ecs_task role's inline policies sit near
# IAM's 10,240-byte aggregate limit — adding this inline tipped the role over
# and broke a later PutRolePolicy. Managed policies have their own quota.
resource "aws_iam_policy" "ecs_task_evaluation_judge" {
  name = "${var.name_prefix}-evaluation-judge-bedrock"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
          "bedrock:Converse",
          "bedrock:ConverseStream",
        ]
        Resource = [
          "arn:aws:bedrock:*::foundation-model/*",
          "arn:aws:bedrock:*:${data.aws_caller_identity.current.account_id}:inference-profile/*",
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["bedrock:ApplyGuardrail"]
        Resource = "arn:aws:bedrock:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:guardrail/*"
      },
    ]
  })
}

# Capabilities → Knowledge → Context: the backend needs to create graph
# resources (CreateContextGraph, CreateConnection), read them for the UI
# (SearchContextGraph, TraverseContextGraph, AgenticRetrieve, ListChangeSets,
# UpdateChangeSet), create/delete the backing IAM roles the service assumes
# (iam:* scoped to ava-context-* role names), and tag the resources.
# Managed policy for the same reason the judge policy is managed — keeps
# the ecs_task inline aggregate below IAM's 10,240-byte ceiling.
resource "aws_iam_policy" "ecs_task_knowledge_context" {
  name = "${var.name_prefix}-knowledge-context"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Preview-mode wildcard. Early guesses at action names
        # ("context:CreateContextGraph", "context:ListChangeSets", ...) were
        # all wrong — the real IAM actions use the underlying resource names
        # ("context:CreateAgentContext", "context:CreateCurationProposal",
        # ...) which are not yet documented publicly. Until AWS publishes the
        # Context action reference, use wildcards; tighten once names are
        # verified via a deny-logs trace.
        Sid      = "ContextService"
        Effect   = "Allow"
        Action   = ["context:*"]
        Resource = "*"
      },
      {
        Sid      = "ContextMcp"
        Effect   = "Allow"
        Action   = ["context-mcp:*"]
        Resource = "*"
      },
      {
        # Provisioner creates two managed roles per Context graph and tears
        # them down on delete. Scoped by name prefix so this role cannot
        # reshape unrelated IAM principals.
        Sid    = "ContextIamProvisioning"
        Effect = "Allow"
        Action = [
          "iam:CreateRole",
          "iam:DeleteRole",
          "iam:GetRole",
          "iam:ListRolePolicies",
          "iam:PutRolePolicy",
          "iam:DeleteRolePolicy",
          "iam:TagRole",
        ]
        Resource = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/ava-context-*"
      },
      {
        Sid      = "ContextPassSourceRoles"
        Effect   = "Allow"
        Action   = ["iam:PassRole"]
        Resource = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/ava-context-*"
        Condition = {
          StringEquals = {
            "iam:PassedToService" = [
              "context.amazonaws.com",
              "glue.amazonaws.com",
              "bedrock.amazonaws.com",
              "bedrock-agentcore.amazonaws.com",
            ]
          }
        }
      },
      {
        # Context provisioner also creates an AgentCore Gateway + target per
        # graph so AVA-deployed agents can bind Search/Traverse without direct
        # context:* IAM. Reuses the gateway shape the KB / Data-Lake
        # provisioners already have; the ListGateways page is required by
        # the ``already exists`` idempotency branch.
        Sid    = "ContextAgentCoreGateway"
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:CreateGateway",
          "bedrock-agentcore:DeleteGateway",
          "bedrock-agentcore:GetGateway",
          "bedrock-agentcore:ListGateways",
          "bedrock-agentcore:CreateGatewayTarget",
          "bedrock-agentcore:DeleteGatewayTarget",
          "bedrock-agentcore:GetGatewayTarget",
          "bedrock-agentcore:ListGatewayTargets",
        ]
        Resource = "*"
      },
      {
        # Context's internal validation of CreateConnection probes the catalog
        # on behalf of the caller (not the data-access role). On strict Lake
        # Formation accounts, it also walks LF to confirm the caller can
        # delegate access. Without these reads the service returns a 403
        # "Not authorized to read the Glue Data Catalog data source."
        # Debug-derived against the reference account (2026-11-19). The account id was
        # here until 2026-11-29 and is removed: a 12-digit id in a committed comment is
        # the standing no-account-ids rule, and the date plus the method are what this
        # comment is actually for.
        Sid    = "ContextGlueAndLFReadsForCallerValidation"
        Effect = "Allow"
        Action = [
          "glue:GetCatalog",
          "glue:GetCatalogs",
          "glue:GetPartitions",
          "lakeformation:GetDataAccess",
          "lakeformation:GetTemporaryGlueTableCredentials",
          "lakeformation:ListPermissions",
          "lakeformation:ListResources",
          "lakeformation:GetResourceLFTags",
        ]
        Resource = "*"
      },
      {
        # Account-level Context ingestion opt-in. Required so the Context
        # provisioner can call Glue's PutCatalogDiscovery(OPTED_IN) during
        # a Context registration. GetCatalogDiscovery lets the UI show the
        # current state. Returns AccessDenied until AWS enables the account
        # for Context ingestion server-side (preview gating).
        Sid    = "GlueCatalogDiscoveryOptIn"
        Effect = "Allow"
        Action = [
          "glue:PutCatalogDiscovery",
          "glue:GetCatalogDiscovery",
        ]
        Resource = "*"
      },
    ]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_task_knowledge_context" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.ecs_task_knowledge_context.arn
}

resource "aws_iam_role_policy_attachment" "ecs_task_evaluation_judge" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.ecs_task_evaluation_judge.arn
}

# Harness — control plane + data plane. Backend's /api/v1/harness routes wrap
# these actions. iam:PassRole is required so CreateHarness can attach the
# harness_execution_role. bedrock:ListFoundationModels powers the dynamic
# model dropdown in the Create wizard.
#
# NOTE: This is a *customer-managed policy* (attached via
# aws_iam_role_policy_attachment) rather than an inline policy. The role
# already has ~9.5 KB of inline policies and IAM caps role-inline policy
# aggregate at 10240 bytes. Managed policies have a per-policy 6 KB cap that
# does NOT count against the role's inline budget. See LimitExceeded
# regression 2026-08-07.
resource "aws_iam_policy" "ecs_task_harness" {
  name        = "${var.name_prefix}-harness-control-and-data"
  description = "Bedrock AgentCore Harness CRUD + invoke + iam:PassRole for the AVA backend task role."
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "HarnessControlPlane"
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:CreateHarness",
          "bedrock-agentcore:GetHarness",
          "bedrock-agentcore:UpdateHarness",
          "bedrock-agentcore:DeleteHarness",
          "bedrock-agentcore:ListHarnesses",
          "bedrock-agentcore:ListHarnessVersions",
          "bedrock-agentcore:CreateHarnessEndpoint",
          "bedrock-agentcore:GetHarnessEndpoint",
          "bedrock-agentcore:UpdateHarnessEndpoint",
          "bedrock-agentcore:DeleteHarnessEndpoint",
          "bedrock-agentcore:ListHarnessEndpoints",
          # Docs: harness APIs also require the AgentRuntime action of the
          # same shape (harness is a managed abstraction over runtime).
          "bedrock-agentcore:CreateAgentRuntime",
          "bedrock-agentcore:UpdateAgentRuntime",
          "bedrock-agentcore:DeleteAgentRuntime",
          "bedrock-agentcore:CreateMemory",
          "bedrock-agentcore:UpdateMemory",
          "bedrock-agentcore:DeleteMemory",
        ]
        Resource = "*"
      },
      {
        Sid    = "HarnessDataPlane"
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:InvokeHarness",
          "bedrock-agentcore:InvokeAgentRuntime",
          "bedrock-agentcore:InvokeAgentRuntimeCommand",
        ]
        Resource = "arn:aws:bedrock-agentcore:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:harness/*"
      },
      {
        Sid      = "HarnessPassRole"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = var.harness_execution_role_arn != "" ? var.harness_execution_role_arn : "*"
        Condition = {
          StringEquals = { "iam:PassedToService" = "bedrock-agentcore.amazonaws.com" }
        }
      },
      {
        Sid      = "HarnessListFoundationModels"
        Effect   = "Allow"
        Action   = ["bedrock:ListFoundationModels"]
        Resource = "*"
      },
    ]
  })

  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "ecs_task_harness" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.ecs_task_harness.arn
}

# Cognito IdP read-only — used by the Identity page's "system" provider row
# (Secure > Identity). Reads pool metadata, hosted UI domain, and groups.
# Same rationale as ecs_task_harness — customer-managed policy so it doesn't
# count against the role's 10KB inline-policy budget.
resource "aws_iam_policy" "ecs_task_cognito_idp" {
  name        = "${var.name_prefix}-cognito-idp-read"
  description = "Read-only Cognito IdP access for the Identity page's system provider row."
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "CognitoIdpRead"
      Effect = "Allow"
      Action = [
        "cognito-idp:DescribeUserPool",
        "cognito-idp:DescribeUserPoolDomain",
        "cognito-idp:ListGroups",
        "cognito-idp:ListUserPoolClients",
      ]
      # Scoped to the pool ARN pattern in this account/region.
      Resource = "arn:aws:cognito-idp:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:userpool/*"
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "ecs_task_cognito_idp" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.ecs_task_cognito_idp.arn
}

# AWS Agent Registry (control + data plane) — used by the Build > Registry
# module. Control-plane wraps Create/Get/List/Update/Delete for registries +
# records + approval workflows; data-plane covers Search / GetRecordDetails
# for discovery. Customer-managed policy (not inline) so it doesn't consume
# the ECS task role's 10 KB inline-policy quota.
resource "aws_iam_policy" "ecs_task_agent_registry" {
  name        = "${var.name_prefix}-agent-registry"
  description = "AWS Agent Registry access — control plane (registries + records + approval) plus data plane (search + discovery)."
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AgentRegistryControl"
        Effect = "Allow"
        Action = [
          # Registry lifecycle — one registry per environment; kept broad
          # because backend bootstrap may need to create the registry the
          # first time it starts if AGENT_REGISTRY_ID env is empty.
          "agent-registry:CreateRegistry",
          "agent-registry:GetRegistry",
          "agent-registry:ListRegistries",
          "agent-registry:UpdateRegistry",
          "agent-registry:DeleteRegistry",
          # Registry records — CRUD, approval workflow, and tag ops for
          # governance surfaces.
          "agent-registry:CreateRegistryRecord",
          "agent-registry:GetRegistryRecord",
          "agent-registry:ListRegistryRecords",
          "agent-registry:UpdateRegistryRecord",
          "agent-registry:DeleteRegistryRecord",
          "agent-registry:SubmitRegistryRecordForApproval",
          "agent-registry:UpdateRegistryRecordStatus",
          "agent-registry:ListTagsForResource",
          "agent-registry:TagResource",
          "agent-registry:UntagResource",
          # Data plane — search + fetch record details for the Discovery UX.
          "agent-registry:SearchRegistry",
          "agent-registry:GetRegistryRecords",
        ]
        # Scoped to registries owned by this account. Registry ARN pattern:
        #   arn:aws:agent-registry:<region>:<account>:registry/<id>
        Resource = "arn:aws:agent-registry:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:registry/*"
      },
    ]
  })
  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "ecs_task_agent_registry" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.ecs_task_agent_registry.arn
}

# Policy for CloudWatch Logs access (CodeBuild logs + AgentCore runtime logs)
resource "aws_iam_role_policy" "ecs_task_logs" {
  name = "codebuild-logs-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "logs:GetLogEvents",
          "logs:DescribeLogStreams"
        ]
        Resource = "arn:aws:logs:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:log-group:/aws/codebuild/*"
      },
      {
        Effect = "Allow"
        Action = [
          "logs:FilterLogEvents",
          "logs:GetLogEvents",
          "logs:DescribeLogStreams",
        ]
        Resource = [
          "arn:aws:logs:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:log-group:/aws/bedrock-agentcore/*",
          "arn:aws:logs:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:log-group:/aws/bedrock-agentcore/*:log-stream:*",
          "arn:aws:logs:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:log-group:/aws/vendedlogs/bedrock-agentcore/*",
          "arn:aws:logs:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:log-group:/aws/vendedlogs/bedrock-agentcore/*:log-stream:*",
        ]
      }
    ]
  })
}

# Policy for Advanced Prompt Optimization (Bedrock AdvPO jobs + model discovery).
# S3 access to the AdvPO bucket is already covered by the ava-* wildcard in
# the s3-access policy above. These actions are not resource-scopable, so "*".
resource "aws_iam_role_policy" "ecs_task_advpo" {
  name = "advpo-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "bedrock:CreateAdvancedPromptOptimizationJob",
          "bedrock:GetAdvancedPromptOptimizationJob",
          "bedrock:ListAdvancedPromptOptimizationJobs",
          "bedrock:StopAdvancedPromptOptimizationJob",
          "bedrock:DeleteAdvancedPromptOptimizationJob",
          "bedrock:BatchDeleteAdvancedPromptOptimizationJob",
          "bedrock:ListFoundationModels",
          "bedrock:ListInferenceProfiles",
          "bedrock:GetInferenceProfile"
        ]
        Resource = "*"
      },
      {
        # The AdvPO job runs under this task role (no separate execution role is
        # passed), so it must be able to invoke the target models — including
        # cross-region inference profiles (e.g. us.anthropic.claude-*), which
        # require invoke on both the profile and the underlying foundation models.
        Effect = "Allow"
        Action = [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream"
        ]
        Resource = [
          "arn:aws:bedrock:*::foundation-model/*",
          "arn:aws:bedrock:*:${data.aws_caller_identity.current.account_id}:inference-profile/*",
          "arn:aws:bedrock:*:${data.aws_caller_identity.current.account_id}:application-inference-profile/*"
        ]
      }
    ]
  })
}

# Policy for Bedrock Guardrails and CloudWatch Metrics
resource "aws_iam_role_policy" "ecs_task_bedrock_guardrails" {
  name = "bedrock-guardrails-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "bedrock:CreateGuardrail",
          "bedrock:UpdateGuardrail",
          "bedrock:DeleteGuardrail",
          "bedrock:GetGuardrail",
          "bedrock:ListGuardrails",
          "bedrock:CreateGuardrailVersion"
        ]
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "cloudwatch:GetMetricData",
          "cloudwatch:ListMetrics",
          "cloudwatch:GetMetricStatistics"
        ]
        Resource = "*"
      }
    ]
  })
}

# ============================================================================
# Security Groups
# ============================================================================

resource "aws_security_group" "ecs_tasks" {
  name_prefix = "${var.name_prefix}-ecs-tasks-"
  description = "Security group for ECS tasks"
  vpc_id      = var.vpc_id

  ingress {
    from_port       = 8000
    to_port         = 8000
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
    description     = "Allow traffic from ALB"
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
    description = "Allow all outbound traffic"
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-ecs-tasks-sg"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_security_group" "alb" {
  name_prefix = "${var.name_prefix}-alb-"
  description = "Security group for Application Load Balancer"
  vpc_id      = var.vpc_id

  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
    description = "Allow HTTP traffic"
  }

  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
    description = "Allow HTTPS traffic"
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
    description = "Allow all outbound traffic"
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-alb-sg"
  })

  lifecycle {
    create_before_destroy = true
  }
}

# ============================================================================
# Application Load Balancer
# ============================================================================

resource "aws_lb" "main" {
  name               = "${var.name_prefix}-alb"
  internal           = true
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = var.public_subnet_ids

  enable_deletion_protection = false
  enable_http2               = true

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-alb"
  })
}

resource "aws_lb_target_group" "main" {
  name        = "${var.name_prefix}-tg"
  port        = 8000
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip"

  health_check {
    enabled             = true
    healthy_threshold   = 2
    unhealthy_threshold = 3
    timeout             = 5
    interval            = 30
    path                = "/health"
    matcher             = "200"
  }

  deregistration_delay = 30

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-tg"
  })
}

resource "aws_lb_listener" "main" {
  load_balancer_arn = aws_lb.main.arn
  port              = "80"
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.main.arn
  }
}

# ============================================================================
# ECS Task Definition
# ============================================================================

resource "aws_ecs_task_definition" "main" {
  family                   = "${var.name_prefix}-task"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([
    {
      name      = "backend"
      image     = var.container_image
      essential = true

      portMappings = [
        {
          containerPort = 8000
          protocol      = "tcp"
        }
      ]

      environment = [
        {
          name  = "ENVIRONMENT"
          value = var.environment
        },
        {
          name  = "ROOT_PATH"
          value = "/${var.environment}"
        },
        {
          name  = "TEMPLATES_PATH"
          value = "/app/templates"
        },
        {
          name  = "REFERENCE_IMPLEMENTATIONS_DIR"
          value = "/app/reference_implementations"
        },
        {
          name  = "APPLICATION_CATALOG_TABLE"
          value = var.application_catalog_table_name
        },
        {
          name  = "DEPLOYMENT_METADATA_TABLE"
          value = var.deployment_metadata_table_name
        },
        {
          name  = "PROJECT_ARCHIVES_BUCKET"
          value = var.project_archives_bucket_name
        },
        {
          name  = "ADVPO_BUCKET"
          value = var.advpo_bucket_name
        },
        {
          name  = "FRONTEND_BUCKET"
          value = var.frontend_bucket_name
        },
        {
          name  = "DEPLOYMENTS_TABLE_NAME"
          value = var.deployments_table_name
        },
        {
          name  = "EVALUATIONS_TABLE_NAME"
          value = var.evaluations_table_name
        },
        {
          name  = "GUARDRAILS_TABLE_NAME"
          value = var.guardrails_table_name
        },
        {
          name  = "POLICIES_TABLE_NAME"
          value = var.policies_table_name
        },
        {
          name  = "POLICY_ENGINE_ID"
          value = var.policy_engine_id
        },
        {
          name  = "GATEWAY_ARN"
          value = var.policy_gateway_arn
        },
        {
          name  = "PRIORITIZATION_TABLE_NAME"
          value = var.prioritization_table_name
        },
        {
          name  = "MATURITY_TABLE_NAME"
          value = var.maturity_table_name
        },
        {
          name  = "BUSINESS_CASES_TABLE_NAME"
          value = var.business_cases_table_name
        },
        {
          name  = "KNOWLEDGE_TABLE_NAME"
          value = var.knowledge_table_name
        },
        {
          name  = "DATALAKE_MCP_IMAGE_URI"
          value = var.datalake_mcp_image_uri
        },
        {
          name  = "KB_MCP_IMAGE_URI"
          value = var.kb_mcp_image_uri
        },
        {
          name  = "OPERATING_MODEL_TABLE_NAME"
          value = var.operating_model_table_name
        },
        {
          name  = "ORGANIZATION_DESIGN_TABLE_NAME"
          value = var.organization_design_table_name
        },
        {
          name  = "STATE_MACHINE_ARN"
          value = var.state_machine_arn
        },
        {
          name  = "FRONTIER_AGENTS_STATE_MACHINE_ARN"
          value = var.frontier_agents_state_machine_arn
        },
        {
          name  = "FRONTIER_AGENTS_FEDERATION_ROLE_ARN"
          value = var.frontier_agents_federation_role_arn
        },
        {
          # AgentCore Harness execution role — backend passes this on CreateHarness
          # so users never have to hand-roll the IAM policy. See modules/harness_execution_role.
          name  = "HARNESS_EXECUTION_ROLE_ARN"
          value = var.harness_execution_role_arn
        },
        {
          # MCP Servers registry (Build > MCP Servers page)
          name  = "MCP_SERVERS_TABLE_NAME"
          value = var.mcp_servers_table_name
        },
        {
          # A2A Agents registry (Build > A2A Agents page)
          name  = "A2A_AGENTS_TABLE_NAME"
          value = var.a2a_agents_table_name
        },
        {
          # Identity Providers registry (Secure > Identity page)
          name  = "IDENTITY_PROVIDERS_TABLE_NAME"
          value = var.identity_providers_table_name
        },
        {
          # Approval Policies (Secure > Approval Policies page)
          name  = "APPROVAL_POLICIES_TABLE_NAME"
          value = var.approval_policies_table_name
        },
        {
          # Approval Requests / Queue (Operate > Approval Queue page)
          name  = "APPROVAL_REQUESTS_TABLE_NAME"
          value = var.approval_requests_table_name
        },
        {
          # AWS Agent Registry — primary AVA registry ID + ARN for the
          # backend's `agent-registry-control` API wrappers. The registry
          # itself is provisioned via one-off create-registry (no TF resource
          # yet in the aws provider as of boto3 1.43.67). Empty defaults are
          # OK — backend bootstrap will create the registry on first startup
          # if AGENT_REGISTRY_ID is blank.
          name  = "AGENT_REGISTRY_ID"
          value = var.agent_registry_id
        },
        {
          name  = "AGENT_REGISTRY_ARN"
          value = var.agent_registry_arn
        },
        {
          name  = "AGENT_REGISTRY_NAME"
          value = var.agent_registry_name
        },
        {
          name  = "AWS_DEFAULT_REGION"
          value = data.aws_region.current.name
        },
        {
          # Backend settings.AWS_REGION (Pydantic) reads this env var and uses it
          # as the default deployment region. Without it the setting falls back to
          # its hardcoded "us-east-1", so use-case CodeBuild deploys init the S3
          # tf-state backend in the wrong region and fail with a 301 redirect.
          name  = "AWS_REGION"
          value = data.aws_region.current.name
        },
        {
          name  = "CONTROL_PLANE_VPC_ID"
          value = var.vpc_id
        },
        {
          name  = "APP_FACTORY_TABLE_NAME"
          value = var.app_factory_table_name
        },
        {
          name  = "CORS_ORIGINS"
          value = jsonencode(var.cors_origins)
        },
        {
          name  = "SERVICE_APPROVAL_TABLE_NAME"
          value = var.service_approval_table_name
        },
        {
          name  = "SERVICE_APPROVAL_BUCKET"
          value = var.service_approval_bucket
        },
        # Service-Approval Path B (post-Phase B decommission): backend
        # invokes AgentCore directly. SFN/Fargate envs are gone.
        {
          name  = "SERVICE_APPROVAL_AGENT_RUNTIME_ARN"
          value = var.service_approval_agent_runtime_arn
        },
        # Cognito + auth env vars. Without these the backend's _extract_role
        # cannot decode JWTs and falls into a dev-mode bypass that returns
        # Role.ADMIN for every user — every viewer gets deploy permission.
        # Discovered the hard way on the golden redeploy. Required for any
        # stamp where the UI runs against a real Cognito user pool.
        {
          name  = "USE_DEV_AUTH"
          value = "false"
        },
        {
          name  = "COGNITO_USER_POOL_ID"
          value = var.cognito_user_pool_id
        },
        {
          name  = "COGNITO_CLIENT_ID"
          value = var.cognito_user_pool_client_id
        },
        {
          name  = "COGNITO_REGION"
          value = data.aws_region.current.name
        },
        # FSI Foundry SSO — HMAC secret shared with each FSI app's CloudFront
        # Function. Backend uses it to sign handoff tokens AFTER real Cognito
        # RS256 verification of the caller's id_token succeeds.
        {
          name  = "FSI_APP_SIGNING_SECRET"
          value = var.fsi_app_signing_secret
        }
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.ecs.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "ecs"
        }
      }

      healthCheck = {
        command     = ["CMD-SHELL", "curl -f http://localhost:8000/health || exit 1"]
        interval    = 30
        timeout     = 5
        retries     = 3
        startPeriod = 60
      }
    }
  ])

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-task"
  })
}

# ============================================================================
# ECS Service
# ============================================================================

resource "aws_ecs_service" "main" {
  name            = "${var.name_prefix}-service"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.main.arn
  desired_count   = var.desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = var.public_subnet_ids
    security_groups  = [aws_security_group.ecs_tasks.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.main.arn
    container_name   = "backend"
    container_port   = 8000
  }

  deployment_maximum_percent         = 200
  deployment_minimum_healthy_percent = 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-service"
  })

  depends_on = [aws_lb_listener.main]
}

# ============================================================================
# Auto Scaling
# ============================================================================

resource "aws_appautoscaling_target" "ecs" {
  max_capacity       = var.max_capacity
  min_capacity       = var.min_capacity
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.main.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  service_namespace  = "ecs"
}

resource "aws_appautoscaling_policy" "ecs_cpu" {
  name               = "${var.name_prefix}-cpu-autoscaling"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.ecs.resource_id
  scalable_dimension = aws_appautoscaling_target.ecs.scalable_dimension
  service_namespace  = aws_appautoscaling_target.ecs.service_namespace

  target_tracking_scaling_policy_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
    target_value       = 70.0
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
  }
}

resource "aws_appautoscaling_policy" "ecs_memory" {
  name               = "${var.name_prefix}-memory-autoscaling"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.ecs.resource_id
  scalable_dimension = aws_appautoscaling_target.ecs.scalable_dimension
  service_namespace  = aws_appautoscaling_target.ecs.service_namespace

  target_tracking_scaling_policy_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageMemoryUtilization"
    }
    target_value       = 70.0
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
  }
}

# ============================================================================
# Data Sources
# ============================================================================

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

resource "aws_iam_role_policy" "ecs_task_sts" {
  name = "sts-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["sts:GetCallerIdentity"]
        Resource = "*"
      }
    ]
  })
}

# Step Functions — the backend (running as this task role) calls
# states:StartExecution directly to kick off the deployment pipeline
# (App Factory deploy, FSI Foundry / reference-impl deploy) and the
# frontier-agents pipeline, then polls execution status. Without this,
# any deploy fails with AccessDeniedException on StartExecution.
resource "aws_iam_role_policy" "ecs_task_step_functions" {
  name = "step-functions-start"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "states:StartExecution",
        ]
        Resource = compact([
          var.state_machine_arn,
          var.frontier_agents_state_machine_arn,
        ])
      },
      {
        Effect = "Allow"
        Action = [
          "states:DescribeExecution",
          "states:StopExecution",
        ]
        # Execution ARNs are :execution:<stateMachineName>:<executionName>,
        # so map the state-machine ARN to its execution ARN prefix + wildcard.
        Resource = compact([
          var.state_machine_arn != "" ? "${replace(var.state_machine_arn, ":stateMachine:", ":execution:")}:*" : "",
          var.frontier_agents_state_machine_arn != "" ? "${replace(var.frontier_agents_state_machine_arn, ":stateMachine:", ":execution:")}:*" : "",
        ])
      },
    ]
  })
}

# Policy for CodeCommit read access (backend lists seeded use case repos)
resource "aws_iam_role_policy" "ecs_task_codecommit" {
  name = "codecommit-read-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "codecommit:ListRepositories",
          "codecommit:GetRepository",
          "codecommit:ListBranches",
          "codecommit:GetBranch"
        ]
        Resource = "*"
      }
    ]
  })
}

# Policy for Bedrock AgentCore access (test deployment invocations)
resource "aws_iam_role_policy" "ecs_task_bedrock_agentcore" {
  name = "bedrock-agentcore-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:InvokeAgentRuntime",
          "bedrock-agentcore:GetAgentRuntime",
          "bedrock-agentcore:ListAgentRuntimes",
          # _provision_gateway repoints the runtime's GATEWAY_URL env var to the
          # dedicated per-use-case gateway after creating it.
          "bedrock-agentcore:UpdateAgentRuntime",
          # DeploymentService._tag_runtime_with_use_case writes the
          # `ava:use-case-id` tag that binds a deployed agent to its registered
          # use case. Without this grant the write fails and is swallowed as a
          # warning, so the agent stays indistinguishable from shadow AI.
          # ListTagsForResource is what the two Govern readers use to read it
          # back, and the backend records that it was previously DENIED for the
          # deployed principal.
          "bedrock-agentcore:TagResource",
          "bedrock-agentcore:ListTagsForResource"
        ]
        Resource = "*"
      }
    ]
  })
}

# Policy for AgentCore Policy Engine + Gateway control-plane CRUD.
# Backend's /policies route invokes bedrock-agentcore-control to manage
# Cedar policies on the platform policy engine.
resource "aws_iam_role_policy" "ecs_task_agentcore_policy" {
  name = "bedrock-agentcore-policy-crud"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:CreatePolicy",
          "bedrock-agentcore:GetPolicy",
          "bedrock-agentcore:ListPolicies",
          "bedrock-agentcore:UpdatePolicy",
          "bedrock-agentcore:DeletePolicy",
          "bedrock-agentcore:CreatePolicyEngine",
          "bedrock-agentcore:GetPolicyEngine",
          "bedrock-agentcore:ListPolicyEngines",
          "bedrock-agentcore:DeletePolicyEngine",
          "bedrock-agentcore:GetGateway",
          "bedrock-agentcore:ListGateways",
          # Required to attach/detach a policy engine to a gateway and to
          # switch ENFORCE/LOG_ONLY mode (backend calls UpdateGateway).
          "bedrock-agentcore:UpdateGateway",
          # Required by the "Add Gateway" flow (deployment_service._provision_gateway)
          # which creates a dedicated per-use-case gateway on demand.
          "bedrock-agentcore:CreateGateway",
          "bedrock-agentcore:DeleteGateway",
          "bedrock-agentcore:ListGatewayTargets",
          "bedrock-agentcore:GetGatewayTarget",
        ]
        Resource = "*"
      },
      {
        # AgentCore's UpdateGateway validates the gateway's execution role by
        # Passing it — the task role must be allowed to PassRole the gateway
        # role, or attach-gateway fails with iam:PassRole AccessDenied.
        Sid      = "PassGatewayRole"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = "arn:aws:iam::*:role/${var.name_prefix}-agentcore-gateway-role"
        Condition = {
          StringEquals = {
            "iam:PassedToService" = "bedrock-agentcore.amazonaws.com"
          }
        }
      }
    ]
  })
}

# Policy for Secrets Manager access (Langfuse project provisioning +
# LLM Gateway virtual-key lifecycle). DeleteSecret is required by the
# offboarding path in services/llm_gateway_provisioning.py -- when a
# use case is destroyed, the CP revokes the LiteLLM virtual key AND
# deletes the corresponding Secrets Manager secret so a redeploy mints
# fresh credentials instead of reusing a key that has been purged from
# LiteLLM's DB.
resource "aws_iam_role_policy" "ecs_task_secrets_manager" {
  name = "secrets-manager-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "secretsmanager:GetSecretValue",
          "secretsmanager:CreateSecret",
          "secretsmanager:PutSecretValue",
          "secretsmanager:DeleteSecret",
          "secretsmanager:TagResource"
        ]
        Resource = "*"
      }
    ]
  })
}

# Policy for the LLM Gateway routes — read/write the SSM-rendered
# litellm config.yaml, query the gateway's CloudWatch Logs for the Audit
# tab, and trigger an ECS rolling restart after a config edit.
resource "aws_iam_role_policy" "ecs_task_llm_gateway" {
  name = "llm-gateway-access"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "LlmGatewayConfigRW"
        Effect = "Allow"
        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:PutParameter",
        ]
        Resource = "arn:aws:ssm:*:*:parameter/llm-gateway/*"
      },
      {
        Sid    = "LlmGatewayLogInsights"
        Effect = "Allow"
        Action = [
          "logs:StartQuery",
          "logs:GetQueryResults",
          "logs:StopQuery",
          "logs:DescribeLogGroups",
        ]
        Resource = "*"
      },
      {
        Sid    = "LlmGatewayServiceRollout"
        Effect = "Allow"
        Action = [
          "ecs:DescribeServices",
          "ecs:UpdateService",
        ]
        Resource = "arn:aws:ecs:*:*:service/llm-gateway-*/*"
      },
    ]
  })
}

# Knowledge discovery + provisioning
resource "aws_iam_role_policy" "ecs_task_knowledge_discovery" {
  name = "knowledge-discovery"
  role = aws_iam_role.ecs_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "GlueReadAccess"
        Effect = "Allow"
        Action = [
          "glue:GetDatabases",
          "glue:GetDatabase",
          "glue:GetTables",
          "glue:GetTable",
        ]
        Resource = ["*"]
      },
      {
        Sid      = "AthenaListWorkgroups"
        Effect   = "Allow"
        Action   = ["athena:ListWorkGroups"]
        Resource = ["*"]
      },
      {
        Sid    = "BedrockKnowledgeBases"
        Effect = "Allow"
        Action = [
          "bedrock:ListKnowledgeBases",
          "bedrock:GetKnowledgeBase",
        ]
        Resource = ["*"]
      },
      {
        Sid    = "IAMForProvisioning"
        Effect = "Allow"
        Action = [
          "iam:CreateRole",
          "iam:DeleteRole",
          "iam:GetRole",
          "iam:PutRolePolicy",
          "iam:DeleteRolePolicy",
          "iam:PassRole",
        ]
        Resource = ["arn:aws:iam::*:role/ava-knowledge-*"]
      },
      {
        Sid    = "LakeFormationGrants"
        Effect = "Allow"
        Action = [
          "lakeformation:GrantPermissions",
          "lakeformation:RevokePermissions",
        ]
        Resource = ["*"]
      },
      {
        Sid    = "AgentCoreProvisioning"
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:*",
        ]
        Resource = ["*"]
      },
      {
        Sid      = "STSIdentity"
        Effect   = "Allow"
        Action   = ["sts:GetCallerIdentity"]
        Resource = ["*"]
      },
      {
        # Required when the Glue Data Catalog has SSE-KMS enabled with a CMK.
        # LakeFormation grant calls fail with "Insufficient encryption key
        # permissions for Glue API" without these. Scoped to glue + lakeformation
        # via kms:ViaService.
        Sid    = "GlueCatalogKMS"
        Effect = "Allow"
        Action = [
          "kms:Decrypt",
          "kms:GenerateDataKey",
          "kms:DescribeKey",
        ]
        Resource = ["*"]
        Condition = {
          StringEquals = {
            "kms:ViaService" = [
              "glue.${data.aws_region.current.name}.amazonaws.com",
              "lakeformation.${data.aws_region.current.name}.amazonaws.com",
            ]
          }
        }
      },
    ]
  })
}

# ─────────────────────────── Agent kill switch (HKMA R.4.3) ───────────────────────────
#
# The real per-agent kill switch attaches an inline Deny policy named
# AvaAgentKillSwitchDeny to ONE agent's execution role, which binds mid-session and
# stops that agent without touching any other. Disarm deletes the same inline policy.
#
# WHY THIS IS NOT `Resource = "*"`
# --------------------------------
# iam:PutRolePolicy is a privilege-escalation primitive: whoever holds it on a role can
# attach ANY document to that role, including AdministratorAccess. Granting it on
# `role/*` would let a compromised backend make every role in the account admin. So it
# is scoped by name to the three families that are actually agent execution roles, with
# an explicit Deny protecting this platform's own roles on top — a Deny cannot be
# overridden by any later Allow, so self-escalation stays blocked even if someone widens
# the Allow above.
#
# The residual risk is honest and inherent to the feature: the backend CAN attach an
# over-permissive document to an agent execution role. It cannot assume those roles
# (they trust bedrock-agentcore.amazonaws.com and bedrock.amazonaws.com, not this task
# role), so this is not a direct path to admin for the backend itself. IAM offers no
# condition key for the policy document or the inline policy NAME, so the write cannot
# be constrained to AvaAgentKillSwitchDeny at the IAM layer — that constraint lives in
# the service, and CloudTrail records every PutRolePolicy with the document.
#
# Role families, verified against the dev account rather than assumed:
#   AmazonBedrockAgentCoreSDKRuntime-*      AgentCore runtimes created by the SDK (12)
#   AgentCore-*                              CloudFormation application agent roles (6)
#   AmazonBedrockExecutionRoleForAgents_*    classic Bedrock agents (2)
# Knowledge-base and CodeBuild roles are deliberately NOT included: they are not agent
# execution roles and arming them would stop an ingestion job, not an agent.
resource "aws_iam_policy" "ecs_task_agent_killswitch" {
  name        = "${var.name_prefix}-agent-killswitch"
  description = "Attach/remove the AvaAgentKillSwitchDeny inline policy on agent execution roles only. Scoped away from all platform roles."
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "KillSwitchOnAgentExecutionRolesOnly"
        Effect = "Allow"
        Action = [
          "iam:PutRolePolicy",    # arm
          "iam:DeleteRolePolicy", # disarm
          "iam:ListRolePolicies", # read armed state
        ]
        Resource = [
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/AmazonBedrockAgentCoreSDKRuntime-*",
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/AgentCore-*",
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/AmazonBedrockExecutionRoleForAgents_*",
        ]
      },
      {
        # Defence in depth. An explicit Deny wins over every Allow, in this policy or
        # any other, so the backend can never write an inline policy onto its own role
        # or any other control-plane role even if the Allow above is later widened.
        Sid    = "NeverTheControlPlanesOwnRoles"
        Effect = "Deny"
        Action = [
          "iam:PutRolePolicy",
          "iam:DeleteRolePolicy",
          "iam:AttachRolePolicy",
          "iam:DetachRolePolicy",
        ]
        Resource = [
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${var.name_prefix}-*",
        ]
      },
      {
        # The armability probe simulates THIS task role against a representative agent
        # execution role, so the backend can tell an operator up front whether arming
        # would succeed instead of discovering it during an incident. Read-only.
        Sid      = "ProbeOwnArmability"
        Effect   = "Allow"
        Action   = ["iam:SimulatePrincipalPolicy"]
        Resource = aws_iam_role.ecs_task.arn
      },
    ]
  })
  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "ecs_task_agent_killswitch" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.ecs_task_agent_killswitch.arn
}

# ───────────────── Use-case tagging at deploy (HKMA Principle A.3) ─────────────────
#
# The deploy path writes the ava:use-case-id tag onto the runtime it just created, which
# is what makes an agent appear in the governed inventory instead of counting as shadow
# A.I. Without this grant the tag write fails and every newly deployed agent is
# un-inventoried - the backend logs it rather than failing the deploy, so the symptom is
# a silently growing not_in_inventory count.
resource "aws_iam_policy" "ecs_task_agent_tagging" {
  name        = "${var.name_prefix}-agent-tagging"
  description = "Write the ava:use-case-id governance tag onto agent resources at deploy time."
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "TagAgentResources"
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:TagResource",
          "bedrock-agentcore:UntagResource",
          "bedrock-agentcore:ListTagsForResource",
          "bedrock:TagResource",
          "bedrock:UntagResource",
          "bedrock:ListTagsForResource",
        ]
        Resource = "*"
      },
    ]
  })
  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "ecs_task_agent_tagging" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.ecs_task_agent_tagging.arn
}

# AVA Govern IAM Permissions

This document details the AWS IAM permissions required for AVA Govern to access live data from your AWS account.

## Overview

AVA Govern uses boto3's default credential chain. In production, attach an IAM role to your compute resource (ECS task, Lambda, EC2 instance). Locally, credentials come from your AWS CLI profile.

## Credential Resolution Order

1. Environment variables: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`
2. Shared credentials file: `~/.aws/credentials`
3. AWS config file: `~/.aws/config`
4. ECS container credentials (via `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`)
5. EC2 instance metadata (IAM role attached to instance)

## Canonical Source

The authoritative, deployable definition of this role is:

    platform/control_plane/infrastructure/iam/ava-govern-role.yaml

That CloudFormation template is the single source of truth. The tables below
describe it; if the two ever disagree, the template wins and this document is
the bug. Every action listed here was traced to a real boto3 call in
`backend/src/services/govern_*.py` or `backend/src/api/routes/govern_*.py`.

Deploy it with:

```bash
aws cloudformation deploy \
  --template-file platform/control_plane/infrastructure/iam/ava-govern-role.yaml \
  --stack-name ava-govern-role \
  --capabilities CAPABILITY_NAMED_IAM
```

## Required Permissions

The role carries **eleven inline policies plus one customer managed policy**
(verified 2026-10-26: eleven `AWS::IAM::Policy` resources plus
`AVAGovernWriteActions`, an `AWS::IAM::ManagedPolicy`). Each is gated by a stack
parameter, so you can decline a capability and AVA Govern will degrade honestly
rather than error (see "Behavior When a Permission Is Missing" below).

**With default parameters everything in this role is read, list, get, or
describe.** All eleven inline policies contain no create, update, delete, or put
action, and with default parameters AVA Govern does not write to a governed
account.

The managed policy, `AVAGovernWriteActions`, is the sole exception and is **off
by default** (`EnableWriteActions=false`, so the policy is not created at all).
It is **not** confined to AVA's own resources - it carries the HKMA R.4.3 kill
switch, which writes an inline policy onto agent execution roles in the governed
account. See "`EnableWriteActions`" below for exactly what it grants.

### Size budget - THE DEFAULT CONFIGURATION FITS, AS OF 2026-10-26

IAM caps the aggregate size of all **inline** policies on one role at **10,240
characters**, whitespace excluded. A customer managed policy gets its own
separate 6,144-character budget and does not count against that cap.

> **Measured and FIXED 2026-10-26. This was a deployment blocker and is not one now.**
> All eight capability `Enable*` parameters default to `'true'` (verified at
> `infrastructure/iam/ava-govern-role.yaml:149-204`), so a default `create-stack`
> renders every capability policy. The inline aggregate is now **7,594 characters
> against the 10,240 cap - under by 2,646**, across **ten** inline policies carrying
> 40 statements and 130 action strings. The eleventh,
> `AVAGovernSecurityServices`, is now an `AWS::IAM::ManagedPolicy` with its own budget.
>
> | | inline policies | statements | actions | characters | vs cap |
> |---|---|---|---|---|---|
> | As found | 11 | 59 | 221 | 11,877 | over by 1,637 |
> | After trimming never-called actions | 11 | 59 | 187 | 10,920 | over by 680 |
> | After converting one policy to managed | 10 | 40 | 130 | **7,594** | **under by 2,646** |
>
> **The role's effective permission set did not change** - 209 action strings granted,
> 187 without opting in to writes, 184 Govern reads granted, 49 denied, 3 never called,
> all identical before and after. The conversion moved where the characters live, not
> what the role can do.
>
> **Method, and these are now exact rendered figures rather than bounds.** The
> template is parsed, the capability conditions resolved at their declared
> defaults, `!Sub`/`!Ref`/`!If` rendered, pseudo parameters substituted at their
> real widths (`${AWS::AccountId}` is 12 characters, `${AWS::Partition}` is 3),
> each `PolicyDocument` serialised as minified JSON **including** its `Condition`
> blocks, and whitespace outside string literals removed - because
> `IAM/latest/UserGuide/reference_iam-quotas.html` states that IAM "doesn't count
> white space when calculating the size of a policy".
>
> The previous floor of "at least 11,865" published here was sound: the true
> pre-trim figure was **11,877**, and the 12-character gap is precisely the
> `Condition` blocks that the floor method excluded.
>
> **The trim recovered 957 characters where 1,637 were needed**, which is why
> removing unused grants could not close this on its own - and with everything
> still granted being called by something, there was nothing further to cut. That
> is what forced the structural fix. 34 granted-but-never-called actions were
> removed from the inline policies; see `infrastructure/iam/README.md` for the
> per-policy breakdown and for why a census of 37 never-called actions yielded
> only 34 safe inline removals.

Per-policy rendered sizes, largest first - this is where to look if you need to
cut. These are exact, not floors:

| Policy | Kind | Budget | Statements | Actions | Characters |
|---|---|---|---|---|---|
| `AVAGovernSecurityServices` | managed | 6,144 | 19 | 57 | 3,326 |
| `AVAGovernWriteActions` | managed | 6,144 | 15 | 22 | 2,750 |
| `AVAGovernDataGovernance` | inline | shared 10,240 | 10 | 30 | 1,946 |
| `AVAGovernOperations` | inline | shared 10,240 | 9 | 22 | 1,444 |
| `AVAGovernComplianceAudit` | inline | shared 10,240 | 5 | 14 | 983 |
| `AVAGovernBedrock` | inline | shared 10,240 | 6 | 13 | 826 |
| `AVAGovernCloudWatch` | inline | shared 10,240 | 3 | 15 | 608 |
| `AVAGovernCloudTrail` | inline | shared 10,240 | 2 | 8 | 452 |
| `AVAGovernAgentCore` | inline | shared 10,240 | 1 | 8 | 409 |
| `AVAGovernCostExplorer` | inline | shared 10,240 | 1 | 8 | 346 |
| `AVAGovernIAMRead` | inline | shared 10,240 | 1 | 9 | 295 |
| `AVAGovernFinOpsExtended` | inline | shared 10,240 | 2 | 3 | 285 |

Inline total **7,594 of 10,240**. Managed policies are measured individually, not
summed: 3,326 and 2,750 against 6,144 each. `AVAGovernWriteActions` is only created
when `EnableWriteActions=true`, but its cap applies whenever it IS created, which is
why it is measured here rather than skipped.

`AVAGovernSecurityServices` was nearly a third of the inline budget and holds ten
statements this document did not describe until 2026-10-26 (see
"`EnableSecurityServices`" below). It is the policy that was converted, and
converting it is what made the template deployable.

**The conversion was smaller than this section once implied.** An earlier revision
said there was "room for nine more conversions at most", framing the managed-policy
attachment quota as the constraint. Only **one** policy needed to move: the template
now attaches two managed policies against a default quota of 10. Do not convert
others to buy headroom - each one widens the blast radius for no measured benefit.

If you need to shed further inline characters, decline a capability you do not use;
`EnableDataGovernance=false` is now the largest single saving at 1,946. Do **not**
reach the limit by deleting actions the code calls: that converts a loud
`LimitExceeded` at deploy time into a panel that silently reads `live: false` in
front of a customer.

**Measure, never estimate.** An earlier revision of this table was an estimate
presented as a measurement, and it was wrong in the direction that matters. Two gates
in `backend/tests/test_govern_iam_action_inventory.py` now render and measure this in
CI, and both were verified able to fail before being relied on:
`test_the_inline_policy_aggregate_fits_and_does_not_grow` (under the 10,240 cap, under
the measured ceiling, and not far enough under it to leave a stale allowance) and
`test_no_managed_policy_exceeds_its_own_cap` (every managed policy under 6,144, which
matters precisely because the fix moved a policy into that budget).

### Writing a size claim into this document

`AVAGovernWriteActions` is a managed policy: it has its own 6,144-character
budget and costs the inline aggregate nothing. That part of the earlier note
still holds, and it is why closing a *write* gap is cheap while closing a *read*
gap is not. What changed is that the read policies have since grown past the cap
on their own.

### `EnableCostExplorer` - FinOps

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernCostExplorer` | `CostExplorerRead` | `ce:GetCostAndUsage`, `ce:GetCostAndUsageWithResources`, `ce:GetCostForecast`, `ce:GetDimensionValues`, `ce:GetReservationCoverage`, `ce:GetReservationPurchaseRecommendation`, `ce:GetReservationUtilization`, `ce:GetSavingsPlansCoverage`, `ce:GetSavingsPlansUtilization`, `ce:GetTags`, `ce:GetUsageForecast`, `ce:ListCostAllocationTags`, `ce:ListCostCategoryDefinitions` | `*` |
| `AVAGovernFinOpsExtended` | `BudgetsRead` | `budgets:ViewBudget` | `*` |
| `AVAGovernFinOpsExtended` | `ComputeOptimizerRead` | `compute-optimizer:GetEnrollmentStatus`, `compute-optimizer:GetRecommendationSummaries` | `*` |

> `budgets:DescribeBudgets` is **not** a real IAM action. The `DescribeBudgets`
> API call is authorized by `budgets:ViewBudget`. Earlier revisions of this
> document listed the non-existent action.

### `EnableBedrock` - Bedrock and AgentCore

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernBedrock` | `BedrockAgentsRead` | `bedrock:ListAgents`, `bedrock:GetAgent`, `bedrock:ListAgentVersions`, `bedrock:GetAgentVersion`, `bedrock:ListAgentAliases`, `bedrock:GetAgentAlias`, `bedrock:ListAgentActionGroups`, `bedrock:GetAgentActionGroup`, `bedrock:ListAgentKnowledgeBases`, `bedrock:GetAgentKnowledgeBase`, `bedrock:ListTagsForResource` | `*` |
| `AVAGovernBedrock` | `BedrockModelsRead` | `bedrock:ListFoundationModels`, `bedrock:GetFoundationModel`, `bedrock:ListCustomModels`, `bedrock:GetCustomModel`, `bedrock:ListModelCustomizationJobs`, `bedrock:GetModelCustomizationJob`, `bedrock:ListProvisionedModelThroughputs`, `bedrock:GetProvisionedModelThroughput`, `bedrock:ListInferenceProfiles`, `bedrock:GetInferenceProfile` | `*` |
| `AVAGovernBedrock` | `BedrockGuardrailsRead` | `bedrock:ListGuardrails`, `bedrock:GetGuardrail` | `*` |
| `AVAGovernBedrock` | `BedrockKnowledgeBasesRead` | `bedrock:ListKnowledgeBases`, `bedrock:GetKnowledgeBase`, `bedrock:ListDataSources`, `bedrock:GetDataSource` | `*` |
| `AVAGovernBedrock` | `BedrockFlowsRead` | `bedrock:ListFlows`, `bedrock:GetFlow`, `bedrock:ListFlowVersions`, `bedrock:GetFlowVersion`, `bedrock:ListFlowAliases`, `bedrock:GetFlowAlias` | `*` |
| `AVAGovernBedrock` | `BedrockLoggingRead` | `bedrock:GetModelInvocationLoggingConfiguration` | `*` |
| `AVAGovernAgentCore` | `AgentCoreRead` | `bedrock-agentcore:ListAgentRuntimes`, `bedrock-agentcore:ListGateways`, `bedrock-agentcore:ListGatewayTargets`, `bedrock-agentcore:ListMemories`, `bedrock-agentcore:ListPolicyEngines`, `bedrock-agentcore:ListWorkloadIdentities`, `bedrock-agentcore:GetWorkloadIdentity`, `bedrock-agentcore:ListTagsForResource` | `*` |

> **The two `ListTagsForResource` grants were added to the template on
> 2026-10-26 and this table did not list them until now.** They are deliberately
> in the always-on **read** policies rather than in the opt-in write policy,
> because scope attribution is what separates "shadow AI" from "untagged": with
> the tag read denied, every agent is unattributed and shadow-AI equals the whole
> fleet, which is a wrong number rather than a missing one. The matching *write*
> (`TagResource`) is a separate grant in `AVAGovernWriteActions`
> (`ScopeAttributionTagWrite`) and stays opt-in.
>
> `bedrock-agentcore:ListPolicySummaries` is also granted, but from
> `AVAGovernSecurityServices` (`AgentCorePolicySummaryRead`), not from here - so
> the full `bedrock-agentcore` surface on this role is 11 actions across three
> policies, not the 8 in the row above.

Four corrections against earlier revisions of this document:

- **There is no `bedrock-agent:` IAM prefix.** The Bedrock Agents control-plane
  API (`boto3.client("bedrock-agent")`) is authorized under `bedrock:`.
- **The IAM prefix is `bedrock-agentcore:`, not `bedrock-agentcore-control:`.**
  The boto3 client is named `bedrock-agentcore-control`, but the single
  `bedrock-agentcore` prefix authorizes both the control and data planes.
- `bedrock:ListModelInvocationLoggingConfiguration` does not exist. Model
  invocation logging is a single account-level configuration, read with
  `bedrock:GetModelInvocationLoggingConfiguration`.
- **`bedrock:GetGuardrailPolicy` does not exist at all** — not as an API
  operation, and not as a permission-only IAM action. There is no
  `GetGuardrailPolicy` API to authorize, so the string was never a narrower
  grant than `GetGuardrail`; it was simply an action name IAM does not
  recognise. Verified against three independent sources: botocore 1.43.10's
  `bedrock` service model exposes only `CreateGuardrail`,
  `CreateGuardrailVersion`, `DeleteGuardrail`, `GetGuardrail`,
  `ListGuardrails`, `UpdateGuardrail` and the enforced-configuration calls;
  the [Service Authorization Reference for Bedrock][sar-bedrock] lists
  `GetGuardrail` between `GetFoundationModelAvailability` and
  `GetImportedModel` with no `GetGuardrailPolicy` in either the action table
  or the permission-only table; and cfn-lint rejects it as an unknown action.
  **`bedrock:GetGuardrail` is the whole grant you need** — `GetGuardrail`
  returns the guardrail's full policy configuration (`contentPolicy`,
  `topicPolicy`, `wordPolicy`, `sensitiveInformationPolicy`,
  `contextualGroundingPolicy`, `automatedReasoningPolicy`) in its response.
  The template dropped the phantom action at `BedrockGuardrailsRead`; this
  table previously still listed it.

[sar-bedrock]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_bedrock.html

### `EnableCloudWatch` - Observability

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernCloudWatch` | `CloudWatchMetricsRead` | `cloudwatch:GetMetricData`, `cloudwatch:GetMetricStatistics`, `cloudwatch:ListMetrics`, `cloudwatch:DescribeAlarms`, `cloudwatch:DescribeAlarmHistory`, `cloudwatch:DescribeAlarmsForMetric`, `cloudwatch:GetDashboard`, `cloudwatch:ListDashboards` | `*` |
| `AVAGovernCloudWatch` | `CloudWatchLogsRead` | `logs:DescribeLogGroups`, `logs:DescribeLogStreams`, `logs:FilterLogEvents`, `logs:GetLogEvents`, `logs:GetLogGroupFields`, `logs:GetQueryResults`, `logs:StartQuery`, `logs:StopQuery` | `*` |
| `AVAGovernCloudWatch` | `XRayRead` | `xray:GetTraceSummaries`, `xray:BatchGetTraces`, `xray:GetServiceGraph`, `xray:GetTraceGraph` | `*` |

`cloudwatch:DescribeAlarmHistory` backs mean-time-to-detect, which is derived
from alarm state transitions rather than from current alarm state.

`logs:StartQuery` and `logs:StopQuery` read like write actions but are the
CloudWatch Logs Insights query API. They create no durable resource and mutate
no log data, and they are the only way to run an Insights query.

### `EnableCloudTrail` - Audit trail

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernCloudTrail` | `CloudTrailRead` | `cloudtrail:LookupEvents`, `cloudtrail:DescribeTrails`, `cloudtrail:GetTrail`, `cloudtrail:GetTrailStatus`, `cloudtrail:ListTrails`, `cloudtrail:GetEventSelectors`, `cloudtrail:ListEventDataStores` | `*` |
| `AVAGovernCloudTrail` | `CloudTrailLakeQuery` | `cloudtrail:StartQuery`, `cloudtrail:GetQueryResults`, `cloudtrail:CancelQuery` | `eventdatastore/*` in this account |

**CloudTrail Lake is the only way to read data events.** `cloudtrail:LookupEvents`
returns *management* events exclusively, so `InvokeAction` and every other data
event is invisible without the Lake query actions
(`services/govern_ctlake_service.py:177,228,231,250`).

`cloudtrail:CancelQuery` is easy to mistake for optional. The service cancels its
own query when its local poll budget expires, specifically so an abandoned Lake
query stops scanning and stops billing. If it is denied, the call is swallowed by
its `except` and the query bills on unattended - a cost bug, not a display bug.

These three authorize against the event data store resource, so they are scoped
to stores in this account. The store ARN ends in a service-generated UUID rather
than the store name, so an individual store cannot be named in the template - but
account scoping is not cosmetic, because event data stores support resource-based
policies that grant cross-account query and Govern has no reason to read another
account's store. `ListEventDataStores` is a List API with no resource-level
support, so it stays in the `*` statement.

### `EnableSecurityServices` - Security posture

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernSecurityServices` | `SecurityHubRead` | `securityhub:GetFindings` | `*` |
| `AVAGovernSecurityServices` | `GuardDutyListDetectors` | `guardduty:ListDetectors` | `*` |
| `AVAGovernSecurityServices` | `GuardDutyFindingsRead` | `guardduty:ListFindings`, `guardduty:GetFindings` | `detector/*` in this account and Region |
| `AVAGovernSecurityServices` | `Inspector2Read` | `inspector2:ListFindings`, `inspector2:ListCoverage` | `*` |
| `AVAGovernSecurityServices` | `DetectiveRead` | `detective:ListGraphs`, `detective:ListInvestigations` | `*` |
| `AVAGovernSecurityServices` | `Macie2Read` | `macie2:GetMacieSession`, `macie2:DescribeBuckets`, `macie2:GetFindingStatistics`, `macie2:ListFindings`, `macie2:GetFindings` | `*` |
| `AVAGovernSecurityServices` | `AccessAnalyzerListAnalyzers` | `access-analyzer:ListAnalyzers` | `*` |
| `AVAGovernSecurityServices` | `AccessAnalyzerFindingsRead` | `access-analyzer:ListFindings` | `analyzer/*` in this account and Region |
| `AVAGovernSecurityServices` | `SecurityLakeRead` | `securitylake:ListDataLakes`, `securitylake:ListSubscribers`, `securitylake:ListLogSources` | `*` |
| `AVAGovernSecurityServices` | `IdentityCenterOwnershipRead` | `sso:ListInstances`, `sso:DescribeInstance`, `sso:ListPermissionSets`, `sso:ListAccountsForProvisionedPermissionSet`, `sso:ListAccountAssignments`, `identitystore:ListUsers`, `identitystore:ListGroups` | `*` |
| `AVAGovernSecurityServices` | `BackupRecoveryRead` | `backup:ListBackupPlans`, `backup:ListBackupSelections`, `backup:GetBackupSelection`, `backup:ListBackupVaults`, `backup:ListProtectedResources`, `backup:ListRestoreJobs`, `backup:ListRestoreTestingPlans`, `backup:ListRestoreTestingSelections`, `backup:GetSupportedResourceTypes` | `*` |
| `AVAGovernSecurityServices` | `ResilienceAssuranceRead` | `wellarchitected:ListWorkloads`, `wellarchitected:ListLenses`, `wellarchitected:ListLensReviews`, `resiliencehub:ListApps`, `resiliencehub:ListAppAssessments`, `resiliencehub:ListResiliencyPolicies`, `fis:ListExperimentTemplates`, `fis:ListExperiments`, `wafv2:ListWebACLs`, `wafv2:GetWebACL` | `*` |
| `AVAGovernSecurityServices` | `ArtifactReportListing` | `artifact:ListReports` | `*` |
| `AVAGovernSecurityServices` | `AiServiceCensusRead` | `cleanrooms:ListCollaborations`, `controltower:ListLandingZones`, `datazone:ListDomains`, `fms:ListPolicies` | `*` |
| `AVAGovernSecurityServices` | `AgentCorePolicySummaryRead` | `bedrock-agentcore:ListPolicySummaries` | `*` |
| `AVAGovernSecurityServices` | `SecurityAgentInventoryRead` | `securityagent:ListApplications`, `securityagent:ListAgentSpaces`, `securityagent:ListTargetDomains` | `*` |
| `AVAGovernSecurityServices` | `SecurityAgentValidationActivityRead` | `securityagent:ListPentests`, `securityagent:ListThreatModels`, `securityagent:ListCodeReviews` | `agent-space/*` in this account, any Region |
| `AVAGovernSecurityServices` | `ContinuumExposureRead` | `continuum:ListEnvironments` | `environments/*` in this account, any Region |
| `AVAGovernSecurityServices` | `ContinuumCollectorsRead` | `continuum:ListCollectors` | `collectors/*` in this account, any Region |

> **The last ten rows were absent from this document until 2026-10-26.** The
> template grew them; the table did not follow. That is the drift this file's
> "Canonical Source" note exists to catch, and it had gone undetected across
> **19 statements and 58 actions** - making `AVAGovernSecurityServices` the
> largest single consumer of the inline budget (see "Size budget") while reading
> here as nine statements and 18 actions.

Notes:

- The boto3 client is `accessanalyzer`; the IAM prefix is `access-analyzer`.
  **Both `list_findings` and `list_findings_v2` are authorized by the single
  action `access-analyzer:ListFindings`** - so granting `ListFindings` is
  sufficient and there is no `access-analyzer:ListFindingsV2` action to grant.
  Verified 2026-10-26 against the AWS API reference for both operations, which
  states it in identical words on each page: *"ListFindings and ListFindingsV2
  both use `access-analyzer:ListFindings` in the `Action` element of an IAM
  policy statement."* Both operations really are called -
  `services/govern_iam_service.py:425-437` uses `list_findings_v2`, and
  `services/govern_security_service.py:259` deliberately uses v1 because its
  `FindingSummary` carries fields v2 does not.

  > `tests/test_govern_iam_action_inventory.py` currently disagrees: it derives
  > `access-analyzer:ListFindingsV2` from the operation name and carries it in
  > `KNOWN_GAP`. **The test is wrong on this one row and the primary AWS
  > documentation above is right** - the action does not exist, so the "gap"
  > cannot be closed by granting it, and a template that tried would name an
  > action IAM has never heard of. That is the exact failure mode the test's own
  > docstring ("THE IAM ACTION NAME IS NOT THE OPERATION NAME") exists to
  > prevent. The fix belongs in the test: add
  > `"access-analyzer:ListFindingsV2": "access-analyzer:ListFindings"` to
  > `OPERATION_ACTION` and delete the `KNOWN_GAP` entry. Do not add the action
  > to the template.
- The `securityagent` and `continuum` statements use a **Region wildcard** in
  their ARNs on purpose: the stack is created in the control-plane Region while
  these resources live in the governed Region. See the template header.
- AVA Govern reads Security Hub findings only. It does not call `DescribeHub`,
  `BatchGetSecurityControls`, or the security control definition APIs, so those
  are not granted.

### `EnableComplianceAudit` - Compliance and audit

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernComplianceAudit` | `ConfigComplianceRead` | `config:DescribeConfigRules`, `config:DescribeComplianceByConfigRule`, `config:GetComplianceDetailsByConfigRule` | `*` |
| `AVAGovernComplianceAudit` | `AuditManagerListAssessments` | `auditmanager:ListAssessments` | `*` |
| `AVAGovernComplianceAudit` | `AuditManagerEvidenceRead` | `auditmanager:GetAssessment`, `auditmanager:GetEvidenceFoldersByAssessment`, `auditmanager:GetEvidenceByEvidenceFolder` | `assessment/*` in this account and Region |
| `AVAGovernComplianceAudit` | `OrganizationsPolicyRead` | `organizations:ListPolicies`, `organizations:ListTargetsForPolicy` | `*` |
| `AVAGovernComplianceAudit` | `VerifiedPermissionsRead` | `verifiedpermissions:ListPolicyStores`, `verifiedpermissions:GetPolicyStore`, `verifiedpermissions:ListPolicies`, `verifiedpermissions:ListIdentitySources`, `verifiedpermissions:GetSchema` | `*` |

`organizations:*` calls only succeed from the organization management account or
a delegated administrator. Elsewhere they return `AccessDeniedException` and the
service control policy view degrades to `live: false`.

### `EnableDataGovernance` - Data and model governance

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernDataGovernance` | `GlueCatalogRead` | `glue:GetDatabases`, `glue:GetTables` | `catalog`, `database/*`, `table/*/*` |
| `AVAGovernDataGovernance` | `GlueDataQualityRead` | `glue:ListDataQualityRulesets`, `glue:ListDataQualityRulesetEvaluationRuns`, `glue:GetDataQualityRulesetEvaluationRun` | `*` |
| `AVAGovernDataGovernance` | `SageMakerInventoryRead` | `sagemaker:ListModels`, `sagemaker:ListEndpoints`, `sagemaker:ListModelPackages`, `sagemaker:ListModelCards`, `sagemaker:ListProcessingJobs`, `sagemaker:ListArtifacts`, `sagemaker:ListContexts`, `sagemaker:ListAssociations` | `*` |
| `AVAGovernDataGovernance` | `SageMakerProcessingJobRead` | `sagemaker:DescribeProcessingJob` | `processing-job/*` in this account and Region |
| `AVAGovernDataGovernance` | `S3SageMakerMonitorRead` | `s3:ListBucket`, `s3:GetObject` | the `sagemaker-<region>-<account>` bucket and its objects |
| `AVAGovernDataGovernance` | `S3EvaluationOutputRead` | `s3:ListBucket`, `s3:GetObject` | `*` (see note) |
| `AVAGovernDataGovernance` | `S3EvidenceBucketPostureRead` | `s3:GetBucketVersioning`, `s3:GetBucketObjectLockConfiguration`, `s3:GetBucketPolicy`, `s3:GetEncryptionConfiguration`, `s3:GetLifecycleConfiguration`, `s3:ListBucketVersions`, `s3:GetObjectRetention` | `*`, bounded by `Condition: StringEquals { aws:ResourceAccount }` |
| `AVAGovernDataGovernance` | `KMSListKeys` | `kms:ListKeys`, `kms:ListAliases` | `*` |
| `AVAGovernDataGovernance` | `KMSKeyMetadataRead` | `kms:DescribeKey`, `kms:GetKeyRotationStatus` | `key/*` in this account and Region |
| `AVAGovernDataGovernance` | `ResourceTagsRead` | `tag:GetResources` | `*` |

Notes:

- **`S3EvaluationOutputRead` is the widest grant in this role, and it is now
  bounded two ways.** Bedrock evaluation jobs name their own output bucket at
  runtime, so the bucket is genuinely not knowable when the template is written —
  but the old `Resource: '*'` with no condition was wider than that constraint
  requires:
  - It now carries `Condition: StringEquals { aws:ResourceAccount: <this account> }`,
    so it can never read another account's bucket even if that bucket's policy
    would permit this principal. No functional cost.
  - The new **`EvaluationOutputBucketArns`** parameter scopes it to exactly the
    ARNs you supply (pass both `arn:…:::bucket` and `arn:…:::bucket/*` per bucket,
    so `ListBucket` and `GetObject` both resolve). Left empty it falls back to all
    buckets **in this account only**. Setting it is the single largest permission
    reduction available in this template.

  Within the account-scoped fallback it still reads every object in every bucket,
  so scope it if you can. It grants object read only, never write.

  Measured 2026-10-26: **51 of the 74 statements** in this role use
  `Resource: '*'` (74 = 59 read statements across the eleven inline policies,
  plus 15 in `AVAGovernWriteActions`). For every one except this statement it is
  an API limitation — Cost Explorer, Security Hub, AWS Config, Organizations and
  similar services do not support resource-level permissions, so there is no
  tighter form to write. **S3 does support it**, which is what singles this
  statement out. The earlier "38 of 47" was correct when taken and is now stale
  in both terms.

  `S3EvidenceBucketPostureRead`, directly above, is the other S3 statement on
  `Resource: '*'` and it is bounded differently: the evidence bucket's name is
  discovered at runtime from the Bedrock model-invocation logging configuration,
  so it cannot be enumerated in the template, but it is same-account by
  construction and the statement carries an `aws:ResourceAccount` condition to
  enforce that.

  **Both bounds described above are implemented** - this is no longer a
  recommendation. `aws:ResourceAccount` is unconditional, and
  `EvaluationOutputBucketArns` narrows the resource list when supplied. A
  `Condition` key on `aws:ResourceTag` remains a workable alternative if your
  evaluation buckets are consistently tagged.
- The Resource Groups Tagging API client is named `resourcegroupstaggingapi`,
  but the IAM prefix is `tag`, so `get_resources()` is authorized by
  `tag:GetResources`.
- AVA Govern reads SageMaker **inventory and lineage only**. It does not call
  `DescribeEndpoint`, `DescribeModel`, `ListTrainingJobs`,
  `DescribeTrainingJob`, `ListNotebookInstances`, or `DescribeNotebookInstance`,
  so those are not granted despite appearing in earlier revisions of this
  document.
- Glue reads are catalog-level. `GetDatabase`, `GetTable`, and `SearchTables`
  are not called and are not granted.

### `EnableOperations` - Operations and inventory

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernOperations` | `ServiceQuotasRead` | `servicequotas:ListServiceQuotas`, `servicequotas:GetServiceQuota`, `servicequotas:GetAWSDefaultServiceQuota`, `servicequotas:ListRequestedServiceQuotaChangeHistoryByQuota` | `*` |
| `AVAGovernOperations` | `SSMInventoryRead` | `ssm:DescribeInstanceInformation`, `ssm:ListDocuments`, `ssm:ListCommands`, `ssm:GetInventory`, `ssm:ListInventoryEntries` | `*` |
| `AVAGovernOperations` | `HealthEventsRead` | `health:DescribeEvents`, `health:DescribeEventAggregates` | `*` |
| `AVAGovernOperations` | `TrustedAdvisorRead` | `support:DescribeTrustedAdvisorChecks`, `support:DescribeTrustedAdvisorCheckSummaries` | `*` |
| `AVAGovernOperations` | `EC2RegionDiscovery` | `ec2:DescribeRegions` | `*` |
| `AVAGovernOperations` | `ApiGatewayRead` | `apigateway:GET` | `/restapis` and `/restapis/*` |
| `AVAGovernOperations` | `SecretsManagerListOnly` | `secretsmanager:ListSecrets` | `*` |
| `AVAGovernOperations` | `CodeCommitListRepositories` | `codecommit:ListRepositories` | `*` |
| `AVAGovernOperations` | `CodeCommitRepositoryRead` | `codecommit:GetRepository`, `codecommit:GetBranch`, `codecommit:GetCommit`, `codecommit:GetFolder`, `codecommit:GetFile` | repositories in this account and Region |

Notes:

- **The IAM prefix is `servicequotas`, not `service-quotas`.** The boto3 client
  name uses a hyphen; the IAM prefix does not.
- **`GetAWSDefaultServiceQuota` and
  `ListRequestedServiceQuotaChangeHistoryByQuota` are load bearing, not extras**
  (`services/govern_capacity_service.py:686,743`). The default-quota read is how
  Capacity distinguishes "this account was raised" from "this is the service
  default"; the history read is how it surfaces an already-pending increase
  instead of telling an operator "already pending" with no way to find the case.
  Without them the tab loses both silently. `*` is correct here: the
  service/quota pairs are whatever `ListServiceQuotas` enumerates at request time,
  so there is no fixed set of quota codes to name, and
  `GetAWSDefaultServiceQuota` reads an AWS-owned default rather than an
  account-owned resource.
- **`ssm:GetInventory` and `ssm:ListInventoryEntries` were both called before
  they were granted.** `GetInventory` backs the Citizen Developer AI (EUC)
  collector (`services/govern_euc_collectors.py:448`); without it that surface
  reported "unconfigured collector" for what was actually an `AccessDenied` -
  exactly the confusion the module exists to prevent. `ListInventoryEntries`
  backs `services/govern_developer_ai_service.py:3331`. `*` for both:
  `GetInventory` is an account-wide aggregate query with no single resource to
  scope to, and while `ListInventoryEntries` does take an `InstanceId`, the caller
  sweeps whatever `DescribeInstanceInformation` just returned, so the instance set
  is discovered at request time.
- **Secrets Manager access in THIS role is metadata only.** AVA Govern counts
  secrets to attest a control. `secretsmanager:GetSecretValue` and
  `secretsmanager:BatchGetSecretValue` are deliberately **not** granted here, and
  no governed-fleet read path calls them.

  That sentence used to end "and no Govern code path calls them", which is not
  true and has not been for some time. The **third-party connectors** read their
  own credentials out of Secrets Manager: `services/multicloud_connector_service.py`
  (`ava/connectors/azure|gcp|servicenow|salesforce|copilot-studio|pega`) and
  `services/govern_pagerduty_service.py` (`ava/connectors/pagerduty`) both call
  `GetSecretValue`, and their `configure_*` writers call `CreateSecret` /
  `UpdateSecret`. Those are a different credential on a different role: they run
  under the **control-plane ECS task role**, where
  `infrastructure/modules/ecs/main.tf` ("secrets-manager-access") already grants
  `GetSecretValue`, `CreateSecret`, `PutSecretValue`, `DeleteSecret` and
  `TagResource`. Nothing in `ava-govern-role.yaml` needs to change for a
  connector, PagerDuty included.

  Two things worth knowing about that separation:

  - **A connector with no Secrets Manager access degrades honestly, not loudly.**
    `_get_secret` catches `BotoCoreError` and `ClientError` and returns None, so a
    missing grant (or missing credentials entirely) is reported as "not
    configured". Measured in the backend image with no credentials at all: every
    PagerDuty read returned `live: false`, `source: "not-configured"`. That is the
    right degrade, but it does mean an `AccessDenied` on the secret is
    indistinguishable from an unconfigured connector in the API response - the
    distinction is only in the log line.
  - **`UpdateSecret` is not in that ECS policy, and `_save_secret` calls it.** The
    writer tries `CreateSecret` first and falls back to `update_secret()` on
    `ResourceExistsException`, so creating a connector credential is permitted and
    **re-saving an existing one would be denied**. Pre-existing and affecting all
    six multi-cloud connectors, not introduced by PagerDuty; recorded here because
    this is where the grant is described.
- API Gateway authorizes reads with the HTTP verb `GET` rather than an
  operation name, so `get_rest_apis()` requires `apigateway:GET`.
- **Trusted Advisor is read through the Support API.** The `trustedadvisor`
  prefix governs the Trusted Advisor console and cannot authorize
  `DescribeTrustedAdvisorChecks`; the `support` prefix is required. Both the
  Support and Health APIs require a Business, Enterprise On-Ramp, or Enterprise
  Support plan and return `SubscriptionRequiredException` otherwise, which AVA
  Govern reports as a plan limitation rather than a permissions gap.
- `ec2:DescribeRegions` supports Region discovery only. No instance, volume, or
  network read is granted.

### Always on

| Policy | Sid | Actions | Resource |
|---|---|---|---|
| `AVAGovernIAMRead` | `IAMReadOnly` | `iam:GetPolicy`, `iam:GetPolicyVersion`, `iam:GetRole`, `iam:GetRolePolicy`, `iam:ListAttachedRolePolicies`, `iam:ListRolePolicies`, `iam:ListRoles`, `iam:ListPolicies`, `iam:SimulatePrincipalPolicy` | `*` |

`sts:GetCallerIdentity` is called in several services but is **not** granted and
does not need to be: it requires no permissions and cannot be denied by an
identity policy.

## `EnableWriteActions` - Off By Default

Default `false`. When false the `AVAGovernWriteActions` policy is **not created**,
and the role is read-only in the strict sense: no create, update, delete, or put
action anywhere on it. Leave it false unless you need one of the features below.

The write actions are isolated in a single conditional policy rather than mixed
into the capability policies, so one API call tells you whether this role can
write anything at all. Note that this policy is a **customer managed policy**,
not an inline one (see "Size budget"), so the call is
`aws iam list-attached-role-policies`, not `list-role-policies`.

> **Correction, 2026-10-26. This section used to say "Every write here targets
> AVA's own resources ... None of them writes to a governed workload." That is
> false, and it was false about the single sharpest grant in the template.**
> `AVAGovernWriteActions` carries **15 statements and 22 actions**; this document
> described 8 of them. Seven statements were missing, and four of those write
> **into the governed fleet**: the HKMA R.4.3 kill switch attaches an inline
> policy to agent execution roles, `bedrock-agentcore:UpdatePolicy` changes a
> policy engine's enforcement mode, `UpdateGuardrail` replaces a live safety
> control, and the AgentCore tracing statements provision log delivery. Read the
> whole table before enabling the flag.

The statements that really do touch only AVA's own resources are
`CloudWatchCustomMetrics`, `CloudWatchDashboardsAndAlarms`,
`CloudWatchDeleteOwnAlarms`, `AvaEventBusWrite`, `AvaPipelineExecution`,
`AvaPipelineExecutionRead` and `ServiceQuotaRequests`. The rest do not.

| Sid | Action | Resource | Bound |
|---|---|---|---|
| `FleetKillSwitchRolePolicy` | `iam:PutRolePolicy`, `iam:DeleteRolePolicy` | five role-name patterns in this account: `AmazonBedrockAgentCoreSDKRuntime-*`, `AmazonBedrockAgentCoreHarness*`, `AmazonBedrockExecutionRoleForAgents_*`, `service-role/AmazonBedrockAgentCore*`, and the single literal role `soc-agent-bedrock-role` | **WRITES INTO THE GOVERNED ACCOUNT.** The HKMA R.4.3 kill switch: it attaches a deny policy to an agent's execution role to stop that agent. Bounded by role-name prefix only - **the template contains no `Effect: Deny` statement at all** (verified: zero occurrences), so there is no second, un-overridable guard preventing this grant from being pointed at a role that happens to match one of those patterns. The Terraform `ecs_task_agent_killswitch` policy models the stricter form. |
| `FleetPolicyEnforcementMode` | `bedrock-agentcore:UpdatePolicy` | `*` | **WRITES INTO THE GOVERNED ACCOUNT.** Moves a Cedar policy engine between enforcement modes. |
| `ScopeAttributionTagWrite` | `bedrock-agentcore:TagResource`, `bedrock:TagResource` | `*` | **WRITES INTO THE GOVERNED ACCOUNT.** Sets the use-case scope tag on an agent. `TagResource` sets one key and leaves other tags alone; `UntagResource` is deliberately **not** granted, because nothing under `src/` removes a scope tag. |
| `FleetGuardrailPatternFilter` | `bedrock:CreateGuardrailVersion`, `bedrock:UpdateGuardrail` | `guardrail/*` in this account | **WRITES INTO THE GOVERNED ACCOUNT, and `UpdateGuardrail` is the sharpest verb in this policy: it is a FULL REPLACEMENT.** Any policy block not resent is silently dropped while the call returns success. `CreateGuardrail` and `DeleteGuardrail` are **not** granted - see below. |
| `AgentCoreTracingLogDelivery` | `logs:CreateLogGroup` | `log-group:/aws/vendedlogs/bedrock-agentcore/*` | Provisions the destination for the "Enable Tracing" action. Name-prefixed, so it cannot create a log group anywhere else. |
| `AgentCoreTracingDeliveryWiring` | `logs:PutDeliverySource`, `logs:PutDeliveryDestination`, `logs:CreateDelivery` | the `delivery-source`, `delivery-destination` and `delivery` ARNs in this account | Wires that log group to an AgentCore runtime. Provisions telemetry rather than reading it. |
| `TransactionSearchEnablement` | `xray:UpdateTraceSegmentDestination` | `*` | Account-level X-Ray setting. `*` is forced: X-Ray defines only `group` and `sampling-rule` as resource types. |
| `GuardrailInvocation` | `bedrock:ApplyGuardrail` | `arn:<partition>:bedrock:*:<account>:guardrail/*` | Guardrails in this account. Applying a guardrail is billable and is classified write, but it mutates nothing. |
| `CloudWatchCustomMetrics` | `cloudwatch:PutMetricData` | `*` (the API takes no resource) | `Condition: StringEquals { cloudwatch:namespace: AVA/LLMQuality }` - cannot write into any other namespace. |
| `CloudWatchDashboardsAndAlarms` | `cloudwatch:PutDashboard`, `cloudwatch:PutMetricAlarm` | `*` | **Unbounded on create.** Both overwrite by name, so this can replace an existing dashboard or alarm. The widest grant in the policy. |
| `AvaEventBusWrite` | `events:PutEvents` | `event-bus/<WorkloadResourcePrefix>*` in this account, or any bus in this account when the prefix is unset | AVA's own domain events (`services/event_service.py:35,56`). |
| `AvaPipelineExecution` | `states:StartExecution` | `stateMachine:<WorkloadResourcePrefix>*` in this account, or any state machine in this account when unset | Starts a deployment pipeline execution (`services/pipeline_service.py:53,145`). |
| `AvaPipelineExecutionRead` | `states:DescribeExecution`, `states:GetExecutionHistory` | `execution:<WorkloadResourcePrefix>*:*` in this account | Reads, not writes. Grouped here only because they share the execution ARN shape (`services/pipeline_service.py:82,86`). |
| `CloudWatchDeleteOwnAlarms` | `cloudwatch:DeleteAlarms` | `arn:<partition>:cloudwatch:<region>:<account>:alarm:AVA-*` | Name-prefixed: can only delete alarms it created. |
| `ServiceQuotaRequests` | `servicequotas:RequestServiceQuotaIncrease` | `*` | Quota increases are reviewed by AWS Support; no resource is modified. |

#### `bedrock:CreateGuardrail` and `bedrock:DeleteGuardrail` are deliberately NOT granted

Not an omission. The guardrail-**efficacy** control is measured against a
disposable guardrail that is created, reconfigured, probed and deleted - but
that work is done by `backend/scripts/guardrail_mechanism_probe.py`, an operator
script run by a human under their own credentials, **not** by the product. A
governance tool that can delete the controls it reports on is a worse risk than
the gap it closes, and `DeleteGuardrail` against the wrong identifier is
unrecoverable.

Nothing under `backend/src/` calls either verb, so the action-inventory gate does
not require them. The absence is also enforced:
`backend/tests/test_govern_guardrail_mechanism_scope.py` fails if either verb
appears anywhere in `ava-govern-role.yaml`. Its matcher uses a negative
lookahead, because `bedrock:CreateGuardrail` is a prefix of the granted
`bedrock:CreateGuardrailVersion`.

### `WorkloadResourcePrefix` - scoping the event bus and pipeline grants

`events:PutEvents` and the `states:` actions had **no grant at all** while the
code already called them, so both paths failed at runtime. Closing that gap needs
resource ARNs, and those ARNs cannot be hardcoded:

| Resource | Terraform name | Source |
|---|---|---|
| Event bus | `<name_prefix>-<eventbridge_bus_name>` | `modules/eventbridge/main.tf:5` |
| Deployment pipeline | `<name_prefix>-deployment` | `modules/step_functions/main.tf:222` |
| Frontier Agents pipeline | `<name_prefix>-frontier-agents-pipeline` | `modules/frontier_agents_pipeline/main.tf:296` |

and `name_prefix` is itself
`<project_name>-cp-<environment>-<account_id_short>` (`infrastructure/main.tf:37`)
- deployment specific. So set `WorkloadResourcePrefix` to that `name_prefix` when
you enable write actions. Leaving it empty falls back to any bus or state machine
**in this account only**, never unconditional.

**A guessed literal prefix is worse than the wildcard.** It denies every call
while reading as tightly scoped, which is the hardest kind of IAM bug to see in
review. If you do not know the prefix, leave it empty.

Features that stay unavailable while it is false:

| Feature | Blocked call | Consequence |
|---|---|---|
| Service Quotas increase requests | `servicequotas:RequestServiceQuotaIncrease` (`services/govern_capacity_service.py`) | The quota increase endpoint fails. Request increases through the AWS console instead. |
| Guardrail enforcement testing | `bedrock:ApplyGuardrail` | The guardrail test path cannot invoke a guardrail. Guardrail inventory, telemetry, and drift reporting are read-only and unaffected. |
| Alarm and dashboard provisioning | `cloudwatch:PutMetricAlarm`, `cloudwatch:PutDashboard` | AVA Govern reads alarms but cannot create them. |
| Deployment lifecycle events | `events:PutEvents` (`services/event_service.py:35,56`) | Status-change and template-job events are not published, so anything subscribing to AVA's bus never fires. |
| Deployment pipeline execution | `states:StartExecution`, `states:DescribeExecution`, `states:GetExecutionHistory` (`services/pipeline_service.py:53,82,86,145`) | Deploys fail with `AccessDeniedException` on `StartExecution`. This is a control-plane capability rather than a Govern dashboard one; it is listed here because the role is shared. |
| Harness audit artifact sink | `s3:PutObject` (`services/govern_harness_audit_service.py`) | Audit artifacts fall back to local filesystem storage. **`s3:PutObject` is not granted even with `EnableWriteActions=true`** - a governance role that can write into a data bucket is a different risk class. This path is unreachable today regardless, because `HARNESS_AUDIT_BUCKET` is not defined in `core/config.py`, so the S3 client is never constructed. |

The `EnabledCapabilities` stack output reports the setting as
`Write actions (opt-in): <true|false>` and the scope as
`Write scope prefix: "<value>"`, so a deployed stack can be audited without
reading the template.

**If you need a write action that is not listed above, do not add it here.** Put
it in a separate policy on a separate role. A dashboard role that can write
broadly is a dashboard role that can break production.

## Behavior When a Permission Is Missing

AVA Govern is built to degrade honestly. Every backend response carries a
`live` / `source` / `note` triple, and a failed AWS call produces:

```json
{ "live": false, "source": "unavailable-fallback", "note": "<why>" }
```

A missing permission must never render as a zero. The Security Hub reader in
`services/govern_risk_posture_service.py` is the reference implementation: it
distinguishes a denial from a disabled service from an unreachable endpoint,
and all three stay distinct from a genuine empty result.

| Situation | Response |
|---|---|
| `securityhub:GetFindings` not granted | `live: false`; the note names the missing action and states this is a permissions gap, not zero findings |
| Security Hub not enabled in the Region | `live: false`; the note states this is not a permissions problem |
| Endpoint unreachable or throttled | `live: false`; the note states findings are unknown, not zero |
| Security Hub enabled with no findings | `live: true`, total 0, note "Security Hub has no active findings." |

Two known gaps in this contract, tracked separately from this role:

- `api/routes/knowledge.py` calls `glue:GetDatabases` and `glue:GetTables` under
  a bare `except Exception` and returns HTTP 500 on denial rather than
  degrading. The Govern data catalog service reading the same APIs degrades
  correctly.
- `api/routes/govern_audit_manager.py` re-raises unrecognized `ClientError`
  codes, so an unexpected Audit Manager error code surfaces as a 500.

## Permissions by Feature

| Feature | AWS services | Gating parameter |
|---|---|---|
| Agent registry and fleet | Bedrock, Bedrock AgentCore | `EnableBedrock` |
| Guardrails | Bedrock | `EnableBedrock` |
| Model and knowledge base inventory | Bedrock, SageMaker | `EnableBedrock`, `EnableDataGovernance` |
| Cost and FinOps | Cost Explorer, Budgets, Compute Optimizer | `EnableCostExplorer` |
| Compliance controls | AWS Config, Audit Manager | `EnableComplianceAudit` |
| Service control policies | Organizations | `EnableComplianceAudit` |
| Authorization policy stores | Verified Permissions | `EnableComplianceAudit` |
| Risk posture and findings | Security Hub, GuardDuty, Inspector, Detective, Macie, IAM Access Analyzer | `EnableSecurityServices` |
| Security data lake | Security Lake | `EnableSecurityServices` |
| Data sensitivity | Macie | `EnableSecurityServices` |
| Audit trail | CloudTrail | `EnableCloudTrail` |
| Runtime metrics, alarms, traces | CloudWatch, CloudWatch Logs, X-Ray | `EnableCloudWatch` |
| Mean time to detect | CloudWatch alarm history | `EnableCloudWatch` |
| Data catalog and data quality | Glue | `EnableDataGovernance` |
| Model monitoring and lineage | SageMaker, S3 | `EnableDataGovernance` |
| Encryption posture | KMS | `EnableDataGovernance` |
| Resource tag coverage | Resource Groups Tagging API | `EnableDataGovernance` |
| Capacity and quotas | Service Quotas | `EnableOperations` |
| Fleet and node inventory | Systems Manager | `EnableOperations` |
| Service health | AWS Health | `EnableOperations` |
| Trusted Advisor checks | AWS Support | `EnableOperations` |
| Multi-Region discovery | EC2 | `EnableOperations` |
| API surface inventory | API Gateway | `EnableOperations` |
| Secret sprawl control | Secrets Manager (list only) | `EnableOperations` |
| AI-DLC repository signals | CodeCommit | `EnableOperations` |
| IAM policy analysis | IAM | always on |

## Other IAM Artifacts in This Repo

**There are no longer any.** `infrastructure/iam/ava-govern-role.yaml` is the
only role definition in this repo.

Two duplicates were deleted rather than reconciled:

| Deleted artifact | What it was |
|---|---|
| `platform/control_plane/infra/cloudformation/ava-govern-iam.yaml` | An independent role definition with one large `ReadOnlyPolicy` plus a conditional `WritePolicy`. |
| `platform/control_plane/infra/terraform/modules/ava-govern-iam/` | A Terraform port of the file above: identical statement Sids in the same order, plus a cross-account `AssumeGovernRole` policy and a spoke role. |

They were **strict subsets**, not alternatives: 88 actions each against 167 in
the canonical template, missing 116 including `bedrock:ListAgents` (referenced by
23 backend services), `bedrock-agentcore:ListAgentRuntimes`,
`bedrock:ListInferenceProfiles`, `bedrock:ListKnowledgeBases`, and every
`auditmanager` action. Deploying either would have rendered the agent registry,
AgentCore posture, model catalog, and compliance surfaces `live: false`.

They also carried stale action names (`bedrock-agent:*`,
`bedrock-agentcore-control:*`, `budgets:DescribeBudgets`), granted SageMaker
actions AVA Govern never calls, and granted write actions unconditionally, which
is now handled by the opt-in `EnableWriteActions` parameter instead.

If you maintain a Terraform deployment, port from the canonical CloudFormation
template rather than restoring the deleted module.

## Environment Configuration

### Required Environment Variables

**`AWS_REGION` is not "the region" - it is tier 1 of three, and getting the
tiers backwards fails silently.** A per-region AWS API call against the wrong
Region *succeeds* and returns that Region's smaller or empty inventory instead
of raising, so the mistake surfaces as an undercount under a Live badge rather
than as an error. The Operations Hub once reported a 1-agent fleet against a
real fleet of 36 this way. The authority is
`backend/src/core/region_config.py`; the three tiers are tabulated in
[`infrastructure/README.md`](../infrastructure/README.md#region-model-three-tiers-do-not-collapse-them).

**Corrected 2026-12-08: the tier-1 block below said `AWS_REGION=us-east-2`, annotated
"Demo account: us-east-2".** The deployed demo reads **`us-east-1`** — measured 2026-12-07
from task definition `ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set
`AWS_REGION=us-east-1` and `AWS_DEFAULT_REGION=us-east-1`), second-hand here and **not
independently re-verified**. `us-east-2` is the **local-compose** region, pinned in
`docker-compose.override.yaml`, so that is the value a local stack sees and the only place
it is right. The `config.py` default of `us-east-1` was always correct and is unchanged
(see "Backend Configuration" below).

```bash
# Tier 1 - the CONTROL PLANE: AVA's own DynamoDB tables and infrastructure, and
# the terminal fallback in region_config.table_region().
# config.py default: us-east-1.  Deployed demo: us-east-1.  Local compose: us-east-2.
AWS_REGION=us-east-1

# Tier 2 - the GOVERNED FLEET: the Bedrock agents, AgentCore runtimes, guardrails
# and CloudWatch metrics this IAM role reads. EMPTY is a valid, meaningful value:
# it means "the governed fleet is in AWS_REGION".
# config.py default: EMPTY.  Demo account: us-east-1.
GOVERN_AWS_REGION=us-east-1

# Optional: explicit profile (local dev only)
AWS_PROFILE=your-profile-name
```

**This role is read by tier 2.** Every grant in the tables above is exercised
against the governed estate, so if the role appears to work and returns nothing,
check `GOVERN_AWS_REGION` before you suspect a permission.

### Backend Configuration

In `backend/src/core/config.py:38,53`:
```python
AWS_REGION: str        = Field(default="us-east-1")   # tier 1
GOVERN_AWS_REGION: str = Field(default="")            # tier 2; empty -> follow AWS_REGION
```

`GOVERN_AWS_REGION` defaults to **empty**, not to a Region. That is deliberate:
the default used to be a literal, which made the `GOVERN_AWS_REGION -> AWS_REGION`
fallback unreachable - the setting was never empty, so a deployer who set only
`AWS_REGION=eu-west-1` got a control plane in eu-west-1 and a governed fleet
still pointed at the old literal. `Settings.__init__` resolves empty to
`AWS_REGION`, so every consumer still reads a non-empty value.

Override via environment: `export AWS_REGION=us-west-2`. Note that under Docker
Compose, **shell environment beats `.env`** - an exported `AWS_REGION` wins with
nothing visibly wrong in the file, so `docker compose config` is the only honest
statement of what the container receives.

`REGION_TIERS_EXPECTED` (format `control=<region>,governed=<region>`) is the
guard for all of the above: the backend compares it against what it actually
resolved and **refuses to start on a mismatch**. Set it wherever you set
`AWS_REGION`. Leave it empty to disable the assertion. Do **not** derive it from
`AWS_REGION` by interpolation - interpolation reads the *ambient* shell variable,
so a derived expectation asserts the very ambient Region the assertion exists to
catch.

> **Git Bash:** prefix `aws logs` calls with `MSYS_NO_PATHCONV=1`, or a log group
> name like `/aws/bedrock/model-invocations` is rewritten to a local filesystem
> path and the API returns a misleading `AccessDeniedException` about a path you
> never named.

## Deployment Patterns

### Local Development

Use your AWS CLI profile:
```bash
# Configure credentials
aws configure --profile ava-dev

# Set profile for the session
export AWS_PROFILE=ava-dev

# Start backend
cd platform/control_plane/backend
source venv312/Scripts/activate
# src/main.py does `from core.config import ...`, so `src` must be ON the path
# rather than be a package prefix. `src.main:app` dies with
# ModuleNotFoundError: No module named 'core'. This matches the Dockerfile,
# which sets PYTHONPATH=/app/src and runs `uvicorn main:app`.
PYTHONPATH=src python -m uvicorn main:app --reload --port 8000
```

### ECS Fargate

Attach an IAM role to the ECS task definition:
```json
{
  "taskRoleArn": "arn:aws:iam::ACCOUNT:role/AVAGovernTaskRole",
  "executionRoleArn": "arn:aws:iam::ACCOUNT:role/ecsTaskExecutionRole"
}
```

### Lambda

Attach the policy to the Lambda execution role:
```yaml
# SAM template
Resources:
  AVAGovernFunction:
    Type: AWS::Serverless::Function
    Properties:
      Role: !GetAtt AVAGovernRole.Arn
```

### EC2

Attach an instance profile with the IAM role:
```bash
aws ec2 associate-iam-instance-profile \
  --instance-id i-1234567890abcdef0 \
  --iam-instance-profile Name=AVAGovernInstanceProfile
```

## Cross-Account Access

For multi-account governance, use IAM role assumption. The account IDs below are
**synthetic placeholders** — substitute your own member account IDs. Never commit real
account IDs to this repository.

```json
{
  "Sid": "AssumeGovernRole",
  "Effect": "Allow",
  "Action": "sts:AssumeRole",
  "Resource": [
    "arn:aws:iam::111111111111:role/AVAGovernReadOnly",
    "arn:aws:iam::222222222222:role/AVAGovernReadOnly"
  ]
}
```

Then in the spoke accounts, create a trust policy:
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::HUB_ACCOUNT:role/AVAGovernHubRole"
      },
      "Action": "sts:AssumeRole"
    }
  ]
}
```

## Least-Privilege Recommendations

1. **Stay read-only**: This role is read-only and should remain so. Put any
   write action on a separate role, never in this one.
2. **Turn off what you do not use**: Set the matching `Enable*` parameter to
   `false`. AVA Govern degrades honestly rather than erroring, and the surface
   renders as `live: false` instead of showing a fabricated zero.
3. **Narrow `S3EvaluationOutputRead`**: It is the widest statement in the role.
   Pass your evaluation output bucket ARNs in the `EvaluationOutputBucketArns`
   parameter — both the bucket and the `/*` form for each. It is already confined
   to this account via `aws:ResourceAccount`, so the remaining exposure is
   in-account buckets unrelated to AI governance.
4. **Set `WorkloadResourcePrefix` if you enable writes**: It narrows
   `events:PutEvents` and `states:StartExecution` from any bus or state machine in
   the account to AVA's own. Use the Terraform `name_prefix`
   (`<project_name>-cp-<environment>-<account_id_short>`), and leave it empty
   rather than guessing — a wrong prefix denies every call while looking scoped.
5. **Use conditions**: Add conditions for IP ranges, MFA, or time-based access.
6. **Audit regularly**: Enable CloudTrail and review AVA's API calls. Because
   the role is read-only, the audit question is what it read, not what it changed.
7. **Verify before assuming**: `iam:SimulatePrincipalPolicy` is granted, so you
   can test whether the role can make a call without making it.

## Troubleshooting

### "Access Denied" Errors

Check which permission is missing:
```bash
# See what identity boto3 is using
aws sts get-caller-identity

# Test specific permission
aws bedrock list-guardrails --region us-east-1
```

### "No credentials" Errors

```bash
# Verify credentials exist
aws configure list

# Check environment
echo $AWS_PROFILE
echo $AWS_ACCESS_KEY_ID
```

### Region Mismatch

**This is the failure that does not announce itself.** A per-region AWS call
against the wrong Region returns 200 with that Region's inventory, so a Region
mistake renders as an empty or undercounted panel, never as an error. Check both
tiers - the grants in this document are exercised against tier 2:

**Corrected 2026-12-08: both blocks below said `us-east-2` for tier 1 —
`export AWS_REGION=us-east-2` and `REGION_TIERS_EXPECTED=control=us-east-2,governed=us-east-1`.**
For the **deployed** stack that is wrong: it reads **`us-east-1`**, measured 2026-12-07 from
task definition `ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set
`AWS_REGION=us-east-1`), second-hand here and **not independently re-verified**. Tier 2 is
unchanged.

```bash
export AWS_REGION=us-east-1          # tier 1: AVA's own tables and infra (DEPLOYED)
export GOVERN_AWS_REGION=us-east-1   # tier 2: the governed Bedrock/AgentCore estate
```

Assert the pair so a mistake stops the backend instead of degrading a dashboard:

```bash
export REGION_TIERS_EXPECTED=control=us-east-1,governed=us-east-1
```

**`REGION_TIERS_EXPECTED` is an assertion about the stack you are pointing at, so it has two
correct values.** Against the deployed stack it is `control=us-east-1`. Against the **local
compose** stack it is `control=us-east-2`, because `docker-compose.override.yaml` pins tier 1
there — assert `us-east-1` at a local container and it will refuse to start, correctly.

Under Docker Compose, confirm what the container actually received -
shell environment beats `.env`:

```bash
docker compose config | grep -E 'AWS_REGION|GOVERN_AWS_REGION|REGION_TIERS'
docker compose logs backend | grep REGION-TIER
```

## Service-Specific Notes

### Cost Explorer

- Must be enabled in the AWS Billing console first
- Takes 24-48 hours to populate after enabling
- Requires account-level permissions (not resource-specific)

### Security Hub

- Must be enabled in the region
- Enable AWS Foundational Security Best Practices standard for AI-relevant controls

### Service Quotas

- Some quotas are not adjustable via API
- Quota increase requests require an AWS Support response
- This role reads quotas but cannot request increases unless
  `EnableWriteActions=true`; see
  [`EnableWriteActions` - Off By Default](#enablewriteactions---off-by-default)

### AWS Support and AWS Health

- Both APIs require a Business, Enterprise On-Ramp, or Enterprise Support plan
- On lower plans they return `SubscriptionRequiredException`, which AVA Govern
  reports as a support-plan limitation, not a permissions gap

### Organizations

- `organizations:ListPolicies` and `ListTargetsForPolicy` only succeed from the
  organization management account or a delegated administrator
- Elsewhere the service control policy view degrades to `live: false`

### Bedrock

- Model access must be requested in the Bedrock console
- Guardrails must be created before they appear in the API

---

## Quick Start

1. Deploy `platform/control_plane/infrastructure/iam/ava-govern-role.yaml`
   (see "Canonical Source" above). Do not hand-build the policies.
2. Attach the resulting role to your compute: ECS task role, Lambda execution
   role, EC2 instance profile, App Runner instance role, or EKS IRSA.
3. Set `AWS_REGION` (tier 1) **and** `GOVERN_AWS_REGION` (tier 2), and assert
   the pair with `REGION_TIERS_EXPECTED`.
4. Deploy and verify with **`/ping`**, not `/health`. `/health` is a sync handler
   that performs DynamoDB and S3 I/O, so it cannot answer while the backend's
   thread pool is saturated - a timed-out `/health` means busy, not down.
   `/ping` is async on purpose for exactly this case, and
   `/health/threadpool` reports `in_use` / `capacity` / `queue_depth`. Note also
   that `/api/v1/health` does **not** exist and returns 404: the health router is
   mounted without the API prefix, so `/health` and `/ping` are served at the
   root only.

For local development:
```bash
export AWS_PROFILE=your-profile
export AWS_REGION=us-east-1
cd platform/control_plane/backend
source venv312/Scripts/activate
# src/main.py does `from core.config import ...`, so `src` must be ON the path
# rather than be a package prefix. `src.main:app` dies with
# ModuleNotFoundError: No module named 'core'. This matches the Dockerfile,
# which sets PYTHONPATH=/app/src and runs `uvicorn main:app`.
PYTHONPATH=src python -m uvicorn main:app --reload --port 8000
```

Verify live data:
```bash
curl http://localhost:8000/api/v1/govern/agentcore/agents | jq '.live'
# Should return: true
```

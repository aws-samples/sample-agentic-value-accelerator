# AVA Govern IAM Setup

This directory contains the IAM role configuration for deploying AVA Govern into your AWS account.

## Why This Approach?

This follows AWS Well-Architected Framework security best practices:

| Practice | Benefit |
|----------|---------|
| **IAM roles over access keys** | No long-lived credentials to rotate or risk leaking |
| **Attached to compute** | Credentials never touch disk or environment variables |
| **Least privilege** | Read-only access scoped to specific services |
| **Infrastructure as code** | Auditable, repeatable, version controlled |

## Quick Start

### Option 1: AWS Console (One-Click)

1. Open the [CloudFormation Console](https://console.aws.amazon.com/cloudformation)
2. Click **Create stack** > **With new resources**
3. Select **Upload a template file**
4. Upload `ava-govern-role.yaml`
5. Fill in parameters:
   - **ComputeType**: Where AVA Govern will run (ecs, eks, ec2, lambda, apprunner)
   - **Enable*** options: Toggle which AWS services AVA Govern can read
6. Click **Create stack**
7. Note the **RoleArn** from the Outputs tab

### Option 2: AWS CLI

```bash
# Deploy with defaults (ECS, all capabilities enabled)
aws cloudformation deploy \
  --template-file ava-govern-role.yaml \
  --stack-name ava-govern-iam \
  --capabilities CAPABILITY_NAMED_IAM

# Deploy with specific options
aws cloudformation deploy \
  --template-file ava-govern-role.yaml \
  --stack-name ava-govern-iam \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides \
    ComputeType=eks \
    EnableCostExplorer=true \
    EnableBedrock=true \
    EnableCloudWatch=true \
    EnableCloudTrail=false

# Recommended: scope evaluation-output S3 reads to specific buckets.
# Left unset, that statement falls back to every bucket in THIS account
# (it is always bounded by aws:ResourceAccount, never cross-account).
# Pass BOTH ARNs per bucket so ListBucket and GetObject each resolve.
aws cloudformation deploy \
  --template-file ava-govern-role.yaml \
  --stack-name ava-govern-iam \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides \
    'EvaluationOutputBucketArns=arn:aws:s3:::my-eval-output,arn:aws:s3:::my-eval-output/*'

# Get the role ARN
aws cloudformation describe-stacks \
  --stack-name ava-govern-iam \
  --query 'Stacks[0].Outputs[?OutputKey==`RoleArn`].OutputValue' \
  --output text
```

## Configuring Your Compute Service

### ECS (Fargate or EC2)

In your task definition:

```json
{
  "family": "ava-govern",
  "taskRoleArn": "arn:aws:iam::123456789012:role/AVAGovernRole",
  "containerDefinitions": [...]
}
```

Or with Terraform:

```hcl
resource "aws_ecs_task_definition" "ava_govern" {
  family             = "ava-govern"
  task_role_arn      = "arn:aws:iam::123456789012:role/AVAGovernRole"
  # ...
}
```

### EKS (IAM Roles for Service Accounts)

1. Create an OIDC provider for your cluster (if not already done):

```bash
eksctl utils associate-iam-oidc-provider --cluster <cluster-name> --approve
```

2. Create a service account bound to the role the stack already created:

```bash
eksctl create iamserviceaccount \
  --cluster <cluster-name> \
  --namespace ava-govern \
  --name ava-govern-sa \
  --attach-role-arn arn:aws:iam::123456789012:role/AVAGovernRole \
  --approve
```

Use `--attach-role-arn`, not `--attach-policy-arn`. Every policy in
`ava-govern-role.yaml` is an `AWS::IAM::Policy`, which is an **inline** policy on
`AVAGovernRole` — inline policies have no ARN, so
`--attach-policy-arn arn:aws:iam::<acct>:policy/AVAGovernCostExplorer` refers to a managed
policy that does not exist and fails with `NoSuchEntity`. The permissions are already on the
role; the service account only needs to be pointed at it.

They are inline deliberately: the template defines 12 policies and the default quota is
**10 managed policies per role**, so a managed-policy version would not attach.

3. Use the service account in your deployment:

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ava-govern-sa
  namespace: ava-govern
  annotations:
    eks.amazonaws.com/role-arn: arn:aws:iam::123456789012:role/AVAGovernRole
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ava-govern
spec:
  template:
    spec:
      serviceAccountName: ava-govern-sa
      containers:
        - name: ava-govern
          # ...
```

### EC2

1. Launch the instance with the instance profile:

```bash
aws ec2 run-instances \
  --image-id ami-xxxxx \
  --instance-type t3.medium \
  --iam-instance-profile Name=AVAGovernInstanceProfile
```

Or attach to an existing instance:

```bash
aws ec2 associate-iam-instance-profile \
  --instance-id i-xxxxx \
  --iam-instance-profile Name=AVAGovernInstanceProfile
```

### Lambda

Set the execution role in your function configuration:

```bash
aws lambda update-function-configuration \
  --function-name ava-govern \
  --role arn:aws:iam::123456789012:role/AVAGovernRole
```

### App Runner

In your App Runner service configuration:

```json
{
  "InstanceConfiguration": {
    "InstanceRoleArn": "arn:aws:iam::123456789012:role/AVAGovernRole"
  }
}
```

## Permissions Granted

**The glob notation below is a summary for orientation only. The template itself
contains no wildcard actions** - every action is spelled out, and
`backend/tests/test_govern_iam_action_inventory.py::test_no_wildcard_actions_in_the_template`
fails if that changes. Do not transcribe `ce:Get*` into a policy from this
table; read the template, or the action-by-action tables in
[`docs/ava-govern-iam-permissions.md`](../../docs/ava-govern-iam-permissions.md).

Re-measured 2026-10-26 after the never-called trim and the managed-policy conversion, by
parsing the template: **187 read actions across 59 statements in ten inline policies and
one managed policy**. The "before trim" column is kept because the drop is the whole story
of that change, and because a count that moves without explanation is how these tables rot.

| Policy | Kind | Read actions | Before trim | Covers |
|---|---|---|---|---|
| `AVAGovernSecurityServices` | **managed** | 57 | 58 | Security Hub, GuardDuty, Inspector, Macie, Detective, Access Analyzer, Security Lake, **and** IAM Identity Center, AWS Backup, Well-Architected / Resilience Hub / FIS / WAFv2, Artifact, Clean Rooms / Control Tower / DataZone / Firewall Manager, Security Agent, Continuum |
| `AVAGovernDataGovernance` | inline | 30 | 30 | Glue catalog and data quality, SageMaker inventory, S3 evidence-bucket posture, KMS metadata, resource tags |
| `AVAGovernOperations` | inline | 22 | 22 | Service Quotas, SSM inventory, Health, Trusted Advisor, EC2 Region discovery, API Gateway, Secrets Manager (list only), CodeCommit |
| `AVAGovernCloudWatch` | inline | 15 | 20 | CloudWatch metrics and alarms, CloudWatch Logs, X-Ray |
| `AVAGovernComplianceAudit` | inline | 14 | 14 | AWS Config, Audit Manager, Organizations, Verified Permissions |
| `AVAGovernBedrock` | inline | 13 | 34 | Agents, models, guardrails, knowledge bases, flows, logging config, resource tags |
| `AVAGovernIAMRead` | inline | 9 | 9 | IAM policy analysis, including `iam:SimulatePrincipalPolicy` |
| `AVAGovernCloudTrail` | inline | 8 | 10 | CloudTrail and CloudTrail Lake |
| `AVAGovernCostExplorer` | inline | 8 | 13 | Cost Explorer |
| `AVAGovernAgentCore` | inline | 8 | 8 | AgentCore runtimes, gateways, memories, policy engines, workload identities, resource tags |
| `AVAGovernFinOpsExtended` | inline | 3 | 3 | Budgets, Compute Optimizer |

> `AVAGovernSecurityServices` at 57 actions across 19 statements is the largest policy by
> both action count and rendered size (3,326 characters), which is why it is the one that
> was converted to a **managed** policy and out of the role's inline budget - see
> [the size budget below](#how-this-template-fits-the-inline-policy-limit). It is still
> created by default and still grants exactly the same 57 actions; only the container
> differs. `AVAGovernBedrock` lost 21 of its 34 actions to the trim and is no longer in
> the top five.

**With default parameters, no write permissions are granted** and AVA Govern
cannot create, modify, or delete any resources.

### Write actions are opt-in (`EnableWriteActions`, default `false`)

Setting `EnableWriteActions=true` creates one additional policy,
`AVAGovernWriteActions` - **15 statements, 22 actions**. It is the only policy on
the role that can write.

> **Use `list-attached-role-policies`, not `list-role-policies`.**
> `AVAGovernWriteActions` is an `AWS::IAM::ManagedPolicy`, so
> `aws iam list-role-policies --role-name AVAGovernRole` will **never** show it
> and a reviewer running that command sees a role that appears to grant no writes
> at all. The correct check is:
>
> ```bash
> aws iam list-attached-role-policies --role-name AVAGovernRole
> ```
>
> An earlier revision of this section named `list-role-policies` here. Several
> documents in this repo made the same mistake.

**Four of these statements write into the GOVERNED account**, not into AVA's own
resources. That is deliberate - the kill switch has to be able to stop an agent -
but it means `EnableWriteActions=true` is not a cosmetic flag:

| Sid | Action | Bound to |
|---|---|---|
| `FleetKillSwitchRolePolicy` | `iam:PutRolePolicy`, `iam:DeleteRolePolicy` | **Governed account.** Five agent-execution-role name patterns in this account. The HKMA R.4.3 kill switch. **The template contains no `Effect: Deny` statement anywhere** (verified: zero occurrences), so role-name prefixing is the only bound. |
| `FleetPolicyEnforcementMode` | `bedrock-agentcore:UpdatePolicy` | **Governed account.** `*`. Moves a Cedar policy engine between enforcement modes. |
| `ScopeAttributionTagWrite` | `bedrock-agentcore:TagResource`, `bedrock:TagResource` | **Governed account.** `*`. Writes the use-case scope tag. `UntagResource` is deliberately not granted. |
| `FleetGuardrailPatternFilter` | `bedrock:CreateGuardrailVersion`, `bedrock:UpdateGuardrail` | **Governed account.** `guardrail/*` in this account. `UpdateGuardrail` is a **full replacement** - any policy block not resent is dropped while the call returns success. |
| `AgentCoreTracingLogDelivery` | `logs:CreateLogGroup` | `/aws/vendedlogs/bedrock-agentcore/*` only. |
| `AgentCoreTracingDeliveryWiring` | `logs:PutDeliverySource`, `logs:PutDeliveryDestination`, `logs:CreateDelivery` | The delivery-source / destination / delivery ARNs in this account. |
| `TransactionSearchEnablement` | `xray:UpdateTraceSegmentDestination` | `*` - X-Ray defines no matching resource type. |
| `GuardrailInvocation` | `bedrock:ApplyGuardrail` | Guardrails in this account. Billable, but mutates nothing. |
| `CloudWatchCustomMetrics` | `cloudwatch:PutMetricData` | The `AVA/LLMQuality` namespace only, enforced by a `Condition`. |
| `CloudWatchDashboardsAndAlarms` | `cloudwatch:PutDashboard`, `cloudwatch:PutMetricAlarm` | Unbounded. Both overwrite by name, so this can replace an existing dashboard or alarm. |
| `CloudWatchDeleteOwnAlarms` | `cloudwatch:DeleteAlarms` | Alarms named `AVA-*` only, so it can delete only what it created. |
| `AvaEventBusWrite` | `events:PutEvents` | AVA's own bus, scoped by `WorkloadResourcePrefix`. |
| `AvaPipelineExecution` | `states:StartExecution` | AVA's own state machine, scoped by `WorkloadResourcePrefix`. |
| `AvaPipelineExecutionRead` | `states:DescribeExecution`, `states:GetExecutionHistory` | Reads, grouped here only because they share the execution ARN shape. |
| `ServiceQuotaRequests` | `servicequotas:RequestServiceQuotaIncrease` | Reviewed by AWS Support; modifies no resource. |

`s3:PutObject` is **not** granted even with the flag on (verified: the only
occurrence in the template is inside a comment). `bedrock:CreateGuardrail` and
`bedrock:DeleteGuardrail` are also not granted, and
`backend/tests/test_govern_guardrail_mechanism_scope.py` fails if either appears.

Leave the flag `false` unless you need the kill switch, scope tagging, guardrail
testing, tracing enablement, alarm provisioning, or quota requests. Full detail:
[`docs/ava-govern-iam-permissions.md`](../../docs/ava-govern-iam-permissions.md).

## How this template fits the inline policy limit

**Measured and FIXED 2026-10-26. The template now deploys; it did not before.**

IAM caps the **aggregate** size of a role's **inline** policies at **10,240 characters**.
All eight capability `Enable*` parameters default to `'true'`
(`ava-govern-role.yaml:149-204`), so a default `create-stack` renders every capability
policy. That aggregate was over the cap and the stack failed with `LimitExceeded`. It is
now **7,594 - under by 2,646**.

| | inline policies | statements | actions | characters | vs 10,240 cap |
|---|---|---|---|---|---|
| As found | 11 | 59 | 221 | 11,877 | over by 1,637 |
| After trimming never-called actions | 11 | 59 | 187 | 10,920 | over by 680 |
| After converting one policy to managed | 10 | 40 | 130 | **7,594** | **under by 2,646** |

These are exact rendered figures, not floors. The template is parsed, the capability
conditions resolved at their declared defaults, `!Sub`/`!Ref`/`!If` rendered, pseudo
parameters substituted at their real widths (`${AWS::AccountId}` is 12 characters,
`${AWS::Partition}` is 3), each `PolicyDocument` serialised as minified JSON including
its `Condition` blocks, and whitespace outside string literals removed - because the IAM
quota reference states that IAM "doesn't count white space when calculating the size of a
policy". The earlier floor of "at least 11,865" published here was sound: the true
pre-trim figure was 11,877, the 12-character difference being the `Condition` blocks that
the floor method deliberately excluded.

**Only `AWS::IAM::Policy` resources count against this budget.** Managed policies sit
entirely outside it, with their own **6,144 characters per policy**. The template now
has two, both conditional, against a default quota of 10 attachments per role:

| Managed policy | Characters | vs 6,144 cap | Created when |
|---|---|---|---|
| `AVAGovernSecurityServices` | 3,326 | 2,818 to spare | `EnableSecurityServices=true` (default) |
| `AVAGovernWriteActions` | 2,750 | 3,394 to spare | `EnableWriteActions=true` (default **false**) |

### The fix was a relocation, not a reduction

Converting `SecurityServicesPolicy` from `AWS::IAM::Policy` to
`AWS::IAM::ManagedPolicy` removed 3,326 characters from the inline budget without
removing a single permission. **The role's effective permission set is byte-for-byte
identical**, verified across every measure the inventory gate produces: 209 action
strings granted, 187 granted without opting in to writes, 184 Govern reads granted, 49
denied, 3 never called. Only the container changed.

What changed in the template, exactly, and nothing else did:

- `Type: AWS::IAM::Policy` became `Type: AWS::IAM::ManagedPolicy`.
- `PolicyName: AVAGovernSecurityServices` became `ManagedPolicyName:
  AVAGovernSecurityServices`. The name is unchanged; only the property differs, because
  that is what the managed resource type calls it.
- A `Description` was added, which managed policies support and inline policies do not.
  It is metadata and is not part of the policy document, so it does not consume the
  6,144 budget.
- **All 19 statements and all 57 actions are unchanged**, as is the attachment:
  `Roles: [!Ref AVAGovernRole]` is the same property with the same meaning on both types.

**The capability gating is unchanged and this is not an inference.** A resource-level
`Condition` is a CloudFormation construct that works on any resource type;
`AVAGovernWriteActions` in this same template has always been a `ManagedPolicy` carrying
`Condition: UseWriteActions`. `Condition: UseSecurityServices` behaves identically, so
`EnableSecurityServices=false` still creates no policy at all.

**No new deployment requirement.** `ManagedPolicyName` needs `CAPABILITY_NAMED_IAM`,
which this stack already required for `RoleName: AVAGovernRole` and for the existing
managed policy. Every deploy command in this README already passes it.

**Do not convert further policies.** One conversion clears the cap with 2,646 characters
of headroom; each additional one widens the blast radius for no measured benefit.

### What the trim removed, and what it could not

34 granted-but-never-called actions were removed from the inline policies, worth 957
characters. They were derived from `backend/tests/test_govern_iam_action_inventory.py`'s
inventory and each one independently confirmed by grepping `backend/src` for its
snake_case operation name: zero call sites apiece. Per policy: BedrockPolicy 21,
CloudWatchPolicy 5, CostExplorerPolicy 5, CloudTrailPolicy 2, SecurityServicesPolicy 1.

A census of 37 never-called actions does **not** decompose into 37 trimmable ones, and
the difference matters:

- **34** were in inline policies. Removed. These are the only ones that moved the number.
- **2** (`bedrock:TagResource`, `cloudwatch:DeleteAlarms`) are in the opt-in managed
  write policy, which defaults to OFF. Removing them saves zero characters, and both are
  the deliberate second half of a granted pair - `cloudwatch:PutMetricAlarm` is granted,
  so dropping `DeleteAlarms` would leave the role able to create alarms it can never
  clean up, and `bedrock:TagResource` is the classic-Bedrock-agent half of use-case scope
  attribution. **Left in place.**
- **1** (`sts:TagSession`) is in the role's **trust policy**, not a permission policy. The
  template's own comment says it "is required alongside `sts:AssumeRole`". It appears in a
  census of granted actions only because that census is a text scan that cannot tell a
  permission document from an `AssumeRolePolicyDocument`. **Never remove it.**

Trimming unused grants was therefore never going to be sufficient on its own: 957
characters recovered against 1,637 needed, with nothing left to cut that the code does
not call. That is what forced the structural fix above. **The trim was still worth
doing** - it is a real privilege reduction and it is why the inline aggregate now sits at
7,594 rather than 8,551.

The current **inline** breakdown, largest first: DataGovernance 1,946; Operations 1,444;
ComplianceAudit 983; Bedrock 826; CloudWatch 608; CloudTrail 452; AgentCore 409;
CostExplorer 346; IAMRead 295; FinOpsExtended 285. Total 7,594.

**If you still need to shed inline characters**, decline capabilities you do not use -
`EnableDataGovernance=false` is now the largest single saving at 1,946. Govern degrades
honestly on whichever surfaces you decline, so that trades panels for headroom. What you
must **not** do is trim actions the code calls: that turns a loud `LimitExceeded` at
deploy time into a panel that silently reads `live: false` in front of a customer.

Two gates measure this in CI, and both were verified able to fail before being relied on:

- `test_the_inline_policy_aggregate_fits_and_does_not_grow` renders the inline policies
  and asserts the aggregate is under IAM's 10,240 cap, under the measured ceiling of
  7,594, and **not far under it either** - shrinking the template must tighten the
  ceiling, or a stale allowance quietly re-opens the headroom.
- `test_no_managed_policy_exceeds_its_own_cap` asserts every managed policy fits 6,144.
  This exists because the fix MOVED a policy into that budget: escaping one cap is only a
  fix while it stays under the other, and the inline gate would stay green either way.

Earlier revisions of this README put the figure "near 8-9 KB" and
`docs/ava-govern-iam-permissions.md` put it at 9,480 with 760 characters of
headroom. Both were correct when measured, against roughly 170 actions; the
template spelled out 243 before this trim and 209 after it. **Re-measure rather than
quoting any of these numbers.**

## Deploying this role changes who calls `sts:AssumeRole` elsewhere

**Read this if you use Frontier Agents console federation.** It breaks on deployment and
nowhere earlier, and no test or demo can catch it.

`POST /api/v1/frontier-agents/console-url` mints an AWS console federation URL by calling
`sts:AssumeRole` on `FRONTIER_AGENTS_FEDERATION_ROLE_ARN`. That call is made by whatever
identity the backend is holding:

| `AVA_GOVERN_ROLE_ARN` | Who calls `sts:AssumeRole` on the federation role |
|---|---|
| unset (default) | the compute role — the ECS task role, EC2 instance profile, etc. |
| set to this role | **this role** — the federation becomes a chain, `AVAGovernRole` → federation role |

So setting `AVA_GOVERN_ROLE_ARN` changes the caller, and two things must then hold:

1. **The federation role's trust policy must name this role as a principal.** A trust
   policy that names only the ECS task role is the usual starting point and it will fail,
   because the task role is no longer who is asking.

   ```json
   { "Effect": "Allow",
     "Principal": { "AWS": "arn:aws:iam::<account>:role/AVAGovernRole" },
     "Action": "sts:AssumeRole" }
   ```

2. **This role needs `sts:AssumeRole` on the federation role ARN.**

**Neither is in `ava-govern-role.yaml`, deliberately.** The federation role is not created
by this stack, its ARN is deployment-specific, and granting `sts:AssumeRole` would widen a
read-only role for a feature that is off by default — nothing in `docker-compose.yaml`
sets `FRONTIER_AGENTS_FEDERATION_ROLE_ARN`. Add both only when you enable the feature,
following the `EnableWriteActions` opt-in pattern.

**Chaining from the scoped role is the correct behaviour, not a workaround.** It is the
least-privilege path: the console session is minted by the narrow role rather than by a
wider compute identity. And the failure mode is the safe one — `AssumeRole` returns
`AccessDenied` rather than quietly federating as something broader. There is no path where
a missing trust statement produces a *wider* session.

**How the failure presents.** HTTP 500 with a response body naming both requirements, and
a backend log line of the form:

```
AssumeRole on arn:aws:iam::************:role/<federation-role>, attempted by
arn:aws:iam::************:role/AVAGovernRole, failed: ...
```

Both ARNs are masked (`mask_arn` / `mask_aws_error`, in that order) because a botocore
`AccessDenied` message quotes the account id and both role names, and a log is not exempt
from that rule. The log still names **which** role could not assume **which**, so
"the caller lacks `sts:AssumeRole`" and "the federation role does not trust the caller"
stay distinguishable — they are different fixes.

One more consequence: AWS caps a role **chain** at a 3600-second session regardless of the
target role's `MaxSessionDuration`, so the console session cannot exceed one hour once
`AVA_GOVERN_ROLE_ARN` is set.

## Relationship to `environments/dev` (read this before deploying either)

This template and the Terraform dev root each create a role, the two permission sets are
**disjoint**, and no Terraform in this repo references this file. Applying only one of them
produces a control plane that half works, in a way that is easy to miss.

Counts re-measured 2026-10-26 from the template text:

| | `iam/ava-govern-role.yaml` (this stack) | `environments/dev` (`aws_iam_role.backend_task`) |
|---|---|---|
| Bedrock | **34** read actions (`ListAgents`, `ListGuardrails`, inventory, `ListTagsForResource`) | 4 actions, **inference only** (`InvokeModel`, `ListFoundationModels`) |
| Cost Explorer / Budgets | `ce` (13), `budgets` (1), `compute-optimizer` (2) | none |
| CloudWatch / Logs / X-Ray | 20 actions | none |
| CloudTrail | **10** actions (7 trail reads + 3 Lake query) | none |
| Security Hub, GuardDuty, Macie, Inspector, Access Analyzer, Detective, Security Lake — **plus** Identity Center, Backup, Well-Architected / Resilience Hub / FIS / WAFv2, Artifact, Clean Rooms / Control Tower / DataZone / FMS, Security Agent, Continuum | **58** actions across 19 statements | none |
| Config, Audit Manager, Organizations, Verified Permissions | 14 actions | none |
| AgentCore | **8** actions here, **11** on the role in total (`ListPolicySummaries` is in the security policy; `TagResource` and `UpdatePolicy` are in the opt-in write policy) | none |
| Glue, KMS, SageMaker, S3, Tagging | **30** actions | none |
| Service Quotas, Health, Support, SSM, EC2, API Gateway, Secrets Manager (list only), CodeCommit | **22** actions | none |
| IAM read | 9 actions | none |
| **DynamoDB** | **none** | the control-plane tables, by enumerated ARN |
| **S3 / ECS / Secrets Manager** | limited | the control plane's own buckets, services and secrets |

> The previous version of this table read 33 / 6 / 18 / 7 / 23 / 18 and omitted
> the IAM row entirely. It understated the security policy by **40 actions**,
> which is also why the "near 8-9 KB" size figure below it was so far out.

So: this stack can read a customer's AI estate but cannot touch AVA's own tables; the dev
task role can run AVA but reads almost nothing Govern needs. A `terraform apply` alone yields
a control plane where every Govern panel degrades to `live=false`. That degradation is now
honest — it says which call was denied instead of rendering a fabricated zero — but it is
still a broken deployment, and "Security Hub unavailable" reads like a customer
misconfiguration rather than a missing grant.

**These two roles cannot be merged, and until 2026-10-26 this stack did not even fit on
its own.** It fits now. Measured against the template after the never-called trim and the
managed-policy conversion: **209 permission-action strings**, of which **130 are inline
across 40 statements for an aggregate of 7,594 characters against the 10,240 limit -
under by 2,646**, with 57 more in the `AVAGovernSecurityServices` managed policy (3,326
of its own 6,144) - see
[the size budget above](#how-this-template-fits-the-inline-policy-limit). The dev root's
DynamoDB policy enumerates every table ARN plus `/index/*`, so merging it in would eat
that headroom immediately, which is a further reason not to.

The attachment quota was **not** the wall this section once described: only the largest
policy needed to move. The template now attaches **two** managed policies against a
default quota of 10. The earlier framing of "12 policies against a quota of 10" assumed
every inline policy had to be converted at once, which the arithmetic never required.

> The earlier figures here were "172 action entries, ~4,795 characters ... near 8-9 KB".
> They were a measurement of a smaller template and they implied headroom that no longer
> exists.

### What to actually do

- **Deploying AVA into your own account** — **first get this stack under the inline limit**
  (decline unused capabilities, or convert `AVAGovernSecurityServices` to a customer managed
  policy), then deploy it with `ComputeType=ecs`. After that, run the Govern services under
  this role and the control plane under Terraform's. Putting both policy sets on one role
  needs a Service Quotas increase and is not wired up.
- **Just running the demo locally** — nothing here applies. `docker compose` uses your AWS
  CLI credentials directly, which is why the demo account has never had an `AVAGovernRole`
  and Govern still reads live data. Re-verified 2026-10-26:
  `aws iam get-role --role-name AVAGovernRole` returns `NoSuchEntity`, and
  `aws sts get-caller-identity` returns an IAM **user** ARN, not an assumed role — so
  nothing measured against this environment has ever exercised the codified role.
- **Auditing what a deployment can see** — this table is a summary; `ava-govern-role.yaml`
  is authoritative for the read surface, and `environments/dev/main.tf`'s
  `aws_iam_role_policy.backend_task_*` resources for the write surface.

## Local Development

For local development, AVA Govern uses your AWS CLI credentials. Ensure you have:

```bash
# Verify credentials
aws sts get-caller-identity

# Ensure your user/role has similar permissions
# Or use aws-vault / granted for temporary credentials
aws-vault exec my-profile -- npm run dev
```

## Updating the Role

To add new capabilities later:

```bash
aws cloudformation update-stack \
  --stack-name ava-govern-iam \
  --template-body file://ava-govern-role.yaml \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides EnableCloudTrail=true
```

## Deleting the Role

```bash
aws cloudformation delete-stack --stack-name ava-govern-iam
```

## Troubleshooting

### "Access Denied" errors

1. Verify the role is attached to your compute:
   ```bash
   # For EC2
   curl http://169.254.169.254/latest/meta-data/iam/security-credentials/
   
   # For ECS
   curl $AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
   ```

2. Check the role's policies. **Both commands are needed** — the capability
   policies are inline and `AVAGovernWriteActions` is managed, so either command
   alone reports an incomplete picture:
   ```bash
   aws iam list-role-policies          --role-name AVAGovernRole   # the 11 capability policies
   aws iam list-attached-role-policies --role-name AVAGovernRole   # AVAGovernWriteActions
   ```

3. Confirm the action you think is missing is a real IAM action before granting
   it. The operation name is often not the action name — `DescribeBudgets`
   authorizes as `budgets:ViewBudget`, `GetBucketEncryption` as
   `s3:GetEncryptionConfiguration`, `GetRestApis` as `apigateway:GET`, and both
   `ListFindings` and `ListFindingsV2` as `access-analyzer:ListFindings`. A
   policy naming an action IAM does not recognise reviews clean and authorizes
   nothing. `backend/tests/test_govern_iam_action_inventory.py` holds the
   verified mapping tables.

### The role is attached, nothing is denied, and the panels are still empty

This is almost always a **Region** problem, not a permissions problem, and it
cannot present as an error: a per-region AWS call against the wrong Region
returns 200 with that Region's smaller or empty inventory. The Operations Hub
once reported a 1-agent fleet against a real fleet of 36 this way, under a Live
badge.

**This role is exercised against tier 2, the governed fleet** — `GOVERN_AWS_REGION`
— not against `AWS_REGION`, which is where AVA's own tables live.

**Corrected 2026-12-08: this said "The two are different Regions in the demo account
(`us-east-2` control plane, `us-east-1` governed fleet)".** The control-plane half was
false. Both Terraform roots default `aws_region` to **us-east-1**
(`infrastructure/variables.tf:4` and `infrastructure/environments/dev/variables.tf:59`,
read 2026-12-08), and the **deployed** control plane reads **us-east-1** — measured
2026-12-07 from task definition `ava-cp-dev-110193-task:28` (all 4 running tasks on that
revision set `AWS_REGION=us-east-1` and `AWS_DEFAULT_REGION=us-east-1`); not independently
re-verified here. `us-east-2` is the LOCAL-COMPOSE region only, pinned in
`docker-compose.override.yaml`. So in the demo account today tier 1 and tier 2 resolve to
the SAME Region, us-east-1 — which does not make them the same variable, and a wrong-region
read still returns 200 with the wrong inventory rather than an error.

They stay separate parameters, so check both, and assert the pair with
`REGION_TIERS_EXPECTED=control=<region>,governed=<region>` so a mismatch stops
the backend instead of degrading a dashboard. Full model:
[`../README.md`](../README.md#region-model-three-tiers-do-not-collapse-them).

> **Git Bash:** prefix `aws logs` calls with `MSYS_NO_PATHCONV=1`, or a log group
> name like `/aws/bedrock/model-invocations` is rewritten to a local filesystem
> path and the API returns a misleading `AccessDeniedException` — which reads
> exactly like the permissions problem you are trying to diagnose.

### Cost Explorer shows "not enabled"

Cost Explorer must be enabled in your account (one-time setup):
1. Go to [AWS Cost Management Console](https://console.aws.amazon.com/cost-management)
2. Click **Enable Cost Explorer**
3. Wait 24 hours for data to populate

### Bedrock not available

Bedrock is not available in all regions. Ensure you're deploying to a [supported region](https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock-regions.html).

## Account posture changes applied outside Terraform, 2026-10-26

Three account-level changes were made by CLI against the reference account. **Each
carries a limit that must not be overstated when it is shown to a customer**, and all
three are exposed to IaC drift.

### DRIFT WARNING - read this before any `terraform apply`

None of the three changes below was made through Terraform. Two consequences, and the
second is the dangerous one:

**1. A rebuild from clean state will not recreate them.** There is no `aws_kms_key` for
the EUC digest key, no `kms_key_id` on the EUC log group, and no cost-allocation-tag
resource anywhere in `infrastructure/`. A fresh account built from IaC comes up with an
unencrypted digest log group and no per-use-case cost attribution.

**2. A `terraform apply` against the EXISTING account would turn PITR back OFF on six of
the nine audit tables.** This is not hypothetical drift, it is declared state that
disagrees with what was just applied. Measured in
`infrastructure/environments/dev/main.tf`:

| Audit table | Declared in dev root | A `terraform apply` would |
|---|---|---|
| `govern-compliance` | `point_in_time_recovery { enabled = true }` | keep it ON |
| `govern-operations` | `point_in_time_recovery { enabled = true }` | keep it ON |
| `govern-validation-panel` | `enabled = true`, via the `control_plane` `for_each` | keep it ON |
| `govern-audit` | **no block** | **revert to OFF** |
| `govern-conformance` | **no block** | **revert to OFF** |
| `govern-sr26` | **no block** | **revert to OFF** |
| `govern-enforcement` | **no block** | **revert to OFF** |
| `govern-a2a-trust` | **no block** | **revert to OFF** |
| `govern-graduation` | **no block** | **revert to OFF** |

An `aws_dynamodb_table` with no `point_in_time_recovery` block is managed to the provider
default, which is disabled - so those six would be silently taken back to
`PITR=DISABLED`, re-opening the exact tamper-evidence gap that the AGENTSEC05 assessment
rated Level 2. It would not look like a regression in a plan review; it reads as
Terraform correcting drift.

Note the other direction too, because it says something about the account: the three
tables that DO declare `enabled = true` were measured live as `DISABLED`. The live state
had already drifted away from declared intent before any of this work, so for those three
the change reconciled reality to IaC rather than diverging from it.

**Where these would be declared, if they are to be declared.** Named so the decision is
cheap, NOT added here - adding them was not authorised and the dev root prompts for
`var.govern_aws_region`, so it is not a safe place to be making unrequested edits:

| Change | File | Resource / attribute |
|---|---|---|
| PITR on the 6 undeclared tables | `infrastructure/environments/dev/main.tf` | add `point_in_time_recovery { enabled = true }` to each `aws_dynamodb_table` |
| The EUC CMK | new, alongside the log group | `aws_kms_key` + `aws_kms_alias` |
| CMK on the log group | wherever the EUC group becomes managed | `aws_cloudwatch_log_group.kms_key_id` |
| Cost-allocation tag | dev root or a billing root | `aws_ce_cost_allocation_tag` (`tag_key`, `status = "Active"`) |

The EUC log group itself is currently in **no** `.tf` file at all - verified, zero
references to `/ava/govern/euc` or `agent-digest` across the repo's Terraform - so it is
created imperatively and nothing would reconcile its encryption either way.

### 1. A customer-managed CMK on the EUC device-digest log group

Log group `/ava/govern/euc/agent-digest` in **us-east-2** had no `kmsKeyId`; the EUC README
calls encryption "not optional". It is now encrypted with a purpose-built CMK.

- Alias `alias/ava-govern-euc-digest`, **newly created**, symmetric `SYMMETRIC_DEFAULT`,
  in us-east-2.
- Key policy intent: account root retains `kms:*`; the `logs.us-east-2.amazonaws.com`
  service principal is granted `kms:Encrypt`, `kms:Decrypt`, `kms:ReEncrypt*`,
  `kms:GenerateDataKey*`, `kms:Describe*`, conditioned with `ArnEquals` on
  `kms:EncryptionContext:aws:logs:arn` equal to that ONE log group's ARN. So the key is
  usable for nothing else, by design.
- Tagged `Project=ava`, `Environment=dev`, `ManagedBy=manual-aws-cli`, `Module=govern-euc`,
  `Purpose=euc-digest-log-encryption`.
- The only pre-existing customer CMK in the region, `alias/dataeventskms1`, was rejected on
  evidence rather than preference: its policy Id is `Key policy created by CloudTrail`, it
  grants only `cloudtrail.amazonaws.com`, and every decrypt grant is gated on
  `kms:EncryptionContext:aws:cloudtrail:arn`. CloudWatch Logs needs a different service
  principal and a different encryption context, so making it fit would have meant
  rewriting a live CloudTrail data-events key's policy.

> **LIMIT - this did not encrypt the log group's history.** `associate-kms-key` does not
> re-encrypt data already stored. AWS states it plainly: "After you associate a KMS key
> with a log group, all newly ingested data for the log group is encrypted using this key."
> The 2,248 bytes already in the group remain under CloudWatch's default server-side
> encryption, and `storedBytes` was 2,248 before the change and 2,248 after it. **This
> protects future device digests only.** Do not describe the log group as having been
> encrypted retroactively.

> **Residual risk, stated because it was not eliminated.** Ingestion-time encryption was
> not proven end to end. The only ways to prove it are to write an event into a live
> evidence log group, which would plant fabricated evidence, or to widen the key policy.
> Neither was acceptable. What WAS verified: the condition ARN is byte-identical to the
> log group's real `logGroupArn`, the service principal is the correct regional one, and
> the action set matches the AWS reference pattern. A typo in that ARN is the failure mode
> that would silently stop digest ingestion, and it is the thing that was checked.

### 2. Point-in-time recovery on the 9 audit-evidence tables

All nine tables named by `audit_evidence_table_names()`
(`backend/src/services/govern_audit_posture_service.py`) had PITR **disabled**. All nine
now have it enabled, in **us-east-2**. This is the tamper-evidence gap behind the
AGENTSEC05 assessment that rated the audit trail Level 2.

The nine are the authoritative set from that function, not a name-pattern match - note
that `fsi-control-plane-govern-marketplace` matches `govern-*` and is **not** in it:

| Table | Bytes | Items |
|---|---|---|
| `fsi-control-plane-govern-compliance` | 61,120 | 60 |
| `fsi-control-plane-govern-audit` | 29,002 | 21 |
| `fsi-control-plane-govern-operations` | 19,777 | 18 |
| `fsi-control-plane-govern-a2a-trust` | 4,036 | 10 |
| `fsi-control-plane-govern-conformance` | 0 | 0 |
| `fsi-control-plane-govern-sr26` | 0 | 0 |
| `fsi-control-plane-govern-enforcement` | 0 | 0 |
| `fsi-control-plane-govern-graduation` | 0 | 0 |
| `fsi-control-plane-govern-validation-panel` | 0 | 0 |

> **LIMIT - PITR is not retroactive and it bills.** The restore window begins at the
> moment of enablement; there is no recoverable state before it. Continuous-backup storage
> is billed per GB-month on table size, and these nine total about **114 KB**, so the cost
> is negligible today - but it scales with the tables, and the audit and compliance tables
> are the ones that grow.

> **STILL OPEN - deletion protection. "PITR enabled" does NOT mean "the table cannot be
> dropped".** All nine were measured with `DeletionProtectionEnabled=false` and all nine
> still have it. This was deliberately out of scope: only PITR was authorised, and
> deletion protection was not. Do not let the two be conflated in a control narrative -
> PITR protects the CONTENTS against corruption and bad writes within its window, and
> does nothing to stop `DeleteTable`. A dropped table takes its continuous backups with
> it. Of the 21 `fsi-control-plane-*` tables in us-east-2, **0 have deletion protection.**

### 3. The `ava:use-case-id` cost-allocation tag activated

`ava:use-case-id` (the single definition, `backend/src/core/use_case_scope.py:145`) was
discovered by Billing as a `UserDefined` tag with status `Inactive`. It is now `Active`.
This is the real fix for per-use-case cost attribution; it is a Billing activation, not a
code change.

Do not confuse it with `ava:use-case`, which is a corrected earlier spelling that must not
be reintroduced, and note that three sibling keys (`ava:purpose`, `ava:disposable`,
`ava-govern-seed`) remain `Inactive` and were deliberately left alone.

> **LIMIT - activation is not retroactive.** Cost allocation begins attributing from
> activation forward. Historical cost and usage data is not re-tagged, so no
> per-use-case breakdown exists for any period before 2026-10-26, and Cost Explorer will
> show the key as unavailable for earlier months. Allow up to 24 hours for the tag to
> appear in cost data.

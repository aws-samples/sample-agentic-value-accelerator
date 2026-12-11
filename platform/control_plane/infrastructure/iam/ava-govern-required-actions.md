# What AVA Govern Actually Needs From IAM

Scope: which AWS IAM actions the Govern backend calls, what the codified role grants, and
what degrades in the difference.

> ## RE-MEASURED 2026-10-26. Every headline number below moved.
>
> Taken by importing `backend/tests/test_govern_iam_action_inventory.py` and calling its
> own `_needed()`, `_granted()`, `_granted_by_policy()` and `_govern_writes()` — i.e. the
> gate's derivation, not a re-implementation of it. The full suite passes: **17 tests**.
>
> | Figure | 2026-10-23 (below) | 2026-10-26 (measured) | 2026-10-26 (after trim + conversion) |
> |---|---|---|---|
> | Distinct IAM actions reachable | 289 across 45 services | 330 across 59 services | **329** |
> | On a Govern **read** path | 194 | 234 | **233** |
> | Of those, granted by the template | 136 | 184 | **184** |
> | Of those, **denied** | 58 | 50 | **49** |
> | Govern **write** actions reachable | 20 | 20 | **20** |
> | Action strings in the template | 182 | 243 | **209** |
> | Policies the template defines | 12 | 12 | **12** (10 inline + 2 managed) |
> | `KNOWN_GAP` ledger entries | — | 56 | **55** (49 reads, 5 Govern writes, 1 non-Govern write) |
> | Distinct probe operations | 44 | 55 | **55** |
> | Granted and never called | 34 | 37 | **3** |
> | Rendered inline characters | — | 11,877 | **7,594** (cap 10,240, under by 2,646) |
> | Tests in the gate | 9 | 15 | **17** |
>
> **Reading the third column.** Two independent changes land in it, and separating them
> matters because they move different rows:
>
> *The `ListFindingsV2` correction* removes exactly one PHANTOM action from four rows.
> `access-analyzer:ListFindingsV2` was being derived as an action in its own right; there
> is no such IAM action, and both operations authorize under `access-analyzer:ListFindings`
> (stated in identical words on both AWS operation reference pages). It now maps onto
> `ListFindings`, which the inventory already carried from other call sites, so the two
> merge: reachable 330 -> 329, read path 234 -> 233, denied 50 -> 49, `KNOWN_GAP` 56 -> 55.
> Nothing was granted or removed to achieve that - a false entry stopped being counted
> twice. The DOC was right about this before the gate was; item 3 below said so while
> `test_govern_iam_action_inventory.py` still carried the phantom in `KNOWN_GAP`, where it
> could never fail because a ledger entry asserts nothing.
>
> *The never-called trim* removes 34 real actions from the inline policies: template
> strings 243 -> 209, granted-and-never-called 37 -> 3, rendered inline 11,877 -> 10,920.
>
> *The managed-policy conversion* moves `SecurityServicesPolicy` from
> `AWS::IAM::Policy` to `AWS::IAM::ManagedPolicy`, which removes 3,326 characters from
> the role's inline budget without touching a single grant: rendered inline 10,920 ->
> **7,594**, under the 10,240 cap. It changes no row in the table above except the
> character count and the inline/managed split, which is the point of it.
>
> **Granted-reads holds at 184 across all three columns, and that is the load-bearing
> number here** - it is the evidence that neither the trim nor the conversion removed
> anything the code calls. The conversion is verifiably permission-neutral: 209 granted,
> 187 granted-without-opt-in, 184 Govern reads granted, 49 denied and 3 never called are
> each identical before and after it.
>
> The 3 never-called actions that remain are deliberate: 2 sit in the opt-in managed write
> policy (where they save no inline characters and each is the second half of a granted
> pair - and `bedrock:TagResource` in particular is how `ava:use-case-id` reaches classic
> Bedrock agents, so removing it would break the per-use-case cost attribution activated
> on 2026-10-26) and 1 is `sts:TagSession` in the role's TRUST policy, which the
> template's own comment records as required.
>
> **The gap narrowed from 58 to 50 because grants were added, not because calls were
> removed** — the reachable surface grew by 41 actions at the same time. The template's
> 184 granted reads is now the exact complement of the 50 denied, and the denied set is
> byte-identical to the read half of `KNOWN_GAP` (asserted, not assumed).
>
> **Three claims in the body below are now WRONG rather than merely stale**, and each is
> corrected in place where it appears:
> 1. §1 and §7 call the `agent-registry` IAM prefix "not verified" / "a guess". **It is
>    verified** — `agent-registry`, per the service-authorization reference page
>    `list_agent-registry.html`.
> 2. §3a lists `bedrock-agentcore:ListTagsForResource` and `bedrock:ListTagsForResource`
>    as the highest-value gap. **Both were granted on 2026-10-26** and are no longer gaps.
> 3. §3a and §7 treat `access-analyzer:ListFindingsV2` as an ungranted action. **There is
>    no such IAM action** — see §3a.
>
> **Also newly measured and not in the body below: the template did not fit the IAM
> inline-policy limit, and now does.** See
> [`README.md`](README.md#how-this-template-fits-the-inline-policy-limit).
> §4's premise — that a regrouped policy would fit in one inline document — was the right
> instinct about the wrong budget. As found, the template was over the cap at **11,877
> characters against 10,240**, a deployment blocker rather than a tidiness argument.
> Removing the 34 never-called inline actions recovered 957 characters where 1,637 were
> needed, so trimming unused grants was never a sufficient fix on its own. What fixed it
> was converting `AVAGovernSecurityServices` (3,326 characters, the largest policy) to
> `AWS::IAM::ManagedPolicy`, taking the inline aggregate to **7,594, under by 2,646**,
> with the role's effective permissions unchanged.

Everything below this line was measured on **2026-10-23** unless a note says otherwise.
Treat an unannotated number in it as a 2026-10-23 snapshot, not as current state.

> **Two of the three defects below are now closed in code. Update, 2026-10-23.**
>
> | Was | Now |
> |---|---|
> | §2 "There is no code path that could use a scoped role" | **`core/aws_clients.py` is that path.** `AVA_GOVERN_ROLE_ARN` selects a role to assume; credentials are cached and refreshed before expiry; a failed assumption raises `RoleAssumptionError` and **never falls back to ambient credentials**. The three region tiers are enforced and tested through it. Wired on `govern_agentcore_service`, `govern_security_service`, `govern_data_catalog_service`; the other ~210 `boto3.client` sites still build ambient clients. |
> | §6.4 "`paginate_bounded` discards the error code at 48 call sites" | **`PageResult` carries `error_code`, `api` and `service`**, plus `denied`, `denied_action` and a shared `denial_note()`. Additive, so all 48 callers are unaffected; 3 of 11 caller modules now surface the attribution. |
> | §3b "7 of 11 ARN-scoped statements are region-pinned" | **Fixed in `ava-govern-role.yaml`.** Nine statements widened to a region wildcard (seven verified by simulation, plus two the original pass missed); one more widened by reasoning because the simulator refuses GuardDuty detector ARNs. No `${AWS::Region}` remains in the template. The 184 granted **action** strings are byte-identical - only `Resource` scoping changed. Not applied: no stack exists. |
>
> §3a's 58-action gap is **still open** - closing it is a policy change, not a code change,
> and the two defects above are what had to land first for it to be worth closing.

**Read `ava-govern-role.yaml` for what is currently granted. Read this for what is
needed.** The two are not the same set and the gap is **50** actions wide as of
2026-10-26 (58 when the body below was written).

> Every account id in this document is the placeholder `123456789012`. No real identifier
> appears here, and none was written to disk at any point in producing it.

---

## 0. The one-paragraph version

> Superseded by the 2026-10-26 table at the top of this file: the current figures are
> **330 actions across 59 services, 234 on a read path, 184 granted, 50 denied.** The
> paragraph below is the 2026-10-23 reading and is kept because its *reasoning* — why the
> failure mode is silent, and why no deployed role exists to observe it against — is
> unchanged.

Govern's backend can reach **289 distinct IAM actions across 45 services**; **194** of them
are on a Govern *read* path. `infrastructure/iam/ava-govern-role.yaml` grants **136** of
those 194. The other **58 are denied** — confirmed twice, by static diff and by
`iam:SimulateCustomPolicy` against the rendered policy documents, with zero disagreement
between the two methods. Separately, **7 of the 11 ARN-scoped statements in that template
are pinned to `${AWS::Region}`**, so they fail for any governed region other than the one
the CloudFormation stack was created in — and `core/region_config.py` tier 2 is explicitly
multi-region. None of this has ever been observed in practice, because **no deployed role
exists**: the backend runs as a developer IAM user holding `AdministratorAccess`, under
which no permission gap can surface.

The failure mode is safe but silent. An unreadable source reports `live=false`
("not measured") rather than raising, so a scoped-role deployment produces a Govern module
where roughly a quarter of the measured surface quietly reads as unmeasured, with no error,
no log a reviewer would notice, and nothing that fails a smoke test.

---

## 1. The action inventory, and how complete it is

### How it was derived

Not by hand. Five independent resolution passes over
`platform/control_plane/backend/src/{services,core,api}` (249 Python files), each of which
finds calls the others structurally cannot:

| Pass | Finds | Example |
|---|---|---|
| **A** literal clients | `boto3.client("bedrock")` | the common case |
| **B** direct calls | `client.list_guardrails()`, `.get_paginator("list_agents")` | the common case |
| **C** operation-as-data | `paginate_bounded(client, "list_automated_reasoning_policies", ...)` | `core/aws_paging.py` |
| **D** wrapper-forwarded | `self._list_sm("list_monitoring_executions", ...)` | `govern_rai_posture_service` |
| **E** `PROBE_SPECS` | each spec's own `api` declaration | `govern_data_source_probes` |

**Each pass was necessary, measurably:**

- Pass A alone missed **three files that build clients from a `service: str` parameter** —
  `govern_audit_posture_service`, `govern_controls_service`, `govern_data_source_probes` —
  worth **49 actions**, including *every* S3 evidence-bucket posture read, both
  data-protection-policy reads, and the entire Verified Permissions surface.
- Pass B alone missed **14 more** that reach AWS through `core.aws_paging`, among them
  `bedrock:ListAutomatedReasoningPolicies`, `bedrock:ListEnforcedGuardrailsConfiguration`
  and `budgets:DescribeBudgetActionsForBudget`.
- Pass D caught **3** that pass C cannot see at any wrapper depth, because
  `govern_rai_posture_service._list_sm` takes the operation name in argument 0 and forwards
  it: the SageMaker bias, explainability and monitoring-execution reads behind two of the
  AI Safety rubric's eight dimensions.
- Pass E caught **4** reachable no other way — `agent-registry:ListRegistries`,
  `config:DescribeConfigurationRecorders`, `inspector2:BatchGetAccountStatus`,
  `sagemaker:ListMonitoringSchedules`.

`PROBE_SPECS` was a strong index but covers only part of the surface: **44 distinct
operations of the 289** on 2026-10-23, re-measured as **55 of 330** on 2026-10-26. Specs
collapse onto fewer operations because five share `dynamodb:Scan` and two share
`cloudwatch:ListMetrics` — one IAM action does authorize all of them, which is why the gate
asserts the spec count and the action count separately. Either way it is roughly 15% of the
surface, not the surface.

### The completeness claim

**294 (service, operation) pairs found; 289 distinct IAM actions after normalization and
after removing 7 confirmed resolution artifacts.** The claim is bounded, not absolute:

- **What bounds it.** Pass D is a deliberate *superset* — every operation-shaped string
  literal in any file that builds a boto3 client, resolved against that file's services.
  It is the only pass with no assumption about wrapper depth or call shape. Run against the
  precise passes it added **exactly 4 entries, of which 3 were genuine** and 1 was an
  ambiguity artifact. That is the measurement of the residual: the structurally-invisible
  tail is small and was enumerated, not estimated.
- **What would still evade it.** An operation name assembled at runtime (f-string,
  concatenation, or read from config). Grepped for across all three directories:
  **none exists.** This is the one claim here resting on a negative search rather than a
  derivation.
- **Resolution artifacts.** 7 pairs were emitted because an operation name exists on more
  than one of a file's clients. All 7 were read at the call site and resolved by hand;
  each is recorded with its reason in `NOT_REALLY_CALLED` in the test. The clearest:
  `guardduty:ListCoverage` is not called — `govern_security_service.py:407` passes the
  `inspector2` client.
- ~~**Not verified.** The IAM prefix for `agent-registry` (not a public AWS service, so no
  service-authorization reference exists to check it against).~~
  **VERIFIED 2026-10-26, and the old claim was wrong on both halves.** The prefix is
  `agent-registry`, stated on the service-authorization reference page
  `list_agent-registry.html` as *"AWS Agent Registry (service prefix: `agent-registry`)"*.
  It **is** a public service: boto3 models the client `agent-registry-control`
  (API version 2025-12-01), and the service has its own authorization-reference page. What
  made this confusing is that the SDK client id and the IAM prefix differ — the client is
  `agent-registry-control`, the actions authorize under `agent-registry:` — which is the
  same client-id-is-not-the-prefix case as `cloudcontrol`/`cloudformation` and
  `sso-admin`/`sso`. The mapping in the gate's `ACTION_PREFIX` was always right; only the
  commentary calling it unverified was wrong.

### The IAM action name is not the operation name

Two translations are required and **neither can be computed from botocore** — its
`signingName` and `endpointPrefix` are both wrong here (`cloudwatch` signs as `monitoring`,
`sagemaker` as `api.sagemaker`, `detective` as `api.detective`,
`resourcegroupstaggingapi` as `tagging` where IAM calls it `tag`). Getting either wrong
produces a policy that reviews clean and fails at runtime.

| Operation | IAM action | Source |
|---|---|---|
| `s3:GetBucketEncryption` | `s3:GetEncryptionConfiguration` | S3 API reference: "you must have permission to perform the `s3:GetEncryptionConfiguration` action" |
| `s3:GetBucketLifecycleConfiguration` | `s3:GetLifecycleConfiguration` | same family |
| `s3:GetObjectLockConfiguration` | `s3:GetBucketObjectLockConfiguration` | same family |
| `s3:ListObjectsV2`, `s3:HeadBucket` | `s3:ListBucket` | same family |
| `s3:HeadObject` | `s3:GetObject` | same family |
| `apigateway:GetStages`, `GetRestApis` | `apigateway:GET` | API Gateway authorizes by HTTP verb |
| `budgets:DescribeBudgets` | `budgets:ViewBudget` | there is no `budgets:DescribeBudgets` |

`budgets:DescribeBudgetActionsForBudget`, by contrast, **is** a real IAM action (Read,
required resource type `budget`) — verified in the AWS Budget Service authorization
reference. It is simply not granted.

---

## 2. Is there a deployed role? No.

Every claim here was re-verified rather than inherited.

| Check | Result (2026-10-23) | Re-verified 2026-10-26 |
|---|---|---|
| `aws iam get-role --role-name AVAGovernRole` | `NoSuchEntity` | **`NoSuchEntity` — unchanged** |
| `aws sts get-caller-identity` | an IAM user | **an IAM `user/` ARN, not an assumed role — unchanged** |
| `aws iam get-role --role-name ava-backend-task-role` | `NoSuchEntity` | not re-run |
| `aws ecs list-clusters` | empty, empty, and one unrelated cluster | **us-east-2 returns one unrelated cluster (`algo`) — consistent** |
| `aws ecs list-task-definitions --status ACTIVE` | `[]` | not re-run |
| `aws cloudformation list-stacks` (live statuses) | `[]` | **now returns one stack, `algotrading`, in us-east-2.** Unrelated to AVA — no `ava-govern-*` stack exists — but the literal "`[]`" above is stale, so do not use it as a check that nothing is deployed. |
| `*.tfstate` anywhere under `infrastructure/` | none — `terraform init` has run, `apply` has not |
| `aws dynamodb describe-table --table-name terraform-state-lock` | `ResourceNotFoundException` |
| 344 IAM roles enumerated and filtered for `ava`/`govern`/`fsi`/`task-role` | 2 matches, both false positives (a Bedrock logging service role, and one matching on the substring "Govern" in "Governance") |

**The identity Govern actually reads AWS as:** an IAM **user** holding
`AdministratorAccess`. `docker-compose.yaml:206` bind-mounts `~/.aws:/root/.aws:ro`; with
`AWS_PROFILE` unset the container falls through to the `[default]` profile.

~~**There is no code path that could use a scoped role.**~~ The backend contained exactly one
`sts.assume_role()` call — `api/routes/frontier_agents.py:431` — gated on
`FRONTIER_AGENTS_FEDERATION_ROLE_ARN`, which is injected only by the never-deployed ECS task
definition and by nothing in compose, so the route unconditionally returns 503 locally. It
is a console-federation convenience, not a Govern data path, and it needs the raw
`Credentials` dict to mint a console signin token rather than a client — a different
contract, which is why it was extended *around* rather than *into*. The other 12 STS call
sites are all `get_caller_identity()` — they *read* the ambient identity and never switch it.
**Running Govern under least privilege required new code, not just a `terraform apply`.**

### UPDATE 2026-11-21: there IS a deployed role now, and it is not this one

The heading above still answers its own question correctly — **`AVAGovernRole` remains
undeployed** — but the implication a reader takes from it ("so nothing runs under a scoped
role") is now false for the deployed demo, and the distinction is load-bearing.

The demo's ECS service runs as the **Terraform-managed `*-ecs-task-role`**
(`infrastructure/modules/ecs/main.tf:62`), which is a different identity from the one this
document describes, provisioned by a different tool, and **narrowly scoped** — roughly
eleven inline/attached policies (DynamoDB on the name-prefixed tables with an explicit Deny
on the TF state-lock table, S3, AgentCore invoke, the evaluation judge, harness
control-and-data, Cognito IdP read, agent registry, CodeBuild logs, ADVPO, Bedrock
guardrails, Security Agent detection). It is **not** `AdministratorAccess`.

So this repo has two IAM stories that do not meet: a CloudFormation template nothing
deploys, and a Terraform role that is actually serving traffic. `AVAGovernRole` appears in
no Terraform (see `:322` below); the task role appears nowhere in this document.

**MEASURED CONSEQUENCE, and it is the first time this gap cost a real answer.** On
2026-11-21 the shipped 63-probe data-source registry was run under the task role's own
credentials (plus the live task definition's environment), which is the deployed app's real
authorization. Result: **55 connected, 4 connected_empty, 0 degraded, 3 not_enabled,
1 access_denied**, sweep 25.2s, billed $0.04. The single `access_denied` is
**`security-lake`**, and it produces two findings worth separating:

1. **The grant is already written and points at the role nobody deploys.**
   `securitylake:ListDataLakes` IS declared in `ava-govern-role.yaml:1067` (Sid
   `SecurityLakeRead`, in the `AVAGovernSecurityServices` managed policy) — and
   `grep -rn securitylake infrastructure/ --include=*.tf` is **empty**, so the identity that
   actually serves traffic is granted none of it. This is the
   template-declares-vs-grant-deployed hazard caught in the wild: the inventory gate proves
   the template names an action, never that any running principal holds it.

2. **CONFIRMED 2026-11-21: it is NOT an IAM denial, and the probe's own remediation hint is
   WRONG.** The probe records `remediation: grant-iam`, but the error text is
   *"The request failed because your account is not authorized to perform this
   operation."* **An IAM denial names the principal and the action**
   (`User: arn:… is not authorized to perform: securitylake:ListDataLakes`). This message
   shape is Security Lake's own **service-level** refusal — what you get when the account
   is not the organization's Security Lake delegated administrator. If that is the cause,
   adding the IAM statement is necessary but **not sufficient**, and someone following
   `grant-iam` would write a policy, see no change, and suspect the policy.

   **MEASURED, not inferred.** `aws securitylake list-data-lakes --regions us-east-1` run
   as the account's `AdministratorAccess` principal returns the **identical**
   `AccessDeniedException` with the **identical** message. An Admin principal cannot be
   missing an IAM action, so **the cause is service-level and no IAM change can fix it.**
   Security Lake refuses because the account is not the organization's delegated
   administrator; enabling it is an Organizations/delegated-admin action, not a policy edit.

**So the correct remediation for `security-lake` is `enable-service`, not `grant-iam`** —
the same classification `fms-policies` and `controltower-landing-zones` already carry. The
current hint is an active trap: it tells an operator to grant IAM, the grant changes
nothing, and the natural next suspicion is the policy rather than the hint. Worth fixing in
`govern_data_source_probes.py`, and worth noting as a general rule — **`AccessDeniedException`
does not imply an IAM gap.** Discriminate on the message shape: an IAM denial names the
principal and the action; a service-level denial talks about "your account".

A one-command discriminator is now part of the method here: **re-run the failing call as an
Admin principal. If Admin is denied too, it is not IAM.** That costs one API call and
replaces a plausible-but-wrong policy change.

All three Security Lake actions in the template have real callers
(`api/routes/govern_security_lake.py:37,43,49` → `govern_security_lake_service.py:49`), so
the three-action scope is correct if the grant is ever needed — but **do not apply it
expecting this source to turn green.** It will not.

### The path now exists: `core/aws_clients.py`

```python
from core import aws_clients
client = aws_clients.client("bedrock-agentcore-control", self.region)
```

| Concern | How |
|---|---|
| Which role | `AVA_GOVERN_ROLE_ARN`. **Empty is the default and the historical behaviour** — ambient credentials, and STS is never called at all. Also `AVA_GOVERN_ROLE_SESSION_NAME`, `_EXTERNAL_ID` (omitted entirely when empty: `ExternalId=""` is a `ParamValidationError`, not a no-op), `_DURATION_SECONDS`. |
| Caching | One assumption process-wide, held until stale. A Govern page load builds dozens of clients across several services; the alternative is an `sts:AssumeRole` per client. |
| Refresh | Re-assumed `AVA_GOVERN_ROLE_REFRESH_MARGIN_SECONDS` (600) **before** expiry, not at it. A set that is valid at the moment of the check can still expire mid-read, and an expired credential inside a read surfaces as `ExpiredToken` — which reads like a permission problem and is not one. |
| Failure | `RoleAssumptionError`, raised from the client builder. **No fallback to ambient credentials, ever.** |
| Repeated failure | A `AVA_GOVERN_ROLE_FAILURE_TTL_SECONDS` (10s) brake re-raises *the same* error object, so one unreachable STS cannot turn a page load into dozens of serialized connect-timeouts, and an operator is not told two different stories about one misconfiguration. A failure is a cached brake, never a cached measurement. |
| No code from a network fault | A `BotoCoreError` never reached STS, so `error_code` is `None` rather than synthetic. "AWS refused this" and "the call never arrived" are different operator actions. |

**Why the hard failure is the feature.** A fallback would mean a misconfigured
least-privilege deployment looked exactly like a working one: the dashboard fills in, every
number is real, and the role under test was never exercised. That is the defect class this
repo keeps removing, in its largest available form. A loud failure costs one unmistakable
error; a quiet one costs the entire point of deploying a scoped role.

**The region tiers survive assumption.** `core/region_config.py` warns that getting the
tiers backwards fails *silently*. Three rules are enforced and tested:

1. Every client's region still goes through `resolve_service_region`, so tier-3 pins win —
   including `health` and `support`, which botocore does **not** auto-pin and where a wrong
   region is a real failure rather than a misleading one.
2. Tier-2 governed regions pass through verbatim. Otherwise `core.multiregion` would fan
   out over the governed set and read one region N times, and AWS would answer 200 each
   time.
3. **The STS call does not use the caller's region.** It is pinned to the control-plane
   region, and the credential cache key holds no region — so a fan-out over three governed
   regions performs *one* assumption, and credentials are never implicitly tied to whichever
   region asked first.

`region` is a **required positional** parameter, not an optional keyword. A caller cannot
omit it by accident, which is the single mistake the tier model cannot detect after the
fact. `None` is still accepted (correct for a pinned service) and logged otherwise.

**Timeouts only.** The default `Config` sets `connect_timeout` (5s, down from botocore's
60s — `core/multiregion.py` records a not-enabled governed region working through its whole
retry budget and taking the backend down with it) and `read_timeout` (60s, botocore's own
default, so the shipped behaviour is unchanged). **Retry count is left alone**:
`retries={"max_attempts": 1}` reads like "try once", means "do not retry", and measurably
broke a working read here. Callers with a measured Config pass it through `config=` and it
is used verbatim — there are seven distinct profiles in `services/`, three with retry
settings the code documents as load-bearing, and this factory flattens none of them.

**Coverage is partial and that is the honest statement.** Three service modules build
through the factory (`govern_agentcore_service`, `govern_security_service`,
`govern_data_catalog_service`). The backend has ~222 direct `boto3.client(` sites and ~50
`boto3.resource("dynamodb", ...)` sites; the rest still build ambient clients and would keep
working — i.e. keep using `AdministratorAccess` — under a scoped deployment. Migrating them
is mechanical but it is 80-odd files, and each one moves a test seam.

`AVAGovernRole` is also **disconnected from Terraform entirely**: the string appears in
exactly three files (the template, the IAM README, and one doc), and in no Python, no
Terraform, no compose file and no deploy script. There is no single command in this repo
that creates it alongside the rest of the stack.

### So the instrument had to change

`iam:SimulatePrincipalPolicy` needs a principal, and there is none — simulating against the
developer identity would return `allowed` for all 194 actions and mean nothing, since
`AdministratorAccess` allows everything.

**`iam:SimulateCustomPolicy` takes `PolicyInputList` and no principal at all**, which is the
correct instrument for a codified-but-unapplied policy. It is read-only and performs none of
the actions it evaluates. Verified against botocore 1.43.108 before use: required members
`PolicyInputList` and `ActionNames`; `EvalDecision` enumerates
`allowed | explicitDeny | implicitDeny`. One input trap worth recording — **`ResourceOwner`
must be a principal ARN, not an account id**; passing `"123456789012"` returns
`InvalidInput: '…' is not a valid as a Resource Owner`, which reads like a permission
problem and is not one.

So: **the empirical result below is a real simulation against the real policy text, not a
static reading** — but it is a simulation of *code*, because there is no deployed role to
simulate against. Nothing in section 3 was observed in a running deployment.

---

## 3. The gap

### 3a. 58 Govern read actions the codified role denies

Static diff and `SimulateCustomPolicy` agree on all 58, with zero disagreement. All return
`implicitDeny` — no statement matches; there is no explicit Deny anywhere in the template.

Degradation mode is **U** = reads as unmeasured (`live=false`), **E** = an error the user
sees, **N** = no visible surface consumes it today.

> **2026-10-26: this table is now 50 rows, not 58, and three rows below are wrong.**
> Corrections are inline. The rest of the table still holds.

| Action | Surface that degrades | Mode |
|---|---|---|
| ~~`bedrock-agentcore:ListTagsForResource`~~ | **GRANTED 2026-10-26 — no longer a gap.** It is now in `AgentCorePolicy`'s `AgentCoreRead`, an always-on read policy rather than the opt-in write policy, so scope attribution is measurable on a least-privilege deployment. It was the widest row in this table (4 surfaces). | — |
| ~~`bedrock:ListTagsForResource`~~ | **GRANTED 2026-10-26 — no longer a gap.** Now in `BedrockPolicy`'s `BedrockAgentsRead`. | — |
| `bedrock-agentcore:StopRuntimeSession` | `/govern/fleet` AgentKillSwitchPanel — **the kill switch cannot terminate a live session** | **E** |
| `agent-registry:DeleteRegistryRecord` | MCP Servers hard delete, ADMIN only (`services/agent_registry_client.py:374`). **Deliberately ungranted and not a gap to close**: the normal lifecycle soft-deletes to `DEPRECATED` and needs no write, so a destructive registry call does not belong on the codified role by default. If it is ever wanted it belongs in `AVAGovernWriteActions`, scoped to a registry-record ARN. This row was missing from the table entirely. | **N** |
| `bedrock-agentcore:GetAgentRuntime` | `/govern/fleet` FleetOverview + kill-switch arming | U |
| `bedrock-agentcore:GetGateway` | `/govern/audit/posture` NonRepudiationPosture | U |
| `bedrock-agentcore:ListPolicies` | `/govern/audit/posture`, `/govern/compliance` PolicyObservability — Cedar reads empty | U |
| `bedrock-agentcore:ListEvaluators` / `ListBatchEvaluations` / `GetBatchEvaluation` / `ListOnlineEvaluationConfigs` | `/govern/safety/evals` SafetyEvals, `/govern/agents` AgentCoreEvaluations | U |
| `bedrock:ListEvaluationJobs` / `GetEvaluationJob` | `/govern/safety/evals`, `/govern/safety` AISafety, `/govern/models` + the data-source tile on every `/govern` page | U |
| `bedrock:ListEnforcedGuardrailsConfiguration` | `/govern/safety` AISafety — account-level guardrail enforcement reads UNKNOWN | U |
| `bedrock:ListPrompts` / `GetPrompt` | `/govern/prompt-governance` PromptGovernance | U |
| `bedrock:ListPromptRouters` | `/govern/models` ModelManagement | U |
| `bedrock:ListAutomatedReasoningPolicies` | `govern_automated_reasoning_service` is routed but has **no UI caller** | **N** |
| `sagemaker:ListMonitoringExecutions` | `/govern/safety` AISafety — "monitoring has RUN"; 2 of 8 rubric dimensions | U |
| `sagemaker:ListModelBiasJobDefinitions` | `/govern/safety` fairness dimension | U |
| `sagemaker:ListModelExplainabilityJobDefinitions` | `/govern/safety` explainability dimension | U |
| `sagemaker:ListMonitoringSchedules` | data-source tile, every `/govern` page | U |
| `ce:GetAnomalies` / `GetAnomalyMonitors` | `/govern/finops` FinOps anomalies + data-source tile | U |
| `ce:GetCostCategories` / `DescribeCostCategoryDefinition` | `/govern/finops` FinOps | U |
| `ce:GetRightsizingRecommendation` | `/govern/finops` FinOps | U |
| `ce:GetSavingsPlansPurchaseRecommendation` | `/govern/finops` FinOps | U |
| `budgets:DescribeBudgetActionsForBudget` | `/govern/compliance` — the budget circuit-breaker control cannot be evaluated | U |
| ~~`s3:GetEncryptionConfiguration`~~, ~~`GetBucketObjectLockConfiguration`~~, ~~`GetBucketVersioning`~~, ~~`GetBucketPolicy`~~, ~~`GetLifecycleConfiguration`~~ | **ALL GRANTED — no longer gaps.** They are now in `DataGovernancePolicy`'s `S3EvidenceBucketPostureRead`, together with `s3:ListBucketVersions` and `s3:GetObjectRetention` (the two Object Lock coverage reads). Seven actions on `Resource: '*'` bounded by `Condition: StringEquals { aws:ResourceAccount }`, because the evidence bucket's name is discovered at runtime from the Bedrock logging configuration and so cannot be enumerated in the template. This closed `/govern/audit/posture` NonRepudiationPosture and the AGENTSEC05 conformance evidence. | — |
| `dynamodb:DescribeTable` / `DescribeContinuousBackups` / `DescribeTimeToLive` | `/govern/audit/posture` — PITR, encryption and retention on AVA's own audit tables | U |
| `logs:DescribeAccountPolicies` | `/govern/audit/posture` — the **account-scope** data-protection policy, which exists in this estate | U |
| `logs:GetDataProtectionPolicy` | `/govern/audit/posture` (visible); `govern_pii_posture_service` also calls it but has no UI caller | U |
| `xray:GetTraceSegmentDestination` | `/govern/audit/posture`, `/govern/operations?tab=service-map` ServiceMap | U |
| `xray:GetIndexingRules` | `/govern/audit/posture` | U |
| `verifiedpermissions:GetPolicy` | `/govern/audit/posture`, `/govern/risk` PolicyAsCode — Cedar policy *body* | U |
| `glue:ListCrawlers` | `/govern/audit/posture` | U |
| `organizations:DescribeOrganization` / `ListAccounts` | `/govern/audit/posture` | U |
| `securityhub:GetFindingAggregator` / `ListFindingAggregators` | `/govern/risk` LiveSecurityPosture, `/govern/command-center` | U |
| `macie2:GetBucketStatistics` | `/govern/data/taxonomy` DataTaxonomy | U |
| ~~`access-analyzer:ListFindingsV2`~~ | **NOT AN IAM ACTION — this row was wrong, and so is the gate.** AWS's API reference says so on both operation pages in identical words: *"ListFindings and ListFindingsV2 both use `access-analyzer:ListFindings` in the `Action` element of an IAM policy statement."* Verified 2026-10-26. So `/govern/risk` VendorIAMAccess is **already authorized** by the granted `access-analyzer:ListFindings`, and granting `ListFindingsV2` would name an action IAM has never heard of. Both operations genuinely are called — `govern_iam_service.py:425-437` uses v2, `govern_security_service.py:259` deliberately uses v1 for its richer `FindingSummary`. **Handoff:** `test_govern_iam_action_inventory.py` still derives this action and carries it in `KNOWN_GAP`; the fix is `OPERATION_ACTION["access-analyzer:ListFindingsV2"] = "access-analyzer:ListFindings"` plus deleting the ledger entry. Do not add it to the template. | — |
| `inspector2:BatchGetAccountStatus` | data-source tile, every `/govern` page | U |
| `config:DescribeConfigurationRecorders` | data-source tile, every `/govern` page | U |
| `ec2:DescribeInstances` / `DescribeVpcs` | `/govern/developer-ai`, `/govern/shadow-ai` ShadowAI | U |
| `route53resolver:ListResolverQueryLogConfigAssociations` | `/govern/developer-ai`, `/govern/shadow-ai` — DNS egress evidence | U |
| `sts:GetCallerIdentity` | 12 call sites incl. the kill switch and the data-source probes. Free, and ungranted | U |
| `dynamodb:GetItem` / `Query` / `Scan` | AVA's **own** tables — belongs on the Terraform task role, not this template | U |
| `agent-registry:ListRegistries` | data-source tile — MCP Servers page registry listing. **The prefix is verified** (`agent-registry`); the "unverified" note here was wrong. Reached only when `AGENT_REGISTRY_ID` is set, which `agent_registry_client.py` treats as optional. | U |

~~**The single highest-value row is `bedrock-agentcore:ListTagsForResource`.**~~
**Closed 2026-10-26.** Both tag reads are granted, so scope attribution no longer depends
on a missing grant and "shadow AI" is distinguishable from "untagged" on a least-privilege
deployment. The sentence is kept struck through rather than deleted because it was quoted
onward as a live finding after it had already shipped — which is exactly the failure mode
this file's own dating convention exists to prevent.

**With that closed, the highest-value remaining rows are the FinOps and audit-posture
clusters**, which are the widest contiguous blocks left: seven `ce:` actions behind
`/govern/finops`, and the DynamoDB / Organizations / X-Ray / Verified Permissions /
`logs:` reads behind `/govern/audit/posture`. Neither is a single-action fix.

**The only row that surfaces as an error is `bedrock-agentcore:StopRuntimeSession`.** The
user presses the kill switch and it fails. Everything else degrades quietly.

### 3a-bis. Verdict on the actions flagged as "grant unverified"

Twelve actions were added recently with their production grant unknown. Simulated
individually; half were already covered.

| Action | Verdict |
|---|---|
| `cloudtrail:GetTrailStatus` | **granted** (`AVAGovernCloudTrail`) |
| `cloudtrail:GetEventSelectors` | **granted** |
| `apigateway:GET` (stages) | **granted**, but **region-pinned** — see §3b |
| `budgets:ViewBudget` | **granted** (`AVAGovernFinOpsExtended`) |
| `bedrock:GetGuardrail` | **granted** (`AVAGovernBedrock`) |
| `bedrock:ListInferenceProfiles` | **granted** |
| `sagemaker:ListModelCards` | **granted** (`AVAGovernDataGovernance`) |
| `macie2:GetBucketStatistics` | **DENIED** — `DescribeBuckets` is granted, this is not |
| `macie2:DescribeBuckets` | **granted** |
| `budgets:DescribeBudgetActionsForBudget` | **DENIED** |
| `bedrock:ListAutomatedReasoningPolicies` | **DENIED** (no visible surface today) |
| `bedrock:ListEnforcedGuardrailsConfiguration` | **DENIED** |
| `bedrock:ListPromptRouters` | **DENIED** |
| `sagemaker:ListMonitoringExecutions` | **DENIED** — and note it is **not** called directly; it reaches AWS only through `govern_rai_posture_service._list_sm`, which is why it was invisible to earlier inventories |
| `logs:GetDataProtectionPolicy` | **DENIED** |
| `logs:DescribeAccountPolicies` | **DENIED** — a genuinely **separate** action from the log-group read above, and this estate has an account-level policy, so granting only one of the two yields a wrong answer rather than no answer |

`bedrock:ApplyGuardrail` is granted, but only inside the `AVAGovernWriteActions` **managed**
policy, which `EnableWriteActions` defaults to `false`. Two consequences worth stating:
the sibling agent's guardrail-efficacy probe gets `implicitDeny` on a default deployment,
and — because it is a *managed* policy rather than an inline one — `aws iam
list-role-policies --role-name AVAGovernRole` will **never** show it. Four documents in this
repo tell the reader to audit writes with exactly that command. Use
`list-attached-role-policies` as well.

#### `bedrock:CreateGuardrail` / `bedrock:DeleteGuardrail` are DELIBERATELY NOT GRANTED

Not an omission, and not a gap to close. The guardrail-**efficacy** control is measured
against a **disposable** guardrail that is created, moved through three configurations,
probed and then deleted — but that work is done by
`backend/scripts/guardrail_mechanism_probe.py`, an operator script run by a human with
their own credentials, **not** by the product.

Two reasons the product role does not get those verbs:

1. A governance tool that can delete the controls it reports on is a worse risk than the
   gap it closes. The guardrails in this account are live safety controls;
   `DeleteGuardrail` against the wrong identifier is unrecoverable. `UpdateGuardrail`
   *is* granted (`FleetGuardrailPatternFilter`) and is already the sharpest verb in this
   policy — it is a **full replacement**, so any policy block not resent is silently
   dropped while the call returns success — but it is scoped to a documented write path
   rather than to resource creation and destruction.
2. Nothing under `src/` calls either verb, so the action-inventory gate
   (`tests/test_govern_iam_action_inventory.py`, which scans `src/services`, `src/core`
   and `src/api`) does not require them. That is the honest relationship between the two
   facts rather than a way around the gate: the gate asks "can the deployed backend call
   this?", and the answer is no.

`backend/tests/test_govern_guardrail_mechanism_scope.py` fails if either verb appears
anywhere in `ava-govern-role.yaml`, so the absence is safe to rely on. The matcher uses a
negative lookahead, because `bedrock:CreateGuardrail` is a prefix of the granted
`bedrock:CreateGuardrailVersion`.

The measurement that script takes is published under its own response field
(`mechanism`) and its own DynamoDB partition key, because it is a statement about **AWS's
enforcement mechanism** and not about this account's guardrails. Both runs have the same
shape — "N of M probes fired" — and the mechanism one scores ~100% by construction, so
serving one as the other would be a real measurement under the wrong label.

### 3b. The region pin — a denial that looks like a missing action

**7 of the 11 ARN-scoped statements in the template are pinned to `${AWS::Region}`**, the
region the CloudFormation stack was created in. `core/region_config.py` tier 2 (the governed
estate) is explicitly multi-region.

**Corrected 2026-12-08: this said "and this estate's own `AWS_REGION` is `us-east-2`".**
That premise was false. Both Terraform roots default `aws_region` to **us-east-1**
(`infrastructure/variables.tf:4`, `infrastructure/environments/dev/variables.tf:59` — read
2026-12-08), and the deployed control plane reads **us-east-1** — measured 2026-12-07 from
task definition `ava-cp-dev-110193-task:28` (all 4 running tasks on that revision set
`AWS_REGION=us-east-1`); not independently re-verified here. `us-east-2` is the
local-compose region only. **The finding below is unaffected**, because it never depended
on which single region tier 1 is: tier 2 is a SET of regions, so a `${AWS::Region}` pin
denies reads outside the stack's own region whichever region that turns out to be.

Simulated with the stack rendered for `us-east-1` and the resource in `us-east-2`:

| Action | stack region | other region | |
|---|---|---|---|
| `access-analyzer:ListFindings` | allowed | **implicitDeny** | region-pinned |
| `auditmanager:GetEvidenceByEvidenceFolder` | allowed | **implicitDeny** | region-pinned |
| `glue:GetTables` | allowed | **implicitDeny** | region-pinned |
| `sagemaker:DescribeProcessingJob` | allowed | **implicitDeny** | region-pinned |
| `kms:DescribeKey` | allowed | **implicitDeny** | region-pinned |
| `apigateway:GET` | allowed | **implicitDeny** | region-pinned |
| `codecommit:GetFile` | allowed | **implicitDeny** | region-pinned |
| `cloudtrail:StartQuery` | allowed | allowed | uses `arn:aws:cloudtrail:*:` — correct |
| `s3:GetObject` | allowed | allowed | only because the eval-bucket statement falls back to `*` |
| `guardduty:GetFindings` | — | — | **inconclusive**: IAM's simulator will not resolve a GuardDuty detector ARN even against `Resource: "*"`. Not a finding either way. |

`kms:DescribeKey` is the one already observed in this estate: a KMS key referenced by a
CloudTrail trail lives in a different region than the governed one. Under the codified
policy that read fails as `implicitDeny` — which presents identically to a missing action
and would be diagnosed as one.

**The fix is a region wildcard, not another action.** `cloudtrail` already does it right;
the others follow it now.

### 3b-bis. Fixed, and re-simulated after the fix

Applied to `ava-govern-role.yaml`. 14 ARN strings across 10 statements were widened.

> **Precision, re-verified 2026-10-26.** "Every `${AWS::Region}` in the template is gone"
> is right about the thing that matters and wrong as literally written: four
> `${AWS::Region}` occurrences remain, and **all four are inside comments** — three in the
> file header and one beside `SecurityAgentValidationActivityRead` — each of which exists
> to tell the next author *not* to put the pin back. No `Resource` ARN carries
> `${AWS::Region}`, which is the functional claim. The gate's template parser skips comment
> lines, so it would not notice either way; `grep -c 'AWS::Region'` returns 4 and that is
> the correct result, not a regression.

Re-simulated with
`iam:SimulateCustomPolicy`, stack rendered for `us-east-1`, probe resource in `us-east-2`,
placeholder account `123456789012`:

| Sid | pinned | wildcard |
|---|---|---|
| `AccessAnalyzerFindingsRead` | `implicitDeny` | **allowed** |
| `AuditManagerEvidenceRead` | `implicitDeny` | **allowed** |
| `GlueCatalogRead` | `implicitDeny` | **allowed** |
| `SageMakerProcessingJobRead` | `implicitDeny` | **allowed** |
| `KMSKeyMetadataRead` | `implicitDeny` | **allowed** |
| `ApiGatewayRead` | `implicitDeny` | **allowed** |
| `CodeCommitRead` | `implicitDeny` | **allowed** |
| `S3SageMakerMonitorRead` | `implicitDeny` | **allowed** — see below |
| `LlmQuality` / `cloudwatch:DeleteAlarms` | `implicitDeny` | **allowed** — see below |
| `CloudTrailLakeQuery` | allowed | allowed — the control, already wild |
| `GuardDutyFindingsRead` | `implicitDeny` | `implicitDeny` — **not verified**, see below |

**Two statements the original pass did not count.** The §3b list was 7 of 11; the real
count of region-carrying statements is 10, because two spell the region somewhere the
original ARN scan did not look:

- **`S3SageMakerMonitorRead`** carries the region in the **bucket name**, not the ARN's
  region field. §3b already noted this and proposed one ARN per governed region; a wildcard
  *inside the name* is better and was verified:
  `arn:aws:s3:::sagemaker-*-${AWS::AccountId}` returns **allowed** for a
  `sagemaker-us-east-2-…` bucket where the pinned name returns `implicitDeny`. The trailing
  `-${AWS::AccountId}` keeps it account-scoped, so this cannot reach another account's
  bucket.
- **`cloudwatch:DeleteAlarms` on `alarm:AVA-*`** is in the *write* policy (opt-in,
  `EnableWriteActions=false` by default) and has the identical defect: an alarm AVA created
  in a governed region could not be deleted from a control plane in another one. Widened
  with the rest.

**`GuardDutyFindingsRead` is not verified either way, and now neither is its fix.** §7
already recorded that IAM's simulator will not resolve a GuardDuty detector ARN. Reproduced
exactly: `guardduty:GetFindings` against a detector ARN returns `implicitDeny` for
`Resource: "*"`, for `detector/*` with a region wildcard, **and** for `detector/*` pinned to
the probe's own region — while the same action with **no** `ResourceArns` at all returns
`allowed`. So the simulator says nothing about this statement in any configuration. It was
widened with its neighbours **by reasoning from identical ARN shape, not by measurement**,
and that is the one part of this fix that rests on inference.

**What the fix does not widen.** Account-id and resource-path scoping are untouched. Only
the region field moved, so the blast radius grows by exactly the set of regions the customer
operates in — which is the set tier 2 was always meant to cover. The 184 granted **action**
strings are byte-identical before and after (verified by diffing the extracted action lists
against `HEAD`).

**Not applied.** No stack exists (§2), four sibling agents are live, and the brief is
explicit that infrastructure changes are out of scope. This is a text change to an
un-deployed CloudFormation template; it alters no AWS resource.

### 3c. Granted and never called — 34 actions to remove (37 as of 2026-10-26)

> Re-measured 2026-10-26: **37**, not 34. The three additions are
> `bedrock:TagResource` and `sts:TagSession` — `TagSession` being the trust-policy
> over-count this file already discloses in the counting note below — and
> `sso:DescribeInstance`, granted by `IdentityCenterOwnershipRead` and called by nothing.
> Removing them is now worth more than it was, because the template is over the inline
> policy limit (see [`README.md`](README.md#how-this-template-fits-the-inline-policy-limit));
> this is the one trim that costs no measured surface.

`bedrock:GetAgentActionGroup`, `GetAgentAlias`, `GetAgentKnowledgeBase`, `GetAgentVersion`,
`GetCustomModel`, `GetDataSource`, `GetFlowAlias`, `GetFlowVersion`, `GetFoundationModel`,
`GetInferenceProfile`, `GetModelCustomizationJob`, `GetProvisionedModelThroughput`,
`ListAgentActionGroups`, `ListAgentAliases`, `ListAgentKnowledgeBases`, `ListAgentVersions`,
`ListCustomModels`, `ListFlowAliases`, `ListFlowVersions`, `ListModelCustomizationJobs`,
`ListProvisionedModelThroughputs`; `ce:GetDimensionValues`, `GetReservationCoverage`,
`GetTags`, `GetUsageForecast`, `ListCostCategoryDefinitions`; `cloudtrail:GetTrail`,
`ListTrails`; `cloudwatch:DeleteAlarms`, `DescribeAlarmHistory`, `DescribeAlarmsForMetric`,
`ListDashboards`; `logs:GetLogGroupFields`; `xray:GetTraceGraph`.

Removing them buys ~1,100 characters of the inline budget, which matters (see §4).

> Counting note: a text parse of the template yields **182** action strings, but two of
> them (`sts:AssumeRole`, `sts:TagSession`) come from the role's **trust policy**, not from
> a permission policy. The real permission surface is **180** — 170 unique reads plus the
> 10 in the `AVAGovernWriteActions` managed policy. The test's template parser has the same
> small over-count; it is harmless there because neither STS action is on a Govern read
> path, and it is disclosed in the parser's docstring.

---

## 4. The least-privilege policy

**193 read actions, 20 statements, grouped by surface, 7,440 characters minified** — i.e.
it fits in a *single* inline policy under IAM's 10,240-byte aggregate limit, which the
current 11-policy template does not (9,489 chars, 92.7% consumed, for 170 actions). Grouping
by surface with `Resource: "*"` removes per-statement overhead; the saving pays for the 58
additions and leaves headroom.

Nothing below is here that the code does not call. Each `Sid` names what it enables.

```jsonc
{
  "Version": "2012-10-17",
  "Statement": [
    // Scope / use-case attribution. Highest blast radius in this policy: without it every
    // agent is unattributed and "shadow AI" cannot be distinguished from "untagged".
    { "Sid": "ScopeAttributionTags", "Effect": "Allow", "Resource": ["*"], "Action": [
      "bedrock-agentcore:ListTagsForResource", "bedrock:ListTagsForResource", "tag:GetResources" ]},

    // The agent fleet: /govern/fleet, /govern/agents, /govern/command-center, /govern/trust-stack.
    { "Sid": "AgentFleetInventory", "Effect": "Allow", "Resource": ["*"], "Action": [
      "bedrock-agentcore:GetAgentRuntime", "bedrock-agentcore:GetBatchEvaluation",
      "bedrock-agentcore:GetGateway", "bedrock-agentcore:GetWorkloadIdentity",
      "bedrock-agentcore:ListAgentRuntimes", "bedrock-agentcore:ListBatchEvaluations",
      "bedrock-agentcore:ListEvaluators", "bedrock-agentcore:ListGatewayTargets",
      "bedrock-agentcore:ListGateways", "bedrock-agentcore:ListMemories",
      "bedrock-agentcore:ListOnlineEvaluationConfigs", "bedrock-agentcore:ListPolicies",
      "bedrock-agentcore:ListPolicyEngines", "bedrock-agentcore:ListWorkloadIdentities" ]},

    // Classic Bedrock estate: agents, flows, prompts, KBs, models. /govern/models,
    // /govern/prompt-governance, /govern/data.
    { "Sid": "BedrockEstateInventory", "Effect": "Allow", "Resource": ["*"], "Action": [
      "bedrock:GetAgent", "bedrock:GetFlow", "bedrock:GetKnowledgeBase", "bedrock:GetPrompt",
      "bedrock:ListAgents", "bedrock:ListDataSources", "bedrock:ListFlows",
      "bedrock:ListFoundationModels", "bedrock:ListInferenceProfiles",
      "bedrock:ListKnowledgeBases", "bedrock:ListPromptRouters", "bedrock:ListPrompts" ]},

    // Guardrail binding and account-level enforcement. /govern/safety, /govern/models.
    // NOTE: GetAgentRuntime has no guardrail field at all, so AgentCore guardrail BINDING
    // is not measurable from AWS no matter what is granted here. See section 6.
    { "Sid": "GuardrailAndSafetyPosture", "Effect": "Allow", "Resource": ["*"], "Action": [
      "bedrock:GetGuardrail", "bedrock:GetModelInvocationLoggingConfiguration",
      "bedrock:ListAutomatedReasoningPolicies",
      "bedrock:ListEnforcedGuardrailsConfiguration", "bedrock:ListGuardrails" ]},

    // Evaluations and model quality. /govern/safety/evals, /govern/models.
    { "Sid": "EvaluationsAndModelQuality", "Effect": "Allow", "Resource": ["*"], "Action": [
      "bedrock:GetEvaluationJob", "bedrock:ListEvaluationJobs", "cloudwatch:DescribeAlarms",
      "cloudwatch:GetDashboard", "cloudwatch:GetMetricData", "cloudwatch:GetMetricStatistics",
      "cloudwatch:ListMetrics" ]},

    // Responsible-AI monitoring: bias, explainability, model cards. /govern/safety, /govern/models.
    { "Sid": "ResponsibleAiMonitoring", "Effect": "Allow", "Resource": ["*"], "Action": [
      "sagemaker:DescribeProcessingJob", "sagemaker:ListArtifacts", "sagemaker:ListAssociations",
      "sagemaker:ListContexts", "sagemaker:ListEndpoints",
      "sagemaker:ListModelBiasJobDefinitions", "sagemaker:ListModelCards",
      "sagemaker:ListModelExplainabilityJobDefinitions", "sagemaker:ListModelPackages",
      "sagemaker:ListModels", "sagemaker:ListMonitoringExecutions",
      "sagemaker:ListMonitoringSchedules", "sagemaker:ListProcessingJobs" ]},

    // FinOps and capacity. /govern/finops, /govern/operations?tab=capacity.
    // Cost Explorer is billed at $0.01 per request - free of charge in IAM terms, but see
    // section 5 on cost, and note budgets:ViewBudget is what authorizes DescribeBudgets.
    { "Sid": "FinOpsAndCapacity", "Effect": "Allow", "Resource": ["*"], "Action": [
      "budgets:DescribeBudgetActionsForBudget", "budgets:ViewBudget",
      "ce:DescribeCostCategoryDefinition", "ce:GetAnomalies", "ce:GetAnomalyMonitors",
      "ce:GetCostAndUsage", "ce:GetCostAndUsageWithResources", "ce:GetCostCategories",
      "ce:GetCostForecast", "ce:GetReservationPurchaseRecommendation",
      "ce:GetReservationUtilization", "ce:GetRightsizingRecommendation",
      "ce:GetSavingsPlansCoverage", "ce:GetSavingsPlansPurchaseRecommendation",
      "ce:GetSavingsPlansUtilization", "ce:ListCostAllocationTags",
      "compute-optimizer:GetEnrollmentStatus", "compute-optimizer:GetRecommendationSummaries",
      "servicequotas:GetAWSDefaultServiceQuota", "servicequotas:GetServiceQuota",
      "servicequotas:ListRequestedServiceQuotaChangeHistoryByQuota",
      "servicequotas:ListServiceQuotas" ]},

    // Control evaluation and compliance evidence. /govern/compliance, /govern/risk.
    // AWS Config here will still read 25 rules, not 710 - that is NOT a permissions gap.
    // See section 6.
    { "Sid": "ComplianceControlEvidence", "Effect": "Allow", "Resource": ["*"], "Action": [
      "auditmanager:GetAssessment", "auditmanager:GetEvidenceByEvidenceFolder",
      "auditmanager:GetEvidenceFoldersByAssessment", "auditmanager:ListAssessments",
      "config:DescribeComplianceByConfigRule", "config:DescribeConfigRules",
      "config:DescribeConfigurationRecorders", "config:GetComplianceDetailsByConfigRule",
      "config:DescribeConformancePackCompliance", "config:DescribeConformancePacks",
      "config:DescribeConformancePackStatus",
      "config:GetConformancePackComplianceSummary",
      "organizations:DescribeOrganization", "organizations:ListAccounts",
      "organizations:ListPolicies", "organizations:ListTargetsForPolicy",
      "verifiedpermissions:GetPolicy", "verifiedpermissions:GetPolicyStore",
      "verifiedpermissions:GetSchema", "verifiedpermissions:ListIdentitySources",
      "verifiedpermissions:ListPolicies", "verifiedpermissions:ListPolicyStores" ]},

    // METADATA ONLY. ListSecrets returns names and ARNs and never a secret value; the
    // control that uses it counts secrets, it does not read them. GetSecretValue is
    // deliberately NOT here - the Govern read surface never needs it.
    { "Sid": "SecretMetadataOnly", "Effect": "Allow", "Resource": ["*"],
      "Action": ["secretsmanager:ListSecrets"] },

    // API Gateway stage posture for the compliance controls. One IAM action covers every
    // GET* operation. Region left as a wildcard ON PURPOSE - see section 3b.
    { "Sid": "ApiGatewayPosture", "Effect": "Allow", "Action": ["apigateway:GET"],
      "Resource": ["arn:aws:apigateway:*::/restapis", "arn:aws:apigateway:*::/restapis/*"] },

    // CloudTrail and CloudTrail Lake. /govern/audit, /govern/shadow-ai.
    // Start/Cancel/GetQueryResults are the Lake query lifecycle - they read, they do not write.
    { "Sid": "AuditTrailAndLake", "Effect": "Allow", "Resource": ["*"], "Action": [
      "cloudtrail:CancelQuery", "cloudtrail:DescribeTrails", "cloudtrail:GetEventSelectors",
      "cloudtrail:GetQueryResults", "cloudtrail:GetTrailStatus",
      "cloudtrail:ListEventDataStores", "cloudtrail:LookupEvents", "cloudtrail:StartQuery" ]},

    // Evidence-store posture: is the audit evidence encrypted, versioned, immutable, retained.
    // /govern/audit/posture, /govern/audit/conformance. This is the AGENTSEC05 control's own
    // evidence, which is why its absence reads as a failed control rather than a blank panel.
    { "Sid": "EvidenceStorePosture", "Effect": "Allow", "Resource": ["*"], "Action": [
      "dynamodb:DescribeContinuousBackups", "dynamodb:DescribeTable",
      "dynamodb:DescribeTimeToLive", "kms:DescribeKey", "kms:GetKeyRotationStatus",
      "kms:ListAliases", "kms:ListKeys", "s3:GetBucketObjectLockConfiguration",
      "s3:GetBucketPolicy", "s3:GetBucketVersioning", "s3:GetEncryptionConfiguration",
      "s3:GetLifecycleConfiguration", "s3:GetObject", "s3:ListBucket" ]},

    // Security findings. /govern/risk, /govern/data/taxonomy, /govern/operations.
    // ListFindingsV2 and ListFindings are BOTH needed: the code calls V2, and the probe calls
    // the v1 form.
    { "Sid": "SecurityFindings", "Effect": "Allow", "Resource": ["*"], "Action": [
      "access-analyzer:ListAnalyzers", "access-analyzer:ListFindings",
      "access-analyzer:ListFindingsV2", "detective:ListGraphs", "detective:ListInvestigations",
      "guardduty:GetFindings", "guardduty:ListDetectors", "guardduty:ListFindings",
      "inspector2:BatchGetAccountStatus", "inspector2:ListCoverage", "inspector2:ListFindings",
      "macie2:DescribeBuckets", "macie2:GetBucketStatistics", "macie2:GetFindingStatistics",
      "macie2:GetFindings", "macie2:GetMacieSession", "macie2:ListFindings",
      "securityhub:GetFindingAggregator", "securityhub:GetFindings",
      "securityhub:DescribeStandards", "securityhub:DescribeStandardsControls",
      "securityhub:GetEnabledStandards",
      "securityhub:ListFindingAggregators", "securitylake:ListDataLakes",
      "securitylake:ListLogSources", "securitylake:ListSubscribers" ]},

    // Logs, Insights queries and traces. /govern/operations, /govern/audit, /govern/shadow-ai.
    // DescribeAccountPolicies and GetDataProtectionPolicy are SEPARATE actions for the
    // account-scope and log-group-scope reads of the same feature. Both are required; this
    // estate has an account-level policy, so having only one produces a wrong answer.
    { "Sid": "ObservabilityAndTelemetry", "Effect": "Allow", "Resource": ["*"], "Action": [
      "logs:DescribeAccountPolicies", "logs:DescribeLogGroups", "logs:DescribeLogStreams",
      "logs:FilterLogEvents", "logs:GetDataProtectionPolicy", "logs:GetQueryResults",
      "logs:StartQuery", "logs:StopQuery", "xray:BatchGetTraces", "xray:GetIndexingRules",
      "xray:GetServiceGraph", "xray:GetTraceSegmentDestination", "xray:GetTraceSummaries" ]},

    // Glue catalog and data quality. /govern/data, /govern/data/quality, /govern/data/readiness.
    { "Sid": "DataCatalogAndQuality", "Effect": "Allow", "Resource": ["*"], "Action": [
      "glue:GetDataQualityRulesetEvaluationRun", "glue:GetDatabases", "glue:GetTables",
      "glue:ListCrawlers", "glue:ListDataQualityRulesetEvaluationRuns",
      "glue:ListDataQualityRulesets" ]},

    // Developer-AI and shadow-AI discovery. /govern/developer-ai, /govern/dev-tools,
    // /govern/shadow-ai. ec2:DescribeRegions also backs /govern region discovery.
    { "Sid": "DeveloperAiDiscovery", "Effect": "Allow", "Resource": ["*"], "Action": [
      "codecommit:GetBranch", "codecommit:GetCommit", "codecommit:GetFile",
      "codecommit:GetFolder", "codecommit:GetRepository", "codecommit:ListRepositories",
      "ec2:DescribeInstances", "ec2:DescribeRegions", "ec2:DescribeVpcs",
      "route53resolver:ListResolverQueryLogConfigAssociations",
      "ssm:DescribeInstanceInformation", "ssm:GetInventory", "ssm:ListCommands",
      "ssm:ListDocuments", "ssm:ListInventoryEntries" ]},

    // Operational health. /govern/operations. health and support are HARD-PINNED to
    // us-east-1 by core/region_config.py and botocore does NOT auto-pin them, so a wrong
    // region here is a silent failure, not a misleading one.
    { "Sid": "OperationalHealth", "Effect": "Allow", "Resource": ["*"], "Action": [
      "health:DescribeEventAggregates", "health:DescribeEvents",
      "support:DescribeTrustedAdvisorCheckSummaries", "support:DescribeTrustedAdvisorChecks" ]},

    // IAM reads and the account id. /govern/risk VendorIAMAccess, and the kill switch's own
    // armability probe. SimulatePrincipalPolicy is how the kill switch answers "could I arm
    // this" WITHOUT writing - keeping it read-only depends on this being granted.
    { "Sid": "IdentityAndPolicyReads", "Effect": "Allow", "Resource": ["*"], "Action": [
      "iam:GetPolicy", "iam:GetPolicyVersion", "iam:GetRole", "iam:GetRolePolicy",
      "iam:ListAttachedRolePolicies", "iam:ListPolicies", "iam:ListRolePolicies",
      "iam:ListRoles", "iam:SimulatePrincipalPolicy", "sts:GetCallerIdentity" ]},

    // AVA's OWN control-plane tables - not the customer's estate. Strictly speaking this
    // belongs on the Terraform task role, which already grants the data actions but NOT the
    // three Describe* control actions /govern/audit/posture needs. Listed here so the
    // inventory is complete; see section 5 for where it should actually live.
    { "Sid": "ControlPlaneOwnTables", "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:Scan"],
      "Resource": ["arn:aws:dynamodb:*:123456789012:table/fsi-control-plane-*",
                   "arn:aws:dynamodb:*:123456789012:table/fsi-control-plane-*/index/*"] },

    // Agent registry data-source tile. NOT a public AWS service, so the IAM prefix
    // `agent-registry` is UNVERIFIED - there is no service-authorization reference for it.
    { "Sid": "AgentRegistryReads", "Effect": "Allow", "Resource": ["*"],
      "Action": ["agent-registry:ListRegistries"] }
  ]
}
```

### Where this goes

**`platform/control_plane/infrastructure/iam/ava-govern-role.yaml`** — replace the eleven
read policies with this set. Do **not** put it on the Terraform `ecs_task` role: that role
already sits at ~9.5 KB of its 10,240-byte inline budget and has a recorded
`LimitExceeded` regression from 2026-08-07 (`modules/ecs/main.tf:258-262`); any new inline
grant there fails at apply. It is also already 6 attachments deep against the
10-managed-policies-per-role quota.

Not applied here, by design — four sibling agents are live and the brief is explicit that
infrastructure changes are out of scope for this pass.

---

## 5. Billable, and opt-in

### Billable

| Action | Cost | Where it belongs |
|---|---|---|
| **`bedrock:ApplyGuardrail`** | **per-invocation, billed.** Mutates nothing, but every call costs money. | A **separate, explicitly-opted-in statement**, never bundled with reads. A sibling agent's guardrail-efficacy probe needs it; `evaluation_runner` and `govern_guardrail_check_service` already call it. The existing `AVAGovernWriteActions` managed policy scopes it to `arn:aws:bedrock:*:123456789012:guardrail/*`, which is right. |
| `ce:*` (16 actions) | **$0.01 per request.** | Already in the read set above, because FinOps is unusable without it. `govern_data_source_probes` carries a 6-hour TTL on its four Cost Explorer probes for exactly this reason and reports `billed_usd`. Worth stating in a customer-facing deployment doc; not worth a separate statement. |

### Writes, which must stay opt-in

The Govern read surface needs **none** of these. Grant them deliberately or not at all.

```jsonc
{
  "Version": "2012-10-17",
  "Statement": [
    // BILLABLE. Guardrail efficacy probing. Mutates nothing; costs money per call.
    { "Sid": "GuardrailEfficacyProbe", "Effect": "Allow", "Action": ["bedrock:ApplyGuardrail"],
      "Resource": ["arn:aws:bedrock:*:123456789012:guardrail/*"] },

    // The HKMA R.4.3 kill switch. This is the ONE place Govern writes into a governed
    // account, and the Terraform `ecs_task_agent_killswitch` policy is the correct model:
    // scoped to three agent-execution-role name families, with an un-overridable Deny on the
    // control plane's own roles so it cannot self-escalate.
    { "Sid": "KillSwitchOnAgentExecutionRolesOnly", "Effect": "Allow",
      "Action": ["iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:ListRolePolicies"],
      "Resource": ["arn:aws:iam::123456789012:role/AmazonBedrockAgentCoreSDKRuntime-*",
                   "arn:aws:iam::123456789012:role/AgentCore-*",
                   "arn:aws:iam::123456789012:role/AmazonBedrockExecutionRoleForAgents_*"] },
    { "Sid": "NeverTheControlPlanesOwnRoles", "Effect": "Deny",
      "Action": ["iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy",
                 "iam:DetachRolePolicy"],
      "Resource": ["arn:aws:iam::123456789012:role/ava-cp-*"] },

    // Session termination - the kill switch's actual enforcement call, and the only gap in
    // section 3a that surfaces as an ERROR the user sees rather than as "unmeasured".
    { "Sid": "KillSwitchSessionTermination", "Effect": "Allow",
      "Action": ["bedrock-agentcore:StopRuntimeSession"], "Resource": ["*"] },

    // LLM-quality dashboards and alarms. PutDashboard and PutMetricAlarm overwrite by name,
    // so they can replace an existing dashboard or alarm; DeleteAlarms is bounded to AVA-*.
    { "Sid": "LlmQualityMetricsAndAlarms", "Effect": "Allow", "Resource": ["*"],
      "Action": ["cloudwatch:PutMetricData"],
      "Condition": { "StringEquals": { "cloudwatch:namespace": "AVA/LLMQuality" } } },
    { "Sid": "LlmQualityDashboards", "Effect": "Allow",
      "Action": ["cloudwatch:PutDashboard", "cloudwatch:PutMetricAlarm"], "Resource": ["*"] },
    { "Sid": "LlmQualityDeleteOwnAlarms", "Effect": "Allow", "Action": ["cloudwatch:DeleteAlarms"],
      "Resource": ["arn:aws:cloudwatch:*:123456789012:alarm:AVA-*"] },

    // Reviewed by AWS Support; modifies no resource.
    { "Sid": "ServiceQuotaRequests", "Effect": "Allow",
      "Action": ["servicequotas:RequestServiceQuotaIncrease"], "Resource": ["*"] }
  ]
}
```

**`xray:UpdateTraceSegmentDestination`, `logs:CreateLogGroup`, `logs:PutDeliverySource`,
`logs:PutDeliveryDestination` and `logs:CreateDelivery`** are also reachable from
`govern_agentcore_service` (the observability-enablement path, ~L2943-3063). They are
**omitted deliberately**: they provision telemetry rather than read it, and a read-only
Govern grant should not carry them. If that enablement button is meant to work in a
customer deployment it needs its own opted-in statement and its own review.

---

## 6. Where more permission is **not** the answer

These three are permissions-*shaped* and will be misdiagnosed as grants. Granting more will
not change any of them.

1. **AWS Config 710 → 25 rules IS `AccessDeniedException`, and it is not fixable.**
   685 of the 710 rules are Security-Hub-owned **service-linked** rules. AVA cannot read
   another service's service-linked Config rules regardless of what `config:*` it holds.
   The denial is real, the shape is a permission error, and the answer is not a policy
   change — it is reading Security Hub directly (which this policy already grants) or
   stating the 25 as the measurable floor. **Do not add Config actions to chase this.**

2. **AgentCore guardrail binding is not measurable from AWS at all.**
   `GetAgentRuntime` has **no guardrail field**. 31 of 38 agents reading as unverifiable is
   not a permissions gap and no grant closes it. The `GuardrailAndSafetyPosture` statement
   above gets you the guardrail *inventory* and account-level *enforcement*; per-runtime
   binding is simply not in the API.

3. **The region pin (§3b) is a scoping defect, not a missing action.**
   `kms:DescribeKey` on a trail's KMS key in another region returns `implicitDeny` under the
   current template. Adding `kms:*` would not fix it; widening the ARN's region field would.
   This is the failure most likely to be misread, because the symptom is identical.

Two more worth recording:

4. ~~**The honest-degrade note usually cannot distinguish AccessDenied from empty.**~~
   **Fixed 2026-10-23.** `core/aws_paging.paginate_bounded` caught `ClientError` and
   returned `failed=True, error=str(e)`, **discarding the error code**, at 48 call sites
   across 11 modules. So for most surfaces, "denied" and "zero rows" arrived at the UI as the
   same value.

   **What was dropped.** Only the *structured* code. `str(e)` does contain it — botocore's
   `ClientError.__str__` is a fixed template — so three separate regex workarounds had grown
   up to claw it back out of the text: `govern_agentcore_service._code_from_error_text`,
   `govern_data_catalog_service._degraded_from_error`'s parenthesised-word scan, and
   substring tests like `"AccessDeniedException" not in str(e)`. All three depended on a
   `__str__` format botocore does not promise to keep, and the weakest of them matched any
   parenthesised word at all.

   **What it carries now.** Three *additive* fields on `PageResult` — `error_code` (the
   contractual AWS code), `api` (the CamelCase operation, read off
   `client.meta.method_to_api_mapping` **before** the call, so it survives a failure that
   never reaches AWS), and `service` (the botocore service name) — plus `denied`,
   `denied_action` and a shared `denial_note()`. Additive means every one of the 48 callers
   keeps working unchanged; the ones that want the attribution opt in.

   `denied_action` composes the IAM action, e.g. `bedrock-agentcore:ListTagsForResource`.
   **Neither `signing_name` nor `endpoint_prefix` can produce it** (§1), so the prefix comes
   from a hand-maintained exception map over `service_name`, with identity as the documented
   fallback. Two reachable operations whose IAM action is spelled differently from the API
   call are mapped explicitly: `budgets:DescribeBudgets` → `budgets:ViewBudget` and
   `apigateway:GetRestApis` → `apigateway:GET`. They are the only two of §1's seven
   translations that can arrive here — the rest are S3 `Get*`/`Head*`, which are not paginable
   list operations.

   **A side effect worth stating: the note stopped leaking.** It used to interpolate the raw
   botocore message, whose tail is service free text that routinely carries an ARN and an
   account id. It now names only the code and the action; the raw text stays on
   `PageResult.error` for logging, where masking is applied at the point of use.

   `govern_risk_posture_service._fetch_posture` remains the reference for a *raising* read
   (four distinct notes, one naming the missing action verbatim), and
   `api/routes/govern_audit_manager.py:190-219` the best prior art for the harder case —
   Audit Manager returns `AccessDeniedException` when the *service is not enabled*, and
   `iam:SimulatePrincipalPolicy` proved the action was already allowed, which is why
   `denied` is a code test rather than a conclusion.

   **Still open: 20 of the 48 call sites.** Updated to surface the attribution:
   `govern_agentcore_service` (20 sites), `govern_security_service` (9),
   `govern_data_catalog_service` (6). Left for later, all of them off-limits to this pass:
   `govern_compliance_service` (10), `govern_controls_service` (5),
   `govern_rai_posture_service` (5). Also untouched: `govern_security_hub_ai_service` (8;
   **this entry said "the module is dead — no backend importer at all" until 2026-10-23, and
   that was false**, see item 5 below),
   `govern_automated_reasoning_service` (3, routed with no UI caller), `pipeline_service` (2),
   `guardrail_service` (2), `api/routes/guardrails.py` (2). Those last five carry the new
   fields already — they simply do not read them yet.

5. **Four Govern modules have no panel to degrade, and a fifth has no panel but does have
   callers.** `govern_security_lake_service`, `govern_service_quotas_service`,
   `govern_automated_reasoning_service` and `govern_pii_posture_service` are routed with zero
   UI callers. A permission gap on Security Lake, Service Quotas, Automated Reasoning or
   Macie-PII degrades nothing visible today. Their actions stay in the inventory — the calls
   exist, and the grant has to be in place before a panel consumes them — but they do not
   belong in a customer-impact count.

   **`govern_security_hub_ai_service` is NOT in that set. This document asserted twice that
   it was "dead — no backend importer at all"; both statements were wrong and were corrected
   on 2026-10-23.** It has four importers. None of them is in `api/routes/`, which is the
   likeliest origin of the error: a grep confined to the route layer finds nothing, and the
   module genuinely has no UI panel. What it has instead is the Govern Compliance Agent's
   tool layer, plus one backend harness:

   | Importer | Call |
   |---|---|
   | `applications/.../govern_compliance_agent/src/strands/tools/govern_tools.py` | `get_ai_findings(days=...)` |
   | `applications/.../govern_compliance_agent/src/langchain_langgraph/tools/security_tools.py` | `get_ai_inventory()` |
   | `platform/control_plane/backend/test_govern_compliance_agent.py` (two sites) | `get_ai_inventory()`, `get_ai_findings(days=7)` |

   The harness in that third row is **gitignored** (`.gitignore:135`, `platform/control_plane/backend/test_*.py`), so it is real and runnable but invisible to a reviewer and to any tracked-file search. Worth knowing when auditing this claim: two of the four importers are in `applications/`, which a backend-scoped search misses, and the other two are in a file git will not show you.

   **The real defect was broken call sites, not deadness,** and "dead" is what let it survive:
   a module nobody imports has no call sites worth checking. The strands tool imported
   `services.govern_securityhub_ai_service` — no underscore between "security" and "hub", a
   module that exists nowhere in the repo — and then called `list_ai_findings(days=...)`,
   which has never existed on the class. Its GuardDuty sibling in the same file called
   `list_findings(days=...)` and read `counts_by_severity`, neither of which exists either,
   and compared a string severity label against a float. Every one of those imports and calls
   sits **inside a function body**, so nothing failed at import time: the tools loaded,
   registered, and advertised themselves to the agent, and the first failure was at
   invocation. Fixed on 2026-10-23, along with a new public `get_ai_findings(days)` returning
   `AIFindingsResult` — the look-back window is applied server-side as a Security Hub
   `UpdatedAt` DateFilter, because the class had no windowed findings read for a tool to call.

   **Consequence for this document:** a permission gap on `securityhub:GetFindings` is not
   invisible. It degrades an agent's answer rather than a dashboard panel, which is harder to
   notice, not easier — there is no badge on an agent response. The eight actions stay in the
   inventory for a reason that is now a live call path rather than a precaution.

---

## 7. What is NOT verified

- **Nothing here was observed against a scoped role**, because none exists. The empirical
  results are `SimulateCustomPolicy` against the template's *rendered text*. The policy
  engine is the real one; the principal is not.
- **`guardduty:GetFindings` at resource level is inconclusive.** IAM's simulator will not
  resolve a GuardDuty detector ARN even against `Resource: "*"`, so the template's
  `detector/*` scoping was not verified either way. Re-confirmed 2026-10-23 in three
  configurations (`"*"`, region-wildcard `detector/*`, and `detector/*` pinned to the probe's
  own region — all `implicitDeny`; the same action with no `ResourceArns` — `allowed`). It was
  region-pinned like its seven neighbours and has been widened with them **by reasoning from
  identical ARN shape, not by measurement.** This is the one part of the §3b fix that is
  inferred.
- **The scoped-role path has never run against a real role**, for the same reason as
  everything else here: none exists. `core/aws_clients.py` is proven by `botocore.stub.Stubber`
  against the real STS service model — so the *response shape*, the *refresh boundary*, the
  *no-fallback guarantee* and the *region-tier behaviour* are all measured, and a real
  `sts:AssumeRole` round-trip is not. The error-code propagation in `core/aws_paging` is
  likewise Stubber-measured end to end, plus one live before/after on a running container
  (recorded with the change).
- **The federation chain in §9 has not been exercised.** It is derived from reading
  `core/aws_clients.client()` (a scoped client carries the scoped role's identity) plus the
  AWS role-chaining rules, not from a round-trip. There is no federation role to try it
  against, and `FRONTIER_AGENTS_FEDERATION_ROLE_ARN` is unset in every shipped config.
- ~~**The `agent-registry` IAM prefix is a guess.**~~ **VERIFIED 2026-10-26** as
  `agent-registry`, against the service-authorization reference page
  `list_agent-registry.html`. It is a public service and boto3 models the
  `agent-registry-control` client. See §1.
- ~~**`cloudformation:GetResource` / `ListResources` as the Cloud Control API prefix** was
  not verified.~~ **VERIFIED**: the authorization reference page `list_cloudcontrol.html`
  is titled *"AWS Cloud Control API (service prefix: cloudformation)"* and lists
  `cloudformation:GetResource` and `cloudformation:ListResources`. Note botocore's signing
  name here is a third string, `cloudcontrolapi`, which is neither the client id nor the
  IAM prefix. Those calls remain on a platform path
  (`api/routes/frontier_agents.py`) rather than a Govern read path, so they stay out of the
  policy above.
- **`access-analyzer:ListFindingsV2` is not an IAM action**, so the §3a row claiming it as
  a gap was wrong and the gate carried it until 2026-10-26, when it was corrected: the operation now maps to `access-analyzer:ListFindings` in `OPERATION_ACTION` and the `KNOWN_GAP` entry is gone. AWS documents that both `ListFindings` and
  `ListFindingsV2` authorize as `access-analyzer:ListFindings`. See §3a for the handoff.
- **No measurement in this file was taken against the inline-policy size limit until
  2026-10-26**, and when it was, the template turned out to be over it: 11,877 characters
  against 10,240. The never-called trim took it to 10,920, still over; converting
  `AVAGovernSecurityServices` to a managed policy took it to **7,594, under by 2,646**. §4's
  "it fits in a single inline policy" was an argument about a *proposed* regrouping, and
  it was read as a statement about the shipped template. See
  [`README.md`](README.md#how-this-template-fits-the-inline-policy-limit).
  There is now a gate for this -
  `test_the_inline_policy_aggregate_fits_and_does_not_grow` and
  `test_no_managed_policy_exceeds_its_own_cap` render the policies and measure
  them, so the figure cannot go stale again without failing a build.
- **The "no runtime-constructed operation names" claim rests on a negative grep**, not on a
  derivation. It is the one completeness statement here that could be wrong in a way the
  five passes would not reveal.
- **Statement sizes in §4 are measured; the current template's 9,489 characters is a
  separately-measured figure.** The repo's own README says "near 8-9 KB", which understates
  it — the real figure is 92.7% of the inline limit consumed.

---

## 8. The regression gate

`platform/control_plane/backend/tests/test_govern_iam_action_inventory.py` — **15 tests, all
passing** (re-run 2026-10-26; it was 9 when this section was written, and the six added
since cover the write half of the gate, the two prefix maps' agreement, the pass-D-only
operations, and the "a service botocore cannot model is named rather than silently lost"
case). It re-derives the inventory from source on every run (all five passes), parses the
template, and fails when code calls a Govern read action that is neither granted nor a named
entry in `KNOWN_GAP`. It also fails when a `KNOWN_GAP` entry has been *closed*, so the
ledger cannot rot.

Two things about it worth knowing before you trust a number it produces:

- **`UNMODELLED_SERVICES` is now empty, and that is the correct state.** Verified
  2026-10-26 on the pinned botocore floor: `continuum`, `agent-registry-control` and
  `securityagent` are all modelled, so nothing the backend builds a client for is invisible
  to the gate. If that set ever names a service again, read it as a question about the
  *environment* before the code — check the installed botocore against the
  `requirements.txt` floor first.
- **It is not infallible, and it is wrong about one action today.** It derives
  `access-analyzer:ListFindingsV2`, which is not an IAM action (§3a). When the gate and a
  primary AWS service-authorization or API reference page disagree, **the AWS page wins** —
  the gate's own docstring says the operation name is not the action name, and this is that
  error committed by the gate itself.

Proven in both directions: deleting `macie2:GetBucketStatistics` from `KNOWN_GAP` fails the
gate with that action named; restoring it passes. It makes no AWS calls — only the botocore
service model is read.

The template is parsed as **text, not YAML**: it carries 74 short-form intrinsics that
`yaml.safe_load` refuses, and **PyYAML is not in `requirements.txt`** (it arrives
transitively via `uvicorn[standard]`), so a merge gate must not depend on importing it.
The test skips when `infrastructure/` is absent — the backend image COPYs only `src/`,
`schemas/` and `templates/` — but `test_the_template_is_where_we_think` fails loudly if the
directory exists and the template has merely been renamed, so the gate cannot disappear
into a skip.

---

## 9. One grant this policy does NOT contain, and why it still matters

`sts:AssumeRole` on `FRONTIER_AGENTS_FEDERATION_ROLE_ARN`.

This is the one requirement that **appears only when the scoped role is deployed** and
that no amount of simulating the policy above will surface, because the thing that has to
change is on a *different* role.

### What changes

`api/routes/frontier_agents.py` mints an AWS console federation URL with
`sts:AssumeRole` on `FRONTIER_AGENTS_FEDERATION_ROLE_ARN`. That client is built through
`core/aws_clients.py`, so the caller's identity follows the credential path:

| `AVA_GOVERN_ROLE_ARN` | Caller | Shape |
|---|---|---|
| unset | the compute role (ECS task role, instance profile, …) | single hop |
| set | **AVAGovernRole** | role **chain** |

Routing that site was deliberate and it is the correct least-privilege outcome: the console
session is minted by the narrow role rather than by a wider compute identity.

### The operational catch

Two conditions, and the second is the one that gets missed:

1. The caller needs `sts:AssumeRole` on the federation role ARN.
2. **The federation role's trust policy must name the caller as a principal.** Deployments
   write that trust policy against the ECS task role, because that was the caller before.
   Setting `AVA_GOVERN_ROLE_ARN` changes the caller and the trust policy does not follow.

Neither is granted by this template. Rationale and the JSON to add:
`infrastructure/iam/README.md`, "Deploying this role changes who calls `sts:AssumeRole`
elsewhere", and the comment block above `AssumeRolePolicyDocument` in
`ava-govern-role.yaml`.

### Why this is documented rather than pre-granted

The federation role is not created by this stack and its ARN is deployment-specific, so
there is nothing to scope a grant to. Adding an unscoped `sts:AssumeRole` to a read-only
role to pre-empt a feature that is **off in every shipped configuration** — nothing in
`docker-compose.yaml` sets `FRONTIER_AGENTS_FEDERATION_ROLE_ARN` — would cost more than
the error it prevents.

### The failure mode is the safe one

This is the reason documenting it is sufficient. A missing trust statement produces
`AccessDenied`; it cannot produce a *wider* session. There is no quiet-widening path,
because `sts:AssumeRole` has no partial success and `core/aws_clients.py` has no credential
fallback — a configured role that cannot be assumed raises instead of reverting to ambient
credentials.

It is also attributable. The log line names both halves:

```
AssumeRole on arn:aws:iam::************:role/<federation-role>, attempted by
arn:aws:iam::************:role/AVAGovernRole, failed: <masked botocore message>
```

so "the caller lacks the action" and "the federation role does not trust the caller" stay
distinguishable, which matters because they are different fixes. The principal is named
explicitly rather than left to botocore's message, because that message is the part that
has to be masked: it quotes the account id and both role names, and
`mask_aws_error` → `mask_arn_in_text` → `mask_account_id` (that order; the inverse breaks
the ARN pattern and leaks `assumed-role/<role>/<session>`) removes exactly the attribution
an operator needs. Before this change the line was
`logger.error("AssumeRole on %s failed: %r", federation_role_arn, e)` — unmasked ARN,
unmasked botocore text — directly below a comment explaining that this text must not be
published. A log is not exempt.

### Session length, as a side effect

AWS caps a role **chain** at 3600 seconds regardless of the target role's
`MaxSessionDuration`. The call already requests `DurationSeconds=3600`, so nothing breaks;
but a federation role provisioned with a longer `MaxSessionDuration` will not deliver it
once `AVA_GOVERN_ROLE_ARN` is set.

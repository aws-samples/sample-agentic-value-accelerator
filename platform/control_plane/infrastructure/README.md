# Control Plane Infrastructure

This directory contains Terraform configuration for deploying the AVA Control Plane infrastructure on AWS.

## THIS ROOT HAS NEVER BEEN APPLIED — read before planning any work against it

Measured 2026-10-22 against the dev account:

- **No state file exists here**, and the `backend "s3"` block in `main.tf` is commented
  out. `terraform state list` reports "No state file was found!".
- **Nothing this root declares is deployed.** Re-verified 2026-10-26: no `AVAGovernRole`
  (`NoSuchEntity`), the only ECS cluster in us-east-2 is one unrelated cluster (`algo`),
  and the only CloudFormation stack is one unrelated stack (`algotrading`). So the ECS
  service, its task role, and everything hanging off them are not running in this account.
- The config declares **400 resource blocks** (re-counted 2026-10-26; it was 399) across
  **24 instantiated modules**. Note `modules/` holds **26 directories** — `bastion` and
  one other are present but not instantiated from this root, so a count of directories is
  not a count of what a `plan` would create.

Two consequences, both easy to get wrong:

1. **`terraform apply` here is a first-time deployment, not a reconciliation.** With no
   state it would attempt to CREATE all 399 resources. Do not run it expecting a
   no-op diff against live infrastructure.
2. **There is no drift to "import".** The live `fsi-control-plane-*` Govern tables were
   created from `environments/dev/` and are documented there; a handful of other live
   resources were created out-of-band. Importing 399 addresses that mostly have no
   counterpart is not reconciliation, it is a migration project — scope it as one.

**How the control plane actually runs today:** locally, via
`platform/control_plane/docker-compose.yaml`, against this AWS account. The backend
container mounts `~/.aws`, so it authenticates as the developer's own IAM principal —
**not** as `aws_iam_role.ecs_task`. That matters for any IAM-dependent feature: the
grants in `modules/ecs/main.tf` (for example `ecs_task_agent_killswitch` and
`ecs_task_agent_tagging`) have no live target, and the permission a local feature
actually exercises is the developer's.

Those two policies are nonetheless **verified correct for the day this is deployed**:
`terraform validate` passes, a targeted `terraform plan` renders them, and IAM Access
Analyzer (`validate-policy --policy-type IDENTITY_POLICY`) returns zero findings,
including no overly-permissive finding on the scoped `iam:PutRolePolicy` grant.

## Architecture

The infrastructure includes:

- **API Gateway**: HTTP API with VPC Link for private integration
- **ECS Fargate**: Containerized backend service with auto-scaling
- **DynamoDB**: **19** control-plane tables from `modules/dynamodb` (re-counted 2026-10-26; this said 17), each named `<name_prefix>-*` — `app-factory`, `application-catalog`, `deployment-metadata`, `deployments`, `guardrails`, `policies`, `prioritization`, `maturity`, `business-cases`, `knowledge`, `operating-model`, `organization-design`, `mcp-servers`, `identity-providers`, `approval-policies`, `approval-requests`, `a2a-agents`, **`evaluations`**, **`login-events`**. All 19 set `point_in_time_recovery { enabled = true }` and 16 global secondary indexes are declared across them. Note that **no Govern table is declared in this module** — the `fsi-control-plane-*` tables the Govern module reads and writes live in `environments/dev/main.tf` and are documented in [environments/dev/README.md](environments/dev/README.md). **Corrected 2026-12-07: this said "the 21 `fsi-control-plane-*` tables", one number standing in for two different populations.** DECLARED is **22 distinct names** across the `.tf` tree; LIVE is **23 tables in us-east-2** and **23 in us-east-1**, an identical name set in both. **Region attribution corrected 2026-12-08:** this used to gloss us-east-2 as "the `environments/dev` root's `var.aws_region` default, `environments/dev/variables.tf:24`" and us-east-1 as "the ROOT stack's own `var.aws_region` default, `variables.tf:4`; the two roots do NOT default to the same region, read 2026-12-07". **Both roots now default to us-east-1** — `environments/dev/variables.tf` declares `default = "us-east-1"` (the line also moved off `:24`) and `infrastructure/variables.tf:4` already did, both read 2026-12-08 — so us-east-2 is NOT a Terraform default anywhere; it is the local-Compose region, pinned in `../docker-compose.override.yaml`. us-east-1 is also where the deployed demo reads (task definition `ava-cp-dev-110193-task:28`, measured 2026-12-07, second-hand here and not independently re-verified). The counts themselves are unchanged — measured 2026-12-07 with boto3 `dynamodb list_tables`, region passed explicitly on every call, filtered to the `fsi-control-plane-` prefix. Keep declared and live apart, because neither is a subset of the other — and the set difference closes exactly, re-derived 2026-12-07 by differencing the declared set (`grep -rhoE '"fsi-control-plane-[a-z0-9-]+"' --include=*.tf` over `infrastructure/`, 22 distinct) against the live set: **2 declared but not live** (`fsi-control-plane-guardrails`, `fsi-control-plane-govern-caller-rules`), so **20 of the 22 declared names are live**, plus **3 live under no `fsi-control-plane-*` literal at all** (`approval-policies`, `approval-requests`, `service-approval`). 20 + 3 = **23**, in each region, which is the whole point: a count of declarations can neither bound nor be bounded by a count of tables. Each has its own home region (see [Region model](#region-model-three-tiers-do-not-collapse-them))

> ### TRAP: `modules/dynamodb` manages tables nothing reads
>
> **Measured 2026-10-26.** This module names its tables `${var.name_prefix}-*`, and
> `name_prefix` is `"${var.project_name}-cp-${var.environment}-${local.account_id_short}"`
> (`main.tf:37`), so with the default `project_name = "ava"` the module's tables would be
> `ava-cp-dev-<acct6>-app-factory` and so on.
>
> **Corrected 2026-12-07, and the defect was REGION SCOPE rather than arithmetic.** This
> said: "**None of those exist.** `aws dynamodb list-tables --region us-east-2` returns 21
> tables and every one of them is named `fsi-control-plane-*`; there is not a single
> `ava-cp-*` table in the account." The first clause and the last are both false as worded.
> Measured 2026-12-07 with boto3 `dynamodb list_tables`, region passed explicitly on every
> call (not the AWS CLI, whose region can come from the ambient shell):
>
> | region | `fsi-control-plane-*` | `ava-cp-dev-*` |
> |---|---|---|
> | us-east-2 — the local Compose region | **23** (this said 21) | **0** |
> | us-east-1 — where the deployed demo reads, and **both** roots' `var.aws_region` default | **23**, identical name set | **21** |
>
> **Region attributions in the two rows above corrected 2026-12-08.** They said us-east-2 was
> "the `environments/dev` root's `var.aws_region` default" and us-east-1 was "the ROOT stack's
> own `var.aws_region` default". That is no longer true of either root: `environments/dev/
> variables.tf` now declares `default = "us-east-1"` and `infrastructure/variables.tf` already
> did, both read 2026-12-08, so **the two roots now default to the SAME region** and us-east-2
> is no Terraform default at all — only the local-Compose pin. The TABLE COUNTS are untouched;
> they were measured 2026-12-07 and only the region labels were wrong.
>
> So **21 `ava-cp-dev-*` tables are live, in us-east-1**. "Not a single `ava-cp-*` table in
> the account" was only ever true of **us-east-2**, and restating a region-scoped
> `list-tables` result as an account-wide fact is precisely what made it wrong. What this
> file cannot tell you is who created those 21 or who reads them — there is no state file
> here, so do not read their existence as evidence that this root was applied.
>
> **BUT THE TWO POPULATIONS RECONCILE EXACTLY, AND THAT IS WORTH RECORDING WITHOUT
> OVERREADING IT.** Measured 2026-12-07: the live `ava-cp-dev-*` suffix set in us-east-1 is
> **set-equal** to the `${var.name_prefix}-*` DynamoDB names this tree declares — 19 in
> `modules/dynamodb`, 1 in `modules/service_approval` (`service-approval`), 1 in
> `modules/state_backend` (`tf-lock`) = **21 declared, 21 live, zero on either side of the
> difference**. Method: `grep -hE '^\s+name\s+=\s+"\$\{var\.name_prefix\}-'` over the three
> module files, differenced against `boto3 dynamodb list_tables` with the region passed
> explicitly.
>
> **What that does and does not license.** Exact set equality is what a successful apply of
> the ROOT stack looks like, so "none of those exist" is not merely mis-scoped, it is
> backwards: every one of them exists. It still does **not** prove Terraform created them —
> with no state file anywhere, 21 hand-made tables with matching names are indistinguishable
> from 21 applied ones, and that is a real possibility here because every `fsi-control-plane-*`
> table was created outside Terraform. So: **the naming trap above is about `fsi-control-plane-*`
> versus `ava-cp-dev-*` and is unaffected; the "nothing this root declares is deployed" claim
> at the top of this file is now in tension with a measurement and needs a human to settle it,
> not another inference.** Flagged, deliberately not resolved here.
>
> One method caveat, because a near-miss was corrected while deriving this: a first extraction
> pass reported `a2a-agents` as live-but-undeclared. That was a REGEX defect, not a finding —
> `modules/dynamodb/main.tf:792` declares `"${var.name_prefix}-a2a-agents"` plainly. When a
> census like this disagrees with the code by exactly one row, check whether the EXTRACTION
> moved before concluding the population did.
>
> **The trap survives on the NAME alone — and a region story briefly written here does not
> survive at all. Retracted 2026-12-07, by reading the files instead of inferring from the
> `environments/dev` table above.** The retracted sentence claimed a GSI added to
> `modules/dynamodb` "would be created in `var.aws_region`, i.e. us-east-2 … a different
> region from the one this root would create them in". The actual chain: `modules/dynamodb`
> is instantiated by the **ROOT** stack (`main.tf:92`) with no `providers =` argument, so it
> inherits the default provider, whose `region = var.aws_region` (`main.tf:22`) — and the
> ROOT's `var.aws_region` defaults to **us-east-1** (`variables.tf:4`). **Corrected
> 2026-12-08: the next clause said "us-east-2 is the `environments/dev` root's default
> (`environments/dev/variables.tf:24`)", and that is no longer so** — that root now declares
> `default = "us-east-1"` as well (read 2026-12-08; the line also moved off `:24`). Either
> way that root does not instantiate this module at all: it sources only `modules/litellm`
> and `modules/bastion` (`:210`, `:233`).
>
> **Corrected 2026-12-08: this said "Two roots, two different region defaults, and this file
> had never said so." THE TWO ROOTS NOW DEFAULT TO THE SAME REGION, us-east-1.** The
> `environments/dev` default was changed from us-east-2 because its stated premise — that
> us-east-2 was the demo account's control-plane region — was false; the deployed control
> plane reads us-east-1 (task definition `ava-cp-dev-110193-task:28`, measured 2026-12-07,
> second-hand here and not independently re-verified). **The conclusion below is UNCHANGED
> and is now true for a simpler reason:** at the defaults a GSI added here lands in the
> *same* region as the 21 live `ava-cp-dev-*` tables, so the trap is about the NAME and never
> about the region. Do not reach for a region explanation of it — and note that the two roots
> agreeing today is a fact to re-read, not a property, since each declares its own default.
>
> The tables the backend actually reads are the `fsi-control-plane-*` ones, declared inline
> in `environments/dev/main.tf`, **with zero global secondary indexes** (verified:
> `grep -c global_secondary_index environments/dev/main.tf` returns 0, against 16 in
> `modules/dynamodb/main.tf`).
>
> **The consequence is the dangerous part: an index added to `modules/dynamodb` applies
> cleanly and is silently unreachable.** `terraform plan` shows a GSI being created, the
> apply succeeds, and no query ever uses it, because the table the query hits is a
> different table in a different declaration with a different name. If you need an index on
> a table the backend reads, add it in `environments/dev/main.tf` — and note those tables
> are in no state file, so that needs `terraform import` first.
- **S3**: Project archives (Quick Deploy source) and frontend static hosting
- **Step Functions**: CI/CD deployment pipeline orchestration (Validate → Normalize → Build → Monitor → Capture → Record); source-agnostic — drives both S3 archive and CodeCommit-backed deployments
- **CodeBuild**: Dual-source IaC execution in isolated Docker containers (Terraform, CDK, CloudFormation). Clones from CodeCommit *or* unzips an S3 archive based on Step Functions input
- **CodeCommit**: Pre-seeded `fsi-foundry-*` repositories — one per FSI Foundry use case + one per reference implementation — that back the frontend's "Deploy from Git" option. Seeded via `scripts/seed-codecommit.sh init`
- **EventBridge**: Deployment lifecycle events with dead-letter queue, plus per-repo git push / PR-merge rules that auto-trigger Step Functions
- **State Backend**: Terraform remote state (S3 + DynamoDB locking) per deployment
- **CloudFront**: CDN for frontend distribution
- **Cognito**: User authentication and authorization
- **CloudWatch**: Logs, metrics, alarms, and dashboards
- **ECR**: Container registry for backend Docker images
- **VPC** (Optional): Can use existing VPC or create new one

## Region model (three tiers, do not collapse them)

"Region" is three unrelated questions in this platform, and they are resolved
separately in `backend/src/core/region_config.py`. They used to share a single
`region` field, and the failure mode was silent rather than loud: an AWS API call
against the wrong region *succeeds* and returns that region's smaller or empty
inventory instead of raising. That is how the Operations Hub reported a 1-agent
fleet when the real fleet was 36 — under a Live badge.

> **Corrected 2026-12-08: the `AWS_REGION` row below said `us-east-2` in the "Demo account"
> column, and that was the LOCAL-COMPOSE value standing in for the deployment's.** The
> DEPLOYED demo control plane reads **`us-east-1`** — measured 2026-12-07 from the ECS service
> (cluster `ava-cp-dev-110193-cluster` → service `ava-cp-dev-110193-service` → task definition
> `ava-cp-dev-110193-task:28`, all 4 running tasks on that revision, setting
> `AWS_REGION=us-east-1` and `AWS_DEFAULT_REGION=us-east-1`); reported second-hand and **not
> independently re-verified here**. `us-east-2` is where LOCAL COMPOSE points tier 1, pinned in
> `../docker-compose.override.yaml`. The column is split below so the two cannot be conflated
> again — they are different deployments of the same code, not two names for one region, and
> the `fsi-control-plane-*` table names exist and are POPULATED in both with diverged contents.

| Setting | Tier | Points at | Deployed demo | Local compose |
|---------|------|-----------|---------------|---------------|
| `AWS_REGION` | 1 — control plane | AVA's own DynamoDB tables and infrastructure | `us-east-1` (this said `us-east-2`) | `us-east-2` |
| `GOVERN_AWS_REGION` | 2 — governed fleet | The governed estate: Bedrock agents, AgentCore runtimes, guardrails, and the CloudWatch metrics they emit | `us-east-1` | `us-east-1` |
| `CONTROL_PLANE_TABLE_REGION` | 1 — override | Relocates **every** control-plane table at once. Empty means `AWS_REGION` | unset | unset |
| `<TABLE_KEY>_TABLE_REGION` | 1 — override | Relocates **one** table. `<TABLE_KEY>` is the settings prefix before `_TABLE_NAME`, e.g. `GOVERN_OPERATIONS_TABLE_REGION`, `GOVERN_COMPLIANCE_TABLE_REGION`, `FINOPS_SPEND_TABLE_REGION` | `GUARDRAILS_TABLE_REGION=us-east-1` | `GUARDRAILS_TABLE_REGION=us-east-1` |

Note what the two tier-1 cells now show and the tier-2 cells do not: **on the deployed demo
tiers 1 and 2 currently hold the SAME value**, and that is a coincidence of this account, not
a reason to merge the settings. Local compose is the configuration in which they visibly
differ, which is why that column is kept rather than described in prose.

A control-plane table's home region resolves most-specific-first through
`region_config.table_region()`:

```
<TABLE_KEY>_TABLE_REGION  →  CONTROL_PLANE_TABLE_REGION  →  AWS_REGION
```

Resolution is **configured, never discovered**. Probing candidate regions for a
matching table name was considered and rejected: if the same name exists in two
regions, discovery silently picks one, and a control-plane table (read-write)
picked at random is a split-brain write target.

**Tier 3 — global and pinned services**, via `region_config.resolve_service_region()`.
Two sub-cases that are not interchangeable:

- botocore auto-pins the endpoint for `ce`, `budgets`, `organizations`, and `iam`, so
  whatever region you pass is ignored. Cost Explorer and Budgets fall here — passing a
  governed region is harmless but misleading, because it implies a per-region call that
  cannot happen.
- botocore does **not** auto-pin `health` or `support`, so a wrong region there is a
  real failure. These need the explicit pin.

> **Corrected 2026-10-26. The coverage gap this section used to describe is closed, and
> the replacement text matters because the fix introduced a prompt.**
>
> The old claim — "nothing under `infrastructure/` references `GOVERN_AWS_REGION`,
> `CONTROL_PLANE_TABLE_REGION`, or any `*_TABLE_REGION`" and "this IaC wires `AWS_REGION`
> only ... to `us-east-2`" — is no longer true. `environments/dev/main.tf` now wires all of
> it, from variables rather than literals:
>
> | Env var in the backend task definition | Source | Default |
> |---|---|---|
> | `AWS_REGION` | `var.aws_region` | `us-east-1` (**corrected 2026-12-08: this cell said `us-east-2`**) |
> | `GOVERN_AWS_REGION` | `var.govern_aws_region` | **none — see below** |
> | `GUARDRAILS_TABLE_REGION` | `var.guardrails_table_region != "" ? ... : var.aws_region` | `""` |
>
> The `AWS_REGION` default moved because `var.aws_region`'s own default did:
> `environments/dev/variables.tf` now declares `default = "us-east-1"`, read 2026-12-08. It
> had been `us-east-2` on the stated premise that us-east-2 was "the demo account's
> control-plane region", which was false — us-east-2 is the local-compose region, and the
> deployed control plane reads us-east-1 (task definition `ava-cp-dev-110193-task:28`,
> measured 2026-12-07, second-hand here and not independently re-verified).
>
> Binding `AWS_REGION` to `var.aws_region` is the point: this root's provider region *is*
> `var.aws_region`, so the region the backend reads from cannot drift from the region the
> tables were created in. With the old literal, `-var aws_region=us-west-2` would have
> provisioned every table in us-west-2 while still pointing the backend at us-east-2,
> where every Scan returns an empty list and no error. (That last clause is TRUE HISTORY
> about the retired literal and is deliberately left naming us-east-2.)

### `var.govern_aws_region` has no default, so Terraform PROMPTS for it

`variable "govern_aws_region"` (`environments/dev/variables.tf:63`) declares **no
`default`**. That is deliberate — a pipeline that has not decided which region it governs
should stop rather than guess — but it has two operational consequences:

- **`terraform plan` and `terraform apply` prompt interactively**, and `-input=false`
  **fails** naming the variable. CI must set it:

  ```bash
  export TF_VAR_govern_aws_region=us-east-1   # or: TF_VAR_govern_aws_region=
  terraform plan -input=false
  ```

- **Empty is a valid and meaningful answer everywhere.** It means "the governed fleet is in
  `AWS_REGION`", which `Settings.__init__` resolves. Pressing Enter at the prompt is
  correct for a single-region deployment. The variable's `validation` block accepts `""`
  and otherwise requires something region-shaped, because `us-east1` is not a crash — boto3
  builds a client, the call may resolve, and what comes back is not your account's
  inventory.

`platform/control_plane/scripts/deploy.sh` asks the same question for the Compose path when
`GOVERN_AWS_REGION` is set in neither the shell nor `.env`, and **writes the answer into
`.env`** so it is asked once. It distinguishes "set to empty" from "not set" using
`${VAR+x}`, because `GOVERN_AWS_REGION=""` is a real answer.

`var.guardrails_table_region` **keeps** its default (`""`) and is deliberately *not*
prompted: a fresh deploy's guardrails table is created by this root in `var.aws_region`, so
`""` is not merely a reasonable default, it is the only correct answer. Prompting for it
would put a question with one right answer next to the question that genuinely has two.

> **Git Bash:** prefix `aws logs` calls with `MSYS_NO_PATHCONV=1`. Without it a log group
> name like `/aws/bedrock/model-invocations` is rewritten to a local filesystem path on the
> way to the CLI and the API returns a misleading `AccessDeniedException` about a path you
> never named.

## Known state and coverage caveats

Recorded rather than hidden — read these before trusting a `terraform plan` from
this tree.

- **There is no `terraform.tfstate` anywhere under `infrastructure/`.** The root stack's
  `backend "s3"` block in `main.tf` is commented out, and `environments/dev/backend.tf`
  declares `backend "local"` with no state file present. Verification of this tree is
  therefore limited to `terraform init -backend=false`, `terraform fmt -check`, and
  `terraform validate` — **`terraform apply` has never been run from it.** Resources
  that already exist in AWS, including the two new Govern tables, exist in no state
  file, so a first `apply` would attempt to create rather than adopt them; they need
  `terraform import` first.
- **State divergence: `fsi-control-plane-guardrails` is declared here and exists in NO
  region.** **Corrected 2026-12-07, and the old text was wrong twice over.** It said the
  table "actually lives in us-east-1 (confirmed 2026-10-26: it is the only
  `fsi-control-plane-*` table in us-east-1, and it is absent from the 21 in us-east-2)".
  Measured 2026-12-07 by boto3 `dynamodb describe_table`, region passed explicitly, once per
  region across twelve regions — us-east-1, us-east-2, us-west-1, us-west-2, eu-west-1,
  eu-west-2, eu-central-1, ap-southeast-1, ap-southeast-2, ap-northeast-1, ca-central-1,
  sa-east-1 — and **every one returned `ResourceNotFoundException`**. us-east-1 is also not
  sparse: it holds **23** `fsi-control-plane-*` tables, the same name set as us-east-2's 23,
  and this table is in neither. So it is declared in the `environments/dev` root and live
  nowhere probed. (**Corrected 2026-12-08: this called that "the us-east-2 `environments/dev`
  root".** Its `var.aws_region` now defaults to `us-east-1`, read 2026-12-08, so naming the
  root by a region is what went stale — and the finding never depended on the region, since
  the table is absent from all twelve probed.) It is not alone in that: differencing the declared set against
  the live one (2026-12-07) leaves **two** declared names that are live in no region, this
  one and `fsi-control-plane-govern-caller-rules`, so do not read it as a unique anomaly.
  **The wiring is deliberately UNCHANGED**, because where that table should live is a human
  decision and not a documentation fix: the running backend still sets
  `GUARDRAILS_TABLE_REGION=us-east-1` in `docker-compose.yaml`, and the task definition no
  longer hardcodes it — it reads `var.guardrails_table_region`, default `""`, meaning
  "wherever this root created it", i.e. `var.aws_region`. Read that `us-east-1` override as a
  **pointer at a table that is not there**, rather than as a region correction that is
  working.
- **Live tables declared under no `fsi-control-plane-*` literal: THREE, not one.**
  **Re-derived 2026-12-07** by differencing the declared set
  (`grep -rhoE '"fsi-control-plane-[a-z0-9-]+"' --include=*.tf` over `infrastructure/`)
  against the live set (boto3 `dynamodb list_tables`, region passed explicitly). This said
  "**One** live table is declared nowhere in this tree: `fsi-control-plane-service-approval`
  exists in us-east-2" — short on both the count and the region. The three are
  `fsi-control-plane-approval-policies`, `fsi-control-plane-approval-requests`, and
  `fsi-control-plane-service-approval`, and all three are live in **both us-east-2 and
  us-east-1**. `approval-policies` and `approval-requests` are the easy ones to miss.
  **All three ARE declared as resources — under a different name**, built from
  `${var.name_prefix}-*`, which resolves to the `ava-cp-dev-*` family:
  `modules/dynamodb/main.tf:738` and `:766` for `approval-policies` and `approval-requests`,
  `modules/service_approval/main.tf:25` for `service-approval`. So the resource exists while
  the `fsi-control-plane-*` name the backend actually reads is declared nowhere — the same
  declared-vs-read split the TRAP note above is about, not a separate defect. A
  `terraform destroy` will not remove any of the three under the names the backend reads,
  and a `plan` will not mention them, in either region.
- **`modules/dynamodb` declares no Govern table.** **Re-counted 2026-12-07** by reading
  `environments/dev/main.tf`; this said **21** names, **9** through the `for_each`, at lines
  `:1198-1238`, undercounted "by 8" — all four figures have moved. **22 distinct**
  `fsi-control-plane-*` names are declared across the `.tf` tree, all of them in
  `environments/dev/main.tf`: **12** as individual `aws_dynamodb_table` resources and **10**
  through one `for_each` over `local.control_plane_tables`
  (`environments/dev/main.tf:1335-1356`, inside the `locals {` that opens at `:1332`, with
  `resource "aws_dynamodb_table" "control_plane"` at `:1359`). `govern_caller_rules` is the
  tenth `for_each` entry. The file holds **13** `resource "aws_dynamodb_table"` blocks, so a
  count taken by grepping for that string undercounts the 22 declared names by **9**. All of
  these are DECLARED counts; the live population is 23 in us-east-2 and 23 in us-east-1 (see
  the DynamoDB bullet under [Architecture](#architecture)).
  **One caveat on the name-literal grep, since it is cited as a method in two places here:
  it reads comments as well as code.** Checked 2026-12-07: the only `fsi-control-plane-*`
  literal outside `environments/dev/main.tf` is in a COMMENT at `modules/dynamodb/main.tf:32`
  (a worked `Query(TableName=…)` example), and it names a table that is really declared, so
  the 22 is right today. A comment naming a table that is declared nowhere would inflate it.
- **PITR on the `environments/dev` tables: 19 of 22 DECLARED; IN EFFECT on 1 of the 23 live
  tables in us-east-1 and 0 of the 23 in us-east-2.** **Re-measured 2026-12-07.** This said
  "**12 of 21 declared, 0 of 21 in effect**", and before that "2 of 11"; the declared half
  moved because the tree moved, the in-effect half because the account did.
  Declarations counted by reading `environments/dev/main.tf`: **ten**
  `point_in_time_recovery {` blocks, every one `enabled = true` (this said "Four"). Nine sit
  on individual resources and the tenth is inside the `for_each`, so it covers **ten**
  tables (this said "nine") — the ten `local.control_plane_tables` entries — which is 9 + 10
  = **19 of the 22 declared names**. The names that declare nothing and sit at the AWS
  default of off are **three**, not nine, and they are worth naming:
  `fsi-control-plane-deployments`, `fsi-control-plane-guardrails`, and
  `fsi-control-plane-finops-spend`. That is the deliberate demo posture, also recorded under
  "Hardening required before production" in the root
  [`SECURITY.md`](../../../SECURITY.md). All 19 tables in `modules/dynamodb` enable PITR.
  In-effect measured 2026-12-07 by boto3 `dynamodb describe_continuous_backups`, one call per
  table with the region passed explicitly: **1 of the 23 live `fsi-control-plane-*` tables in
  us-east-1** — only `fsi-control-plane-govern-operations` — and **0 of the 23 in us-east-2**.
  **That one is not Terraform and the account agreeing.** It was enabled BY HAND, out of
  band, on 2026-12-04. This tree still holds no state file, so no declaration has been
  reconciled against any live table and the declaration is still not the reason the account
  agrees anywhere. Closing it properly needs `terraform import` plus an apply, or a
  deliberate one-off `aws dynamodb update-continuous-backups` per table. **Treat every other
  live table as PITR-off until then — the other 22 in us-east-1, and all 23 in us-east-2.**
- **`deletion_protection_enabled` is unset on all 22 declared names**, and on all 19 in
  `modules/dynamodb`, so `terraform destroy` still works for dev teardown. **Only the
  denominator changed here — this said "all 21" — and the FACT itself survives
  re-measurement unchanged**, which is why it is stated rather than softened: measured
  2026-12-07 by boto3 `dynamodb describe_table` per table with the region passed explicitly,
  deletion protection is enabled on **0 of the 23** live `fsi-control-plane-*` tables in
  us-east-1 and **0 of the 23** in us-east-2 (`DeletionProtectionEnabled: False` on every
  one), and on **0 of 132** tables account-wide in us-east-1. In
  `environments/dev/main.tf` the three occurrences of the string are comments explaining
  the omission, not settings. Turn it on before this stack backs anything audited.
- Comments in `environments/dev/main.tf` next to the `govern_compliance` and
  `govern_operations` resources name the previous table names on purpose, as historical
  notes explaining why the rename happened. Do not "fix" them.

## Prerequisites

- Terraform >= 1.0
- AWS CLI configured with appropriate credentials
- Docker (for building container images)
- An AWS account with necessary permissions

## Quick Start

### 1. Configure Environment Variables

Copy the example env file:

```bash
cp .env.example .env
```

Edit `.env` with your configuration:

```bash
# Required
# Tier 1 ONLY: the control-plane region — where AVA's own tables and infra go.
# This does NOT set where the governed fleet lives; that is GOVERN_AWS_REGION.
# See "Region model" above.
#
# CORRECTED 2026-12-08: this said "In the demo account the control plane is
# us-east-2 and the governed fleet us-east-1, so the example below is the demo's
# value", over AWS_REGION=us-east-2. The deployed demo's control plane is
# us-east-1 — measured 2026-12-07 from the ECS service (task definition
# ava-cp-dev-110193-task:28, all 4 running tasks on that revision, setting
# AWS_REGION=us-east-1); second-hand here and not independently re-verified.
# us-east-2 is the LOCAL COMPOSE region, pinned in ../docker-compose.override.yaml.
# Note this block was also out of step with the file it is quoting: the real
# .env.example in this directory already reads AWS_REGION=us-east-1.
# Change it to yours rather than copying it.
AWS_REGION=us-east-1
ENVIRONMENT=dev

# Tier 2: the governed fleet. `environments/dev` reads this as
# var.govern_aws_region, which has NO DEFAULT and therefore prompts; set
# TF_VAR_govern_aws_region in CI. Empty is valid and means "same as AWS_REGION".
GOVERN_AWS_REGION=us-east-1

# The stated split, asserted at backend startup: the backend compares it to what
# it actually resolved and refuses to start on a mismatch. Set it wherever you set
# AWS_REGION, and do NOT derive it by interpolating AWS_REGION — interpolation
# reads the AMBIENT shell variable, so a derived expectation asserts the very
# ambient region the assertion exists to catch.
#
# CORRECTED 2026-12-08: this said control=us-east-2. An assertion that states the
# wrong region is worse than none — it passes on the misconfiguration and fires on
# the correct one. For the DEPLOYED control plane the control tier is us-east-1
# (see the AWS_REGION correction above). control=us-east-2 remains correct for the
# LOCAL stack only, and is pinned there in ../docker-compose.override.yaml next to
# the AWS_REGION it describes — which is exactly why that file holds its own copy.
REGION_TIERS_EXPECTED=control=us-east-1,governed=us-east-1

# Optional - Use existing VPC (recommended for faster deployment)
VPC_ID=vpc-xxxxx
PUBLIC_SUBNET_IDS=subnet-xxx,subnet-yyy
PRIVATE_SUBNET_IDS=subnet-aaa,subnet-bbb

# Optional - Custom domain
DOMAIN_NAME=ava-platform.example.com
HOSTED_ZONE_ID=Z1234567890ABC
```

### 2. Configure Terraform Variables

Copy the example tfvars file:

```bash
cp terraform.tfvars.example terraform.tfvars
```

Edit `terraform.tfvars` with your values.

### 3. Initialize Terraform

```bash
terraform init
```

### 4. Review the Plan

```bash
terraform plan
```

### 5. Deploy Infrastructure

```bash
terraform apply
```

This will create all necessary AWS resources. The deployment typically takes 15-20 minutes.

## Using Existing VPC

To use an existing VPC (recommended to avoid long VPC creation time):

1. Set these variables in your `.env` or `terraform.tfvars`:

```hcl
vpc_id             = "vpc-xxxxx"
public_subnet_ids  = ["subnet-xxxxx", "subnet-yyyyy"]
private_subnet_ids = ["subnet-aaaaa", "subnet-bbbbb"]
```

2. Leave them empty to create a new VPC:

```hcl
vpc_id             = ""
public_subnet_ids  = []
private_subnet_ids = []
```

## Enabling the "Deploy from Git" path (CodeCommit)

The Control Plane supports two deployment source modes, and both share the same CodeBuild pipeline:

| Source | UI tab | What gets cloned / unzipped |
|--------|--------|-----------------------------|
| **S3 archive** | Quick Deploy | Backend packages the use case source on demand, uploads to `s3://<project-archives>/deployments/<id>/<name>.zip`, CodeBuild unzips it |
| **CodeCommit** | Deploy from Git | CodeBuild `git clone`s one of the pre-seeded `fsi-foundry-*` repos |

Both paths call the same Step Functions state machine. A `NormalizeBuildInput` pass state fills in empty defaults for whichever fields the chosen source doesn't set, so `InvokeCodeBuild` never fails on a missing JSONPath.

### Seeding CodeCommit (one-time per environment)

Run the seeding script after `deploy-full.sh`:

```bash
cd scripts
./seed-codecommit.sh init
```

This discovers every FSI Foundry use case listed in `applications/fsi_foundry/data/registry/offerings.json` plus every reference implementation under `applications/reference_implementations/`, and creates a CodeCommit repo per item:

- `fsi-foundry-<use_case>` for each of the 35 use cases — e.g. `fsi-foundry-kyc_banking`
- `fsi-foundry-use-case-<ref-impl>` for each reference implementation — e.g. `fsi-foundry-use-case-shopping-concierge-agent`

Each seeded repo is a self-contained deployment bundle (`infra/`, `runtime/`, `ui_iac/`, `ui/<use_case>/`, `shared/`, `docker/`, `app_src/`, `use_cases/<use_case>/src/`, `data/samples/`), mirroring the layout that the S3 path packages on demand.

Re-run `./seed-codecommit.sh sync` whenever the underlying source changes (e.g. after updating the Bedrock model) to force-push fresh content into each repo.

### Using the UI after seeding

1. Sign in to the Control Plane
2. Pick a use case from FSI Foundry
3. On **Deploy Application**, switch to the **Deploy from Git** tab
4. The repo dropdown auto-loads (`GET /api/v1/codecommit/repositories`) and selects the one matching the use case
5. Optionally change the branch (defaults to `main`)
6. Click **Deploy from Git** — CodeBuild clones the repo and runs the same infra/runtime/UI stages as the S3 path

### Auto-deploy on git push

Each seeded repo gets EventBridge rules (`codecommit-push`, `codecommit-pr-merged`) from the `codecommit` Terraform module. When a developer clones a repo, modifies it, and pushes to `main` (or merges a PR), the rule fires Step Functions with that repo+branch and the deployment runs automatically. Trigger branches are configurable in `terraform.tfvars` via `codecommit_trigger_branches`.

### Local customization workflow

```bash
# One-time per developer
git config --global credential.helper '!aws codecommit credential-helper $@'
git config --global credential.UseHttpPath true

# Clone, modify, push
git clone https://git-codecommit.<region>.amazonaws.com/v1/repos/fsi-foundry-<use_case>
cd fsi-foundry-<use_case>
# edit files...
git add .
git commit -m "customize: tweak agent prompt"
git push origin main   # triggers deployment via EventBridge
```

## Building and Deploying Backend Container

After infrastructure is deployed:

1. Get ECR repository URL from Terraform outputs:

```bash
export ECR_REPO=$(terraform output -raw ecr_repository_url)
```

2. Authenticate Docker to ECR:

```bash
# ECR lives in the CONTROL-PLANE region (tier 1), not the governed-fleet region.
aws ecr get-login-password --region "${AWS_REGION:-us-east-1}" | docker login --username AWS --password-stdin $ECR_REPO
```

3. Build and push Docker image:

```bash
cd ../backend
docker build -t control-plane-backend .
docker tag control-plane-backend:latest $ECR_REPO:latest
docker push $ECR_REPO:latest
```

4. Update ECS service to use the new image (automatic if using `latest` tag).

## Deploying Frontend

After infrastructure is deployed:

1. Get S3 bucket and CloudFront distribution ID:

```bash
export FRONTEND_BUCKET=$(terraform output -raw frontend_bucket_name)
export CLOUDFRONT_ID=$(terraform output -raw cloudfront_distribution_id)
```

2. Build frontend:

```bash
cd ../frontend
npm install
npm run build
```

3. Deploy to S3:

```bash
aws s3 sync dist/ s3://$FRONTEND_BUCKET/
```

4. Invalidate CloudFront cache:

```bash
aws cloudfront create-invalidation --distribution-id $CLOUDFRONT_ID --paths "/*"
```

## Module Structure

```
infrastructure/
├── main.tf                   # Main orchestration
├── variables.tf              # Input variables
├── outputs.tf                # Output values
├── providers.tf              # Provider configuration
├── .env.example              # Environment variables template
├── terraform.tfvars.example  # Terraform variables template
├── scripts/                  # Deployment and seeding shell scripts
│   ├── deploy-full.sh        # One-command full deployment (infra + backend image + frontend + Cognito users)
│   ├── destroy.sh            # Tear down all resources
│   ├── import-existing.sh    # Import pre-existing AWS resources into Terraform state
│   ├── seed-codecommit.sh    # Shell wrapper around the Python seeder
│   └── seed-codecommit-templates.py  # Creates one CodeCommit repo per FSI Foundry use case + ref impl
└── modules/                  # 26 directories; 24 instantiated from main.tf
    ├── networking/           # VPC, subnets, security groups
    ├── dynamodb/             # 19 control-plane tables — see the TRAP note above
    ├── s3/                   # S3 buckets (project archives + frontend)
    ├── ecr/                  # ECR repository (backend image)
    ├── ecs/                  # ECS cluster, service, tasks (backend API)
    ├── api_gateway/          # API Gateway with VPC Link
    ├── step_functions/       # Source-agnostic deployment orchestrator
    ├── codebuild/            # Dual-source buildspec (Git clone OR S3 unzip)
    ├── codecommit/           # Pre-seeded use case repos + EventBridge trigger rules
    ├── eventbridge/          # Deployment lifecycle events with DLQ
    ├── state_backend/        # Terraform remote state (S3 + DynamoDB)
    ├── cognito/              # Cognito user pool and identity pool
    ├── cloudfront/           # CloudFront distribution (control plane frontend)
    ├── observability/        # CloudWatch dashboards and alarms
    ├── litellm/              # LiteLLM gateway: ALB, ECS, RDS, Redis, Secrets Manager
    ├── waf/                  # WAF web ACL
    ├── bastion/              # Bastion host (present, NOT instantiated from this root)
    ├── agent_registry/       # Agent registry
    ├── agentcore_policy/     # AgentCore Cedar policy resources
    ├── advanced_prompt_optimization/
    ├── deployment_success_hook/
    ├── frontier_agents_pipeline/
    ├── harness_execution_role/
    ├── sample_datalake/
    ├── sample_knowledgebase/
    └── service_approval/
```

The previous version of this tree listed 14 of the 26 directories, which made the
`modules/` section read as complete when it was about half the tree.

For detailed usage of each script in `scripts/` — modes, environment variables, when to run which — see [scripts/README.md](scripts/README.md).

## Important Outputs

After deployment, Terraform outputs key information:

```bash
# Get all outputs
terraform output

# Get specific outputs
terraform output api_endpoint
terraform output frontend_url
terraform output cognito_user_pool_id
terraform output ecr_repository_url
```

## Cleanup

To destroy all infrastructure:

```bash
terraform destroy
```

**Warning**: This will delete all resources including data in DynamoDB and S3.

## Cost Considerations

This infrastructure uses the following AWS services that incur costs:

- **ECS Fargate**: Pay per vCPU and memory per hour
- **API Gateway**: Pay per request
- **CloudFront**: Pay per data transfer
- **DynamoDB**: On-demand billing
- **S3**: Pay per GB stored and data transfer
- **Step Functions**: Pay per state transition
- **CloudWatch**: Logs and metrics storage

Estimated monthly cost for dev environment: $50-100 (with minimal traffic)

## Troubleshooting

### ECS Tasks Not Starting

Check CloudWatch logs:

```bash
aws logs tail /ecs/ava-control-plane-dev --follow
```

### API Gateway 502 Errors

Check:
1. ECS service is running
2. Target group health checks are passing
3. VPC Link is active

### CloudFront Not Serving Updated Content

Invalidate cache:

```bash
aws cloudfront create-invalidation --distribution-id <ID> --paths "/*"
```

## Remote State Management

No state file exists in this tree today — see [Known state and coverage caveats](#known-state-and-coverage-caveats)
before assuming a `plan` reflects what is actually deployed.

For production, enable remote state:

1. Uncomment the backend configuration in `main.tf`:

```hcl
backend "s3" {
  bucket         = "ava-terraform-state"
  key            = "control-plane/terraform.tfstate"
  region         = "us-east-1"
  encrypt        = true
  dynamodb_table = "terraform-state-lock"
}
```

2. Create the S3 bucket and DynamoDB table:

```bash
aws s3api create-bucket --bucket ava-terraform-state --region us-east-1
aws dynamodb create-table \
  --table-name terraform-state-lock \
  --attribute-definitions AttributeName=LockID,AttributeType=S \
  --key-schema AttributeName=LockID,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST
```

3. Re-initialize Terraform:

```bash
terraform init -migrate-state
```

## Security Notes

- All S3 buckets have public access blocked
- ECS tasks run in private subnets
- API Gateway uses VPC Link for private integration
- DynamoDB tables use encryption at rest — but with an **AWS-managed** key, never a
  customer-managed one. **Qualified 2026-12-07, because the bare phrase "encryption at rest"
  reads as a CMK and no CMK exists anywhere in this tree.**
  `grep -rn kms_key_arn --include=*.tf` over `infrastructure/` returns **0 hits**, and
  `modules/dynamodb/main.tf` declares a bare `server_side_encryption { enabled = true }`,
  which selects `alias/aws/dynamodb`. Measured 2026-12-07 over all 21 live `ava-cp-dev-*`
  tables in us-east-1: `SSEType=KMS`, `Status=ENABLED`, alias `alias/aws/dynamodb`, and
  `kms:DescribeKey` reports **`KeyManager=AWS`**. **`SSEType` does not distinguish key
  ownership; only `KeyManager` does** — so an `SSEType=KMS` read is not evidence of a CMK,
  and quoting it as one is the easy mistake here. The nine Govern audit tables are weaker
  still: **no `SSEDescription` field at all**, i.e. AWS-OWNED default encryption. (That last
  reading arrived without its region recorded, so do not restate it as a both-regions fact.)
- CloudWatch logs are retained for 7 days
- Cognito enforces strong password policy

Not yet in place: deletion protection is off on every `environments/dev` DynamoDB table —
enabled on 0 of the 23 live `fsi-control-plane-*` tables in us-east-1 and 0 of the 23 in
us-east-2, measured 2026-12-07 by `dynamodb describe_table` per table.

Point-in-time recovery is now **partly** in effect. **Corrected 2026-12-07:** this said PITR
"though now *declared* on the compliance and operations tables — is not yet in effect on the
live ones, because they exist in no state file". The operations half is in effect —
`fsi-control-plane-govern-operations` in us-east-1 reports continuous backups ENABLED
(`dynamodb describe_continuous_backups`, 2026-12-07), turned on by hand out of band on
2026-12-04 and **not** by Terraform — while the compliance half is one of the **18** PITR
declarations (of 19) still not in effect, for exactly the stated reason: this tree holds no
state file. See
[Known state and coverage caveats](#known-state-and-coverage-caveats).

## Support

For issues or questions:
- Check CloudWatch dashboards for metrics
- Review CloudWatch logs for errors
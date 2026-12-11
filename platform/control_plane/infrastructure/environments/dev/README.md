# Control Plane Dev Environment (LiteLLM Gateway + Control Plane)

Self-contained Terraform root that creates a VPC, an ECS cluster, the full LiteLLM
gateway stack, the control-plane backend and frontend Fargate services, and the
control-plane DynamoDB tables — from scratch, in one root. **Re-counted 2026-12-07: this
root declares 22 distinct `fsi-control-plane-*` table names, not the 21 this line used to
claim**, and the live population is a different number again — **23** tables in us-east-2
and **23** in us-east-1, identical name sets (measured 2026-12-07 with boto3 `list_tables`,
region passed explicitly). Declared and live are not the same set in either direction; see
[DynamoDB tables](#dynamodb-tables).

## Prerequisites

- Terraform >= 1.5
- AWS CLI configured with profile `<your-profile>` (**us-east-1** — corrected 2026-12-08,
  this said `us-east-2`). This root's `var.aws_region` now defaults to `us-east-1` (read
  2026-12-08), and the deployed control plane reads `us-east-1` — measured 2026-12-07 from
  the ECS service (cluster `ava-cp-dev-110193-cluster` → service
  `ava-cp-dev-110193-service` → task definition `ava-cp-dev-110193-task:28`, all 4 running
  tasks on that revision, setting `AWS_REGION=us-east-1` and
  `AWS_DEFAULT_REGION=us-east-1`); reported second-hand and **not independently
  re-verified here**. `us-east-2` is the LOCAL COMPOSE region, pinned in
  `../../../docker-compose.override.yaml`, and this line had been carrying it as the
  deployment's. **A profile pinned to the wrong region is the worst version of this
  mistake**, because the same 23 `fsi-control-plane-*` table names exist and are
  POPULATED in both regions with diverged contents, so an apply or a Scan against
  us-east-2 returns plausible, wrong results rather than an error.
- Valid AWS credentials: `aws sts get-caller-identity --profile <your-profile>`

## Deploy

```bash
cd platform/control_plane/infrastructure/environments/dev

terraform init
terraform plan -out=tfplan
terraform apply tfplan
```

Expected duration: ~10-15 minutes (RDS and ElastiCache take the longest).

> ### `var.govern_aws_region` has no default, so this prompts
>
> `variable "govern_aws_region"` (`variables.tf:63`) declares **no `default`**, so the
> `plan` above **stops and asks** for it, and **`-input=false` fails** naming the variable.
> That is deliberate: a pipeline that has not decided which region it governs should stop
> rather than guess, because a wrong tier-2 region does not error — it renders the estate as
> zero.
>
> ```bash
> export TF_VAR_govern_aws_region=us-east-1   # demo account
> export TF_VAR_govern_aws_region=            # or empty: "same region as aws_region"
> terraform plan -input=false -out=tfplan
> ```
>
> **Empty is a valid answer.** Press Enter at the prompt if your AI estate is in the same
> region as the control plane, which is correct for most single-region deployments. The
> variable's `validation` accepts `""` and otherwise requires something region-shaped,
> because `us-east1` is not a crash — boto3 builds a client, the call may even resolve, and
> what comes back is not this account's inventory.
>
> `var.guardrails_table_region` **keeps** its `""` default and is deliberately not
> prompted: a fresh deploy's guardrails table is created by this root in `var.aws_region`,
> so `""` is the only correct answer and prompting would train people to press Enter
> through both questions.
>
> The Compose path asks the same question once, in
> `platform/control_plane/scripts/deploy.sh`, and persists the answer to `.env`.

> **`terraform apply` has never been run from this tree.** `backend.tf` declares
> `backend "local"` and **no `terraform.tfstate` file exists**, so the resources that
> do exist in AWS — including the two new Govern tables — are tracked in no state.
> A first `apply` would try to create rather than adopt them; they need
> `terraform import` first. What has been verified here is only:
>
> ```bash
> terraform init -backend=false
> terraform fmt -check
> terraform validate
> ```

## What gets created

| Resource | Details |
|----------|---------|
| VPC | 10.0.0.0/16 with DNS hostnames enabled |
| Public subnets | 10.0.1.0/24 (az-a), 10.0.2.0/24 (az-b) |
| Private subnets | 10.0.10.0/24 (az-a), 10.0.11.0/24 (az-b) |
| Internet Gateway | Routes public subnet traffic to the internet |
| NAT Gateway | Single NAT in public-a for private subnet egress |
| ECS Cluster | `ava-litellm-test` with Container Insights |
| LiteLLM Module | ALB, ECS service, RDS, Redis, S3, Secrets Manager, CloudWatch |
| Control-plane ECS services | Backend (internal ALB, health check `/ping`) and frontend (public ALB, IP-restricted) Fargate services from prebuilt ECR images |
| DynamoDB | **22 declared** control-plane table names (re-counted 2026-12-07; this row said **21**), against **23 live** in us-east-2 and **23 live** in us-east-1 — see [DynamoDB tables](#dynamodb-tables) |

### DynamoDB tables

**22 declared table names, re-counted 2026-12-07 by enumerating the `fsi-control-plane-*`
names across every `.tf` file in this tree. This section said 21 (re-counted 2026-10-26),
and said 11 before that.** The count moved because `govern_caller_rules` was added to
`local.control_plane_tables` as a tenth entry, giving
`fsi-control-plane-govern-caller-rules`.

**Declared is not live, and this section is the reason to keep them apart.** 23 tables named
`fsi-control-plane-*` are live in us-east-2 and 23 in us-east-1, identical name sets
(measured 2026-12-07 with boto3 `list_tables`, region passed explicitly); us-west-2 holds 0
tables of any kind. A bare count that means neither the declared set nor the live one is how
the 21 above rotted — carry the word *declared* or *live*, and the region, with every figure.

All 22 declared names are declared in this root's `main.tf`, all `PAY_PER_REQUEST`, all
with the same key schema: `hash_key = "pk"` (String), `range_key = "sk"` (String). No local or global
secondary indexes, no TTL — all three re-verified: 13 `billing_mode` lines all
`PAY_PER_REQUEST`, zero `global_secondary_index` blocks, zero `ttl` blocks.

> **Why a grep undercounts.** The 22 declared names come from **13** `aws_dynamodb_table`
> resources: 12 individually named, plus `aws_dynamodb_table.control_plane`, which is a
> `for_each` over `local.control_plane_tables` expanding to **10** more.
> `grep -c 'resource "aws_dynamodb_table"'` returns 13 and is **wrong by 9**.
> **Corrected 2026-12-07: the expansion is 10 and the shortfall 9; this note said the
> `for_each` expanded to 9 and that the grep was wrong by 8.** That `for_each` block is also
> where the 10 tables listed last below get their PITR.
>
> Coordinates as of 2026-12-07: the map at `main.tf:1335-1356`, the resource at
> `main.tf:1359`. **Corrected 2026-12-07: this note cited `main.tf:1198-1238` for the map.**
> `main.tf` moves under these coordinates, so `grep -n control_plane_tables main.tf` rather
> than trusting any line number here.

| Table | Backend settings key | Holds |
|-------|----------------------|-------|
| `fsi-control-plane-deployments` | `DEPLOYMENTS_TABLE_NAME` | Deployment records |
| `fsi-control-plane-guardrails` | `GUARDRAILS_TABLE_NAME` | Guardrail templates and status |
| `fsi-control-plane-finops-spend` | `FINOPS_SPEND_TABLE_NAME` | Per-use-case/model spend written by the spend aggregator from LiteLLM usage |
| `fsi-control-plane-govern-audit` | `GOVERN_AUDIT_TABLE_NAME` | Append-only audit/decision log |
| `fsi-control-plane-govern-conformance` | `GOVERN_CONFORMANCE_TABLE_NAME` | ISO/IEC 42001 AIMS clause controls |
| `fsi-control-plane-govern-graduation` | `GOVERN_GRADUATION_TABLE_NAME` | Progressive-autonomy graduation records |
| `fsi-control-plane-govern-sr26` | `GOVERN_SR26_TABLE_NAME` | SR 26-2 model-risk control mappings |
| `fsi-control-plane-govern-enforcement` | `GOVERN_ENFORCEMENT_TABLE_NAME` | Runtime enforcement decisions and policies |
| `fsi-control-plane-govern-a2a-trust` | `GOVERN_A2A_TRUST_TABLE_NAME` | A2A trust policies and agent identities |
| `fsi-control-plane-govern-compliance` | `GOVERN_COMPLIANCE_TABLE_NAME` | Control attestations and evidence. `pk = COMPLIANCE#<framework_id>` or `EVIDENCE#<framework_id>#<control_id>`, `sk = control_id` |
| `fsi-control-plane-govern-operations` | `GOVERN_OPERATIONS_TABLE_NAME` | Operations Hub records: incidents, alerts, SLAs, change events |
| `fsi-control-plane-policies` | — | Policy metadata and policy audit events |

And the **ten** from the `for_each` over `local.control_plane_tables`, which were absent
from this table entirely until 2026-10-26. **Corrected 2026-12-07: ten, not the nine this
line said** — `govern_caller_rules` was added to the map as a tenth entry. All ten declare
PITR and **none of those declarations is in effect in either region** (see below):

| Table | Holds |
|-------|-------|
| `fsi-control-plane-app-factory` | App Factory records |
| `fsi-control-plane-business-cases` | Business cases |
| `fsi-control-plane-govern-marketplace` | Govern marketplace entries |
| `fsi-control-plane-govern-validation-panel` | Validation panel records |
| `fsi-control-plane-knowledge` | Knowledge base records |
| `fsi-control-plane-maturity` | Maturity assessments |
| `fsi-control-plane-operating-model` | Operating model records |
| `fsi-control-plane-organization-design` | Organization design records |
| `fsi-control-plane-prioritization` | Prioritization records |
| `fsi-control-plane-govern-caller-rules` | Customer-editable caller rules for Bedrock cost attribution, mapping a caller identity (role and/or STS session name) to a use case. The tenth `for_each` entry, added after this table was written — **live in no region as of 2026-12-07** |

> **Three live names are declared under no `fsi-control-plane-*` name, and all three are now
> named.** **Corrected 2026-12-07: this note named only
> `fsi-control-plane-service-approval` and left the other two unenumerated as "a limit of
> that measurement" — they are enumerated now:**
>
> - `fsi-control-plane-approval-policies`
> - `fsi-control-plane-approval-requests`
> - `fsi-control-plane-service-approval` — live in **both** us-east-2 and us-east-1; first
>   noted 2026-10-26 in us-east-2 alone
>
> A `plan` from this root will not mention any of the three under these names, and a
> `destroy` will not remove them. Re-derived 2026-12-07: the declared set by
> `grep -rhoE '"fsi-control-plane-[a-z0-9-]+"' --include=*.tf` over `infrastructure/` (22
> distinct names), the live set by boto3 `dynamodb list_tables` with the region passed
> explicitly (23 in each of us-east-1 and us-east-2, identical name sets), the two sets
> differenced with `comm`.
>
> **The arithmetic closes exactly, which is the whole reason to keep declared and live
> apart:** 22 declared − 2 declared-but-not-live = **20** live declared names, + 3
> live-but-undeclared = **23 live**, the same in each of us-east-1 and us-east-2.
>
> **And "declared nowhere" needs the qualifier "under this name" — for all three, not two.**
> Every one of them IS declared as a resource elsewhere in `infrastructure/`, but under
> `${var.name_prefix}-*`, which resolves to the `ava-cp-dev-*` family rather than to
> `fsi-control-plane-*`. Read in the files 2026-12-07:
> `modules/dynamodb/main.tf:737-738` (`approval_policies`), `:765-766`
> (`approval_requests`), and `modules/service_approval/main.tf:33-34` with
> `local.table_name` at `:25` (`runs`, i.e. `${var.name_prefix}-service-approval`). So the
> resources exist in Terraform while the `fsi-control-plane-*` names the backend actually
> reads are declared nowhere — the same declared-versus-read split the TRAP section of the
> sibling [`infrastructure/README.md`](../../README.md) is about (`TRAP: modules/dynamodb
> manages tables nothing reads`), and the reason these three are invisible to a grep of
> either side alone. Re-grep the coordinates rather than trusting them.
>
> **Corrected 2026-12-07: this note used to read "All 21 declared names were confirmed live,
> 20 in us-east-2 and `fsi-control-plane-guardrails` in us-east-1". Every clause of that is
> false.** 22 names are declared and **20 of them are live**, in each of us-east-2 and
> us-east-1. The two declared names that are NOT live — the other direction of the same
> difference:
>
> - **`fsi-control-plane-guardrails` exists in no region.** `describe_table` returned
>   `ResourceNotFoundException` in **all twelve regions probed** — us-east-1, us-east-2,
>   us-west-1, us-west-2, eu-west-1, eu-west-2, eu-central-1, ap-southeast-1,
>   ap-southeast-2, ap-northeast-1, ca-central-1, sa-east-1 (boto3, region passed
>   explicitly, 2026-12-07). The claim that it was the us-east-1 half of a region
>   divergence is the sharpest error this file carried: there is no divergence, because
>   neither region holds it.
> - `fsi-control-plane-govern-caller-rules`, live in neither us-east-2 nor us-east-1.
>
> And us-east-1 is not a one-table region: it holds **23** `fsi-control-plane-*` tables, the
> same name set as us-east-2.

The compliance and operations tables are the newest two. Before them, the backend
referenced `ava-govern-compliance`
and `ava-operations-incidents` — neither of which was declared here or existed in
any region, so writes fell back to process memory and were lost on restart. Neither
old name is aliased; nothing was ever stored under them, so there is nothing to
migrate. The comments beside those two resources in `main.tf` still name the old
tables **on purpose**, as historical notes.

**Home region is resolved, not assumed.** This root's provider region is
`var.aws_region` (**default `us-east-1`** — corrected 2026-12-08, this said `us-east-2`;
see [Prerequisites](#prerequisites) for the measurement and why the old default's premise
was false), but the backend resolves each table's home
region independently via `region_config.table_region()` in
`backend/src/core/region_config.py`, most-specific-first:

```
<TABLE_KEY>_TABLE_REGION  →  CONTROL_PLANE_TABLE_REGION  →  AWS_REGION
```

`<TABLE_KEY>` is the settings prefix before `_TABLE_NAME`, so
`GOVERN_COMPLIANCE_TABLE_REGION` moves just that one table. Resolution is configured,
never discovered — a control-plane table is read-write, so picking a region by probing
for a matching name would be a split-brain write target. Do not confuse `AWS_REGION`
(these tables) with `GOVERN_AWS_REGION` (the governed Bedrock/AgentCore fleet): an AWS
call against the wrong region succeeds and returns that region's smaller or empty
inventory rather than raising, so the mistake surfaces as an undercount under a Live
badge, not as an error.

> **Corrected 2026-12-08: the sentence above said `AWS_REGION` was "these tables,
> `us-east-2` in the demo account" against `GOVERN_AWS_REGION` "`us-east-1`", which made
> a DIFFERENCE OF VALUES carry the distinction.** On the deployed demo both tiers are
> `us-east-1` (tier 1 measured 2026-12-07 from task definition
> `ava-cp-dev-110193-task:28`; second-hand here, not independently re-verified), so the
> two settings are currently indistinguishable by value and the illustration no longer
> works. `us-east-2` is the local-Compose tier-1 pin, which is the one configuration where
> they do differ. **Keep the settings separate anyway** — they answer different questions,
> and tiers 1 and 2 holding the same value in this account is a coincidence, not a licence
> to read one off the other.
>
> **And the failure is worse here than "an undercount".** All 23 `fsi-control-plane-*`
> table names exist in BOTH us-east-1 and us-east-2 and the copies have DIVERGED, with
> nothing reconciling them: `govern-operations` 51 items against 31, `business-cases` 14
> against 8, `prioritization` 11 against 10 (measured 2026-12-07, second-hand here). A
> previous session wrote rows to us-east-2, confirmed them with a Scan, and the deployed
> app went on serving the us-east-1 copy — whose item ids were IDENTICAL. So a
> wrong-region read does not come back empty or small; it comes back plausible and wrong.

The backend task definition now declares all five region and table settings that the
deployed container previously left to `config.py` defaults, so the ECS backend and
`docker-compose.yaml` no longer disagree about where anything lives:

- `AWS_REGION = var.aws_region`, not the `"us-east-2"` literal it used to be. This
  root's provider region *is* `var.aws_region`, so binding the two makes it impossible
  for the region the backend reads from to drift from the region the tables were
  created in. With the literal, `-var aws_region=us-west-2` would have provisioned all
  **22 declared** tables in us-west-2 — **corrected 2026-12-07: 22 declared, not the 11
  this line said** — while still pointing the backend at us-east-2, where every Scan
  returns an empty list and no error. us-west-2 holds **0** DynamoDB tables of any kind
  today (measured 2026-12-07 with boto3, region passed explicitly), so a reader checking
  that region for evidence of this bug will find nothing there either way.
- `GOVERN_AWS_REGION = var.govern_aws_region` (`main.tf:705`). **Corrected 2026-10-26:
  this is no longer the literal `"us-east-1"` that the previous revision of this README
  described, and the variable has NO DEFAULT** — so this root prompts for it (see the
  note under [Deploy](#deploy)). It is still true that the value is a fact about the
  customer's AI estate rather than about where this root deploys, which is exactly why it
  must not follow `var.aws_region`; what changed is that the decision is now the
  deployer's, taken once at `plan` time, instead of a literal that was true of one
  account.

  The empty value is passed through rather than suppressed on purpose: `Settings.__init__`
  owns resolving "empty means follow `AWS_REGION`", so there is one place that decision is
  made instead of two that can drift.

  > **Also corrected: `config.py` does NOT default `GOVERN_AWS_REGION` to `us-east-1`.**
  > The previous text said it "already defaults to the same value". It defaults to the
  > **empty string** (`backend/src/core/config.py:53`), meaning "not configured — follow
  > `AWS_REGION`". The default *used* to be a literal, and that is what made the
  > `GOVERN_AWS_REGION -> AWS_REGION` fallback unreachable: the setting was never empty, so
  > a deployer who set only `AWS_REGION=eu-west-1` got a control plane in eu-west-1 and a
  > governed fleet still pointed at the literal.
- `GUARDRAILS_TABLE_REGION = var.guardrails_table_region != "" ? var.guardrails_table_region : var.aws_region`.
  **Corrected 2026-10-26: also no longer the literal `"us-east-1"`.** That literal was
  true of the demo account and false of every other deployment, and it contradicted this
  very root — `aws_dynamodb_table.guardrails` is created by *this* provider, so for anyone
  deploying fresh the table is in `var.aws_region` and the env var was sending reads to a
  region where Terraform had just created no such table. Terraform disagreeing with itself
  about where a table it owns lives is the worst version of this bug, because the plan
  output looks correct.

  `var.guardrails_table_region` defaults to `""`, meaning "wherever this root created it".
  **Corrected 2026-12-07: this bullet used to say "the demo account must override it to
  `us-east-1`, where its guardrails table was provisioned before the control plane moved to
  us-east-2". There is no `fsi-control-plane-guardrails` table in us-east-1, nor in any of
  the twelve regions probed** (`describe_table` → `ResourceNotFoundException` everywhere;
  boto3, region passed explicitly, 2026-12-07). The variable's default, the demo override
  and the Compose pin are all left exactly as they are — which region should hold this
  table, and whether to import or create it, is a human decision and is not taken in this
  README. What survives unchanged is the failure mode: `table_region("GUARDRAILS")`
  resolving to a region holding no such table returns an empty result with no error, and
  today **every** value of it resolves to such a region.
- `GOVERN_OPERATIONS_TABLE_NAME` and `GOVERN_COMPLIANCE_TABLE_NAME`, matching every
  other table above. The names these replace (`ava-operations-incidents`,
  `ava-govern-compliance`) existed in no region, which is why a silent fallback to a
  default is not a safe way to address an attestation store.

**Corrected 2026-12-07: the `fsi-control-plane-guardrails` divergence described here does
not exist, because the table does not.** This paragraph used to read "it is created by this
us-east-2 root, while the live table is in us-east-1 (confirmed 2026-10-26 — it is the only
`fsi-control-plane-*` table in us-east-1 and is absent from the 21 in us-east-2)", and all
three of those claims are false. Measured 2026-12-07 with boto3, region passed explicitly:
`describe_table` returns `ResourceNotFoundException` for that name in **all twelve regions
probed**, us-east-1 holds **23** `fsi-control-plane-*` tables rather than one, and us-east-2
holds the same 23 rather than 21.

The declaration in `main.tf` is left untouched, and so are
`var.guardrails_table_region`, its demo override and the `docker-compose.yaml` pin — those
are a human decision, not a documentation fix. The one thing this README must stop doing is
telling readers the table is in us-east-1: **the demo's reader pins point at a table no
region holds**, so a guardrail read there comes back empty rather than wrong-regioned, and
no change of region fixes it. Provisioning or importing the table, in whichever region is
chosen, is the open item.

**PITR: declared on 19 of the 22 declared names, undeclared on 3. In effect on 1 of the 23
live tables in us-east-1 and 0 of the 23 in us-east-2. Deletion protection: off on all 23
live tables in each region.** (Re-counted 2026-12-07. This said "declared on 12 of 21, off
on the other 9. Deletion protection: off on all 21", and before that "on for 2 of 11, off
for the other 9" — each was true of an earlier revision of `main.tf`.) **Ten**
`point_in_time_recovery {` blocks exist now, every one `enabled = true`: nine on
individually named tables and the tenth inside the `for_each`, so they cover nineteen names:

- nine of the twelve individually named tables — `fsi-control-plane-govern-audit`,
  `-govern-conformance`, `-govern-graduation`, `-govern-sr26`, `-govern-enforcement`,
  `-govern-a2a-trust`, `-govern-compliance`, `-govern-operations` and `-policies`.
  Compliance and operations are the two whose contents cannot be regenerated — compliance
  holds control attestations and evidence (the audit record a regulator would ask for), and
  operations holds incident records entered by hand rather than discovered from AWS;
- and all **ten** `local.control_plane_tables` entries, from the single block inside
  `resource "aws_dynamodb_table" "control_plane"` (`main.tf:1359` as of 2026-12-07).
  **Corrected 2026-12-07: this line cited `main.tf:1229` and said nine entries.** Re-grep
  the coordinate rather than trusting either number.

The three names that declare nothing, and so sit at the AWS default of off:
`fsi-control-plane-deployments`, `fsi-control-plane-guardrails` and
`fsi-control-plane-finops-spend` — the first and third are caches of AWS state a re-scan
could rebuild, and the second is live in no region at all. That is the documented demo
posture (see "Hardening required before production" in the root
[`SECURITY.md`](../../../../../SECURITY.md)).

`deletion_protection_enabled` is deliberately left unset on all **22 declared** names
(**corrected 2026-12-07: 22 declared, not the 21 this line said** — the fact survives, only
the denominator moved), so `terraform destroy` still works for the dev teardown documented
below. Measured 2026-12-07 with boto3 per table, region passed explicitly:
`DeletionProtectionEnabled` reads **false on all 23 live `fsi-control-plane-*` tables in
us-east-1 and on all 23 in us-east-2**, and on **0 of 132** tables account-wide in
us-east-1 — so this is the account's posture, not a quirk of this root. The three
occurrences of the string in `main.tf` are comments explaining the omission, not settings.
Turn it on before this stack backs anything audited.

> **None of the 19 PITR declarations has been put into effect by Terraform.** Every one of
> these tables was created outside Terraform and appears in no state file (there is none),
> so nothing has reconciled the declaration against the live tables. Enabling it for real
> needs `terraform import` followed by an apply, or a one-off
> `aws dynamodb update-continuous-backups`.
>
> **Exactly one live table has PITR on anyway, and Terraform did not do it.**
> `fsi-control-plane-govern-operations` in **us-east-1** was enabled by hand, out of band,
> on 2026-12-04. So treat **22 of the 23** live tables in us-east-1 — and **all 23** in
> us-east-2 — as PITR-off regardless of what this root declares. **Corrected 2026-12-07:
> this said "treat all 21 live tables as PITR-off"**; the live population is 23 per region
> and one of them is now genuinely on, so "all" is no longer true of us-east-1. Measured
> 2026-12-07 by `dynamodb describe_continuous_backups` per table over the 23 live
> `fsi-control-plane-*` tables in each region, boto3 with the region passed explicitly.

## Outputs

After apply, retrieve key values:

```bash
terraform output gateway_endpoint
terraform output config_s3_bucket
terraform output master_key_secret_arn
terraform output -json backend_environment_variables
```

## Verify Health

The gateway endpoint is an internal ALB — run health checks from inside the VPC:

```bash
# Via SSM session or ECS Exec
curl -s http://<gateway_endpoint>/health | python3 -m json.tool
```

For the control-plane backend, the ALB target group probes `/ping`. Note that
`/api/v1/health` does **not** exist and returns 404: `main.py` includes
`health_router` with no `settings.API_PREFIX`, so `/health` and `/ping` are served at
the root only. For a readiness probe that actually exercises the Govern data path,
use:

```bash
curl -s http://<backend_alb>/api/v1/govern/compliance/posture
```

## Tear Down

```bash
terraform destroy
```

Deletion protection is off throughout dev for easy cleanup, but by two different
routes. Explicit: the LiteLLM RDS instance
(`modules/litellm/rds.tf`, `deletion_protection = var.environment == "prod"`, so false
here) and the LiteLLM ALB (`modules/litellm/alb.tf`,
`enable_deletion_protection = false`). By omission: this root's own ALBs and all **22
declared** DynamoDB table names in `main.tf` declare nothing (**corrected 2026-12-07: 22
declared, not the 21 this line said**), leaving the AWS default of off — and
`DeletionProtectionEnabled` reads false on all 23 live tables in each of us-east-2 and
us-east-1 (measured 2026-12-07 with boto3, region passed explicitly).

`terraform destroy` will not remove `fsi-control-plane-service-approval`,
`fsi-control-plane-approval-policies` or `fsi-control-plane-approval-requests`, all three
live in **both** us-east-2 and us-east-1 (measured 2026-12-07) and declared under no
`fsi-control-plane-*` name anywhere in `infrastructure/`. All three are declared as
resources under `${var.name_prefix}-*`, i.e. in the `ava-cp-dev-*` family rather than under
the names the backend reads, so a destroy that reaches them reaches the other family — see
[DynamoDB tables](#dynamodb-tables) for the coordinates. And it will not remove anything
else either while there is no state file — see the warning under [Deploy](#deploy).

## Notes

- Uses local backend (no remote state), and no `terraform.tfstate` file is present —
  see the warning under [Deploy](#deploy)
- Single NAT gateway to save cost — not HA, acceptable for dev
- CloudFront/WAF disabled by default (enable_cloudfront = false)
- Spend Aggregator Lambda layers left empty (schedule disabled in dev)

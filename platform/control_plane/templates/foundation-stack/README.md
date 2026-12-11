# Foundation Stack — Langfuse Observability

**Deploy once per account and region. Every agent sends its traces here.**

![Foundation](https://img.shields.io/badge/Type-Foundation-blue)
![Langfuse](https://img.shields.io/badge/Built%20with-Langfuse%20v3-7C3AED)
![Terraform](https://img.shields.io/badge/IaC-Terraform-7B42BC)

## Overview

Foundation Stack is the shared substrate the rest of the catalog is wired against. It
does two jobs in one apply:

- **Networking.** Creates a VPC with two public and two private subnets, an Internet
  Gateway, a single NAT Gateway, route tables and a default security group — or skips
  all of that and reuses a VPC you already have.
- **Observability.** Runs self-hosted [Langfuse](https://langfuse.com) v3 on ECS
  Fargate (web + worker), backed by Aurora PostgreSQL Serverless v2, ElastiCache,
  ClickHouse on Fargate with EFS, and S3, fronted by an ALB and CloudFront.

Its outputs (`vpc_id`, `private_subnet_ids`, `security_group_id`, `langfuse_host`,
`langfuse_secret_name`) are what dependent templates consume, which is why the
template is documented as a once-per-account/region deployment.

> **This template is hidden from the catalog listing.** `template.json` sets
> `"hidden": true`, and `GET /deployments/templates` filters hidden entries
> (`backend/src/api/routes/templates.py:126-127`). It is the only one of the 23
> templates in this directory that does so. It is still loadable by id, still
> deployable, and still resolvable as a dependency — it just does not appear in the
> list the Templates page renders.

## What is in this directory

```
foundation-stack/
├── template.json                       # catalog manifest (hidden: true)
├── README.md                           # this file
└── iac/
    ├── terraform/                      # THE REGISTERED PATTERN (ECS Fargate)
    │   ├── main.tf                     # VPC-or-reuse + module "langfuse"
    │   ├── variables.tf                # 12 root variables
    │   ├── outputs.tf                  # 8 outputs
    │   └── modules/langfuse/
    │       ├── main.tf                 # secrets, random creds, Cognito OIDC client
    │       ├── ecs.tf                  # 3 task defs, 3 services, EFS, service discovery
    │       ├── alb.tf                  # SGs, ALB, target group, ECS cluster, log groups
    │       ├── cloudfront.tf           # distribution + origin-response Lambda@Edge
    │       ├── lambda_edge.tf          # viewer-request Lambda@Edge (auto-login + SSO gate)
    │       ├── lambda_auto_login.js    # viewer-request handler source
    │       ├── lambda_origin_response.js # origin-response handler source
    │       ├── ecr.tf                  # 3 ECR repos + docker pull/push via local-exec
    │       ├── postgresql.tf           # Aurora PostgreSQL Serverless v2
    │       ├── redis.tf                # ElastiCache replication group (Valkey engine)
    │       ├── s3.tf                   # bucket + lifecycle + the two ECS IAM roles
    │       ├── secrets.tf              # generated Langfuse pk-lf-/sk-lf- key pair
    │       ├── variables.tf
    │       └── outputs.tf
    ├── terraform_eks/                  # NOT registered — Langfuse via Helm on EKS
    └── terraform_eks_pods/             # NOT registered — everything as pods on EKS
```

There is no `terraform.tfvars.example` here, unlike most sibling templates. Parameters
arrive as a generated `deploy.auto.tfvars.json` from the control plane's packaging
service, and the S3 state backend is injected by CodeBuild as a `backend_override.tf`
(`platform/control_plane/infrastructure/modules/codebuild/buildspec.yml`), which is why
no `backend "s3"` block is checked in.

## Architecture (registered `terraform` pattern)

```mermaid
graph TB
    B[Browser] -->|HTTPS| CF[CloudFront<br/>PriceClass_100, default cert]
    AG[Agent SDK / OTEL<br/>/api/public/*] -->|HTTPS| CF
    CF -->|viewer-request| LE1[Lambda@Edge<br/>AVA SSO gate + auto-login]
    CF -->|origin-response| LE2[Lambda@Edge<br/>strip frame headers]
    CF -->|HTTP + x-origin-verify| ALB[ALB :80<br/>default action: 403]
    ALB --> WEB[ECS Fargate<br/>langfuse web :3000]
    WRK[ECS Fargate<br/>langfuse worker]
    WEB --> PG[(Aurora PostgreSQL<br/>Serverless v2)]
    WEB --> VK[(ElastiCache<br/>Valkey 7.2)]
    WEB --> CH[(ClickHouse on Fargate<br/>EFS volume)]
    WEB --> S3[(S3<br/>events / media / exports)]
    WRK --> PG
    WRK --> VK
    WRK --> CH
    WRK --> S3
    SM[Secrets Manager] --> WEB
    SM --> WRK
    ECR[ECR x3<br/>mirrored at apply] --> WEB
```

**How the public path is locked down.** The ALB listens on HTTP:80 only and its default
listener action is a fixed `403 Forbidden`. Traffic is forwarded only when the request
carries an `x-origin-verify` header matching a 64-character random value that CloudFront
injects as a custom origin header. The ALB security group additionally accepts port 80
only from the AWS-managed `com.amazonaws.global.cloudfront.origin-facing` prefix list.
TLS terminates at CloudFront with the default `*.cloudfront.net` certificate; there is no
custom-domain or ACM wiring in this pattern.

**Internal addressing.** A `<name>.local` private DNS namespace carries three Cloud Map
services (`langfuse`, `langfuse-worker`, `clickhouse`). Langfuse reaches ClickHouse at
`http://clickhouse.<name>.local:8123` and `clickhouse://clickhouse.<name>.local:9000`.

## Networking: new VPC or existing

`existing_vpc_id` drives a `local.use_existing_vpc` switch in `main.tf`:

| `existing_vpc_id` | Behaviour |
|---|---|
| empty (default) | Creates VPC, IGW, 2 public + 2 private subnets across the first 2 AZs, 1 EIP + 1 NAT Gateway, 2 route tables, and a default security group. |
| set | Creates none of the above. Discovers subnets with `aws_subnets` data sources filtered on `vpc-id` plus a **`tag:Name` glob** — `*public*` and `*private*`. |

Two consequences worth knowing before you reuse a VPC:

- If the existing VPC's subnets are not tagged with `public`/`private` in their `Name`,
  both lists come back **empty** and the Langfuse module gets no subnets.
- The `security_group_id` output is hard-coded to the empty string in the reuse case
  (`outputs.tf:18`), so a dependent template prefilling from it receives `""`.

The control plane auto-injects its own VPC here: `create_deployment` sets
`parameters["existing_vpc_id"]` from `settings.CONTROL_PLANE_VPC_ID` for any template
whose `type` is `foundation` (`backend/src/api/routes/deployments.py:337-338`).

## Parameters

`iac/terraform/variables.tf` declares 12 variables. `template.json` exposes the first
seven; the remaining five are set out-of-band (see the notes).

| Name | Required | Default | Description |
|---|---|---|---|
| `project_name` | yes | `foundation` | Resource name prefix. See the rewrite note below. |
| `aws_region` | no | `us-east-1` | Provider region. |
| `vpc_cidr` | no | `10.0.0.0/16` | CIDR for the created VPC. Subnets are `/24`s carved at offsets 0,1 (public) and 10,11 (private). |
| `environment` | no | `dev` | The module **validates** this against `dev` / `staging` / `prod` and fails the plan on anything else. The root variable itself has no validation. |
| `langfuse_admin_email` | yes | — | Seed admin user. Also compiled into both Lambda@Edge functions. |
| `langfuse_admin_password` | yes | — | Seed admin password. Marked `sensitive`. Also compiled into both Lambda@Edge functions (see the security note). |
| `existing_vpc_id` | no | `""` | Reuse a VPC instead of creating one. |
| `cognito_user_pool_id` | no | `""` | Enables the optional Cognito OIDC client. **Not functional as wired — see "Declared but not wired".** |
| `cognito_region` | no | `""` | Falls back to `aws_region` when empty. |
| `tags` | no | `{}` | Merged into the networking resources only. The Langfuse module applies its own `Name` tags and does not receive this map. |
| `fsi_app_signing_secret` | no | `""` | Shared HMAC secret with the AVA backend. Empty disables the SSO gate. Exported by CodeBuild as `TF_VAR_fsi_app_signing_secret`. |
| `ava_ui_login_url` | no | `""` | Where the gate redirects unauthenticated browsers. Exported by CodeBuild as `TF_VAR_ava_ui_login_url`. |

**`project_name` is rewritten server-side.** For any `type == "foundation"` template the
control plane replaces the submitted `project_name` with `fdn-<6-char tag>`, where the
tag is a SHA-256 prefix of the AWS account id. The reason is a name-length chain: the
module derives `var.name = "${project_name}-langfuse"`, then
`"${var.name}-langfuse"` for the 32-character-capped ALB target group and
`"${var.name}-langfuse-cache"` for the 40-character-capped ElastiCache replication
group, and the S3 bucket consumes `project_name` twice. The full arithmetic and the
collision analysis are in `backend/src/api/routes/deployments.py:179-409`.

## Outputs

`outputs.tf` publishes 8 values. The first five are the ones dependent templates read.

| Output | Value |
|---|---|
| `vpc_id` | Created or reused VPC id. |
| `private_subnet_ids` | Comma-joined string, not a list. |
| `public_subnet_ids` | Comma-joined string, not a list. |
| `security_group_id` | Default SG id, or `""` when a VPC was reused. |
| `langfuse_host` | `https://<cloudfront-domain>` — the value agents set as `LANGFUSE_HOST`. |
| `langfuse_secret_name` | Secrets Manager secret name holding the DB/Redis/ClickHouse passwords, NextAuth secret, salt, and the generated `pk-lf-*` / `sk-lf-*` project key pair. |
| `langfuse_load_balancer_dns` | ALB DNS name. Not directly reachable: the SG allows only the CloudFront prefix list. |
| `langfuse_cloudfront_domain` | CloudFront domain name without the scheme. |

These outputs are served **unmasked** by `GET /deployments/templates/{id}/dependencies`
on purpose: `DeploymentCreate.tsx` copies them straight into the next deployment's
terraform parameters, and masked values would reach terraform as asterisks
(`deployments.py:619-628`).

## How the control plane deploys it

There is no `deploy.sh` here. The control plane packages the directory, writes
`deploy.auto.tfvars.json`, injects an S3 backend, and runs `terraform init/apply` inside
CodeBuild. `template.json` declares two lifecycle jobs — `onboarding`
(`foundation_onboarding_request` → `foundation_onboarding_success`) and `offboarding` —
so the deployment pipeline can both create and retire it.

To run it by hand instead:

```bash
cd iac/terraform
terraform init
terraform apply \
  -var project_name=fdn-local \
  -var langfuse_admin_email=admin@example.com \
  -var langfuse_admin_password='<a-strong-password>'
```

**The apply host needs Docker and outbound Docker Hub access.** `ecr.tf` creates three
ECR repositories and then uses a `null_resource` `local-exec` provisioner to
`docker pull --platform linux/amd64`, retag and `docker push` each upstream image:
`langfuse/langfuse` and `langfuse/langfuse-worker` at `3.225.1`, and
`clickhouse/clickhouse-server` at `25.8.29.51`. It skips the pull if the tag already
exists in ECR, retries five times with 60-second backoff, and will optionally
`docker login` to Docker Hub using a Secrets Manager secret literally named
`dockerhub-credentials` (shape: `{"username": "...", "token": "..."}`) if one exists, to
lift the anonymous pull rate limit. No such secret is created by this template.

`main.tf` in the module also runs `aws iam create-service-linked-role` three times
(`rds`, `elasticache`, `replicator.lambda`) through `local-exec`, each suffixed with
`|| true`, followed by `sleep 10`. So the apply identity needs
`iam:CreateServiceLinkedRole`, and a genuine failure there is swallowed.

## Edge behaviour: auto-login and the optional SSO gate

Two Lambda@Edge functions are attached to the single default cache behaviour, which runs
with `CACHING_DISABLED`-equivalent TTLs (min/default/max all `0`) and forwards all
cookies.

**`viewer-request` — `lambda_auto_login.js`.** Runs an AVA SSO gate first, then
auto-login:

1. **SSO gate** (only when `fsi_app_signing_secret` is non-empty). Bypasses
   `/api/public/*`, `/api/ingestion*` and `/api/health` so agent OTEL traffic is never
   gated. Bypasses any request carrying a valid `X-Ava-S2s: <ts>.<hmac>` header inside a
   5-minute window, which is how the backend's `LangfuseProvisioningService` reaches
   `/api/auth/*` and `/api/trpc/*` to create per-app projects. Otherwise it accepts a
   `?ava_token=` bootstrap (verifies the HMAC, sets an `ava_session` cookie with
   `SameSite=None` for iframe embedding, then 302s to strip the param) or requires a
   valid `ava_session` cookie. Failures 302 to `ava_ui_login_url`.
2. **Auto-login.** If the viewer has no NextAuth session cookie, the function performs
   `GET /api/auth/csrf` then `POST /api/auth/callback/credentials` **as the seeded admin
   user**, caches the resulting cookie for 10 minutes in the Lambda's module scope, and
   injects it into the request.

> **Security characteristic, stated plainly: with `fsi_app_signing_secret` empty — its
> default — the gate is disabled and auto-login applies to every viewer.** Anyone who
> reaches the CloudFront domain is silently signed in as the Langfuse admin. The admin
> email and password are also substituted into the function source at synth time via
> `templatefile`, so they are present in the published Lambda code and in the terraform
> plan. Treat an un-gated deployment as public.

**`origin-response` — `lambda_origin_response.js`.** Deletes `X-Frame-Options`, rewrites
`Content-Security-Policy` `frame-ancestors` to `*`, and rewrites every `Set-Cookie` to
`SameSite=None`, all so Langfuse can be embedded in the control plane's iframe. It then
performs its own admin credential login to inject NextAuth cookies for client-side JS.
This second function does **not** send the `X-Ava-S2s` header, so its internal auth calls
are subject to the SSO gate when the gate is enabled.

## The two unregistered EKS patterns

`iac/terraform_eks/` and `iac/terraform_eks_pods/` are complete, parallel
implementations that `template.json` does **not** list in `deployment_patterns` — only
`iac/terraform` is registered. They are therefore not selectable from the control plane
and can only be applied by running terraform directly.

| | `terraform_eks` | `terraform_eks_pods` |
|---|---|---|
| Langfuse | Helm chart on EKS | Helm chart on EKS |
| PostgreSQL | Aurora PostgreSQL (`postgresql.deploy: false`) | in-cluster pod (`postgresql.deploy: true`) |
| ClickHouse | Helm, `defaultStorageClass: efs` | Helm, `defaultStorageClass: gp3` |
| Object store | S3 | MinIO pod (`minio.tf`) |
| Redis/cache | ElastiCache | in-cluster |
| Extra providers | `tls`, `helm`, `kubernetes` | `tls`, `helm`, `kubernetes` |
| Existing-VPC reuse | **No** — always creates a VPC | **No** — always creates a VPC |
| Outputs | adds `eks_cluster_name` | adds `eks_cluster_name` |

Both use `var.ingress_inbound_cidrs` and an `enable_https` flag that the ECS pattern does
not have.

## Declared but not wired

Everything in this section was measured against the files in `iac/terraform`, not
inferred from the manifest or the central doc.

1. **Cognito SSO cannot work as wired.** `main.tf` creates an
   `aws_cognito_user_pool_client` whose callback URL points at the Langfuse web app, and
   `ecs.tf` sets `AUTH_CUSTOM_CLIENT_ID`, `AUTH_CUSTOM_CLIENT_SECRET`,
   `AUTH_CUSTOM_ISSUER`, `AUTH_CUSTOM_NAME` and `AUTH_DISABLE_USERNAME_PASSWORD` — but on
   the **worker** task definition (`ecs.tf:188-206`), not the web one. The web task
   definition's environment ends at `LANGFUSE_INIT_USER_PASSWORD` and carries no
   `AUTH_CUSTOM_*` variable at all. The worker does not serve the NextAuth sign-in route,
   so setting `cognito_user_pool_id` creates an app client that nothing consumes.
2. **Six module variables are declared and read zero times** in
   `modules/langfuse/*.tf`: `ingress_inbound_cidrs`, `redis_at_rest_encryption`,
   `redis_multi_az`, `cache_instance_count`, `clickhouse_instance_count`,
   `use_single_nat_gateway`. Setting any of them has no effect in this pattern.
3. **Redis at-rest encryption is not enabled.** Because `redis_at_rest_encryption` is
   unread, `aws_elasticache_replication_group.redis` sets no
   `at_rest_encryption_enabled` attribute. Transit encryption is on with
   `transit_encryption_mode = "preferred"`, which permits unencrypted connections.
4. **The cache is single-node with no failover**, regardless of the variables above:
   `num_cache_clusters = 1`, `automatic_failover_enabled = false`.
5. **The engine is Valkey, not Redis.** `redis.tf` sets `engine = "valkey"`,
   `engine_version = "7.2"`, `parameter_group_name = "default.valkey7"`. Both
   `template.json` and `platform/docs/templates/foundation-stack.md` call it
   "ElastiCache Redis".
6. **`aws_rds_cluster_parameter_group.postgres` is created but never attached.**
   `aws_rds_cluster.postgres` sets no `db_cluster_parameter_group_name`, so the group is
   an orphan and any parameter added to it is unreachable.
7. **`aws_security_group.redis_client_sg` holds no workload.** It exists only to be
   named in the server SG's ingress rule; ECS tasks run in `aws_security_group.ecs_tasks`
   and reach the cache through a separate rule that admits port 6379 from the whole VPC
   CIDR.
8. **`local.azs` slices three AZs and is never used.** The subnets in the root module are
   `count = 2` over the first two AZ names.
9. **The Langfuse container health check is commented out** (`ecs.tf:462-468`). The live
   check is the ALB target group probing `/api/public/health`. ClickHouse does have a
   container health check (`/ping` on 8123).
10. **The Secrets Manager secret has `recovery_window_in_days = 0`** — a destroy deletes
    it immediately with no recovery window.
11. **`skip_final_snapshot = true` on the Aurora cluster** and `force_destroy = true` on
    both the S3 bucket and the ECR repositories. A `terraform destroy` is
    unrecoverable by design.
12. **The module default for `langfuse_init_user_password` is a hard-coded placeholder
    literal.** The root wrapper gives the variable no default, so a real value must be
    supplied through the root module; only a direct call into the module could pick up
    the placeholder.
13. **`langfuse_desired_count` (default 2) sizes both the web and the worker service.**
    There is no separate worker count. `clickhouse_desired_count` defaults to 1 and
    `CLICKHOUSE_CLUSTER_ENABLED` is hard-coded to `"false"`.
14. **No template declares `dependencies: ["foundation-stack"]`.** `template.json`'s own
    `dependencies` array is empty and no sibling manifest names it, so the
    manifest-driven dependency prefill is never triggered for this template. The link is
    made in code instead: `applications.py:173-179` calls
    `resolve_dependencies(["foundation-stack"])` and logs a warning when no active
    deployment is found.
15. **S3 lifecycle moves trace payloads to colder storage.** `STANDARD_IA` at 90 days,
    `GLACIER_IR` at 180 days, applied to all prefixes. Media download URLs are presigned
    for 604800 seconds (7 days). Worth knowing before relying on this bucket as
    long-term evidence.

## Where this README disagrees with the central doc

`platform/docs/templates/foundation-stack.md` is the catalog-level page for this
template. Where the two differ, the files in this directory are what deploys. Measured
differences, as of this writing:

- The central doc says the stack "eliminates the need to deploy `networking-base` and
  `observability-stack` separately". **Neither template exists** in
  `platform/control_plane/templates/` (the observability sibling is `agent-observability`).
- Its architecture diagram shows VPC + Langfuse web + Aurora + Redis + ClickHouse + S3.
  It omits **CloudFront, the ALB, the Langfuse worker service, the three ECR
  repositories, the two Lambda@Edge functions, and the EFS volume** — all of which this
  pattern creates.
- Its parameter table lists 7 parameters. `variables.tf` declares **12**; the five it
  omits are `cognito_user_pool_id`, `cognito_region`, `tags`,
  `fsi_app_signing_secret` and `ava_ui_login_url`.
- Its Outputs section lists 5. `outputs.tf` publishes **8**; the three it omits are
  `public_subnet_ids`, `langfuse_load_balancer_dns` and `langfuse_cloudfront_domain`.
- It calls the cache "ElastiCache Redis". The file sets `engine = "valkey"`.
- Its Deployment section instructs "Navigate to **Templates** → **Foundation
  Templates**". Since `template.json` sets `"hidden": true` and the list route filters
  hidden entries, the template will not be in that list. (Verified by reading
  `templates.py:126-127`, not by driving the UI.)

## Links

- [Template manifest](./template.json)
- [Catalog page](../../../docs/templates/foundation-stack.md) — higher-level, see the
  disagreements above
- [LLM Gateway](../llm-gateway/README.md) — the Secure-pillar template that mirrors this
  ECS Fargate pattern and consumes `langfuse_host`
- [Langfuse self-hosting docs](https://langfuse.com/docs/deployment/self-host)

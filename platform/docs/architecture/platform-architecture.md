# AVA Platform Architecture

The AVA Control Plane is the central management layer for deploying, operating, and testing AI agent applications on AWS.

## System Architecture

```mermaid
graph TB
    subgraph Users["Users"]
        Browser["Browser"]
    end

    subgraph CloudFront_Layer["CDN Layer"]
        CF_Frontend["CloudFront<br/>(Frontend)"]
        CF_API["API Gateway<br/>(HTTP API)"]
    end

    subgraph Frontend["Frontend — React + TypeScript"]
        S3_Frontend["S3 Static Hosting"]
        React["React 19 + Vite 8<br/>Tailwind CSS"]
    end

    subgraph Auth["Authentication"]
        Cognito["Amazon Cognito<br/>User Pools + RBAC"]
    end

    subgraph Backend["Backend — FastAPI on ECS Fargate"]
        ECS["ECS Fargate Service"]
        API["FastAPI Application"]
        Routes["API Routes (100 modules)<br/>• /govern/* (62 modules)<br/>• /deployments<br/>• /templates<br/>• /applications<br/>• /codecommit<br/>• 33 more"]
        Services["Services<br/>• Pipeline Orchestration<br/>• Packaging Engine<br/>• Deployment Manager<br/>• Test Runner"]
    end

    subgraph Sources["Deployment Sources"]
        S3_Archives["S3<br/>Project Archives<br/>(Quick Deploy path)"]
        CC["CodeCommit<br/>Pre-seeded use case repos<br/>(Deploy from Git path)"]
    end

    subgraph Storage["Data Layer"]
        SQLite["SQLite via SQLAlchemy<br/>19 tables<br/>17 are the catalog"]
        DDB_Deploy["DynamoDB<br/>fsi-control-plane-*<br/>13 inline tables<br/>plus 9 for_each"]
        DDB_Meta["DynamoDB<br/>Metadata"]
        S3_State["S3<br/>Terraform State"]
        ECR["ECR<br/>Container Registry"]
    end

    subgraph Pipeline["CI/CD Pipeline"]
        SF["Step Functions<br/>Orchestrator<br/>(dual-source)"]
        EB["EventBridge<br/>Lifecycle Events +<br/>Git push triggers"]
        CB["CodeBuild<br/>Build + Deploy<br/>(clones OR unzips)"]
    end

    subgraph Targets["Deployment Targets"]
        AgentCore["Bedrock AgentCore<br/>Runtime"]
        Lambda["Lambda<br/>UI Proxy"]
        CF_UC["CloudFront<br/>Per-Use-Case UI"]
        S3_UC["S3<br/>Use Case Frontend"]
    end

    Browser --> CF_Frontend
    Browser --> CF_API
    CF_Frontend --> S3_Frontend
    S3_Frontend --> React
    CF_API --> ECS
    Browser --> Cognito
    Cognito --> CF_API

    ECS --> API
    API --> Routes
    Routes --> Services

    Services --> SQLite
    Services --> DDB_Deploy
    Services --> DDB_Meta
    Services --> S3_Archives
    Services --> CC
    Services --> ECR
    Services --> SF

    SF --> EB
    SF --> CB

    CC -.->|"git push triggers<br/>auto-deploy"| EB
    EB -.->|"invoke"| SF

    S3_Archives -->|"unzip"| CB
    CC -->|"git clone"| CB

    CB --> S3_State
    CB --> AgentCore
    CB --> Lambda
    CB --> S3_UC
    S3_UC --> CF_UC
    Lambda --> AgentCore
```

### What this diagram covers, and what it leaves out

Verified against the code 2026-10-26. Stated because a diagram that silently covers a fraction of the system is
read as covering all of it:

- **The diagram is the *deploy-a-use-case* path.** That is one of two roughly equal halves of the product. The
  other half is **Govern** — the AI GRC hub — which is **62 of the backend's 100 route modules** and is
  represented here only by the single `/govern/*` bullet. See [Govern Module](./govern-module.md); it has its own
  architecture, its own data-provenance contract, and its own three-tier region model that this diagram does not
  attempt to show.
- **Endpoint paths in the sequence diagrams below omit the `/api/v1` prefix.** Every mounted route carries it
  (`settings.API_PREFIX = "/api/v1"`, `backend/src/core/config.py:371`), so `POST /applications/foundry/deploy`
  on the diagram is `POST /api/v1/applications/foundry/deploy` on the wire.
- **The AWS services table at the end of this document is not an inventory.** It names the 14 services this
  pipeline uses. The backend as a whole constructs clients for roughly 57 distinct AWS services; the rest are
  Govern read paths. See the note under that table.

## Deployment Pipeline

The pipeline is **dual-source** — the same Step Functions / CodeBuild stages run whether the user picked "Quick Deploy (S3)" or "Deploy from Git (CodeCommit)" in the UI. Only the source-acquisition step differs.

### Path A — Quick Deploy (S3)

```mermaid
sequenceDiagram
    participant UI as Control Plane UI
    participant API as Backend API
    participant S3 as S3 Archives
    participant SF as Step Functions
    participant CB as CodeBuild
    participant TF as Terraform
    participant AWS as AWS Services
    participant DDB as DynamoDB

    UI->>API: POST /applications/foundry/deploy (use case, framework, params)
    API->>API: Package source code into zip
    API->>S3: Upload archive
    API->>SF: Start pipeline (s3_bucket, s3_key)

    SF->>SF: Validate inputs
    SF->>SF: NormalizeBuildInput (fill empty codecommit_*)
    SF->>CB: Start CodeBuild job

    Note over CB: Source Phase
    CB->>S3: aws s3 cp + unzip archive -> /tmp/workspace

    Note over CB: Build Phase
    CB->>CB: Docker build + push to ECR

    Note over CB: Infrastructure Phase
    CB->>TF: terraform apply (infra)
    TF->>AWS: Create ECR, S3, IAM, networking
    CB->>TF: terraform apply (runtime)
    TF->>AWS: Deploy AgentCore Runtime

    Note over CB: UI Phase
    CB->>TF: terraform apply (ui_iac)
    TF->>AWS: Create S3, CloudFront, Lambda proxy, API GW
    CB->>CB: npm install + vite build
    CB->>AWS: aws s3 sync dist/ + CloudFront invalidation

    SF->>DDB: Capture outputs
    SF-->>UI: Deployment complete
```

### Path B — Deploy from Git (CodeCommit)

```mermaid
sequenceDiagram
    participant UI as Control Plane UI
    participant API as Backend API
    participant CC as CodeCommit
    participant SF as Step Functions
    participant CB as CodeBuild
    participant TF as Terraform
    participant AWS as AWS Services
    participant DDB as DynamoDB

    UI->>API: GET /codecommit/repositories
    API->>CC: list_repositories + get_repository
    API-->>UI: [fsi-foundry-*] clone URLs + default branches

    UI->>API: POST /applications/foundry/deploy-from-git<br/>(codecommit_repo, codecommit_branch, ...)
    API->>CC: get_repository (verify repo exists)
    API->>SF: Start pipeline (codecommit_repo, codecommit_branch)

    SF->>SF: Validate inputs
    SF->>SF: NormalizeBuildInput (fill empty s3_*)
    SF->>CB: Start CodeBuild job

    Note over CB: Source Phase (git clone instead of unzip)
    CB->>CC: aws codecommit get-repository -> cloneUrlHttp
    CB->>CC: git clone --depth 1 --branch <br/> -> /tmp/workspace

    Note over CB: Remaining phases identical to Path A
    CB->>CB: Docker build + push to ECR
    CB->>TF: terraform apply (infra, runtime, ui_iac)
    CB->>CB: npm install + vite build
    CB->>AWS: aws s3 sync dist/ + CloudFront invalidation

    SF->>DDB: Capture outputs
    SF-->>UI: Deployment complete
```

**Auto-deploy on git push** — EventBridge rules on each seeded CodeCommit repo can also trigger Step Functions automatically when a push lands on `main` or a PR is merged, so developers who clone and modify a repo can just `git push` to redeploy. **Both rules are `count`-gated and are not created unless `enable_push_trigger` / `enable_pr_trigger` are set** (`infrastructure/modules/codecommit/main.tf:19`, `:80`), so "can also trigger" is the accurate tense: on a default apply, nothing auto-deploys.

## Component Details

### Frontend

Versions read from `platform/control_plane/frontend/package.json` on 2026-10-26.

| Technology | Version | Purpose |
|------------|---------|---------|
| React | `^19.2.4` | UI framework |
| TypeScript | `~5.9.3` | Type safety |
| Vite | `^8.0.0` | Build tooling |
| Tailwind CSS | `^4.2.1` | Styling |
| React Router (`react-router-dom`) | `^7.13.1` | Client-side routing |
| Axios | `^1.13.6` | API client |
| Amazon Cognito (`amazon-cognito-identity-js`) | `^6.3.16` | Authentication + RBAC |

**Cognito is wired but bypassed by default.** The user pool is constructed only when a valid pool id is present
(`src/auth/AuthContext.tsx:12-17`, with a documented dev bypass at `:55`), and the backend's `USE_DEV_AUTH`
defaults to **`True`** — "skips Cognito JWT validation" (`backend/src/core/config.py:27`). So the RBAC path is
real but not on by default; do not read this row as "requests are authenticated". `aws-amplify` is not a
dependency.

**Type gate:** `tsc` is the real gate — the esbuild-based Vite build does not type-check. Verify with
`npm run typecheck` (`tsc --noEmit -p tsconfig.app.json`).

**Key pages:** Template Catalog, FSI Foundry Use Cases, Reference Implementations, Deployment Detail (with logs, test drawer, pipeline visualization), Documentation, and the Govern module (see [Govern Module](./govern-module.md))

### Backend

Pinned versions from `platform/control_plane/backend/requirements.txt` and `Dockerfile`, read 2026-10-26.

| Technology | Version | Purpose |
|------------|---------|---------|
| FastAPI | `0.109.0` | REST API framework |
| Python | `3.11-slim` (`Dockerfile:2`, `:16`) | Runtime |
| Uvicorn | `0.27.0` (`uvicorn[standard]`) | ASGI server |
| ECS Fargate | — | Container hosting |
| Pydantic | `2.9.2` (+ `pydantic-settings` `2.5.2`) | Request/response validation |
| SQLAlchemy / Alembic | `2.0.35` / `1.14.0` | Relational store + migrations |
| Boto3 / Botocore | `>=1.43.118` | AWS SDK for Python |

#### The concurrency ceiling is one process and 40 threads

This is a deployment property, not a tuning detail, so it belongs in the architecture rather than only in the
compose file:

- `Dockerfile:112` is `CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]` — **no `--workers`.**
  One process.
- **610 of the backend's 667 HTTP handlers are plain `def`, not `async def`** (measured 2026-10-26 by
  classifying the `def`/`async def` that follows each of the 667 route-decorator lines under `backend/src`;
  the decorator count and the classified count are both 667, so every decorator resolved to exactly one
  handler). FastAPI runs a plain `def` handler in anyio's worker threadpool, so that pool's size is the real
  concurrency limit for almost the whole API. The sync-by-default choice is deliberate and gated —
  `backend/tests/test_api_route_handlers_are_sync.py` — because a blocking call in an `async def` handler
  starves the single event loop for every other request in the process.
- `BACKEND_THREADPOOL_SIZE` (default **40**, anyio's own default, kept after measurement) sets
  `limiter.total_tokens` on the default thread limiter (`backend/src/core/threadpool.py:200`, `:215`,
  `:286-288`). Read it live at `/health/threadpool`, which reports `in_use` / `capacity` / `queue_depth` from
  `anyio.CapacityLimiter.statistics()`.
- **A token is not an AWS call.** Several handlers fan out internally to their own executors outside this
  limiter, so real AWS pressure is `tokens x fan-out`, and raising the ceiling is not free — this account has
  already produced a Bedrock `ThrottlingException`.

#### Liveness: `/ping` is async on purpose

| Endpoint | Handler | I/O | Mounted at |
|---|---|---|---|
| `/health` | **sync** (`api/routes/health.py:25`) | DB `SELECT 1` + S3 `head_bucket` (S3 half skipped under `LOCAL_MODE`) | `/health` **and** `/api/v1/health` |
| `/ping` | **async** (`health.py:73`) | none | `/ping` **and** `/api/v1/ping` |
| `/health/threadpool` | **async** (`health.py:103`) | none (in-process limiter stats) | both prefixes |

`/health` cannot answer while the threadpool is saturated, because it is one of the 610 sync handlers and needs a
token to run. `/ping` is `async def` specifically so it answers from the event loop regardless. **`/ping` 200 plus
`/health` timeout means BUSY, not down** — check `docker compose ps` before concluding an outage from one
timed-out curl.

The health router is mounted **twice**, deliberately (`backend/src/main.py:287-299`): unprefixed because the ALB
target group probes `/ping` and cannot be moved without a target-group change, and under `API_PREFIX` because
every other route lives there and `GET /api/v1/health` returning 404 reads as "the backend is down" while the
process is healthy. Both mounts have a caller; removing either is a regression. (A prior revision of this
document's surrounding notes claimed `/api/v1/health` 404s. It does not.) No collision with the AWS Health
service routes, which own `/govern/health/*`.

**Key services:**
- **Pipeline Service** — Orchestrates Step Functions execution for deployments (both S3 and CodeCommit sources)
- **Packaging Service** — Zips use case source, IaC, UI, Docker, and sample data into deployment archives (S3 path)
- **CodeCommit access** — lists pre-seeded `fsi-foundry-*` repositories and validates selections for the Git
  deploy path. **There is no `codecommit_service.py`**; this logic is inline in the route module
  (`backend/src/api/routes/codecommit.py:43`, `:49`), unlike the other entries here. An earlier revision listed
  it as a "CodeCommit Service" alongside real service classes.
- **Deployment Manager** — CRUD for deployment lifecycle, status tracking, output capture
- **Test Runner** — Invokes AgentCore runtimes and polls for async results

### Data Layer

Two unrelated stores, and conflating them is a real source of confusion:

| Store | Holds | Region rule |
|---|---|---|
| **SQLite via SQLAlchemy** | 19 tables, of which **17 are the use-case catalog** (`backend/src/models/catalog_orm.py`), plus `langfuse_servers` and `projects` | n/a — a file in the container |
| **DynamoDB `fsi-control-plane-*`** | deployments, guardrails, govern operations/compliance/audit, FinOps spend, and more | one home region per table, never a union |

**The SQLite path must be absolute.** `DATABASE_URL`'s in-code default is
`sqlite:///./control_plane.db` — **three** slashes, i.e. relative, which puts the catalog in the container's
writable layer where a rebuild discards it (`backend/src/core/config.py:30-33`; note that field's
`description` still reads "PostgreSQL connection string", which is stale). Compose overrides it with
`sqlite:////app/data/control_plane.db` — **four** slashes, absolute, onto a mounted volume
(`docker-compose.yaml:193`). Three slashes silently reproduces the data-loss bug.

**DynamoDB is not two tables.** The deployed root declares **13 `aws_dynamodb_table` resources inline** plus a
9-entry `for_each` map (`infrastructure/environments/dev/main.tf`), not the two the diagram shows.

**Region tiering is load-bearing and swapping tiers fails silently.** AVA's own control-plane tables live in
`AWS_REGION`; the *governed* AI estate it reads lives in `GOVERN_AWS_REGION`. An AWS call against the wrong
region does not raise — it succeeds and returns that region's smaller or empty inventory, so the mistake
surfaces as an undercount under a Live badge rather than as an error. The authoritative definition of all three
tiers is `backend/src/core/region_config.py`; the model and its failure modes are documented in
[Govern Module → Region Architecture](./govern-module.md#region-architecture) and are not restated here.

### Infrastructure (Terraform)

```mermaid
graph LR
    subgraph Modules["Terraform Modules"]
        VPC["networking<br/>VPC + Subnets"]
        ECS["ecs<br/>Fargate Cluster"]
        APIGW["api_gateway<br/>HTTP API"]
        DDB["dynamodb<br/>State Tables"]
        S3["s3<br/>Artifacts + Frontend"]
        CF["cloudfront<br/>CDN"]
        COG["cognito<br/>Auth"]
        ECR["ecr<br/>Container Registry"]
        CB["codebuild<br/>CI/CD Pipeline"]
        CC["codecommit<br/>Pre-seeded Repos"]
        EB["eventbridge<br/>Lifecycle +<br/>Git Triggers"]
        OBS["observability<br/>CloudWatch"]
        SF["step_functions<br/>Orchestration"]
        STATE["state_backend<br/>TF Remote State"]
    end

    VPC --> ECS
    ECS --> APIGW
    APIGW --> CF
    COG --> APIGW
    CB --> ECR
    CB --> S3
    CB --> STATE
    CB --> CC
    SF --> CB
    SF --> EB
    CC --> EB
    OBS --> ECS
    OBS --> CB
```

#### The module graph above is NOT the root that gets deployed

Verified 2026-10-26. This is the single most misleading thing in this document if left unsaid, because an edit to
a module can apply cleanly and reach nothing.

- All 14 modules in the graph exist under `platform/control_plane/infrastructure/modules/`, and they are
  instantiated by `infrastructure/main.tf` — but **`infrastructure/main.tf` is not applied by anything.** It has
  no backend configured (its `backend "s3"` block is commented out) and no committed state.
- **The only deploy path is `environments/dev`**: `platform/control_plane/scripts/deploy.sh:291` does
  `cd "$CONTROL_PLANE_DIR/infrastructure/environments/dev"`, and that root uses `backend "local"`
  (`environments/dev/backend.tf:1-4`).
- `environments/dev/main.tf` instantiates exactly **two** modules — `litellm` and `bastion` — and declares
  everything else, including all the DynamoDB tables, **inline**.
- **Consequence:** 22 of the 24 modules the graph shows are in the non-deployed root. An index added to
  `modules/dynamodb` applies cleanly and is silently unreachable. This generalises past DynamoDB to `ecs`,
  `api_gateway`, `cognito`, `codebuild`, `step_functions`, `codecommit`, `cloudfront`, `eventbridge`, `s3`,
  `ecr`, `networking`, `state_backend` and `observability`.
- A related correction worth recording, because the shorter version of this finding is wrong: it is **not** true
  that nothing references `module "dynamodb"`. It is referenced at `infrastructure/main.tf:67` and its outputs
  are consumed about ten times. The defect is the root, not the reference.
- There is no `*.tfstate` in either location, so **which root was last applied cannot be read off state** —
  `deploy.sh` is the evidence, and that is weaker evidence than state would be.

**Twelve real modules the graph omits:** `advanced_prompt_optimization`, `agent_registry`, `agentcore_policy`,
`bastion`, `deployment_success_hook`, `frontier_agents_pipeline`, `harness_execution_role`, `litellm`,
`sample_datalake`, `sample_knowledgebase`, `service_approval`, `waf`. (26 directories under `modules/` in total.)

**The CodeCommit push / PR-merge EventBridge rules live in `modules/codecommit`, not `modules/eventbridge`**
(`modules/codecommit/main.tf:18` and `:79`), and both are `count`-gated off unless `enable_push_trigger` /
`enable_pr_trigger` are set. The DLQ in `modules/eventbridge/main.tf:17` is attached to a *template job* rule,
not to either CodeCommit rule.

### Per-Use-Case UI Architecture

Each FSI Foundry use case gets its own isolated frontend deployment:

```mermaid
graph LR
    Browser --> CF["CloudFront"]
    CF -->|"/static/*"| S3["S3 Bucket<br/>(React App)"]
    CF -->|"/api/*"| APIGW["API Gateway"]
    APIGW --> Lambda["Lambda Proxy<br/>(x-origin-secret)"]
    Lambda -->|"POST /api/invoke"| DDB["DynamoDB<br/>(Sessions)"]
    Lambda -->|"async"| Worker["Lambda Worker"]
    Worker --> AgentCore["Bedrock AgentCore<br/>Runtime"]
    Worker --> DDB
    Browser -->|"poll"| Lambda
```

## AWS Services Used by the deployment pipeline

**This table is not an inventory of the platform's AWS usage.** It names the 14 services the deploy-a-use-case
path uses. Measured 2026-10-26, the backend constructs boto3 clients for roughly **57 distinct AWS services**;
the remaining ~43 are Govern read paths and are listed after the table. A reader treating these 14 as the whole
surface will under-scope IAM, cost and security review by about 4x.

Five of the 14 are **terraform-only** — they appear in infrastructure but the backend builds no client for them:
CloudFront, CodeBuild, ECR, and the EventBridge DLQ's SQS queue. Lambda is used by the **per-use-case** proxy and
worker, not by the control-plane backend.

| Service | Role |
|---------|------|
| **ECS Fargate** | Backend API hosting with auto-scaling |
| **API Gateway** | HTTP API with VPC Link for private integration |
| **CloudFront** | CDN for frontend + per-use-case UIs |
| **S3** | Static hosting, artifacts, Terraform state |
| **DynamoDB** | Deployment state, metadata, session tracking |
| **Cognito** | User authentication with RBAC (admin/viewer) |
| **CodeBuild** | CI/CD build execution in isolated containers (dual-source: S3 archive or Git clone) |
| **CodeCommit** | Pre-seeded `fsi-foundry-*` repositories for the "Deploy from Git" path |
| **Step Functions** | Deployment pipeline orchestration (source-agnostic after input normalization) |
| **EventBridge** | Deployment lifecycle events with DLQ + Git push / PR-merge triggers per repo |
| **ECR** | Docker image registry |
| **Lambda** | Per-use-case UI proxy and async worker |
| **Bedrock AgentCore** | Managed agent runtime hosting |
| **CloudWatch** | Logs, metrics, alarms, dashboards |

### The other ~43 services (Govern read paths)

Every name below is a verified boto3 client string in `backend/src`, routed through one wrapper
(`core/aws_clients.py:661` / `:687`). Listed so that an IAM or security review scopes against the real surface:

`bedrock`, `bedrock-runtime`, `bedrock-agent` (all three distinct from `bedrock-agentcore` /
`bedrock-agentcore-control`), `ce` (Cost Explorer), `budgets`, `securityhub`, `config`, `macie2`, `glue`,
`athena`, `lakeformation`, `sagemaker`, `xray`, `inspector2`, `guardduty`, `detective`, `securitylake`,
`organizations`, `kms`, `secretsmanager`, `service-quotas`, `accessanalyzer`, `resourcegroupstaggingapi`, `ssm`,
`sts`, `iam`, `identitystore`, `sso-admin`, `verifiedpermissions`, `cloudtrail`, `auditmanager`, `backup`,
`cloudcontrol`, `compute-optimizer`, `ec2`, `fis`, `health`, `resiliencehub`, `route53resolver`, `support`,
`wafv2`, `wellarchitected`, `artifact`, `continuum`, `securityagent`, `agent-registry-control`.

Two call sites resolve their service name from a spec table at runtime
(`services/govern_data_source_probes.py:383`, `:1285`; `services/govern_ai_service_census_service.py:238`,
`:288`), so they cannot be counted statically — **the real total is this list or slightly more, never fewer.**
That is the honest shape of the number: a floor, not a count.

Note two naming traps: the Config client string is `config`, not `configservice`; and `cloudwatch` is the IAM
action prefix while `monitoring` is the signing and endpoint prefix — they are not interchangeable.

---

## Related Documentation

- [Govern Module](./govern-module.md) — the AI GRC half of the platform: 62 route modules, the data-provenance
  contract, and the three-tier region model
- [Govern Metrics Integration](./govern-metrics-integration.md) — the cross-module metric contract
- [AI Safety Module Design](./ai-safety-module-design.md) — design record for the AI Safety capability
- [CI/CD Pipeline](./cicd-pipeline.md)
- [Market Surveillance Architecture](./market-surveillance-architecture.md)

# Platform

The platform layer is the unified tooling surface that operators use to deploy, manage, observe, and govern AI agent applications on AWS. It fronts a CI/CD pipeline, a catalog of starter templates, a per-use-case deploy history, and managed AgentCore runtimes — all accessible from one web UI.

---

## Architecture

The platform runs in an admin (tooling) account and orchestrates deployments into the same account or into separate target accounts via cross-account role assumption.

```mermaid
graph TB
    subgraph Admin["Admin / Tooling Account"]
        subgraph CP["Control Plane"]
            CloudFront[CloudFront<br/>+ S3 Frontend]
            APIGW[API Gateway<br/>+ VPC Link]
            ECS[ECS Fargate<br/>FastAPI Backend]
            Cognito[Cognito<br/>User Pool]
            Deployments[(Deployments<br/>DynamoDB)]
            AppFactory[(App Factory<br/>DynamoDB)]
            AppCatalog[(Application<br/>Catalog)]

            CloudFront --> APIGW
            APIGW --> ECS
            Cognito -.auth.-> ECS
            ECS --> Deployments
            ECS --> AppFactory
            ECS --> AppCatalog
        end

        subgraph Pipeline["CI/CD Pipeline"]
            SFN[Step Functions<br/>Deployment Orchestrator]
            CodeBuild[CodeBuild<br/>+ Docker + Terraform/CDK]
            CodeCommit[CodeCommit<br/>Pre-seeded Repos]
            S3Archive[S3<br/>Template Archives]

            ECS --> SFN
            SFN --> CodeBuild
            CodeBuild --> CodeCommit
            CodeBuild --> S3Archive
        end

        subgraph Observability["Observability"]
            Langfuse[Langfuse v4<br/>Tracing + Evals]
            OTEL[OpenTelemetry<br/>Collector]
            CW[CloudWatch<br/>Logs + Alarms]
        end
    end

    subgraph Target["Target Account (same or cross-account)"]
        AgentCore[Bedrock<br/>AgentCore Runtime]
        Lambda[Lambda<br/>UI Proxy + Worker]
        UICF[CloudFront<br/>+ S3 per use case]
        UIAPI[API Gateway<br/>per use case]

        UICF --> UIAPI
        UIAPI --> Lambda
        Lambda --> AgentCore
    end

    CodeBuild -- terraform apply --> AgentCore
    CodeBuild --> Lambda
    CodeBuild --> UICF
    AgentCore -- traces --> OTEL
    OTEL --> Langfuse
    ECS -.logs.-> CW
    CodeBuild -.logs.-> CW
```

---

## Components

### Control Plane

The React + FastAPI web UI for browsing, deploying, testing, and managing every agent application.

| Component | Description |
|-----------|-------------|
| [Backend](control_plane/backend/) | FastAPI API — template catalog, deployment orchestration, App Factory code generation, per-use-case Langfuse project provisioning |
| [Frontend](control_plane/frontend/) | React + TypeScript UI — template catalog, FSI Foundry catalog, App Factory questionnaire, deployment history, per-deployment logs + outputs, Observability iframe |
| [Infrastructure](control_plane/infrastructure/) | Terraform modules — full control plane stack with ECS/API Gateway/CloudFront/Cognito/CodeBuild/Step Functions/DynamoDB |
| [Templates](control_plane/templates/) | 23 blueprints operators can deploy from the UI (32 counting the reference implementations, which load into the same catalog) |
| [AaaS Registry](control_plane/aaas/frontier_agents.json) | Catalog of Amazon-managed Frontier Agents that deploy into the operator's account. **Two are catalogued and deployable: AWS DevOps Agent and AWS Security Agent.** Kiro is a "Coming Soon" placeholder in the UI with no registry entry and no IaC — see below. |

**Templates — measured, not summarised.** `platform/control_plane/templates/` holds **23**
directories, all 23 carrying a `template.json`. `TemplateCatalog.__init__` also scans
`applications/reference_implementations/` (9 more), so the catalog the UI serves is **32**.
Grouped by each template's own `tier` field:

| `tier` | Count | Templates |
|---|---|---|
| `infrastructure` | 9 | Agent API Gateway; Agent Guardrails — Bedrock; Agent Memory — AgentCore; Agent Observability — Langfuse; Agent Runtime — AgentCore; Auth — Cognito; Foundation Stack — Langfuse Observability; Knowledge Base — Bedrock; LLM Gateway — LiteLLM |
| `code` | 6 | Agent Scaffold — LangGraph; Strands Agent Scaffold; Agent Test Harness; Human-in-the-Loop; Multi-Agent Orchestration Kit; Structured Output |
| `starter` | 8 | Conversational Assistant; Evaluator-Optimizer (Critique Loop); Event-Driven Agent; Human-Approval Workflow; Plan-and-Execute Agent; Research & Report Generator; Supervisor with Specialists; Sequential Workflow Pipeline |

The **Foundation Stack** is the one to deploy first: it provisions the Langfuse v4
observability server (plus required networking) that every other template and use case
sends traces to. Deploy once per account/region; accessible afterwards from the
Observability tab. Note its real `tier` is `infrastructure`, not a separate "Foundation"
pattern.

> **Corrected 2026-10-26.** This section previously said "Eight starter blueprints" and
> then listed six templates, two of which **do not exist**: there is no "Tool-Calling
> Agent" (the only match in the tree is a documentation link title inside
> `agent-scaffold-langgraph/template.json`) and no "RAG Application" (the nearest real
> templates are `knowledge-base-bedrock` and `research-report-generator`, both merely
> tagged `rag`). "Strands AgentCore" and "LangGraph AgentCore" are really
> `agent-scaffold-strands` and `agent-scaffold-langgraph`, both `tier: code`. "Eight" was
> an accurate count of `tier == "starter"` only, and zero of the six listed templates were
> in that cohort — so the number and the table described different things, neither of them
> the directory.
> **Merge note, 2026-10-29.** `origin/main` still carried the pre-correction table and
> it was NOT taken: it lists a "Tool-Calling Agent" and a "RAG Application", and
> `ls platform/control_plane/templates/` confirms neither directory exists. Taking the
> other side of this conflict would have reintroduced two fictional templates into the
> docs. Main's Langfuse **v4** WAS taken, because several langfuse commits on main
> superseded the v3 this section described.

### CI/CD Pipeline

Every deployment initiated from the UI flows through the same pipeline.

| Stage | What happens |
|-------|--------------|
| Packaging | Backend zips the template (Quick Deploy) or reads CodeCommit (Deploy from Git), uploads artifact to S3 |
| Orchestration | Step Functions execution invokes CodeBuild with the packaged source and per-deployment parameters |
| Infrastructure | CodeBuild runs `terraform apply` (or `cdk deploy`) — provisions AgentCore runtime, UI Lambda proxy, CloudFront, per-use-case API Gateway |
| Image build | Docker image for the agent is built and pushed to ECR, then consumed by AgentCore runtime |
| UI build | React frontend is built with runtime config (API endpoint, Cognito IDs) injected and synced to the per-use-case S3 bucket |
| Outputs capture | CodeBuild writes deployment outputs (UI URL, API endpoint, Cognito pool, etc.) back to the control plane's DynamoDB so the UI can surface them |

Supports two source paths: **Quick Deploy (S3 archive)** for business users and **Deploy from Git (CodeCommit)** for developers who want to customize source before deploying. Cross-account deployments are supported via an assumable IAM role.

### Observability

First-class Langfuse + OpenTelemetry integration.

- The **Foundation Stack** starter template provisions Langfuse v4 on ECS Fargate with managed PostgreSQL (Aurora), Redis (ElastiCache), and ClickHouse — along with the networking required to support it. It is the sole Langfuse deployment path and must be deployed once per account/region before any use case wants tracing.
- When a use case is deployed on top of a live Foundation Stack, the control plane auto-provisions a **per-use-case Langfuse project** (e.g. `fsi-kyc_banking`), stores its API keys in Secrets Manager, and injects the keys into the AgentCore runtime as env vars.
- The Observability tab in the control plane embeds the Langfuse UI directly (iframe), so operators can inspect traces without switching tools.
- CloudWatch Logs capture ECS + CodeBuild + Lambda output; alarms fire on ECS CPU/memory and Step Functions failures.

### App Factory

Declarative app generation. Operators answer a guided questionnaire (problem, users, data inputs/outputs, compliance), and the pipeline uses Claude Code (via Bedrock) to generate agents, sample data, IaC, and a UI — then deploys the whole thing to AgentCore. Same CodeBuild pipeline as every other deployment.

### Agent-as-a-Service

Managed agent space for Amazon's Frontier Agents. Operators deploy **AWS DevOps Agent or
AWS Security Agent** into their own AWS account with one click; the control plane provisions
the Agent Space, operator IAM role, and primary-account association. Status and operator
sign-in link surface on the deployment detail page. The pipeline is Terraform-only today;
CDK and CloudFormation are declared in each registry entry's `supported_iac_types` but not
yet wired.

> **Corrected 2026-10-26: Kiro is not deployable and this sentence used to promise it.**
> `control_plane/aaas/frontier_agents.json` holds exactly two agents, `aws-devops` and
> `aws-security`, both `Available`. There is **no Kiro entry**, no `aaas/frontier_agents/kiro`
> IaC directory, and the frontend already says so — `AwsAgentsCatalog.tsx` carries
> `id: 'kiro'` with `status: 'Coming Soon'` and an empty `deploymentPaths` array. The UI was
> honest; this README was not. (Unrelated: the many `kiro` references under
> `components/govern/` are the Govern module *governing* Kiro as a third-party developer AI
> tool, which is a different thing entirely.)

### Evaluation *(Coming Soon)*

Automated agent performance testing and quality benchmarks. Post-deployment evaluation jobs with quality scoring, regression detection, and approval gates for production promotion.

### Environment Management *(Coming Soon)*

Multi-environment provisioning and promotion — dev, staging, production isolation with promotion workflows and approval gates.

---

## Quick Start

### Run it locally first

The local docker path is the one most people want, and it used to be missing from this
page entirely. One command:

```bash
cd control_plane
./scripts/deploy.sh local          # modes: local | aws;  actions: up (default) | down | logs
```

`deploy.sh local up` prompts once for `GOVERN_AWS_REGION` if it is set neither in your
shell nor in `control_plane/.env`, writes the answer to `.env` (gitignored), then prints
the three resolved region tiers straight out of `docker compose config`. **Pressing Enter
is a valid answer** and means "the governed fleet is in `AWS_REGION`". Non-interactive
stdin warns and continues, naming the region it fell back to.

Then read `control_plane/README.md` before editing anything — the backend has no source
volume mount and the frontend image only `COPY`s a host-built `dist/`, so a plain rebuild
serves stale code in both directions.

### Deploy the Control Plane to AWS

```bash
cd control_plane/infrastructure/scripts

# Full deploy (infra + backend image + frontend build + Cognito users)
./deploy-full.sh
```

**Credential setup: use the repo-root `.env`, not `infrastructure/.env`.**

```bash
cp <repo-root>/.env.example <repo-root>/.env
# HOSTED_ZONE_DOMAIN is REQUIRED - deploy-full.sh expands it with `:?` and aborts without it.
# Also set your AWS account + region.
```

> **Corrected 2026-10-26.** This section used to say `cp ../.env.example ../.env` from
> `infrastructure/scripts`, i.e. create `infrastructure/.env`. **Nothing reads that file** —
> the only two references to it in the repo are prose comments in
> `control_plane/docker-compose.yaml`, and `infrastructure/.env.example` self-describes as
> documenting the *local compose* variables despite sitting in the Terraform directory.
> `deploy-full.sh` resolves `REPO_ROOT="$SCRIPT_DIR/../../../.."` and reads the **repo-root**
> `.env`, where `HOSTED_ZONE_DOMAIN` lives. So the old instruction produced a file no code
> reads while omitting the one variable the script hard-fails on.

Note also that `terraform plan/apply` **prompts** for `var.govern_aws_region`, which has no
default, and `-input=false` fails naming the variable. That is deliberate: a pipeline that
has not decided which region it governs should stop rather than guess. Set
`TF_VAR_govern_aws_region` in CI. The demo account additionally passes
`-var guardrails_table_region=us-east-1`.

### Seed the Git Deploy Path *(optional)*

```bash
cd control_plane/infrastructure/scripts
./seed-codecommit.sh init   # or: sync
```

This creates **44** CodeCommit repos, not one per FSI Foundry use case: 9 from
`applications/reference_implementations/*/template.json` plus 35 from
`applications/fsi_foundry/data/registry/offerings.json`. `init` is also the default mode,
and the only other accepted value is `sync`. Note `./seed-codecommit.sh --dry-run` is
broken — it assigns `--dry-run` to `MODE`, which argparse then rejects; pass the mode
first (`./seed-codecommit.sh init --dry-run`).

The Terraform CodeCommit module is **off by default** (`enable_codecommit = false`), and
these repos are created out-of-band by `seed-codecommit-templates.py` via boto3 rather than
by `terraform apply`.

### Access the UI

After deployment, the frontend URL is printed in the Terraform outputs as `frontend_url`.
Sign in with the Cognito users created by the deploy script — it creates **one per RBAC
role**, not a single admin — then start deploying templates, use cases, or agent
applications from the UI.

---

## Related

- [Applications](../applications/) — Multi-agent use cases deployed through the platform
- [FSI Foundry](../applications/fsi_foundry/) — **35** POC implementations on shared foundations
- [Reference Implementations](../applications/reference_implementations/) — **9** full-stack reference apps: Market Surveillance, Shopping Concierge Agent, Case Management, Agent Safety Controls, AgentCore in a Box, KYC - Controlled Quality Output, Merchant Onboarding, Payments Fraud Scoring & Investigation, Investment Research and Risk Accelerator
- [App Factory](../applications/app_factory/) — Blueprint-driven app generation
- [Plan](../plan/) — Executive AI strategy guidance (currently a single document, `UseCaseGuidance.md`)

> **Corrected 2026-10-26.** FSI Foundry was listed as 34. Measured:
> `len(json['use_cases'])` in `applications/fsi_foundry/data/registry/offerings.json` is
> **35**, cross-checked 1:1 against the 35 directories in `applications/fsi_foundry/use_cases`
> by matching on `use_case_name` (matching on `id` gives a spurious mismatch — `id` is a
> category code like `B01`/`R07`, not the directory name). 34 was correct until `c8a41bb8`
> appended `R07` on 2026-09-08. **Eleven other hand-typed `34`s survive elsewhere in the
> repo, two of them in rendered UI** — every surface that *computes* the number from the
> registry is already correct. The reference-implementation list was also 5 short of the 9
> on disk.

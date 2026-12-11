# AVA Control Plane

The Agentic Value Accelerator (AVA) Control Plane is a full-lifecycle platform for deploying, securing, and governing AI agent applications on AWS.

## Architecture

```
control_plane/
├── aaas/              # Agent-as-a-Service: frontier_agents.json + per-agent IaC
├── backend/           # FastAPI backend (Python 3.12)
│   └── migrations/    #   SQL + Python migrations (NOT at control_plane/ level)
├── docs/              # Platform documentation
├── frontend/          # React + TypeScript + Vite
├── gateway/           # LiteLLM proxy config (litellm-config-local.yaml)
├── gateway_client/    # Client for the LiteLLM gateway
├── infrastructure/    # Terraform root module + the Govern IAM role
│   ├── bootstrap/     #   remote-state backend bootstrap
│   ├── environments/  #   per-environment Terraform (dev, ...)
│   ├── iam/           #   ava-govern-role.yaml (CloudFormation)
│   ├── modules/       #   reusable Terraform modules
│   └── scripts/       #   deploy-full.sh, seed-codecommit.sh, destroy.sh, ...
├── scripts/           # deploy.sh (local|aws) + demo/ seeders
├── service_approval/  # Service-onboarding approval assets
└── templates/         # Agent deployment templates (23)
```

> **Corrected 2026-10-26: this tree listed 5 of the 10 tracked directories.** It omitted
> `aaas/`, `gateway/`, `gateway_client/`, `scripts/` and `service_approval/` — including
> `scripts/`, which this very README depends on when it documents `scripts/deploy.sh local`.
> It also omitted `infrastructure/scripts/`, where `deploy-full.sh` lives. `migrations/` is
> under `backend/`, not here; that is where `migrations/003_presign_expiry_nullable.sql`
> sits. The working tree additionally carries untracked scratch (`.audit_tmp/` and ~20
> loose `*.json`/`*.log` files) — which is why **`git add -A` is unsafe in this repo**.
> Stage selectively.

## Quick Start

### Prerequisites

- Python 3.12+
- Node.js 20+
- AWS CLI configured with credentials
- AWS account with Bedrock access

### Local Development

**Backend:**
```bash
cd backend
python -m venv venv312
source venv312/Scripts/activate  # Windows: venv312\Scripts\activate
pip install -r requirements.txt

# PYTHONPATH=src is NOT optional, and the module path is main:app, not src.main:app.
# USE_DEV_AUTH is also NOT optional here - see the note below.
PYTHONPATH=src USE_DEV_AUTH=true ENVIRONMENT=development \
  python -m uvicorn main:app --reload --port 8000
```

> **`USE_DEV_AUTH=true` is required on this command as of 2026-10-28, and omitting it looks
> like a broken backend rather than an auth setting.** The Field default flipped `True` ->
> `False` (`core/config.py`), so the bypass is now opt-in. This command runs with CWD
> `backend/`, and `Settings.Config.env_file = ".env"` is **CWD-relative**: there is no
> `backend/.env`, so `platform/control_plane/.env` is never read from here - and it is
> gitignored and sets neither variable anyway. The result is that every `require_role`-guarded
> route returns 401 "Missing authorization token", and the Vite frontend does not paper over
> it, because `frontend/src/auth/AuthContext.tsx` builds no `CognitoUserPool` unless
> `VITE_COGNITO_USER_POOL_ID` contains `_`, so it sends no bearer token in local dev. Every
> Govern page would read as a dead backend. `docker compose` is unaffected - it sets
> `USE_DEV_AUTH=true` explicitly. Both variables are passed because the bypass needs **two**
> doors open; `ENVIRONMENT` already defaults to `development`, so it is belt-and-braces
> against a shell that exports something else.

> **Corrected 2026-10-26: the old command could not start.** It was
> `python -m uvicorn src.main:app`. `src/main.py:14` does `from core.config import settings`
> — a bare top-level import — so `src.main` resolves, imports, and then dies on line 14 with
> `ModuleNotFoundError: No module named 'core'`. Verified with
> `venv312/Scripts/python.exe -c "import importlib.util as u; print(u.find_spec('core'))"`
> → `None`. The container gets this right a different way: `backend/Dockerfile` sets
> `ENV PYTHONPATH=/app/src` and runs `CMD ["uvicorn", "main:app", ...]` with no `src.`
> prefix. `backend/run_dev.sh` also works, because it exports `PYTHONPATH=src` before using
> the `src.main:app` string — the README copied the string and dropped the export.
> `--app-dir src` is an equivalent fix. **The same broken command also sits at
> `docs/ava-govern-iam-permissions.md:555` and `:731`** and needs the same change.

**Frontend:**
```bash
cd frontend
npm install
npm run dev
```

The dev server is Vite on **http://localhost:3000**, with `host: true` so it binds every
interface (without it, Node 17+ resolves `localhost` to `::1` and Vite listens on `[::1]`
only, which makes every IPv4 client see `ECONNREFUSED` and reads in the UI as a backend
outage). It proxies `/api` to `http://127.0.0.1:8000`.

**Two things can hold port 3000, and they serve different code.** Host Vite (`npm run dev`,
hot reload, live source) and the `frontend` container (`docker compose up`, nginx serving a
*host-built* `dist/`). Whichever binds first wins, so after a reboot you may be demoing the
other one. Check before you debug a "stale UI":

```bash
docker compose ps frontend     # is the container even up?
```

### Building the frontend image — `npm run build` first, always

The frontend `Dockerfile` only `COPY`s `dist/`. It does not build. So:

```bash
cd frontend && npm run build          # MANDATORY, on the host
cd .. && docker compose build frontend && docker compose up -d --force-recreate frontend
```

Skip the host build and nginx serves the previous bundle with no error anywhere.

### Changing the backend — rebuild, never restart

**The backend has no source volume mount** (only `~/.aws`, the LiteLLM config, and
`./backend/data`). A `docker compose restart backend` serves the old image:

```bash
docker compose build backend && docker compose up -d --force-recreate backend
```

Also note the compose file is **`docker-compose.yaml`, not `.yml`** — `-f docker-compose.yml`
does not resolve. Its inline comments are the best operational documentation in this repo;
read them before changing anything in it.

### Environment Variables

**Backend:**

> **Corrected 2026-12-08: the `AWS_REGION` below said `us-east-2` with no qualifier, which
> read as the control-plane region generally. It is not — it is the LOCAL-COMPOSE value.**
> This block documents the env vars of the **local** stack, which is why `us-east-2` is kept
> here: `docker-compose.yaml` defaults `AWS_REGION` to it and `docker-compose.override.yaml`
> pins it. **The DEPLOYED control plane reads `us-east-1`** — measured 2026-12-07 from the
> ECS service (cluster `ava-cp-dev-110193-cluster` → service `ava-cp-dev-110193-service` →
> task definition `ava-cp-dev-110193-task:28`, all 4 running tasks on that revision, setting
> `AWS_REGION=us-east-1` and `AWS_DEFAULT_REGION=us-east-1`); second-hand here and not
> independently re-verified. So local and deployed genuinely disagree about tier 1, and
> the same `fsi-control-plane-*` table names exist and are POPULATED in both regions with
> diverged contents — a wrong-region read here returns plausible, wrong rows, not an error.

```bash
# Two regions, deliberately. These answer different questions - see below.
AWS_REGION=us-east-2              # Control plane (tier 1): AVA's own DynamoDB tables +
                                  # infrastructure. THIS IS THE LOCAL-COMPOSE VALUE; the
                                  # deployed control plane is us-east-1 (see the note above).
GOVERN_AWS_REGION=us-east-1       # Governed fleet: the customer's Bedrock agents, AgentCore
                                  # runtimes, guardrails, and the CloudWatch metrics they emit

# Optional region overrides. Empty means AWS_REGION.
CONTROL_PLANE_TABLE_REGION=       # Relocates EVERY control-plane table at once

# Relocate ONE table: <TABLE_KEY>_TABLE_REGION, where <TABLE_KEY> is the settings
# prefix before _TABLE_NAME (GOVERN_OPERATIONS_TABLE_NAME -> GOVERN_OPERATIONS).
GUARDRAILS_TABLE_REGION=us-east-1 # The one override actually set in docker-compose.yaml.
                                  # CORRECTED 2026-12-08: this said "this table is declared
                                  # in the us-east-2 Terraform root but lives in us-east-1",
                                  # and both halves are now false. The environments/dev root
                                  # defaults to us-east-1 (variables.tf), and the table lives
                                  # in NO region - describe_table returned
                                  # ResourceNotFoundException in all twelve regions probed
                                  # (2026-12-07, second-hand here, not re-verified). So this
                                  # override points at a table nothing holds; it reads as an
                                  # empty table either way, and no region fixes that.
GOVERN_OPERATIONS_TABLE_REGION=
GOVERN_COMPLIANCE_TABLE_REGION=
FINOPS_SPEND_TABLE_REGION=

AWS_PROFILE=your-profile          # Optional: CLI profile name

# FOUR slashes. `sqlite:////app/...` is an ABSOLUTE path on the ./backend/data bind mount.
DATABASE_URL=sqlite:////app/data/control_plane.db
```

**Do not use the three-slash form.** `core/config.py:30-33` still defaults `DATABASE_URL`
to `sqlite:///./control_plane.db`, which is **relative**, so it lands at
`/app/control_plane.db` — inside the container's writable layer, with nothing protecting it.
`docker compose build backend && up -d --force-recreate backend` destroys that layer, and
that is the command this README and `CLAUDE.md` both tell you to run after *any* backend
edit, because there is no source mount. So the documented workflow silently discarded the
catalog on every backend change. Measured 2026-10-24 before the fix: ~1,700 rows across 17
populated catalog tables (68 use cases, 350 `catalog_version_history` rows, 342 technology
requirements, 286 data requirements). `docker-compose.yaml:193` now pins the four-slash
form. Three slashes would be relative again and would quietly reproduce the bug.

The version history is the part that does not come back —
`src/data/transformation_value_model/seed.json` can re-seed the catalog, but 350 rows of
accumulated edits are in no seed file.

> **This README used to print the three-slash value in this very block**, so anyone
> copy-pasting the "Environment Variables" section was handed the known-bad default.
> Corrected 2026-10-26. (Separately, `config.py` labels this field
> `description="PostgreSQL connection string"` on a sqlite default — a small code defect,
> not fixed here.)

**Why these are separate fields.** They used to be one, and the failure mode is
**silent**. An AWS API call against the wrong region does not raise - it succeeds and
returns that region's smaller or empty inventory. The Operations Hub reported a
**1-agent fleet instead of the real 36** under a Live badge, because it built its fleet
clients from the incidents table's region. Get `AWS_REGION` and `GOVERN_AWS_REGION`
backwards and you get a plausible-looking dashboard full of wrong numbers, not an error.

Resolution order for a table's home region, most specific first:

1. `<TABLE_KEY>_TABLE_REGION` - relocate one table
2. `CONTROL_PLANE_TABLE_REGION` - relocate every table at once
3. `AWS_REGION` - the control-plane region

Implemented by `region_config.table_region()` in `backend/src/core/region_config.py`.
Resolution is **configured, never discovered**: probing candidate regions for a matching
table name would silently pick one, and a control-plane table picked at random is a
split-brain write target.

Two control-plane tables resolve their region this way and are worth calling out:

| Table | Holds | Note |
|---|---|---|
| `fsi-control-plane-govern-operations` | Incidents, alerts, SLAs, changes | Renamed from `ava-operations-incidents`, which never existed in any region. Not aliased. |
| `fsi-control-plane-govern-compliance` | Control attestations and evidence | Previously hardcoded as `ava-govern-compliance` in us-east-1, which existed in NEITHER region - so every attestation lived in process memory and died on restart. |

**Pinned services are a third case.** botocore auto-pins `ce` (Cost Explorer),
`budgets`, `organizations`, and `iam` to a single endpoint, so the region passed to them
is ignored. `health` and `support` are NOT auto-pinned and a wrong region is a real
failure, so they need an explicit pin. Both cases go through
`region_config.resolve_service_region()`.

See `backend/src/core/config.py` for all configuration options.

#### The governed-fleet region is asked for, not defaulted

Because a wrong tier-2 region produces no error to read, the deployment path states it in
three places rather than leaving it to a default nobody sees:

| Where | What happens | If you skip it |
|---|---|---|
| `terraform plan/apply` | `var.govern_aws_region` has **no default**, so Terraform prompts. The prompt text is the variable's `description`. A `validation` block rejects a malformed region such as `us-east1`. | `-input=false` / CI fails, naming the variable. That is intentional: a pipeline that has not decided which region it governs should stop, not guess. |
| `scripts/deploy.sh local` | Prompts once when `GOVERN_AWS_REGION` is set neither in the shell nor in `.env`, writes the answer to `.env` (gitignored), then prints the resolved three tiers straight out of `docker compose config`. | Non-interactive stdin warns and continues, naming the region it fell back to. |
| Backend startup | `region_config.log_resolution()` logs all three tiers with each value marked STATED or INHERITED, and warns when the fleet region was never stated and nothing is persisted. | Nothing - it always runs. `docker compose logs backend \| grep REGION-TIER` reprints it. |

Pressing Enter at either prompt is still valid and means "the AI estate is in the
control-plane region", which is right for most single-region deployments. The point is that
it is now a decision rather than an omission. `terraform output region_resolution` reprints
the Terraform-side answer at any time.

Two regions that differ is not a warning sign by itself - the demo account runs its control
plane in `us-east-2` and its Bedrock estate in `us-east-1`, and must pass
`-var govern_aws_region=us-east-1 -var guardrails_table_region=us-east-1`.

#### Authentication: `ENVIRONMENT` decides whether the dev bypass is even offered

```bash
ENVIRONMENT=production            # Anything outside the dev set disables the auth bypass
USE_DEV_AUTH=false                # Ignored entirely unless ENVIRONMENT is a dev value
DEBUG=false
```

`USE_DEV_AUTH` is not a convenience flag. `core/dev_auth.py` never reads the credential it
is handed - it returns a hardcoded admin - so the flag *is* the authentication decision.

**Its Field default was `True` until 2026-10-28 and is now `False`.** That old default was
the real defect: the dangerous case was never "someone switched auth off", it was **"nobody
switched it on"**, and a working bypass is indistinguishable from working auth from the
outside. An unconfigured deployment now refuses an anonymous request
(`core/rbac.py` raises 401 "Missing authorization token") instead of promoting it to
`Role.ADMIN` off an `x-user-email` header default. `core/auth.py` also used to switch on
`USE_DEV_AUTH or DEBUG`, so `DEBUG=true` was a second door to the same room.

The flip has one cost, and it is the local-dev command in the Quick Start above: run
straight from `backend/` it now 401s every guarded route, because `Settings.Config.env_file`
is CWD-relative so `platform/control_plane/.env` is not read from there. Set the flag on the
command line - see that section for the exact invocation. `docker compose` is unaffected; it
sets `USE_DEV_AUTH=true` explicitly.

Both are now gated on `ENVIRONMENT`. The bypass is permitted only when `ENVIRONMENT` is
one of `development`, `dev`, `local`, `test` (case- and whitespace-insensitive). Anything
else - including an empty value, a typo, and dev-*looking* values such as `dev-2` or
`development-eu` - fails closed, and the resolution is logged either way:

```
docker compose logs backend | grep AUTH-GATE
```

| Deployment | `ENVIRONMENT` | Result |
|---|---|---|
| `docker-compose.yaml` | not set, so the `development` default applies | Bypass active, as before |
| `infrastructure/environments/dev` | not set either - this root defines its own `aws_ecs_task_definition.backend` rather than going through the ECS module, and only sets `USE_DEV_AUTH=true` | Bypass active, as before, but *because of the default*. If you add an explicit `ENVIRONMENT` to that task definition it must be a value from the dev set or the bypass stops. |
| `infrastructure/modules/ecs` (staging, production) | `var.environment` | Bypass refused unless `var.environment` happens to be a dev value; Cognito JWT validation is the only path |

Tests: `backend/tests/test_auth_gate.py`.

#### Outbound HTTP: `SAFE_FETCH_ALLOWED_PRIVATE_CIDRS`

```bash
# Empty by default. Comma-separated CIDRs, IPv4 or IPv6.
SAFE_FETCH_ALLOWED_PRIVATE_CIDRS=10.20.0.0/16,192.168.50.0/24
```

Every outbound fetch of a **caller-supplied** URL - an A2A agent card, an OIDC discovery
document, a ServiceNow or Salesforce instance - goes through `core/safe_fetch.py`, which
resolves the host, refuses any address that is not publicly routable, then connects to
that exact validated address so a second DNS answer cannot redirect the request
(rebinding). Cross-host redirects drop the `Authorization` header, which `urllib`'s
redirect handler does not do.

That correctly refuses a **legitimate** target too: an OIDC issuer or agent peer on a
private VPC or on-prem address. This setting is the supported way to permit those,
because the alternative operators reach for is patching the guard out. Entries relax only
the private, reserved, and CGNAT rules. **No entry can ever permit loopback, link-local,
multicast, or the unspecified address** - `0.0.0.0/0` does not unlock `169.254.169.254`,
and an IPv6 address is unwrapped before matching so a NAT64- or v4-mapped form of the
instance metadata endpoint cannot be smuggled past it either. A malformed entry is logged
and skipped rather than raised, so a typo cannot take down JWT verification.

Known limitation, deliberate: `HTTP_PROXY`/`HTTPS_PROXY` are **not** honoured on these
paths. Through a proxy the client never resolves the target, so there is no address to
validate and none to pin, and the guarantee could not be made. Nothing in this repo's
compose files, Terraform, or Dockerfiles sets those variables.

Tests: `backend/tests/test_safe_fetch.py`.

## Modules

AVA is organized into four pillars:

| Pillar | Purpose | Landing route | Key Modules |
|--------|---------|---|-------------|
| **Plan** | Strategy & prioritization | `/plan` | Use Cases, Business Cases, Maturity, Operating Model |
| **Build** | Development & deployment | **none — see below** | App Factory (`/applications`), Deployments (`/deployments`), Knowledge Bases (`/catalog`) |
| **Secure** | Safety & compliance | `/secure` (25 routes) | Guardrails, Policies, Service Approvals |
| **Govern** | Visibility & control | `/govern` (72 routes) | Command Center, Agent Registry, FinOps, Compliance |

> **The Build pillar has no landing route.** Measured 2026-10-26 against
> `frontend/src/App.tsx` (the only router in the tree, 164 `<Route path=` entries across 24
> top-level prefixes): `/plan`, `/secure` and `/govern` each have a landing component, and
> **`/build` has zero routes** — no `BuildLanding` component exists anywhere in
> `frontend/src`. Build's modules are mounted at unprefixed top-level paths instead. The
> four-row table implies a symmetry the router does not have, so do not send anyone to
> `/build`.

### Govern Module Highlights

The Govern module provides AI GRC (Governance, Risk, Compliance) capabilities:

**Core (See It / Govern It / Show It):**
- Command Center — Executive dashboard
- Agent Registry — Multi-cloud agent inventory
- Model Management — Model catalog, LLM monitoring patterns
- Cost & FinOps — AWS Cost Explorer, capacity management
- Compliance Center — **15** regulatory frameworks, **826** control rows across 110
  categories, assessed by **13** auto-detection probes. Live `GET
  /api/v1/govern/compliance/posture` on 2026-10-26 returned **50 assessed / 52
  auto-detected / 6 passing**. `bedrock-guardrails` (probe **1**) is a per-agent coverage
  join: it passes a control only when every fleet agent was readable and every one of them
  has a guardrail attached, and writes the measured shortfall otherwise.

  > **Corrected 2026-10-26, on every number.** This read "14 frameworks, 281 controls, 24
  > assessed, eight of the nine probes test existence, the ninth is `bedrock-guardrails`".
  > Measured from `backend/src/data/compliance_catalog.json` (`len(frameworks)`, and
  > controls summed over `framework["categories"][]["controls"]` — they nest one level
  > down): **15 / 826**. The live `/compliance/catalog` endpoint independently returns
  > `framework_count: 15, control_count: 826`, as do the backend loader, the parity test,
  > and `complianceCatalogSource.ts`. This README was the only artefact saying 14/281.
  >
  > "Eight of the nine probes test existence, not efficacy" was **stale and unflattering**:
  > `govern_compliance_service.py:1389-1427` describes that in the **past tense** as a
  > defect already remediated — all twenty affected controls were re-classified into
  > MEASURED (CloudTrail `GetTrailStatus.IsLogging` plus a Bedrock data-event selector; API
  > Gateway `throttlingRateLimit`/`webAclArn`; AI-namespace-filtered CloudWatch alarms;
  > `DescribeBudgetActionsForBudget`), HONEST EXISTENCE (Bedrock Agents inventory, AWS
  > Config), or DOWNGRADED with no PASS written at all (IAM, Secrets Manager). There are
  > also 13 probes, not 9. The stale `281` still survives at
  > `frontend/src/components/govern/GOVERN_DATA_QUALITY.md:167`.
- Audit & Incidents — CloudTrail integration

**Recent Additions:**
- **Capacity Management** — AWS Service Quotas monitoring for AI services
- **LLM Monitoring Patterns** — CloudWatch-based LLM quality monitoring
- **Path Jailing** — Block AI tool access to sensitive paths
- **Policy-Reality Drift** — Detect governance policy violations

See `frontend/src/components/govern/README.md` for full documentation.

## AWS Integration

AVA integrates with 20+ AWS services for live data:

| Service | Purpose |
|---------|---------|
| Bedrock | Models, Agents, Guardrails, Evaluations |
| CloudTrail | AI activity audit trail |
| CloudWatch | Metrics, logs, dashboards |
| Cost Explorer | Spend analysis and forecasting |
| AWS Config | Compliance rule status |
| Security Hub | Security findings |
| Service Quotas | Capacity limits |
| Glue | Data catalog |
| SageMaker | ML model inventory |
| IAM | Identity and access |

### IAM Permissions

See `docs/ava-govern-iam-permissions.md` for required IAM permissions, and
`infrastructure/iam/README.md` for per-compute-type wiring (ECS, EKS, EC2,
Lambda, App Runner).

`infrastructure/iam/ava-govern-role.yaml` is the **only** role definition in this
repo. The former `infra/cloudformation/ava-govern-iam.yaml` and
`infra/terraform/modules/ava-govern-iam/` were deleted: they granted far fewer actions, so
deploying them left the agent registry, AgentCore posture, model catalog, and compliance
surfaces `live: false`.

**Measured 2026-10-26: 243 action entries (241 distinct) across 50 distinct service
prefixes** — 221 entries outside the write policy, plus **22** under
`AVAGovernWriteActions`, which is gated on the `EnableWriteActions` parameter and
**defaults to `'false'`**. No wildcard actions: nothing equals `*` or ends in `:*`.
`s3:PutObject` is never granted (there is no `s3:Put*` action anywhere in the template).

Method: YAML-parsed with `!Sub`/`!Ref`/`!Equals` degraded to their payloads, then
`len(Statement[].Action)` summed over every `AWS::IAM::Policy` and
`AWS::IAM::ManagedPolicy`, counting a scalar `Action` as 1. No statement uses `NotAction`,
and `AVAGovernRole` has zero inline `Policies`, so nothing is missed. Per policy:
CostExplorer 13, Bedrock 34, CloudWatch 20, CloudTrail 10, IAMRead 9, SecurityServices 58,
ComplianceAudit 14, AgentCore 8, DataGovernance 30, OperationsPolicy 22, FinOpsExtended 3,
AVAGovernWriteActions 22.

Every read policy is itself condition-gated (`EnableBedrock`, `EnableCloudWatch`, ...). All
eight of those default to `'true'`, so 221 is the default-active count — but it is
parameter-dependent, not fixed.

> **Corrected 2026-10-26.** This said "168 = 162 read-only + 6 write, across 34 service
> prefixes". All three numbers were wrong; the write policy is **22** actions, not 6. The
> "88 actions" comparison is now **unverifiable** — both deleted artefacts are gone, so it
> cannot be recounted, and the 168 half of the comparison was wrong anyway.

**Deploy:**
```bash
aws cloudformation deploy \
  --template-file infrastructure/iam/ava-govern-role.yaml \
  --stack-name ava-govern-iam \
  --capabilities CAPABILITY_NAMED_IAM
```

Defaults are read-only. Two parameters are worth setting:

| Parameter | Default | Why |
|---|---|---|
| `EvaluationOutputBucketArns` | `''` | Scopes evaluation-output S3 reads to specific buckets. Left empty the statement covers every bucket **in this account** (never cross-account - `aws:ResourceAccount` is unconditional). Pass both `arn:aws:s3:::b` and `arn:aws:s3:::b/*` per bucket. |
| `EnableWriteActions` | `'false'` | Opt-in write policy, **22 actions — materially broader than guardrail testing**. As well as `bedrock:ApplyGuardrail` and CloudWatch metric/alarm/dashboard writes it grants **`iam:PutRolePolicy` and `iam:DeleteRolePolicy`** (a privilege-escalation primitive), `bedrock:UpdateGuardrail`, `bedrock:CreateGuardrailVersion`, `bedrock:TagResource`, `bedrock-agentcore:UpdatePolicy`, `bedrock-agentcore:TagResource`, `cloudwatch:DeleteAlarms`, `events:PutEvents`, four `logs:Create*`/`logs:Put*Delivery*` actions, three `states:*` execution actions, and `xray:UpdateTraceSegmentDestination`. **Read the policy before enabling it.** `s3:PutObject` is never granted. |

## API Documentation

Backend API docs available at (all three verified returning 200 on 2026-10-26):
- Swagger UI: http://127.0.0.1:8000/docs
- ReDoc: http://127.0.0.1:8000/redoc
- OpenAPI JSON: http://127.0.0.1:8000/openapi.json — **554 paths, ~1.5 MB.** It takes tens
  of seconds to generate; a short `curl` timeout returns `000` and looks like a dead
  backend. Allow 60s.

Prefer `127.0.0.1` over `localhost` throughout, for the IPv4/IPv6 resolution reason
documented in `frontend/vite.config.ts`.

### Readiness and liveness

| Path | Notes |
|---|---|
| `/ping` | **Async on purpose.** Cheap, touches no I/O, and is the ALB target-group probe. |
| `/health` | **SYNC** — does DB + S3 I/O, so it cannot answer while the 40-token anyio threadpool is saturated. |
| `/api/v1/health` | Also 200. Returns `{"status","timestamp","checks":{"database","s3"}}`. |
| `/health/threadpool` | `in_use` / `capacity` / `queue_depth` from `anyio.CapacityLimiter.statistics()`. |

> **`/api/v1/health` DOES exist.** `main.py:287-299` mounts `health_router` **twice on
> purpose**, unprefixed and under `API_PREFIX`, and the comment there explains why:
> "Prefix-only-once meant GET /api/v1/health returned 404, which reads as 'the backend is
> down' while the process is perfectly healthy." That was fixed in `a73954b2`
> (2026-09-14). **`docker-compose.yaml:14-16` still asserts the old 404 behaviour and is
> now wrong** — see the handoff note below. Measured 2026-10-26: `/api/v1/health` → 200,
> `/api/v1/ping` → 200, `/api/v1/health/threadpool` → 200, and a nonsense path under the
> same prefix → 404, so it is a real mount and not a catch-all.

**Diagnosing a dead-looking backend.** `/ping` 200 plus `/health` timeout means **busy, not
down**. Check `docker compose ps` before concluding an outage from one timed-out `curl`.

**The gateway is a separate story.** Its health path is `/health/liveliness`, **not**
`/health` (which connection-refuses and looks like a dead container), and `/v1/models`
returning **401 is correct** — it means auth is enforced. If the gateway is `Up` but every
path returns `000`, check `docker compose logs gateway`: it wedges on a Prisma
`Can't reach database server at postgres:5432` loop and stops logging while still holding
port 4000. Observed in exactly that state on 2026-10-26, last log line 3h45m stale. And if
startup fails with `rootfs_linux.go: lstat .//root/.aws: permission denied`, that is a
**stale container**, not a host permission problem — `restart` and even
`up -d --force-recreate` reuse it:

```bash
docker compose rm -sf gateway && docker compose up -d --no-deps gateway
```

A sick gateway also **aborts a plain `docker compose up` and takes the backend with it**,
so use `docker compose up -d --no-deps backend` when you only need the API.

## Development

### Code Style

- **Python**: Black, isort, ruff
- **TypeScript**: ESLint, Prettier
- **React**: Functional components, hooks
- **UI**: Tailwind CSS, Heroicons (via Icon component)

### Testing

```bash
# Backend - the interpreter is part of the gate. Do not use bare `pytest` or bare `python`.
cd backend
venv312/Scripts/python.exe -m pytest -q
```

> ### The interpreter IS the gate. There are FOUR on this machine.
>
> Measured 2026-10-26 (`which pytest`, `pytest --version`, `python --version`, and an
> `import hypothesis` probe per interpreter):
>
> | Command | Python | pytest | `hypothesis` installed? |
> |---|---|---|---|
> | `pytest` | 3.13.9 | 8.4.2 | **NO** |
> | `python -m pytest` | 3.14.0 | 9.0.1 | yes |
> | `venv312/Scripts/python.exe -m pytest` | **3.12.8** | **7.4.4** (the pinned version) | yes |
> | the container | 3.11-slim | — | yes |
>
> Only the third is correct. `requirements.txt` pins `pytest==7.4.4` and `pytest.ini`
> asserts it. The other two fail in ways that **read as success**:
>
> - **Bare `pytest`** resolves to an interpreter with no `hypothesis`, so it produces
>   collection errors rather than a gate — and this README's own next paragraph admits the
>   host needs `hypothesis`.
> - **Bare `python -m pytest`** is 3.14 / pytest 9, which emits **no summary count line at
>   all**. `grep -c passed` returns 0 over 2,590 lines of output, so any `tail` of the run
>   reads as a clean finish while failures scroll past above. It also carries its own user
>   site-packages with a different pydantic.
>
> A gate you cannot read is worse than no gate. The venv prints the real line. **Corrected
> 2026-10-26: this section used to say "plain `pytest` is the gate".**
>
> Latest reported run (by an agent on 2026-10-26, not independently re-run here):
> 4,705 passed / 8 skipped / 0 failed. Frontend: 53 files / 1,372 tests.

`backend/pytest.ini` supplies `testpaths = tests` and `pythonpath = src`, so the invocation
needs no extra flags. Before that file existed this command did not run zero tests, it exited with
`INTERNALERROR` — with no `testpaths` pytest recursed from the CWD, and in the container that
CWD (`/app`) also holds `applications/fsi_foundry`, whose `adapters/__init__.py` imports
`bedrock_agentcore`, a dependency deliberately not installed here.

**The *template* subsystem breakage this section used to document is fixed.** It was 25
failures and 4 collection errors across eight modules, and the whole family came from one
commit (`ac791af1`) that replaced the typed sub-models in `src/models/template.py` with bare
dicts while leaving four consumers — `BootstrapEngine`, `DocumentationGenerator`,
`TemplateValidator.validate_structure` and `PipelineService` — reading the typed API. It was
never only a test problem: `POST /api/v1/bootstrap` raised `AttributeError` on every
request. `backend/pytest.ini` carries the full diagnosis and what was deleted.

Nothing is ignored, so the whole suite is the gate. **Read the module names, not just the
count.** Modules are left un-ignored on purpose — a suppressed module reports as a green
suite, and a real runtime bug (`backend/Dockerfile` not copying `schemas/`, which broke
`TemplateValidator` in the deployed image) hid inside the old ignore list for exactly that
reason.

The host needs `sqlalchemy` and `hypothesis` installed. To run against the image instead
(no rebuild needed — `src/` and `tests/` are bind-mounted over it):

```bash
cd platform/control_plane
MSYS_NO_PATHCONV=1 docker compose run --rm --no-deps \
  -v "$PWD/backend/src:/app/src:ro" \
  -v "$PWD/backend/tests:/app/tests:ro" \
  -v "$PWD/backend/pytest.ini:/app/pytest.ini:ro" \
  --entrypoint sh backend -c 'cd /app && python -m pytest -q'
```

```bash
# Frontend
cd frontend
npm run test       # vitest --run
npm run typecheck  # tsc -p tsconfig.app.json --noEmit  <- the real type gate
npm run build      # vite build; bundles only
```

`npm run build` is **not** a type check. It is `vite build`, which transpiles through esbuild
and strips types without ever checking them, so it happily emits a bundle from code `tsc`
rejects. `npm run typecheck` is the gate. This is also why the frontend Dockerfile — which
only `COPY`s a host-built `dist/` — cannot catch a type error for you.

> **Never use `npx tsc --noEmit` here. It checks ZERO files and exits 0.** `tsconfig.json`
> is a solution-style file — `{"files": [], "references": [...]}` — so without `--build`
> there is nothing in the program. Verified 2026-10-26: `npx tsc --noEmit` exits 0
> instantly with no output, while `npm run typecheck` (`tsc -p tsconfig.app.json --noEmit`)
> runs the real program. Both exit 0 today, so the difference is invisible until something
> is actually broken — which is exactly when you need the gate to work.
>
> `tsc` is the gate and **ESLint is not**: `npm run lint` runs against a baseline that is
> dirty repo-wide, so its exit status carries no signal about your change.

### Adding New Features

1. **Backend route**: Add to `backend/src/api/routes/`
2. **Service**: Add to `backend/src/services/`
3. **API client**: Add types and functions to `frontend/src/api/client.ts`
4. **Component**: Add to appropriate module directory
5. **Route**: Register in `frontend/src/App.tsx`
6. **Documentation**: Update module README and `/docs` page

### Adding a New Template

A template is a directory under `templates/` (modular catalog) or
`applications/reference_implementations/` (reference implementations) holding a
`template.json`. Both locations load into the same catalog.

**What the manifest must contain** is `backend/schemas/template_metadata_schema.json`,
which is derived from the 32 templates that ship rather than the other way round — read
the field descriptions in it, they explain why each value set is what it is.
`id`, `name`, `description` and `version` are required; everything else is optional, and
an undeclared field is *unchecked*, not defaulted.

**What the directory must contain depends on what the template says it ships.** There is
no single required-directory list — there was one, it demanded `src/`, `iac/`,
`README.md`, `requirements.txt` and `Dockerfile` of everything, and it returned
`valid=false` for all 32 shipped templates. `TemplateValidator.validate_structure` now
reads the template's own `includes` and `tier`:

| Declared in `template.json` | Required on disk | Measured across the shipped catalog |
|---|---|---|
| *(always)* | `template.json` | 32 of 32 |
| *(always)* | `README.md` — **warning only**, not a failure | 30 of 32 |
| `includes.infra: true` | an IaC directory: `iac/` or `infrastructure/` | 17 of 17 |
| `includes.agent_code: true` | `src/`, or a directory named in `frameworks[].path` | 14 of 14 |
| `includes.ui: true` | nothing — reported **unchecked** | 1 declaring template, no convention |
| `includes.tests: true` | nothing — reported **unchecked** | `agent-test-harness` declares it and ships no `tests/` |
| `tier: starter` | `Dockerfile` | 8 of 8 |
| `tier: code` | nothing | 2 of 6 have a Dockerfile |
| `tier: infrastructure` | nothing | 0 of 9 have a Dockerfile |
| `includes` or `tier` absent | nothing — reported **unchecked** | all 9 reference implementations |
| every `frameworks[].path` and `deployment_patterns[].path` | the path must resolve | — |

Notes that have cost time before:

- **`requirements.txt` is not required and never was satisfied.** No shipped template has
  one. Python dependencies live in `pyproject.toml`, present in exactly the 15 templates
  that ship `src/`.
- **An undeclared kind yields `unchecked`, not a pass.** `POST /api/v1/templates/{id}/validate`
  returns `{valid, errors, warnings, unchecked}` — three buckets. A requirement that was
  never evaluated must not look like one that passed.
- **Paths in the manifest are relative and POSIX-separated.** `src\strands`, `/etc/passwd`,
  `C:\Windows`, `../../secrets` and `""` are all rejected; see the `relative_path`
  definition in the schema. A path becomes a ZIP entry name on the delivery path, where a
  backslash silently matches nothing on Windows.
- **Don't declare a framework an infrastructure-only template doesn't have.**
  `foundation-stack` and `llm-gateway` each declared
  `frameworks[0].path = "src/infrastructure"` against a directory that does not exist,
  while also declaring `includes.agent_code: false` and `frameworks_list: []`. The entries
  were removed: besides failing validation they made `?framework=infrastructure` return
  them and published "infrastructure" as an agent framework in `/templates/stats`.

Verify a template locally:

```bash
cd backend && venv312/Scripts/python.exe -m src.cli.validate_template <path-to-template> --verbose
# or run the whole-catalog gates
venv312/Scripts/python.exe -m pytest tests/test_shipped_templates_match_their_schema.py \
                                    tests/test_shipped_templates_pass_structure_validation.py -q
```

Both gates assert the *measured* value sets as equalities, so adding a template with a new
`tier`, `category`, `iac_options` or `frameworks_list` value fails them on purpose: widen
the schema deliberately rather than discover six months later that the validate endpoint
has been rejecting it.

## Deployment

### Prerequisites still outstanding (as of 2026-10-26)

Two items are open and a deployer should know before trusting what is on the wire:

1. **The backend container needs rebuilding.** There is no source mount, so recent response
   fields are not served until `docker compose build backend && docker compose up -d
   --force-recreate backend` runs. Frontend fallbacks hold each surface on the correct arm
   meanwhile, so the UI looks right while the API is behind.
2. **`backend/migrations/003_presign_expiry_nullable.sql` has not been applied.** A
   `NOT NULL` column is what forced a fabricated 7-day presigned-URL expiry; until the
   migration lands, that column cannot hold the honest "unknown".

### Before every commit: secret scanning is BLOCKING

```bash
scripts/scan-staged-secrets.sh && git commit -m "..."
```

Chaining with `&&` is the point — the script exits non-zero on any finding, which actually
stops the commit. Also `--worktree` (every **tracked** file) and `--self-test` (proves the
scanner still catches planted leaks *and* still tolerates documentation placeholders; run
it after touching any pattern, because a scanner that silently passes is worse than none).

Known gaps, so you do not over-trust a clean run:

- **`--worktree` does not cover untracked files.** Scan them via a temporary
  `GIT_INDEX_FILE` plus `read-tree HEAD` so a busy index stays clean.
- **The `aws-account-id-12-digit` rule cannot match an account id inside a hyphenated or
  dotted resource name** — `-` and `.` are both in its boundary exclusion class, so an S3
  bucket name or an ECR registry URI carrying a live account id passes. Measured
  2026-10-26; full detail and a proposed pattern in
  `docs/agentcore-artifact-retention-fix.md`.

Never quote a secret you are removing — describe the shape (`nnn-nn-nnnn`), never the
value, and that applies to commit messages too. Use `123456789012` for account ids and
RFC 2606 domains for hostnames.

### ECS Fargate

Deploy `infrastructure/iam/ava-govern-role.yaml` with `ComputeType=ecs` to create
the task role, then deploy via ECS. See `infrastructure/iam/README.md` for the
task-definition wiring. (There is no Terraform module; it was deleted as an
incomplete duplicate.)

### Lambda

Attach the IAM policy to your Lambda execution role.

See `infrastructure/README.md` for detailed deployment instructions, and
`infrastructure/iam/README.md` for wiring the Govern role to your compute type.

## Documentation

- **In-app docs**: Navigate to `/docs` in the UI
- **Govern module**: `frontend/src/components/govern/README.md`
- **IAM permissions**: `docs/ava-govern-iam-permissions.md`
- **Infrastructure**: `infrastructure/README.md`
- **Govern IAM role**: `infrastructure/iam/README.md`

## License

Proprietary - AWS Professional Services

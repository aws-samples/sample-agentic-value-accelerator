# Deployment Guide

Two commands: a preflight check, then one deploy script that provisions the CDK
infrastructure, all six AgentCore runtimes, and the protected MCP gateway, and
wires them together from deployment outputs.

```bash
./scripts/preflight.sh     # tools, credentials, bootstrap, Bedrock model access
./scripts/deploy.sh        # everything, auto-wired
```

Region and profile come from your environment (region defaults to `us-west-2`):

```bash
REGION=us-west-2 AWS_PROFILE=myprofile ./scripts/deploy.sh
```

See [README.md](README.md) for what the platform evaluates and how to verify a
deployment.

## About dependency pinning

Application dependencies are installed from lockfiles: `package-lock.json` for
the CDK app and the dashboard (installed with `npm ci`), and a fully pinned
`requirements.lock` for the evaluation runner image. Container base images are
pinned by **tag** (`python:3.13.14-slim`), not by digest, so a retagged upstream
image changes the base. Some build inputs are **not** pinned: the Debian packages
installed with `apt-get` (including Node.js from NodeSource) and one global npm
package, `@aws-sdk/client-bedrock-runtime`, which installs at its latest version.
The promptfoo CLI and the CPU-only torch wheel are pinned. Treat builds as
reproducible for application code, not bit-identical.

## Prerequisites

`preflight.sh` reports everything missing before exiting non-zero:

- **AWS credentials** (a profile or environment credentials).
- **CLIs on PATH:** `aws`, `node`, `npm`, `python3`, and `agentcore`. It checks
  **presence, not versions** — see the README for the versions this sample was
  validated against. A global `cdk` is optional (deploys use `npx cdk` from
  `cdk/`), and a missing one is a warning, not a failure.
- **CDK bootstrap** in your deploy region **and** `us-east-1` (the CloudFront WAF
  must live there): `npx cdk bootstrap aws://<account>/<region>` for each.
- **Bedrock model access** in the deploy region for:
  - `us.amazon.nova-pro-v1:0` (system under test, Phases 1–5)
  - `us.amazon.nova-lite-v1:0` (Phase 5 specialists)
  - `us.anthropic.claude-sonnet-4-5-20250929-v1:0` (LLM judge)
  - `amazon.titan-embed-text-v2:0` (embeddings)

  Preflight does not infer this from configuration: it makes **four real Bedrock
  calls** (three tiny `Converse` calls capped at 5 output tokens, one
  `InvokeModel` embedding). That incurs a small usage charge, and it is the only
  way to catch the most common silent failure, which otherwise surfaces as
  `AccessDeniedException` after a long deploy. Nova and Claude need the `us.`
  cross-region inference profiles.
- **No local Docker** — container images build in CodeBuild.

## What gets deployed

**CDK — 8 stacks**, all in your region except the WAF:

1. `ai-eval-fsi-network` — VPC, subnets, VPC endpoints
2. `ai-eval-fsi-storage` — 5 DynamoDB tables + S3 datasets bucket
3. `ai-eval-fsi-auth` — Cognito user pool + 6 Phase 7 personas (permanent
   passwords set by a custom resource; shared password in Secrets Manager
   `ai-eval-fsi/cognito/demo-password`)
4. `ai-eval-fsi-guardrail` — Bedrock Guardrail (PII, topics, content)
5. `ai-eval-fsi-observability` — Langfuse (ECS Fargate + RDS) + CloudFront
6. `ai-eval-fsi-api` — FastAPI Lambda + HTTP API
7. `ai-eval-fsi-waf` — CloudFront WAF IP allowlist (**us-east-1**)
8. `ai-eval-fsi-dashboard` — S3 + CloudFront React SPA, serving `/api` same-origin

Seeded automatically by custom resources: **7 phase datasets**, **5
agent-registry records**, Langfuse headless init (org `fsi-org`, project
`fsi-eval`, admin user, API keys in Secrets Manager), and the managed prompt
`fsi-trade-ops-agent`.

**AgentCore — six runtimes**, each built in CodeBuild and deployed with
`agentcore deploy`:

| Runtime | Package | Role |
|---|---|---|
| Trade-operations agent | `agents/aievalagent-fsi` | Phase 4 system under test |
| Evaluation runner | `agents/aievaldemorunner-fsi` | runs all seven phases |
| Risk MCP server | `agents/aievalriskmcp-fsi` | FastMCP tool server, no LLM |
| Equities specialist | `agents/fsi-equities-agent` | Phase 5 specialist |
| Fixed Income specialist | `agents/fsi-fi-agent` | Phase 5 specialist |
| Routing orchestrator | `agents/fsi-orchestrator` | Phase 5 router |

**AgentCore — exactly one gateway:** the protected MCP gateway for the Risk
tools, created by `scripts/setup-phase7.sh` with a Cognito `CUSTOM_JWT`
authorizer and a Cedar policy engine attached in **ENFORCE** mode. Cedar permits
`cro`, `manager`, and `analyst` to call `calculate_var_tool` and
`run_stress_test_tool`; traders have no permit and are denied by default.

There is **no HTTP pass-through gateway**. The orchestrator invokes the Equities
and Fixed Income specialists **directly** through the IAM-signed AgentCore
Runtime API (`bedrock-agentcore:InvokeAgentRuntime`), granted by an
`InvokeSpecialistRuntimes` inline policy that `deploy.sh` attaches to the
orchestrator's execution role, scoped to exactly those two runtime ARNs and their
path children. The Risk path stays MCP/Cedar-only.

## What `deploy.sh` does

1. Snapshots the twelve tracked `agentcore.json` / `aws-targets.json` files and
   restores them on exit, so a deploy never leaves account-specific values in the
   working tree.
2. `npx cdk deploy --all` (auto-detects your public IPv4 for the WAF allowlist),
   writing outputs to `.deploy-outputs.json`.
3. Reads the values the agents need from those outputs: guardrail id, datasets
   bucket, Langfuse URL, Cognito client id, demo-password and client-secret ARNs.
4. Deploys the **Risk MCP server** and reads back its runtime ARN.
5. Runs `setup-phase7.sh`: gateway IAM role, Cedar policy engine (ENFORCE), the
   MCP gateway (CUSTOM_JWT), the `fsi-risk` target, and the six per-tool Cedar
   policies. Writes `.phase7-outputs.json` with the gateway URL. Idempotent —
   existing resources are matched by name and reused.
6. Stages the shared `agent_under_test` and `langfuse_otel` packages into each
   container build context (a Dockerfile cannot `COPY` outside its context).
7. Deploys the **trade-operations agent**, then the **Equities** and **Fixed
   Income** specialists, then the **orchestrator** (order matters: the
   orchestrator receives the specialist ARNs as env vars). Each gets a
   `LangfuseTelemetryAccess` grant so it can read the Langfuse keys at runtime;
   the orchestrator also gets `InvokeSpecialistRuntimes`.
8. Deploys the **evaluation runner** and attaches `EvalRunnerDataAccess`
   (DynamoDB eval tables, datasets bucket read, `bedrock:ApplyGuardrail`,
   `GetSecretValue` on the Langfuse/demo-password/client-secret ARNs, and
   `InvokeAgentRuntime` within this account and region).
9. Publishes runtime ARNs and the gateway URL/target onto the `agent-registry`
   records. An empty `arn` means "not deployed", and Phases 4/5 report that
   rather than assuming.
10. Re-deploys the API stack with `-c demorunnerArn=<runner ARN>` so
    `POST /api/pipeline/invoke` is enabled.

A first full deployment takes roughly an hour; six container images are built in
CodeBuild and the runner image is the largest. There is no skip-existing fast
path — a rerun re-executes all six deployments.

Infrastructure only, skipping runtimes and the gateway:

```bash
./scripts/deploy.sh --infra-only
```

## After deploy

Open the **Dashboard** URL printed at the end and run an evaluation from **Live
Pipeline**, or invoke the runner directly:

```bash
RUNNER_ARN=$(aws bedrock-agentcore-control list-agent-runtimes --region "$REGION" \
  --query "agentRuntimes[?starts_with(agentRuntimeName,'aievaldemorunner')].agentRuntimeArn | [0]" \
  --output text)

aws bedrock-agentcore invoke-agent-runtime \
  --agent-runtime-arn "$RUNNER_ARN" \
  --runtime-session-id "run-$(date +%Y%m%d%H%M%S)-aaaaaaaaaaaaaaaaaaaa" \
  --payload '{"model":"us.amazon.nova-pro-v1:0"}' \
  --region "$REGION" --cli-read-timeout 1800 /dev/stdout
```

Use the AWS CLI rather than `agentcore invoke` unless you deployed to `us-west-2`.
This script writes real values into each `agentcore/aws-targets.json` to deploy and
restores the committed placeholder on exit, so the repository is never left holding
your account id — and that placeholder names `us-west-2`. After a deploy to any
other region the agentcore CLI builds a us-west-2 endpoint for a runtime that lives
elsewhere and fails with `Agent with agentId ... not found`. Passing `--region` to
`agentcore` also works.

### Observability

**Langfuse** holds per-run LLM traces, tokens, cost, and judge scores; each run
in the dashboard links to its trace. Sign in at the Langfuse URL as
`admin@fsi-eval.local`. The password lives in its **own** secret,
`ai-eval-fsi/langfuse/admin-password`, whose value is the whole secret string:

```bash
aws secretsmanager get-secret-value \
  --secret-id ai-eval-fsi/langfuse/admin-password \
  --region <region> --query SecretString --output text
```

`ai-eval-fsi/langfuse/init-keys` is a different secret: it holds the Langfuse
**project API keys** (`publicKey` / `secretKey`) that the runner and the agents
use to send traces. It is **not** the admin login. The remaining `langfuse/*`
secrets are infrastructure: `db-credentials` is the RDS master password, `salt`
hashes stored API keys, and `nextauth-secret` signs session JWTs.

`AUTH_DISABLE_SIGNUP=true`, so the admin account is the only one, and it is the
sole member of org `fsi-org` / project `fsi-eval` — any other identity sees "You
do not have access to this trace".

**CloudWatch GenAI Observability** receives AgentCore traces automatically.

> All seven phases run out of the box. Phase 7 mints a real Cognito ID token per
> persona and calls the Risk tools through the gateway, observing the live Cedar
> decision. If that layer is unavailable the runner skips the phase rather than
> failing the run — and a skipped phase is not a pass.

## Access and privacy

- **Dashboard and API are private by default.** A WAF WebACL (default **block**)
  allows only the public IPv4 address detected at deploy time; everything else
  gets HTTP 403. The WebACL is in us-east-1 because its scope is CLOUDFRONT.
- **The API is reachable only through CloudFront.** CloudFront injects a secret
  `X-Origin-Verify` header on origin requests and the Lambda requires it, so the
  public `execute-api` endpoint cannot be used to bypass the WAF — including the
  Bedrock-spending `POST /api/pipeline/invoke`. The check **fails closed**: if
  the secret cannot be loaded the API returns 503. It protects application
  routes; `/api/health`, `/health`, and `OPTIONS` requests are deliberately
  **exempt**, so a health probe or a CORS preflight is not origin-gated.
- **CORS is same-origin.** The dashboard calls the API under the same CloudFront
  domain, so no wildcard CORS exists at API Gateway or in the Lambda. A
  separately hosted dashboard can be allowed with the API's
  `CORS_ALLOWED_ORIGINS` env var. CORS limits browsers, not scripts.
- This is network/origin gating, not per-user login. For anything shared, add a
  Cognito JWT authorizer on the HTTP API. The Cognito personas exist for Phase 7
  only; they do not sign anyone into the dashboard.
- **Langfuse** has its own CloudFront distribution, intentionally not
  IP-allowlisted (agents post traces from AWS egress IPs that are not known in
  advance); Langfuse enforces login and self-signup is disabled. Its ALB is
  **internet-facing but security-group-restricted** to CloudFront's
  `com.amazonaws.global.cloudfront.origin-facing` managed prefix list on port 80,
  because CloudFront cannot reach an internal ALB. The CloudFront-to-ALB hop is
  therefore **HTTP in this sample** — Langfuse credentials and prompt/response
  payloads cross that leg unencrypted inside AWS's network. Closing it needs
  HTTPS on the listener, which needs an ACM certificate and a domain you own.
- **promptfoo runs as a CLI inside the runner.** Nothing is hosted and nothing is
  uploaded: `sharing` is never configured and `--share` is never passed, because
  promptfoo's default share target is its hosted cloud and an evaluation carries
  prompts and model responses.

### WAF recovery

All commands below run from `cdk/` using the local CLI.

- **Your IP changed?** Re-run `deploy.sh` (it re-detects), or deploy the WAF
  stack with explicit CIDRs. The allowlist in the template is the **full desired
  state**, so a WAF deploy replaces whatever is in the IP set — pass every CIDR
  you want to keep, and treat `aws wafv2 update-ip-set` edits as temporary.

  ```bash
  cd cdk
  npx cdk deploy ai-eval-fsi-waf --exclusively \
    -c allowedIp=$(curl -s https://checkip.amazonaws.com)/32
  ```

- **403 even though your IPv4 address is allowed?** You are probably arriving
  over IPv6. A WAFv2 IP set covers one address family, CloudFront answers on
  both, and an IPv6 client is matched only against the IPv6 rule — with no such
  rule it hits the default `block`. IPv6 is opt-in and empty by default because a
  host's IPv6 prefix often is not the one its browser egresses from; synth warns
  whenever the allowlist ends up IPv4-only.

  ```bash
  cd cdk
  npx cdk deploy ai-eval-fsi-waf --exclusively \
    -c allowedIp=$(curl -s https://checkip.amazonaws.com)/32 \
    -c allowedIpv6=$(curl -s https://ipv6.icanhazip.com)/64
  ```

- **Public on purpose:** `-c allowedIp=0.0.0.0/0`. An IP allowlist is not
  authentication; add real per-user auth first. WAF adds roughly \$5/month per
  WebACL.

## Cleanup

```bash
./scripts/destroy.sh                 # asks you to type "destroy"
./scripts/destroy.sh -y              # skip the typed confirmation
./scripts/destroy.sh --phase7-only   # gateways, Cedar, and gateway IAM role only
```

`--phase7-only` stops after the gateway/Cedar stage and leaves all six runtimes
and the eight CDK stacks in place. `-y` skips only the confirmation prompt; it
changes nothing about scope.

`cdk destroy` alone is not enough, because the gateways, Cedar resources, the
gateway role, and the runtime stacks are not owned by the main CDK app. Order:

1. **Gateways and Cedar first.** Deletes the protected MCP gateway
   `ai-eval-fsi-gateway` **and** any legacy `ai-eval-fsi-http-gateway` left over
   from an earlier revision, then the Cedar policies and policy engine, then the
   `ai-eval-fsi-gateway-role` IAM role (inline policies and attachments first).
   Two sharp edges here: a gateway cannot be deleted while it has targets and a
   policy engine cannot be deleted while it holds policies, and both child
   deletions are asynchronous — so the script deletes children and polls until
   they drain (up to 300s each) before deleting the parent. The two APIs also
   disagree on response shape (`list-gateways` returns `items`,
   `list-policy-engines` returns `policyEngines`), and the engine name is
   underscored (`ai_eval_fsi_policy_engine`) because `CreatePolicyEngine` rejects
   hyphens — querying the wrong key or name finds nothing and skips silently.
2. **All six AgentCore runtimes.** The `agentcore` CLI has no `destroy` verb, so
   each runtime is removed by deleting its `AgentCore-<name>-default`
   CloudFormation stack. That fails while the runtime's ECR repository still
   holds images, so images are deleted in batches of 100 first, the stacks are
   deleted and waited on, and any leftover repositories are removed after.
3. **The eight CDK stacks** via `npx cdk destroy --all --force` (this includes
   the WAF stack in us-east-1).

Failure handling worth knowing before you rely on the exit code:

- Failures are **aggregated**, not fatal on first error, and the script exits
  **non-zero** on any partial cleanup.
- **Local state is retained on failure.** A runtime's `agentcore/.cli` directory
  and staged shared copies are removed only when that runtime's remote cleanup
  succeeded; `.phase7-outputs.json` and `.deploy-outputs.json` survive a failed
  run so you can diagnose and retry.
- **CDK teardown is skipped entirely** if the gateway/Cedar or runtime stages
  failed, so a partial teardown does not destroy the shared data, auth, and
  observability stacks you still need for diagnosis.
- It does **not** force-delete secrets. Normal Secrets Manager recovery-window
  behavior applies, and a secret still in its window blocks recreating one of the
  same name on a later deploy. To check and purge (`${REGION}` is your deploy
  region):

  ```bash
  aws secretsmanager list-secrets --region "${REGION}" --include-planned-deletion \
    --query 'SecretList[?starts_with(Name,`ai-eval-fsi`)].[Name,DeletedDate]' --output table

  aws secretsmanager delete-secret --secret-id <name> \
    --force-delete-without-recovery --region "${REGION}"
  ```

Verify teardown in **both** regions — the WAF stack is in us-east-1 while
everything else is in `${REGION}`:

```bash
aws cloudformation list-stacks --region "${REGION}" \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE \
  --query 'StackSummaries[?starts_with(StackName,`ai-eval-fsi`) || starts_with(StackName,`AgentCore-`)].StackName'

aws cloudformation list-stacks --region us-east-1 \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE \
  --query 'StackSummaries[?starts_with(StackName,`ai-eval-fsi`)].StackName'
```

Recreating the gateway changes its URL. The runner and the orchestrator receive
`MCP_GATEWAY_URL` as a container env var at deploy time, so rebuilding **only**
Phase 7 leaves them pointing at the old gateway and Phase 7 fails. A full
`deploy.sh` sequences this correctly; if you rebuild Phase 7 alone, update both
runtimes' environments and the `fsi-risk-mcp-server` registry record.

## Troubleshooting

| Issue | Fix |
|-------|-----|
| Preflight fails on Bedrock access | Enable model access for all four model ids above in the Bedrock console for your deploy region |
| `cdk bootstrap` needed | `npx cdk bootstrap aws://<account>/<region>` for your region **and** us-east-1 |
| Synth fails with "No AWS region configured" | Set `AWS_REGION`/`REGION` or a profile region; there is deliberately no default |
| Runner or agent fails on a model id | Nova/Claude need the `us.` cross-region inference profiles; the runner normalizes bare ids automatically |
| `create-gateway` denied during Phase 7 setup | IAM propagation; the script already retries 10× with backoff. If it still fails, confirm the gateway role has `GetPolicyEngine`, `AuthorizeAction`, and `PartiallyAuthorizeActions` |
| Gateway target stuck in `CREATE_UNSUCCESSFUL` | Target sync runs `tools/list` against the Risk runtime — check that runtime is healthy, then re-run `setup-phase7.sh` |
| Dashboard returns HTTP 403 | Your address is not on the WAF allowlist, or you are arriving over IPv6 — see [WAF recovery](#waf-recovery) |
| Dashboard loads but panels are empty | Hard-refresh (Cmd+Shift+R). The API sends `Cache-Control: no-store`, so this is almost always stale browser cache |
| `/api/pipeline/invoke` returns 503 | `DEMORUNNER_ARN` is unset — the final API re-deploy did not run; re-run `deploy.sh`, or deploy the api stack with `-c demorunnerArn=<runner ARN>` |
| API returns 503 "origin verification unavailable" | The Lambda cannot read the origin-verify secret (throttling or a revoked grant); it fails closed by design — check the Lambda's Secrets Manager permissions |
| Langfuse login rejected | The password is the whole value of `ai-eval-fsi/langfuse/admin-password`, not a field of `init-keys` |
| Langfuse "You do not have access to this trace" | Sign in as `admin@fsi-eval.local`; only that account belongs to the seeded project and self-signup is disabled |
| Langfuse password stopped working after a redeploy | A teardown-and-redeploy regenerates `admin-password` and changes the CloudFront hostname — re-read both from the new outputs rather than reusing a bookmark |
| Langfuse loads but shows no traces | Traces live in the Langfuse RDS instance, destroyed with the observability stack; after a redeploy only new runs appear |
| Phase 4 or 5 reports a fallback instead of deployed-agent telemetry | The registry `arn` is empty or the agent emitted no spans — confirm `deploy.sh` published the ARNs and that each agent has `LangfuseTelemetryAccess` |
| Dashboard/API bundling fails during `cdk deploy` | `npm` and `python3`/`pip` must be on PATH; CDK bundles without Docker |
| `destroy.sh` exits non-zero and CDK stacks remain | Intentional: prerequisite cleanup failed, so CDK teardown was skipped and local state kept. Fix the warnings and re-run |

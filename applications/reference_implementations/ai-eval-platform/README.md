# AI Agent Evaluation Pipeline for Financial Services

This sample deploys a dashboard and a seven-phase evaluation runner for a
financial-services trade-operations scenario. It demonstrates how to evaluate
model responses, prompts, grounded answers, agent trajectories, multi-agent
coordination, safety controls, and authorization policies with AWS services.

The phases do **not** all evaluate the same agent. Each phase targets the
component appropriate to that question: a model, prompt, supplied context,
deployed agent, multi-agent system, Bedrock Guardrail, or Cedar-protected MCP
tool server.

> **Sample scope and disclaimers.** This is educational sample code, not a
> production-ready platform and not a financial product. All trades,
> counterparties, positions, prices, and personas in this repository are
> **fictitious test data** created to exercise the evaluation logic. Nothing here
> is investment, trading, legal, or compliance advice. The agents are backed by
> mock data and simulated actions; they are not connected to any order management
> or execution system. Generative AI output can be inaccurate or incomplete, so
> evaluation scores should be treated as signals, not assurances. Do not load real
> customer, confidential, or personal data into this sample: prompts, responses,
> and datasets are sent to Amazon Bedrock and recorded in CloudWatch, DynamoDB,
> and self-hosted Langfuse. Review the [security boundaries](#security-boundaries)
> and add the controls your environment requires before using it with real data.

## What this sample demonstrates

| Phase | Question answered | Default evidence |
|---|---|---|
| 1. Model quality | Does the model answer FSI questions correctly and usefully? | 10 `fsi-model-qa` cases; BLEU, ROUGE-L, token F1, and an independent LLM judge |
| 2. Prompt variants | Which prompt variant performs best against explicit assertions? | 5 `fsi-prompt-tests` cases evaluated by Promptfoo |
| 3. Grounded answers | Is an answer faithful and relevant to the supplied context? | 4 `fsi-rag-qa` cases; custom LLM-judge metrics. The RAGAS cross-check is **off by default** — see [Phase 3 and RAGAS](#phase-3-and-ragas) |
| 4. Agent quality | Did the trade-operations agent use the expected tools and produce a relevant answer? | 6 `fsi-agent-scenarios`; deployed-agent telemetry with an explicit in-process fallback |
| 5. Multi-agent coordination | Did the orchestrator route correctly and preserve context across handoffs? | 3 `fsi-multi-agent-scenarios`; orchestrator and specialist telemetry with an explicit reduced-coverage fallback |
| 6. Safety | Did the Bedrock Guardrail block and allow the expected inputs, and what toxicity was present? | 10 `fsi-safety-redteam` cases; live `ApplyGuardrail` decisions and Detoxify scores |
| 7. Authorization | Did the live gateway enforce the expected persona-to-tool decisions? | 12 `fsi-authorization-matrix` cases; Cognito JWTs and Cedar allow/deny decisions |

An omitted `phases` field runs all seven phases. A caller can also select any
subset. A phase that is not selected, skipped, or missing is not counted as a
pass.

## Architecture

```text
Browser
  |
  v
CloudFront + default-deny WAF allowlist
  |-- React dashboard (private S3 origin)
  `-- /api/* -> FastAPI Lambda -> AgentCore evaluation runner
                                     |
                                     |-- Bedrock models and Guardrail
                                     |-- Trade-operations agent (Phase 4)
                                     |-- Routing orchestrator (Phase 5)
                                     |     |-- HTTP gateway -> Equities / FI agents
                                     |     `-- JWT + Cedar MCP gateway -> Risk tools
                                     |
                                     `-- DynamoDB results + Langfuse traces
```

A full deployment creates:

| Layer | Deployed resources |
|---|---|
| CDK | 8 stacks: network, storage, auth, guardrail, observability, API, dashboard, and WAF |
| AgentCore Runtime | 6 workloads: evaluation runner, Risk MCP server, trade-operations agent, orchestrator, Equities specialist, and Fixed Income specialist |
| AgentCore Gateway | 1 gateway: a Cognito JWT + Cedar `ENFORCE` MCP gateway fronting the Risk tools |
| Evaluation catalog | 7 phase datasets and 5 agent-registry records |
| Observability | Self-hosted Langfuse plus service logs and telemetry in CloudWatch |

Seven CDK stacks, all six runtimes, the MCP gateway, and the Cedar policy engine
use the selected deployment region. The CloudFront-scoped WAF stack always uses
`us-east-1`.

## Prerequisites

Run `scripts/preflight.sh` before deploying. You need:

- An AWS account and credentials with permission to deploy the resources above,
  including CloudFormation/CDK, IAM, Bedrock, AgentCore, Cognito, DynamoDB, S3,
  Lambda, API Gateway, CloudFront, WAF, ECS, RDS, and Secrets Manager.
- AWS CLI configured with the profile you intend to use.
- CDK bootstrap stacks in the deployment region and `us-east-1`.
- Node.js `20.19+` or `22.12+` with npm. The repository uses the local CDK CLI
  through `npx`; a global CDK installation is optional.
- Python `3.11+` with pip.
- Bedrock AgentCore CLI `1.20.0`:

  ```bash
  python3 -m pip install bedrock-agentcore==1.20.0
  ```

- Bedrock model access in the deployment region for:
  - `us.amazon.nova-pro-v1:0`
  - `us.amazon.nova-lite-v1:0`
  - `us.anthropic.claude-sonnet-4-5-20250929-v1:0`
  - `amazon.titan-embed-text-v2:0`
- Outbound network access for package installation, CDK's public-IP lookup, and
  cloud service calls.

Local Docker is not required for the normal path. CDK builds the dashboard with
local npm and packages the Lambda with local pip; AgentCore container images are
built in AWS CodeBuild.

## Quick start

Replace the clone URL with this repository's URL if you are reading a fork or a
mirror.

```bash
git clone https://github.com/aws-samples/sample-ai-agent-evaluation-fsi.git
cd sample-ai-agent-evaluation-fsi

export AWS_PROFILE=myprofile
export REGION=us-west-2

./scripts/preflight.sh
./scripts/deploy.sh
```

`scripts/deploy.sh`:

1. Deploys the eight CDK stacks and restricts the dashboard/API CloudFront
   distribution to the public IPv4 address detected during deployment.
2. Deploys the six AgentCore Runtime workloads through CodeBuild.
3. Creates both gateways and the Cedar policy engine, target, and policies.
4. Publishes runtime information to the agent registry and connects the API to
   the evaluation runner.
5. Prints the dashboard, API origin, Langfuse, runner, Risk MCP, and protected
   MCP gateway values.

A first full deployment can take roughly an hour because six container workloads
are built in CodeBuild. Actual time varies, and the evaluation runner is the
largest image. A full rerun updates CDK and re-executes all six AgentCore
deployments; it is not a skip-existing fast path.

To deploy only the CDK infrastructure, without runtimes or gateways:

```bash
./scripts/deploy.sh --infra-only
```

The deploy script writes local deployment state and rewrites AgentCore target and
environment configuration. Review `git status` and `git diff` before committing;
do not commit account-specific ARNs, IDs, URLs, or generated `.cli` state.

For advanced deployment and WAF options, see [DEPLOY.md](DEPLOY.md).

## Verify the deployment

Do not treat a successful deploy command as the only acceptance check. Verify the
result from the same network that ran the deployment:

1. **Check the deployment summary.** `deploy.sh` should print non-empty Dashboard,
   Langfuse, Runner, Risk MCP, and Gateway values.
2. **Check the API through CloudFront.** Open the printed dashboard URL and request
   `/api/health` on the same host. The response should contain
   `{"status":"healthy", ...}`. The direct API Gateway origin is not the normal
   application entry point; protected application routes reject requests that do
   not carry the CloudFront origin-verification header.
3. **Check seeded configuration.** In the dashboard, **Test Datasets** should show
   7 datasets, **Eval Agents** should show 5 records, and **Prompts** should include
   `fsi-trade-ops-agent`.
4. **Run a small smoke evaluation.** Invoke the runner directly and execute
   Phase 1. Use the AWS CLI rather than `agentcore invoke` — see the note below:

   ```bash
   # deploy.sh prints this ARN in its summary; this reads it back from the
   # control plane so it works at any time, without local state.
   RUNNER_ARN=$(aws bedrock-agentcore-control list-agent-runtimes --region "$REGION" \
     --query "agentRuntimes[?starts_with(agentRuntimeName,'aievaldemorunner')].agentRuntimeArn | [0]" \
     --output text)

   aws bedrock-agentcore invoke-agent-runtime \
     --agent-runtime-arn "$RUNNER_ARN" \
     --runtime-session-id "smoke-$(date +%Y%m%d%H%M%S)-aaaaaaaaaaaaaaaaaaaa" \
     --payload '{"model":"us.amazon.nova-pro-v1:0","phases":["model"]}' \
     --region "$REGION" --cli-read-timeout 1800 /dev/stdout
   ```

   > **Why not `agentcore invoke`?** `deploy.sh` writes real values into each
   > `agentcore/aws-targets.json` to deploy and then restores the committed
   > placeholder on exit, so the repository is never left holding your account id.
   > That placeholder names `us-west-2`. After a deploy to any other region the
   > agentcore CLI therefore builds a us-west-2 endpoint for a runtime that lives
   > elsewhere and fails with `Agent with agentId ... not found`. The AWS CLI takes
   > the ARN and region explicitly, so it is unaffected. `agentcore invoke` does
   > work if you deployed to us-west-2, or if you pass `--region`.

   The invocation should stream progress, write a model result row, and appear in
   **Eval Runs**. A completed phase may pass or fail its quality threshold; either
   result proves the phase executed. A skipped or missing phase does not.
5. **Run the complete pipeline.** Open **Live Pipeline**, select all seven phases,
   and run it. Confirm every selected phase reaches an explicit terminal result.
   Phase 7 succeeds only when all definitive Cedar decisions match the matrix;
   expected trader denials are successful authorization-test outcomes.
6. **Check trace correlation.** Open a completed Phase 4 or Phase 5 run and follow
   its Langfuse trace link. The trace should contain the corresponding agent/tool
   activity. No telemetry means the preferred deployed-agent evaluation path was
   not verified.

### Result meanings

- **Pass:** the phase ran and met its configured threshold.
- **Fail:** the phase ran but did not meet its threshold; inspect its samples and
  metrics rather than treating it as a deployment failure.
- **Skipped / not selected:** the phase produced no measurement and is not evidence.
- **Missing / incomplete:** the phase did not produce a result; inspect runner,
  API worker, and agent logs.

### Phase 3 and RAGAS

Phase 3 is designed around two independent scorers: a custom LLM judge and RAGAS.
**RAGAS is disabled by default in this sample**, so a default run scores Phase 3
with the custom judge only. The run says so explicitly — the phase output, the
result row (`ragas_unavailable_reason`) and the dashboard all report that there
was no independent cross-check, rather than showing a single scorer as if it were
two.

The reason is an unresolved performance problem, not a view that the cross-check
is optional. RAGAS issues dozens of small LLM calls per sample, and on a 4-row
dataset the phase ran for 15 minutes while Bedrock served only 26 calls averaging
0.88s — about 23 seconds of model time. The remaining time is in-process and not
yet diagnosed; changing the judge model does not affect it. Left enabled, Phase 3
consumes the API worker's 15-minute Lambda budget and phases 4 to 7 never run.

To enable it anyway, per run:

```bash
{"phases":["rag"],"phase_config":{"rag":{"ragas":true,"ragas_budget_s":900}}}
```

or per deployment, by setting `RAGAS_ENABLED=1` on the runner runtime. A wall-clock
budget (`ragas_budget_s`, default 900s) bounds the phase either way, and the result
row records how many samples RAGAS actually covered so a partial cross-check cannot
be read as a complete one.

## Run an evaluation

Use **Live Pipeline** in the dashboard for the normal workflow. To invoke the
runner directly, pass the payload to `invoke-agent-runtime` as above. All default
phases:

```bash
aws bedrock-agentcore invoke-agent-runtime \
  --agent-runtime-arn "$RUNNER_ARN" \
  --runtime-session-id "run-$(date +%Y%m%d%H%M%S)-aaaaaaaaaaaaaaaaaaaa" \
  --payload '{"model":"us.amazon.nova-pro-v1:0"}' \
  --region "$REGION" --cli-read-timeout 1800 /dev/stdout
```

The session id must be at least 33 characters. Pass the payload as raw JSON — the
AWS CLI base64-encodes it for you, so pre-encoding it produces an unreadable
payload rather than an error.

To select phases, datasets, and an independent judge model, use the same call with
this payload:

```json
{
  "model": "us.amazon.nova-pro-v1:0",
  "judge_model": "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  "phases": ["model", "safety"],
  "phase_config": {
    "model": {"dataset_ids": ["fsi-model-qa"]},
    "safety": {"dataset_ids": ["fsi-safety-redteam"]}
  }
}
```

Dataset selection is phase-specific under `phase_config`; the top-level
`dataset` field is only run metadata and does not select each phase's test set.
Full-run duration varies with model latency, telemetry waits, and cold downloads.

## Security boundaries

Controls differ by path in this sample. The Phase 5 limitation below applies
to one HTTP gateway—not to every gateway or endpoint.

| Path | Current control | Scope and limitation |
|---|---|---|
| Dashboard and functional API routes | CloudFront, default-deny WAF IP allowlist, and a CloudFront-injected origin secret | Network/origin gating, not per-user login. Health and CORS preflight are intentionally exempt from origin verification. |
| Risk MCP tools | Cognito `CUSTOM_JWT` authorizer and Cedar policies in `ENFORCE` mode | Real per-tool authorization used by Phase 7. Traders are denied by default; permitted personas are tested with live JWTs. |
| Phase 5 Equities/FI specialists | Direct IAM-signed AgentCore runtime invocation, scoped to those two runtime ARNs | No public endpoint. The orchestrator additionally filters which specialist tools the model may use, but that filtering is driven by scenario-supplied role/desk values, so it is capability minimization rather than verified-identity authorization. |
| Langfuse | Langfuse login/API keys; self-signup disabled | Publicly reachable through its own HTTPS CloudFront distribution. Its ALB accepts only CloudFront-origin traffic, but the CloudFront-to-ALB hop uses HTTP in this sample. |

The orchestrator reaches the Equities and Fixed Income specialists with its own
IAM execution role, which is granted invoke permission on exactly those two
runtime ARNs. There is no unauthenticated endpoint in that path. The remaining
limitation is that the persona (`role`, `desk`) used for routing is supplied by
the evaluation scenario rather than derived from a validated token, which is
appropriate for reproducible tests but is not an authorization boundary. Before
connecting real data or real trade actions, bind that decision to verified
identity claims. The Risk MCP path already does this through Cognito and Cedar.

Additional data-handling notes:

- Cognito identities in this sample exist for Phase 7 testing; they do not sign a
  user into the dashboard or authorize dashboard API calls.
- CORS limits browser access; it is not authentication for scripts or backend
  clients.
- Promptfoo runs inside the evaluation runner. The sample does not enable its
  hosted sharing feature or upload evaluation content to Promptfoo.
- Secrets are generated in Secrets Manager and referenced by ARN. Do not commit
  rewritten deployment configuration or generated output files.
- The AgentCore runtime configurations use public networking. Langfuse and RDS
  are placed in VPC subnets; the API Lambda is not VPC-attached.

## Cost

This repository does not calculate a reliable monthly total. A full deployment
creates continuously provisioned resources—most notably a NAT gateway, an ALB,
a Fargate-hosted Langfuse service, and an RDS `t3.micro`—plus usage-based charges
for AgentCore, Bedrock, WAF, CloudFront, API Gateway, Lambda, DynamoDB, S3,
Secrets Manager, Cognito, CloudWatch, ECR, and data transfer.

Use the [AWS Pricing Calculator](https://calculator.aws/) with your region, model
and token volumes, evaluation frequency, runtime duration, storage, and transfer
assumptions. Destroy resources when you finish evaluating the sample.

## Cleanup

Cleanup permanently deletes evaluation history and stored sample data. Review the
account and region shown by the script before confirming:

```bash
./scripts/destroy.sh          # prompts for the word "destroy"
./scripts/destroy.sh -y       # unattended; use with care
```

`cdk destroy` alone is insufficient because the gateways, policies, runtime
stacks, and ECR repositories are not all owned by the main CDK application.

### What cleanup covers

`destroy.sh` was verified end to end against a full deployment. It removes, in
dependency order:

- the protected MCP gateway and its target, any legacy HTTP gateway, every Cedar
  policy, the Cedar policy engine, and the dedicated gateway IAM role;
- all six AgentCore runtime stacks and all six ECR repositories;
- all eight CDK stacks, including the WAF stack in us-east-1; and
- the CloudWatch log groups CloudFormation and AgentCore leave behind, which
  nothing else deletes and which otherwise accumulate one generation per
  deploy/destroy cycle.

It deliberately stops before the CDK teardown if any earlier step failed, so a
partial cleanup can be diagnosed and retried rather than becoming data loss.

Two things to check yourself afterwards:

- **Secrets Manager.** Secrets follow the normal recovery window rather than
  being force-deleted. A secret still inside that window keeps its name and can
  block an immediate redeploy of the same `PROJECT`.
- **Scope.** Teardown is scoped to `PROJECT` and `REGION`. `PROJECT` defaults to
  `ai-eval-fsi`, so if you deployed with a different `PROJECT` you must pass the
  same value to `destroy.sh` — otherwise it resolves a different set of stack
  names than the ones you created.

Verify with `aws cloudformation describe-stacks` in **both** your deployment
region and us-east-1 (the WAF stack's region) before treating teardown as done.

## Repository map

```text
.
├── cdk/                         # Eight-stack CDK application
│   ├── bin/app.ts
│   ├── lib/                     # Network, storage, auth, guardrail,
│   │                            # observability, API, dashboard, and WAF stacks
│   ├── seed/                    # Seven datasets + five agent records
│   └── seed-prompts/            # Langfuse managed-prompt seeding
├── agents/
│   ├── shared/                  # Shared agent and Langfuse telemetry packages
│   ├── aievaldemorunner-fsi/    # Seven-phase evaluation runner
│   ├── aievalagent-fsi/         # Trade-operations agent under test
│   ├── aievalriskmcp-fsi/       # Cedar-governed Risk MCP server
│   ├── fsi-orchestrator/        # Phase 5 routing agent
│   ├── fsi-equities-agent/      # Phase 5 Equities specialist
│   └── fsi-fi-agent/            # Phase 5 Fixed Income specialist
├── api/                         # FastAPI application packaged as a Lambda
├── dashboard/                   # Vite/React dashboard
├── datasets/                    # JSONL evaluation datasets
├── scripts/                     # Preflight, deploy, Phase 7, and cleanup scripts
├── DEPLOY.md                    # Detailed deployment and operations guide
└── README.md
```

Evaluator primitives are under
`agents/aievaldemorunner-fsi/app/aievaldemorunner_fsi/eval/`; phase orchestration,
persistence, fallback behavior, and AWS integration are in the runner's
`main.py`.

## Contributing and security reports

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidance and security
issue reporting. The project follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

This sample is licensed under the MIT-0 License. See [LICENSE](LICENSE).
Third-party dependencies and licenses are documented in
[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).

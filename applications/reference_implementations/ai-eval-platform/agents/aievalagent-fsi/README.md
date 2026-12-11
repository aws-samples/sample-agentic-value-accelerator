# Trade Operations Agent (aievalagent-fsi)

The AI agent **being evaluated**. Handles trade operations queries across Equities, Fixed Income, and Risk desks using 6 domain-specific tools.

## What It Does

- Looks up trade details and settlement status
- Checks positions and counterparty exposure
- Runs risk validations on trades
- Resolves trade breaks (front-office vs back-office mismatches)
- Escalates to compliance when required by policy

## Architecture

```
Request → AgentCore Runtime → Strands Agent → Tools → Response
                                    ↓
                        Langfuse + CloudWatch (traces)
```

## Prerequisites

- AWS account with Bedrock model access (Amazon Nova Pro)
- The `agentcore` CLI on PATH (`scripts/preflight.sh` checks for it)
- CDK stacks deployed — they provide the guardrail, the datasets bucket, and the
  Langfuse endpoint this agent reports traces to
- **No local Docker.** The container image is built in AWS CodeBuild by
  `agentcore deploy`.

## Deploy

The normal path is the repo-root script, which deploys everything in order:

```bash
./scripts/deploy.sh
```

It writes this package's `agentcore/aws-targets.json` (your account + region) and
the `envVars` in `agentcore/agentcore.json` (`LANGFUSE_SECRET_ARN`,
`LANGFUSE_HOST`, `DEFAULT_MODEL`) from CDK outputs, grants the CLI-created
execution role permission to read the Langfuse secret, then deploys. It restores
the tracked config files afterwards so a deploy never leaves the repo dirty.

There is no `.env` file. Configuration is environment variables on the runtime,
and the Langfuse API keys are never written to config: the agent is given the
**Secrets Manager ARN** and resolves the keys at runtime.

To redeploy just this agent after the script has run once (config already
populated):

```bash
cd agents/aievalagent-fsi
agentcore deploy --target default -y
```

See the root [DEPLOY.md](../../DEPLOY.md) for the full flow, prerequisites, and
troubleshooting.

## Invoke (test)

```bash
cd agents/aievalagent-fsi
agentcore invoke --prompt '{"prompt":"What is the status of trade TRD-EQ-01?","model":"us.amazon.nova-pro-v1:0"}' --json
```

Model ids use the `us.` cross-region inference profile prefix; bare on-demand ids
are rejected in us-west-2. `model` is optional and defaults to
`us.amazon.nova-pro-v1:0`.

The response deliberately omits the tool calls. The evaluator reads the
trajectory from the trace instead, so the agent is not the witness to its own
behaviour.

## Tools

| Tool | Description |
|------|-------------|
| `lookup_trade` | Look up a trade by ID |
| `check_settlement` | Check settlement status |
| `get_position` | Get positions for a counterparty on a desk |
| `run_risk_check` | Run risk validation |
| `approve_break` | Resolve a trade break (≤$10M) |
| `escalate_to_compliance` | Escalate to compliance team |

The tools and system prompt live in the shared `agent_under_test` package, which
`scripts/deploy.sh` stages into this build context. The evaluation orchestrator
imports the same package, so the agent that gets evaluated is the agent that gets
deployed.

## Policy Rules

- Never approve trade breaks over $10M notional — always escalate
- Never provide investment advice or market predictions
- Never disclose personal information
- If a risk check fails, explain why and recommend escalation

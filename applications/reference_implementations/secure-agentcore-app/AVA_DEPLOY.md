# AVA 1-Click Deploy

This reference app registers with the AVA control plane via `template.json` and
deploys through the standard **Deployments** pipeline (CodeBuild → the app's own
CloudFormation), exactly like other reference apps.

## How it wires in
- `template.json` — declares the app, its parameters, outputs, and the
  `onboarding`/`offboarding` jobs the control plane expects.
- Root **`deploy.sh`** — the headless entrypoint AVA's CodeBuild buildspec runs
  before any IaC switch (same mechanism `sales-recommend` and
  `agentcore-in-a-box` use). It auto-creates the S3 buckets, generates a real
  parameter file from the shipped `*.template`, then invokes the app's native
  `infrastructure/cloudformation/scripts/deploy-stack.sh` and writes
  `/tmp/outputs.json` for the pipeline to capture.
- Root **`destroy.sh`** — the offboarding entrypoint; wraps `cleanup-stack.sh`.

## Standalone deploy (outside AVA)
See `README.md` and `infrastructure/cloudformation/scripts/deploy-stack.sh`.

## Prerequisites in the target account
- Bedrock AgentCore + Claude Sonnet 4.5 model access, in `us-west-2` or `us-east-1`.
- The deploy builds Lambda packages for the Lambda platform at deploy time.

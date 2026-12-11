#!/bin/bash
set -euo pipefail

################################################################################
# Secure AgentCore App — AVA 1-click headless deploy entrypoint
#
# AVA's CodeBuild buildspec runs a root-level deploy.sh (if present) BEFORE any
# IaC-type switch — the same mechanism sales-recommend (terraform) and
# agentcore-in-a-box (cdk) use. This wrapper drives the app's own CloudFormation
# deployer (infrastructure/cloudformation/scripts/deploy-stack.sh) with zero
# manual input, then writes /tmp/outputs.json for the pipeline to capture.
#
# AVA-injected env vars (all optional; sensible defaults otherwise):
#   DEPLOYMENT_ID      unique per deployment (used for stack suffix + isolation)
#   AWS_TARGET_REGION  target region (falls back to AWS_REGION / us-west-2)
#   ACTION             deploy | destroy
#   COGNITO_DOMAIN_PREFIX, ADMIN_EMAIL  optional overrides for Cognito
################################################################################

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CFN_DIR="$SCRIPT_DIR/infrastructure/cloudformation"
PARAMS_DIR="$CFN_DIR/parameters"

ACTION="${ACTION:-deploy}"
REGION="${AWS_TARGET_REGION:-${AWS_REGION:-us-west-2}}"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"

# ── Delegate teardown to destroy.sh ──────────────────────────────────────────
if [ "$ACTION" = "destroy" ]; then
  exec "$SCRIPT_DIR/destroy.sh"
fi

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

# Per-deployment suffix so parallel deploys in a shared account never collide.
# deploy-stack.sh expects yyyymmddHHMM; AVA's DEPLOYMENT_ID is unique, so derive
# a 12-char numeric-ish suffix from it (fallback to a timestamp).
if [ -n "${DEPLOYMENT_ID:-}" ]; then
  SUFFIX="$(echo "$DEPLOYMENT_ID" | tr -cd '0-9a-zA-Z' | tail -c 12)"
fi
SUFFIX="${SUFFIX:-$(date -u +%Y%m%d%H%M)}"

STACK_NAME="secure-agentcore-app-dev-${SUFFIX}"
TEMPLATES_BUCKET="secure-agentcore-cfn-templates-${ACCOUNT_ID}-${REGION}"
LAMBDA_BUCKET="secure-agentcore-lambda-code-${ACCOUNT_ID}-${REGION}"
COGNITO_PREFIX="${COGNITO_DOMAIN_PREFIX:-secure-agentcore-${ACCOUNT_ID}-${SUFFIX}}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@example.com}"

echo "╔════════════════════════════════════════════════════════════╗"
echo "║  Secure AgentCore App — AVA Deploy                         ║"
echo "╠════════════════════════════════════════════════════════════╣"
echo "  Action:        ${ACTION}"
echo "  Region:        ${REGION}"
echo "  Account:       ${ACCOUNT_ID}"
echo "  Stack:         ${STACK_NAME}"
echo "  Cognito domain:${COGNITO_PREFIX}"
echo "╚════════════════════════════════════════════════════════════╝"

# ── Pre-create the S3 buckets deploy-stack.sh expects ────────────────────────
for B in "$TEMPLATES_BUCKET" "$LAMBDA_BUCKET"; do
  if ! aws s3api head-bucket --bucket "$B" 2>/dev/null; then
    echo "Creating bucket: $B"
    if [ "$REGION" = "us-east-1" ]; then
      aws s3api create-bucket --bucket "$B" --region "$REGION"
    else
      aws s3api create-bucket --bucket "$B" --region "$REGION" \
        --create-bucket-configuration LocationConstraint="$REGION"
    fi
  fi
done

# ── Generate a real dev-parameters.json from the template ────────────────────
# (The committed repo only ships *.template files — no account-specific values.)
python3 - "$PARAMS_DIR/dev-parameters.json.template" "$PARAMS_DIR/dev-parameters.json" <<PY
import json, sys
src, dst = sys.argv[1], sys.argv[2]
params = json.load(open(src))
overrides = {
    "TemplatesBucket": "${TEMPLATES_BUCKET}",
    "LambdaCodeBucket": "${LAMBDA_BUCKET}",
    "CognitoDomainPrefix": "${COGNITO_PREFIX}",
    "AdminEmail": "${ADMIN_EMAIL}",
}
for p in params:
    k = p.get("ParameterKey")
    if k in overrides:
        p["ParameterValue"] = overrides[k]
json.dump(params, open(dst, "w"), indent=2)
print("Wrote", dst)
PY

# ── Run the app's native CloudFormation deployer ─────────────────────────────
bash "$CFN_DIR/scripts/deploy-stack.sh" \
  "$STACK_NAME" \
  --environment dev \
  --region "$REGION" \
  --suffix "$SUFFIX"

# ── Capture outputs for the AVA pipeline ─────────────────────────────────────
echo "Collecting stack outputs…"
OUTPUTS_JSON="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" --region "$REGION" \
  --query 'Stacks[0].Outputs' --output json 2>/dev/null || echo '[]')"

python3 - "$OUTPUTS_JSON" "$STACK_NAME" <<PY > /tmp/outputs.json
import json, sys
outs = {o["OutputKey"]: o["OutputValue"] for o in json.loads(sys.argv[1])}
cf = outs.get("CloudFrontDomainName", "")
result = {
    "stack_name": sys.argv[2],
    "cloudfront_url": ("https://" + cf) if cf and not cf.startswith("http") else cf,
    "agent_runtime_arn": outs.get("AgentRuntimeArn", ""),
    "api_url": outs.get("ApiUrl", ""),
    "cognito_hosted_ui": outs.get("CognitoHostedUiDomain", ""),
    "agent_proxy_url": outs.get("AgentProxyFunctionUrl", ""),
}
print(json.dumps(result, indent=2))
PY

echo "→ Wrote /tmp/outputs.json"
cat /tmp/outputs.json
echo "Deploy complete."

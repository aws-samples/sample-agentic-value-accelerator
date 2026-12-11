#!/bin/bash
set -euo pipefail

################################################################################
# Secure AgentCore App — AVA 1-click headless teardown
#
# Invoked by AVA's offboarding job (buildspec runs root destroy.sh when
# ACTION=destroy). Wraps the app's native cleanup-stack.sh, which deletes the
# parent + nested CloudFormation stacks and empties the versioned S3 buckets.
################################################################################

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CFN_DIR="$SCRIPT_DIR/infrastructure/cloudformation"

REGION="${AWS_TARGET_REGION:-${AWS_REGION:-us-west-2}}"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

# Reconstruct the same suffix/stack name deploy.sh used.
if [ -n "${DEPLOYMENT_ID:-}" ]; then
  SUFFIX="$(echo "$DEPLOYMENT_ID" | tr -cd '0-9a-zA-Z' | tail -c 12)"
fi
SUFFIX="${SUFFIX:-}"
STACK_NAME="${STACK_NAME:-secure-agentcore-app-dev-${SUFFIX}}"

echo "Tearing down stack: ${STACK_NAME} (region ${REGION})"

if [ -z "$SUFFIX" ] && [ -z "${STACK_NAME:-}" ]; then
  echo "WARNING: no DEPLOYMENT_ID/STACK_NAME provided — cannot resolve the stack to delete." >&2
  exit 1
fi

bash "$CFN_DIR/scripts/cleanup-stack.sh" "$STACK_NAME" --force --region "$REGION"

# Best-effort: remove the per-deployment buckets this app created.
for B in "secure-agentcore-cfn-templates-${ACCOUNT_ID}-${REGION}" \
         "secure-agentcore-lambda-code-${ACCOUNT_ID}-${REGION}"; do
  if aws s3api head-bucket --bucket "$B" 2>/dev/null; then
    echo "Emptying + removing bucket: $B"
    aws s3 rm "s3://$B" --recursive --only-show-errors 2>/dev/null || true
    aws s3api delete-bucket --bucket "$B" --region "$REGION" 2>/dev/null || true
  fi
done

echo '{"status":"destroyed","stack_name":"'"$STACK_NAME"'"}' > /tmp/outputs.json
echo "Teardown complete."

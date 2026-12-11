#!/bin/bash
set -euo pipefail

########################################################################
# Sales Recommend — AVA-Compatible Headless Destroy
#
# Tears down all infrastructure. Called by AVA CodeBuild when ACTION=destroy,
# or by deploy.sh when it detects ACTION=destroy, or directly.
########################################################################

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INFRA_DIR="$SCRIPT_DIR/infrastructure"

REGION="${AWS_TARGET_REGION:-${AWS_REGION:-us-east-1}}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
PROJECT="sales-recommend"
PROVIDED_DEPLOYMENT_ID="${DEPLOYMENT_ID:-}"
STATE_BUCKET="${STATE_BUCKET:-${PROJECT}-tfstate-${ACCOUNT_ID}-${REGION}}"
LOCK_TABLE="${LOCK_TABLE:-terraform-locks}"

# Must match deploy.sh: target the same per-deployment state object so we
# destroy the intended stack (AVA injects DEPLOYMENT_ID for destroy too).
if [ -n "$PROVIDED_DEPLOYMENT_ID" ]; then
  STATE_KEY="${PROJECT}/${PROVIDED_DEPLOYMENT_ID}/terraform.tfstate"
else
  STATE_KEY="${PROJECT}/terraform.tfstate"
fi

echo "╔══════════════════════════════════════════════════════╗"
echo "║  Sales Recommend — DESTROY                          ║"
echo "╚══════════════════════════════════════════════════════╝"
echo ""

cd "$INFRA_DIR"

# Init with backend config
terraform init -input=false -reconfigure \
  -backend-config="bucket=${STATE_BUCKET}" \
  -backend-config="key=${STATE_KEY}" \
  -backend-config="dynamodb_table=${LOCK_TABLE}" \
  -backend-config="region=${REGION}" 2>/dev/null || true

# Capture the deployment-scoped project name BEFORE destroying state — it's
# used to locate the one artifact deploy.sh creates outside Terraform (the
# AgentCore code zip) so we can remove it and leave nothing behind.
PROJECT_FULL=$(terraform output -raw project_name_with_suffix 2>/dev/null || echo "")

# Destroy all resources.
# NOTE: the agentcore module has a `data "aws_s3_object" "agent_code"` that reads
# <CODE_BUCKET>/<PROJECT_FULL>/deployment.zip. On a RE-RUN of destroy the zip may
# already be gone (we delete it below), which makes the data-source refresh fail
# and aborts the whole destroy. So ensure a placeholder object exists first, then
# destroy. Errors are NOT suppressed — a failed destroy must exit non-zero so the
# caller (and AVA) sees it instead of a false "all destroyed" message.
CODE_BUCKET="bedrock-agentcore-codebuild-sources-${ACCOUNT_ID}-${REGION}"
if [ -n "$PROJECT_FULL" ]; then
  if ! aws s3api head-object --bucket "$CODE_BUCKET" --key "${PROJECT_FULL}/deployment.zip" --region "$REGION" >/dev/null 2>&1; then
    echo "→ Restoring placeholder deployment.zip so the agent_code data source resolves..."
    printf 'placeholder' > /tmp/ava-destroy-placeholder.zip
    aws s3 cp /tmp/ava-destroy-placeholder.zip "s3://${CODE_BUCKET}/${PROJECT_FULL}/deployment.zip" --region "$REGION" >/dev/null 2>&1 || true
    rm -f /tmp/ava-destroy-placeholder.zip
  fi
fi

terraform destroy -input=false -auto-approve \
  -var="aws_region=${REGION}" \
  -var="deployment_id=${DEPLOYMENT_ID:-}" \
  -var="basic_auth_password=unused"

# ── Clean up the one artifact created imperatively by deploy.sh ──────────
# deploy.sh uploads the self-contained agent code zip to the shared AgentCore
# code bucket at s3://bedrock-agentcore-codebuild-sources-<acct>-<region>/<project>/deployment.zip.
# It is not tracked in Terraform state, so remove it here to avoid leaving a
# residual object behind. The bucket itself is an account-level bootstrap
# bucket (reused by every AgentCore deploy in the account) and is intentionally
# left in place — same treatment as the Terraform state bucket.
if [ -n "$PROJECT_FULL" ]; then
  echo "→ Removing agent code artifact s3://${CODE_BUCKET}/${PROJECT_FULL}/deployment.zip ..."
  aws s3 rm "s3://${CODE_BUCKET}/${PROJECT_FULL}/deployment.zip" --region "$REGION" 2>/dev/null || true
fi

echo ""

# ── Post-destroy verification sweep ───────────────────────────────────────────
# `terraform destroy` only removes what is in state. A deploy that failed mid-apply
# can leave resources that were never recorded in state — invisible to destroy, and
# the source of "dangling" ECS / ALB / OpenSearch / AgentCore resources after an
# undeploy. We re-scan AWS by THIS deployment's unique name prefix (PROJECT_FULL,
# e.g. "sales-recommend-513b8a84"), force-remove any survivors, then VERIFY. If
# anything is still present we write status=destroy_incomplete and exit non-zero so
# AVA never records a false "destroyed". The prefix is unique per deployment, so the
# sweep can never match another deployment or the current live app.
PREFIX="$PROJECT_FULL"
RT_PREFIX="$(printf '%s' "$PREFIX" | tr '-' '_')"   # AgentCore runtime names use underscores

list_survivors() {
  [ -z "$PREFIX" ] && return 0
  aws ecs list-clusters --region "$REGION" \
    --query "clusterArns[?contains(@,':cluster/${PREFIX}-')]" --output text || return 1
  aws elbv2 describe-load-balancers --region "$REGION" \
    --query "LoadBalancers[?starts_with(LoadBalancerName,'${PREFIX}-')].LoadBalancerArn" --output text || return 1
  aws elbv2 describe-target-groups --region "$REGION" \
    --query "TargetGroups[?starts_with(TargetGroupName,'${PREFIX}-')].TargetGroupArn" --output text || return 1
  aws opensearchserverless list-collections --region "$REGION" \
    --query "collectionSummaries[?starts_with(name,'${PREFIX}-')].id" --output text || return 1
  aws bedrock-agentcore-control list-agent-runtimes --region "$REGION" \
    --query "agentRuntimes[?starts_with(agentRuntimeName,'${RT_PREFIX}')].agentRuntimeId" --output text || return 1
  aws ecr describe-repositories --region "$REGION" \
    --query "repositories[?starts_with(repositoryName,'${PREFIX}-')].repositoryName" --output text || return 1
  aws dynamodb list-tables --region "$REGION" \
    --query "TableNames[?starts_with(@,'${PREFIX}-')]" --output text || return 1
  # VPC teardown has complex dependency ordering. Detect and fail loud rather
  # than applying a risky generic network deletion outside Terraform state.
  aws ec2 describe-vpcs --region "$REGION" --filters "Name=tag:Project,Values=${PREFIX}" \
    --query 'Vpcs[].VpcId' --output text || return 1
}

force_sweep() {
  [ -z "$PREFIX" ] && return 0
  # ECS: delete services (force) then clusters, for any environment suffix.
  for c in $(aws ecs list-clusters --region "$REGION" --query "clusterArns[?contains(@,':cluster/${PREFIX}-')]" --output text 2>/dev/null); do
    cn="${c##*/}"
    for s in $(aws ecs list-services --cluster "$cn" --region "$REGION" --query 'serviceArns[]' --output text 2>/dev/null); do
      aws ecs delete-service --cluster "$cn" --service "${s##*/}" --force --region "$REGION" >/dev/null 2>&1 || true
    done
    aws ecs delete-cluster --cluster "$cn" --region "$REGION" >/dev/null 2>&1 || true
  done
  # ALBs, then their target groups (a second pass handles asynchronous ALB deletion).
  for alb in $(aws elbv2 describe-load-balancers --region "$REGION" --query "LoadBalancers[?starts_with(LoadBalancerName,'${PREFIX}-')].LoadBalancerArn" --output text 2>/dev/null); do
    aws elbv2 delete-load-balancer --load-balancer-arn "$alb" --region "$REGION" >/dev/null 2>&1 || true
  done
  for tg in $(aws elbv2 describe-target-groups --region "$REGION" --query "TargetGroups[?starts_with(TargetGroupName,'${PREFIX}-')].TargetGroupArn" --output text 2>/dev/null); do
    aws elbv2 delete-target-group --target-group-arn "$tg" --region "$REGION" >/dev/null 2>&1 || true
  done
  # OpenSearch Serverless collections (the main idle cost).
  for cid in $(aws opensearchserverless list-collections --region "$REGION" --query "collectionSummaries[?starts_with(name,'${PREFIX}-')].id" --output text 2>/dev/null); do
    aws opensearchserverless delete-collection --id "$cid" --region "$REGION" >/dev/null 2>&1 || true
  done
  # AgentCore runtimes — delete non-DEFAULT endpoints first, then the runtime.
  for rid in $(aws bedrock-agentcore-control list-agent-runtimes --region "$REGION" --query "agentRuntimes[?starts_with(agentRuntimeName,'${RT_PREFIX}')].agentRuntimeId" --output text 2>/dev/null); do
    for ep in $(aws bedrock-agentcore-control list-agent-runtime-endpoints --agent-runtime-id "$rid" --region "$REGION" --query "runtimeEndpoints[?name!='DEFAULT'].name" --output text 2>/dev/null); do
      aws bedrock-agentcore-control delete-agent-runtime-endpoint --agent-runtime-id "$rid" --endpoint-name "$ep" --region "$REGION" >/dev/null 2>&1 || true
    done
    aws bedrock-agentcore-control delete-agent-runtime --agent-runtime-id "$rid" --region "$REGION" >/dev/null 2>&1 || true
  done
  # Non-network resources that are safe to delete by the deployment-unique prefix.
  for repo in $(aws ecr describe-repositories --region "$REGION" --query "repositories[?starts_with(repositoryName,'${PREFIX}-')].repositoryName" --output text 2>/dev/null); do
    aws ecr delete-repository --repository-name "$repo" --force --region "$REGION" >/dev/null 2>&1 || true
  done
  for table in $(aws dynamodb list-tables --region "$REGION" --query "TableNames[?starts_with(@,'${PREFIX}-')]" --output text 2>/dev/null); do
    aws dynamodb delete-table --table-name "$table" --region "$REGION" >/dev/null 2>&1 || true
  done
}

if [ -z "$PREFIX" ]; then
  echo "⚠ project_name_with_suffix was empty (no state) — cannot run a targeted"
  echo "  post-destroy sweep. Treating destroy as complete, but verify manually if"
  echo "  this deployment ever had resources."
  STATUS="destroyed"
else
  if ! SURV="$(list_survivors)"; then
    echo "✗ UNDEPLOY VERIFICATION FAILED — could not inventory all deployment resources." >&2
    cat > /tmp/outputs.json <<JSON
{
  "deployment_id": "${DEPLOYMENT_ID:-}",
  "status": "destroy_incomplete",
  "survivors": "verification_error"
}
JSON
    exit 1
  fi
  SURV="$(printf '%s\n' "$SURV" | sed '/^$/d')"
  if [ -n "$SURV" ]; then
    echo "⚠ Resources survived terraform destroy (likely created by a failed deploy and"
    echo "  never tracked in state). Running force sweep for prefix '${PREFIX}':"
    printf '%s\n' "$SURV" | sed 's/^/    /'
    force_sweep
    sleep 20
    force_sweep            # second pass: runtimes become deletable once endpoints are gone
    if ! SURV="$(list_survivors)"; then
      echo "✗ UNDEPLOY VERIFICATION FAILED — could not re-inventory deployment resources." >&2
      cat > /tmp/outputs.json <<JSON
{
  "deployment_id": "${DEPLOYMENT_ID:-}",
  "status": "destroy_incomplete",
  "survivors": "verification_error"
}
JSON
      exit 1
    fi
    SURV="$(printf '%s\n' "$SURV" | sed '/^$/d')"
  fi
  if [ -n "$SURV" ]; then
    echo "✗ UNDEPLOY INCOMPLETE — the following resources could not be removed:"
    printf '%s\n' "$SURV" | sed 's/^/    /'
    SURV_JOINED="$(printf '%s' "$SURV" | tr '\n' ';')"
    cat > /tmp/outputs.json <<JSON
{
  "deployment_id": "${DEPLOYMENT_ID:-}",
  "status": "destroy_incomplete",
  "survivors": "${SURV_JOINED}"
}
JSON
    echo "  Wrote /tmp/outputs.json (status=destroy_incomplete). Exiting non-zero."
    exit 1
  fi
  STATUS="destroyed"
fi

cat > /tmp/outputs.json <<JSON
{
  "deployment_id": "${DEPLOYMENT_ID:-}",
  "status": "${STATUS}"
}
JSON
echo "  ✓ All resources destroyed and verified (no survivors for prefix '${PREFIX:-n/a}')."
echo ""

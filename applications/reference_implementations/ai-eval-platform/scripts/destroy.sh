#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# destroy.sh — remove everything deploy.sh created.
#
# Non-CDK resources are removed first: the protected MCP gateway, any legacy
# HTTP gateway, Cedar policies/engine, and the dedicated gateway IAM role. All
# six AgentCore runtimes are then removed through their deterministic stacks and
# ECR repositories before the eight main CDK stacks are destroyed.
#
# Usage:
#   ./scripts/destroy.sh                # typed confirmation, full cleanup
#   ./scripts/destroy.sh -y             # skip confirmation
#   ./scripts/destroy.sh --phase7-only  # gateways, Cedar, and gateway role only
#   ./scripts/destroy.sh -h|--help
set -uo pipefail

usage() {
  cat <<'EOF'
Usage: ./scripts/destroy.sh [-y|--yes] [--phase7-only] [-h|--help]

  -y, --yes       Skip the typed confirmation.
  --phase7-only   Remove both gateways, Cedar resources, and gateway IAM role;
                  leave AgentCore runtimes and main CDK stacks in place.
  -h, --help      Show this help and exit without calling AWS.
EOF
}

ASSUME_YES=0
PHASE7_ONLY=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes)      ASSUME_YES=1 ;;
    --phase7-only) PHASE7_ONLY=1 ;;
    -h|--help)     usage; exit 0 ;;
    *)
      printf 'ERROR: unknown argument: %s\n' "$arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

PROJECT="${PROJECT:-ai-eval-fsi}"
REGION="${REGION:-${AWS_REGION:-us-west-2}}"
export AWS_DEFAULT_REGION="$REGION"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MCP_GATEWAY_NAME="${PROJECT}-gateway"
LEGACY_GATEWAY_NAME="${PROJECT}-http-gateway"
PE_NAME="$(printf '%s' "$PROJECT" | tr '-' '_')_policy_engine"
GATEWAY_ROLE_NAME="${PROJECT}-gateway-role"

RUNTIME_LABELS=(
  "trade-operations agent"
  "eval runner"
  "Risk MCP server"
  "Equities specialist"
  "Fixed Income specialist"
  "routing orchestrator"
)
RUNTIME_DIRS=(
  "$ROOT/agents/aievalagent-fsi"
  "$ROOT/agents/aievaldemorunner-fsi"
  "$ROOT/agents/aievalriskmcp-fsi"
  "$ROOT/agents/fsi-equities-agent"
  "$ROOT/agents/fsi-fi-agent"
  "$ROOT/agents/fsi-orchestrator"
)
STACK_NAMES=(
  "AgentCore-aievalagentfsi-default"
  "AgentCore-aievaldemorunner-default"
  "AgentCore-aievalriskmcp-default"
  "AgentCore-fsiequities-default"
  "AgentCore-fsifi-default"
  "AgentCore-fsiorchestrator-default"
)
ECR_REPOS=(
  "aievalagentfsi/aievalagentfsi"
  "aievaldemorunner/aievaldemorunner"
  "aievalriskmcp/aievalriskmcp"
  "fsiequities/fsiequities"
  "fsifi/fsifi"
  "fsiorchestrator/fsiorchestrator"
)
# Service-side runtime names (project_runtime from each agentcore.json). Used to
# confirm the runtimes themselves are gone, independently of stack status.
RUNTIME_NAMES=(
  "aievalagentfsi_aievalagentfsi"
  "aievaldemorunner_aievaldemorunner"
  "aievalriskmcp_aievalriskmcp"
  "fsiequities_fsiequities"
  "fsifi_fsifi"
  "fsiorchestrator_fsiorchestrator"
)
RUNTIME_OK=(1 1 1 1 1 1)
STACK_WAIT_NEEDED=(0 0 0 0 0 0)

FAILURES=0
PHASE7_OK=1
TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/${PROJECT}-destroy.XXXXXX")" || {
  echo "ERROR: unable to create temporary work directory" >&2
  exit 1
}
trap 'rm -rf "$TMP_WORK"' EXIT

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33mWARN\033[0m %s\n' "$*"; }
record_failure() {
  FAILURES=$((FAILURES + 1))
  warn "$*"
}
empty_text() {
  local compact
  compact="$(printf '%s' "$1" | tr -d '[:space:]')"
  [[ -z "$compact" || "$compact" == "None" || "$compact" == "[]" || "$compact" == "null" ]]
}

command -v aws >/dev/null 2>&1 || { echo "ERROR: aws CLI not found" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "ERROR: python3 not found" >&2; exit 1; }
ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" \
  || { echo "ERROR: no AWS credentials" >&2; exit 1; }

if [[ "$ASSUME_YES" != "1" ]]; then
  echo ""
  echo "  This DELETES the ${PROJECT} deployment in ${ACCOUNT}/${REGION}."
  if [[ "$PHASE7_ONLY" == "1" ]]; then
    echo "  Scope: protected MCP gateway, any legacy HTTP gateway, Cedar, and IAM role."
  else
    echo "  Scope: everything — including all six AgentCore runtimes, eval history,"
    echo "  datasets, and the eight main CDK stacks. This cannot be undone."
  fi
  echo ""
  read -r -p "  Type 'destroy' to continue: " reply
  [[ "$reply" == "destroy" ]] || { echo "Aborted."; exit 1; }
fi

wait_gateway_targets_drained() {
  local gateway_id="$1" label="$2" attempt remaining
  for ((attempt=1; attempt<=60; attempt++)); do
    if remaining="$(aws bedrock-agentcore-control list-gateway-targets \
        --gateway-identifier "$gateway_id" --region "$REGION" \
        --query 'items[].targetId' --output text 2>/dev/null)"; then
      empty_text "$remaining" && return 0
    fi
    sleep 5
  done
  record_failure "$label targets did not drain within 300 seconds"
  return 1
}

wait_gateway_gone() {
  local gateway_id="$1" label="$2" attempt remaining state reasons
  for ((attempt=1; attempt<=60; attempt++)); do
    if remaining="$(aws bedrock-agentcore-control list-gateways --region "$REGION" \
        --query "items[?gatewayId=='${gateway_id}'].gatewayId" --output text 2>/dev/null)"; then
      empty_text "$remaining" && return 0
    fi
    # DeleteGateway is accepted asynchronously and can still end in FAILED. The
    # usual cause is that the gateway's execution role no longer exists, so the
    # service cannot disassociate its policy engine — which happens if the role
    # (or the stack owning it) was deleted first. Surface the real reason instead
    # of waiting out the full timeout on a terminal state.
    state="$(aws bedrock-agentcore-control get-gateway --gateway-identifier "$gateway_id" \
      --region "$REGION" --query 'status' --output text 2>/dev/null)"
    if [[ "$state" == "FAILED" ]]; then
      reasons="$(aws bedrock-agentcore-control get-gateway --gateway-identifier "$gateway_id" \
        --region "$REGION" --query 'statusReasons' --output text 2>/dev/null)"
      record_failure "$label entered FAILED and was not deleted"
      [[ -n "$reasons" ]] && warn "  reason: ${reasons:0:300}"
      warn "  if this names a missing IAM role, recreate that role (trusting"
      warn "  bedrock-agentcore.amazonaws.com), delete the gateway, then remove the role."
      return 1
    fi
    sleep 5
  done
  record_failure "$label did not disappear within 300 seconds"
  return 1
}

delete_gateways_named() {
  local gateway_name="$1" label="$2" ids gateway_id targets target_id ok=0
  if ! ids="$(aws bedrock-agentcore-control list-gateways --region "$REGION" \
      --query "items[?name=='${gateway_name}'].gatewayId" --output text 2>/dev/null)"; then
    record_failure "could not enumerate $label gateways named $gateway_name"
    return 1
  fi
  if empty_text "$ids"; then
    echo "  no $label named $gateway_name"
    return 0
  fi

  for gateway_id in $ids; do
    echo "  draining $label $gateway_id"
    if targets="$(aws bedrock-agentcore-control list-gateway-targets \
        --gateway-identifier "$gateway_id" --region "$REGION" \
        --query 'items[].targetId' --output text 2>/dev/null)"; then
      for target_id in $targets; do
        echo "    deleting target $target_id"
        aws bedrock-agentcore-control delete-gateway-target \
          --gateway-identifier "$gateway_id" --target-id "$target_id" \
          --region "$REGION" >/dev/null 2>&1 \
          || { record_failure "could not delete target $target_id from $label"; ok=1; }
      done
    else
      record_failure "could not enumerate targets for $label $gateway_id"
      ok=1
    fi

    if wait_gateway_targets_drained "$gateway_id" "$label $gateway_id"; then
      echo "  deleting $label $gateway_id"
      if aws bedrock-agentcore-control delete-gateway \
          --gateway-identifier "$gateway_id" --region "$REGION" >/dev/null 2>&1; then
        wait_gateway_gone "$gateway_id" "$label $gateway_id" || ok=1
      else
        record_failure "could not delete $label $gateway_id"
        ok=1
      fi
    else
      ok=1
    fi
  done
  return "$ok"
}

wait_policies_drained() {
  local engine_id="$1" attempt remaining
  for ((attempt=1; attempt<=60; attempt++)); do
    if remaining="$(aws bedrock-agentcore-control list-policies \
        --policy-engine-id "$engine_id" --region "$REGION" \
        --query 'policies[].policyId' --output text 2>/dev/null)"; then
      empty_text "$remaining" && return 0
    fi
    sleep 5
  done
  record_failure "Cedar policies in $engine_id did not drain within 300 seconds"
  return 1
}

wait_policy_engine_gone() {
  local engine_id="$1" attempt remaining
  for ((attempt=1; attempt<=60; attempt++)); do
    if remaining="$(aws bedrock-agentcore-control list-policy-engines --region "$REGION" \
        --query "policyEngines[?policyEngineId=='${engine_id}'].policyEngineId" \
        --output text 2>/dev/null)"; then
      empty_text "$remaining" && return 0
    fi
    sleep 5
  done
  record_failure "Cedar policy engine $engine_id did not disappear within 300 seconds"
  return 1
}

delete_policy_engines_named() {
  local ids engine_id policies policy_id ok=0
  if ! ids="$(aws bedrock-agentcore-control list-policy-engines --region "$REGION" \
      --query "policyEngines[?name=='${PE_NAME}'].policyEngineId" --output text 2>/dev/null)"; then
    record_failure "could not enumerate Cedar policy engines named $PE_NAME"
    return 1
  fi
  if empty_text "$ids"; then
    echo "  no policy engine named $PE_NAME"
    return 0
  fi

  for engine_id in $ids; do
    if policies="$(aws bedrock-agentcore-control list-policies \
        --policy-engine-id "$engine_id" --region "$REGION" \
        --query 'policies[].policyId' --output text 2>/dev/null)"; then
      for policy_id in $policies; do
        echo "  deleting Cedar policy $policy_id"
        aws bedrock-agentcore-control delete-policy --policy-engine-id "$engine_id" \
          --policy-id "$policy_id" --region "$REGION" >/dev/null 2>&1 \
          || { record_failure "could not delete Cedar policy $policy_id"; ok=1; }
      done
    else
      record_failure "could not enumerate Cedar policies in $engine_id"
      ok=1
    fi

    if wait_policies_drained "$engine_id"; then
      echo "  deleting Cedar policy engine $engine_id"
      if aws bedrock-agentcore-control delete-policy-engine \
          --policy-engine-id "$engine_id" --region "$REGION" >/dev/null 2>&1; then
        wait_policy_engine_gone "$engine_id" || ok=1
      else
        record_failure "could not delete Cedar policy engine $engine_id"
        ok=1
      fi
    else
      ok=1
    fi
  done
  return "$ok"
}

delete_gateway_role() {
  local err_file="$TMP_WORK/role-get.err" policies policy_name attached policy_arn ok=0
  if aws iam get-role --role-name "$GATEWAY_ROLE_NAME" >/dev/null 2>"$err_file"; then
    if policies="$(aws iam list-role-policies --role-name "$GATEWAY_ROLE_NAME" \
        --query 'PolicyNames' --output text 2>/dev/null)"; then
      for policy_name in $policies; do
        aws iam delete-role-policy --role-name "$GATEWAY_ROLE_NAME" \
          --policy-name "$policy_name" >/dev/null 2>&1 \
          || { record_failure "could not delete inline role policy $policy_name"; ok=1; }
      done
    else
      record_failure "could not enumerate inline policies on $GATEWAY_ROLE_NAME"
      ok=1
    fi
    if attached="$(aws iam list-attached-role-policies --role-name "$GATEWAY_ROLE_NAME" \
        --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null)"; then
      for policy_arn in $attached; do
        aws iam detach-role-policy --role-name "$GATEWAY_ROLE_NAME" \
          --policy-arn "$policy_arn" >/dev/null 2>&1 \
          || { record_failure "could not detach $policy_arn from $GATEWAY_ROLE_NAME"; ok=1; }
      done
    else
      record_failure "could not enumerate managed policies on $GATEWAY_ROLE_NAME"
      ok=1
    fi
    if [[ "$ok" == "0" ]]; then
      aws iam delete-role --role-name "$GATEWAY_ROLE_NAME" >/dev/null 2>&1 \
        || { record_failure "could not delete gateway IAM role $GATEWAY_ROLE_NAME"; ok=1; }
    fi
  elif grep -q 'NoSuchEntity' "$err_file"; then
    echo "  gateway IAM role not present"
  else
    record_failure "could not determine whether gateway IAM role $GATEWAY_ROLE_NAME exists"
    ok=1
  fi
  return "$ok"
}

# --- 1. Protected MCP gateway, legacy gateway, Cedar, and IAM role -------
log "Removing gateways and Cedar authorization resources"
MCP_GATEWAY_OK=1
LEGACY_GATEWAY_OK=1
CEDAR_OK=1
ROLE_OK=1
delete_gateways_named "$MCP_GATEWAY_NAME" "protected MCP gateway" || MCP_GATEWAY_OK=0
delete_gateways_named "$LEGACY_GATEWAY_NAME" "legacy HTTP gateway" || LEGACY_GATEWAY_OK=0

if [[ "$MCP_GATEWAY_OK" == "1" ]]; then
  delete_policy_engines_named || CEDAR_OK=0
else
  record_failure "skipping Cedar engine deletion because the protected MCP gateway remains"
  CEDAR_OK=0
fi

if [[ "$MCP_GATEWAY_OK" == "1" && "$LEGACY_GATEWAY_OK" == "1" && "$CEDAR_OK" == "1" ]]; then
  log "Removing the dedicated gateway IAM role ($GATEWAY_ROLE_NAME)"
  delete_gateway_role || ROLE_OK=0
else
  record_failure "skipping gateway IAM role deletion because dependent resources remain"
  ROLE_OK=0
fi

if [[ "$MCP_GATEWAY_OK" == "1" && "$LEGACY_GATEWAY_OK" == "1" \
      && "$CEDAR_OK" == "1" && "$ROLE_OK" == "1" ]]; then
  rm -f "$ROOT/.phase7-outputs.json"
else
  PHASE7_OK=0
fi

if [[ "$PHASE7_ONLY" == "1" ]]; then
  if [[ "$PHASE7_OK" == "1" && "$FAILURES" == "0" ]]; then
    log "Gateway and Cedar cleanup complete; runtimes and CDK stacks remain."
    exit 0
  fi
  log "Gateway and Cedar cleanup incomplete ($FAILURES failure(s)); local state retained."
  exit 1
fi

repository_exists() {
  local index="$1" repo="${ECR_REPOS[$1]}" err_file="$TMP_WORK/ecr-$1.err"
  if aws ecr describe-repositories --region "$REGION" --repository-names "$repo" \
      >/dev/null 2>"$err_file"; then
    return 0
  fi
  if grep -q 'RepositoryNotFoundException' "$err_file"; then
    return 1
  fi
  record_failure "could not determine whether ECR repository $repo exists"
  RUNTIME_OK[$index]=0
  return 2
}

empty_repository() {
  local index="$1" repo="${ECR_REPOS[$1]}" image_ids response
  while true; do
    if ! image_ids="$(aws ecr list-images --region "$REGION" --repository-name "$repo" \
        --max-results 100 --no-paginate --query 'imageIds' --output json 2>/dev/null)"; then
      record_failure "could not list images in ECR repository $repo"
      RUNTIME_OK[$index]=0
      return 1
    fi
    if python3 - "$image_ids" <<'PY'
import json, sys
sys.exit(0 if not json.loads(sys.argv[1]) else 1)
PY
    then
      return 0
    fi
    echo "  deleting up to 100 images from $repo"
    if ! response="$(aws ecr batch-delete-image --region "$REGION" \
        --repository-name "$repo" --image-ids "$image_ids" --output json 2>/dev/null)"; then
      record_failure "could not delete an image batch from ECR repository $repo"
      RUNTIME_OK[$index]=0
      return 1
    fi
    if ! python3 - "$response" <<'PY'
import json, sys
result = json.loads(sys.argv[1])
sys.exit(1 if result.get("failures") else 0)
PY
    then
      record_failure "ECR reported one or more image deletion failures for $repo"
      RUNTIME_OK[$index]=0
      return 1
    fi
  done
}

stack_exists() {
  local index="$1" stack="${STACK_NAMES[$1]}" err_file="$TMP_WORK/stack-$1.err"
  if aws cloudformation describe-stacks --stack-name "$stack" --region "$REGION" \
      >/dev/null 2>"$err_file"; then
    return 0
  fi
  if grep -qE 'does not exist|ValidationError' "$err_file"; then
    return 1
  fi
  record_failure "could not determine whether CloudFormation stack $stack exists"
  RUNTIME_OK[$index]=0
  return 2
}

# --- 2. Empty all six runtime ECR repositories in API-safe batches -------
log "Emptying ECR repositories for all six AgentCore runtimes"
for ((i=0; i<${#ECR_REPOS[@]}; i++)); do
  if repository_exists "$i"; then
    empty_repository "$i" || true
  else
    status=$?
    [[ "$status" == "1" ]] && echo "  repository already absent: ${ECR_REPOS[$i]}"
  fi
done

# --- 3. Delete all six runtime stacks, retrying transient failures -------
#
# Two failure modes are routine here and must be retried rather than reported:
#
#   NotStabilized — the AgentCore control plane frequently returns "Request timed
#   out while deleting AWS::BedrockAgentCore::Runtime" even though the runtime is
#   in fact deleted. CloudFormation marks the stack DELETE_FAILED; re-issuing the
#   delete then succeeds immediately because the resource is already gone.
#
#   Export in use — a stack holding a CloudFormation export cannot be deleted
#   while another stack still imports it ("Cannot delete export ... as it is in
#   use by ..."). Once the consuming stack is gone, the retry succeeds.
#
# A custom resource (the AgentCore container-build trigger) can also hold a
# delete for a long time before its own timeout releases it, which is why the
# per-attempt waiter result is not treated as final until the last attempt.
STACK_DELETE_ATTEMPTS=3

stack_status() {
  aws cloudformation describe-stacks --stack-name "$1" --region "$REGION" \
    --query 'Stacks[0].StackStatus' --output text 2>/dev/null
}

stack_failure_reason() {
  aws cloudformation describe-stack-events --stack-name "$1" --region "$REGION" \
    --query 'StackEvents[?ResourceStatus==`DELETE_FAILED`].ResourceStatusReason' \
    --output text 2>/dev/null | head -1
}

delete_stack_with_retry() {
  local index="$1" stack="${STACK_NAMES[$1]}" attempt status reason
  for ((attempt=1; attempt<=STACK_DELETE_ATTEMPTS; attempt++)); do
    status="$(stack_status "$stack")"
    if [[ -z "$status" ]]; then
      echo "  deleted: $stack"
      return 0
    fi
    if [[ "$attempt" -gt 1 ]]; then
      reason="$(stack_failure_reason "$stack")"
      [[ -n "$reason" ]] && echo "    previous failure: ${reason:0:160}"
      echo "  retry $attempt/$STACK_DELETE_ATTEMPTS: $stack (status $status)"
    fi
    if ! aws cloudformation delete-stack --stack-name "$stack" --region "$REGION" >/dev/null 2>&1; then
      record_failure "could not request deletion of $stack"
      RUNTIME_OK[$index]=0
      return 1
    fi
    aws cloudformation wait stack-delete-complete --stack-name "$stack" \
      --region "$REGION" >/dev/null 2>&1 || true
    status="$(stack_status "$stack")"
    if [[ -z "$status" ]]; then
      echo "  deleted: $stack"
      return 0
    fi
  done
  # Last resort: a wedged custom resource. The AgentCore container-build trigger
  # is a CloudFormation bookkeeping resource backed by a Lambda; if that Lambda
  # never answers ("CloudFormation did not receive a response from your Custom
  # Resource"), every attempt waits out the full one-hour timeout and the stack
  # can never finish. Retaining only the stuck custom resources lets the stack —
  # and the real AWS resources in it — delete. Nothing chargeable is retained,
  # because a custom resource has no cloud footprint of its own.
  status="$(stack_status "$stack")"
  if [[ "$status" == "DELETE_FAILED" ]]; then
    local stuck
    stuck="$(aws cloudformation describe-stack-resources --stack-name "$stack" --region "$REGION" \
      --query 'StackResources[?ResourceType==`AWS::CloudFormation::CustomResource` && ResourceStatus==`DELETE_FAILED`].LogicalResourceId' \
      --output text 2>/dev/null)"
    if ! empty_text "$stuck"; then
      warn "  retaining wedged custom resource(s) so $stack can finish: $stuck"
      # shellcheck disable=SC2086
      if aws cloudformation delete-stack --stack-name "$stack" --region "$REGION" \
          --retain-resources $stuck >/dev/null 2>&1; then
        aws cloudformation wait stack-delete-complete --stack-name "$stack" \
          --region "$REGION" >/dev/null 2>&1 || true
        if [[ -z "$(stack_status "$stack")" ]]; then
          echo "  deleted: $stack (custom resource retained)"
          return 0
        fi
      fi
    fi
  fi

  reason="$(stack_failure_reason "$stack")"
  record_failure "$stack did not reach DELETE_COMPLETE after $STACK_DELETE_ATTEMPTS attempts (status ${status:-unknown})"
  [[ -n "$reason" ]] && warn "  reason: ${reason:0:220}"
  RUNTIME_OK[$index]=0
  return 1
}

log "Deleting all six AgentCore runtime stacks"
for ((i=0; i<${#STACK_NAMES[@]}; i++)); do
  if stack_exists "$i"; then
    delete_stack_with_retry "$i" || true
  else
    status=$?
    [[ "$status" == "1" ]] && echo "  stack already absent: ${STACK_NAMES[$i]}"
  fi
done

# A runtime left behind after its stack is gone (or after a failed delete) is
# chargeable and would also block a redeploy, so report it explicitly rather
# than letting stack status stand in for the runtime's real state.
log "Verifying no project AgentCore runtimes remain"
for ((i=0; i<${#RUNTIME_NAMES[@]}; i++)); do
  if remaining="$(aws bedrock-agentcore-control list-agent-runtimes --region "$REGION" \
      --query "agentRuntimes[?agentRuntimeName=='${RUNTIME_NAMES[$i]}'].agentRuntimeName" \
      --output text 2>/dev/null)"; then
    if ! empty_text "$remaining"; then
      record_failure "AgentCore runtime still present: ${RUNTIME_NAMES[$i]}"
      RUNTIME_OK[$i]=0
    fi
  else
    record_failure "could not verify whether runtime ${RUNTIME_NAMES[$i]} was removed"
    RUNTIME_OK[$i]=0
  fi
done

# --- 4. Delete any ECR repositories left after stack deletion ------------
log "Deleting leftover AgentCore ECR repositories"
for ((i=0; i<${#ECR_REPOS[@]}; i++)); do
  if repository_exists "$i"; then
    echo "  deleting ${ECR_REPOS[$i]}"
    aws ecr delete-repository --region "$REGION" \
      --repository-name "${ECR_REPOS[$i]}" >/dev/null 2>&1 \
      || { record_failure "could not delete ECR repository ${ECR_REPOS[$i]}"; RUNTIME_OK[$i]=0; }
  fi
done

# Remove each runtime's ignored local state and staged shared copies only when
# its deterministic stack and repository cleanup completed without failure.
for ((i=0; i<${#RUNTIME_DIRS[@]}; i++)); do
  if [[ "${RUNTIME_OK[$i]}" == "1" ]]; then
    rm -rf "${RUNTIME_DIRS[$i]}/agentcore/.cli"
    case "$i" in
      0)
        rm -rf "$ROOT/agents/aievalagent-fsi/app/aievalagent_fsi/agent_under_test"
        rm -rf "$ROOT/agents/aievalagent-fsi/app/aievalagent_fsi/langfuse_otel"
        ;;
      1)
        rm -rf "$ROOT/agents/aievaldemorunner-fsi/app/aievaldemorunner_fsi/agent_under_test"
        ;;
      3) rm -rf "$ROOT/agents/fsi-equities-agent/app/equities/langfuse_otel" ;;
      4) rm -rf "$ROOT/agents/fsi-fi-agent/app/fi/langfuse_otel" ;;
      5) rm -rf "$ROOT/agents/fsi-orchestrator/app/orchestrator/langfuse_otel" ;;
    esac
  else
    warn "retaining local state for ${RUNTIME_LABELS[$i]} because remote cleanup failed"
  fi
done

# Do not remove the shared data/auth/observability infrastructure while any
# runtime or gateway cleanup is unresolved. Keeping it makes diagnosis and a
# safe retry possible instead of turning a partial teardown into data loss.
RUNTIMES_OK=1
for ((i=0; i<${#RUNTIME_OK[@]}; i++)); do
  [[ "${RUNTIME_OK[$i]}" == "1" ]] || RUNTIMES_OK=0
done
if [[ "$PHASE7_OK" != "1" || "$RUNTIMES_OK" != "1" || "$FAILURES" != "0" ]]; then
  log "Skipping main CDK teardown because prerequisite cleanup is incomplete"
  cat <<EOF

  $FAILURES cleanup operation(s) failed. Main CDK stacks and related local state
  were retained so cleanup can be diagnosed and retried safely.
EOF
  exit 1
fi

# --- 5. Main CDK stacks --------------------------------------------------
log "Destroying the main CDK stacks (8 stacks; WAF is in us-east-1)"
# allowedIp is only a synthesis input. No Secrets Manager force-delete command
# is used; normal CDK removal/recovery behavior remains in effect.
if ( cd "$ROOT/cdk" && npx cdk destroy --all --force -c allowedIp=0.0.0.0/0 ); then
  CDK_EXIT=0
  rm -f "$ROOT/.deploy-outputs.json"
else
  CDK_EXIT=$?
  record_failure "main CDK destroy failed with exit $CDK_EXIT"
fi

# --- 6. CloudWatch log groups --------------------------------------------
# Nothing else deletes these. CloudFormation leaves behind the log groups it
# created, AgentCore creates runtime/CodeBuild groups outside any stack, and
# they are retained indefinitely — so each deploy/destroy cycle leaves another
# generation (a teardown of this deployment found 49, across three generations
# of the runner alone). The storage cost is small; the problem is that teardown
# then is not actually complete, which is not a claim this script should make.
#
# Matching is exact rather than by loose prefix, because loose prefixes are how
# teardown code deletes someone else's workload. "fsifi_fsifi" must not match
# "fsifiagent_fsifiagent", and with PROJECT=foo-e1 nothing belonging to PROJECT
# foo may be touched. Anything not positively identified is left alone.
log "Removing CloudWatch log groups left behind by CloudFormation and AgentCore"
LOG_DELETED=0
LOG_FAILED=0
while IFS= read -r group; do
  [[ -n "$group" ]] || continue
  if aws logs delete-log-group --log-group-name "$group" --region "$REGION" >/dev/null 2>&1; then
    LOG_DELETED=$((LOG_DELETED + 1))
  else
    LOG_FAILED=$((LOG_FAILED + 1))
  fi
done < <(
  aws logs describe-log-groups --region "$REGION" \
      --query 'logGroups[].logGroupName' --output text 2>/dev/null \
    | tr '\t' '\n' \
    | PROJECT="$PROJECT" python3 -c '
import os, sys

project = os.environ["PROJECT"]
runtimes = ["aievalagentfsi_aievalagentfsi", "aievaldemorunner_aievaldemorunner",
            "aievalriskmcp_aievalriskmcp", "fsiequities_fsiequities",
            "fsifi_fsifi", "fsiorchestrator_fsiorchestrator"]
stacks = ["AgentCore-aievalagentfsi-default", "AgentCore-aievaldemorunner-default",
          "AgentCore-aievalriskmcp-default", "AgentCore-fsiequities-default",
          "AgentCore-fsifi-default", "AgentCore-fsiorchestrator-default"]

def ours(name):
    if any(name.startswith("/aws/bedrock-agentcore/runtimes/%s-" % r) for r in runtimes):
        return True
    if any(name == "/aws/codebuild/%s-container-builder" % s for s in stacks):
        return True
    if name.startswith("/aws/lambda/AgentCore-"):
        # CloudFormation truncates the stack name, so require the truncated head
        # to be a real prefix of one of OUR stack names.
        head = name[len("/aws/lambda/AgentCore-"):].split("-Application")[0]
        return bool(head) and any(
            s[len("AgentCore-"):].startswith(head) for s in stacks)
    return (name.startswith("/aws/lambda/%s-" % project)
            or name == "/aws/lambda/%s" % project
            or name.startswith("%s-" % project))

for line in sys.stdin:
    name = line.strip()
    if name and ours(name):
        print(name)
'
)
if [[ "$LOG_FAILED" != "0" ]]; then
  warn "removed $LOG_DELETED log group(s); $LOG_FAILED could not be deleted"
else
  echo "  removed $LOG_DELETED log group(s)"
fi

if [[ "$FAILURES" == "0" ]]; then
  log "Teardown complete"
  cat <<EOF

  Removed: protected MCP gateway, any legacy HTTP gateway, Cedar resources,
           gateway IAM role, all six AgentCore runtime stacks and ECR repos,
           all eight main CDK stacks, and the CloudWatch log groups they left.

  Secrets Manager secrets follow the CDK/service recovery behavior; this script
  does not force-delete them. A secret still inside its recovery window keeps
  its name, which can block an immediate redeploy of the same PROJECT.
EOF
  exit 0
fi

log "Teardown incomplete"
cat <<EOF

  $FAILURES cleanup operation(s) failed. Related local state was retained where
  possible so cleanup can be retried. Review the warnings above.
  Main CDK destroy exit: ${CDK_EXIT:-not-run}
EOF
exit 1

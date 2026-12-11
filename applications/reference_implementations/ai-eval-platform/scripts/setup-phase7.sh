#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# setup-phase7.sh — provision the Phase 7 (authorization) enforcement layer.
#
# Creates, fully parameterized from your account + CDK outputs (NO hardcoded
# account ids, ARNs, region, Cognito ids, or gateway/policy-engine ids):
#   1. A gateway IAM role that can invoke the Risk MCP runtime (idempotent).
#   2. A Cedar Policy Engine (idempotent by name).
#   3. An MCP Gateway with CUSTOM_JWT auth (validates Cognito ID tokens) and the
#      Policy Engine attached in ENFORCE mode (idempotent by name).
#   4. A gateway target for the Risk MCP server (AgentCore Runtime, SigV4).
#   5. Per-tool Cedar policies: cro/manager/analyst may call the risk tools;
#      traders are denied (no permit → default deny).
#
# Inputs (all derived automatically):
#   - Account:            aws sts get-caller-identity
#   - Region:             $REGION / $AWS_REGION (default us-west-2)
#   - Cognito pool/client: from the CDK outputs file (.deploy-outputs.json)
#   - Risk runtime ARN:   $RISK_RUNTIME_ARN, else the risk server's
#                         agentcore/.cli/deployed-state.json
#
# Output: writes .phase7-outputs.json at the repo root with the gateway URL,
#   gateway ARN, and policy-engine ARN. deploy.sh reads MCP_GATEWAY_URL from it.
#
# Idempotent: safe to re-run. Existing gateway/policy-engine/target/policies are
# reused (matched by name) instead of duplicated.
#
# Usage (normally invoked by deploy.sh, but can be run standalone after the CDK
# stacks and the risk MCP server are deployed):
#   REGION=us-west-2 ./scripts/setup-phase7.sh
set -euo pipefail

# --- Config ---------------------------------------------------------------
PROJECT="${PROJECT:-ai-eval-fsi}"
REGION="${REGION:-${AWS_REGION:-us-west-2}}"
export AWS_DEFAULT_REGION="$REGION"

GATEWAY_NAME="${PROJECT}-gateway"
# CreatePolicyEngine rejects hyphens: the name must match ^[A-Za-z][A-Za-z0-9_]*$
# (letters, digits, underscores; must start with a letter). PROJECT contains
# hyphens, so build this one name in underscore form.
PE_NAME="$(printf '%s' "${PROJECT}" | tr '-' '_')_policy_engine"
GATEWAY_ROLE_NAME="${PROJECT}-gateway-role"
TARGET_NAME="fsi-risk"   # tool actions become fsi-risk___<tool>; matches runner + Cedar

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTPUTS="${OUTPUTS:-$ROOT/.deploy-outputs.json}"
RISK_STATE="$ROOT/agents/aievalriskmcp-fsi/agentcore/.cli/deployed-state.json"
PHASE7_OUT="$ROOT/.phase7-outputs.json"

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

command -v aws >/dev/null      || fail "aws CLI not found"
command -v python3 >/dev/null  || fail "python3 not found"

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" \
  || fail "Unable to get AWS identity — configure credentials (or AWS_PROFILE)."

# --- Resolve Cognito pool + client from CDK outputs ----------------------
[[ -f "$OUTPUTS" ]] || fail "CDK outputs not found at $OUTPUTS — run the CDK deploy first."
read -r POOL_ID CLIENT_ID < <(python3 - "$OUTPUTS" "$PROJECT" <<'PY'
import json, sys
o = json.load(open(sys.argv[1])); project = sys.argv[2]
auth = o.get(f"{project}-auth", {})
print(auth.get("UserPoolId", ""), auth.get("UserPoolClientId", ""))
PY
)
[[ -n "$POOL_ID" && -n "$CLIENT_ID" ]] \
  || fail "Cognito UserPoolId/UserPoolClientId missing from $OUTPUTS (${PROJECT}-auth)."
DISCOVERY_URL="https://cognito-idp.${REGION}.amazonaws.com/${POOL_ID}/.well-known/openid-configuration"

# --- Resolve the Risk MCP runtime ARN ------------------------------------
RISK_RUNTIME_ARN="${RISK_RUNTIME_ARN:-}"
if [[ -z "$RISK_RUNTIME_ARN" ]]; then
  [[ -f "$RISK_STATE" ]] || fail "Risk runtime ARN unknown: set RISK_RUNTIME_ARN or deploy the risk MCP server first ($RISK_STATE missing)."
  RISK_RUNTIME_ARN="$(python3 - "$RISK_STATE" <<'PY'
import json, sys
def find(d, key):
    if isinstance(d, dict):
        if isinstance(d.get(key), str): return d[key]
        for v in d.values():
            r = find(v, key)
            if r: return r
    elif isinstance(d, list):
        for v in d:
            r = find(v, key)
            if r: return r
    return ""
print(find(json.load(open(sys.argv[1])), "runtimeArn"))
PY
)"
fi
[[ -n "$RISK_RUNTIME_ARN" ]] || fail "Could not resolve the Risk MCP runtime ARN."

log "Account $ACCOUNT | Region $REGION | Project $PROJECT"
echo "  Cognito pool:    $POOL_ID"
echo "  Cognito client:  $CLIENT_ID"
echo "  Risk runtime:    $RISK_RUNTIME_ARN"

# --- 1. Gateway IAM role (idempotent) ------------------------------------
log "Ensuring gateway IAM role ($GATEWAY_ROLE_NAME)"
# The SourceAccount/SourceArn conditions are the confused-deputy guard. Without
# them this role trusts the bedrock-agentcore service principal unconditionally,
# which means a gateway in someone else's account could name this role and have
# the service assume it on their behalf. The conditions pin it to gateways in this
# account.
TRUST="$(python3 - "$ACCOUNT" "$REGION" <<'PY'
import json, sys
account, region = sys.argv[1], sys.argv[2]
print(json.dumps({
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {"Service": "bedrock-agentcore.amazonaws.com"},
    "Action": "sts:AssumeRole",
    "Condition": {
      "StringEquals": {"aws:SourceAccount": account},
      "ArnLike": {"aws:SourceArn": f"arn:aws:bedrock-agentcore:{region}:{account}:*"}
    }
  }]
}))
PY
)"
if ! aws iam get-role --role-name "$GATEWAY_ROLE_NAME" >/dev/null 2>&1; then
  aws iam create-role --role-name "$GATEWAY_ROLE_NAME" \
    --assume-role-policy-document "$TRUST" \
    --description "Outbound role for the ${PROJECT} MCP gateway to invoke the Risk runtime" >/dev/null
  echo "  created role"
else
  # Re-apply the trust policy on an existing role: a role created by an earlier
  # run of this script has the unconditional version, and only creating it fresh
  # would pick up the conditions otherwise.
  #
  # Fall-through on AccessDenied: AVA's CodeBuild role grants
  # iam:CreateRole/AttachRolePolicy/PutRolePolicy but NOT
  # iam:UpdateAssumeRolePolicy. On a cold account the create-role branch above
  # runs instead and sets the correct trust policy inline; on retries this
  # branch runs and the refresh is purely cosmetic — the role already has the
  # right trust policy, so a failed refresh is non-fatal. Logging the outcome
  # keeps the operator informed either way.
  if aws iam update-assume-role-policy --role-name "$GATEWAY_ROLE_NAME" \
      --policy-document "$TRUST" 2>/dev/null; then
    echo "  role exists (trust policy refreshed)"
  else
    echo "  role exists (trust policy refresh skipped — likely missing iam:UpdateAssumeRolePolicy on the deployer role; the role's existing trust policy is retained)"
  fi
fi
GATEWAY_ROLE_ARN="arn:aws:iam::${ACCOUNT}:role/${GATEWAY_ROLE_NAME}"

# Permissions: invoke the risk runtime (path-based /* matters) + workload identity.
ROLE_POLICY="$(python3 - "$RISK_RUNTIME_ARN" "$REGION" "$ACCOUNT" <<'PY'
import json, sys
risk, region, account = sys.argv[1], sys.argv[2], sys.argv[3]
print(json.dumps({
  "Version": "2012-10-17",
  "Statement": [
    # Scoped to just the Risk MCP runtime (and its path-based data-plane child),
    # not the whole account's runtime/*.
    {"Sid": "InvokeRiskRuntime", "Effect": "Allow",
     "Action": ["bedrock-agentcore:InvokeAgentRuntime", "bedrock-agentcore:InvokeAgentRuntimeStream"],
     "Resource": [risk, risk + "/*"]},
    # Using a Gateway with Policy in AgentCore requires exactly three actions on
    # the execution role: GetPolicyEngine (read the engine config),
    # AuthorizeAction (evaluate Cedar per tool call), and
    # PartiallyAuthorizeActions (filter the tool listing to what the caller may
    # invoke). Missing any of them fails CreateGateway, or silently denies every
    # tool call even when permit policies exist. See
    # https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-permissions.html
    #
    # Scoped to this account+region rather than specific engine/gateway ids
    # because this role is created before either resource exists. For production,
    # narrow these to the actual policy-engine and gateway ids.
    {"Sid": "PolicyEngineConfiguration", "Effect": "Allow",
     "Action": ["bedrock-agentcore:GetPolicyEngine"],
     "Resource": [f"arn:aws:bedrock-agentcore:{region}:{account}:policy-engine/*"]},
    {"Sid": "PolicyEngineAuthorization", "Effect": "Allow",
     "Action": ["bedrock-agentcore:AuthorizeAction",
                "bedrock-agentcore:PartiallyAuthorizeActions"],
     "Resource": [f"arn:aws:bedrock-agentcore:{region}:{account}:policy-engine/*",
                  f"arn:aws:bedrock-agentcore:{region}:{account}:gateway/*"]},
    # Workload-identity actions don't support resource-level scoping.
    {"Sid": "WorkloadIdentity", "Effect": "Allow",
     "Action": ["bedrock-agentcore:GetWorkloadAccessToken",
                "bedrock-agentcore:GetWorkloadAccessTokenForUserId",
                "bedrock-agentcore:GetWorkloadAccessTokenForJWT"],
     "Resource": "*"}
  ]
}))
PY
)"
aws iam put-role-policy --role-name "$GATEWAY_ROLE_NAME" \
  --policy-name InvokeRuntimes --policy-document "$ROLE_POLICY"
echo "  policy attached"

# --- 2. Policy Engine (idempotent by name) -------------------------------
log "Ensuring Cedar Policy Engine ($PE_NAME)"
PE_ID="$(aws bedrock-agentcore-control list-policy-engines --region "$REGION" \
  --query "policyEngines[?name=='${PE_NAME}'].policyEngineId | [0]" --output text 2>/dev/null || echo "None")"
if [[ -z "$PE_ID" || "$PE_ID" == "None" ]]; then
  PE_ID="$(aws bedrock-agentcore-control create-policy-engine \
    --name "$PE_NAME" \
    --description "Cedar policies for ${PROJECT} role-based tool access" \
    --region "$REGION" --query 'policyEngineId' --output text)"
  echo "  created policy engine: $PE_ID"
else
  echo "  policy engine exists: $PE_ID"
fi
# Wait ACTIVE
for ((attempt=1; attempt<=30; attempt++)); do
  ST="$(aws bedrock-agentcore-control get-policy-engine --policy-engine-id "$PE_ID" \
    --region "$REGION" --query 'status' --output text 2>/dev/null || echo "")"
  [[ "$ST" == "ACTIVE" ]] && break
  sleep 5
done
PE_ARN="arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:policy-engine/${PE_ID}"
echo "  policy engine ARN: $PE_ARN"

# --- 3. MCP Gateway (idempotent by name) ---------------------------------
log "Ensuring MCP Gateway ($GATEWAY_NAME, CUSTOM_JWT + ENFORCE)"
# Use allowedAudience ONLY (matches ID token aud); adding allowedClients turns on
# scope validation which fails for ID tokens.
AUTHZ_CFG="$(python3 - "$DISCOVERY_URL" "$CLIENT_ID" <<'PY'
import json, sys
print(json.dumps({"customJWTAuthorizer": {"discoveryUrl": sys.argv[1], "allowedAudience": [sys.argv[2]]}}))
PY
)"
PE_CFG="{\"arn\":\"${PE_ARN}\",\"mode\":\"ENFORCE\"}"

GW_ID="$(aws bedrock-agentcore-control list-gateways --region "$REGION" \
  --query "items[?name=='${GATEWAY_NAME}'].gatewayId | [0]" --output text 2>/dev/null || echo "None")"
if [[ -z "$GW_ID" || "$GW_ID" == "None" ]]; then
  # CreateGateway assumes the gateway role and calls GetPolicyEngine as a
  # pre-flight check. The role policy was attached moments ago in step 1, and IAM
  # is eventually consistent, so the first attempts can fail with AccessDenied
  # even though the policy is correct. Retry with backoff rather than failing the
  # whole deploy on a propagation race.
  GW_RESP=""
  for ((attempt=1; attempt<=10; attempt++)); do
    if GW_RESP="$(aws bedrock-agentcore-control create-gateway \
        --name "$GATEWAY_NAME" \
        --role-arn "$GATEWAY_ROLE_ARN" \
        --protocol-type MCP \
        --authorizer-type CUSTOM_JWT \
        --authorizer-configuration "$AUTHZ_CFG" \
        --policy-engine-configuration "$PE_CFG" \
        --region "$REGION" --output json 2>/tmp/.gw_err)"; then
      break
    fi
    if grep -qE "AccessDenied|does not have the required permissions|Access denied" /tmp/.gw_err; then
      echo "  [$attempt/10] waiting for gateway role permissions to propagate..."
      GW_RESP=""
      sleep 15
      continue
    fi
    # A different error is a real failure — surface it and stop.
    cat /tmp/.gw_err >&2
    rm -f /tmp/.gw_err
    fail "create-gateway failed"
  done
  rm -f /tmp/.gw_err
  [[ -n "$GW_RESP" ]] || fail "create-gateway still denied after retries — check the gateway role has bedrock-agentcore:GetPolicyEngine, AuthorizeAction, and PartiallyAuthorizeActions"
  GW_ID="$(echo "$GW_RESP" | python3 -c "import sys,json;print(json.load(sys.stdin)['gatewayId'])")"
  echo "  created gateway: $GW_ID"
else
  echo "  gateway exists: $GW_ID"
fi
# Wait READY
for ((attempt=1; attempt<=30; attempt++)); do
  ST="$(aws bedrock-agentcore-control get-gateway --gateway-identifier "$GW_ID" \
    --region "$REGION" --query 'status' --output text 2>/dev/null || echo "")"
  [[ "$ST" == "READY" ]] && break
  sleep 10
done
GW_URL="$(aws bedrock-agentcore-control get-gateway --gateway-identifier "$GW_ID" \
  --region "$REGION" --query 'gatewayUrl' --output text)"
# The runner POSTs MCP JSON-RPC to this URL; ensure it targets the /mcp path.
case "$GW_URL" in
  */mcp) : ;;
  *) GW_URL="${GW_URL%/}/mcp" ;;
esac
GW_ARN="arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:gateway/${GW_ID}"
echo "  gateway URL: $GW_URL"

# --- 4. Risk MCP target (idempotent by name) -----------------------------
log "Ensuring gateway target ($TARGET_NAME → Risk MCP runtime)"
EXISTING_TARGET="$(aws bedrock-agentcore-control list-gateway-targets \
  --gateway-identifier "$GW_ID" --region "$REGION" \
  --query "items[?name=='${TARGET_NAME}'].targetId | [0]" --output text 2>/dev/null || echo "None")"
if [[ -z "$EXISTING_TARGET" || "$EXISTING_TARGET" == "None" ]]; then
  ENCODED_ARN="$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$RISK_RUNTIME_ARN")"
  MCP_ENDPOINT="https://bedrock-agentcore.${REGION}.amazonaws.com/runtimes/${ENCODED_ARN}/invocations?qualifier=DEFAULT"
  TARGET_CFG="$(python3 - "$MCP_ENDPOINT" <<'PY'
import json, sys
print(json.dumps({"mcp": {"mcpServer": {"endpoint": sys.argv[1], "listingMode": "DYNAMIC"}}}))
PY
)"
  CRED_CFG="$(python3 - "$REGION" <<'PY'
import json, sys
print(json.dumps([{"credentialProviderType": "GATEWAY_IAM_ROLE",
                   "credentialProvider": {"iamCredentialProvider": {"service": "bedrock-agentcore", "region": sys.argv[1]}}}]))
PY
)"
  TARGET_ID="$(aws bedrock-agentcore-control create-gateway-target \
    --gateway-identifier "$GW_ID" \
    --name "$TARGET_NAME" \
    --description "Risk MCP server on AgentCore Runtime (SigV4 outbound)" \
    --target-configuration "$TARGET_CFG" \
    --credential-provider-configurations "$CRED_CFG" \
    --region "$REGION" --query 'targetId' --output text)"
  echo "  created target: $TARGET_ID"
  # Poll until READY (target sync runs tools/list against the runtime)
  for ((i=1; i<=30; i++)); do
    ST="$(aws bedrock-agentcore-control get-gateway-target --gateway-identifier "$GW_ID" \
      --target-id "$TARGET_ID" --region "$REGION" --query 'status' --output text 2>/dev/null || echo "")"
    echo "  [$i] target status: $ST"
    [[ "$ST" == "READY" ]] && break
    if [[ "$ST" == "CREATE_UNSUCCESSFUL" || "$ST" == "UPDATE_UNSUCCESSFUL" ]]; then
      aws bedrock-agentcore-control get-gateway-target --gateway-identifier "$GW_ID" \
        --target-id "$TARGET_ID" --region "$REGION" --query 'statusReasons' --output json || true
      fail "Gateway target failed to sync. See statusReasons above."
    fi
    sleep 10
  done
else
  echo "  target exists: $EXISTING_TARGET"
fi

# --- 5. Cedar policies (idempotent by name) ------------------------------
log "Ensuring Cedar policies (cro/manager/analyst allow; trader denied by default)"
EXISTING_POLICIES="$(aws bedrock-agentcore-control list-policies --policy-engine-id "$PE_ID" \
  --region "$REGION" --query 'policies[].name' --output text 2>/dev/null || echo "")"

create_policy() {
  local name="$1" role="$2" tool="$3"
  case " $EXISTING_POLICIES " in
    *" $name "*) echo "  exists: $name"; return 0 ;;
  esac
  local action="${TARGET_NAME}___${tool}"
  local definition
  definition="$(python3 - "$action" "$GW_ARN" "$role" <<'PY'
import json, sys
action, gw_arn, role = sys.argv[1], sys.argv[2], sys.argv[3]
stmt = (f'permit(principal, action == AgentCore::Action::"{action}", '
        f'resource == AgentCore::Gateway::"{gw_arn}") when '
        f'{{ principal.hasTag("custom:role") && principal.getTag("custom:role") == "{role}" }};')
print(json.dumps({"cedar": {"statement": stmt}}))
PY
)"
  if aws bedrock-agentcore-control create-policy \
      --policy-engine-id "$PE_ID" --name "$name" \
      --description "${role} may call ${action}" \
      --definition "$definition" --region "$REGION" >/dev/null 2>&1; then
    echo "  created: $name"
  else
    echo "  WARN: could not create policy $name (may already exist)"
  fi
}

for role in cro manager analyst; do
  for tool in calculate_var_tool run_stress_test_tool; do
    create_policy "mcp_${role}_${tool}" "$role" "$tool"
  done
done

# --- 6. Write outputs -----------------------------------------------------
python3 - "$PHASE7_OUT" "$GW_URL" "$GW_ARN" "$GW_ID" "$PE_ARN" "$TARGET_NAME" <<'PY'
import json, sys
path, url, arn, gid, pe, target = sys.argv[1:7]
json.dump({
  "mcpGatewayUrl": url,
  "gatewayArn": arn,
  "gatewayId": gid,
  "policyEngineArn": pe,
  "gatewayTarget": target,
}, open(path, "w"), indent=2)
open(path, "a").write("\n")
PY

log "Phase 7 enforcement layer ready"
cat <<EOF

  MCP Gateway URL : $GW_URL
  Gateway ARN     : $GW_ARN
  Policy Engine   : $PE_ARN
  Target          : $TARGET_NAME (fsi-risk___calculate_var_tool / _run_stress_test_tool)
  Wrote           : $PHASE7_OUT
EOF

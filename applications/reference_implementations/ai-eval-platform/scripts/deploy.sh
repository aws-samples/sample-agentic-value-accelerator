#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# deploy.sh — one-command deploy for the FSI agent evaluation sample.
#
# Deploys the CDK infrastructure (8 stacks), all six AgentCore runtimes
# (trade-operations agent, eval runner, Risk MCP server, Equities specialist,
# Fixed Income specialist, and routing orchestrator), and one protected MCP
# gateway backed by Cedar. It auto-wires IAM, environment values, and ARNs from
# deployment outputs without requiring hand-edited account or resource values.
#
# Usage:
#   ./scripts/deploy.sh                 # deploy everything
#   ./scripts/deploy.sh --infra-only    # CDK stacks only; skip runtimes/gateway
#   ./scripts/deploy.sh -h|--help       # show this help without calling AWS
#   REGION=us-west-2 AWS_PROFILE=myprofile ./scripts/deploy.sh
#
# Prerequisites: run ./scripts/preflight.sh first (tools, bootstrap, model access).
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./scripts/deploy.sh [--infra-only] [-h|--help]

  --infra-only  Deploy only the eight main CDK stacks.
  -h, --help    Show this help and exit without calling AWS.
EOF
}

INFRA_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --infra-only) INFRA_ONLY=1 ;;
    -h|--help)    usage; exit 0 ;;
    *)
      printf 'ERROR: unknown argument: %s\n' "$arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# --- Config: six runtimes and one protected MCP gateway ------------------
# PROJECT prefixes every stack and named resource. Override it to deploy a
# second, isolated copy in the same account (for example a test deployment that
# must not touch an existing one):
#   PROJECT=ai-eval-fsi-e1 REGION=us-east-1 ./scripts/deploy.sh
# It is exported because the CDK app and setup-phase7.sh both read it.
PROJECT="${PROJECT:-ai-eval-fsi}"
export PROJECT
REGION="${REGION:-${AWS_REGION:-us-west-2}}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CDK_DIR="$ROOT/cdk"
RUNNER_DIR="$ROOT/agents/aievaldemorunner-fsi"
RISK_DIR="$ROOT/agents/aievalriskmcp-fsi"
AGENT_DIR="$ROOT/agents/aievalagent-fsi"
EQUITIES_DIR="$ROOT/agents/fsi-equities-agent"
FI_DIR="$ROOT/agents/fsi-fi-agent"
ORCH_DIR="$ROOT/agents/fsi-orchestrator"
SHARED_PKG="$ROOT/agents/shared/agent_under_test"
LANGFUSE_OTEL_PKG="$ROOT/agents/shared/langfuse_otel"
OUTPUTS="$ROOT/.deploy-outputs.json"
PHASE7_OUT="$ROOT/.phase7-outputs.json"

# CDK + AWS use this region for the non-WAF stacks (WAF is pinned to us-east-1 in code).
export AWS_DEFAULT_REGION="$REGION"
export CDK_DEFAULT_REGION="$REGION"

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

# agentcore deploy requires live values in tracked configuration files. Preserve
# all twelve tracked files before the first rewrite and restore their exact bytes
# whether deployment succeeds or fails, so a deploy never dirties the sample.
AGENTCORE_CONFIG_FILES=(
  "$AGENT_DIR/agentcore/agentcore.json"
  "$AGENT_DIR/agentcore/aws-targets.json"
  "$RUNNER_DIR/agentcore/agentcore.json"
  "$RUNNER_DIR/agentcore/aws-targets.json"
  "$RISK_DIR/agentcore/agentcore.json"
  "$RISK_DIR/agentcore/aws-targets.json"
  "$EQUITIES_DIR/agentcore/agentcore.json"
  "$EQUITIES_DIR/agentcore/aws-targets.json"
  "$FI_DIR/agentcore/agentcore.json"
  "$FI_DIR/agentcore/aws-targets.json"
  "$ORCH_DIR/agentcore/agentcore.json"
  "$ORCH_DIR/agentcore/aws-targets.json"
)
CONFIG_BACKUP_DIR=""
restore_agentcore_configs() {
  local status=$?
  local restore_failed=0
  local i=0
  trap - EXIT
  if [[ -n "$CONFIG_BACKUP_DIR" && -d "$CONFIG_BACKUP_DIR" ]]; then
    for config_file in "${AGENTCORE_CONFIG_FILES[@]}"; do
      cp -p "$CONFIG_BACKUP_DIR/$i" "$config_file" || restore_failed=1
      i=$((i + 1))
    done
    rm -rf "$CONFIG_BACKUP_DIR" || restore_failed=1
  fi
  if [[ "$restore_failed" == "1" ]]; then
    printf '\n\033[1;31mERROR: could not restore one or more AgentCore configuration files\033[0m\n' >&2
    [[ "$status" == "0" ]] && status=1
  fi
  exit "$status"
}

CONFIG_BACKUP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/${PROJECT}-agentcore-configs.XXXXXX")" \
  || fail "Could not create temporary AgentCore configuration backup."
i=0
for config_file in "${AGENTCORE_CONFIG_FILES[@]}"; do
  [[ -f "$config_file" ]] || fail "Tracked AgentCore configuration missing: $config_file"
  cp -p "$config_file" "$CONFIG_BACKUP_DIR/$i" \
    || fail "Could not snapshot AgentCore configuration: $config_file"
  i=$((i + 1))
done
trap restore_agentcore_configs EXIT

# Stage the shared agent-under-test package into each container build context.
# A Dockerfile cannot COPY from outside its own context, and both agent images
# build with `COPY . .` from their app directory -- so the single definition of
# the tools and prompts has to be copied in before `agentcore deploy`. This is
# what keeps the evaluated agent and the deployed agent identical instead of
# letting two hand-maintained copies drift apart.
stage_shared() {
  local dest="$1"
  [[ -d "$SHARED_PKG" ]] || fail "shared package missing: $SHARED_PKG"
  rm -rf "$dest/agent_under_test"
  cp -R "$SHARED_PKG" "$dest/agent_under_test"
  find "$dest/agent_under_test" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
  printf '    staged agent_under_test -> %s\n' "${dest#$ROOT/}"
}

# Stage the Langfuse span exporter into an agent's build context, for the same
# reason as above: a Dockerfile cannot COPY from outside its own context. Every
# agent that is evaluated from its telemetry needs this, because it is what
# actually gets the spans to the backend the evaluation reads.
stage_langfuse_otel() {
  local dest="$1"
  [[ -d "$LANGFUSE_OTEL_PKG" ]] || fail "shared package missing: $LANGFUSE_OTEL_PKG"
  rm -rf "$dest/langfuse_otel"
  cp -R "$LANGFUSE_OTEL_PKG" "$dest/langfuse_otel"
  find "$dest/langfuse_otel" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
  printf '    staged langfuse_otel -> %s\n' "${dest#$ROOT/}"
}

# Deploy one agentcore package and echo its runtime ARN.
#
# Used for the multi-agent tier. Each package gets its aws-targets.json written
# fresh (account + region are never committed), its envVars replaced with the
# key=value pairs passed in, then `agentcore deploy`. The runtime ARN is read back
# out of the CLI's deployed-state.json.
#
# Usage: agent_arn="$(deploy_agentcore "$DIR" "KEY=value" "KEY2=value2" ...)"
deploy_agentcore() {
  local dir="$1"; shift
  cat > "$dir/agentcore/aws-targets.json" <<JSON
[
  { "name": "default", "account": "$ACCOUNT", "region": "$REGION" }
]
JSON
  python3 - "$dir/agentcore/agentcore.json" "$@" <<'PY_ENV'
import json, sys
path, pairs = sys.argv[1], sys.argv[2:]
cfg = json.load(open(path))
env = {}
for pair in pairs:
    if "=" in pair:
        k, v = pair.split("=", 1)
        env[k] = v
cfg["runtimes"][0]["envVars"] = [{"name": k, "value": v} for k, v in env.items()]
json.dump(cfg, open(path, "w"), indent=2)
open(path, "a").write("\n")
PY_ENV
  # The CLI scaffolds agentcore/cdk on first deploy; only pre-install if present.
  [[ -f "$dir/agentcore/cdk/package.json" ]] && ( cd "$dir/agentcore/cdk" && npm ci --silent )
  ( cd "$dir" && agentcore deploy --target default -y ) >&2
  python3 - "$dir/agentcore/.cli/deployed-state.json" <<'PY_ARN'
import json, sys
def find(d, key):
    if isinstance(d, dict):
        if isinstance(d.get(key), str):
            return d[key]
        for v in d.values():
            r = find(v, key)
            if r:
                return r
    elif isinstance(d, list):
        for v in d:
            r = find(v, key)
            if r:
                return r
    return ""
print(find(json.load(open(sys.argv[1])), "runtimeArn"))
PY_ARN
}

# Publish a runtime ARN onto its agent-registry record. An empty arn on a record
# means "not deployed", and Phase 4/5 report that rather than assuming.
# Every agent that emits telemetry resolves its Langfuse keys at runtime from
# Secrets Manager, but the execution role the AgentCore CLI creates for an agent
# only grants Bedrock, logs, ECR and X-Ray. Without this the secret read fails,
# and because the agent is designed to keep serving without telemetry the only
# symptom is an agent that answers correctly while emitting no spans -- which the
# evaluation then reads as "it called no tools" or "no handoffs happened".
#
# The runner gets its equivalent grant from EvalRunnerDataAccess further down;
# this is the same idea for the agents the runner evaluates.
grant_langfuse_secret() {
  local dir="$1"
  local role_arn role
  role_arn="$(python3 - "$dir/agentcore/.cli/deployed-state.json" <<'PY'
import json, sys
def find(d, key):
    if isinstance(d, dict):
        if isinstance(d.get(key), str):
            return d[key]
        for v in d.values():
            r = find(v, key)
            if r:
                return r
    elif isinstance(d, list):
        for v in d:
            r = find(v, key)
            if r:
                return r
    return ""
print(find(json.load(open(sys.argv[1])), "roleArn"))
PY
)"
  role="${role_arn##*/}"
  if [[ -z "$role" ]]; then
    log "WARN: no roleArn in $dir deployed-state.json; skipping Langfuse secret grant"
    return 0
  fi
  aws iam put-role-policy --role-name "$role" \
    --policy-name LangfuseTelemetryAccess \
    --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"LangfuseKeysRead\",\"Effect\":\"Allow\",\"Action\":[\"secretsmanager:GetSecretValue\"],\"Resource\":[\"${SECRET_ARN}\"]}]}" \
    && echo "    granted LangfuseTelemetryAccess -> $role" \
    || log "WARN: could not grant LangfuseTelemetryAccess to $role (non-fatal)"
}

publish_arn() {
  local agent_id="$1" arn="$2"
  aws dynamodb update-item \
    --table-name agent-registry --region "$REGION" \
    --key "{\"agent_id\":{\"S\":\"$agent_id\"}}" \
    --update-expression "SET #a = :arn" \
    --expression-attribute-names '{"#a":"arn"}' \
    --expression-attribute-values "{\":arn\":{\"S\":\"$arn\"}}" >/dev/null \
    || log "WARN: could not publish arn for $agent_id (non-fatal)"
}

command -v aws >/dev/null       || fail "aws CLI not found"
command -v node >/dev/null      || fail "node not found"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" \
  || fail "Unable to get AWS identity — configure credentials (or AWS_PROFILE)."
log "Account $ACCOUNT | Region $REGION | Project $PROJECT"

# --- 1. Deploy the CDK infrastructure ------------------------------------
# AVA-integrated deploys pass the FSI SSO HMAC secret + AVA login URL as CDK
# context. When present:
#   - dashboard-stack.ts bakes the secret into the viewer-request CF Function
#     (HMAC-verifies ?ava_token / ava_session cookie at the edge)
#   - api-stack.ts creates `${project}/ava/signing-secret` in Secrets Manager
#     and attaches an HTTP API Lambda authorizer to the catch-all route
#   - bin/app.ts widens the WAF allowlist to 0.0.0.0/0 + ::/0 (AVA SSO is the gate)
# Standalone deploys (secret empty) keep the original IP-allowlist behavior.
CDK_CTX_ARGS=()
if [[ -n "${AVA_FSI_APP_SIGNING_SECRET:-}" ]]; then
  CDK_CTX_ARGS+=(-c "avaFsiAppSigningSecret=$AVA_FSI_APP_SIGNING_SECRET")
  log "AVA FSI SSO: handoff token verification is ENABLED at the dashboard edge + API GW"
fi
if [[ -n "${AVA_UI_LOGIN_URL:-}" ]]; then
  CDK_CTX_ARGS+=(-c "avaUiLoginUrl=$AVA_UI_LOGIN_URL")
fi
log "Deploying CDK infrastructure (8 stacks)."
( cd "$CDK_DIR" && npm ci --silent )
( cd "$CDK_DIR" && npx cdk deploy --all --require-approval never --outputs-file "$OUTPUTS" "${CDK_CTX_ARGS[@]}" )

if [[ "$INFRA_ONLY" == "1" ]]; then
  DASH_URL="$(python3 - "$OUTPUTS" <<'PY'
import json,sys
o=json.load(open(sys.argv[1]))
print(o.get("ai-eval-fsi-dashboard",{}).get("DashboardUrl",""))
PY
)"
  log "Infra-only deploy complete. Dashboard: ${DASH_URL:-<see outputs>}"
  exit 0
fi

# --- 2. Read the values the agents need, straight from CDK outputs -------
log "Reading stack outputs to wire the agents"
read -r GUARDRAIL_ID DATASETS_BUCKET LANGFUSE_HOST API_URL DASH_URL CLIENT_ID DEMO_PW_ARN CLIENT_SECRET_ARN < <(python3 - "$OUTPUTS" "$PROJECT" <<'PY'
import json,sys
o=json.load(open(sys.argv[1])); p=sys.argv[2]
def g(stack,key): return o.get(f"{p}-{stack}",{}).get(key,"")
print(
    g("guardrail","GuardrailId"),
    g("storage","DatasetsBucketName"),
    g("observability","LangfuseUrl"),
    g("api","ApiUrl"),
    g("dashboard","DashboardUrl"),
    g("auth","UserPoolClientId"),
    g("auth","DemoPasswordSecretArn"),
    g("auth","ClientSecretArn"),
)
PY
)
SECRET_NAME="${PROJECT}/langfuse/init-keys"
SECRET_ARN="$(aws secretsmanager describe-secret --secret-id "$SECRET_NAME" --region "$REGION" --query ARN --output text)"
[[ -n "$GUARDRAIL_ID" && -n "$DATASETS_BUCKET" && -n "$LANGFUSE_HOST" ]] \
  || fail "Missing CDK outputs (guardrail/bucket/langfuse). Did the CDK deploy succeed?"
[[ -n "$CLIENT_ID" && -n "$DEMO_PW_ARN" && -n "$CLIENT_SECRET_ARN" ]] \
  || fail "Missing Cognito outputs (client/demo-password/client-secret). Did the auth stack deploy?"
log "guardrail=$GUARDRAIL_ID bucket=$DATASETS_BUCKET langfuse=$LANGFUSE_HOST cognito-client=$CLIENT_ID"

# --- 3. Deploy the Risk MCP server on AgentCore --------------------------
# Phase 7 fronts this MCP tool server with the gateway + Cedar policy engine.
log "Deploying the Risk MCP server on AgentCore (CodeBuild image build)"
command -v agentcore >/dev/null || fail "agentcore CLI not found (see docs)."
cat > "$RISK_DIR/agentcore/aws-targets.json" <<JSON
[
  { "name": "default", "account": "$ACCOUNT", "region": "$REGION" }
]
JSON
( cd "$RISK_DIR/agentcore/cdk" && npm ci --silent )
( cd "$RISK_DIR" && agentcore deploy --target default -y )

RISK_ARN="$(python3 - "$RISK_DIR/agentcore/.cli/deployed-state.json" <<'PY'
import json,sys
def find(d,key):
    if isinstance(d,dict):
        if isinstance(d.get(key),str): return d[key]
        for v in d.values():
            r=find(v,key)
            if r: return r
    elif isinstance(d,list):
        for v in d:
            r=find(v,key)
            if r: return r
    return ""
print(find(json.load(open(sys.argv[1])),"runtimeArn"))
PY
)"
[[ -n "$RISK_ARN" ]] || fail "Could not find Risk MCP runtimeArn in deployed-state.json"
log "risk MCP runtime=$RISK_ARN"

# --- 4. Provision the Phase 7 authorization layer ------------------------
# Creates the MCP gateway (CUSTOM_JWT), Cedar policy engine (ENFORCE), the
# risk gateway target, and the per-tool Cedar policies — all parameterized.
log "Provisioning Phase 7 (MCP gateway + Cedar) via setup-phase7.sh"
RISK_RUNTIME_ARN="$RISK_ARN" PROJECT="$PROJECT" REGION="$REGION" OUTPUTS="$OUTPUTS" \
  bash "$ROOT/scripts/setup-phase7.sh"
MCP_GATEWAY_URL="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['mcpGatewayUrl'])" "$PHASE7_OUT")"
[[ -n "$MCP_GATEWAY_URL" ]] || fail "Phase 7 setup did not produce an MCP gateway URL."
log "MCP gateway=$MCP_GATEWAY_URL"

# --- 5. Write the runner's deployment target + env (incl. Phase 7) -------
log "Writing runner agentcore target + env"
cat > "$RUNNER_DIR/agentcore/aws-targets.json" <<JSON
[
  { "name": "default", "account": "$ACCOUNT", "region": "$REGION" }
]
JSON

python3 - "$RUNNER_DIR/agentcore/agentcore.json" "$DATASETS_BUCKET" "$GUARDRAIL_ID" "$SECRET_ARN" "$LANGFUSE_HOST" "$CLIENT_ID" "$CLIENT_SECRET_ARN" "$DEMO_PW_ARN" "$MCP_GATEWAY_URL" <<'PY'
import json,sys
path,bucket,guardrail,lf_secret,lf_host,client_id,client_secret_arn,demo_pw_arn,gw_url=sys.argv[1:10]
cfg=json.load(open(path))
env={
  "EVAL_TABLE":"eval-results","DATASETS_TABLE":"eval-datasets","AGENTS_TABLE":"agent-registry",
  "DATASETS_BUCKET":bucket,"GUARDRAIL_ID":guardrail,
  "LANGFUSE_SECRET_ARN":lf_secret,"LANGFUSE_HOST":lf_host,
  "COGNITO_CLIENT_ID":client_id,"COGNITO_CLIENT_SECRET_ARN":client_secret_arn,
  "COGNITO_DEMO_PASSWORD_ARN":demo_pw_arn,"MCP_GATEWAY_URL":gw_url,
  # DeepEval writes a config file into the working directory and its results
  # folder; both must be somewhere the unprivileged runtime user can write.
  "DEEPEVAL_TELEMETRY_OPT_OUT":"YES","DEEPEVAL_RESULTS_FOLDER":"/tmp/.deepeval",
  "DEEPEVAL_DISABLE_PROGRESS_BAR":"YES",
}
cfg["runtimes"][0]["envVars"]=[{"name":k,"value":v} for k,v in env.items()]

json.dump(cfg,open(path,"w"),indent=2); open(path,"a").write("\n")
print("agentcore.json env updated")
PY

# --- 6. Build + deploy the runner on AgentCore ---------------------------
log "Staging the shared packages into the build contexts"
stage_shared "$RUNNER_DIR/app/aievaldemorunner_fsi"
stage_shared "$AGENT_DIR/app/aievalagent_fsi"
# Every agent evaluated from its telemetry needs the exporter.
stage_langfuse_otel "$AGENT_DIR/app/aievalagent_fsi"
stage_langfuse_otel "$EQUITIES_DIR/app/equities"
stage_langfuse_otel "$FI_DIR/app/fi"
stage_langfuse_otel "$ORCH_DIR/app/orchestrator"

# --- 6a. Deploy the AGENT UNDER TEST -------------------------------------
# Phase 4 evaluates this deployed runtime, not a copy of it. It invokes the agent
# for real and then reconstructs the trajectory from the OpenTelemetry spans the
# agent emits, which is why the agent needs the Langfuse host and credentials: its
# spans are the evidence. Without this deploy there is no agent to evaluate and
# Phase 4 falls back to rebuilding one in-process, which is a weaker claim and
# says so on the results row.
log "Writing agent-under-test agentcore target + env"
cat > "$AGENT_DIR/agentcore/aws-targets.json" <<JSON
[
  { "name": "default", "account": "$ACCOUNT", "region": "$REGION" }
]
JSON

python3 - "$AGENT_DIR/agentcore/agentcore.json" "$SECRET_ARN" "$LANGFUSE_HOST" <<'PY'
import json,sys
path,lf_secret,lf_host=sys.argv[1:4]
cfg=json.load(open(path))
# The agent resolves the Langfuse keys from Secrets Manager at runtime and builds
# the OTLP endpoint + Basic auth header itself, so no credentials land in the
# runtime config. Its spans are what Phase 4 scores.
env={"LANGFUSE_SECRET_ARN":lf_secret,"LANGFUSE_HOST":lf_host,
     "DEFAULT_MODEL":"us.amazon.nova-pro-v1:0"}
cfg["runtimes"][0]["envVars"]=[{"name":k,"value":v} for k,v in env.items()]
json.dump(cfg,open(path,"w"),indent=2); open(path,"a").write("\n")
print("agent agentcore.json env updated")
PY

log "Deploying the agent under test on AgentCore (CodeBuild image build, ~5-10 min)"
# Unlike the runner and the risk server, this package has no committed
# agentcore/cdk app -- the CLI scaffolds one on first deploy. Only pre-install if
# it is already there, so this works both before and after that first run.
[[ -f "$AGENT_DIR/agentcore/cdk/package.json" ]] && ( cd "$AGENT_DIR/agentcore/cdk" && npm ci --silent )
( cd "$AGENT_DIR" && agentcore deploy --target default -y )

AGENT_ARN="$(python3 - "$AGENT_DIR/agentcore/.cli/deployed-state.json" <<'PY'
import json,sys
def find(d,key):
    if isinstance(d,dict):
        if isinstance(d.get(key),str): return d[key]
        for v in d.values():
            r=find(v,key)
            if r: return r
    elif isinstance(d,list):
        for v in d:
            r=find(v,key)
            if r: return r
    return ""
print(find(json.load(open(sys.argv[1])),"runtimeArn"))
PY
)"
[[ -n "$AGENT_ARN" ]] || fail "Could not find agent-under-test runtimeArn in deployed-state.json"
log "agent under test runtime=$AGENT_ARN"
grant_langfuse_secret "$AGENT_DIR"

# Publish the ARN onto the registry record. Phase 4 reads it from there: an ARN
# present means "evaluate the deployed agent via its telemetry", absent means
# "fall back to the in-process rebuild". Registering a different agent with its own
# ARN is all it takes to point the platform at a customer's agent instead.
aws dynamodb update-item \
  --table-name agent-registry \
  --region "$REGION" \
  --key '{"agent_id":{"S":"fsi-trade-ops-agent"}}' \
  --update-expression "SET #a = :arn" \
  --expression-attribute-names '{"#a":"arn"}' \
  --expression-attribute-values "{\":arn\":{\"S\":\"$AGENT_ARN\"}}" >/dev/null
log "agent-registry: fsi-trade-ops-agent arn published"

# --- 6b. Deploy specialists and orchestrator (Phase 5) -------------------
# Order matters: the specialists must exist before the orchestrator because its
# runtime invokes them directly by ARN. All three emit OpenTelemetry spans to
# Langfuse, while the one protected MCP gateway remains dedicated to Risk tools.
log "Deploying the Equities specialist (CodeBuild image build, ~5-10 min)"
EQUITIES_ARN="$(deploy_agentcore "$EQUITIES_DIR" \
  "LANGFUSE_SECRET_ARN=$SECRET_ARN" "LANGFUSE_HOST=$LANGFUSE_HOST" \
  "DEFAULT_MODEL=us.amazon.nova-lite-v1:0")"
[[ -n "$EQUITIES_ARN" ]] || fail "Could not find the Equities runtimeArn in deployed-state.json"
log "equities specialist=$EQUITIES_ARN"
grant_langfuse_secret "$EQUITIES_DIR"

log "Deploying the Fixed Income specialist (CodeBuild image build, ~5-10 min)"
FI_ARN="$(deploy_agentcore "$FI_DIR" \
  "LANGFUSE_SECRET_ARN=$SECRET_ARN" "LANGFUSE_HOST=$LANGFUSE_HOST" \
  "DEFAULT_MODEL=us.amazon.nova-lite-v1:0")"
[[ -n "$FI_ARN" ]] || fail "Could not find the Fixed Income runtimeArn in deployed-state.json"
log "fixed income specialist=$FI_ARN"
grant_langfuse_secret "$FI_DIR"

log "Deploying the routing orchestrator (CodeBuild image build, ~5-10 min)"
ORCH_ARN="$(deploy_agentcore "$ORCH_DIR" \
  "LANGFUSE_SECRET_ARN=$SECRET_ARN" "LANGFUSE_HOST=$LANGFUSE_HOST" \
  "MCP_GATEWAY_URL=$MCP_GATEWAY_URL" \
  "EQUITIES_AGENT_ARN=$EQUITIES_ARN" "FI_AGENT_ARN=$FI_ARN" \
  "RISK_AGENT_ARN=$RISK_ARN" "DEFAULT_MODEL=us.amazon.nova-pro-v1:0")"
[[ -n "$ORCH_ARN" ]] || fail "Could not find the orchestrator runtimeArn in deployed-state.json"
log "orchestrator=$ORCH_ARN"

# The orchestrator calls only the two specialist runtimes directly. Read the
# execution role generated for this deployment and grant exactly those two ARNs
# (including their path-based children); the Risk path remains MCP/Cedar-only.
ORCH_ROLE_ARN="$(python3 - "$ORCH_DIR/agentcore/.cli/deployed-state.json" <<'PY'
import json, sys
def find(d, key):
    if isinstance(d, dict):
        if isinstance(d.get(key), str):
            return d[key]
        for value in d.values():
            result = find(value, key)
            if result:
                return result
    elif isinstance(d, list):
        for value in d:
            result = find(value, key)
            if result:
                return result
    return ""
print(find(json.load(open(sys.argv[1])), "roleArn"))
PY
)"
ORCH_ROLE_NAME="${ORCH_ROLE_ARN##*/}"
[[ -n "$ORCH_ROLE_ARN" && -n "$ORCH_ROLE_NAME" ]] \
  || fail "Could not find the orchestrator roleArn in deployed-state.json"
SPECIALIST_POLICY="$(python3 - "$EQUITIES_ARN" "$FI_ARN" <<'PY'
import json, sys
equities, fixed_income = sys.argv[1:3]
print(json.dumps({
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "InvokeSpecialistRuntimes",
    "Effect": "Allow",
    "Action": "bedrock-agentcore:InvokeAgentRuntime",
    "Resource": [equities, equities + "/*", fixed_income, fixed_income + "/*"]
  }]
}))
PY
)"
aws iam put-role-policy --role-name "$ORCH_ROLE_NAME" \
  --policy-name InvokeSpecialistRuntimes --policy-document "$SPECIALIST_POLICY"
echo "  granted InvokeSpecialistRuntimes -> $ORCH_ROLE_NAME"
grant_langfuse_secret "$ORCH_DIR"

log "Publishing multi-agent ARNs onto agent-registry"
publish_arn "fsi-equities-agent" "$EQUITIES_ARN"
publish_arn "fsi-fi-agent" "$FI_ARN"
publish_arn "fsi-orchestrator" "$ORCH_ARN"

log "Deploying the eval runner on AgentCore (CodeBuild image build, ~8-20 min)"
( cd "$RUNNER_DIR/agentcore/cdk" && npm ci --silent )
( cd "$RUNNER_DIR" && agentcore deploy --target default -y )

# --- 7. Discover the runner ARN + execution role, grant data access ------
log "Wiring runner IAM permissions"
read -r RUNNER_ARN RUNNER_ROLE_ARN < <(python3 - "$RUNNER_DIR/agentcore/.cli/deployed-state.json" <<'PY'
import json,sys
s=json.load(open(sys.argv[1]))
def find(d,key):
    if isinstance(d,dict):
        if key in d and isinstance(d[key],str): return d[key]
        for v in d.values():
            r=find(v,key)
            if r: return r
    elif isinstance(d,list):
        for v in d:
            r=find(v,key)
            if r: return r
    return ""
print(find(s,"runtimeArn"), find(s,"roleArn"))
PY
)
[[ -n "$RUNNER_ARN" ]] || fail "Could not find runner runtimeArn in deployed-state.json"
RUNNER_ROLE="${RUNNER_ROLE_ARN##*/}"
log "runner=$RUNNER_ARN role=$RUNNER_ROLE"

# InvokeAgentsUnderTest below is what lets Phases 4 and 5 invoke the deployed agent
# for real before reconstructing its trajectory from telemetry. Without it the
# invocation is denied and Phase 4 drops to the weaker in-process rebuild.
#
# It is the one deliberate wildcard in this policy, and it is there because of what
# the platform promises: register any agent by ARN and evaluate it without changing
# code. The ARN of an agent a team registers next week cannot be enumerated today.
# It stays bounded to this account and region, so it cannot reach anyone else's
# runtimes. If you would rather trade that flexibility for a tighter policy, replace
# the two wildcard resources with the explicit ARNs you intend to evaluate and
# re-run this script whenever you register a new agent.
POLICY="$(cat <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "EvalTablesReadWrite", "Effect": "Allow",
      "Action": ["dynamodb:PutItem","dynamodb:GetItem","dynamodb:UpdateItem","dynamodb:Query","dynamodb:Scan","dynamodb:BatchWriteItem","dynamodb:BatchGetItem"],
      "Resource": [
        "arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/eval-results",
        "arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/eval-results/index/*",
        "arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/eval-datasets",
        "arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/eval-baselines",
        "arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/eval-pipeline-sessions",
        "arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/agent-registry"
      ] },
    { "Sid": "DatasetsBucketRead", "Effect": "Allow",
      "Action": ["s3:GetObject","s3:ListBucket"],
      "Resource": ["arn:aws:s3:::${DATASETS_BUCKET}","arn:aws:s3:::${DATASETS_BUCKET}/*"] },
    { "Sid": "ApplyGuardrail", "Effect": "Allow",
      "Action": ["bedrock:ApplyGuardrail"],
      "Resource": ["arn:aws:bedrock:${REGION}:${ACCOUNT}:guardrail/${GUARDRAIL_ID}"] },
    { "Sid": "SecretsRead", "Effect": "Allow",
      "Action": ["secretsmanager:GetSecretValue"],
      "Resource": ["${SECRET_ARN}","${DEMO_PW_ARN}","${CLIENT_SECRET_ARN}"] },
    { "Sid": "InvokeAgentsUnderTest", "Effect": "Allow",
      "Action": ["bedrock-agentcore:InvokeAgentRuntime"],
      "Resource": [
        "arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:runtime/*",
        "arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:runtime/*/runtime-endpoint/*"
      ] }
  ]
}
JSON
)"
aws iam put-role-policy --role-name "$RUNNER_ROLE" --policy-name EvalRunnerDataAccess \
  --policy-document "$POLICY"

# --- 8. Publish the gateway details onto the risk agent registry record --
log "Updating agent-registry (fsi-risk-mcp-server) with gateway URL + target"
aws dynamodb update-item \
  --table-name agent-registry --region "$REGION" \
  --key '{"agent_id":{"S":"fsi-risk-mcp-server"}}' \
  --update-expression "SET mcp_gateway_url = :u, gateway_target = :t, arn = :a" \
  --expression-attribute-values "{\":u\":{\"S\":\"$MCP_GATEWAY_URL\"},\":t\":{\"S\":\"fsi-risk\"},\":a\":{\"S\":\"$RISK_ARN\"}}" \
  >/dev/null || log "WARN: could not update agent-registry (non-fatal)"

# --- 9. Wire the runner ARN into the API ---------------------------------
log "Enabling /api/pipeline/invoke (DEMORUNNER_ARN on the API)"
( cd "$CDK_DIR" && npx cdk deploy "${PROJECT}-api" --exclusively --require-approval never \
    -c demorunnerArn="$RUNNER_ARN" )

# --- Done -----------------------------------------------------------------
log "Deploy complete"
cat <<EOF

  Dashboard : ${DASH_URL}
  API       : ${API_URL}
  Langfuse  : ${LANGFUSE_HOST}  (admin@fsi-eval.local; password stored in
              Secrets Manager secret ${PROJECT}/langfuse/admin-password)
  Trade Ops runtime    : ${AGENT_ARN}
  Eval runner runtime   : ${RUNNER_ARN}
  Risk MCP runtime      : ${RISK_ARN}
  Equities runtime      : ${EQUITIES_ARN}
  Fixed Income runtime  : ${FI_ARN}
  Orchestrator runtime  : ${ORCH_ARN}
  Protected MCP gateway : ${MCP_GATEWAY_URL}  (Cognito JWT + Cedar ENFORCE)

  Phase 7 personas (Cognito usernames; shared password in Secrets Manager
  ${PROJECT}/cognito/demo-password): trader_eq, trader_fi, manager_eq,
  manager_fi, analyst, cro.

  NOTE: the dashboard/API are private by default — WAF allows only the public IP
  detected at deploy time. From a different network, re-run the deploy or add your
  IP to the WAF IP set (${PROJECT}-allowed-ips, CLOUDFRONT scope, us-east-1).
EOF

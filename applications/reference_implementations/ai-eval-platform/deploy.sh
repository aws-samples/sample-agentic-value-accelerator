#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Root deploy entry point for the AVA Control Plane pipeline.
#
# AVA's CodeBuild buildspec (platform/control_plane/infrastructure/modules/
# codebuild/buildspec.yml) extracts the reference-implementation archive to
# /tmp/workspace and then looks for /tmp/workspace/deploy.sh. If it is absent
# the buildspec falls through to its generic IAC_TYPE dispatch, which for
# IAC_TYPE=cdk runs a bare `cdk deploy --all` — that would deploy the eight
# CDK stacks but SKIP the six AgentCore runtimes and the Phase 7 Cedar
# gateway, leaving the dashboard live with nothing behind it. So this file is
# what makes the AVA path deploy the same thing the standalone path does.
#
# It is a thin delegator: all real logic stays in scripts/deploy.sh, which is
# also the standalone entry point. The two paths cannot drift.
#
# Environment AVA provides (see codebuild/main.tf + step_functions/main.tf):
#   AWS_TARGET_REGION            target region for the deployment
#   DEPLOYMENT_ID                AVA deployment uuid
#   DEPLOYMENT_NAME              operator-supplied name
#   AVA_FSI_APP_SIGNING_SECRET   HMAC secret for the FSI SSO handoff
#   AVA_UI_LOGIN_URL             AVA console URL used by the edge 302
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

log() { printf '\n\033[1;36m==> [ava] %s\033[0m\n' "$*"; }

# --- Region -----------------------------------------------------------------
# scripts/deploy.sh reads REGION; the CDK app reads CDK_DEFAULT_REGION /
# AWS_REGION and fails closed when none is set, so state all three.
export REGION="${AWS_TARGET_REGION:-${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}}"
export AWS_DEFAULT_REGION="$REGION"
export CDK_DEFAULT_REGION="$REGION"

# --- Project prefix ---------------------------------------------------------
# PROJECT prefixes every CDK stack and named resource. Precedence:
#   1. project_name from the AVA deploy form. The control plane writes every
#      deployment parameter to deploy.auto.tfvars.json at the archive root
#      (services/s3_delivery_service.py::_generate_tfvars), which is the only
#      channel that carries non-PipelineInput parameters into the build.
#   2. DEPLOYMENT_NAME, which AVA always sets.
#   3. The sample's own default.
PROJECT_FROM_TFVARS=""
if [[ -f "$ROOT/deploy.auto.tfvars.json" ]] && command -v jq >/dev/null 2>&1; then
  PROJECT_FROM_TFVARS="$(jq -r '.project_name // empty' "$ROOT/deploy.auto.tfvars.json" 2>/dev/null || true)"
fi
PROJECT="${PROJECT_FROM_TFVARS:-${DEPLOYMENT_NAME:-ai-eval-fsi}}"
# Stack names and most resource names allow [a-zA-Z0-9-]; normalise anything else.
PROJECT="$(printf '%s' "$PROJECT" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-' | sed 's/--*/-/g; s/^-//; s/-$//')"
export PROJECT
log "project=$PROJECT region=$REGION deployment=${DEPLOYMENT_ID:-<none>}"

if [[ -n "${AVA_FSI_APP_SIGNING_SECRET:-}" ]]; then
  log "AVA FSI SSO secret present — edge + API token verification will be enabled"
else
  log "No AVA FSI SSO secret — deploying in standalone mode (WAF IP allowlist is the gate)"
fi

# --- Toolchain --------------------------------------------------------------
# The buildspec install phase provides terraform, Node 22, aws-cdk, jq and the
# AWS CLI, but not the AgentCore CLI, which scripts/deploy.sh hard-requires
# (`command -v agentcore || fail`).
#
# IMPORTANT: the CLI is in `bedrock-agentcore-starter-toolkit`, not in
# `bedrock-agentcore` (which is the runtime SDK). A previous version of this
# script installed the SDK and then failed because no `agentcore` entry point
# ended up on PATH.
#
# Why we also probe PATH ourselves: pip in the CodeBuild image installs as
# root to /usr/local/..., but its console-scripts land in /usr/local/bin which
# may or may not be first on PATH depending on the base image. We discover the
# installed script location straight from `pip show` and prepend its directory
# so `command -v` succeeds regardless of PATH ordering.
if ! command -v agentcore >/dev/null 2>&1; then
  # The sample's scripts/deploy.sh calls `agentcore deploy --target default -y`
  # against the npm `@aws/agentcore` CLI — NOT the Python
  # `bedrock-agentcore-starter-toolkit` (which never had `--target`). The
  # directory layout in agents/*/agentcore/ (agentcore.json + aws-targets.json
  # + cdk/) is the npm CLI's native config.
  AGENTCORE_NPM_VERSION="${AGENTCORE_NPM_VERSION:-latest}"
  log "Installing @aws/agentcore@${AGENTCORE_NPM_VERSION} (ships the real agentcore CLI with --target)"
  npm install -g "@aws/agentcore@${AGENTCORE_NPM_VERSION}" \
    || { echo "ERROR: could not install @aws/agentcore@${AGENTCORE_NPM_VERSION}" >&2; exit 1; }

  # The AVA buildspec installs Node by extracting the tarball to
  #   /usr/local/lib/nodejs/node-v*-linux-*/
  # and symlinking only `node`, `npm`, `npx` into /usr/local/bin. New global
  # npm binaries land in <node-prefix>/bin alongside the REAL node binary and
  # are not auto-symlinked into /usr/local/bin, so freshly installed CLIs look
  # invisible.
  #
  # `dirname $(command -v node)` returns the symlink's dir (/usr/local/bin),
  # not the real one — the previous iteration of this script got that wrong
  # and the agentcore CLI stayed unreachable. Resolve the symlink first with
  # `readlink -f`, which follows the chain to the real file; then take its
  # directory. That gives /usr/local/lib/nodejs/<node-dir>/bin which is where
  # every globally-installed npm CLI (this one and anything later) actually
  # lives.
  NODE_REAL="$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)"
  NODE_BIN_DIR="$(dirname "$NODE_REAL")"
  if [[ -n "$NODE_BIN_DIR" && -d "$NODE_BIN_DIR" ]]; then
    export PATH="$NODE_BIN_DIR:$PATH"
  fi
  # Defensive fallback — if for any reason the symlink dereference failed, use
  # `npm root -g` (which always returns the correct node_modules dir regardless
  # of symlinks) and strip the trailing /lib/node_modules to get <prefix>/bin.
  if ! command -v agentcore >/dev/null 2>&1; then
    NPM_GLOBAL_ROOT="$(npm root -g 2>/dev/null || true)"
    if [[ -n "$NPM_GLOBAL_ROOT" ]]; then
      NPM_PREFIX_BIN="${NPM_GLOBAL_ROOT%/lib/node_modules}/bin"
      [[ -d "$NPM_PREFIX_BIN" ]] && export PATH="$NPM_PREFIX_BIN:$PATH"
    fi
  fi
fi
if ! command -v agentcore >/dev/null 2>&1; then
  echo "ERROR: agentcore CLI still not on PATH after install." >&2
  echo "npm global root: $(npm root -g 2>/dev/null || echo '?')" >&2
  echo "node bin dir:    $(dirname "$(command -v node 2>/dev/null)" 2>/dev/null || echo '?')" >&2
  find /usr/local/lib/nodejs -maxdepth 4 -name agentcore 2>/dev/null >&2 || true
  exit 1
fi
log "agentcore $(agentcore --version 2>/dev/null | head -1 || echo '(version unknown)') at $(command -v agentcore)"

chmod +x "$ROOT/scripts"/*.sh 2>/dev/null || true

# --- CDK bootstrap ----------------------------------------------------------
# Follows the pattern every other CDK-based reference app uses — see
# applications/reference_implementations/{agentcore-in-a-box,
# shopping-concierge-agent, merchant-onboarding}/deploy.sh — bootstrap inline
# so a fresh AVA account doesn't require operators to run `cdk bootstrap`
# out-of-band. `cdk bootstrap` is idempotent: on an already-bootstrapped
# environment it updates the CDKToolkit stack if the required version is
# newer, otherwise it is a no-op.
#
# Two regions are bootstrapped:
#   1. The deploy region (holds 7 of the 8 CDK stacks).
#   2. us-east-1 — the CloudFront-scoped WAF stack is pinned there regardless
#      of deploy region, so it must be bootstrapped even when deploying to a
#      different region. Skipped automatically when the deploy region IS
#      us-east-1.
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
log "Bootstrapping CDK in $ACCOUNT_ID / $REGION"
npx cdk bootstrap "aws://${ACCOUNT_ID}/${REGION}" --require-approval never 2>&1 \
  || { echo "ERROR: CDK bootstrap failed in $REGION. Ensure the CodeBuild role has CloudFormation permissions." >&2; exit 1; }

if [[ "$REGION" != "us-east-1" ]]; then
  log "Bootstrapping CDK in $ACCOUNT_ID / us-east-1 (CloudFront WAF is pinned there)"
  npx cdk bootstrap "aws://${ACCOUNT_ID}/us-east-1" --require-approval never 2>&1 \
    || { echo "ERROR: CDK bootstrap failed in us-east-1" >&2; exit 1; }
fi

# --- Clean up ROLLBACK_COMPLETE stacks from a prior failed attempt ---------
# A CloudFormation stack that failed its initial CREATE lands in
# ROLLBACK_COMPLETE. CFN refuses to update such a stack ("stack cannot be
# updated"), so a retry fails before any resource is touched. The fix is to
# delete the shell stack and let the next deploy recreate it. This matches
# the pattern AVA's own buildspec uses on the Foundry runtime stack (see
# platform/control_plane/infrastructure/modules/codebuild/buildspec.yml). We
# only touch the stacks THIS project owns (prefix `${PROJECT}-`), never any
# other stack in the account.
cleanup_rollback_stack() {
  local stack="$1" stack_region="$2"
  local status
  status=$(aws cloudformation describe-stacks \
    --stack-name "$stack" --region "$stack_region" \
    --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)
  if [[ "$status" == "ROLLBACK_COMPLETE" || "$status" == "ROLLBACK_FAILED" ]]; then
    log "Deleting stuck stack: $stack (status=$status) in $stack_region"
    aws cloudformation delete-stack --stack-name "$stack" --region "$stack_region" >/dev/null
    aws cloudformation wait stack-delete-complete --stack-name "$stack" --region "$stack_region" 2>/dev/null || true
  fi
}

# Deploy-region stacks
for s in network storage auth guardrail observability api dashboard; do
  cleanup_rollback_stack "${PROJECT}-${s}" "$REGION"
done
# us-east-1-pinned WAF stack
cleanup_rollback_stack "${PROJECT}-waf" "us-east-1"

# --- Preflight (advisory) ---------------------------------------------------
# preflight.sh makes four real Bedrock calls to prove model access. That is the
# right check for an operator at a terminal, but it is advisory here: the
# CodeBuild role may legitimately lack bedrock:InvokeModel while the deployed
# runtimes' own execution roles have it, and failing the build on that would
# block a deployment that would have worked. The deploy itself still fails
# loudly later if model access really is missing.
log "Running preflight (advisory)"
"$ROOT/scripts/preflight.sh" || log "preflight reported issues — continuing (advisory in the AVA pipeline)"

# --- Deploy -----------------------------------------------------------------
# scripts/deploy.sh forwards AVA_FSI_APP_SIGNING_SECRET / AVA_UI_LOGIN_URL to
# CDK as context when they are set, which is what turns on the edge auth
# function and the API Lambda authorizer.
log "Delegating to scripts/deploy.sh"
"$ROOT/scripts/deploy.sh"

# --- Outputs ----------------------------------------------------------------
# AVA reads /tmp/outputs.json and surfaces these on the deployment detail page.
# `dashboard_url` is the key the catalog's Open button opens through
# openFsiApp(), so it must be present for the SSO handoff to work.
log "Collecting outputs"
python3 - "$ROOT" "$PROJECT" <<'PY'
import json, os, pathlib, sys

root = pathlib.Path(sys.argv[1])
proj = sys.argv[2]

def load(name):
    p = root / name
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text())
    except Exception:
        return {}

cdk_out = load('.deploy-outputs.json')
p7_out = load('.phase7-outputs.json')

def g(stack, key):
    return cdk_out.get(f'{proj}-{stack}', {}).get(key, '')

digest = {
    'deployment_id':   os.environ.get('DEPLOYMENT_ID', ''),
    'status':          'success',
    'iac_type':        os.environ.get('IAC_TYPE', 'cdk'),
    'dashboard_url':   g('dashboard', 'DashboardUrl'),
    'api_url':         g('api', 'ApiUrl'),
    'langfuse_url':    g('observability', 'LangfuseUrl'),
    'guardrail_id':    g('guardrail', 'GuardrailId'),
    'datasets_bucket': g('storage', 'DatasetsBucketName'),
    'mcp_gateway_url': p7_out.get('mcpGatewayUrl', ''),
    'runner_arn':      p7_out.get('runnerArn', ''),
}

pathlib.Path('/tmp/outputs.json').write_text(json.dumps(digest, indent=2))
print(json.dumps(digest, indent=2))

if not digest['dashboard_url']:
    print(
        'WARNING: DashboardUrl was empty. The AVA catalog Open button has nothing '
        'to open, which usually means the dashboard stack did not finish.',
        file=sys.stderr,
    )
PY

log "Deploy complete"

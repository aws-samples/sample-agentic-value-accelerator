#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Root destroy entry point for the AVA Control Plane pipeline.
#
# AVA's buildspec runs /tmp/workspace/destroy.sh when ACTION=destroy, and
# honours the exit code — a non-zero status leaves the deployment marked
# FAILED rather than DESTROYED, deliberately, so nobody is told resources are
# gone while they are still running and billing.
#
# Thin delegator over scripts/destroy.sh; see deploy.sh for the environment
# AVA provides.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

log() { printf '\n\033[1;36m==> [ava] %s\033[0m\n' "$*"; }

export REGION="${AWS_TARGET_REGION:-${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}}"
export AWS_DEFAULT_REGION="$REGION"
export CDK_DEFAULT_REGION="$REGION"

# Must resolve to the SAME prefix deploy.sh used, or destroy targets stacks
# that do not exist and leaves the real ones running. Same precedence chain.
PROJECT_FROM_TFVARS=""
if [[ -f "$ROOT/deploy.auto.tfvars.json" ]] && command -v jq >/dev/null 2>&1; then
  PROJECT_FROM_TFVARS="$(jq -r '.project_name // empty' "$ROOT/deploy.auto.tfvars.json" 2>/dev/null || true)"
fi
PROJECT="${PROJECT_FROM_TFVARS:-${DEPLOYMENT_NAME:-ai-eval-fsi}}"
PROJECT="$(printf '%s' "$PROJECT" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-' | sed 's/--*/-/g; s/^-//; s/-$//')"
export PROJECT
log "project=$PROJECT region=$REGION deployment=${DEPLOYMENT_ID:-<none>}"

if ! command -v agentcore >/dev/null 2>&1; then
  # The sample uses the npm @aws/agentcore CLI (not the Python toolkit).
  # Keeping destroy.sh aligned with deploy.sh — see explanation there.
  AGENTCORE_NPM_VERSION="${AGENTCORE_NPM_VERSION:-latest}"
  log "Installing @aws/agentcore@${AGENTCORE_NPM_VERSION}"
  npm install -g "@aws/agentcore@${AGENTCORE_NPM_VERSION}" || true
  # Add Node's REAL bin dir (not the symlink's dir) to PATH — see deploy.sh.
  NODE_REAL="$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)"
  NODE_BIN_DIR="$(dirname "$NODE_REAL")"
  [[ -n "$NODE_BIN_DIR" && -d "$NODE_BIN_DIR" ]] && export PATH="$NODE_BIN_DIR:$PATH"
fi

chmod +x "$ROOT/scripts"/*.sh 2>/dev/null || true

log "Delegating to scripts/destroy.sh"
"$ROOT/scripts/destroy.sh"

python3 - <<'PY'
import json, os, pathlib
pathlib.Path('/tmp/outputs.json').write_text(json.dumps({
    'deployment_id': os.environ.get('DEPLOYMENT_ID', ''),
    'status': 'destroyed',
}, indent=2))
PY

log "Destroy complete"

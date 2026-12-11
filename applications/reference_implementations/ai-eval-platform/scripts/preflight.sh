#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# preflight.sh — verify everything needed to deploy the FSI agent evaluation sample.
#
# Checks: AWS credentials, required CLIs, CDK bootstrap (deploy region + us-east-1
# for the CloudFront WAF), and Bedrock model access (the common silent failure).
# Reports ALL problems, then exits non-zero if any are blocking.
#
# Usage:
#   ./scripts/preflight.sh
#   REGION=us-west-2 AWS_PROFILE=myprofile ./scripts/preflight.sh
set -uo pipefail

REGION="${REGION:-${AWS_REGION:-us-west-2}}"
WAF_REGION="us-east-1"
FAILS=0
ok()   { printf '  \033[1;32mOK\033[0m   %s\n' "$*"; }
bad()  { printf '  \033[1;31mFAIL\033[0m %s\n' "$*"; FAILS=$((FAILS+1)); }
warn() { printf '  \033[1;33mWARN\033[0m %s\n' "$*"; }
head() { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }

head "Tools"
for t in aws node npm python3 agentcore; do
  if command -v "$t" >/dev/null 2>&1; then ok "$t: $(command -v "$t")"; else bad "$t not found on PATH"; fi
done
# CDK is used via npx from cdk/, so a global cdk is optional.
command -v cdk >/dev/null 2>&1 && ok "cdk (global): $(cdk --version 2>/dev/null)" || warn "no global cdk (fine — deploy uses npx cdk)"

head "AWS credentials"
if IDENT="$(aws sts get-caller-identity --output json 2>/dev/null)"; then
  ACCOUNT="$(echo "$IDENT" | python3 -c 'import sys,json;print(json.load(sys.stdin)["Account"])')"
  ARN="$(echo "$IDENT" | python3 -c 'import sys,json;print(json.load(sys.stdin)["Arn"])')"
  ok "account $ACCOUNT ($ARN)"
  ok "deploy region: $REGION  |  WAF region: $WAF_REGION"
else
  bad "no valid AWS credentials (set AWS_PROFILE or configure the CLI)"; ACCOUNT=""
fi

head "CDK bootstrap"
for r in "$REGION" "$WAF_REGION"; do
  st="$(aws cloudformation describe-stacks --stack-name CDKToolkit --region "$r" \
        --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)"
  if [[ "$st" == *COMPLETE ]]; then ok "bootstrapped in $r ($st)"; else
    bad "CDK not bootstrapped in $r — run: npx cdk bootstrap aws://${ACCOUNT:-<acct>}/$r"; fi
done

head "Bedrock model access ($REGION)"
python3 - "$REGION" <<'PY'
import sys, json
region = sys.argv[1]
try:
    import boto3
except Exception:
    print("  \033[1;33mWARN\033[0m boto3 not importable — skipping model-access check"); sys.exit(0)
rt = boto3.client("bedrock-runtime", region_name=region)
converse = [
    # Default system under test (Phases 1-4).
    "us.amazon.nova-pro-v1:0",
    # The Phase 5 specialists run on Nova Lite. Checked here because a missing
    # grant would otherwise only show up after a ~40 minute deploy, as an
    # orchestrator whose specialists all return AccessDeniedException.
    "us.amazon.nova-lite-v1:0",
    # LLM-as-judge, used by the phases that score quality rather than exact match.
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
]
fails = 0
for mid in converse:
    try:
        rt.converse(modelId=mid, messages=[{"role":"user","content":[{"text":"ok"}]}],
                    inferenceConfig={"maxTokens":5})
        print(f"  \033[1;32mOK\033[0m   {mid}")
    except Exception as e:
        print(f"  \033[1;31mFAIL\033[0m {mid}: {str(e)[:110]}"); fails += 1
try:
    rt.invoke_model(modelId="amazon.titan-embed-text-v2:0", body=json.dumps({"inputText":"ok"}))
    print("  \033[1;32mOK\033[0m   amazon.titan-embed-text-v2:0 (embeddings)")
except Exception as e:
    print(f"  \033[1;31mFAIL\033[0m amazon.titan-embed-text-v2:0: {str(e)[:110]}"); fails += 1
# Signal failures to the shell via exit code.
sys.exit(1 if fails else 0)
PY
[[ $? -ne 0 ]] && { bad "one or more Bedrock models are not accessible — enable model access in the Bedrock console ($REGION)"; }

head "Result"
if [[ $FAILS -eq 0 ]]; then
  printf '\033[1;32mAll preflight checks passed. You can run ./scripts/deploy.sh\033[0m\n'; exit 0
else
  printf '\033[1;31m%d blocking issue(s) above. Fix them before deploying.\033[0m\n' "$FAILS"; exit 1
fi

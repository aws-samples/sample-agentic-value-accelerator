#!/usr/bin/env bash
# Prove an inline IAM Deny on bedrock:InvokeModel ACTUALLY PREVENTS an invocation.
#
# Why a throwaway role and not a real in-plan role:
#   * all 10 roles in the live deny plan have invocations: 0, so attaching to one produces
#     no observable behavioural change -- it would prove the WRITE lands (already proven on
#     9 roles on 2026-11-11) and nothing about PREVENTION;
#   * none of them is assumable by this principal (they trust bedrock.amazonaws.com only),
#     so a before/after invoke as that role is impossible by construction.
#
# Why nova-lite and not one of the 2 models the real rule denies:
#   neither denied model is invocable in this account (ResourceNotFoundException and a
#   missing inference profile), so a post-attach AccessDenied would be indistinguishable
#   from the failure already there. nova-lite is ACTIVE, in_use=false and confirmed
#   invocable, so the before/after difference is real.
#
# WHAT THIS PROVES: the statement SHAPE the plan writes does prevent an invocation, and the
# removal restores it. WHAT IT DOES NOT PROVE: that the live plan would prevent anything --
# its 2 models are not invocable here. Those are separate claims and are reported separately.
set -u
REGION=us-east-1
TS=$(date +%Y%m%d%H%M%S)
ROLE="AVA-Canary-DenyProof-${TS}"
POLICY="AvaCanaryGovernanceDeny"
TARGET="amazon.nova-lite-v1:0"
ME=$(aws sts get-caller-identity --query Arn --output text)
ACCT=$(aws sts get-caller-identity --query Account --output text)

say() { echo ""; echo "=== $* ==="; }

# Export the assumed-role credentials into the current shell.
#
# THE FAILURE THIS GUARDS, which cost the first run: `require('cred.json')` without a `./`
# throws MODULE_NOT_FOUND, so the three `AWS_*` vars were set to EMPTY STRINGS -- and an
# empty AWS_ACCESS_KEY_ID does NOT fail, it falls back to the default credential chain. All
# three invocations therefore ran as the HOST ADMIN USER, and the run reported
# BEFORE=SUCCESS AFTER=SUCCESS, which reads as "the Deny does not work". A false negative
# produced entirely by credential plumbing.
#
# So the identity is ASSERTED, not assumed: if the caller is not the canary role, abort
# rather than return a result. Same discipline as grading a mutation on the parsed summary
# line instead of the exit code -- never infer a verdict from a run you cannot attribute.
use_role_creds() { # $1 = creds json file
  local f="./$1"
  export AWS_ACCESS_KEY_ID=$(node -e "console.log(require('$f').Credentials.AccessKeyId)")
  export AWS_SECRET_ACCESS_KEY=$(node -e "console.log(require('$f').Credentials.SecretAccessKey)")
  export AWS_SESSION_TOKEN=$(node -e "console.log(require('$f').Credentials.SessionToken)")
  if [ -z "$AWS_ACCESS_KEY_ID" ] || [ -z "$AWS_SESSION_TOKEN" ]; then
    echo "FATAL: credential extraction produced an empty value -- would silently fall back to the host identity"
    return 1
  fi
  local who
  who=$(aws sts get-caller-identity --query Arn --output text 2>&1)
  case "$who" in
    *"$ROLE"*) : ;;
    *) echo "FATAL: calls would run as [$who], not as $ROLE. Refusing to report a result."; return 1 ;;
  esac
  return 0
}

drop_role_creds() { unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; }

invoke_target() {
  aws bedrock-runtime converse --region "$REGION" --model-id "$TARGET" \
    --messages '[{"role":"user","content":[{"text":"hi"}]}]' \
    --inference-config '{"maxTokens":1}' 2>&1 | head -c 600
}

classify() {
  if echo "$1" | grep -q '"output"'; then echo "SUCCESS"
  elif echo "$1" | grep -qi "explicit deny"; then echo "DENIED_EXPLICIT"
  elif echo "$1" | grep -q "AccessDeniedException"; then echo "DENIED_OTHER"
  else echo "OTHER"; fi
}

cleanup() {
  say "CLEANUP"
  aws iam delete-role-policy --role-name "$ROLE" --policy-name "$POLICY" >/dev/null 2>&1
  aws iam delete-role-policy --role-name "$ROLE" --policy-name AvaCanaryAllow >/dev/null 2>&1
  aws iam delete-role --role-name "$ROLE" >/dev/null 2>&1
  if aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
    echo "CLEANUP_FAILED: role $ROLE still exists -- delete it manually"
  else
    echo "CLEANUP_OK: $ROLE is gone"
  fi
  rm -f cred.json
}
trap cleanup EXIT

say "0. PROVE THE CLEANUP PATH BEFORE ANY REAL WRITE"
TRUST="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"AWS\":\"${ME}\"},\"Action\":\"sts:AssumeRole\"}]}"
aws iam create-role --role-name "$ROLE" --assume-role-policy-document "$TRUST" \
  --description "AVA throwaway canary proving an IAM Deny prevents a Bedrock invocation. Safe to delete." \
  --query 'Role.RoleName' --output text || exit 1
aws iam put-role-policy --role-name "$ROLE" --policy-name AvaCanaryThrowaway \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":"s3:GetObject","Resource":"*"}]}' || exit 1
aws iam get-role-policy --role-name "$ROLE" --policy-name AvaCanaryThrowaway --query PolicyName --output text || exit 1
aws iam delete-role-policy --role-name "$ROLE" --policy-name AvaCanaryThrowaway || exit 1
aws iam get-role-policy --role-name "$ROLE" --policy-name AvaCanaryThrowaway 2>&1 | grep -o "NoSuchEntity" \
  && echo "CLEANUP_PATH_PROVEN: put -> get -> delete -> NoSuchEntity" || { echo "CLEANUP_PATH_UNPROVEN - ABORT"; exit 1; }

say "1. GRANT THE CANARY AN ALLOW, so the baseline can succeed"
aws iam put-role-policy --role-name "$ROLE" --policy-name AvaCanaryAllow \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["bedrock:InvokeModel","bedrock:InvokeModelWithResponseStream","bedrock:Converse","bedrock:ConverseStream"],"Resource":"*"}]}' || exit 1
echo "allow attached; waiting for IAM propagation"
sleep 20

say "2. BASELINE: invoke $TARGET as the canary role"
aws sts assume-role --role-arn "arn:aws:iam::${ACCT}:role/${ROLE}" --role-session-name canary-before > cred.json 2>&1 || { cat cred.json; exit 1; }
use_role_creds cred.json || exit 1
echo "confirmed calling as: $(aws sts get-caller-identity --query Arn --output text)"
B=$(invoke_target); BC=$(classify "$B")
drop_role_creds
echo "BEFORE = $BC"
echo "$B" | head -c 300
[ "$BC" = "SUCCESS" ] || { echo ""; echo "ABORT: baseline is not SUCCESS, so a later denial would prove nothing."; exit 1; }

say "3. ATTACH THE DENY (same statement shape as the live plan, scoped to the canary target)"
aws iam put-role-policy --role-name "$ROLE" --policy-name "$POLICY" --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"AvaModelGovernanceDenyUnapprovedModelInvocation\",\"Effect\":\"Deny\",\"Action\":[\"bedrock:InvokeModel\",\"bedrock:InvokeModelWithResponseStream\",\"bedrock:Converse\",\"bedrock:ConverseStream\"],\"Resource\":[\"arn:aws:bedrock:*::foundation-model/${TARGET}\"]}]}" || exit 1
say "3b. VERIFY THE WRITE INDEPENDENTLY of the put response"
aws iam get-role-policy --role-name "$ROLE" --policy-name "$POLICY" --query 'PolicyDocument.Statement[0].Effect' --output text
echo "waiting for IAM propagation"
sleep 25

say "4. AFTER: invoke the SAME model as the SAME role"
aws sts assume-role --role-arn "arn:aws:iam::${ACCT}:role/${ROLE}" --role-session-name canary-after > cred.json 2>&1
use_role_creds cred.json || exit 1
echo "confirmed calling as: $(aws sts get-caller-identity --query Arn --output text)"
A=$(invoke_target); AC=$(classify "$A")
drop_role_creds
echo "AFTER = $AC"
echo "$A" | head -c 400

say "5. REMOVE THE DENY and confirm the invocation is restored"
aws iam delete-role-policy --role-name "$ROLE" --policy-name "$POLICY" || exit 1
sleep 25
aws sts assume-role --role-arn "arn:aws:iam::${ACCT}:role/${ROLE}" --role-session-name canary-restore > cred.json 2>&1
use_role_creds cred.json || exit 1
R=$(invoke_target); RC=$(classify "$R")
drop_role_creds
echo "RESTORED = $RC"

say "VERDICT"
echo "BEFORE=$BC  AFTER=$AC  RESTORED=$RC"
if [ "$BC" = "SUCCESS" ] && [ "$AC" = "DENIED_EXPLICIT" ] && [ "$RC" = "SUCCESS" ]; then
  echo "PROVEN: the Deny statement PREVENTS the invocation, and removing it restores it."
else
  echo "NOT PROVEN - do not claim prevention. Read the three classifications above."
fi

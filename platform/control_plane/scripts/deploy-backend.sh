#!/usr/bin/env bash
set -euo pipefail

# Deploy the Control Plane backend to ECS.
#
# Reads the ECR repo URL, ECS cluster, and ECS service NAMES from
# `terraform output` so the script stays in sync with whatever name_prefix
# the stack was deployed under (e.g. ava-cp-dev-110193). Hardcoded legacy
# names (ava-control-plane-backend / ava-litellm-test) are gone.
#
# Usage:
#   ./deploy-backend.sh [--profile AWS_PROFILE] [--region REGION] [--skip-build]
#
# Prereqs:
#   - Stack already provisioned (see infrastructure/scripts/deploy-full.sh).
#   - finch or docker installed.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
INFRA_DIR="$SCRIPT_DIR/../infrastructure"

AWS_PROFILE="${AWS_PROFILE:-default}"
AWS_REGION="${AWS_REGION:-us-east-1}"
SKIP_BUILD=0

while [[ $# -gt 0 ]]; do
  case $1 in
    --profile) AWS_PROFILE="$2"; shift 2 ;;
    --region) AWS_REGION="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --cluster) ECS_CLUSTER="$2"; shift 2 ;;
    --service) ECS_SERVICE="$2"; shift 2 ;;
    --ecr-repo) ECR_REPO="$2"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done
export AWS_PROFILE AWS_REGION

# --- Resolve deployed names ----------------------------------------------
#
# WHY THERE IS A FALLBACK NOW, AND IT IS THE REASON THIS WHOLE SCRIPT HAD NEVER RUN.
#
# This block read ONLY `terraform output`, and this estate has **0 `.tfstate` files** with
# the S3 backend commented out at `infrastructure/main.tf:12`. So every invocation exited 1
# here, before building anything. Measured 2026-12-10, and the frontend sibling had the same
# gate and the same outcome: `build-info.json` is **404** in the live bucket, i.e. that
# script has never deployed either.
#
# THIS MATTERS BECAUSE THE DIAGNOSIS ON RECORD WAS WRONG ABOUT THE CAUSE. The sha-tag
# regression was attributed to "the discipline lives in an untracked script" - true, but a
# symptom. The cause is that the TRACKED path could not start, so people reached for a
# scratch script, and `:latest` went out unattributable. Everything below this line was
# already correct; it was simply unreachable.
#
# Resolution order: explicit flags/env > terraform output > discovery from AWS. Explicit
# first so an operator can always override. Terraform next, because where it HAS state it is
# the declared truth. Discovery last, because it reflects what is actually running.
ECS_CLUSTER="${ECS_CLUSTER:-}"
ECS_SERVICE="${ECS_SERVICE:-}"
ECR_REPO="${ECR_REPO:-}"
CLUSTER_TOKEN="${CLUSTER_TOKEN:-ava-cp}"

if [[ -z "$ECR_REPO" || -z "$ECS_CLUSTER" || -z "$ECS_SERVICE" ]]; then
  if [[ -d "$INFRA_DIR" ]]; then
    echo "Reading terraform outputs from $INFRA_DIR..."
    pushd "$INFRA_DIR" >/dev/null
    [[ -z "$ECR_REPO" ]] && ECR_REPO="$(terraform output -raw ecr_repository_url 2>/dev/null || true)"
    [[ -z "$ECS_CLUSTER" ]] && ECS_CLUSTER="$(terraform output -raw ecs_cluster_name 2>/dev/null || true)"
    [[ -z "$ECS_SERVICE" ]] && ECS_SERVICE="$(terraform output -raw ecs_service_name 2>/dev/null || true)"
    popd >/dev/null
  fi
fi

# DISCOVERY REFUSES ON AMBIGUITY RATHER THAN PICKING ONE. This account holds six ECS
# clusters and 52 HTTP APIs; a fallback to `[0]` has already resolved an unrelated app's
# gateway here once. A confident wrong answer is worse than an exception, so anything other
# than exactly one match is an error naming the candidates.
if [[ -z "$ECS_CLUSTER" ]]; then
  echo "No cluster from flags or terraform; discovering clusters matching '$CLUSTER_TOKEN'..."
  mapfile -t CANDIDATES < <(aws ecs list-clusters --region "$AWS_REGION" --output json 2>/dev/null \
    | python -c "
import json,sys
tok=sys.argv[1]
for a in json.load(sys.stdin).get('clusterArns',[]):
    n=a.rsplit('/',1)[-1]
    if tok in n: print(n)
" "$CLUSTER_TOKEN" 2>/dev/null | tr -d '\r' || true)
  if [[ ${#CANDIDATES[@]} -ne 1 ]]; then
    echo "ERROR: expected exactly one cluster containing '$CLUSTER_TOKEN', found ${#CANDIDATES[@]}:"
    printf '       %s\n' "${CANDIDATES[@]:-<none>}"
    echo "       Pass --cluster explicitly, or set CLUSTER_TOKEN to narrow it."
    exit 1
  fi
  ECS_CLUSTER="${CANDIDATES[0]}"
fi

if [[ -z "$ECS_SERVICE" ]]; then
  echo "Discovering the service in $ECS_CLUSTER..."
  mapfile -t SVCS < <(aws ecs list-services --cluster "$ECS_CLUSTER" --region "$AWS_REGION" \
    --output json 2>/dev/null | python -c "
import json,sys
for a in json.load(sys.stdin).get('serviceArns',[]): print(a.rsplit('/',1)[-1])
" 2>/dev/null | tr -d '\r' || true)
  if [[ ${#SVCS[@]} -ne 1 ]]; then
    echo "ERROR: expected exactly one service in '$ECS_CLUSTER', found ${#SVCS[@]}:"
    printf '       %s\n' "${SVCS[@]:-<none>}"
    echo "       Pass --service explicitly."
    exit 1
  fi
  ECS_SERVICE="${SVCS[0]}"
fi

# The ECR repo comes from the RUNNING task definition's image. That is authoritative - it is
# the image ECS actually pulls - where a name convention would be a guess. The reference is
# untagged in this estate, which is itself the provenance defect, so any tag is stripped.
if [[ -z "$ECR_REPO" ]]; then
  echo "Resolving the ECR repo from $ECS_SERVICE's task definition..."
  TD="$(aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
    --region "$AWS_REGION" --query 'services[0].taskDefinition' --output text 2>/dev/null || true)"
  ECR_REPO="$(aws ecs describe-task-definition --task-definition "$TD" --region "$AWS_REGION" \
    --output json 2>/dev/null | python -c "
import json,sys
d=json.load(sys.stdin)['taskDefinition']
for c in d['containerDefinitions']:
    if c['name']=='backend' or len(d['containerDefinitions'])==1:
        img=c['image']
        print(img.split(':')[0] if img.count(':')==1 or '@' not in img else img.split('@')[0])
        break
" 2>/dev/null | tr -d '\r' || true)"
fi

if [[ -z "$ECR_REPO" || -z "$ECS_CLUSTER" || -z "$ECS_SERVICE" ]]; then
  echo "ERROR: could not resolve one of ECR repo / ECS cluster / ECS service."
  echo "       Pass --cluster / --service / --ecr-repo, or deploy where terraform has state."
  exit 1
fi
ECR_REGISTRY="${ECR_REPO%%/*}"
echo "  ECR repo:      $ECR_REPO"
echo "  ECS cluster:   $ECS_CLUSTER"
echo "  ECS service:   $ECS_SERVICE"

# --- PRE-FLIGHT: every target must exist before anything is built or pushed ---
#
# The MR for this branch records that `deploy.sh`'s `deploy_aws()` still names a cluster and
# two services that do not exist, and that guessing the names right would leave a script
# that LOOKS repaired and fails later. A pre-flight is the cheap honest version: it would
# have surfaced that on first use instead of after a push.
echo "Pre-flight: confirming cluster, service and repository exist..."
aws ecs describe-clusters --clusters "$ECS_CLUSTER" --region "$AWS_REGION" \
  --query 'clusters[0].clusterName' --output text 2>/dev/null | grep -q . \
  || { echo "ERROR: cluster '$ECS_CLUSTER' not found. Nothing built or pushed."; exit 1; }
aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --region "$AWS_REGION" --query 'services[0].status' --output text 2>/dev/null | grep -q ACTIVE \
  || { echo "ERROR: service '$ECS_SERVICE' is not ACTIVE. Nothing built or pushed."; exit 1; }
aws ecr describe-repositories --repository-names "${ECR_REPO##*/}" --region "$AWS_REGION" \
  >/dev/null 2>&1 \
  || { echo "ERROR: ECR repo '${ECR_REPO##*/}' not found. Nothing built or pushed."; exit 1; }
echo "  all three reachable."

# --- Detect container CLI ---
if command -v finch &>/dev/null; then
  CLI=finch
elif command -v docker &>/dev/null; then
  CLI=docker
else
  echo "ERROR: Neither finch nor docker found. Install one to continue."
  exit 1
fi
echo "Using container CLI: $CLI"

# --- Commit tag: the ONLY thing that can answer "which commit is running" -----
#
# WHY THIS EXISTS. The ECS task definition references the ECR repo UNTAGGED, which Docker
# resolves as `:latest`. So `:latest` alone cannot answer "which commit is deployed", and
# on 2026-11-20 that cost a real outage: an image pushed at 12:57 with a fresh timestamp
# had been built from source predating a fix that was already in main, and nothing in ECR,
# ECS or the logs could say so. Every status check read healthy.
#
# That was fixed by hand with a sha tag -- and the fix lasted exactly ONE deploy, because
# the tagging step lived in an UNTRACKED scratch script while THIS tracked script still
# pushed `:latest` only. The 2026-11-21 deploy went out untagged again. A fix that lives
# outside version control is not a fix; it is a habit on one machine. Hence it is here.
GIT_SHA="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || true)"
if [[ -z "$GIT_SHA" ]]; then
  echo "ERROR: cannot read a git sha from $REPO_ROOT, so this image would be"
  echo "       unattributable once pushed. Deploy from a git checkout."
  exit 1
fi

# A sha tag on an image built from a dirty tree is a FALSE claim -- it names a commit whose
# content is not what was built. Rather than block the deploy, say so in the tag itself, so
# the lie is impossible: `-dirty` is the git-describe convention and reads as a warning
# wherever the tag is seen (ECR console, `describe-images`, this script's own output).
if [[ -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
  IMAGE_TAG="${GIT_SHA}-dirty"
  echo "  WARNING: tracked files are modified, so the image does NOT match $GIT_SHA."
  echo "           Tagging it '$IMAGE_TAG' instead of claiming a clean commit."
else
  IMAGE_TAG="$GIT_SHA"
fi
echo "  Commit tag:    $IMAGE_TAG"

# --- Build Docker image ---
if [[ $SKIP_BUILD -eq 0 ]]; then
  echo "Building backend Docker image..."
  cd "$REPO_ROOT"
  # `--build-arg AVA_BUILD_COMMIT` populates the OCI
  # `org.opencontainers.image.revision` LABEL in the Dockerfile. A LABEL as well as a tag,
  # because this ECR repo is MUTABLE and `latest` has already been repointed off the one
  # sha-tagged image this account ever had: a tag can be moved, a label travels inside the
  # image. `verify_deployed_provenance.py` reads exactly this label, so an unset build-arg
  # leaves it empty and that script reports NONE rather than inventing an answer.
  $CLI build --platform linux/amd64 \
    -f platform/control_plane/backend/Dockerfile \
    --build-arg "AVA_BUILD_COMMIT=${IMAGE_TAG}" \
    -t "${ECR_REPO}:latest" \
    -t "${ECR_REPO}:${IMAGE_TAG}" .
else
  # --skip-build reuses whatever `:latest` is already local. It still has to carry the
  # commit tag, or `--skip-build` would silently reintroduce the unattributable push this
  # whole block exists to prevent.
  echo "Skipping build; tagging existing :latest as $IMAGE_TAG"
  $CLI tag "${ECR_REPO}:latest" "${ECR_REPO}:${IMAGE_TAG}"
fi

# --- ECR login ---
echo "Logging into ECR ($ECR_REGISTRY)..."
aws ecr get-login-password --region "$AWS_REGION" | \
  $CLI login --username AWS --password-stdin "$ECR_REGISTRY"

# --- Push ---
#
# Push the commit tag FIRST. If the second push fails, the surviving state is an image
# that is attributable but not yet current -- which is diagnosable. The reverse order
# leaves `:latest` moved with no record of what it points at, i.e. the original bug.
echo "Pushing image ($IMAGE_TAG, then latest)..."
$CLI push "${ECR_REPO}:${IMAGE_TAG}"
$CLI push "${ECR_REPO}:latest"

# Read the tags back out of ECR rather than trusting the push's exit code: this is the
# claim everything downstream depends on, and it costs one API call.
echo "Verifying the pushed image carries both tags..."
PUSHED_TAGS="$(aws ecr describe-images \
  --repository-name "${ECR_REPO##*/}" \
  --image-ids "imageTag=${IMAGE_TAG}" \
  --region "$AWS_REGION" \
  --query 'imageDetails[0].imageTags' --output text 2>/dev/null || true)"
if [[ "$PUSHED_TAGS" != *"$IMAGE_TAG"* || "$PUSHED_TAGS" != *latest* ]]; then
  echo "ERROR: expected the pushed digest to carry both '$IMAGE_TAG' and 'latest';"
  echo "       ECR reports: ${PUSHED_TAGS:-<nothing>}"
  echo "       Provenance is the point of this step, so this is a failure, not a warning."
  exit 1
fi
echo "  tags on the pushed digest: $PUSHED_TAGS"

# --- Force new deployment ---
echo "Rolling ECS service..."
aws ecs update-service \
  --cluster "$ECS_CLUSTER" \
  --service "$ECS_SERVICE" \
  --force-new-deployment \
  --region "$AWS_REGION" \
  --query 'service.status' \
  --output text

echo "Waiting for service to stabilize..."
aws ecs wait services-stable \
  --cluster "$ECS_CLUSTER" \
  --services "$ECS_SERVICE" \
  --region "$AWS_REGION"

echo "Backend deploy complete — commit $IMAGE_TAG."
echo "  To confirm later which commit is running, resolve the task's image digest and read"
echo "  its ECR tags; the task definition itself is untagged and cannot tell you."

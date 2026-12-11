#!/usr/bin/env bash
set -euo pipefail

# Deploy the Control Plane frontend to S3 + CloudFront.
#
# The frontend is a static Vite build served from S3 via CloudFront in this stack — not an
# ECS service.
#
# Usage:
#   ./deploy-frontend.sh [--profile AWS_PROFILE] [--region REGION] [--skip-build]
#                        [--bucket NAME] [--distribution ID] [--host ALIAS]
#                        [--prune-assets]
#
# ─────────────────────────────────────────────────────────────────────────────────────
# WHY THIS SCRIPT CHANGED ON 2026-12-10: THE GOVERN MODULE WAS FLASHING, AND TWO LINES OF
# THIS FILE CAUSED IT.
#
# Measured against the live demo: a client holding a cached `index.html` asks for chunk
# hashes that no longer exist, gets 404, and the app RELOADS — React Router's route-module
# loader calls `location.reload()` unthrottled on a failed chunk, and Vite's `preloadError`
# handler reloads every 10s. Reloading re-reads the same stale index. That is the flash, and
# Govern shows it worst because almost all its tabs are lazy chunks.
#
# Two causes, both here:
#
#   1. NOTHING CARRIED `Cache-Control`. Not index.html, not any of the 115 assets. With no
#      origin header CloudFront's default behaviour applies its legacy TTLs (DefaultTTL
#      3600, MaxTTL 86400) and browsers cache heuristically, so a stale index.html can
#      survive for an hour at an edge and far longer in a tab.
#   2. `--delete` REMOVED THE PREVIOUS GENERATION'S CHUNKS the moment the new ones landed,
#      so every stale client hard-failed instead of degrading.
#
# Either alone is survivable. Together they guarantee a window after every deploy in which
# some clients cannot load the app at all and reload forever.
#
# ─────────────────────────────────────────────────────────────────────────────────────
# AND WHY A CORRECT SCRIPT HAD NEVER RUN HERE, which matters more than the two lines.
#
# This file already wrote `build-info.json`, set `--metadata commit=`, and verified the
# stamp read-back — all correct. But it resolved the bucket and distribution ONLY from
# `terraform output`, and this estate has **0 `.tfstate` files** with the S3 backend block
# commented out in `infrastructure/main.tf:12`. So `terraform output` returned nothing and
# the script exited 1 before touching anything. Measured 2026-12-10: `build-info.json` is
# **404** in the live bucket — it has never been deployed by this path.
#
# That is why every deploy was by hand with no commit stamp. The diagnosis recorded earlier
# ("the discipline lives in an untracked script") was a symptom; THIS was the cause. So the
# resolution order below falls back to DISCOVERY from AWS, which needs no state: find the
# distribution by its alias, then take the bucket from that distribution's own S3 origin.
# That is authoritative — it is what the CDN actually serves — rather than a name guess.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="$SCRIPT_DIR/../frontend"
INFRA_DIR="$SCRIPT_DIR/../infrastructure"

AWS_PROFILE="${AWS_PROFILE:-default}"
AWS_REGION="${AWS_REGION:-us-east-1}"
SKIP_BUILD=0
PRUNE_ASSETS=0
BUCKET="${FRONTEND_BUCKET:-}"
CF_ID="${CLOUDFRONT_DISTRIBUTION_ID:-}"
# The demo front door. Used only to DISCOVER the distribution when no id is supplied and
# terraform has no state; override for another estate.
HOST_ALIAS="${FRONTEND_HOST:-ava-demo.fsi.pace.aws.dev}"

while [[ $# -gt 0 ]]; do
  case $1 in
    --profile) AWS_PROFILE="$2"; shift 2 ;;
    --region) AWS_REGION="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --bucket) BUCKET="$2"; shift 2 ;;
    --distribution) CF_ID="$2"; shift 2 ;;
    --host) HOST_ALIAS="$2"; shift 2 ;;
    --prune-assets) PRUNE_ASSETS=1; shift ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done
export AWS_PROFILE AWS_REGION

# --- Resolve bucket + distribution ---------------------------------------
#
# Order: explicit flags/env > terraform output > discovery from CloudFront. Explicit first
# so an operator can always override; terraform next because where it HAS state it is the
# declared truth; discovery last because it reflects reality rather than intent.
if [[ -z "$BUCKET" || -z "$CF_ID" ]]; then
  if [[ -d "$INFRA_DIR" ]]; then
    echo "Reading terraform outputs from $INFRA_DIR..."
    pushd "$INFRA_DIR" >/dev/null
    [[ -z "$BUCKET" ]] && BUCKET="$(terraform output -raw frontend_bucket_name 2>/dev/null || true)"
    [[ -z "$CF_ID" ]] && CF_ID="$(terraform output -raw cloudfront_distribution_id 2>/dev/null || true)"
    popd >/dev/null
  fi
fi

if [[ -z "$CF_ID" ]]; then
  echo "No distribution id from flags or terraform; discovering by alias '$HOST_ALIAS'..."
  CF_ID="$(aws cloudfront list-distributions --output json 2>/dev/null \
    | python -c "
import json,sys
host=sys.argv[1]
d=json.load(sys.stdin).get('DistributionList') or {}
for i in d.get('Items') or []:
    if host in ((i.get('Aliases') or {}).get('Items') or []):
        print(i['Id']); break
" "$HOST_ALIAS" 2>/dev/null | tr -d '\r' || true)"
fi

if [[ -z "$CF_ID" ]]; then
  echo "ERROR: could not resolve a CloudFront distribution."
  echo "       Pass --distribution <id>, or --host <alias> that one of them serves."
  exit 1
fi

# The bucket comes from the distribution's own S3 origin. A name convention would be a
# guess; this is what the CDN is actually serving, so a mismatch is impossible by
# construction.
if [[ -z "$BUCKET" ]]; then
  echo "Resolving the bucket from distribution $CF_ID's S3 origin..."
  BUCKET="$(aws cloudfront get-distribution-config --id "$CF_ID" --output json 2>/dev/null \
    | python -c "
import json,sys
c=json.load(sys.stdin)['DistributionConfig']
for o in (c.get('Origins') or {}).get('Items') or []:
    dom=o.get('DomainName','')
    if '.s3' in dom:
        print(dom.split('.s3')[0]); break
" 2>/dev/null | tr -d '\r' || true)"
fi

if [[ -z "$BUCKET" ]]; then
  echo "ERROR: could not resolve the frontend bucket. Pass --bucket <name>."
  exit 1
fi

CF_DOMAIN="$(aws cloudfront get-distribution --id "$CF_ID" \
  --query 'Distribution.DomainName' --output text 2>/dev/null || true)"
API_URL="${VITE_API_URL:-https://${HOST_ALIAS}}"

echo "  Bucket:        $BUCKET"
echo "  Distribution:  $CF_ID"
echo "  API_URL:       $API_URL"

# --- PRE-FLIGHT: both targets must exist before anything is uploaded -----
#
# A deploy that fails HALFWAY is worse than one that refuses to start: assets land, the
# index does not, and clients are left mid-generation. The tracked backend deploy path in
# `deploy.sh` has no such check and still names a cluster that does not exist, which is how
# a script can look repaired and fail later.
echo "Pre-flight: confirming the bucket and distribution exist..."
if ! aws s3api head-bucket --bucket "$BUCKET" --region "$AWS_REGION" >/dev/null 2>&1; then
  echo "ERROR: bucket '$BUCKET' is not reachable. Nothing uploaded."
  exit 1
fi
if ! aws cloudfront get-distribution --id "$CF_ID" >/dev/null 2>&1; then
  echo "ERROR: distribution '$CF_ID' is not reachable. Nothing uploaded."
  exit 1
fi
echo "  both reachable."

# --- Commit provenance ---------------------------------------------------
#
# A CONTENT-HASHED FILENAME LOOKS LIKE PROVENANCE AND IS NOT. `assets/index-<hash>.js`
# identifies the BYTES; it says nothing about the commit that produced them. A changed hash
# proves a rebuild happened, never that the rebuild contained the fix you wanted — which is
# exactly how a stale deploy passes inspection. Measured 2026-12-09: the live bundle was
# ~Nov-21 code under a Dec-03 timestamp, with new hashes and a completed invalidation.
GIT_SHA="$(git -C "$FRONTEND_DIR" rev-parse --short HEAD 2>/dev/null || true)"
if [[ -z "$GIT_SHA" ]]; then
  echo "ERROR: cannot read a git sha, so this deploy would be unattributable."
  echo "       Deploy from a git checkout."
  exit 1
fi
GIT_CLEAN=true
if [[ -n "$(git -C "$FRONTEND_DIR" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
  GIT_CLEAN=false
  echo "  WARNING: tracked files are modified — the build does NOT match $GIT_SHA exactly."
fi
echo "  Commit:        $GIT_SHA (clean=$GIT_CLEAN)"

# --- Build frontend ---
if [[ $SKIP_BUILD -eq 0 ]]; then
  echo "Building frontend..."
  pushd "$FRONTEND_DIR" >/dev/null
  if [[ -f package-lock.json ]]; then
    npm ci
  else
    npm install
  fi
  VITE_API_URL="$API_URL" npm run build
  popd >/dev/null
fi

# --- Stamp the build ------------------------------------------------------
#
# A FILE at the site root, not only S3 object metadata, because it is strictly more useful:
# `https://<host>/build-info.json` answers "which commit is served" over plain HTTP with no
# AWS credentials. Metadata is set too, but `s3 sync` only uploads CHANGED files, so
# metadata alone would silently skip anything unchanged.
#
# `builtFromThisCheckout` is the honest part. With --skip-build we ship whatever dist/
# already held, possibly from a different commit; claiming $GIT_SHA built it would be the
# false provenance this block exists to prevent.
BUILT_FROM_CHECKOUT=true
[[ $SKIP_BUILD -eq 1 ]] && BUILT_FROM_CHECKOUT=false
cat > "$FRONTEND_DIR/dist/build-info.json" <<JSON
{
  "commit": "$GIT_SHA",
  "treeClean": $GIT_CLEAN,
  "builtFromThisCheckout": $BUILT_FROM_CHECKOUT,
  "deployedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
JSON
echo "  Wrote dist/build-info.json"

# --- Sync to S3, ASSETS FIRST AND WITHOUT --delete -----------------------
#
# THE ORDER IS THE FIX, not a preference.
#
# `index.html` is the file that NAMES the chunk hashes. Upload it first and every client
# that reads it immediately starts requesting chunks that are still uploading — the same
# 404-into-reload-loop this script caused with `--delete`, just in a narrower window. So:
# content-addressed assets go up first and become fetchable, THEN the index that points at
# them flips over. The switch is as close to atomic as S3 allows.
#
# ASSETS ARE IMMUTABLE AND SAFE TO CACHE FOREVER, precisely because their names contain a
# content hash: a changed file gets a new name, so a year-long max-age can never serve stale
# content. That is also what makes the CDN cheap and fast.
echo "Syncing assets to s3://$BUCKET (additive, long-cached, immutable)..."
aws s3 sync "$FRONTEND_DIR/dist/" "s3://$BUCKET/" \
  --region "$AWS_REGION" \
  --exclude "index.html" --exclude "build-info.json" \
  --metadata "commit=$GIT_SHA" \
  --cache-control "public, max-age=31536000, immutable"

# `index.html` MUST NOT be cached: it is the pointer, and a cached pointer into deleted
# chunks is the whole defect. `no-cache` means revalidate every time, not "never store" —
# the ETag still saves the bytes when nothing changed.
#
# `build-info.json` carries the same header for a different reason: a cached provenance
# answer is a wrong provenance answer, and this file exists to be trusted.
echo "Uploading index.html and build-info.json (no-cache)..."
for f in index.html build-info.json; do
  aws s3 cp "$FRONTEND_DIR/dist/$f" "s3://$BUCKET/$f" \
    --region "$AWS_REGION" \
    --metadata "commit=$GIT_SHA" \
    --cache-control "no-cache, must-revalidate" \
    --content-type "$([[ $f == *.json ]] && echo application/json || echo text/html)"
done

# PREVIOUS-GENERATION ASSETS ARE KEPT BY DEFAULT, and that is deliberate.
#
# `--delete` is what turned a stale client into a hard failure: its chunks vanished the
# instant the new ones arrived. Keeping them means a client mid-navigation still completes,
# and the cost is some orphaned objects — which the bucket's versioning already retains
# anyway. Prune explicitly, later, when no client can still be holding the old index:
#   ./deploy-frontend.sh --prune-assets   (or an S3 lifecycle rule, which is better)
if [[ $PRUNE_ASSETS -eq 1 ]]; then
  echo "Pruning assets absent from this build (--prune-assets)..."
  echo "  NOTE: any client still holding the previous index.html will hard-fail after this."
  aws s3 sync "$FRONTEND_DIR/dist/" "s3://$BUCKET/" \
    --region "$AWS_REGION" --delete \
    --exclude "index.html" --exclude "build-info.json" \
    --cache-control "public, max-age=31536000, immutable"
fi

# --- Invalidate CloudFront ---
#
# Only the uncached pointers need invalidating. The assets are immutable and were just
# given a year-long max-age, so invalidating them would throw away a warm cache for nothing
# — and `/*` is also what makes an invalidation slow and (past the free tier) billable.
echo "Creating CloudFront invalidation for the pointers..."
INVALIDATION_ID=$(aws cloudfront create-invalidation \
  --distribution-id "$CF_ID" \
  --paths '/index.html' '/build-info.json' '/' \
  --query 'Invalidation.Id' --output text)
echo "  Invalidation: $INVALIDATION_ID"

# --- Verify, by reading back rather than trusting exit codes -------------
#
# The whole value of a stamp is that someone can later trust the answer, so an unverified
# stamp is worth very little. The cache header is verified too: it is the fix, and a fix
# that silently did not apply is how this recurs.
echo "Verifying the commit stamp and cache headers in S3..."
LANDED_COMMIT="$(aws s3api head-object --bucket "$BUCKET" --key build-info.json \
  --region "$AWS_REGION" --query 'Metadata.commit' --output text 2>/dev/null || true)"
if [[ "$LANDED_COMMIT" != "$GIT_SHA" ]]; then
  echo "ERROR: build-info.json reports commit '${LANDED_COMMIT:-<none>}', expected '$GIT_SHA'."
  exit 1
fi
INDEX_CC="$(aws s3api head-object --bucket "$BUCKET" --key index.html \
  --region "$AWS_REGION" --query 'CacheControl' --output text 2>/dev/null || true)"
case "$INDEX_CC" in
  *no-cache*) : ;;
  *) echo "ERROR: index.html Cache-Control is '${INDEX_CC:-<none>}', expected no-cache."
     echo "       Without it a cached index points at deleted chunks and the app reloads"
     echo "       in a loop. That is the defect this deploy exists to fix."
     exit 1 ;;
esac
ASSET_KEY="$(aws s3api list-objects-v2 --bucket "$BUCKET" --prefix assets/ \
  --region "$AWS_REGION" --query 'Contents[0].Key' --output text 2>/dev/null || true)"
if [[ -n "$ASSET_KEY" && "$ASSET_KEY" != "None" ]]; then
  ASSET_CC="$(aws s3api head-object --bucket "$BUCKET" --key "$ASSET_KEY" \
    --region "$AWS_REGION" --query 'CacheControl' --output text 2>/dev/null || true)"
  case "$ASSET_CC" in
    *immutable*) : ;;
    *) echo "WARNING: $ASSET_KEY Cache-Control is '${ASSET_CC:-<none>}', expected immutable."
       echo "         Assets uploaded by an earlier run keep their old headers because"
       echo "         's3 sync' skips unchanged files. Re-run with --prune-assets, or"
       echo "         re-upload, to normalise them." ;;
  esac
fi
echo "  confirmed: commit=$GIT_SHA, index.html=$INDEX_CC"

echo "Frontend deploy complete — commit $GIT_SHA."
echo "URL: https://$HOST_ALIAS/"
echo "Provenance: https://$HOST_ALIAS/build-info.json"
echo "  NOTE: the invalidation may still be in progress, so that URL can serve the PREVIOUS"
echo "  stamp for a minute or two. S3 is already correct (verified above)."
echo "  CloudFront domain: ${CF_DOMAIN:-unknown}"

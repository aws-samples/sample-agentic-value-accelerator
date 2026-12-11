#!/bin/bash

# Script to generate an Amazon Cognito access token for testing.
#
# This obtains a *user* access token via the USER_PASSWORD_AUTH flow using
# `aws cognito-idp initiate-auth` (falling back to admin-initiate-auth with
# ADMIN_USER_PASSWORD_AUTH when the public client flow is not enabled).
#
# Output contract: the raw access token is echoed to stdout on success so that
# callers can capture it, e.g.
#   export COGNITO_TOKEN="$(./tests/utils/generate_cognito_token.sh)"
# All human-readable status messages are written to stderr to keep stdout clean.
#
# Required environment variables:
#   COGNITO_USER_POOL_ID   e.g. us-west-2_abc123
#   COGNITO_CLIENT_ID      the app client ID
#   COGNITO_USERNAME       the Cognito username (or email alias)
#   COGNITO_PASSWORD       the user's password
#   AWS_REGION             e.g. us-west-2 (falls back to AWS_DEFAULT_REGION)
#
# Optional:
#   COGNITO_CLIENT_SECRET  required only if the app client has a secret (adds
#                          the SECRET_HASH to the auth parameters)

set -euo pipefail

# Token cache file location
TOKEN_CACHE_FILE="${HOME}/.cognito_token_cache"

# All diagnostics go to stderr so stdout stays a clean token stream.
log() { echo "$@" >&2; }

# Resolve region from AWS_REGION or AWS_DEFAULT_REGION
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"

# Function to save token to cache file
save_token_to_cache() {
    local token="$1"
    # Remove any whitespace/newlines (JWT tokens should not have spaces)
    token=$(echo -n "$token" | tr -d '[:space:]')
    echo "export COGNITO_TOKEN=\"$token\"" > "$TOKEN_CACHE_FILE"
    chmod 600 "$TOKEN_CACHE_FILE"  # Secure the file
}

# Compute the Cognito SECRET_HASH (base64(HMAC-SHA256(username + client_id, client_secret)))
# Only needed when the app client is configured with a client secret.
compute_secret_hash() {
    local username="$1"
    local client_id="$2"
    local client_secret="$3"
    echo -n "${username}${client_id}" \
        | openssl dgst -sha256 -hmac "$client_secret" -binary \
        | openssl enc -base64
}

# Validate required configuration
: "${COGNITO_USER_POOL_ID:?Set COGNITO_USER_POOL_ID (e.g. us-west-2_abc123)}"
: "${COGNITO_CLIENT_ID:?Set COGNITO_CLIENT_ID (the app client ID)}"
: "${COGNITO_USERNAME:?Set COGNITO_USERNAME}"
: "${COGNITO_PASSWORD:?Set COGNITO_PASSWORD}"

if [ -z "$REGION" ]; then
    log "ERROR: AWS_REGION (or AWS_DEFAULT_REGION) is required"
    exit 1
fi

if ! command -v aws >/dev/null 2>&1; then
    log "ERROR: AWS CLI is not installed"
    exit 1
fi

log "=========================================="
log "Amazon Cognito Token Generator"
log "=========================================="
log "User Pool: $COGNITO_USER_POOL_ID"
log "Client ID: $COGNITO_CLIENT_ID"
log "Region:    $REGION"
log ""

# Build auth parameters. Add SECRET_HASH only when a client secret is provided.
AUTH_PARAMS="USERNAME=${COGNITO_USERNAME},PASSWORD=${COGNITO_PASSWORD}"
if [ -n "${COGNITO_CLIENT_SECRET:-}" ]; then
    SECRET_HASH=$(compute_secret_hash "$COGNITO_USERNAME" "$COGNITO_CLIENT_ID" "$COGNITO_CLIENT_SECRET")
    AUTH_PARAMS="${AUTH_PARAMS},SECRET_HASH=${SECRET_HASH}"
fi

log "Requesting access token via USER_PASSWORD_AUTH..."

# Try the public client flow first (initiate-auth / USER_PASSWORD_AUTH).
set +e
AUTH_RESULT=$(aws cognito-idp initiate-auth \
    --region "$REGION" \
    --client-id "$COGNITO_CLIENT_ID" \
    --auth-flow USER_PASSWORD_AUTH \
    --auth-parameters "$AUTH_PARAMS" \
    --output json 2>/tmp/cognito_err.$$)
INITIATE_RC=$?
set -e

if [ $INITIATE_RC -ne 0 ]; then
    log "USER_PASSWORD_AUTH via initiate-auth failed; trying admin-initiate-auth (ADMIN_USER_PASSWORD_AUTH)..."
    log "  (reason: $(cat /tmp/cognito_err.$$ 2>/dev/null))"
    set +e
    AUTH_RESULT=$(aws cognito-idp admin-initiate-auth \
        --region "$REGION" \
        --user-pool-id "$COGNITO_USER_POOL_ID" \
        --client-id "$COGNITO_CLIENT_ID" \
        --auth-flow ADMIN_USER_PASSWORD_AUTH \
        --auth-parameters "$AUTH_PARAMS" \
        --output json 2>/tmp/cognito_err.$$)
    ADMIN_RC=$?
    set -e
    if [ $ADMIN_RC -ne 0 ]; then
        log "ERROR: Failed to authenticate with Cognito"
        log "$(cat /tmp/cognito_err.$$ 2>/dev/null)"
        rm -f /tmp/cognito_err.$$
        exit 1
    fi
fi
rm -f /tmp/cognito_err.$$

ACCESS_TOKEN=$(echo "$AUTH_RESULT" | jq -r '.AuthenticationResult.AccessToken // empty')

if [ -z "$ACCESS_TOKEN" ] || [ "$ACCESS_TOKEN" == "null" ]; then
    log "ERROR: No AccessToken in the Cognito response (a challenge may be required)."
    log "$AUTH_RESULT"
    exit 1
fi

# Cache the token for convenience and report success on stderr.
save_token_to_cache "$ACCESS_TOKEN"
log "Access token obtained successfully."
log "Token cached to: $TOKEN_CACHE_FILE"
log ""

# The one and only thing on stdout: the raw access token.
echo "$ACCESS_TOKEN"

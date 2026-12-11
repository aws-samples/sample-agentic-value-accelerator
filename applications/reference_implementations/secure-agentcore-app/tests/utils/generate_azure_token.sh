#!/bin/bash

# DEPRECATED: Azure Entra ID has been replaced by Amazon Cognito for this demo.
#
# This is a thin backward-compatibility shim. It delegates to
# generate_cognito_token.sh, which obtains a Cognito user access token via
# `aws cognito-idp` and echoes the raw token to stdout.
#
# Prefer calling ./tests/utils/generate_cognito_token.sh directly. See that
# script for the required environment variables (COGNITO_USER_POOL_ID,
# COGNITO_CLIENT_ID, COGNITO_USERNAME, COGNITO_PASSWORD, AWS_REGION).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "NOTE: generate_azure_token.sh is deprecated; delegating to generate_cognito_token.sh" >&2

exec "${SCRIPT_DIR}/generate_cognito_token.sh" "$@"

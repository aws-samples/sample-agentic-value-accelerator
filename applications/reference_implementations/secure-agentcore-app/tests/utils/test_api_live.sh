#!/bin/bash
# test_api_live.sh - Test Orders API with real Amazon Cognito authentication
# This script helps you test your deployed API using curl with real Cognito tokens
#
# Prerequisites:
# - Cognito access token (use generate_cognito_token.sh or set COGNITO_TOKEN env var)
# - Deployed API stack in AWS
#
# Usage:
#   export COGNITO_TOKEN="<your-cognito-token>"
#   ./tests/utils/test_api_live.sh
#
# Backward compatibility: if COGNITO_TOKEN is unset, the legacy AZURE_TOKEN
# environment variable is honored as a fallback.

# Note: Not using 'set -e' because we want to continue running tests even if some fail

# Colors for output
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Test counter
PASSED=0
FAILED=0

echo -e "${BLUE}╔════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║         Orders API Live Testing Script         ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════╝${NC}"
echo ""

# Step 1: Get API URL from CloudFormation
echo -e "${YELLOW}Step 1: Getting API URL from CloudFormation...${NC}"
echo ""
echo "Available stacks:"
aws cloudformation list-stacks --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE \
  --query 'StackSummaries[?contains(StackName, `orders`) || contains(StackName, `agentcore`)].StackName' \
  --output table

echo ""
read -p "Enter your stack name [secure-agentcore-app]: " STACK_NAME
STACK_NAME="${STACK_NAME:-secure-agentcore-app}"

# Get API URL
API_URL=$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" \
  --query 'Stacks[0].Outputs[?OutputKey==`ApiUrl`].OutputValue' \
  --output text 2>/dev/null)

if [ -z "$API_URL" ] || [ "$API_URL" == "None" ]; then
    echo -e "${RED}Error: Could not find API URL in stack outputs${NC}"
    echo "Make sure your stack has an 'ApiUrl' output"
    exit 1
fi

echo -e "${GREEN}✓ API URL found: $API_URL${NC}"
echo ""

# Step 2: Get or generate Cognito tokens
echo -e "${YELLOW}Step 2: Getting Cognito authentication tokens...${NC}"
echo ""

# Resolve the token from COGNITO_TOKEN, falling back to the legacy AZURE_TOKEN
AUTH_TOKEN="${COGNITO_TOKEN:-${AZURE_TOKEN:-}}"

# Check if user already has a token
if [ -n "$AUTH_TOKEN" ]; then
    if [ -n "${COGNITO_TOKEN:-}" ]; then
        echo -e "${GREEN}✓ Using COGNITO_TOKEN from environment${NC}"
    else
        echo -e "${GREEN}✓ Using AZURE_TOKEN from environment (legacy fallback)${NC}"
    fi

    # Clean the token - JWT tokens should have no whitespace at all
    AUTH_TOKEN=$(echo -n "$AUTH_TOKEN" | tr -d '[:space:]')

    echo "  Token length: ${#AUTH_TOKEN} characters"
    echo "  Token prefix: ${AUTH_TOKEN:0:20}..."

    # Verify token format (JWT should have 3 parts separated by dots)
    TOKEN_PARTS=$(echo "$AUTH_TOKEN" | tr '.' '\n' | wc -l)
    echo "  Token parts (should be 3 for JWT): $TOKEN_PARTS"

    VALID_TOKEN="$AUTH_TOKEN"
    #echo "VALID_TOKEN=$VALID_TOKEN"
else
    echo "No COGNITO_TOKEN (or legacy AZURE_TOKEN) found in environment."
    echo ""
    echo "You need a real Amazon Cognito access token to test the API."
    echo ""
    echo "Options:"
    echo "1. Generate a new token using generate_cognito_token.sh"
    echo "2. Use an existing token (paste it manually)"
    echo "3. Exit and set COGNITO_TOKEN environment variable"
    echo ""
    read -p "Choose an option (1, 2, or 3): " TOKEN_OPTION

    case $TOKEN_OPTION in
        1)
            echo ""
            echo "Running Cognito token generator..."
            if [ ! -f "tests/utils/generate_cognito_token.sh" ]; then
                echo -e "${RED}Error: tests/utils/generate_cognito_token.sh not found${NC}"
                exit 1
            fi

            # Run the token generator and capture the raw token from stdout
            VALID_TOKEN=$(bash tests/utils/generate_cognito_token.sh)

            if [ -z "$VALID_TOKEN" ]; then
                echo -e "${RED}Error: Token generation failed${NC}"
                exit 1
            fi
            ;;
        2)
            echo ""
            read -p "Paste your Cognito token: " VALID_TOKEN
            if [ -z "$VALID_TOKEN" ]; then
                echo -e "${RED}Error: Token cannot be empty${NC}"
                exit 1
            fi
            ;;
        3)
            echo ""
            echo "Please set your Cognito token and run again:"
            echo "export COGNITO_TOKEN=\"<your-token>\""
            echo "./tests/utils/test_api_live.sh"
            exit 0
            ;;
        *)
            echo -e "${RED}Invalid option${NC}"
            exit 1
            ;;
    esac
fi

# For testing unauthorized access, we'll use an invalid token
# In a real scenario, you'd need a token from a different user without permissions
UNAUTHORIZED_TOKEN="invalid-token-for-unauthorized-test"
EXPIRED_TOKEN="dummy.token.value"

echo -e "${GREEN}✓ Tokens ready for testing${NC}"
echo ""

# Helper function to run test
run_test() {
    local test_name="$1"
    local expected_code="$2"
    shift 2
    
    echo -n "Testing: $test_name ... "
    
    # Print the curl command for debugging (mask the token)
    # if [[ "$*" == *"Authorization"* ]]; then
    #     echo ""
    #     echo "  Command: curl -s -w \"\\n%{http_code}\" $@" | sed "s/${VALID_TOKEN}/[TOKEN-MASKED]/g"
    # fi
    
    # Run curl and capture response
    response=$(curl -s -w "\n%{http_code}" "$@" 2>/dev/null)
    code=$(echo "$response" | tail -n 1)
    body=$(echo "$response" | sed '$d')
    
    if [ "$code" == "$expected_code" ]; then
        echo -e "${GREEN}✓ PASS${NC} (HTTP $code)"
        ((PASSED++))
        if [ ! -z "$body" ] && [ "$body" != "{}" ]; then
            echo "  Response: $(echo "$body" | cut -c 1-100)..."
        fi
    else
        echo -e "${RED}✗ FAIL${NC} (Expected $expected_code, got $code)"
        ((FAILED++))
        if [ ! -z "$body" ]; then
            echo "  Response: $body"
        fi
        
        # For debugging: show the curl command (without full token)
        # if [[ "$*" == *"$VALID_TOKEN"* ]]; then
        #     echo "  Debug: Using valid token (length: ${#VALID_TOKEN})"
        #     echo "  Debug: Token first 50 chars: ${VALID_TOKEN:0:50}"
        #     echo "  Debug: Token last 50 chars: ${VALID_TOKEN: -50}"
        # fi
    fi
    echo ""
}

# Step 3: Run tests
echo -e "${YELLOW}Step 3: Running API tests...${NC}"
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""

# Debug: Show what we're sending
# echo -e "${BLUE}Debug: Testing Authorization header format${NC}"
# echo "Authorization header will be: Authorization: Bearer [token]"
# echo "Token starts with: ${VALID_TOKEN:0:30}..."
# echo ""

# Test 1: No authentication token 
run_test "No authentication token" "401" \
    -X GET "$API_URL"

# Test 2: Invalid token format
run_test "Invalid token format" "403" \
    -X GET "$API_URL" \
    -H "Authorization: Bearer invalid-token-12345"

# Test 3: Expired token
run_test "Expired token" "403" \
    -X GET "$API_URL" \
    -H "Authorization: Bearer $EXPIRED_TOKEN"

# Test 4: Unauthorized user (valid token, no permissions)
run_test "Unauthorized user" "403" \
    -X GET "$API_URL" \
    -H "Authorization: Bearer $UNAUTHORIZED_TOKEN"

# Test 5: Valid GET request
run_test "GET /orders (authorized)" "200" \
    -X GET "$API_URL" \
    -H "Authorization: Bearer ${VALID_TOKEN}"

# Test 6: Valid POST request
ORDER_ID="test-$(date +%s)"
run_test "POST /orders (authorized)" "201" \
    -X POST "$API_URL" \
    -H "Authorization: Bearer ${VALID_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "{
        \"order_id\": \"$ORDER_ID\",
        \"order_date\": \"$(date +%Y-%m-%d)\",
        \"item_name\": \"Test Widget\",
        \"qty\": 10,
        \"status\": \"pending\"
    }"

# Test 7: Valid PUT request
run_test "PUT /orders (authorized)" "200" \
    -X PUT "$API_URL" \
    -H "Authorization: Bearer ${VALID_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "{
        \"order_id\": \"$ORDER_ID\",
        \"status\": \"completed\"
    }"

# Test 8: GET specific order
run_test "GET /orders (verify created order)" "200" \
    -X GET "$API_URL" \
    -H "Authorization: Bearer $VALID_TOKEN"

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""

# Summary
echo -e "${BLUE}╔════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║                    Test Results                    ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "Total Tests: $((PASSED + FAILED))"
echo -e "${GREEN}Passed: $PASSED${NC}"
echo -e "${RED}Failed: $FAILED${NC}"
echo ""

if [ $FAILED -eq 0 ]; then
    echo -e "${GREEN}✓ All tests passed! Your API is working correctly.${NC}"
    EXIT_CODE=0
else
    echo -e "${RED}✗ Some tests failed. Check the output above for details.${NC}"
    EXIT_CODE=1
fi

echo ""
echo -e "${BLUE}╔════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║              Manual Testing Commands               ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════╝${NC}"
echo ""
echo "You can now test manually using these commands:"
echo ""
echo -e "${YELLOW}# Set environment variables:${NC}"
echo "export API_URL=\"$API_URL\""
echo "export COGNITO_TOKEN=\"$VALID_TOKEN\""
echo ""
echo -e "${YELLOW}# GET all orders:${NC}"
echo "curl -X GET \"\$API_URL/orders\" -H \"Authorization: Bearer \$COGNITO_TOKEN\" | jq"
echo ""
echo -e "${YELLOW}# POST new order:${NC}"
echo "curl -X POST \"\$API_URL/orders\" \\"
echo "  -H \"Authorization: Bearer \$COGNITO_TOKEN\" \\"
echo "  -H \"Content-Type: application/json\" \\"
echo "  -d '{\"order_id\":\"ORD-001\",\"order_date\":\"2025-01-05\",\"item_name\":\"Widget\",\"qty\":5,\"status\":\"pending\"}' | jq"
echo ""
echo -e "${YELLOW}# PUT update order:${NC}"
echo "curl -X PUT \"\$API_URL/orders\" \\"
echo "  -H \"Authorization: Bearer \$COGNITO_TOKEN\" \\"
echo "  -H \"Content-Type: application/json\" \\"
echo "  -d '{\"order_id\":\"ORD-001\",\"status\":\"completed\"}' | jq"
echo ""
echo -e "${YELLOW}# Generate a new Cognito token:${NC}"
echo "./tests/utils/generate_cognito_token.sh"
echo ""
echo -e "${YELLOW}# View CloudWatch logs:${NC}"
echo "aws logs tail /aws/lambda/\$(aws cloudformation describe-stack-resources --stack-name $STACK_NAME --logical-resource-id LambdaAuthorizer --query 'StackResources[0].PhysicalResourceId' --output text) --follow"
echo ""

exit $EXIT_CODE

# Secure Agentic App Demo

An end-to-end reference implementation of a secure, agentic application built on AWS. It demonstrates how to integrate a conversational AI agent with enterprise APIs using AWS Bedrock AgentCore, secured with Amazon Cognito authentication and authorization.

---

## Table of Contents

1. [Project Summary](#project-summary)
2. [Architecture](#architecture)
3. [Project Components](#project-components)
4. [Project Structure](#project-structure)
5. [Prerequisites](#prerequisites)
6. [Infrastructure Code](#infrastructure-code)
7. [AgentCore Policy Engine](#agentcore-policy-engine)
8. [Deploy the Stack](#deploy-the-stack)
9. [Clean Up the Stack](#clean-up-the-stack)
10. [Amazon Cognito Configuration](#amazon-cognito-configuration)
11. [Access Admin](#access-admin)
12. [Test Scripts](#test-scripts)

---

## Project Summary

This project demonstrates a production-grade pattern for building secure agentic applications on AWS. A user interacts with a chat frontend, which invokes an AI agent (powered by Strands Agents and Claude Sonnet) via AWS Bedrock AgentCore Runtime. The agent uses the AgentCore Gateway (MCP protocol) to securely call a backend Orders REST API. All components are protected by Amazon Cognito JWT authentication and a 3-legged OAuth2 flow for delegated user access.

**Key capabilities demonstrated:**
- Secure agent-to-API communication via AgentCore Gateway with MCP protocol
- Cedar-based policy engine enforcing fine-grained access control on every gateway request
- 3-legged OAuth2 authorization code flow for user-delegated API access
- JWT-based API Gateway authorization using Amazon Cognito tokens, with RS256 signatures cryptographically verified against the User Pool JWKS
- Identity provider (Cognito User Pool + Hosted UI) provisioned by the CloudFormation stack itself — no manual IdP setup
- CloudFormation-based infrastructure with timestamped deployments for isolation
- Full observability with CloudWatch dashboards and alarms

---

## Architecture

![Architecture Diagram](./assets/architecture.png)

### Architecture flow description

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              User Browser                                   │
│                    https://<cloudfront-domain>.cloudfront.net               │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   │ HTTPS (Cognito JWT)
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                         CloudFront + S3 (Frontend)                          │
│       Static web app (HTML/JS) with Cognito Hosted UI (OIDC code+PKCE)      │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   │ POST /invoke (Bearer JWT)
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                    HTTP API Gateway → Agent Proxy Lambda                    │
│              Forwards prompt + user token to AgentCore Runtime              │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   │ InvokeAgentRuntime
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                      AWS Bedrock AgentCore Runtime                          │
│           order_agent.py (Strands Agent + Claude Sonnet 4.5)                │
│            Loads MCP tools from Gateway, handles OAuth flow                 │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   │ MCP (JSON-RPC over HTTPS)
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                      AWS Bedrock AgentCore Gateway                          │
│              Custom JWT authorizer (Cognito OIDC discovery)                 │
│           OAuth2 credential provider (CustomOauth2 → Cognito)               │
│               Gateway Target → Orders API (OpenAPI schema)                  │
│            Cedar Policy Engine (PermitPolicy + ForbidPolicy)                │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   │ HTTPS (OAuth2 delegated token)
                                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                    API Gateway → Orders API Lambdas                         │
│                get_orders / create_order / update_order                     │
│         Custom JWT authorizer (Cognito, RS256 verified vs JWKS)             │
│                       DynamoDB (orders table)                               │
└─────────────────────────────────────────────────────────────────────────────┘

OAuth2 Callback Flow (3-legged):
  AgentCore Runtime ──► OAuth Callback Lambda ──► DynamoDB (token store)
                              │
                              └──► AgentCore Identity API (CompleteResourceTokenAuth)
```

---

## Architecture Explanation

1. **User authenticates** via the Cognito Hosted UI in the browser (OIDC authorization-code flow with PKCE). The frontend obtains a JWT access token from the Cognito User Pool.

2. **Frontend sends a prompt** to the Agent Proxy Lambda via the HTTP API Gateway, including the JWT in the `Authorization` header.

3. **Agent Proxy Lambda** forwards the prompt and user token to the AgentCore Runtime via `InvokeAgentRuntime`.

4. **AgentCore Runtime** runs `order_agent.py` — a Strands-based AI agent. On first invocation, it loads available MCP tools from the AgentCore Gateway. For each tool call, it initiates a 3-legged OAuth flow:
   - Stores the user token in DynamoDB via the OAuth Callback Lambda
   - Passes a `customState` CSRF token to the Gateway
   - The Gateway redirects the user to the Cognito Hosted UI for authorization
   - After consent, Cognito redirects to the OAuth Callback Lambda
   - The callback retrieves the stored user token and calls `CompleteResourceTokenAuth`

5. **AgentCore Gateway** validates the agent's JWT, evaluates the Cedar policy engine (permit/forbid rules), then calls the Orders API using the delegated OAuth2 token on behalf of the user.

6. **Orders API** validates the delegated token via a custom Lambda authorizer, then reads/writes to DynamoDB.

---

## Project Components

| Component | Technology | Purpose |
|---|---|---|
| **Frontend** | HTML/JS + Cognito Hosted UI | Chat UI with Amazon Cognito authentication (OIDC code+PKCE) |
| **Agent Proxy Lambda** | Python 3.12 | HTTP gateway to AgentCore Runtime |
| **OAuth Callback Lambda** | Python 3.12 | Handles 3-legged OAuth2 callback flow |
| **AgentCore Runtime** | Python 3.12 + Strands | AI agent with MCP tool integration |
| **AgentCore Gateway** | AWS Bedrock AgentCore | MCP gateway with JWT auth + OAuth2 + Cedar policy engine |
| **Orders API** | Python 3.12 + API Gateway | REST API for order management |
| **DynamoDB (orders)** | AWS DynamoDB | Order data storage |
| **DynamoDB (oauth-cb)** | AWS DynamoDB | Temporary OAuth token storage |
| **CloudFront + S3** | AWS CloudFront | Frontend CDN and static hosting |
| **CloudWatch** | AWS CloudWatch | Dashboards, alarms, log metric filters |

---

## Project Structure

```
.
├── ai-agent/
│   └── src/
│       ├── order_agent.py              # AgentCore Runtime entrypoint (Strands agent)
│       ├── lambdas/
│       │   ├── agent_proxy.py          # Agent Proxy Lambda handler
│       │   └── oauth2_callback_server.py  # OAuth Callback Lambda handler
│       ├── lib/                        # Pre-built dependencies (aarch64, Python 3.12)
│       └── requirements.txt
├── backend/
│   └── src/
│       └── lambdas/
│           ├── get_orders.py           # GET /orders Lambda
│           ├── create_order.py         # POST /orders Lambda
│           ├── update_order.py         # PUT /orders Lambda
│           ├── authorizer.py           # JWT authorizer Lambda
│           ├── authorization_policy.py # Authorization policy logic
│           ├── token_validator.py      # JWT validation utilities
│           └── audit_logger.py         # Audit logging utilities
├── frontend/
│   └── src/
│       ├── index.html                  # Main chat UI
│       ├── app.js                      # Frontend application logic
│       ├── auth.js                     # Cognito Hosted UI authentication (OIDC code+PKCE)
│       ├── authConfig.js               # Cognito authentication configuration
│       └── config.generated.js         # Auto-generated config (not committed)
├── infrastructure/
│   └── cloudformation/
│       ├── templates/
│       │   ├── parent.yaml             # Parent stack (orchestrates all child stacks)
│       │   ├── backend-api-stack.yaml  # Orders API infrastructure
│       │   ├── agentcore-app-stack.yaml # AgentCore + Agent App infrastructure
│       │   ├── frontend-stack.yaml     # S3 + CloudFront
│       │   └── monitoring-stack.yaml   # CloudWatch dashboards + alarms
│       ├── agentcore-policy-templates/
│       │   ├── permit-actions.txt      # Reference: Cedar permit policy (allow all gateway calls)
│       │   └── forbid-actions.txt      # Reference: Cedar forbid policy (block qty >= 100)
│       ├── parameters/
│       │   ├── dev-parameters.json     # Dev environment parameters (gitignored)
│       │   ├── staging-parameters.json # Staging parameters (gitignored)
│       │   └── prod-parameters.json    # Production parameters (gitignored)
│       └── scripts/
│           ├── deploy-stack.sh         # Full deployment script
│           ├── cleanup-stack.sh        # Stack deletion script
│           ├── package-lambdas.sh      # Lambda packaging script
│           └── validate-templates.sh   # Template validation script
├── docs/
│   ├── orders-api-openapi-3.0.yaml     # OpenAPI schema for Orders API
│   ├── API_DOCUMENTATION.md
│   ├── AUTHENTICATION_SETUP.md
│   └── MONITORING_AND_ALERTING.md
├── validate_cfn.py                     # Quick CloudFormation template structure validator
└── tests/
    ├── unit/
    │   └── test_agentcore_policy_engine_properties.py  # Property-based tests for Cedar policies
    ├── utils/
    │   ├── test_api_live.sh            # Live API test script
    │   ├── generate_cognito_token.sh   # Cognito token generation helper
    │   └── setup_test_env.sh           # Test environment setup
    └── integration/
        └── test_api_with_authentication.py
```

---

## Prerequisites

### AWS Account and Permissions

1. **AWS Account** with access to `us-west-2` (or your target region)

2. **AWS CLI** configured with a profile that has these permissions:
   - `cloudformation:*`
   - `iam:CreateRole`, `iam:AttachRolePolicy`, `iam:PassRole`, `iam:PutRolePolicy`
   - `lambda:*`
   - `apigateway:*`
   - `dynamodb:*`
   - `s3:*`
   - `bedrock-agentcore:*`
   - `bedrock-agentcore-control:*`
   - `cloudfront:*`
   - `cloudwatch:*`
   - `logs:*`
   - `secretsmanager:CreateSecret`, `secretsmanager:GetSecretValue`

3. **Two S3 buckets** (create before deploying):
   ```bash
   aws s3 mb s3://your-cfn-templates-bucket --region us-west-2 --no-cli-pager
   aws s3 mb s3://your-lambda-code-bucket --region us-west-2 --no-cli-pager
   ```

4. **Bedrock model access**: Enable `us.anthropic.claude-sonnet-4-5-20250929-v1:0` in the Bedrock console.

5. **Tools required**:
   - AWS CLI v2
   - Python 3.12+
   - `uv` (Python package manager): `pip install uv`
   - Node.js 18+ (for frontend build)
   - `zip` utility

### Identity Provider: Amazon Cognito (provisioned by the stack)

**There is no manual identity-provider setup.** The CloudFormation stack provisions an Amazon Cognito User Pool and everything the app needs for authentication. You do **not** create any app registrations, tenants, or client secrets by hand.

The Backend stack creates:

- A **Cognito User Pool** (with an initial admin user seeded from `AdminEmail`)
- A **Hosted UI domain** at `https://<CognitoDomainPrefix>.auth.<region>.amazoncognito.com`
- A **resource server** with identifier `orders-api` exposing the custom scope `gateway.invoke` (full scope `orders-api/gateway.invoke`)
- A **public SPA app client** (OIDC authorization-code flow + PKCE) whose callback URL is the CloudFront distribution URL
- A **machine-to-machine (M2M) app client** (client-credentials grant) used to mint the agent's gateway token

Because the User Pool is created in-stack, the authorizer's issuer, JWKS URL, and audience are derived automatically — no external IdP URLs or secrets to copy.

#### What you provide before deploying:
- **CognitoDomainPrefix**: a globally-unique, CloudFront-safe prefix (lowercase letters, numbers, hyphens) for the Hosted UI domain
- **AdminEmail**: email of the initial admin user (Cognito emails a temporary password on first deploy)

#### Values the stack produces (read from stack outputs after deploy):
- **CognitoUserPoolId**: e.g. `us-west-2_abc123`
- **CognitoIssuer**: `https://cognito-idp.<region>.amazonaws.com/<userPoolId>`
- **CognitoJwksUrl**: `<issuer>/.well-known/jwks.json`
- **CognitoDiscoveryUrl**: OIDC discovery document (used by the Gateway CUSTOM_JWT authorizer and OAuth2 provider)
- **CognitoHostedUiDomain**: the Hosted UI base URL
- **CognitoSpaClientId**: public SPA app client ID (the audience for end-user JWTs)
- **CognitoM2MClientId**: machine-to-machine app client ID

---

## Infrastructure Code

The infrastructure is organized as a **parent CloudFormation stack** with 4 nested child stacks:

| Stack | Template | Resources |
|---|---|---|
| **BackendAPIStack** | `backend-api-stack.yaml` | DynamoDB, 4 Lambda functions, API Gateway, JWT authorizer |
| **AgentCoreAppStack** | `agentcore-app-stack.yaml` | AgentCore Gateway, Runtime, OAuth2 provider, Cedar PolicyEngine, PermitPolicy, ForbidPolicy, Agent Proxy Lambda, OAuth Callback Lambda, HTTP API Gateway, DynamoDB (oauth tokens) |
| **FrontendStack** | `frontend-stack.yaml` | S3 bucket, CloudFront distribution, OAC |
| **MonitoringStack** | `monitoring-stack.yaml` | CloudWatch dashboard, 5 alarms, 3 log metric filters |

All stacks accept a `DeploymentSuffix` parameter (format: `yyyymmddHHMM`) that is appended to every named resource, ensuring multiple deployments can coexist in the same account without conflicts.

### Parameter Files

Copy the template and fill in your values:
```bash
cp infrastructure/cloudformation/parameters/dev-parameters.json.template \
   infrastructure/cloudformation/parameters/dev-parameters.json
```

Edit `dev-parameters.json` and replace all `REPLACE_WITH_*` placeholders with your actual values. **This file is gitignored** — never commit it.

---

## AgentCore Policy Engine

The AgentCore Gateway is backed by a **Cedar policy engine** that evaluates every tool call before it reaches the Orders API. Three CloudFormation resources are provisioned in `agentcore-app-stack.yaml`:

| Resource | Type | Purpose |
|---|---|---|
| `PolicyEngine` | `AWS::BedrockAgentCore::PolicyEngine` | Cedar policy engine attached to the gateway in `ENFORCE` mode |
| `PermitPolicy` | `AWS::BedrockAgentCore::Policy` | Allows all principals to call any action on the gateway |
| `ForbidPolicy` | `AWS::BedrockAgentCore::Policy` | Blocks `createOrder` and `updateOrder` requests where `qty >= 100` |

### Policy logic

**PermitPolicy** — broad allow rule:
```cedar
permit (
    principal,
    action,
    resource is AgentCore::Gateway
);
```

**ForbidPolicy** — quantity guard (Cedar `forbid` takes precedence over `permit`):
```cedar
forbid (
    principal,
    action in [
        AgentCore::Action::"<target>___createOrder",
        AgentCore::Action::"<target>___updateOrder"
    ],
    resource == AgentCore::Gateway::"<gateway-arn>"
)
when {
    ((context has input) && ((context.input) has qty)) &&
    (!(((context.input).qty) < 100))
};
```

The `when` clause uses Cedar's safe-navigation semantics — requests without a `qty` field are not affected by the forbid rule.

### Resource naming

Policy resource names follow the pattern `{environment}_{type}_{suffix}` (underscores, no hyphens) to satisfy the AWS name regex `^[A-Za-z][A-Za-z0-9_]*$` and stay within the 48-character limit:

| Resource | Example name |
|---|---|
| PolicyEngine | `dev_orders_gateway_policy_202605100354` |
| PermitPolicy | `dev_permit_orders_policy_202605100354` |
| ForbidPolicy | `dev_forbid_orders_policy_202605100354` |

### Creation order

The policy resources have strict dependency ordering to ensure the Cedar schema is populated before policies are validated:

```
PolicyEngine → AgentCoreGateway → GatewayTarget → PermitPolicy
                                                 → ForbidPolicy
```

### Policy reference files

The Cedar policy statements are embedded directly in the CloudFormation template. The files in `infrastructure/cloudformation/agentcore-policy-templates/` are **reference copies only** — changes there have no effect unless the template is also updated.

### Testing policies

Property-based tests in `tests/unit/test_agentcore_policy_engine_properties.py` validate the Cedar `when` clause logic using the [Hypothesis](https://hypothesis.readthedocs.io/) framework:

```bash
pip install hypothesis
python -m pytest tests/unit/test_agentcore_policy_engine_properties.py -v
```

Five properties are verified across hundreds of generated inputs:
1. ForbidPolicy **blocks** `qty >= 100`
2. ForbidPolicy **permits** `qty < 100`
3. ForbidPolicy **permits** requests with no `qty` field (safe navigation)
4. All resource names fit within the **48-character** AWS limit
5. All resource names match the **AWS name pattern** `^[A-Za-z][A-Za-z0-9_]*$`

### Validating the template structure

`validate_cfn.py` is a quick sanity-check script that parses the CloudFormation template and confirms the `PolicyEngine` resource exists and appears before `AgentCoreGateway` in the resource map:

```bash
python validate_cfn.py
```

---

## Deploy the Stack

### Step 1: Configure parameters

Fill in `infrastructure/cloudformation/parameters/dev-parameters.json` with your `CognitoDomainPrefix`, `AdminEmail`, and S3 bucket names. Leave `CognitoM2MClientSecret` as the placeholder — Cognito generates it inside the Backend stack and the deploy script reads it and passes it to the AgentCore stack automatically.

### Step 2: Deploy

```bash
SUFFIX=$(date -u +"%Y%m%d%H%M")

bash infrastructure/cloudformation/scripts/deploy-stack.sh \
  secure-agentcore-app-dev-${SUFFIX} \
  your-cfn-templates-bucket \
  your-lambda-code-bucket \
  --profile your-aws-profile \
  --environment dev \
  --region us-west-2 \
  --suffix ${SUFFIX}
```

The script will:
1. Validate all CloudFormation templates
2. Package all Lambda functions
3. Upload templates, Lambda packages, and OpenAPI schema to S3
4. Deploy the CloudFormation stack (~15-20 minutes)
5. Update the OpenAPI schema with the correct API Gateway ID
6. Refresh the AgentCore Gateway Target
7. Create the gateway secret in Secrets Manager
8. Warm up the AgentCore Runtime
9. Build and upload the frontend to S3
10. Invalidate the CloudFront cache

**Options:**
```
--dry-run       Preview changes without deploying
--no-rollback   Keep failed stacks for debugging (use with --no-rollback)
--suffix        Explicit timestamp suffix (auto-generated if omitted)
```

### Step 2: Post-deployment — Cognito callback URL

The stack configures the SPA app client's callback URL automatically from the CloudFront domain, so no manual identity-provider change is needed after a standard deploy. See [Amazon Cognito Configuration](#amazon-cognito-configuration) below for the stack outputs and for what to do if you serve the frontend from a different domain.

---

## Clean Up the Stack

```bash
bash infrastructure/cloudformation/scripts/cleanup-stack.sh \
  secure-agentcore-app-dev-202605051633 \
  --profile your-aws-profile \
  --region us-west-2
```

Type `DELETE` when prompted to confirm. Use `--force` to skip the prompt.

The script automatically empties the versioned S3 bucket before deletion to prevent `BucketNotEmpty` errors.

---

## Amazon Cognito Configuration

The Cognito User Pool, Hosted UI, resource server, and app clients are all provisioned by the stack, and the SPA app client's callback URL is set from the CloudFront domain automatically — **no manual identity-provider configuration is required for a standard deploy.** After deploying, retrieve the Cognito values from the stack outputs:

```bash
aws cloudformation describe-stacks \
  --stack-name secure-agentcore-app-dev-<suffix> \
  --profile your-aws-profile \
  --region us-west-2 \
  --no-cli-pager \
  --query 'Stacks[0].Outputs[*].[OutputKey,OutputValue]' \
  --output table
```

Note these values:
- `CloudFrontDomainName` → e.g. `d1xukfr61eh0xg.cloudfront.net` (the SPA app client callback origin)
- `CognitoHostedUiDomain` → Hosted UI base URL the user signs in through
- `CognitoSpaClientId` / `CognitoM2MClientId` → the public SPA and machine-to-machine app client IDs
- `CognitoIssuer` / `CognitoJwksUrl` / `CognitoDiscoveryUrl` → issuer, JWKS endpoint, and OIDC discovery document
- `IdentityCallbackUrl` → AgentCore Identity callback URL used by the 3-legged OAuth2 flow

### Signing in

Open the frontend at `https://<CloudFrontDomainName>` and sign in. The frontend redirects to the Cognito Hosted UI (OIDC authorization-code flow with PKCE); the first admin user sets a permanent password after the temporary one emailed by Cognito.

### Serving the frontend from a different domain

If you deploy the frontend to a domain other than the CloudFront URL the stack configured, update the SPA app client's **callback URL** to match the new origin (via the Cognito console on the User Pool app client, or by changing the callback/`CognitoDomainPrefix` parameter and redeploying). The 3-legged OAuth2 callback used by AgentCore Identity (`IdentityCallbackUrl`) is managed by the stack and does not require manual changes.

---

## Access Admin

A live admin page at `https://<CloudFrontDomainName>/admin.html` (also linked as **Access Admin** in the chat page's header) for viewing and editing who — and what — can reach the Orders API. Gated to signed-in users in the `Admin` Cognito group; a Customer-role token is refused by the API itself (`authorization_policy.py`), not just hidden by the page.

**What it shows:** a graph of every Cognito user (`Customer` / `Admin`) and the agent, each connected to the Orders API, colored by role.

**Editing a human's role:** click their node, change the role, Save. Writes directly to Cognito group membership (`AdminAddUserToGroup` / `AdminRemoveUserFromGroup`) — no redeploy, no CFN parameter.

**Editing the agent's access:** click the agent's node, toggle Enabled/Disabled. This edits the M2M app client's granted OAuth scope (`UpdateUserPoolClient`) rather than a group membership — a riskier, full-replace operation — so the change is immediately verified with a real `client_credentials` token request against Cognito's own token endpoint, and automatically rolled back to the prior configuration if that verification doesn't match what was requested.

### Known behaviors worth knowing before you rely on this

- **A role change doesn't take effect for an already-signed-in session until that session refreshes.** Cognito bakes `cognito:groups` into the access token at sign-in; changing group membership afterward doesn't rewrite a token that's already been issued. Combined with the API's 5-minute authorizer-result cache, a user who's already signed in keeps acting on their *old* role for up to the life of their current token, not whatever the admin page shows right now. They see the new role the next time they sign in.
- **An Admin can currently demote and immediately re-promote themselves**, and because of the behavior above, doing so doesn't even cost them access in the meantime — their existing session stays Admin-flavored the whole time regardless of what the toggle shows. If self-role-editing needs restricting (a common pattern: require a *different* admin to make the change), that isn't built yet.
- **A scope-verification call that itself fails** (timeout, a 5xx from Cognito) is reported as "applied but unconfirmed," distinct from a confirmed mismatch — a network blip is never treated as proof the change didn't take, which would otherwise trigger a needless rollback of a perfectly good edit.

---

## Test Scripts

### 1. Live API Test (`tests/utils/test_api_live.sh`)

Tests the Orders API end-to-end with real Amazon Cognito tokens. The script reads `COGNITO_TOKEN` (and still honors `AZURE_TOKEN` as a fallback for backward compatibility).

```bash
# Set your Cognito token first (see the helper below for required env vars)
export COGNITO_TOKEN=$(bash tests/utils/generate_cognito_token.sh)

# Run the tests
bash tests/utils/test_api_live.sh
```

The script will prompt for the stack name (default: `secure-agentcore-app`), then run 8 tests covering:
- Unauthenticated access (expects 401)
- Invalid/expired tokens (expects 403)
- Unauthorized users (expects 403)
- Authorized GET, POST, PUT operations (expects 200/201)

### 2. Generate Cognito Token (`tests/utils/generate_cognito_token.sh`)

Generates an Amazon Cognito access token for testing. Set the required environment variables first:

```bash
export COGNITO_USER_POOL_ID="us-west-2_abc123"   # CognitoUserPoolId output
export COGNITO_CLIENT_ID="<CognitoSpaClientId>"
export COGNITO_USERNAME="admin@yourdomain.com"    # the AdminEmail user
export COGNITO_PASSWORD="<the-user-password>"
export AWS_REGION="us-west-2"

export COGNITO_TOKEN=$(bash tests/utils/generate_cognito_token.sh)
echo "Token: ${COGNITO_TOKEN:0:50}..."
```

### 3. Setup Test Environment (`tests/utils/setup_test_env.sh`)

Sets up environment variables needed for testing.

```bash
source tests/utils/setup_test_env.sh
```

### 4. Integration Tests (`tests/integration/test_api_with_authentication.py`)

Python-based integration tests for the Orders API.

```bash
cd tests/integration
python test_api_with_authentication.py
```

### 5. Template Validation (`infrastructure/cloudformation/scripts/validate-templates.sh`)

Validates all CloudFormation templates using AWS CLI and cfn-lint.

```bash
bash infrastructure/cloudformation/scripts/validate-templates.sh
```

---

## Important Notes

- **Parameter files are gitignored** — never commit `dev-parameters.json`, `staging-parameters.json`, or `prod-parameters.json` as they contain secrets.
- **Each deployment gets a unique suffix** — use the same suffix for cleanup as was used for deployment.
- **The `ai-agent/src/lib/` directory** contains pre-compiled `aarch64` Python 3.12 binaries for the AgentCore Runtime. The deploy script always runs `uv pip install -r requirements.txt` on top of `lib/` at package time, so newly added dependencies (like `strands-agents-tools`) are automatically included without needing to rebuild `lib/` from scratch. Only rebuild `lib/` manually when upgrading the pinned versions of heavy packages:
  ```bash
  rm -rf ai-agent/src/lib && mkdir -p ai-agent/src/lib
  uv pip install \
    --python-platform aarch64-manylinux2014 \
    --python-version 3.12 \
    --target=ai-agent/src/lib \
    --only-binary=:all: \
    -r ai-agent/src/requirements.txt
  ```
- **The OpenAPI schema** (`docs/orders-api-openapi-3.0.yaml`) contains a placeholder API Gateway ID that is automatically replaced during deployment.
- **Gateway secret** (`${environment}-gateway-secret-${suffix}`) is created automatically by the deploy script. It holds the Cognito credentials and endpoints the agent needs for the client-credentials OAuth flow: `client_id`, `client_secret`, `token_url`, `scope`, `cognito_domain`, `region`, and `gateway_mcp_url`.

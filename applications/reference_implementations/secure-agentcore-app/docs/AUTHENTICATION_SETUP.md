# Authentication Setup Guide

## Overview

The Orders API uses an **Amazon Cognito User Pool** for authentication and authorization. All API requests must include a valid JWT token in the Authorization header. Unlike a manually configured external identity provider, **the Cognito User Pool is provisioned by the CloudFormation stack itself** — there is no separate identity-provider portal to configure before deploying.

The stack creates, in the Backend stack:

- A **Cognito User Pool** (with an initial admin user seeded from the `AdminEmail` parameter)
- A **Hosted UI domain** (`https://<CognitoDomainPrefix>.auth.<region>.amazoncognito.com`)
- A **resource server** with identifier `orders-api` exposing a custom scope `gateway.invoke` (full scope `orders-api/gateway.invoke`)
- A **public SPA app client** configured for the OIDC authorization-code flow with PKCE, whose callback URL is the CloudFront distribution URL
- A **machine-to-machine (M2M) app client** configured for the client-credentials grant, used to mint the agent's gateway token

Because the User Pool is created in-stack, the authorizer's issuer, JWKS URL, and audience are all derived automatically from the pool — there are no external IdP URLs or client secrets to copy in by hand.

## Prerequisites

- AWS CLI configured with appropriate credentials
- A globally-unique, CloudFront-safe `CognitoDomainPrefix` (lowercase letters, numbers, and hyphens)
- An `AdminEmail` address that can receive the temporary password Cognito emails on first deploy
- Access to deploy the CloudFormation stack

## Amazon Cognito Configuration

Configuration is driven entirely by CloudFormation parameters — you do **not** register anything in an external portal.

### Step 1: Choose a Hosted UI domain prefix

Pick a globally-unique `CognitoDomainPrefix`. It becomes the Hosted UI base domain:

```
https://<CognitoDomainPrefix>.auth.<region>.amazoncognito.com
```

The prefix must be CloudFront-safe (lowercase letters, numbers, and hyphens only).

### Step 2: Provide an admin email

Set `AdminEmail` to the address of the initial user to seed into the User Pool. On first deploy, Cognito emails a temporary password to this address; the user is prompted to set a permanent password on first sign-in through the Hosted UI.

### Step 3: Deploy the stack

Fill in `infrastructure/cloudformation/parameters/dev-parameters.json` and deploy (see the root `README.md`). The stack provisions the User Pool, Hosted UI domain, resource server + custom scope, SPA app client, and M2M app client. The `CognitoM2MClientSecret` is generated inside the Backend stack; the deploy script reads it after stack creation and passes it to the AgentCore stack automatically — never commit a real secret.

### Step 4: Read the stack outputs

After deployment, retrieve the Cognito values from the stack outputs:

```bash
aws cloudformation describe-stacks \
  --stack-name secure-agentcore-app-dev-<suffix> \
  --profile your-aws-profile \
  --region us-west-2 \
  --no-cli-pager \
  --query 'Stacks[0].Outputs[*].[OutputKey,OutputValue]' \
  --output table
```

Relevant outputs:

| Output | Meaning |
|---|---|
| `CognitoUserPoolId` | User Pool ID, e.g. `us-west-2_abc123` |
| `CognitoIssuer` | Token issuer: `https://cognito-idp.<region>.amazonaws.com/<userPoolId>` |
| `CognitoJwksUrl` | JWKS endpoint: `<issuer>/.well-known/jwks.json` |
| `CognitoDiscoveryUrl` | OIDC discovery document (used by the Gateway CUSTOM_JWT authorizer and OAuth2 provider) |
| `CognitoHostedUiDomain` | Hosted UI base domain |
| `CognitoSpaClientId` | Public SPA app client ID (the audience for end-user JWTs) |
| `CognitoM2MClientId` | Machine-to-machine app client ID (client-credentials) |
| `CognitoGatewayScope` | Custom gateway scope, e.g. `orders-api/gateway.invoke` |
| `CloudFrontDomainName` | Frontend URL / SPA app client callback origin |

### Step 5: Verify the JWKS URL

Test that the JWKS endpoint is reachable:

```bash
curl https://cognito-idp.<region>.amazonaws.com/<userPoolId>/.well-known/jwks.json
```

You should see a JSON response with the User Pool's RS256 public keys.

## Deployment Configuration

### Deploy the CloudFormation stack

The Cognito resources are created by the stack, so you only need to supply the `CognitoDomainPrefix` and `AdminEmail` parameters (plus the usual bucket names). The issuer, JWKS URL, and audience are derived in-stack from the User Pool:

```bash
# Fill in infrastructure/cloudformation/parameters/dev-parameters.json with your values, then:
bash infrastructure/cloudformation/scripts/deploy-stack.sh \
  secure-agentcore-app-dev-<suffix> \
  your-cfn-templates-bucket \
  your-lambda-code-bucket \
  --profile your-aws-profile \
  --environment dev \
  --region us-west-2
```

See the root `README.md` for full deployment instructions.

### Parameters Explained

- **CognitoDomainPrefix**: Globally-unique prefix for the Hosted UI domain (`https://<prefix>.auth.<region>.amazoncognito.com`)
- **AdminEmail**: Email for the initial admin user seeded into the User Pool
- **ResourceServerIdentifier**: Resource-server identifier that namespaces the custom gateway scope (default `orders-api`, producing the scope `orders-api/gateway.invoke`)
- **AuthorizedUsers**: JSON configuration of users and their permissions (in `dev-parameters.json`)

The authorizer validates every token against the Cognito User Pool:

- **Issuer**: `https://cognito-idp.<region>.amazonaws.com/<userPoolId>`
- **JWKS URL**: `<issuer>/.well-known/jwks.json`
- **Audience**: the SPA app client ID (`CognitoSpaClientId`)
- **Signature**: cryptographically verified — RS256 against the User Pool JWKS. A token whose signature does not verify against a trusted key is rejected.

## Obtaining Access Tokens

### Method 1: Using the token helper script (Recommended for Testing)

The provided `tests/utils/generate_cognito_token.sh` script obtains a **user** access token via the `USER_PASSWORD_AUTH` flow using `aws cognito-idp initiate-auth` (falling back to `admin-initiate-auth` with `ADMIN_USER_PASSWORD_AUTH` when the public client flow is not enabled). The raw access token is echoed to stdout so it can be captured:

```bash
export COGNITO_USER_POOL_ID="us-west-2_abc123"   # CognitoUserPoolId output
export COGNITO_CLIENT_ID="<spa-or-m2m-client-id>" # e.g. CognitoSpaClientId output
export COGNITO_USERNAME="admin@yourdomain.com"     # the AdminEmail user
export COGNITO_PASSWORD="<the-user-password>"
export AWS_REGION="us-west-2"

export COGNITO_TOKEN="$(./tests/utils/generate_cognito_token.sh)"
echo "Token: ${COGNITO_TOKEN:0:50}..."
```

Set `COGNITO_CLIENT_SECRET` as well only if the chosen app client has a secret (the script then adds the required `SECRET_HASH` to the auth parameters).

### Method 2: Using the Hosted UI (Browser, Authorization Code + PKCE)

The frontend signs in through the Cognito **Hosted UI** using the OIDC authorization-code flow with PKCE. To obtain a token the same way a user would:

1. Open the frontend (the CloudFront URL) in a browser and click sign in, **or** navigate directly to the Hosted UI authorize endpoint:
   ```
   https://<CognitoDomainPrefix>.auth.<region>.amazoncognito.com/oauth2/authorize?response_type=code&client_id=<CognitoSpaClientId>&redirect_uri=https://<CloudFrontDomainName>&scope=openid+email+profile
   ```
2. Sign in with your Cognito credentials (first-time users set a permanent password after the temporary one emailed by Cognito).
3. Cognito redirects back to the callback URL with an authorization `code`, which the SPA exchanges (with its PKCE verifier) at the Hosted UI `/oauth2/token` endpoint for an access token.

### Method 3: Using the Client Credentials Flow (Service-to-Service)

The machine-to-machine (M2M) app client uses the client-credentials grant to mint the agent's gateway token. This token carries no user identity (no `email` claim) and requests the custom gateway scope:

```bash
COGNITO_DOMAIN="https://<CognitoDomainPrefix>.auth.<region>.amazoncognito.com"
CLIENT_ID="<CognitoM2MClientId>"
CLIENT_SECRET="<m2m-client-secret>"

curl -X POST "${COGNITO_DOMAIN}/oauth2/token" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=client_credentials" \
  -d "client_id=${CLIENT_ID}" \
  -d "client_secret=${CLIENT_SECRET}" \
  -d "scope=orders-api/gateway.invoke"
```

**Response**:
```json
{
  "token_type": "Bearer",
  "expires_in": 3600,
  "access_token": "eyJ0eXAiOiJKV1QiLCJhbGc..."
}
```

**Important**: Client-credentials tokens don't contain user information (no email claim), so they are intended for the gateway-invocation path rather than user-based authorization against the Orders API.

### Method 4: Using Postman

Postman can be used to test the API with a Cognito token.

**Step 1: Get a Token**

Obtain a token using one of the methods above:

```bash
# Option A: Use the helper script
export COGNITO_TOKEN="$(./tests/utils/generate_cognito_token.sh)"

# Option B: Sign in through the Hosted UI and copy the access token
```

**Step 2: Configure Postman**

1. Create a new request in Postman
2. Set the request URL to your API endpoint
3. Go to the "Authorization" tab
4. Select "Bearer Token" as the type
5. Paste your access token in the Token field

**Step 3: Test API Endpoints**

Create requests for each endpoint:

**GET Orders**:
- Method: GET
- URL: `https://<YOUR-API-ID>.execute-api.<YOUR-REGION>.amazonaws.com/<YOUR-STAGE>/orders`
- Authorization: Bearer Token (from Step 2)

**POST Order**:
- Method: POST
- URL: `https://<YOUR-API-ID>.execute-api.<YOUR-REGION>.amazonaws.com/<YOUR-STAGE>/orders`
- Authorization: Bearer Token
- Headers: `Content-Type: application/json`
- Body (raw JSON):
```json
{
  "order_id": "order-{{$randomUUID}}",
  "order_date": "{{$isoTimestamp}}",
  "item_name": "Test Item",
  "qty": 5,
  "status": "pending"
}
```

**PUT Order**:
- Method: PUT
- URL: `https://<YOUR-API-ID>.execute-api.<YOUR-REGION>.amazonaws.com/<YOUR-STAGE>/orders`
- Authorization: Bearer Token
- Headers: `Content-Type: application/json`
- Body (raw JSON):
```json
{
  "order_id": "existing-order-id",
  "status": "completed"
}
```

**Step 4: Refresh Token When Expired**

Cognito access tokens typically expire after 1 hour. When you get a 401 error:
1. Run the token generation command again
2. Copy the new token
3. Update the Bearer Token in Postman

**Tip**: Save your token as a Postman environment variable for easy reuse across requests:
- Create an environment
- Add variable: `cognito_token`
- Use in Authorization: `{{cognito_token}}`

## Making Authenticated API Requests

### Request Format

All API requests must include the access token in the Authorization header:

```bash
curl -X GET https://<YOUR-API-ID>.execute-api.<YOUR-REGION>.amazonaws.com/<YOUR-STAGE>/orders \
  -H "Authorization: Bearer YOUR_ACCESS_TOKEN"
```

### Example: GET Orders

```bash
curl -X GET https://<YOUR-API-ID>.execute-api.<YOUR-REGION>.amazonaws.com/<YOUR-STAGE>/orders \
  -H "Authorization: Bearer eyJ0eXAiOiJ..."
```

### Example: Create Order

```bash
curl -X POST https://<YOUR-API-ID>.execute-api.<YOUR-REGION>.amazonaws.com/<YOUR-STAGE>/orders \
  -H "Authorization: Bearer eyJ0eXAiOiJ..." \
  -H "Content-Type: application/json" \
  -d '{
    "order_id": "order-123",
    "item_name": "Widget",
    "qty": 5,
    "status": "pending"
  }'
```

### Example: Update Order

```bash
curl -X PUT https://<YOUR-API-ID>.execute-api.<YOUR-REGION>.amazonaws.com/<YOUR-STAGE>/orders \
  -H "Authorization: Bearer eyJ0eXAiOiJ..." \
  -H "Content-Type: application/json" \
  -d '{
    "order_id": "order-123",
    "status": "completed"
  }'
```

## Authentication Flow

1. **Client Request**: Client sends request with Bearer token from the Amazon Cognito User Pool
2. **API Gateway**: Invokes Lambda Authorizer before routing to backend
3. **Token Validation**: Authorizer cryptographically verifies the token's RS256 signature against the Cognito User Pool JWKS, and validates expiration, issuer, and audience against the User Pool
4. **Authorization Check**: Authorizer verifies user has permission for the requested operation
5. **Audit Logging**: All authentication attempts are logged to CloudWatch
6. **Policy Generation**: Authorizer returns Allow or Deny policy
7. **Request Processing**: If allowed, API Gateway routes to backend Lambda
8. **Response**: Backend processes request and returns response

## Error Responses

### 401 Unauthorized

Missing or invalid token:
```json
{
  "message": "Unauthorized"
}
```

**Causes**:
- No Authorization header provided
- Token is malformed or invalid
- Token signature verification failed
- Token has expired
- Token issuer or audience doesn't match

### 403 Forbidden

Valid token but insufficient permissions:
```json
{
  "message": "User is not authorized to access this resource with an explicit deny"
}
```

**Causes**:
- User email not in authorized users list
- User doesn't have permission for the requested HTTP method
- User doesn't have access to the requested resource

## Token Caching

The Lambda Authorizer caches authorization decisions for 300 seconds (5 minutes) to improve performance. This means:

- Successful authorizations are cached per token
- Changes to user permissions may take up to 5 minutes to take effect
- Revoked tokens may remain valid for up to 5 minutes
- To force immediate re-authorization, use a new token

## Audit Logging

All authentication and authorization attempts are logged to CloudWatch Logs:

- **Log Group**: `/aws/lambda/orders-api-authorizer`
- **Log Format**: Structured JSON
- **Retention**: 30 days (configurable)

### Log Entry Example

```json
{
  "timestamp": "2025-01-05T12:00:00.000Z",
  "event_type": "AUTHORIZATION_SUCCESS",
  "service": "orders-api-authorizer",
  "user": {
    "email": "user@yourdomain.com"
  },
  "request": {
    "method": "GET",
    "resource": "/orders",
    "source_ip": "203.0.113.1"
  },
  "result": "ALLOW"
}
```

## Troubleshooting

### Token Validation Fails

1. Verify the JWKS URL (`<issuer>/.well-known/jwks.json`) is correct and accessible
2. Check token hasn't expired (exp claim)
3. Verify issuer matches configuration (should be the Cognito issuer `https://cognito-idp.<region>.amazonaws.com/<userPoolId>`)
4. Verify audience matches configuration (should be the SPA app client ID, `CognitoSpaClientId`)
5. Check CloudWatch Logs for detailed error messages

### User Not Authorized

1. Verify user email is in AuthorizedUsers configuration
2. Check user has required permissions for the HTTP method
3. Verify user has access to the requested resource
4. Check CloudWatch Logs for authorization details

### Cannot Obtain Token

1. Verify the Cognito User Pool and app clients were provisioned by the stack
2. Check the user exists in the User Pool and has a permanent password set (not still in the force-change-password state)
3. Verify OAuth/OIDC settings are correct (scopes, grant types on the app client)
4. Check the SPA app client callback URL matches the CloudFront domain
5. Ensure the client-credentials grant and custom scope (`orders-api/gateway.invoke`) are enabled on the M2M app client

## Security Best Practices

1. **Token Storage**: Never store tokens in client-side code or version control
2. **Token Transmission**: Always use HTTPS for API requests
3. **Token Expiration**: Implement token refresh logic in your application
4. **Least Privilege**: Grant users only the permissions they need
5. **Monitoring**: Regularly review CloudWatch Logs for suspicious activity
6. **Rotation**: Rotate client secrets regularly
7. **Revocation**: Implement token revocation for compromised tokens

## Next Steps

1. Choose a `CognitoDomainPrefix` and set `AdminEmail`
2. Deploy the CloudFormation stack (it provisions the Cognito User Pool, Hosted UI, resource server, and app clients)
3. Read the stack outputs and verify the JWKS/issuer/audience values
4. Test authentication with sample API calls
5. Integrate authentication into your client applications
6. Set up monitoring and alerting for security events

## Support

For issues or questions:
- Check CloudWatch Logs: `/aws/lambda/orders-api-authorizer`
- Review API Gateway execution logs
- Verify the Cognito User Pool configuration in the stack outputs
- Contact your AWS administrator

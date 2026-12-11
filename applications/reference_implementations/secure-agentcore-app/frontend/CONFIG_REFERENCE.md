# Configuration Reference

Complete reference for all configuration parameters in the frontend application.

## Configuration Structure

```json
{
  "auth": { ... },
  "api": { ... },
  "runtime": { ... }
}
```

---

## Authentication Configuration (`auth`)

Configuration for Amazon Cognito Hosted UI using OIDC authorization-code flow with
PKCE. The app client is a **public** SPA client (no secret); the frontend exchanges
the authorization code for tokens at the Hosted UI `/oauth2/token` endpoint using a
PKCE code verifier. The Cognito **access token** (or id token) is sent to the backend
as `Authorization: Bearer <token>`.

Hosted UI endpoints are derived from `auth.domain`:
- Authorize: `{domain}/oauth2/authorize`
- Token: `{domain}/oauth2/token`
- Logout: `{domain}/logout`
- UserInfo: `{domain}/oauth2/userInfo`

The OIDC issuer (for backend token validation) is derived from `region` and
`userPoolId`: `https://cognito-idp.{region}.amazonaws.com/{userPoolId}`.

### `auth.domain`

**Type**: String (HTTPS URL)  
**Required**: Yes  
**Format**: `https://{prefix}.auth.{region}.amazoncognito.com`  
**Environment Variable**: `COGNITO_DOMAIN`

Cognito Hosted UI domain. All OAuth2 endpoints (authorize, token, logout, userInfo)
are derived from this base URL.

**How to get**:
1. Go to the Amazon Cognito console > your User pool
2. Open **App integration** > **Domain**
3. Copy the Cognito domain (or your custom domain)

**Example**:
```json
"domain": "https://my-app-prefix.auth.us-west-2.amazoncognito.com"
```

**Validation**:
- Must start with `https://`

---

### `auth.clientId`

**Type**: String  
**Required**: Yes  
**Format**: Alphanumeric string (NOT necessarily a UUID)  
**Environment Variable**: `COGNITO_CLIENT_ID`

Cognito app client ID of the public SPA client. This identifies the application to
the Cognito user pool. Because it is a public client, it has **no client secret**.

**How to get**:
1. Go to the Amazon Cognito console > your User pool
2. Open **App integration** > **App clients**
3. Copy the "Client ID" of the SPA app client

**Example**:
```json
"clientId": "1a2b3c4d5e6f7g8h9i0j"
```

**Validation**:
- Must be a non-empty string
- No UUID pattern is enforced (Cognito client IDs are not UUIDs)

---

### `auth.redirectUri`

**Type**: String (HTTP/HTTPS URL)  
**Required**: Yes  
**Format**: `https://your-domain.com/` or `http://localhost:3000/` (for local dev)  
**Environment Variable**: `REDIRECT_URI`

OAuth redirect/callback URI where Cognito sends the authorization code. This URI must
be registered as an **Allowed callback URL** (and, for sign-out, an **Allowed sign-out
URL**) on the Cognito app client.

**How to configure**:
1. Go to the Amazon Cognito console > your User pool > **App integration**
2. Open the SPA app client > **Hosted UI** settings
3. Add this URI under **Allowed callback URLs** and **Allowed sign-out URLs**
4. Save changes

**Example**:
```json
"redirectUri": "https://your-app-domain.cloudfront.net/"
```

**Validation**:
- Must start with `http://` or `https://`
- Must exactly match a callback URL registered on the Cognito app client
- For production, should use `https://`
- For local development, can use `http://localhost:PORT/`

**Common values**:
- Production: `https://app.example.com/`
- Staging: `https://staging.example.com/`
- Local dev: `http://localhost:3000/`

---

### `auth.scopes`

**Type**: Array of strings  
**Required**: Yes  
**Minimum items**: 1  
**Environment Variable**: Literal values in `config.json` (not from env)

OIDC scopes to request during authentication. The Hosted UI must have these scopes
enabled on the app client.

**Example**:
```json
"scopes": ["openid", "email", "profile"]
```

**Common patterns**:
- Standard OIDC: `["openid", "email", "profile"]`
- Custom resource server scopes: `["openid", "https://api.example.com/read"]`

**Validation**:
- Must be an array with at least one scope
- Each scope must be a non-empty string

**Notes**:
- `openid` is required to receive an id token
- `email` / `profile` populate the corresponding id-token claims

---

### `auth.region`

**Type**: String  
**Required**: Yes  
**Format**: AWS region code (e.g. `us-west-2`)  
**Environment Variable**: `COGNITO_REGION`

AWS region of the Cognito user pool. Combined with `userPoolId` to form the OIDC
issuer used for backend token validation.

**Example**:
```json
"region": "us-west-2"
```

**Validation**:
- Must be a non-empty string

---

### `auth.userPoolId`

**Type**: String  
**Required**: Yes  
**Format**: `{region}_{suffix}` (e.g. `us-west-2_abcd1234`)  
**Environment Variable**: `COGNITO_USER_POOL_ID`

Cognito user pool ID. Used (with `region`) to derive the OIDC issuer:
`https://cognito-idp.{region}.amazonaws.com/{userPoolId}`.

**How to get**:
1. Go to the Amazon Cognito console > your User pool > **Overview**
2. Copy the "User pool ID"

**Example**:
```json
"userPoolId": "us-west-2_abcd1234"
```

**Validation**:
- Must be a non-empty string

---

## API Configuration (`api`)

Configuration for backend API endpoints.

### `api.agentcoreEndpoint`

**Type**: String (HTTPS URL)  
**Required**: Yes  
**Format**: `https://your-api.execute-api.region.amazonaws.com/invoke`  
**Environment Variable**: `AGENTCORE_ENDPOINT`

AgentCore REST API endpoint URL. This is the primary backend API that the frontend communicates with.

**Example**:
```json
"agentcoreEndpoint": "https://abc123xyz.execute-api.us-west-2.amazonaws.com/invoke"
```

**Validation**:
- Must start with `https://`
- Should be a valid, accessible URL

**Common patterns**:
- AWS API Gateway: `https://{api-id}.execute-api.{region}.amazonaws.com/{stage}`
- Custom domain: `https://api.example.com/v1/invoke`

---

### `api.wsSignEndpoint`

**Type**: String (HTTPS URL or empty string)  
**Required**: No (optional)  
**Format**: `https://your-ws-signer.execute-api.region.amazonaws.com/sign`  
**Environment Variable**: `WS_SIGN_ENDPOINT`  
**Default**: `""` (empty string)

WebSocket signing endpoint URL. Used for WebSocket connections if available. If not provided or empty, the application falls back to HTTP-only communication.

**Example**:
```json
"wsSignEndpoint": "https://xyz789def.execute-api.us-west-2.amazonaws.com/sign"
```

**Validation**:
- Can be an empty string
- If provided, should be a valid URL (no strict HTTPS requirement for flexibility)

**Notes**:
- Optional feature - application works without WebSocket support
- Leave empty if WebSocket functionality is not needed
- When provided, enables real-time streaming responses

---

## Runtime Configuration (`runtime`)

Application runtime behavior settings.

### `runtime.maxAuthRetries`

**Type**: Integer  
**Required**: No (has default)  
**Range**: 0-10  
**Default**: 2  
**Environment Variable**: Not typically set via environment (use literal value in config.json)

Maximum number of authentication retry attempts when authorization is required.

**Example**:
```json
"maxAuthRetries": 2
```

**Validation**:
- Must be an integer
- Must be between 0 and 10 (inclusive)

**Behavior**:
- `0`: No retries, fail immediately if auth is required
- `1-10`: Retry up to N times before giving up
- Higher values give users more chances but may delay error feedback

**Recommended values**:
- Production: `2-3` (balance between user experience and performance)
- Development: `1` (fail fast for debugging)

---

### `runtime.cookieExpirationMinutes`

**Type**: Integer  
**Required**: No (has default)  
**Range**: 1-1440 (1 minute to 24 hours)  
**Default**: 15  
**Environment Variable**: Not typically set via environment (use literal value in config.json)

Cookie expiration time in minutes for runtime session cookies.

**Example**:
```json
"cookieExpirationMinutes": 15
```

**Validation**:
- Must be an integer
- Must be between 1 and 1440 (inclusive)
- 1440 minutes = 24 hours (maximum)

**Behavior**:
- Cookies are automatically refreshed when session ID changes
- Shorter values provide better security but may require more frequent re-authentication
- Longer values provide better user experience but keep session data longer

**Recommended values**:
- High security: `5-15` minutes
- Balanced: `15-30` minutes
- User convenience: `60-120` minutes
- Maximum: `1440` minutes (24 hours)

**Security considerations**:
- Shorter expiration times reduce the window for session hijacking
- Balance security needs with user experience
- Consider your application's security requirements

---

## Environment Variable Substitution

Configuration values can use environment variable placeholders:

**Syntax**: `${VARIABLE_NAME}`

**Example**:
```json
{
  "auth": {
    "domain": "${COGNITO_DOMAIN}",
    "clientId": "${COGNITO_CLIENT_ID}"
  }
}
```

**Build process**:
1. Reads `config.json`
2. Replaces `${VAR_NAME}` with `process.env.VAR_NAME`
3. Fails if required variable is undefined
4. Generates `config.generated.js` with resolved values

**Best practices**:
- Use environment variables for sensitive values (client IDs, endpoints)
- Use literal values for non-sensitive settings (retry counts, timeouts)
- Document all required environment variables in `.env.example`

---

## Validation Rules

All configuration is validated against `config.schema.json` during the build process.

**Validation checks**:
- Required fields are present
- Values match expected types (string, integer, array)
- Strings match format patterns (UUID, URL)
- Numbers are within valid ranges
- Arrays have minimum required items

**Validation failure**:
- Build process exits with error code 1
- Error messages show which fields failed and why
- Deployment is prevented until configuration is valid

---

## Complete Example

```json
{
  "auth": {
    "domain": "https://my-app-prefix.auth.us-west-2.amazoncognito.com",
    "clientId": "1a2b3c4d5e6f7g8h9i0j",
    "redirectUri": "https://your-app-domain.cloudfront.net/",
    "scopes": ["openid", "email", "profile"],
    "region": "us-west-2",
    "userPoolId": "us-west-2_abcd1234"
  },
  "api": {
    "agentcoreEndpoint": "https://abc123xyz.execute-api.us-west-2.amazonaws.com/invoke",
    "wsSignEndpoint": ""
  },
  "runtime": {
    "maxAuthRetries": 2,
    "cookieExpirationMinutes": 15
  }
}
```

---

## See Also

- `README.md` - Quick start guide and overview
- `MIGRATION_GUIDE.md` - Migration instructions
- `config.schema.json` - JSON schema with validation rules
- `.env.example` - Environment variable template

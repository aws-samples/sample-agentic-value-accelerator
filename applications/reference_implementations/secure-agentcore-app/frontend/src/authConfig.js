// Get configuration from ConfigAccessor
const authConfig = ConfigAccessor.getAuthConfig();

/**
 * Configuration object for Amazon Cognito Hosted UI (OIDC auth-code + PKCE).
 *
 * The app client is a PUBLIC client (no secret), so token exchange uses PKCE.
 * Hosted UI endpoints are derived from the Cognito domain:
 *   Authorize: {domain}/oauth2/authorize
 *   Token:     {domain}/oauth2/token
 *   Logout:    {domain}/logout
 *   UserInfo:  {domain}/oauth2/userInfo
 * Issuer (for reference / token validation on the backend):
 *   https://cognito-idp.{region}.amazonaws.com/{userPoolId}
 */
const cognitoConfig = {
    // Hosted UI domain, e.g. https://my-prefix.auth.us-west-2.amazoncognito.com
    domain: authConfig.domain,
    // Cognito app client id (public SPA client, no secret)
    clientId: authConfig.clientId,
    // Must exactly match a callback URL registered on the Cognito app client
    redirectUri: authConfig.redirectUri,
    // OIDC scopes requested from the Hosted UI
    scopes: authConfig.scopes,
    // AWS region of the user pool
    region: authConfig.region,
    // Cognito user pool id, e.g. us-west-2_abcd1234
    userPoolId: authConfig.userPoolId,
};

/**
 * Login request shape consumed by auth.js. Scopes default to the standard
 * OIDC set (openid, email, profile) if none are configured.
 */
const loginRequest = {
    scopes: cognitoConfig.scopes && cognitoConfig.scopes.length
        ? cognitoConfig.scopes
        : ["openid", "email", "profile"],
};

// exporting config object for tests (vitest / node)
if (typeof exports !== 'undefined') {
    module.exports = {
        cognitoConfig: cognitoConfig,
        loginRequest: loginRequest,
    };
}

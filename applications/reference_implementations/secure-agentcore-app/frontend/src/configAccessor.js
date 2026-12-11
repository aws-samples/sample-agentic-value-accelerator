/**
 * Configuration Accessor Module
 * 
 * Provides type-safe access to configuration values with fallback support.
 * If APP_CONFIG is not available, falls back to hardcoded default values
 * to maintain backward compatibility.
 */

const ConfigAccessor = {
  /**
   * Get authentication configuration (Amazon Cognito Hosted UI, OIDC + PKCE)
   * @returns {Object} Auth configuration with domain, clientId, redirectUri, scopes, region, userPoolId
   */
  getAuthConfig() {
    const config = window.APP_CONFIG?.auth;
    if (!config) {
      console.warn('Using hardcoded auth config fallback - APP_CONFIG.auth not found');
      return {
        domain: "https://example-prefix.auth.us-west-2.amazoncognito.com",
        clientId: "exampleappclientid123456",
        redirectUri: "https://d31elkamfvqevy.cloudfront.net/",
        scopes: ["openid", "email", "profile"],
        region: "us-west-2",
        userPoolId: "us-west-2_EXAMPLE12"
      };
    }
    return config;
  },

  /**
   * Get API endpoint configuration
   * @returns {Object} API configuration with agentcoreEndpoint and wsSignEndpoint
   */
  getApiConfig() {
    const config = window.APP_CONFIG?.api;
    if (!config) {
      console.warn('Using hardcoded API config fallback - APP_CONFIG.api not found');
      return {
        agentcoreEndpoint: "https://<api-id>.execute-api.<region>.amazonaws.com/invoke",
        wsSignEndpoint: "",
        adminEndpoint: ""
      };
    }
    return config;
  },

  /**
   * Get runtime configuration
   * @returns {Object} Runtime configuration with maxAuthRetries and cookieExpirationMinutes
   */
  getRuntimeConfig() {
    const config = window.APP_CONFIG?.runtime;
    if (!config) {
      console.warn('Using hardcoded runtime config fallback - APP_CONFIG.runtime not found');
      return {
        maxAuthRetries: 2,
        cookieExpirationMinutes: 15
      };
    }
    return config;
  }
};

// Export for use in other modules
if (typeof module !== 'undefined' && module.exports) {
  module.exports = ConfigAccessor;
}

// Tests for the Cognito Hosted UI (OIDC auth-code + PKCE) migration.
// Covers authConfig.cognitoConfig derivation and auth.js PKCE/token helpers.
// Runs fully offline (no network, no AWS).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

// ---------------------------------------------------------------------------
// Helpers to load the non-module (global-style) frontend scripts under test.
// These files assign globals (ConfigAccessor, cognitoConfig, loginRequest) and
// guard their CommonJS exports behind `typeof module/exports`.
// ---------------------------------------------------------------------------
function loadAuthConfig(appConfigAuth) {
  // Provide ConfigAccessor + APP_CONFIG the way the browser would.
  global.window = global.window || {};
  global.window.APP_CONFIG = appConfigAuth ? { auth: appConfigAuth } : undefined;
  vi.resetModules();
  // configAccessor.js defines ConfigAccessor and exports it via module.exports.
  const ConfigAccessor = require('../configAccessor.js');
  global.ConfigAccessor = ConfigAccessor;
  // authConfig.js reads ConfigAccessor.getAuthConfig() and builds cognitoConfig.
  return require('../authConfig.js');
}

describe('authConfig cognitoConfig', () => {
  afterEach(() => {
    delete global.window;
    delete global.ConfigAccessor;
  });

  it('builds cognitoConfig from APP_CONFIG.auth', () => {
    const { cognitoConfig, loginRequest } = loadAuthConfig({
      domain: 'https://my-prefix.auth.us-west-2.amazoncognito.com',
      clientId: 'abc123clientid',
      redirectUri: 'https://app.example.com/',
      scopes: ['openid', 'email', 'profile'],
      region: 'us-west-2',
      userPoolId: 'us-west-2_abcd1234',
    });

    expect(cognitoConfig.domain).toBe('https://my-prefix.auth.us-west-2.amazoncognito.com');
    expect(cognitoConfig.clientId).toBe('abc123clientid');
    expect(cognitoConfig.redirectUri).toBe('https://app.example.com/');
    expect(cognitoConfig.region).toBe('us-west-2');
    expect(cognitoConfig.userPoolId).toBe('us-west-2_abcd1234');
    expect(loginRequest.scopes).toEqual(['openid', 'email', 'profile']);

    // No MSAL / Entra leftovers.
    expect(cognitoConfig).not.toHaveProperty('authority');
    expect(cognitoConfig).not.toHaveProperty('tenantId');
  });

  it('falls back to Cognito defaults (not microsoftonline) when APP_CONFIG missing', () => {
    const { cognitoConfig } = loadAuthConfig(undefined);
    expect(cognitoConfig.domain).toContain('amazoncognito.com');
    expect(cognitoConfig.domain).not.toContain('microsoftonline');
    expect(cognitoConfig.region).toBeTruthy();
    expect(cognitoConfig.userPoolId).toBeTruthy();
  });

  it('defaults scopes to standard OIDC set when none provided', () => {
    const { loginRequest } = loadAuthConfig({
      domain: 'https://p.auth.us-west-2.amazoncognito.com',
      clientId: 'c',
      redirectUri: 'https://app/',
      scopes: [],
      region: 'us-west-2',
      userPoolId: 'us-west-2_x',
    });
    expect(loginRequest.scopes).toEqual(['openid', 'email', 'profile']);
  });
});

describe('auth.js PKCE + helpers', () => {
  let auth;

  beforeEach(() => {
    // crypto.subtle + getRandomValues for PKCE.
    global.window = {
      crypto: webcrypto,
      location: { href: 'https://app.example.com/', origin: 'https://app.example.com', pathname: '/' },
    };
    // auth.js uses window.crypto (set above); no global.crypto assignment needed
    // (jsdom's global.crypto is a getter-only property and cannot be reassigned).
    // auth.js runs initialize() only when window AND document exist; omit document
    // so importing it for unit tests does not kick off the redirect flow.
    delete global.document;
    // Globals auth.js references from authConfig.js.
    global.cognitoConfig = {
      domain: 'https://my-prefix.auth.us-west-2.amazoncognito.com',
      clientId: 'abc123clientid',
      redirectUri: 'https://app.example.com/',
      scopes: ['openid', 'email', 'profile'],
      region: 'us-west-2',
      userPoolId: 'us-west-2_abcd1234',
    };
    global.loginRequest = { scopes: ['openid', 'email', 'profile'] };
    // sessionStorage shim.
    const store = {};
    global.sessionStorage = {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    };
    global.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
    global.atob = (s) => Buffer.from(s, 'base64').toString('binary');
    global.TextEncoder = global.TextEncoder || require('node:util').TextEncoder;
    vi.resetModules();
    auth = require('../auth.js');
  });

  afterEach(() => {
    delete global.window;
    delete global.cognitoConfig;
    delete global.loginRequest;
    delete global.sessionStorage;
  });

  it('derives Hosted UI endpoints from the domain', () => {
    const e = auth.endpoints();
    expect(e.authorize).toBe('https://my-prefix.auth.us-west-2.amazoncognito.com/oauth2/authorize');
    expect(e.token).toBe('https://my-prefix.auth.us-west-2.amazoncognito.com/oauth2/token');
    expect(e.logout).toBe('https://my-prefix.auth.us-west-2.amazoncognito.com/logout');
    expect(e.userInfo).toBe('https://my-prefix.auth.us-west-2.amazoncognito.com/oauth2/userInfo');
  });

  it('base64UrlEncode produces url-safe output with no padding', () => {
    const encoded = auth.base64UrlEncode(new Uint8Array([251, 255, 191]));
    expect(encoded).not.toMatch(/[+/=]/);
  });

  it('sha256Challenge returns a url-safe S256 challenge', async () => {
    const challenge = await auth.sha256Challenge('test-verifier');
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge.length).toBeGreaterThan(20);
  });

  it('decodeJwt decodes the payload segment', () => {
    const payload = { sub: 'user-123', email: 'a@b.com', 'cognito:username': 'alice' };
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const jwt = `${b64({ alg: 'RS256' })}.${b64(payload)}.sig`;
    const decoded = auth.decodeJwt(jwt);
    expect(decoded.sub).toBe('user-123');
    expect(decoded['cognito:username']).toBe('alice');
  });

  it('getActiveAccount returns null when no tokens are stored', () => {
    expect(auth.getActiveAccount()).toBeNull();
  });

  it('getAccessToken throws when not signed in', async () => {
    await expect(auth.getAccessToken()).rejects.toThrow(/sign in/i);
  });
});

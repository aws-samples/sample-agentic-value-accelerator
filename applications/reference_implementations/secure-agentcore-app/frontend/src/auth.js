/**
 * Amazon Cognito Hosted UI authentication (OIDC auth-code + PKCE).
 *
 * This is a compact, dependency-free implementation that replaces MSAL.
 * It uses fetch + crypto.subtle for PKCE and sessionStorage for token
 * caching, matching the app's no-bundler / plain-JS style.
 *
 * Public client (no secret) => token exchange MUST use PKCE.
 *
 * Exposed (global) functions preserved for app.js / index.html:
 *   - signIn()           redirect to Hosted UI /oauth2/authorize
 *   - signOut()          redirect to Hosted UI /logout
 *   - getAccessToken()   returns { accessToken, idToken, account, ... } or refreshes
 *   - getActiveAccount() returns the cached account (decoded id-token claims) or null
 *   - updateUIState()    refresh the DOM based on auth state
 */

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------
const STORAGE = {
    tokens: "cognito.tokens",
    pkceVerifier: "cognito.pkce_verifier",
    oauthState: "cognito.oauth_state",
};

// cognitoConfig / loginRequest are provided by authConfig.js (loaded first).

// ---------------------------------------------------------------------------
// Hosted UI endpoint helpers
// ---------------------------------------------------------------------------
function trimTrailingSlash(url) {
    return (url || "").replace(/\/+$/, "");
}

function endpoints() {
    const domain = trimTrailingSlash(cognitoConfig.domain);
    return {
        authorize: `${domain}/oauth2/authorize`,
        token: `${domain}/oauth2/token`,
        logout: `${domain}/logout`,
        userInfo: `${domain}/oauth2/userInfo`,
    };
}

// ---------------------------------------------------------------------------
// PKCE helpers (crypto.subtle, base64url)
// ---------------------------------------------------------------------------
function base64UrlEncode(bytes) {
    let str = "";
    const arr = new Uint8Array(bytes);
    for (let i = 0; i < arr.byteLength; i += 1) {
        str += String.fromCharCode(arr[i]);
    }
    return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomString(length = 64) {
    const bytes = new Uint8Array(length);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    return base64UrlEncode(bytes).slice(0, length);
}

async function sha256Challenge(verifier) {
    const data = new TextEncoder().encode(verifier);
    const digest = await window.crypto.subtle.digest("SHA-256", data);
    return base64UrlEncode(digest);
}

// ---------------------------------------------------------------------------
// Token storage + decoding
// ---------------------------------------------------------------------------
function decodeJwt(token) {
    try {
        const payload = token.split(".")[1];
        const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
        return JSON.parse(decodeURIComponent(escape(json)));
    } catch (e) {
        return null;
    }
}

function loadTokens() {
    try {
        const raw = sessionStorage.getItem(STORAGE.tokens);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function saveTokens(tokenResponse) {
    // tokenResponse: { access_token, id_token, refresh_token, expires_in, token_type }
    const now = Date.now();
    const stored = {
        accessToken: tokenResponse.access_token,
        idToken: tokenResponse.id_token,
        refreshToken: tokenResponse.refresh_token || loadTokens()?.refreshToken || null,
        tokenType: tokenResponse.token_type || "Bearer",
        // expiry timestamp in ms (subtract 30s skew)
        expiresAt: now + ((tokenResponse.expires_in || 3600) - 30) * 1000,
    };
    sessionStorage.setItem(STORAGE.tokens, JSON.stringify(stored));
    return stored;
}

function clearTokens() {
    sessionStorage.removeItem(STORAGE.tokens);
    sessionStorage.removeItem(STORAGE.pkceVerifier);
    sessionStorage.removeItem(STORAGE.oauthState);
}

function isExpired(tokens) {
    return !tokens || !tokens.expiresAt || Date.now() >= tokens.expiresAt;
}

/**
 * Returns a MSAL-compatible "account" object (so app.js logging keeps working)
 * derived from the id token claims, or null if not signed in.
 */
function getActiveAccount() {
    const tokens = loadTokens();
    if (!tokens || !tokens.idToken) {
        return null;
    }
    const claims = decodeJwt(tokens.idToken) || {};
    return {
        username: claims["cognito:username"] || claims.email || claims.sub || "",
        name: claims.name || claims.email || claims["cognito:username"] || "",
        homeAccountId: claims.sub || "",
        idTokenClaims: claims,
    };
}

// ---------------------------------------------------------------------------
// Authorize (login) redirect
// ---------------------------------------------------------------------------
async function signIn() {
    const verifier = randomString(64);
    const challenge = await sha256Challenge(verifier);
    const state = randomString(32);

    sessionStorage.setItem(STORAGE.pkceVerifier, verifier);
    sessionStorage.setItem(STORAGE.oauthState, state);

    const params = new URLSearchParams({
        response_type: "code",
        client_id: cognitoConfig.clientId,
        redirect_uri: cognitoConfig.redirectUri,
        scope: loginRequest.scopes.join(" "),
        state: state,
        code_challenge: challenge,
        code_challenge_method: "S256",
    });

    console.log("Redirecting to Cognito Hosted UI for sign-in...");
    window.location.assign(`${endpoints().authorize}?${params.toString()}`);
}

// ---------------------------------------------------------------------------
// Logout redirect
// ---------------------------------------------------------------------------
function signOut() {
    clearTokens();
    const params = new URLSearchParams({
        client_id: cognitoConfig.clientId,
        logout_uri: cognitoConfig.redirectUri,
    });
    console.log("Redirecting to Cognito Hosted UI for sign-out...");
    window.location.assign(`${endpoints().logout}?${params.toString()}`);
}

// ---------------------------------------------------------------------------
// Redirect handling: exchange ?code for tokens
// ---------------------------------------------------------------------------
async function exchangeCodeForTokens(code, verifier) {
    const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: cognitoConfig.clientId,
        code: code,
        redirect_uri: cognitoConfig.redirectUri,
        code_verifier: verifier,
    });

    const resp = await fetch(endpoints().token, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
    });

    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`Token exchange failed: ${resp.status} ${errText}`);
    }
    return resp.json();
}

async function refreshTokens(refreshToken) {
    const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: cognitoConfig.clientId,
        refresh_token: refreshToken,
    });

    const resp = await fetch(endpoints().token, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
    });

    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`Token refresh failed: ${resp.status} ${errText}`);
    }
    return resp.json();
}

/**
 * Handle the OAuth redirect back from Hosted UI. If ?code is present,
 * validates state, exchanges the code (with the stored PKCE verifier) for
 * tokens, stores them, and strips the query string from the URL.
 * Returns the stored tokens or null when there was nothing to handle.
 */
async function handleRedirect() {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");
    const error = url.searchParams.get("error");

    if (error) {
        console.error("Hosted UI returned error:", error, url.searchParams.get("error_description"));
        clearTokens();
        cleanUrl();
        return null;
    }

    if (!code) {
        return null;
    }

    const expectedState = sessionStorage.getItem(STORAGE.oauthState);
    if (expectedState && returnedState !== expectedState) {
        console.error("OAuth state mismatch; ignoring redirect.");
        clearTokens();
        cleanUrl();
        return null;
    }

    const verifier = sessionStorage.getItem(STORAGE.pkceVerifier);
    if (!verifier) {
        console.error("Missing PKCE verifier; cannot complete sign-in.");
        cleanUrl();
        return null;
    }

    try {
        const tokenResponse = await exchangeCodeForTokens(code, verifier);
        const tokens = saveTokens(tokenResponse);
        sessionStorage.removeItem(STORAGE.pkceVerifier);
        sessionStorage.removeItem(STORAGE.oauthState);
        cleanUrl();
        return tokens;
    } catch (e) {
        console.error("Error completing sign-in:", e);
        cleanUrl();
        return null;
    }
}

function cleanUrl() {
    const clean = window.location.origin + window.location.pathname;
    window.history.replaceState({}, document.title, clean);
}

// ---------------------------------------------------------------------------
// Access token accessor (returns MSAL-shaped object for app.js compatibility)
// ---------------------------------------------------------------------------
async function getAccessToken() {
    let tokens = loadTokens();
    if (!tokens || !tokens.accessToken) {
        throw new Error("No active account. Please sign in.");
    }

    // Refresh silently if expired and we have a refresh token.
    if (isExpired(tokens)) {
        if (tokens.refreshToken) {
            console.log("Access token expired; refreshing silently...");
            try {
                const refreshed = await refreshTokens(tokens.refreshToken);
                tokens = saveTokens(refreshed);
            } catch (e) {
                console.log("Silent token refresh failed:", e.message);
                clearTokens();
                throw new Error("Session expired. Please sign in again.");
            }
        } else {
            clearTokens();
            throw new Error("Session expired. Please sign in again.");
        }
    }

    const account = getActiveAccount();
    const claims = decodeJwt(tokens.accessToken) || {};
    // Shape mirrors MSAL's AuthenticationResult fields app.js references.
    return {
        accessToken: tokens.accessToken,
        idToken: tokens.idToken,
        tokenType: tokens.tokenType,
        scopes: (claims.scope || "").split(" ").filter(Boolean),
        expiresOn: new Date(tokens.expiresAt),
        account: account,
        idTokenClaims: account ? account.idTokenClaims : null,
    };
}

// ---------------------------------------------------------------------------
// UI state
// ---------------------------------------------------------------------------
function updateUIState() {
    const account = getActiveAccount();
    const signInButton = document.getElementById('signin');
    const signOutButton = document.getElementById('signout');
    const userInfoDiv = document.getElementById('user-info');
    const loginPrompt = document.getElementById('login-prompt');
    const composer = document.getElementById('composer');
    const chat = document.getElementById('chat');

    if (account) {
        // User is logged in
        if (signInButton) signInButton.style.display = 'none';
        if (signOutButton) signOutButton.style.display = 'inline-block';
        if (userInfoDiv) {
            userInfoDiv.style.display = 'inline-block';
            userInfoDiv.innerHTML = `Hello, ${account.name}!`;
        }
        if (loginPrompt) loginPrompt.style.display = 'none';
        if (composer) composer.style.display = 'flex';
        if (chat) chat.style.display = 'flex';
        console.log("User is logged in:", account.username);
    } else {
        // User is not logged in
        if (signInButton) signInButton.style.display = 'inline-block';
        if (signOutButton) signOutButton.style.display = 'none';
        if (userInfoDiv) {
            userInfoDiv.style.display = 'none';
            userInfoDiv.innerHTML = '';
        }
        if (loginPrompt) loginPrompt.style.display = 'block';
        if (composer) composer.style.display = 'none';
        if (chat) chat.style.display = 'none';
        console.log("User is not logged in");
    }
}

// ---------------------------------------------------------------------------
// Initialization: run on load in the browser
// ---------------------------------------------------------------------------
async function initialize() {
    try {
        await handleRedirect();
    } catch (err) {
        console.error("Error handling redirect:", err);
    }
    updateUIState();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    initialize();
}

// Export for tests (vitest / node)
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        base64UrlEncode,
        randomString,
        sha256Challenge,
        decodeJwt,
        endpoints,
        getActiveAccount,
        getAccessToken,
        signIn,
        signOut,
        handleRedirect,
        initialize,
        updateUIState,
    };
}

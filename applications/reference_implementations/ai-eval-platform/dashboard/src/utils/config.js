// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * Runtime configuration loader.
 *
 * All account-specific values (API URL, Cognito IDs, observability URLs) are
 * provided at deploy time via a `config.json` file that the CDK dashboard stack
 * writes to the site root from its stack outputs. The built SPA therefore
 * contains no hardcoded account values and no secrets — the same artifact works
 * in any account.
 *
 * For local development, `config.json` is usually absent; the defaults below
 * are used and the Vite dev server proxies `/api` to a local backend.
 */

const DEFAULT_CONFIG = {
  // Base URL for the results API. Local dev uses the Vite proxy at /api.
  apiBaseUrl: '/api',
  region: 'us-west-2',
  // Cognito public app client (no secret). Empty locally — login requires a deploy.
  userPoolId: '',
  userPoolClientId: '',
  // Observability links. Empty values simply hide the links.
  langfuseUrl: '',
}

let _config = null

/**
 * Fetch and cache the runtime configuration. Call once before rendering.
 */
export async function loadConfig() {
  if (_config) return _config
  try {
    const res = await fetch('/config.json', { cache: 'no-store' })
    if (res.ok) {
      _config = { ...DEFAULT_CONFIG, ...(await res.json()) }
      return _config
    }
  } catch {
    // No config.json (local dev) — fall back to defaults below.
  }
  _config = { ...DEFAULT_CONFIG }
  return _config
}

/**
 * Return the cached configuration (falls back to defaults if not yet loaded).
 */
export function getConfig() {
  return _config || DEFAULT_CONFIG
}

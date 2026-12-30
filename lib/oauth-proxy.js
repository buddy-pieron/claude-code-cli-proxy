/**
 * OAuth Direct Proxy — forwards requests directly to the Anthropic Messages API
 * using OAuth credentials from the Claude CLI credentials file.
 *
 * This bypasses the CLI subprocess entirely, giving full API compatibility
 * including tool_use, streaming, and native response formats.
 *
 * Token lifecycle:
 *   - Reads access token from ~/.claude/.credentials.json
 *   - Refreshes automatically when expired (or within 5 min of expiry)
 *   - Updates the credentials file after refresh so the CLI stays in sync
 *   - Retries once on 401 (in case token expired mid-flight)
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import https from 'https';

// ─── Constants ───────────────────────────────────────────────────────────────

const ANTHROPIC_API_HOST = 'api.anthropic.com';
const ANTHROPIC_API_PATH = '/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

const TOKEN_HOST = 'platform.claude.com';
const TOKEN_PATH = '/v1/oauth/token';

const DEFAULT_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const DEFAULT_SCOPES = [
  'user:profile',
  'user:inference',
  'user:sessions:claude_code',
  'user:mcp_servers',
  'user:file_upload',
];

// Refresh 5 minutes before expiry
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

// ─── Credentials file location ───────────────────────────────────────────────

function getCredentialsPath() {
  const configDir = process.env.CLAUDE_CONFIG_DIR
    || path.join(os.homedir(), '.claude');
  return path.join(configDir, '.credentials.json');
}

// ─── In-memory token cache ───────────────────────────────────────────────────

let cachedToken = null;   // { accessToken, refreshToken, expiresAt, scopes, clientId }
let credentialsPath = null;
let refreshInFlight = null; // Coalesces concurrent refresh calls into a single request

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Check whether OAuth credentials are available and structurally valid.
 */
export function isAvailable() {
  try {
    const creds = readCredentials();
    const oauth = creds?.claudeAiOauth;
    return !!(oauth && oauth.accessToken && oauth.refreshToken);
  } catch {
    return false;
  }
}

/**
 * Return token metadata for health/diagnostics.
 */
export function getTokenInfo() {
  try {
    const creds = readCredentials();
    const oauth = creds?.claudeAiOauth;
    if (!oauth) return null;

    const now = Date.now();
    return {
      expiresAt: oauth.expiresAt ? new Date(oauth.expiresAt).toISOString() : null,
      isExpired: oauth.expiresAt ? now >= oauth.expiresAt : null,
      needsRefresh: oauth.expiresAt ? now >= oauth.expiresAt - REFRESH_MARGIN_MS : null,
      hasRefreshToken: !!oauth.refreshToken,
    };
  } catch {
    return null;
  }
}

/**
 * Forward a non-streaming request to the Anthropic Messages API.
 *
 * @param {object} body - The FULL request body (passed through as-is)
 * @returns {Promise<{ status: number, headers: object, body: object }>}
 */
export async function forwardRequest(body) {
  const token = await getAccessToken();
  const result = await doRequest(body, token);

  // On 401, try refreshing and retry once
  if (result.status === 401) {
    const freshToken = await refreshToken(true);
    return doRequest(body, freshToken);
  }

  return result;
}

/**
 * Forward a streaming request to the Anthropic Messages API.
 * Pipes the SSE stream directly to the client response.
 *
 * @param {object} body - The FULL request body (stream: true will be ensured)
 * @param {http.ServerResponse} res - The client response to pipe to
 * @returns {Promise<void>}
 */
export async function forwardStreamingRequest(body, res) {
  const token = await getAccessToken();

  // Ensure stream is set
  const streamBody = { ...body, stream: true };

  try {
    await doStreamRequest(streamBody, token, res);
  } catch (err) {
    // If we get a 401 before any data was sent, retry with fresh token
    if (err.status === 401 && !err.dataSent) {
      const freshToken = await refreshToken(true);
      await doStreamRequest(streamBody, freshToken, res);
    } else {
      throw err;
    }
  }
}

// ─── Credentials I/O ─────────────────────────────────────────────────────────

function readCredentials() {
  if (!credentialsPath) {
    credentialsPath = getCredentialsPath();
  }
  const raw = fs.readFileSync(credentialsPath, 'utf-8');
  return JSON.parse(raw);
}

function writeCredentials(creds) {
  if (!credentialsPath) {
    credentialsPath = getCredentialsPath();
  }
  fs.writeFileSync(credentialsPath, JSON.stringify(creds, null, 2) + '\n', 'utf-8');
}

// ─── Token management ────────────────────────────────────────────────────────

/**
 * Get a valid access token, refreshing if needed.
 */
async function getAccessToken() {
  // Check in-memory cache first
  if (cachedToken && cachedToken.accessToken) {
    const now = Date.now();
    if (cachedToken.expiresAt && now < cachedToken.expiresAt - REFRESH_MARGIN_MS) {
      return cachedToken.accessToken;
    }
  }

  // Read from disk (CLI may have refreshed it)
  const creds = readCredentials();
  const oauth = creds?.claudeAiOauth;

  if (!oauth || !oauth.accessToken) {
    throw makeError(401, 'authentication_error',
      'No OAuth credentials found. Run: claude auth login');
  }

  const now = Date.now();

  // If token is still valid, cache and return
  if (oauth.expiresAt && now < oauth.expiresAt - REFRESH_MARGIN_MS) {
    cachedToken = { ...oauth };
    return oauth.accessToken;
  }

  // Token expired or expiring soon — refresh
  if (!oauth.refreshToken) {
    throw makeError(401, 'authentication_error',
      'OAuth token expired and no refresh token available. Run: claude auth login');
  }

  return refreshToken(false);
}

/**
 * Refresh the access token using the refresh token.
 * Coalesces concurrent calls so only one refresh request is in flight at a time.
 *
 * @param {boolean} force - If true, refresh even if token appears valid
 * @returns {Promise<string>} The new access token
 */
async function refreshToken(force = false) {
  // Coalesce concurrent refresh calls — if a refresh is already in flight, wait for it
  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = doRefreshToken(force).finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

async function doRefreshToken(force) {
  const creds = readCredentials();
  const oauth = creds?.claudeAiOauth;

  if (!oauth || !oauth.refreshToken) {
    throw makeError(401, 'authentication_error',
      'No refresh token available. Run: claude auth login');
  }

  // Double-check: maybe another process already refreshed
  if (!force && oauth.expiresAt) {
    const now = Date.now();
    if (now < oauth.expiresAt - REFRESH_MARGIN_MS) {
      cachedToken = { ...oauth };
      return oauth.accessToken;
    }
  }

  const clientId = oauth.clientId || DEFAULT_CLIENT_ID;
  const scopes = oauth.scopes || DEFAULT_SCOPES;

  const requestBody = JSON.stringify({
    grant_type: 'refresh_token',
    refresh_token: oauth.refreshToken,
    client_id: clientId,
    scope: scopes.join(' '),
  });

  const data = await httpsPostJson(TOKEN_HOST, TOKEN_PATH, requestBody);

  if (!data.access_token) {
    throw makeError(401, 'authentication_error',
      'Token refresh returned no access_token. Run: claude auth login');
  }

  const newOauth = {
    ...oauth,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || oauth.refreshToken,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    scopes: data.scope ? data.scope.split(' ') : scopes,
  };

  // Update credentials file so CLI stays in sync
  const updatedCreds = { ...creds, claudeAiOauth: newOauth };
  writeCredentials(updatedCreds);

  // Update in-memory cache
  cachedToken = { ...newOauth };

  return newOauth.accessToken;
}

// ─── HTTP helpers ────────────────────────────────────────────────────────────

/**
 * POST JSON to an HTTPS endpoint and return parsed response.
 */
function httpsPostJson(host, urlPath, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: host,
      port: 443,
      path: urlPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 30000,
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d.toString(); });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          const err = new Error(`Token refresh failed (HTTP ${res.statusCode}): ${data}`);
          err.status = res.statusCode;
          return reject(err);
        }
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(new Error(`Token refresh returned invalid JSON: ${data.slice(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Token refresh request timed out'));
    });

    req.write(body);
    req.end();
  });
}

/**
 * Forward a non-streaming request to Anthropic.
 */
function doRequest(body, token) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);

    const req = https.request({
      hostname: ANTHROPIC_API_HOST,
      port: 443,
      path: ANTHROPIC_API_PATH,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'anthropic-version': ANTHROPIC_VERSION,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 120000,
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d.toString(); });
      res.on('end', () => {
        const headers = {};
        // Capture rate limit headers for pass-through
        for (const key of Object.keys(res.headers)) {
          if (key.startsWith('anthropic-') || key.startsWith('x-ratelimit-') || key === 'request-id') {
            headers[key] = res.headers[key];
          }
        }

        try {
          resolve({
            status: res.statusCode,
            headers,
            body: res.statusCode < 500 ? JSON.parse(data) : { type: 'error', error: { type: 'api_error', message: data.slice(0, 500) } },
          });
        } catch {
          resolve({
            status: res.statusCode,
            headers,
            body: { type: 'error', error: { type: 'api_error', message: data.slice(0, 500) } },
          });
        }
      });
    });

    req.on('error', (err) => {
      reject(makeError(502, 'api_error', `Network error connecting to Anthropic API: ${err.message}`));
    });

    req.on('timeout', () => {
      req.destroy();
      reject(makeError(504, 'api_error', 'Request to Anthropic API timed out'));
    });

    req.write(payload);
    req.end();
  });
}

/**
 * Forward a streaming request to Anthropic, piping SSE directly to the client.
 */
function doStreamRequest(body, token, clientRes) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);

    const req = https.request({
      hostname: ANTHROPIC_API_HOST,
      port: 443,
      path: ANTHROPIC_API_PATH,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'anthropic-version': ANTHROPIC_VERSION,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 120000,
    }, (res) => {
      // Non-200 responses: read body and reject
      if (res.statusCode !== 200) {
        let data = '';
        res.on('data', (d) => { data += d.toString(); });
        res.on('end', () => {
          const err = new Error(`Anthropic API returned ${res.statusCode}: ${data.slice(0, 500)}`);
          err.status = res.statusCode;
          err.dataSent = false;
          reject(err);
        });
        return;
      }

      // Success — pipe SSE directly to client
      if (!clientRes.headersSent) {
        clientRes.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Proxy': 'claude-cli-proxy',
          'X-Proxy-Mode': 'direct',
          'Transfer-Encoding': 'chunked',
        });
      }

      res.on('data', (chunk) => {
        clientRes.sample?.observeSse(chunk);
        clientRes.write(chunk);
      });

      res.on('end', () => {
        clientRes.end();
        resolve();
      });

      res.on('error', (err) => {
        if (clientRes.sample) clientRes.sample.failed = true;
        clientRes.end();
        resolve(); // Stream was partially sent, don't reject
      });
    });

    req.on('error', (err) => {
      reject(makeError(502, 'api_error', `Network error connecting to Anthropic API: ${err.message}`));
    });

    req.on('timeout', () => {
      req.destroy();
      reject(makeError(504, 'api_error', 'Streaming request to Anthropic API timed out'));
    });

    // Handle client disconnect — abort the upstream request
    clientRes.on('close', () => {
      req.destroy();
    });

    req.write(payload);
    req.end();
  });
}

// ─── Error helper ────────────────────────────────────────────────────────────

function makeError(httpStatus, anthropicType, message) {
  const err = new Error(message);
  err.httpStatus = httpStatus;
  err.anthropicType = anthropicType;
  return err;
}

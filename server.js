/* 
  Node.js MCP proxy in front of a WordPress MCP adapter.

  - Exposes:
    - GET /health
    - ALL /mcp/public   (no auth)
    - ALL /mcp/secure   (Bearer auth)
  - Always forwards to the same upstream MCP endpoint (WordPress adapter)
  - Attaches Basic Auth to upstream calls
  - Handles HTTP streamable responses
  - Enforces a simple read-only safeguard on MCP methods
*/

require('dotenv').config();
const express = require('express');
const { Readable } = require('stream');

// Ensure we have fetch available (Node 18+)
if (typeof fetch !== 'function') {
  throw new Error(
    'Global fetch is not available. Please run this server on Node.js 18.17.0 or newer.'
  );
}

/**
 * Centralized configuration.
 * Values are wired to environment variables but also have conservative defaults,
 * so they can later be moved fully into env files without code changes.
 */
const CONFIG = {
  port: process.env.PORT || 3000,

  // Upstream WordPress MCP adapter URL (HTTP streamable MCP endpoint)
  upstreamUrl:
    process.env.WP_API_URL ||
    'https://dev.iabtechlab.com/wp-json/mcp/mcp-adapter-default-server',

  // Basic Auth credentials for upstream (placeholders by default).
  // Set BASIC_AUTH_USERNAME and BASIC_AUTH_PASSWORD in your real env.
  upstreamBasicAuth: {
    username: process.env.BASIC_AUTH_USERNAME || 'your-username',
    password: process.env.BASIC_AUTH_PASSWORD || 'your-password'
  },

  // Single hardcoded Bearer token for /mcp/secure (override via env in real deployments).
  secureBearerToken:
    process.env.MCP_PROXY_BEARER_TOKEN || 'change-me-in-production',

  // Simple request timeout for upstream calls (in milliseconds).
  requestTimeoutMs: Number.parseInt(process.env.REQUEST_TIMEOUT_MS || '60000', 10),

  // Read-only MCP safeguard configuration.
  mcp: {
    // Example allowlist of safe, read-oriented MCP methods.
    // Adjust these names to match the actual methods your WordPress MCP adapter uses.
    allowedMethods: [
      'tools.list',
      'tools.get',
      'prompts.list',
      'prompts.get',
      'resources.list',
      'resources.get',
      'capabilities.get',
      'mcp.health',
      'health.check'
    ],

    // Simple denylist by prefix for obviously mutating operations.
    // Any method that starts with one of these (case-insensitive) is blocked.
    deniedMethodPrefixes: ['create', 'update', 'delete', 'write', 'set', 'patch'],

    // Regex to catch common mutating verbs even if not at the start.
    deniedMethodPattern: /(create|update|delete|write|set|patch|insert|remove|destroy)/i
  }
};

/**
 * Helper: build Basic Auth header for upstream WordPress MCP adapter.
 */
function buildUpstreamBasicAuthHeader() {
  const { username, password } = CONFIG.upstreamBasicAuth;
  const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

/**
 * Helper: read the full raw body of an incoming request into a Buffer.
 * This allows us to:
 *   - inspect JSON for MCP method names (read-only guard)
 *   - forward the exact body to the upstream (preserving content)
 *
 * This is intentionally simple and does not impose a body size limit.
 * If you expect very large payloads, add appropriate limits here.
 */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];

    req.on('data', (chunk) => {
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        return resolve(Buffer.alloc(0));
      }
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

/**
 * Simple MCP read-only safeguard.
 *
 * Assumptions:
 * - MCP requests are JSON (often JSON-RPC style) with a "method" field,
 *   or an array of such objects for batch requests.
 * - We only inspect JSON when Content-Type indicates JSON.
 *
 * Strategy:
 * - Allow all GET/HEAD requests (conservative)
 * - For non-JSON bodies, allow by default (cannot safely introspect)
 * - For JSON:
 *     - If any method in the request is clearly mutating, block with 403
 *     - Prefer allowlist first, then deny by prefixes / regex
 *
 * Returns:
 *   - { allowed: true }
 *   - { allowed: false, reason: string, offendingMethod: string | null }
 */
function enforceReadOnlyGuard(req, bodyBuffer) {
  const method = req.method.toUpperCase();

  // Treat GET and HEAD as safe.
  if (method === 'GET' || method === 'HEAD') {
    return { allowed: true };
  }

  // If there's no body, default to allowing.
  if (!bodyBuffer || bodyBuffer.length === 0) {
    return { allowed: true };
  }

  const contentType = (req.headers['content-type'] || '').toLowerCase();
  const isJson =
    contentType.includes('application/json') ||
    contentType.includes('+json');

  if (!isJson) {
    // Cannot safely introspect non-JSON bodies; default to allow.
    return { allowed: true };
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyBuffer.toString('utf8'));
  } catch (err) {
    // If the JSON is invalid, we cannot reliably inspect it.
    // Failing open here keeps the proxy simpler; adjust if needed.
    return { allowed: true };
  }

  const methodsToCheck = [];

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item.method === 'string') {
        methodsToCheck.push(item.method);
      }
    }
  } else if (parsed && typeof parsed.method === 'string') {
    methodsToCheck.push(parsed.method);
  }

  if (methodsToCheck.length === 0) {
    // No recognizable method names; allow by default.
    return { allowed: true };
  }

  const { allowedMethods, deniedMethodPrefixes, deniedMethodPattern } = CONFIG.mcp;

  for (const m of methodsToCheck) {
    const original = m;
    const lower = m.toLowerCase();

    // If explicitly allowed, skip further checks.
    if (allowedMethods.includes(original) || allowedMethods.includes(lower)) {
      continue;
    }

    // Deny if it matches any forbidden prefix.
    for (const prefix of deniedMethodPrefixes) {
      const lowerPrefix = prefix.toLowerCase();

      if (lower.startsWith(lowerPrefix) || lower.startsWith(`${lowerPrefix}.`)) {
        return {
          allowed: false,
          reason: `Method "${original}" blocked by read-only denylist prefix "${prefix}".`,
          offendingMethod: original
        };
      }
    }

    // Deny if regex matches.
    if (deniedMethodPattern.test(lower)) {
      return {
        allowed: false,
        reason: `Method "${original}" appears mutating and is blocked by read-only pattern.`,
        offendingMethod: original
      };
    }
  }

  // If none of the methods are explicitly allowed or denied, allow.
  return { allowed: true };
}

/**
 * Bearer auth middleware for /mcp/secure.
 * - Requires Authorization: Bearer <token>
 * - Compares token to CONFIG.secureBearerToken
 */
function bearerAuthMiddleware(req, res, next) {
  // Express normalizes all header keys to lowercase, so only 'authorization' is needed.
  const authHeader = req.headers['authorization'];

  // Case-insensitive check per RFC 6750 (token type is case-insensitive).
  if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
    return res
      .status(401)
      .set('WWW-Authenticate', 'Bearer realm="mcp-secure"')
      .json({
        error: 'unauthorized',
        message: 'Missing or invalid Authorization header. Expected "Bearer <token>".'
      });
  }

  // Extract the token regardless of the casing of "bearer".
  const token = authHeader.slice(authHeader.toLowerCase().indexOf('bearer ') + 'bearer '.length).trim();
  if (token !== CONFIG.secureBearerToken) {
    return res
      .status(403)
      .set('WWW-Authenticate', 'Bearer realm="mcp-secure", error="invalid_token"')
      .json({
        error: 'forbidden',
        message: 'Invalid Bearer token for /mcp/secure.'
      });
  }

  return next();
}

/**
 * Core MCP proxy handler (for both /mcp/public and /mcp/secure).
 * - Reads request body once
 * - Enforces read-only safeguard
 * - Forwards to upstream with Basic Auth
 * - Streams upstream response back to client
 */
async function handleMcpProxy(req, res) {
  let bodyBuffer;
  try {
    // Read full request body.
    if (
      req.method.toUpperCase() === 'GET' ||
      req.method.toUpperCase() === 'HEAD' ||
      req.method.toUpperCase() === 'OPTIONS'
    ) {
      bodyBuffer = Buffer.alloc(0);
    } else {
      bodyBuffer = await readRequestBody(req);
    }
  } catch (err) {
    console.error('Error reading request body:', err);
    return res.status(400).json({
      error: 'bad_request',
      message: 'Failed to read request body.',
      details: err.message
    });
  }

  // Enforce read-only safeguard before hitting the upstream.
  const guardResult = enforceReadOnlyGuard(req, bodyBuffer);
  if (!guardResult.allowed) {
    return res.status(403).json({
      error: 'forbidden',
      message: 'This MCP proxy is configured as read-only.',
      details: guardResult.reason || null,
      offendingMethod: guardResult.offendingMethod || null
    });
  }

  // Build target URL: always the same upstream MCP adapter URL.
  // We only forward query parameters (if any), not the client path.
  const upstreamUrl = new URL(CONFIG.upstreamUrl);
  const originalUrl = req.originalUrl || req.url || '';
  const queryIndex = originalUrl.indexOf('?');
  if (queryIndex !== -1) {
    upstreamUrl.search = originalUrl.slice(queryIndex);
  }

  // Prepare headers for upstream request.
  const upstreamHeaders = {};

  // Forward selected headers from client.
  for (const [key, value] of Object.entries(req.headers)) {
    if (!value) continue;

    const lowerKey = key.toLowerCase();

    // Do not forward hop-by-hop headers or original authorization.
    if (
      ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
       'te', 'trailer', 'transfer-encoding', 'upgrade', 'authorization'].includes(lowerKey)
    ) {
      continue;
    }

    // Express may set host; let fetch compute the Host header.
    if (lowerKey === 'host') continue;

    upstreamHeaders[lowerKey] = value;
  }

  // Always attach Basic Auth for the upstream WordPress MCP adapter.
  upstreamHeaders['authorization'] = buildUpstreamBasicAuthHeader();

  // Identify that the traffic passes via this proxy (non-standard header, safe to expose).
  upstreamHeaders['x-mcp-proxy'] = 'mcp-web-proxy';

  // Set up timeout via AbortController.
  const ac = new AbortController();
  const timeoutId = setTimeout(() => {
    ac.abort();
  }, CONFIG.requestTimeoutMs);

  let upstreamResponse;
  try {
    upstreamResponse = await fetch(upstreamUrl.toString(), {
      method: req.method,
      headers: upstreamHeaders,
      // Pass the raw body buffer if present; otherwise omit 'body'.
      body: bodyBuffer && bodyBuffer.length > 0 ? bodyBuffer : undefined,
      signal: ac.signal
    });
  } catch (err) {
    clearTimeout(timeoutId);

    if (err.name === 'AbortError') {
      console.error('Upstream request timed out:', err);
      return res.status(504).json({
        error: 'upstream_timeout',
        message: `Upstream MCP adapter did not respond within ${CONFIG.requestTimeoutMs}ms.`
      });
    }

    console.error('Error calling upstream MCP adapter:', err);
    return res.status(502).json({
      error: 'bad_gateway',
      message: 'Failed to reach upstream MCP adapter.',
      details: err.message
    });
  } finally {
    clearTimeout(timeoutId);
  }

  // Propagate upstream status.
  res.status(upstreamResponse.status);

  // Propagate upstream headers with basic filtering.
  upstreamResponse.headers.forEach((value, key) => {
    const lowerKey = key.toLowerCase();

    if (
      ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
       'te', 'trailer', 'transfer-encoding', 'upgrade'].includes(lowerKey)
    ) {
      return;
    }

    // Avoid clobbering headers already set by Express unless necessary.
    try {
      res.setHeader(key, value);
    } catch (err) {
      // Ignore invalid header names/values.
      console.warn('Failed to set response header', key, 'from upstream:', err.message);
    }
  });

  // Ensure the proxy header is visible on the response.
  res.setHeader('x-mcp-proxy', 'mcp-web-proxy');

  // Stream the upstream response body to the client.
  try {
    if (upstreamResponse.body) {
      // Node 18+ fetch body is a WHATWG ReadableStream; convert to Node stream.
      if (Readable.fromWeb && typeof upstreamResponse.body.getReader === 'function') {
        const nodeStream = Readable.fromWeb(upstreamResponse.body);
        nodeStream.on('error', (err) => {
          console.error('Error while streaming upstream response:', err);
          if (!res.headersSent) {
            res.status(502).json({
              error: 'bad_gateway',
              message: 'Error while streaming upstream response.',
              details: err.message
            });
          } else {
            res.destroy(err);
          }
        });
        nodeStream.pipe(res);
      } else if (typeof upstreamResponse.body.pipe === 'function') {
        // In case fetch implementation exposes a Node stream.
        upstreamResponse.body.on('error', (err) => {
          console.error('Error while streaming upstream response (node stream):', err);
          if (!res.headersSent) {
            res.status(502).json({
              error: 'bad_gateway',
              message: 'Error while streaming upstream response.',
              details: err.message
            });
          } else {
            res.destroy(err);
          }
        });
        upstreamResponse.body.pipe(res);
      } else {
        // Fallback: buffer and send.
        const buffer = Buffer.from(await upstreamResponse.arrayBuffer());
        res.send(buffer);
      }
    } else {
      // No body, just end.
      res.end();
    }
  } catch (err) {
    console.error('Unexpected error while handling upstream response:', err);
    if (!res.headersSent) {
      res.status(502).json({
        error: 'bad_gateway',
        message: 'Unexpected error while handling upstream response.',
        details: err.message
      });
    } else {
      res.destroy(err);
    }
  }
}

// ---------------------------------------------------------------------------
// Express app wiring
// ---------------------------------------------------------------------------

const app = express();

// Basic CORS support so browser-based MCP inspectors can call this proxy.
// This keeps things simple and permissive; tighten origins/methods later if needed.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header(
    'Access-Control-Allow-Methods',
    'GET,POST,PUT,PATCH,DELETE,OPTIONS'
  );
  res.header(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept'
  );

  if (req.method === 'OPTIONS') {
    // Short-circuit preflight requests.
    return res.sendStatus(204);
  }

  return next();
});

// Health check.
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    upstream: CONFIG.upstreamUrl,
    mode: 'read-only',
    publicEndpoint: '/mcp/public',
    secureEndpoint: '/mcp/secure'
  });
});

// Public MCP endpoint (no auth).
app.all('/mcp/public', async (req, res) => {
  await handleMcpProxy(req, res);
});

// Secure MCP endpoint (requires Bearer token).
app.all('/mcp/secure', bearerAuthMiddleware, async (req, res) => {
  await handleMcpProxy(req, res);
});

// Fallback 404 handler.
app.use((req, res) => {
  res.status(404).json({
    error: 'not_found',
    message: 'Route not found.'
  });
});

// Global error handler (defensive).
// This should rarely run because we already catch errors around the proxy logic.
app.use((err, req, res, next) => {
  console.error('Unhandled application error:', err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(500).json({
    error: 'internal_error',
    message: 'An unexpected error occurred.',
    details: err.message
  });
});

// Start server.
app.listen(CONFIG.port, () => {
  console.log(
    `MCP proxy server listening on port ${CONFIG.port}.` +
      ` Public: /mcp/public, Secure: /mcp/secure`
  );
});


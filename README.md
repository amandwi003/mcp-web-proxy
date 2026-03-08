## MCP Web Proxy

A **standalone Node.js HTTP MCP proxy** that sits in front of an upstream MCP adapter (e.g. WordPress MCP).  
It exposes two endpoints, `/mcp/public` and `/mcp/secure`, and transparently forwards requests while enforcing a **simple read-only policy**.

**Designed for Railway** – deploy as a separate standalone service. Also runs locally.

Default upstream (configurable via `WP_API_URL`):

- `https://dev.iabtechlab.com/wp-json/mcp/mcp-adapter-default-server`

---

### Architecture Overview

- **Runtime**: Node.js (JavaScript, Express)
- **Main entrypoint**: `server.js`
- **Endpoints**:
  - `GET /health`
  - `ALL /mcp/public`
  - `ALL /mcp/secure`
- **Upstream MCP adapter**:
  - All MCP traffic is forwarded to a single upstream URL (WordPress MCP adapter)
  - Upstream is assumed to support **HTTP streamable MCP** (chunked/streaming responses)
- **Auth layers**:
  - **Public**: `/mcp/public` – no incoming auth required
  - **Secure**: `/mcp/secure` – requires `Authorization: Bearer <token>`
  - **Upstream**: all proxied calls include **Basic Auth** to the WordPress MCP adapter
- **Read-only safeguard**:
  - Simple, configurable guard that attempts to allow only read-oriented MCP methods
  - Blocks obviously mutating operations using a small allowlist/denylist

---

### Route Behavior

#### `GET /health`

- Simple health check endpoint.
- Returns JSON with:
  - `status`
  - `upstream` (current upstream MCP URL)
  - `mode` (always `read-only` for this proxy)
  - `publicEndpoint` and `secureEndpoint` paths

Example:

```bash
curl http://localhost:3000/health
```

#### `ALL /mcp/public`

- No authentication required.
- Forwards the request to the upstream WordPress MCP adapter.
- Always attaches **Basic Auth** to the upstream request.
- Enforces **read-only MCP safeguard** before calling upstream.
- Supports streaming responses from upstream and passes them through to the client.

Example:

```bash
curl -X POST http://localhost:3000/mcp/public \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":"1","method":"tools.list","params":{}}'
```

#### `ALL /mcp/secure`

- Requires an `Authorization` header with a specific **Bearer token**.
- Forwarding behavior is otherwise identical to `/mcp/public`.
- Always attaches **Basic Auth** to the upstream request.
- Enforces **read-only MCP safeguard** before calling upstream.
- Supports streaming responses from upstream.

Auth behavior:

- Missing or invalid format (no `Bearer`) → `401` with JSON error.
- Bearer token present but incorrect → `403` with JSON error.
- Correct token → request is proxied upstream.

Example:

```bash
curl -X POST http://localhost:3000/mcp/secure \
  -H 'Authorization: Bearer change-me-in-production' \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":"1","method":"tools.list","params":{}}'
```

(Replace the token with your actual configured token.)

---

### Upstream Basic Auth

Every proxied request, whether from `/mcp/public` or `/mcp/secure`, is forwarded to the WordPress MCP adapter with **Basic Auth**.

Configuration is controlled by these environment variables:

- `BASIC_AUTH_USERNAME`
- `BASIC_AUTH_PASSWORD`

The code builds the header as:

```text
Authorization: Basic base64(username:password)
```

In `.env.example`, placeholders are provided:

```bash
BASIC_AUTH_USERNAME=your-username
BASIC_AUTH_PASSWORD=your-password
```

In your real `.env` (not committed to source control), set:

```bash
BASIC_AUTH_USERNAME=<your-real-username>
BASIC_AUTH_PASSWORD=<your-real-password>
```

The upstream URL is configurable via:

- `WP_API_URL` (defaults to `https://dev.iabtechlab.com/wp-json/mcp/mcp-adapter-default-server`)

---

### Bearer Auth for `/mcp/secure`

The secure route uses a single Bearer token, configurable via:

- `MCP_PROXY_BEARER_TOKEN`

The middleware requires:

```text
Authorization: Bearer <token>
```

- If the header is missing or incorrectly formatted, the proxy returns `401` with a JSON error.
- If the token does not match the configured token, the proxy returns `403`.

Example `.env` setting:

```bash
MCP_PROXY_BEARER_TOKEN=some-long-random-secret
```

---

### Read-Only Safeguard

This proxy is intentionally configured as **read-only**.

#### How it works

1. For every MCP request:
   - The server reads the **full request body** once.
   - It checks the HTTP method and the `Content-Type`.
2. If the request:
   - Uses `GET` or `HEAD` → assumed safe and **allowed**.
   - Has **no body** → assumed safe and **allowed**.
   - Has a non-JSON body → cannot be introspected easily; for simplicity, **allowed**.
3. For **JSON bodies**:
   - The proxy tries to parse the body as JSON.
   - If parsing fails, it cannot reliably inspect; for simplicity, **allowed**.
   - If parsed value is a single object and it has a `method` field, that method is inspected.
   - If parsed value is an array (batch JSON-RPC), each element’s `method` field is inspected.

For each method, the guard does:

- **Allowlist** check:
  - If the method is in `CONFIG.mcp.allowedMethods`, it is treated as safe.
- **Denylist by prefix**:
  - If the method starts with any of:
    - `create`, `update`, `delete`, `write`, `set`, `patch`
  - (case-insensitive, with or without trailing `.`), it is **blocked**.
- **Regex deny pattern**:
  - If the method name contains any of:
    - `create`, `update`, `delete`, `write`, `set`, `patch`, `insert`, `remove`, `destroy`
  - (case-insensitive) anywhere inside the method name, it is **blocked**.

If any method in the request is blocked:

- The proxy does **not** call the upstream.
- It returns **HTTP 403** with a JSON error:

```json
{
  "error": "forbidden",
  "message": "This MCP proxy is configured as read-only.",
  "details": "Method \"X\" appears mutating and is blocked by read-only pattern.",
  "offendingMethod": "X"
}
```

#### Configuration

In `server.js`, the MCP read-only config is centralized:

```js
const CONFIG = {
  // ...
  mcp: {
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
    deniedMethodPrefixes: ['create', 'update', 'delete', 'write', 'set', 'patch'],
    deniedMethodPattern: /(create|update|delete|write|set|patch|insert|remove|destroy)/i
  }
};
```

You can adjust `allowedMethods`, `deniedMethodPrefixes`, and `deniedMethodPattern` to better match the MCP method naming used by your WordPress adapter.

---

### Streaming / HTTP Transport Assumptions

This proxy is built around the following **conservative assumptions** about HTTP streamable MCP:

- MCP transport is **HTTP-based**, using standard methods such as `POST`, and sometimes `GET`.
- Payloads are typically **JSON** (e.g., JSON-RPC 2.0 with `method`, `params`, `id`).
- Responses may be:
  - Regular JSON responses (non-streaming), or
  - **Streamed** over HTTP (chunked transfer encoding) for incremental output.
- The upstream WordPress MCP adapter:
  - Accepts requests at a fixed URL (`WP_API_URL`).
  - Uses streaming for long-running tool calls.
  - Is agnostic of the specific path the client used (`/mcp/public`, `/mcp/secure`); the proxy always calls the same upstream URL.
- The proxy:
  - Reads the entire **request body** into memory (for method inspection), then forwards it.
  - Uses Node 18+ **native `fetch`** to call the upstream.
  - Forwards response status and most headers, except hop-by-hop headers.
  - Converts the upstream `ReadableStream` into a Node stream and pipes it directly to the client, preserving streaming behavior as much as possible.

Limitations of these assumptions:

- Very large request bodies are fully buffered in memory (no streaming request body to upstream).
- Non-JSON bodies cannot be introspected for mutating operations.
- If the upstream deviates significantly from JSON/JSON-RPC conventions, the read-only guard may not be perfect (either too strict or too lax).

---

### Local Setup Instructions

1. **Install dependencies**

   ```bash
   npm install
   ```

3. **Create a `.env` file**

   Copy `.env.example` to `.env` and fill in your values:

   ```bash
   cp .env.example .env
   ```

   Edit `.env`:

   ```bash
   WP_API_URL=https://dev.iabtechlab.com/wp-json/mcp/mcp-adapter-default-server
   BASIC_AUTH_USERNAME=<your-upstream-username>
   BASIC_AUTH_PASSWORD=<your-upstream-password>
   MCP_PROXY_BEARER_TOKEN=<your-secure-bearer-token>
   PORT=3000
   REQUEST_TIMEOUT_MS=60000
   ```

4. **Run the server (development)**

   With automatic reloads (requires `nodemon` which is already a dev dependency):

   ```bash
   npm run dev
   ```

5. **Run the server (production style)**

   ```bash
   npm start
   ```

6. **Test health**

   ```bash
   curl http://localhost:3000/health
   ```

7. **Test public MCP endpoint**

   ```bash
   curl -X POST http://localhost:3000/mcp/public \
     -H 'Content-Type: application/json' \
     -d '{"jsonrpc":"2.0","id":"1","method":"tools.list","params":{}}'
   ```

8. **Test secure MCP endpoint**

   ```bash
   curl -X POST http://localhost:3000/mcp/secure \
     -H "Authorization: Bearer ${MCP_PROXY_BEARER_TOKEN}" \
     -H 'Content-Type: application/json' \
     -d '{"jsonrpc":"2.0","id":"1","method":"tools.list","params":{}}'
   ```

---

### Railway Deployment

Deploy this repo as a **separate standalone Railway service** – no subdirectory, no monorepo.

#### 1. Create a new Railway project

- Go to the Railway dashboard.
- Deploy from GitHub repo – push this standalone repo and connect it.
- Configure the service’s **root directory** to `.` (project root) – this is a standalone project.

#### 2. Configure environment variables

In your Railway project settings, set the following environment variables:

- `PORT` – Railway sets this automatically in most cases, but you can also set it explicitly.
- `WP_API_URL` – your upstream WordPress MCP adapter URL (defaults to IAB Tech Lab dev endpoint).
- `BASIC_AUTH_USERNAME` – upstream username.
- `BASIC_AUTH_PASSWORD` – upstream password.
- `MCP_PROXY_BEARER_TOKEN` – the Bearer token required for `/mcp/secure`.
- `REQUEST_TIMEOUT_MS` – request timeout in milliseconds (e.g., `60000`).

#### 3. Configure build and start commands

Railway usually auto-detects:

- **Build**: `npm install`
- **Start**: `npm start`

If needed, set them manually in the Railway project settings.

#### 4. Deploy

- Push your code to the configured Git branch.
- Railway will build and deploy automatically.
- Once deployed, the service URL will look like:

  ```text
  https://<your-railway-subdomain>.up.railway.app
  ```

- Your MCP endpoints will be:

  - Public: `https://<your-railway-subdomain>.up.railway.app/mcp/public`
  - Secure: `https://<your-railway-subdomain>.up.railway.app/mcp/secure`

---

### Docker Usage

You can run the proxy as a container locally or in any container environment.

#### Build the image

```bash
# From the project root (standalone repo)
docker build -t mcp-web-proxy .
```

#### Run with environment variables

```bash
docker run --rm -p 3000:3000 \
  -e PORT=3000 \
  -e WP_API_URL=https://dev.iabtechlab.com/wp-json/mcp/mcp-adapter-default-server \
  -e BASIC_AUTH_USERNAME=<your-upstream-username> \
  -e BASIC_AUTH_PASSWORD=<your-upstream-password> \
  -e MCP_PROXY_BEARER_TOKEN=<your-secure-bearer-token> \
  -e REQUEST_TIMEOUT_MS=60000 \
  mcp-web-proxy
```

You can also use a `.env` file with `--env-file` if desired:

```bash
docker run --rm -p 3000:3000 --env-file .env mcp-web-proxy
```

---

### Testing with MCP Inspector and Other MCP Tools

#### MCP Inspector (or similar HTTP streamable MCP client)

1. **Public endpoint configuration**

   - **MCP server URL**:
     - `http://localhost:3000/mcp/public` (local)
     - or your Railway URL: `https://<your-railway-subdomain>.up.railway.app/mcp/public`
   - No authentication needed for the client → the proxy handles Basic Auth to WordPress.

2. **Secure endpoint configuration**

   - **MCP server URL**:
     - `http://localhost:3000/mcp/secure` (local)
     - or your Railway URL: `https://<your-railway-subdomain>.up.railway.app/mcp/secure`
   - **HTTP header**:
     - `Authorization: Bearer <your-configured-token>`

3. **Expected behavior**

   - When making a read-oriented request (e.g., listing tools or prompts), the proxy:
     - Accepts the request (assuming method passes the read-only guard).
     - Adds Basic Auth and forwards to the WordPress MCP adapter.
     - Streams the upstream response back to the inspector.
   - When making a request that appears mutating:
     - The proxy returns `403` with a JSON error before contacting the upstream.

#### Simple manual streaming tests

You can also use `curl` to test streaming behavior by calling tools that are known to produce incremental output from the upstream (if available). The proxy will pass through chunked HTTP responses and headers where appropriate.

---

### Limitations and Future Improvements

- **Request body streaming**:
  - The proxy reads the entire request body into memory, then forwards it.
  - For very large requests, this may be suboptimal. A future improvement could:
    - Implement a more advanced read-only guard that operates on a streaming parser, or
    - Provide an opt-out for the guard and enable true streaming for trusted callers.

- **Method classification**:
  - The read-only guard is heuristic-based.
  - It may:
    - Block safe methods that contain mutating-like words.
    - Allow methods that are actually mutating but have neutral names.
  - You can refine the allowlist/denylist as you learn your adapter’s method taxonomy.

- **Error mapping**:
  - Upstream errors are largely passed through as-is (status + body where possible).
  - The proxy itself returns JSON errors for local failures (timeouts, bad request, auth errors) but does not attempt to wrap or normalize upstream error payloads.

- **No advanced features (by design)**:
  - No RBAC, OAuth, database, Redis, metrics, tracing, caching, or rate limits are implemented.
  - These can be layered on later if needed.

---

### Summary

This project provides a **practical, production-style but simple** MCP proxy:

- **Two public endpoints** (`/mcp/public`, `/mcp/secure`) in front of a single **WordPress MCP adapter**.
- **Basic Auth** to the upstream is always applied.
- **Bearer auth** is required only on `/mcp/secure`.
- **HTTP streamable MCP** responses are passed through as streaming data.
- A configurable **read-only safeguard** prevents obviously mutating MCP methods while allowing typical discovery/read operations.

This is a standalone project. Install dependencies, set environment variables in `.env`, and run or deploy the proxy independently.


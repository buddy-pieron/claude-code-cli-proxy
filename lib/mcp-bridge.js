/**
 * MCP Loopback HTTP Server Bridge
 *
 * Creates a per-request MCP HTTP server on 127.0.0.1 (auto-assigned port) that
 * implements the JSON-RPC 2.0 MCP protocol. Claude CLI connects to this server
 * via --mcp-config to discover and call tools.
 *
 * Implements three JSON-RPC methods at POST /mcp:
 *   - "initialize"   -> returns server capabilities
 *   - "tools/list"   -> returns tool schemas (Anthropic format -> MCP inputSchema)
 *   - "tools/call"   -> dispatches to tool executors
 *
 * Tool name namespace mapping:
 *   The MCP config names this server 'hermes'. Claude CLI automatically
 *   namespaces tools as mcp__hermes__{toolName} when presenting them to
 *   the model. Within the MCP protocol itself, tools use PLAIN names:
 *   - tools/list returns plain names: 'exec', 'read_file', etc.
 *   - tools/call receives plain names from Claude CLI
 *   - stripNamespacePrefix() defensively handles the prefixed form too
 *
 * Lifecycle management:
 *   - Each incoming API request with tools creates one bridge instance
 *   - Bridges are tracked in a global Set for health reporting and shutdown cleanup
 *   - A safety timeout force-closes bridges that outlive REQUEST_TIMEOUT_MS + 30s
 *   - On proxy shutdown (SIGTERM/SIGINT), all active bridges are closed
 *   - cleanup() is idempotent — safe to call multiple times
 *
 * Authentication via a random bearer token generated per bridge instance.
 * Listens only on 127.0.0.1. Request body limited to 1MB.
 *
 * Usage:
 *   const bridge = await createMcpBridge(tools, executor, { safetyTimeoutMs: 150000 });
 *   // bridge.port, bridge.token, bridge.server, bridge.cleanup()
 */

import http from 'http';
import crypto from 'crypto';

// ─── Active bridge tracking ─────────────────────────────────────────────────

/**
 * Global set of all currently-active MCP bridge instances.
 * Used for health reporting and graceful shutdown cleanup.
 * Each entry is { cleanup: () => Promise, createdAt: number }.
 * @type {Set<{ cleanup: function, createdAt: number }>}
 */
const activeBridges = new Set();

/**
 * Returns the count of currently active MCP bridges.
 * Used by the /health endpoint.
 */
export function getActiveBridgeCount() {
  return activeBridges.size;
}

/**
 * Close all active MCP bridges. Called during proxy shutdown.
 * Returns a promise that resolves when all bridges are closed (or after 5s timeout).
 */
export async function closeAllBridges() {
  const bridges = [...activeBridges];
  if (bridges.length === 0) return;

  const closePromises = bridges.map((entry) => {
    try {
      return entry.cleanup();
    } catch {
      // cleanup is best-effort during shutdown
      return Promise.resolve();
    }
  });

  // Wait up to 5 seconds for all bridges to close
  await Promise.race([
    Promise.allSettled(closePromises),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
}

// ─── Constants ───────────────────────────────────────────────────────────────

const MAX_BODY_BYTES = 1 * 1024 * 1024; // 1MB request body limit
const MCP_SERVER_NAME = 'hermes';
const MCP_SERVER_VERSION = '1.0.0';
const MCP_PROTOCOL_VERSION = '2024-11-05';

// Claude CLI namespaces MCP tools as mcp__{serverName}__{toolName}.
// With server name 'hermes', tools get prefixed as 'mcp__hermes__exec', etc.
const MCP_NAMESPACE_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

// ─── Tool name namespace mapping ────────────────────────────────────────────
//
// Claude CLI automatically namespaces MCP tools based on the server name.
// With server name 'hermes' in the MCP config, a tool named 'exec' becomes
// 'mcp__hermes__exec' when the model sees it.
//
// In the MCP protocol, tools/list returns PLAIN names (e.g. 'exec') and
// Claude CLI adds the prefix. When the model calls a tool, Claude CLI sends
// the PLAIN name in the JSON-RPC tools/call request, since it knows which
// MCP server to route the call to.
//
// As a defensive measure, stripNamespacePrefix() also handles the case where
// the full namespaced name is sent (e.g. 'mcp__hermes__exec' -> 'exec').

/**
 * Strip the MCP namespace prefix from a tool name, if present.
 *
 * Claude CLI is expected to send plain names in tools/call (e.g. 'exec'),
 * since the MCP protocol operates within the server's namespace. But if
 * the prefixed name 'mcp__hermes__exec' is received, we strip it.
 *
 * @param {string} name - Tool name, possibly with namespace prefix
 * @returns {string} Plain tool name without prefix
 */
export function stripNamespacePrefix(name) {
  if (typeof name !== 'string') return '';
  if (name.startsWith(MCP_NAMESPACE_PREFIX)) {
    return name.slice(MCP_NAMESPACE_PREFIX.length);
  }
  return name;
}

// ─── Tool schema conversion ─────────────────────────────────────────────────

/**
 * Convert an Anthropic tool definition to an MCP tool schema.
 *
 * Anthropic format:
 *   { name: string, description: string, input_schema: { type: 'object', properties: {...}, required: [...] } }
 *
 * MCP format:
 *   { name: string, description: string, inputSchema: { type: 'object', properties: {...}, required: [...] } }
 *
 * The schemas are nearly identical (both JSON Schema). The only structural
 * difference is the key name: `input_schema` (Anthropic) vs `inputSchema` (MCP).
 *
 * @param {object} anthropicTool - Anthropic tool definition
 * @returns {object} MCP tool schema
 */
function anthropicToolToMcp(anthropicTool) {
  return {
    name: anthropicTool.name,
    description: anthropicTool.description || '',
    inputSchema: anthropicTool.input_schema || { type: 'object', properties: {} },
  };
}

/**
 * Convert an array of Anthropic tool definitions to MCP tool schemas.
 *
 * @param {Array} tools - Anthropic tools array from request body
 * @returns {Array} MCP tool schemas
 */
function convertToolsToMcp(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map(anthropicToolToMcp);
}

// ─── JSON-RPC helpers ────────────────────────────────────────────────────────

/**
 * Build a JSON-RPC 2.0 success response.
 */
function jsonRpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    result,
  };
}

/**
 * Build a JSON-RPC 2.0 error response.
 */
function jsonRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: err,
  };
}

// Standard JSON-RPC error codes
const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;
// const RPC_INTERNAL_ERROR = -32603;  // reserved for future use

// ─── Request body reader ─────────────────────────────────────────────────────

/**
 * Read and parse a JSON request body with size limit.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<object>} parsed JSON body
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body exceeds 1MB limit'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON in request body'));
      }
    });

    req.on('error', reject);
  });
}

// ─── JSON-RPC method handlers ────────────────────────────────────────────────

/**
 * Handle the "initialize" JSON-RPC method.
 * Returns server info and capabilities per the MCP protocol.
 */
function handleInitialize(id) {
  return jsonRpcResult(id, {
    protocolVersion: MCP_PROTOCOL_VERSION,
    serverInfo: {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    capabilities: {
      tools: {},
    },
  });
}

/**
 * Handle the "tools/list" JSON-RPC method.
 * Returns the tool schemas in MCP format with PLAIN names.
 *
 * Name mapping: This server returns plain names (e.g. 'exec', 'read_file').
 * Claude CLI automatically namespaces them as 'mcp__hermes__exec' etc.
 * based on the server name 'hermes' in the MCP config JSON. The model
 * then sees 'mcp__hermes__exec' in its tool list, and when it calls a
 * tool, Claude CLI routes it back to this server using the plain name.
 *
 * @param {number|string} id - JSON-RPC request id
 * @param {Array} mcpTools - Pre-converted MCP tool schemas with plain names
 * @returns {object} JSON-RPC response
 */
function handleToolsList(id, mcpTools) {
  return jsonRpcResult(id, {
    tools: mcpTools,
  });
}

/**
 * Handle the "tools/call" JSON-RPC method.
 * Looks up the tool by name and dispatches to the executor.
 *
 * Tool name mapping (critical detail):
 *   - tools/list returns PLAIN names (e.g. 'exec', 'read_file')
 *   - Claude CLI adds the prefix 'mcp__hermes__' when showing tools to the model
 *   - Claude CLI sends PLAIN names in tools/call, because MCP operates within
 *     the server's own namespace
 *   - As a defensive measure, we also strip the 'mcp__hermes__' prefix if it
 *     is present (e.g. if a future Claude CLI version changes behavior)
 *
 * @param {number|string} id - JSON-RPC request id
 * @param {object} params - { name: string, arguments: object }
 * @param {Map<string, object>} toolMap - Map of plain tool name -> Anthropic tool definition
 * @param {function} executor - async (name, args) => { content: [{type, text}], isError: boolean }
 * @returns {Promise<object>} JSON-RPC response
 */
async function handleToolsCall(id, params, toolMap, executor) {
  const rawName = params?.name;
  const toolArgs = params?.arguments || {};

  if (!rawName) {
    return jsonRpcError(id, RPC_INVALID_PARAMS, 'Missing required parameter: name');
  }

  // Strip the mcp__hermes__ prefix if present. Claude CLI normally sends
  // plain names within the MCP protocol, but we handle both cases defensively.
  const toolName = stripNamespacePrefix(rawName);

  // Verify the tool exists in our registered set
  if (!toolMap.has(toolName)) {
    return jsonRpcError(id, RPC_INVALID_PARAMS, `Unknown tool: ${toolName}${rawName !== toolName ? ` (received as: ${rawName})` : ''}`);
  }

  try {
    const result = await executor(toolName, toolArgs);

    // Normalize the result to MCP format
    // MCP expects: { content: [{type: 'text', text: '...'}], isError?: boolean }
    const content = Array.isArray(result?.content)
      ? result.content
      : [{ type: 'text', text: String(result?.content ?? result?.text ?? '') }];

    return jsonRpcResult(id, {
      content,
      isError: result?.isError === true,
    });
  } catch (err) {
    // Tool execution error -- return as a tool error, not a JSON-RPC error.
    // This way the model sees the error message and can react to it.
    return jsonRpcResult(id, {
      content: [{ type: 'text', text: `Tool execution error: ${err.message}` }],
      isError: true,
    });
  }
}

// ─── Single JSON-RPC message dispatch ────────────────────────────────────────

/**
 * Dispatch a single JSON-RPC request to the appropriate handler.
 *
 * @param {object} msg - Parsed JSON-RPC request
 * @param {Array} mcpTools - Pre-converted MCP tool schemas
 * @param {Map<string, object>} toolMap - Tool name -> definition map
 * @param {function} executor - Tool executor function
 * @returns {Promise<object|null>} JSON-RPC response, or null for notifications
 */
async function dispatchRpcMessage(msg, mcpTools, toolMap, executor) {
  // Validate JSON-RPC structure
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    return jsonRpcError(msg?.id ?? null, RPC_INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request');
  }

  const { id, method, params } = msg;

  // Notifications (no id) -- we acknowledge but do not respond
  // Common MCP notifications: "notifications/initialized", "notifications/cancelled"
  if (id === undefined || id === null) {
    // For notifications, no response is sent per JSON-RPC spec
    return null;
  }

  switch (method) {
    case 'initialize':
      return handleInitialize(id);

    case 'tools/list':
      return handleToolsList(id, mcpTools);

    case 'tools/call':
      return await handleToolsCall(id, params, toolMap, executor);

    // MCP lifecycle methods we accept but don't need to do anything special for
    case 'notifications/initialized':
      return jsonRpcResult(id, {});

    default:
      return jsonRpcError(id, RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

// ─── HTTP request handler ────────────────────────────────────────────────────

/**
 * Create the HTTP request handler for the MCP loopback server.
 *
 * @param {string} token - Expected bearer token
 * @param {Array} mcpTools - Pre-converted MCP tool schemas
 * @param {Map<string, object>} toolMap - Tool name -> definition map
 * @param {function} executor - Tool executor function
 * @returns {function} HTTP request handler (req, res) => void
 */
function createRequestHandler(token, mcpTools, toolMap, executor) {
  return async (req, res) => {
    // Only accept POST /mcp
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found. Use POST /mcp' }));
      return;
    }

    // Validate bearer token
    const authHeader = req.headers['authorization'] || '';
    const expectedAuth = `Bearer ${token}`;
    if (authHeader !== expectedAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    // Read and parse request body
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const response = jsonRpcError(null, RPC_PARSE_ERROR, err.message);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
      return;
    }

    // Handle batch requests (array of JSON-RPC messages)
    if (Array.isArray(body)) {
      if (body.length === 0) {
        const response = jsonRpcError(null, RPC_INVALID_REQUEST, 'Empty batch request');
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(response));
        return;
      }

      const results = [];
      for (const msg of body) {
        const result = await dispatchRpcMessage(msg, mcpTools, toolMap, executor);
        if (result !== null) {
          results.push(result);
        }
      }

      // If all messages were notifications (no responses), return 204
      if (results.length === 0) {
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(results));
      return;
    }

    // Single JSON-RPC request
    const result = await dispatchRpcMessage(body, mcpTools, toolMap, executor);

    if (result === null) {
      // Notification -- no response body per JSON-RPC spec
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  };
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Create an MCP loopback HTTP bridge for a set of tools.
 *
 * Starts an HTTP server on 127.0.0.1:0 (random port) that implements the
 * MCP JSON-RPC protocol. Claude CLI connects to this server to discover
 * and call tools.
 *
 * The bridge is tracked in a global Set for health reporting and shutdown cleanup.
 * A safety timeout will force-close the bridge if it outlives the expected lifetime.
 * cleanup() is idempotent and safe to call multiple times.
 *
 * @param {Array} tools - Anthropic tools array from request body.
 *   Each tool: { name: string, description?: string, input_schema: object }
 * @param {function} executor - Tool executor: async (name, args) => { content: [{type, text}], isError: boolean }
 *   If not provided, all tools/call requests will return "no executor" errors.
 * @param {object} [options]
 * @param {number} [options.safetyTimeoutMs=150000] - Max bridge lifetime before force-close (default: 150s)
 * @returns {Promise<{ port: number, token: string, server: http.Server, cleanup: function }>}
 */
export async function createMcpBridge(tools, executor, options = {}) {
  const safetyTimeoutMs = options.safetyTimeoutMs || 150000;

  // Generate a random bearer token for this bridge instance
  const token = crypto.randomBytes(32).toString('hex');

  // Convert Anthropic tool schemas to MCP format
  const mcpTools = convertToolsToMcp(tools || []);

  // Build a lookup map for tool validation
  const toolMap = new Map();
  for (const tool of (tools || [])) {
    toolMap.set(tool.name, tool);
  }

  // Default executor that returns an error for all calls
  const resolvedExecutor = executor || (async (name) => ({
    content: [{ type: 'text', text: `Tool "${name}" has no executor configured` }],
    isError: true,
  }));

  // Create the HTTP server
  const handler = createRequestHandler(token, mcpTools, toolMap, resolvedExecutor);
  const server = http.createServer(handler);

  // Handle server-level errors
  server.on('error', (err) => {
    // Log but don't crash -- the caller will see the error when they try to use the bridge
    console.error(`[MCP Bridge] Server error: ${err.message}`);
  });

  // Start listening on loopback with auto-assigned port
  const port = await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        resolve(addr.port);
      } else {
        reject(new Error('Failed to get server address'));
      }
    });
    server.on('error', reject);
  });

  // ─── Lifecycle tracking ──────────────────────────────────────────────────

  let cleaned = false;

  function cleanup() {
    if (cleaned) return Promise.resolve();
    cleaned = true;

    // Clear safety timer
    if (safetyTimer) {
      clearTimeout(safetyTimer);
    }

    // Remove from global tracking
    activeBridges.delete(trackingEntry);

    // Close the HTTP server and all active connections
    return new Promise((resolve) => {
      // Force-close all active connections (Node 18.2+)
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }

      server.close(() => {
        resolve();
      });

      // If server.close() hangs, resolve after 2s anyway
      const fallback = setTimeout(resolve, 2000);
      if (fallback.unref) fallback.unref();
    });
  }

  // Tracking entry for the global Set
  const trackingEntry = { cleanup, createdAt: Date.now() };

  // Register in global tracking set
  activeBridges.add(trackingEntry);

  // Safety timeout: force-close if bridge outlives expected lifetime.
  // This catches cases where cleanup is not called due to bugs or unhandled errors.
  const safetyTimer = setTimeout(() => {
    if (!cleaned) {
      console.error(`[MCP Bridge] Safety timeout after ${safetyTimeoutMs}ms — force-closing bridge on port ${port}`);
      cleanup();
    }
  }, safetyTimeoutMs);

  // Prevent safety timer from keeping the process alive during shutdown
  if (safetyTimer.unref) {
    safetyTimer.unref();
  }

  // Prevent the MCP server from keeping the process alive during shutdown
  server.unref();

  return {
    port,
    token,
    server,
    cleanup,
  };
}

// ─── Exported constants (for testing and external use) ──────────────────────

export { MCP_SERVER_NAME, MCP_NAMESPACE_PREFIX };

/**
 * Claude CLI Proxy Server
 *
 * Translates Anthropic Messages API (POST /v1/messages) into `claude -p` subprocess calls.
 * Returns responses in Anthropic Messages API format — transparent to OpenClaw and other clients.
 *
 * Usage:
 *   PORT=8082 node server.js
 */

import http from 'http';
import {
  getVersion,
  runNonStreaming,
  runStreaming,
  runNonStreamingWithMcp,
  runStreamingWithMcp,
  ClaudeError,
  ClaudeNotFoundError,
  ClaudeAuthError,
  ClaudeRateLimitError,
  ClaudeOverloadedError,
} from './lib/claude.js';

import {
  translateRequest,
  cliJsonToMessagesResponse,
  buildErrorResponse,
  StreamTranslator,
  generateMessageId,
} from './lib/translate.js';

import {
  isAvailable as oauthIsAvailable,
  forwardRequest as oauthForwardRequest,
  forwardStreamingRequest as oauthForwardStreamingRequest,
  getTokenInfo as oauthGetTokenInfo,
} from './lib/oauth-proxy.js';

import { openMetrics } from './lib/metrics.js';
import { createMcpBridge, getActiveBridgeCount, closeAllBridges } from './lib/mcp-bridge.js';
import { writeMcpConfig } from './lib/mcp-config.js';
import { BUILTIN_TOOLS, resolveExecutor } from './lib/tool-executors.js';

// ─── Config ───────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '8082');
const HOST = process.env.HOST || '127.0.0.1';
const metrics = await openMetrics(process.env, HOST, PORT);
const REQUEST_TIMEOUT_MS = parseInt(process.env.REQUEST_TIMEOUT_MS || '120000');
const LOG_LEVEL = process.env.LOG_LEVEL || 'info'; // 'debug' | 'info' | 'warn' | 'error'
const FORCE_CLI = process.env.FORCE_CLI === '1';   // Set FORCE_CLI=1 to disable direct mode
const MCP_TOOLS = (process.env.MCP_TOOLS ?? '1') !== '0'; // Set MCP_TOOLS=0 to disable MCP bridge
const TOOL_BLOCKLIST = (process.env.TOOL_BLOCKLIST || '').split(',').map(s => s.trim()).filter(Boolean);

// ─── Logging ──────────────────────────────────────────────────────────────────

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLevel = LEVELS[LOG_LEVEL] ?? 1;

function log(level, ...args) {
  if ((LEVELS[level] ?? 0) >= currentLevel) {
    const ts = new Date().toISOString();
    console[level === 'error' ? 'error' : 'log'](`[${ts}] [${level.toUpperCase()}]`, ...args);
  }
}

// ─── Request body parser ──────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(Object.assign(new Error('Invalid JSON body'), { httpStatus: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// ─── Response helpers ─────────────────────────────────────────────────────────

function sendJson(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
    'X-Proxy': 'claude-cli-proxy',
  });
  res.end(json);
}

function sendError(res, err) {
  const status = err.httpStatus || 500;
  const type = err.anthropicType || 'api_error';
  log('error', `[${status}] ${err.name || 'Error'}: ${err.message}`);
  sendJson(res, status, buildErrorResponse(type, err.message, status));
}

function startSSE(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Proxy': 'claude-cli-proxy',
    'Transfer-Encoding': 'chunked',
  });
}

// ─── Route handlers ───────────────────────────────────────────────────────────

async function handleHealth(req, res) {
  const directAvailable = !FORCE_CLI && oauthIsAvailable();
  const mode = directAvailable ? 'direct' : 'cli';
  const tokenInfo = directAvailable ? oauthGetTokenInfo() : null;

  try {
    const version = await getVersion();
    sendJson(res, 200, {
      status: 'ok',
      proxy: 'claude-cli-proxy',
      version: '2.0.0',
      mode,
      direct_api: directAvailable,
      cli_fallback: true,
      mcp_bridge: MCP_TOOLS,
      active_mcp_bridges: getActiveBridgeCount(),
      claude_version: version,
      token: tokenInfo,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    // CLI not found — but direct mode may still work
    if (directAvailable) {
      sendJson(res, 200, {
        status: 'ok',
        proxy: 'claude-cli-proxy',
        version: '2.0.0',
        mode: 'direct',
        direct_api: true,
        cli_fallback: false,
        mcp_bridge: MCP_TOOLS,
        active_mcp_bridges: getActiveBridgeCount(),
        cli_error: err.message,
        token: tokenInfo,
        timestamp: new Date().toISOString(),
      });
    } else if (err instanceof ClaudeNotFoundError) {
      sendJson(res, 503, {
        status: 'degraded',
        proxy: 'claude-cli-proxy',
        mode: 'none',
        direct_api: false,
        cli_fallback: false,
        error: 'claude_cli_not_found',
        message: err.message,
        install_hint: 'npm install -g @anthropic-ai/claude-code && claude auth login',
      });
    } else {
      sendJson(res, 503, {
        status: 'degraded',
        mode: 'none',
        direct_api: false,
        error: err.message,
      });
    }
  }
}

async function handleMessages(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return sendError(res, err);
  }

  if (res.sample) res.sample.model = body?.model;
  log('debug', 'POST /v1/messages', {
    model: body.model,
    stream: body.stream,
    messages: body.messages?.length,
    hasSystem: !!body.system,
    hasTools: !!(body.tools?.length),
  });

  // Try direct API mode first (full tool_use support)
  const useDirectMode = !FORCE_CLI && oauthIsAvailable();

  if (useDirectMode) {
    return handleDirectMessages(req, res, body);
  }

  // Fall back to CLI mode
  if (body.tools?.length && MCP_TOOLS) {
    return handleCliMessagesWithTools(req, res, body);
  }

  if (body.tools?.length) {
    log('warn', `[CLI] Tool use requested (${body.tools.length} tools) — MCP_TOOLS disabled; request will proceed as text-only.`);
  }

  const { prompt, systemPrompt, model, stream } = translateRequest(body);

  if (!prompt) {
    return sendError(res, Object.assign(
      new Error('No user messages found in request body'),
      { httpStatus: 400, anthropicType: 'invalid_request_error' }
    ));
  }

  log('debug', '[CLI] Translated prompt (first 200 chars):', prompt.slice(0, 200));

  if (stream) {
    return handleStreamingMessages(req, res, { prompt, systemPrompt, model, body });
  } else {
    return handleNonStreamingMessages(res, { prompt, systemPrompt, model, body });
  }
}

// ─── Direct API mode handlers ────────────────────────────────────────────────

async function handleDirectMessages(req, res, body) {
  const stream = body.stream === true;
  const model = body.model || 'default';

  if (stream) {
    log('info', `[DIRECT] streaming | model=${model} | tools=${body.tools?.length || 0}`);
    try {
      await oauthForwardStreamingRequest(body, res);
      log('info', `[DIRECT] streaming complete | model=${model}`);
    } catch (err) {
      if (res.sample) res.sample.failed = true;
      log('error', `[DIRECT] streaming error: ${err.message}`);
      // If headers not yet sent, send a proper error response
      if (!res.headersSent) {
        sendError(res, err);
      } else {
        res.end();
      }
    }
  } else {
    log('info', `[DIRECT] non-streaming | model=${model} | tools=${body.tools?.length || 0}`);
    try {
      const result = await oauthForwardRequest(body);

      // Pass through Anthropic headers
      const responseHeaders = {
        'Content-Type': 'application/json',
        'X-Proxy': 'claude-cli-proxy',
        'X-Proxy-Mode': 'direct',
      };
      for (const [key, value] of Object.entries(result.headers || {})) {
        responseHeaders[key] = value;
      }

      if (res.sample) res.sample.usage = result.body?.usage;
      const json = JSON.stringify(result.body);
      responseHeaders['Content-Length'] = Buffer.byteLength(json);
      res.writeHead(result.status, responseHeaders);
      res.end(json);

      if (result.status === 200) {
        const usage = result.body?.usage;
        log('info', `[DIRECT] [${result.status}] non-streaming | model=${model} | input=${usage?.input_tokens || '?'} output=${usage?.output_tokens || '?'}`);
      } else {
        log('warn', `[DIRECT] [${result.status}] non-streaming error | model=${model}`);
      }
    } catch (err) {
      log('error', `[DIRECT] non-streaming error: ${err.message}`);
      sendError(res, err);
    }
  }
}

async function handleNonStreamingMessages(res, { prompt, systemPrompt, model, body }) {
  try {
    const cliResult = await runNonStreaming({
      prompt,
      systemPrompt,
      model,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });

    log('debug', '[CLI] result type:', cliResult.type, 'is_error:', cliResult.is_error);

    if (res.sample) res.sample.usage = cliResult.usage;
    if (cliResult.is_error) {
      const errText = (cliResult.result || cliResult.error || '').toLowerCase();
      log('warn', '[CLI] returned is_error=true:', cliResult.result || cliResult.error);

      // Map known CLI error patterns to proper HTTP error responses
      if (errText.includes('not logged in') || errText.includes('login') || errText.includes('auth')) {
        return sendError(res, new ClaudeAuthError(
          'Claude CLI authentication required. Run: claude auth login'
        ));
      }
      if (errText.includes('rate limit') || errText.includes('too many requests')) {
        return sendError(res, new ClaudeRateLimitError('Claude CLI rate limit exceeded'));
      }
      if (errText.includes('overloaded')) {
        return sendError(res, new ClaudeOverloadedError('Claude API overloaded'));
      }
    }

    const response = cliJsonToMessagesResponse(cliResult, model);
    log('info', `[CLI] [200] non-streaming | model=${model || 'default'} | output_tokens=${response.usage.output_tokens}`);
    sendJson(res, 200, response);
  } catch (err) {
    sendError(res, err instanceof ClaudeError ? err : Object.assign(err, { httpStatus: 500 }));
  }
}

function handleStreamingMessages(req, res, { prompt, systemPrompt, model, body }) {
  startSSE(res);

  const messageId = generateMessageId();
  const translator = new StreamTranslator(model, messageId);

  // Emit preamble
  for (const chunk of translator.start()) {
    res.write(chunk);
  }

  let errored = false;

  const cancel = runStreaming({
    prompt,
    systemPrompt,
    model,
    timeoutMs: REQUEST_TIMEOUT_MS,

    onEvent(cliEvent) {
      if (res.sample && cliEvent.type === 'result') res.sample.usage = cliEvent.usage;
      if (errored) return;

      // Check for authentication error in assistant event (error field)
      if (cliEvent.type === 'assistant' && cliEvent.error === 'authentication_failed') {
        if (res.sample) res.sample.failed = true;
        errored = true;
        for (const chunk of translator.errorEvent(
          'authentication_error',
          'Claude CLI authentication required. Run: claude auth login'
        )) {
          res.write(chunk);
        }
        res.end();
        return;
      }

      // Check for error in the result event (e.g. auth errors reported as is_error:true)
      if (cliEvent.type === 'result' && cliEvent.is_error) {
        const errText = (cliEvent.result || cliEvent.error || '').toLowerCase();
        let errType = 'api_error';
        let errMsg = cliEvent.result || cliEvent.error || 'Claude CLI error';
        if (errText.includes('not logged in') || errText.includes('login') || errText.includes('auth')) {
          errType = 'authentication_error';
          errMsg = 'Claude CLI authentication required. Run: claude auth login';
        } else if (errText.includes('rate limit')) {
          errType = 'rate_limit_error';
        } else if (errText.includes('overloaded')) {
          errType = 'overloaded_error';
        }
        if (res.sample) res.sample.failed = true;
        errored = true;
        for (const chunk of translator.errorEvent(errType, errMsg)) {
          res.write(chunk);
        }
        res.end();
        return;
      }

      // Emit any deltas from this CLI event
      const chunks = translator.event(cliEvent);
      for (const chunk of chunks) {
        res.write(chunk);
      }
    },

    onEnd(exitCode) {
      if (errored) return;

      if (exitCode !== 0) {
        if (res.sample) res.sample.failed = true;
        log('warn', `[CLI] Claude CLI exited with code ${exitCode} during streaming`);
      }

      // Close the stream with appropriate stop reason
      const stopReason = exitCode === 0 ? 'end_turn' : 'stop_sequence';
      for (const chunk of translator.end(stopReason)) {
        res.write(chunk);
      }
      res.end();

      log('info', `[CLI] [200] streaming complete | model=${model || 'default'} | exit=${exitCode}`);
    },

    onError(err) {
      if (errored) return;
      if (res.sample) res.sample.failed = true;
      errored = true;
      log('error', '[CLI] Streaming error:', err.message);

      const type = err.anthropicType || 'api_error';
      for (const chunk of translator.errorEvent(type, err.message)) {
        res.write(chunk);
      }
      res.end();
    },
  });

  // Handle client disconnect
  req.on?.('close', () => {
    if (!errored) {
      log('debug', '[CLI] Client disconnected — cancelling Claude CLI subprocess');
      cancel();
    }
  });
}

// ─── CLI + MCP tools handler ─────────────────────────────────────────────────

/**
 * Merge Hermes-provided tools with builtin tools.
 *
 * Strategy:
 *   1. Start with all builtins as the base set.
 *   2. For each Hermes tool that matches a builtin by name: use the Hermes-provided
 *      schema (description, input_schema) but keep the local executor.
 *   3. For Hermes tools with no matching builtin: include them in the tool list.
 *      Their executor will return a "tool not implemented" error at call time.
 *   4. Builtins not overridden by request tools are included as-is.
 *
 * Returns the merged Anthropic-format tools array.
 */
function mergeTools(requestTools) {
  const requestByName = new Map();
  for (const tool of requestTools) {
    if (tool.name) requestByName.set(tool.name, tool);
  }

  const builtinNames = new Set(BUILTIN_TOOLS.keys());
  const merged = [];

  // Categorize for logging
  const overridden = [];    // Request tools that override a builtin schema
  const custom = [];        // Request tools with no local executor
  const addedBuiltins = []; // Builtins not overridden by request

  // Pass 1: Process builtins -- check for request overrides
  for (const [name, builtin] of BUILTIN_TOOLS) {
    if (requestByName.has(name)) {
      // Hermes provided a schema for this builtin -- use Hermes schema, local executor still applies
      const hermesDef = requestByName.get(name);
      merged.push({
        name: hermesDef.name,
        description: hermesDef.description ?? builtin.description,
        input_schema: hermesDef.input_schema ?? builtin.input_schema,
      });
      overridden.push(name);
    } else {
      // No override -- use builtin definition as-is
      merged.push({
        name: builtin.name,
        description: builtin.description,
        input_schema: builtin.input_schema,
      });
      addedBuiltins.push(name);
    }
  }

  // Pass 2: Add request tools that are NOT builtins (custom Hermes tools)
  for (const [name, tool] of requestByName) {
    if (!builtinNames.has(name)) {
      merged.push({
        name: tool.name,
        description: tool.description || '',
        input_schema: tool.input_schema || { type: 'object', properties: {} },
      });
      custom.push(name);
    }
  }

  // Build log summary
  const allNames = merged.map(t => t.name).join(', ');
  const parts = [];
  if (overridden.length > 0) parts.push(`${overridden.length} from request`);
  if (addedBuiltins.length > 0) parts.push(`${addedBuiltins.length} builtins`);
  if (custom.length > 0) parts.push(`${custom.length} callback (via Hermes)`);
  log('info', `[MCP] Exposing tools: ${allNames} (${parts.join(', ')})`);

  return merged;
}

/**
 * Create the tool executor function for the MCP bridge.
 * Dispatches tool calls to local executors (builtins) or routes
 * to Hermes via HTTP callback for non-builtin tools.
 */
function createToolExecutor() {
  return async (name, args) => {
    const resolved = resolveExecutor(name);
    if (resolved && resolved.execute) {
      return resolved.execute(args);
    }
    return {
      content: [{ type: 'text', text: `Tool "${name}" has no executor and no callback configured.` }],
      isError: true,
    };
  };
}

/**
 * Handle a CLI-mode request that includes tools.
 * Spins up a per-request MCP loopback server, writes a temp mcp.json config,
 * and spawns claude -p with --mcp-config pointing at it.
 */
async function handleCliMessagesWithTools(req, res, body) {
  const { prompt, systemPrompt, model, stream } = translateRequest(body);

  if (!prompt) {
    return sendError(res, Object.assign(
      new Error('No user messages found in request body'),
      { httpStatus: 400, anthropicType: 'invalid_request_error' }
    ));
  }

  // Merge request tools with builtins
  const mergedTools = mergeTools(body.tools);

  // Create the executor
  const executor = createToolExecutor();

  let bridge = null;
  let mcpConfig = null;
  let cleanedUp = false;

  // cleanupBridge is idempotent — safe to call from finally, disconnect handler,
  // or on error. Cleans up: (1) temp config dir, (2) MCP HTTP server.
  // The MCP bridge also has its own internal safety timeout (REQUEST_TIMEOUT_MS + 30s)
  // as a last-resort guard if this function is never called.
  function cleanupBridge() {
    if (cleanedUp) return;
    cleanedUp = true;
    if (mcpConfig) {
      try { mcpConfig.cleanup(); } catch { /* ignore */ }
      mcpConfig = null;
    }
    if (bridge) {
      try { bridge.cleanup(); } catch { /* ignore */ }
      bridge = null;
    }
  }

  try {
    // 1. Start the MCP loopback server.
    //    The bridge tracks itself in a global Set (inside mcp-bridge.js) for
    //    health reporting via getActiveBridgeCount() and shutdown via closeAllBridges().
    //    The safetyTimeoutMs is REQUEST_TIMEOUT_MS + 30s — if cleanup is never called
    //    (e.g., due to an unhandled error), the bridge force-closes itself.
    bridge = await createMcpBridge(mergedTools, executor, {
      safetyTimeoutMs: REQUEST_TIMEOUT_MS + 30000,
    });

    log('info', `[MCP] Bridge started on 127.0.0.1:${bridge.port} | tools=${mergedTools.length}`);

    // 2. Write the temp MCP config
    mcpConfig = writeMcpConfig(bridge.port, bridge.token);

    log('debug', `[MCP] Config written: ${mcpConfig.configPath}`);

    // 3. Dispatch to streaming or non-streaming handler
    if (stream) {
      await handleStreamingMessagesWithMcp(req, res, {
        prompt, systemPrompt, model, body, mcpConfigPath: mcpConfig.configPath, cleanupBridge,
      });
    } else {
      await handleNonStreamingMessagesWithMcp(res, {
        prompt, systemPrompt, model, body, mcpConfigPath: mcpConfig.configPath,
      });
      cleanupBridge();
    }
  } catch (err) {
    cleanupBridge();
    if (!res.headersSent) {
      sendError(res, err instanceof ClaudeError ? err : Object.assign(err, { httpStatus: 500 }));
    } else {
      res.end();
    }
  }
}

/**
 * Non-streaming CLI request with MCP tools.
 */
async function handleNonStreamingMessagesWithMcp(res, { prompt, systemPrompt, model, body, mcpConfigPath }) {
  const cliResult = await runNonStreamingWithMcp({
    prompt,
    systemPrompt,
    model,
    timeoutMs: REQUEST_TIMEOUT_MS,
    mcpConfigPath,
  });

  log('debug', '[MCP] result type:', cliResult.type, 'is_error:', cliResult.is_error);

  if (res.sample) res.sample.usage = cliResult.usage;
  if (cliResult.is_error) {
    const errText = (cliResult.result || cliResult.error || '').toLowerCase();
    log('warn', '[MCP] returned is_error=true:', cliResult.result || cliResult.error);

    if (errText.includes('not logged in') || errText.includes('login') || errText.includes('auth')) {
      throw new ClaudeAuthError('Claude CLI authentication required. Run: claude auth login');
    }
    if (errText.includes('rate limit') || errText.includes('too many requests')) {
      throw new ClaudeRateLimitError('Claude CLI rate limit exceeded');
    }
    if (errText.includes('overloaded')) {
      throw new ClaudeOverloadedError('Claude API overloaded');
    }
  }

  const response = cliJsonToMessagesResponse(cliResult, model);
  log('info', `[MCP] [200] non-streaming | model=${model || 'default'} | output_tokens=${response.usage.output_tokens}`);
  sendJson(res, 200, response);
}

/**
 * Streaming CLI request with MCP tools.
 * cleanup is called when the stream ends (success, error, or client disconnect).
 */
function handleStreamingMessagesWithMcp(req, res, { prompt, systemPrompt, model, body, mcpConfigPath, cleanupBridge }) {
  return new Promise((resolve) => {
    startSSE(res);

    const messageId = generateMessageId();
    const translator = new StreamTranslator(model, messageId);

    // Emit preamble
    for (const chunk of translator.start()) {
      res.write(chunk);
    }

    let errored = false;
    let finished = false;

    function finish() {
      if (finished) return;
      finished = true;
      cleanupBridge();
      resolve();
    }

    const cancel = runStreamingWithMcp({
      prompt,
      systemPrompt,
      model,
      timeoutMs: REQUEST_TIMEOUT_MS,
      mcpConfigPath,

      onEvent(cliEvent) {
        if (res.sample && cliEvent.type === 'result') res.sample.usage = cliEvent.usage;
        if (errored) return;

        // Check for authentication error in assistant event
        if (cliEvent.type === 'assistant' && cliEvent.error === 'authentication_failed') {
          if (res.sample) res.sample.failed = true;
          errored = true;
          for (const chunk of translator.errorEvent(
            'authentication_error',
            'Claude CLI authentication required. Run: claude auth login'
          )) {
            res.write(chunk);
          }
          res.end();
          finish();
          return;
        }

        // Check for error in the result event
        if (cliEvent.type === 'result' && cliEvent.is_error) {
          const errText = (cliEvent.result || cliEvent.error || '').toLowerCase();
          let errType = 'api_error';
          let errMsg = cliEvent.result || cliEvent.error || 'Claude CLI error';
          if (errText.includes('not logged in') || errText.includes('login') || errText.includes('auth')) {
            errType = 'authentication_error';
            errMsg = 'Claude CLI authentication required. Run: claude auth login';
          } else if (errText.includes('rate limit')) {
            errType = 'rate_limit_error';
          } else if (errText.includes('overloaded')) {
            errType = 'overloaded_error';
          }
          if (res.sample) res.sample.failed = true;
          errored = true;
          for (const chunk of translator.errorEvent(errType, errMsg)) {
            res.write(chunk);
          }
          res.end();
          finish();
          return;
        }

        // Emit any deltas from this CLI event
        const chunks = translator.event(cliEvent);
        for (const chunk of chunks) {
          res.write(chunk);
        }
      },

      onEnd(exitCode) {
        if (errored) { finish(); return; }

        if (exitCode !== 0) {
          if (res.sample) res.sample.failed = true;
          log('warn', `[MCP] Claude CLI exited with code ${exitCode} during streaming`);
        }

        const stopReason = exitCode === 0 ? 'end_turn' : 'stop_sequence';
        for (const chunk of translator.end(stopReason)) {
          res.write(chunk);
        }
        res.end();

        log('info', `[MCP] [200] streaming complete | model=${model || 'default'} | exit=${exitCode}`);
        finish();
      },

      onError(err) {
        if (errored) { finish(); return; }
        if (res.sample) res.sample.failed = true;
        errored = true;
        log('error', '[MCP] Streaming error:', err.message);

        const type = err.anthropicType || 'api_error';
        for (const chunk of translator.errorEvent(type, err.message)) {
          res.write(chunk);
        }
        res.end();
        finish();
      },
    });

    // Handle client disconnect
    req.on?.('close', () => {
      if (!errored && !finished) {
        log('debug', '[MCP] Client disconnected — cancelling Claude CLI subprocess');
        cancel();
        finish();
      }
    });
  });
}

// ─── Router ───────────────────────────────────────────────────────────────────

async function router(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;
  const method = req.method.toUpperCase();

  if (metrics && (path === '/metrics' || path === '/dashboard')) {
    return metrics.serve(req, res, url);
  }

  // CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, anthropic-version',
    });
    return res.end();
  }

  // Health check
  if (path === '/health' && method === 'GET') {
    return handleHealth(req, res);
  }

  // Messages API
  if (path === '/v1/messages' && method === 'POST') {
    metrics?.observe(res);
    return handleMessages(req, res);
  }

  // Models list (stub — helps clients that auto-discover models)
  if (path === '/v1/models' && method === 'GET') {
    return sendJson(res, 200, {
      object: 'list',
      data: [
        { id: 'claude-opus-4-8',    object: 'model', owned_by: 'anthropic' },
        { id: 'claude-sonnet-4-5',  object: 'model', owned_by: 'anthropic' },
        { id: 'claude-haiku-3-5',   object: 'model', owned_by: 'anthropic' },
        { id: 'claude-opus-4',      object: 'model', owned_by: 'anthropic' },
        { id: 'claude-sonnet-4',    object: 'model', owned_by: 'anthropic' },
        { id: 'claude-haiku-3',     object: 'model', owned_by: 'anthropic' },
      ],
    });
  }

  // 404
  sendJson(res, 404, buildErrorResponse('not_found', `Route not found: ${method} ${path}`));
}

// ─── Server startup ───────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  router(req, res).catch((err) => {
    log('error', 'Unhandled router error:', err);
    try {
      sendError(res, err);
    } catch { /* response already sent */ }
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log('error', `Port ${PORT} is already in use. Is another instance running?`);
    process.exit(1);
  }
  log('error', 'Server error:', err);
});

// Startup
(async () => {
  log('info', `Starting claude-cli-proxy on ${HOST}:${PORT}...`);

  // Check direct API mode
  const directAvailable = !FORCE_CLI && oauthIsAvailable();
  if (directAvailable) {
    const tokenInfo = oauthGetTokenInfo();
    log('info', `Direct API mode available (token expires: ${tokenInfo?.expiresAt || 'unknown'})`);
  } else if (FORCE_CLI) {
    log('info', 'Direct API mode disabled (FORCE_CLI=1)');
  } else {
    log('info', 'Direct API mode not available — no OAuth credentials found');
  }

  // Probe Claude CLI as fallback
  try {
    const version = await getVersion();
    log('info', `Claude CLI found: ${version}`);
  } catch (err) {
    if (err instanceof ClaudeNotFoundError) {
      if (directAvailable) {
        log('info', 'Claude CLI not found — direct API mode will handle all requests');
      } else {
        log('warn', 'Claude CLI not found and no OAuth credentials — proxy will start but all requests will fail.');
        log('warn', '  Install: npm install -g @anthropic-ai/claude-code');
        log('warn', '  Auth:    claude auth login');
      }
    } else {
      log('warn', `Claude CLI check failed: ${err.message} — continuing anyway`);
    }
  }

  const mode = directAvailable ? 'DIRECT' : 'CLI';
  server.listen(PORT, HOST, () => {
    log('info', `claude-cli-proxy listening at http://${HOST}:${PORT} [${mode} mode]`);
    log('info', `   Health: http://${HOST}:${PORT}/health`);
    log('info', `   API:    http://${HOST}:${PORT}/v1/messages`);
    log('info', `   Config: LOG_LEVEL=${LOG_LEVEL}, REQUEST_TIMEOUT_MS=${REQUEST_TIMEOUT_MS}, MCP_TOOLS=${MCP_TOOLS}`);
  });
})();

// Graceful shutdown
function shutdown(signal) {
  log('info', `Received ${signal} — shutting down...`);

  // Close all active MCP bridges (tracked globally inside mcp-bridge.js).
  // closeAllBridges() is async but we don't await — the 5s hard timeout below
  // covers the case where bridge cleanup hangs.
  const bridgeCount = getActiveBridgeCount();
  if (bridgeCount > 0) {
    log('info', `Closing ${bridgeCount} active MCP bridge(s)...`);
    closeAllBridges().catch(() => { /* best-effort */ });
  }

  server.close(() => {
    log('info', 'Server closed.');
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(1);
  }, 5000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

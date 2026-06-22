/**
 * Claude CLI runner — discovers the binary, checks auth,
 * and spawns `claude -p` for both streaming and non-streaming requests.
 */

import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { accessSync, constants } from 'fs';

const execFileAsync = promisify(execFile);

// ─── Binary discovery ────────────────────────────────────────────────────────

const CANDIDATE_BINS = [
  process.env.CLAUDE_BIN,
  '/usr/local/bin/claude',
  '/usr/bin/claude',
  `${process.env.HOME}/.local/bin/claude`,
  `${process.env.HOME}/.npm-global/bin/claude`,
  `${process.env.HOME}/.nvm/versions/node/current/bin/claude`,
].filter(Boolean);

function findClaudeBin() {
  for (const bin of CANDIDATE_BINS) {
    try {
      accessSync(bin, constants.X_OK);
      return bin;
    } catch { /* not found/executable */ }
  }
  // Fallback: hope it's in PATH
  return 'claude';
}

const CLAUDE_BIN = findClaudeBin();

// ─── Tool permissions ───────────────────────────────────────────────────────
// Set CLAUDE_ALLOW_TOOLS=0 to disable built-in tools (read, write, bash, etc.)
const ALLOW_TOOLS = (process.env.CLAUDE_ALLOW_TOOLS ?? '1') !== '0';

// ─── Version / health ────────────────────────────────────────────────────────

export async function getVersion() {
  try {
    const { stdout } = await execFileAsync(CLAUDE_BIN, ['--version'], {
      timeout: 8000,
      env: { ...process.env },
    });
    return stdout.trim();
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new ClaudeNotFoundError(`Claude CLI not found. Tried: ${CANDIDATE_BINS.join(', ')}`);
    }
    throw new ClaudeError(err.message);
  }
}

export async function checkAuth() {
  try {
    // Run a trivial no-op to detect auth state
    const { stdout, stderr } = await execFileAsync(
      CLAUDE_BIN,
      ['-p', '--output-format', 'json', '--no-session-persistence', 'ping'],
      { timeout: 15000, env: { ...process.env } }
    );
    const combined = (stdout + stderr).toLowerCase();
    if (isAuthError(combined)) return { ok: false, reason: 'not_authenticated' };
    return { ok: true };
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: false, reason: 'not_found' };
    const msg = (err.message + (err.stderr || '')).toLowerCase();
    if (isAuthError(msg)) return { ok: false, reason: 'not_authenticated' };
    return { ok: true }; // Other errors (e.g. timeout) don't mean unauthenticated
  }
}

// ─── Argument builder ────────────────────────────────────────────────────────

/**
 * Build the argv array for `claude -p ...` from a translated request.
 *
 * @param {object} opts
 * @param {string}  opts.prompt         - The (possibly multi-turn) prompt text
 * @param {string}  [opts.systemPrompt] - System prompt to inject
 * @param {string}  [opts.model]        - Model name/alias
 * @param {boolean} [opts.stream]       - Use stream-json output format
 * @param {string}  [opts.sessionId]    - Resume an existing session
 */
export function buildArgs({ prompt, systemPrompt, model, stream = false, sessionId } = {}) {
  const args = [
    '-p',
    '--output-format', stream ? 'stream-json' : 'json',
    '--no-session-persistence',  // Don't litter ~/.claude/sessions for proxy calls
  ];

  if (stream) {
    args.push('--verbose');                   // Required for stream-json output format
    args.push('--include-partial-messages'); // Token-by-token streaming
  }

  if (systemPrompt) {
    args.push('--system-prompt', systemPrompt);
  }

  if (model) {
    args.push('--model', mapModel(model));
  }

  if (sessionId) {
    args.push('--resume', sessionId);
  }

  // Enable built-in tools (read, write, edit, bash, etc.) unless opted out
  if (ALLOW_TOOLS) {
    args.push('--dangerously-skip-permissions');
  }

  // Prompt is passed via stdin (avoids shell-escaping issues with large prompts)
  // so we do NOT append it here as an arg.

  return args;
}

// ─── MCP-aware argument builder ─────────────────────────────────────────────

/**
 * Extend buildArgs() output with MCP config flags for tool-using requests.
 *
 * Adds:
 *   --mcp-config {mcpConfigPath}       — points Claude CLI at the loopback MCP server
 *   --allowedTools 'mcp__hermes__*'    — scopes MCP tools to the hermes server namespace
 *   --setting-sources user             — prevents project-level settings from loading
 *
 * Does NOT add --strict-mcp-config (the loopback supplements, not replaces, user config).
 * --dangerously-skip-permissions is already present via ALLOW_TOOLS in buildArgs().
 *
 * @param {object} opts               - Same options as buildArgs()
 * @param {string} opts.mcpConfigPath - Absolute path to the temporary mcp.json
 * @returns {string[]}
 */
export function buildArgsWithMcp({ prompt, systemPrompt, model, stream = false, sessionId, mcpConfigPath }) {
  const args = buildArgs({ prompt, systemPrompt, model, stream, sessionId });

  args.push('--mcp-config', mcpConfigPath);
  args.push('--allowedTools', 'mcp__hermes__*');
  args.push('--setting-sources', 'user');

  return args;
}

// ─── Non-streaming execution ─────────────────────────────────────────────────

/**
 * Run claude -p and return the parsed JSON result.
 * Throws ClaudeError subclasses on known failure modes.
 */
// Default timeout is 5 minutes — tool-using tasks (file edits, bash) can take a while
export async function runNonStreaming({ prompt, systemPrompt, model, timeoutMs = 300_000 }) {
  const args = buildArgs({ prompt, systemPrompt, model, stream: false });

  return new Promise((resolve, reject) => {
    const proc = spawn(CLAUDE_BIN, args, {
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      reject(new ClaudeTimeoutError(`Claude CLI timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new ClaudeNotFoundError(`Claude CLI not found at: ${CLAUDE_BIN}`));
      } else {
        reject(new ClaudeError(err.message));
      }
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      const combined = (stdout + stderr).toLowerCase();

      if (isAuthError(combined)) {
        return reject(new ClaudeAuthError('Claude CLI authentication required. Run: claude auth login'));
      }
      if (isRateLimitError(combined)) {
        return reject(new ClaudeRateLimitError('Claude CLI rate limit exceeded'));
      }
      if (isOverloadedError(combined)) {
        return reject(new ClaudeOverloadedError('Claude API overloaded'));
      }

      if (code !== 0 && !stdout.trim()) {
        return reject(new ClaudeError(`Claude CLI exited with code ${code}: ${stderr.trim() || 'unknown error'}`));
      }

      try {
        const result = JSON.parse(stdout.trim());
        resolve(result);
      } catch {
        // JSON parse failed — probably an error message on stdout
        if (code !== 0) {
          reject(new ClaudeError(`Claude CLI error (exit ${code}): ${(stdout + stderr).trim()}`));
        } else {
          // Unexpected: exit 0 but non-JSON output — wrap as text
          resolve({ result: stdout.trim(), is_error: false });
        }
      }
    });

    // Send prompt via stdin
    proc.stdin.write(prompt);
    proc.stdin.end();
  });
}

// ─── Non-streaming execution with MCP ───────────────────────────────────────

/**
 * Run claude -p with MCP config and return the parsed JSON result.
 * Thin wrapper around the same spawn logic as runNonStreaming(),
 * but uses buildArgsWithMcp() to inject MCP flags.
 *
 * @param {object} opts
 * @param {string} opts.prompt
 * @param {string} [opts.systemPrompt]
 * @param {string} [opts.model]
 * @param {number} [opts.timeoutMs]
 * @param {string} opts.mcpConfigPath - Absolute path to the temporary mcp.json
 */
// ─── Transient overload (529) retry ──────────────────────────────────────────
// Anthropic returns "overloaded" intermittently; it almost always clears within
// seconds. Instead of killing the turn (which drops the gateway session and
// loses context), we retry the CLI spawn with exponential backoff + jitter.
const OVERLOAD_RETRY_MAX = parseInt(process.env.OVERLOAD_RETRY_MAX || '4', 10);
const OVERLOAD_RETRY_BASE_MS = parseInt(process.env.OVERLOAD_RETRY_BASE_MS || '1000', 10);
const OVERLOAD_RETRY_CAP_MS = parseInt(process.env.OVERLOAD_RETRY_CAP_MS || '8000', 10);

function overloadBackoffMs(attempt) {
  const exp = Math.min(OVERLOAD_RETRY_CAP_MS, OVERLOAD_RETRY_BASE_MS * Math.pow(2, attempt - 1));
  return Math.round(exp * (0.85 + Math.random() * 0.3)); // ±15% jitter
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Public name unchanged so server.js needs no edits. Retries on overload only.
export async function runNonStreamingWithMcp(opts) {
  let lastErr;
  for (let attempt = 1; attempt <= OVERLOAD_RETRY_MAX; attempt++) {
    try {
      return await _runNonStreamingWithMcpOnce(opts);
    } catch (err) {
      lastErr = err;
      if (err instanceof ClaudeOverloadedError && attempt < OVERLOAD_RETRY_MAX) {
        const wait = overloadBackoffMs(attempt);
        console.error(`[claude] overload on attempt ${attempt}/${OVERLOAD_RETRY_MAX}; retrying in ${wait}ms`);
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function _runNonStreamingWithMcpOnce({ prompt, systemPrompt, model, timeoutMs = 300_000, mcpConfigPath }) {
  const args = buildArgsWithMcp({ prompt, systemPrompt, model, stream: false, mcpConfigPath });

  return new Promise((resolve, reject) => {
    const spawnOpts = {
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    // Prevent command window flash on Windows
    if (process.platform === 'win32') {
      spawnOpts.windowsHide = true;
    }

    const proc = spawn(CLAUDE_BIN, args, spawnOpts);

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      if (process.platform === 'win32') {
        proc.kill();
      } else {
        proc.kill('SIGTERM');
      }
      reject(new ClaudeTimeoutError(`Claude CLI timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new ClaudeNotFoundError(`Claude CLI not found at: ${CLAUDE_BIN}`));
      } else {
        reject(new ClaudeError(err.message));
      }
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      const combined = (stdout + stderr).toLowerCase();

      if (isAuthError(combined)) {
        return reject(new ClaudeAuthError('Claude CLI authentication required. Run: claude auth login'));
      }
      if (isRateLimitError(combined)) {
        return reject(new ClaudeRateLimitError('Claude CLI rate limit exceeded'));
      }
      if (isOverloadedError(combined)) {
        return reject(new ClaudeOverloadedError('Claude API overloaded'));
      }

      if (code !== 0 && !stdout.trim()) {
        return reject(new ClaudeError(`Claude CLI exited with code ${code}: ${stderr.trim() || 'unknown error'}`));
      }

      try {
        const result = JSON.parse(stdout.trim());
        resolve(result);
      } catch {
        if (code !== 0) {
          reject(new ClaudeError(`Claude CLI error (exit ${code}): ${(stdout + stderr).trim()}`));
        } else {
          resolve({ result: stdout.trim(), is_error: false });
        }
      }
    });

    proc.stdin.write(prompt);
    proc.stdin.end();
  });
}

// ─── Streaming execution ─────────────────────────────────────────────────────

/**
 * Run claude -p --output-format stream-json and call onEvent for each parsed NDJSON line.
 *
 * @param {object}   opts
 * @param {string}   opts.prompt
 * @param {string}   [opts.systemPrompt]
 * @param {string}   [opts.model]
 * @param {number}   [opts.timeoutMs]
 * @param {function} opts.onEvent       - (event: object) => void
 * @param {function} opts.onEnd         - (exitCode: number) => void
 * @param {function} opts.onError       - (err: Error) => void
 * @returns {function} cancel — call to SIGTERM the process
 */
// Default timeout is 5 minutes — tool-using tasks (file edits, bash) can take a while
export function runStreaming({ prompt, systemPrompt, model, timeoutMs = 300_000, onEvent, onEnd, onError }) {
  const args = buildArgs({ prompt, systemPrompt, model, stream: true });

  const proc = spawn(CLAUDE_BIN, args, {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  let lineBuffer = '';
  let cancelled = false;

  const timer = setTimeout(() => {
    if (!cancelled) {
      proc.kill('SIGTERM');
      onError(new ClaudeTimeoutError(`Claude CLI timed out after ${timeoutMs}ms`));
    }
  }, timeoutMs);

  proc.on('error', (err) => {
    clearTimeout(timer);
    if (err.code === 'ENOENT') {
      onError(new ClaudeNotFoundError(`Claude CLI not found at: ${CLAUDE_BIN}`));
    } else {
      onError(new ClaudeError(err.message));
    }
  });

  proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });

  proc.stdout.on('data', (chunk) => {
    lineBuffer += chunk.toString();
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop(); // Last (possibly incomplete) line stays in buffer

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed);
        onEvent(event);
      } catch {
        // Non-JSON line — could be a startup message; skip silently
      }
    }
  });

  proc.on('close', (code) => {
    clearTimeout(timer);

    // Flush remaining buffer
    if (lineBuffer.trim()) {
      try {
        const event = JSON.parse(lineBuffer.trim());
        onEvent(event);
      } catch { /* ignore */ }
    }

    const combined = stderrBuf.toLowerCase();
    if (isAuthError(combined)) {
      onError(new ClaudeAuthError('Claude CLI authentication required. Run: claude auth login'));
    } else if (isRateLimitError(combined)) {
      onError(new ClaudeRateLimitError('Claude CLI rate limit exceeded'));
    } else if (isOverloadedError(combined)) {
      onError(new ClaudeOverloadedError('Claude API overloaded'));
    } else {
      onEnd(code);
    }
  });

  proc.stdin.write(prompt);
  proc.stdin.end();

  return function cancel() {
    cancelled = true;
    clearTimeout(timer);
    proc.kill('SIGTERM');
  };
}

// ─── Streaming execution with MCP ───────────────────────────────────────────

/**
 * Run claude -p --output-format stream-json with MCP config and call
 * onEvent for each parsed NDJSON line. Thin wrapper around the same
 * spawn logic as runStreaming(), but uses buildArgsWithMcp() to inject
 * MCP flags.
 *
 * @param {object}   opts
 * @param {string}   opts.prompt
 * @param {string}   [opts.systemPrompt]
 * @param {string}   [opts.model]
 * @param {number}   [opts.timeoutMs]
 * @param {function} opts.onEvent       - (event: object) => void
 * @param {function} opts.onEnd         - (exitCode: number) => void
 * @param {function} opts.onError       - (err: Error) => void
 * @param {string}   opts.mcpConfigPath - Absolute path to the temporary mcp.json
 * @returns {function} cancel — call to kill the process
 */
// Public name unchanged. Retries on overload ONLY while no content has streamed
// yet — events are buffered until the first non-system event "commits" the
// stream, so a retry can never double-send partial output to the client.
export function runStreamingWithMcp(opts) {
  const { onEvent, onEnd, onError } = opts;
  let cancelled = false;
  let currentCancel = null;

  function attempt(n) {
    if (cancelled) return;
    let committed = false;
    let buffer = [];
    const flush = () => { for (const e of buffer) onEvent(e); buffer = []; };

    currentCancel = _runStreamingWithMcpOnce({
      ...opts,
      onEvent: (event) => {
        if (committed) { onEvent(event); return; }
        buffer.push(event);
        if (event && event.type && event.type !== 'system') {
          committed = true;
          flush();
        }
      },
      onEnd: (code) => { if (!committed) flush(); onEnd(code); },
      onError: (err) => {
        if (err instanceof ClaudeOverloadedError && !committed && !cancelled && n < OVERLOAD_RETRY_MAX) {
          const wait = overloadBackoffMs(n);
          console.error(`[claude] stream overload attempt ${n}/${OVERLOAD_RETRY_MAX}; retry in ${wait}ms`);
          buffer = [];
          setTimeout(() => attempt(n + 1), wait);
        } else {
          if (!committed) flush();
          onError(err);
        }
      },
    });
  }

  attempt(1);
  return function cancel() {
    cancelled = true;
    if (currentCancel) currentCancel();
  };
}

function _runStreamingWithMcpOnce({ prompt, systemPrompt, model, timeoutMs = 300_000, onEvent, onEnd, onError, mcpConfigPath }) {
  const args = buildArgsWithMcp({ prompt, systemPrompt, model, stream: true, mcpConfigPath });

  const spawnOpts = {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  };
  // Prevent command window flash on Windows
  if (process.platform === 'win32') {
    spawnOpts.windowsHide = true;
  }

  const proc = spawn(CLAUDE_BIN, args, spawnOpts);

  let stderrBuf = '';
  let lineBuffer = '';
  let cancelled = false;

  const timer = setTimeout(() => {
    if (!cancelled) {
      if (process.platform === 'win32') {
        proc.kill();
      } else {
        proc.kill('SIGTERM');
      }
      onError(new ClaudeTimeoutError(`Claude CLI timed out after ${timeoutMs}ms`));
    }
  }, timeoutMs);

  proc.on('error', (err) => {
    clearTimeout(timer);
    if (err.code === 'ENOENT') {
      onError(new ClaudeNotFoundError(`Claude CLI not found at: ${CLAUDE_BIN}`));
    } else {
      onError(new ClaudeError(err.message));
    }
  });

  proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });

  proc.stdout.on('data', (chunk) => {
    lineBuffer += chunk.toString();
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop(); // Last (possibly incomplete) line stays in buffer

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = JSON.parse(trimmed);
        onEvent(event);
      } catch {
        // Non-JSON line — could be a startup message; skip silently
      }
    }
  });

  proc.on('close', (code) => {
    clearTimeout(timer);

    // Flush remaining buffer
    if (lineBuffer.trim()) {
      try {
        const event = JSON.parse(lineBuffer.trim());
        onEvent(event);
      } catch { /* ignore */ }
    }

    const combined = stderrBuf.toLowerCase();
    if (isAuthError(combined)) {
      onError(new ClaudeAuthError('Claude CLI authentication required. Run: claude auth login'));
    } else if (isRateLimitError(combined)) {
      onError(new ClaudeRateLimitError('Claude CLI rate limit exceeded'));
    } else if (isOverloadedError(combined)) {
      onError(new ClaudeOverloadedError('Claude API overloaded'));
    } else {
      onEnd(code);
    }
  });

  proc.stdin.write(prompt);
  proc.stdin.end();

  return function cancel() {
    cancelled = true;
    clearTimeout(timer);
    if (process.platform === 'win32') {
      proc.kill();
    } else {
      proc.kill('SIGTERM');
    }
  };
}

// ─── Model name mapping ──────────────────────────────────────────────────────

/**
 * Map Anthropic model names to claude CLI aliases.
 * The CLI accepts full names OR short aliases like "sonnet", "opus", "haiku".
 */
export function mapModel(model) {
  if (!model) return undefined;

  // Pass through full model names unchanged
  if (model.startsWith('claude-')) return model;

  // Common aliases
  const aliases = {
    'claude-opus-4':   'claude-opus-4-8',
    'claude-sonnet-4': 'claude-sonnet-4-5',
  };
  return aliases[model] || model;
}

// ─── Error pattern detectors ─────────────────────────────────────────────────

function isAuthError(text) {
  return (
    text.includes('authentication') ||
    text.includes('not authenticated') ||
    text.includes('please login') ||
    text.includes('please log in') ||
    text.includes('auth required') ||
    text.includes('unauthorized') ||
    text.includes('sign in') ||
    text.includes('run claude auth') ||
    text.includes('oauth') && text.includes('expired')
  );
}

function isRateLimitError(text) {
  return (
    text.includes('rate limit') ||
    text.includes('too many requests') ||
    text.includes('quota exceeded') ||
    text.includes('limit exceeded')
  );
}

function isOverloadedError(text) {
  return (
    text.includes('overloaded') ||
    text.includes('529') ||
    text.includes('service unavailable')
  );
}

// ─── Error classes ────────────────────────────────────────────────────────────

export class ClaudeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ClaudeError';
  }
}

export class ClaudeNotFoundError extends ClaudeError {
  constructor(message) {
    super(message);
    this.name = 'ClaudeNotFoundError';
    this.httpStatus = 500;
    this.anthropicType = 'api_error';
  }
}

export class ClaudeAuthError extends ClaudeError {
  constructor(message) {
    super(message);
    this.name = 'ClaudeAuthError';
    this.httpStatus = 401;
    this.anthropicType = 'authentication_error';
  }
}

export class ClaudeRateLimitError extends ClaudeError {
  constructor(message) {
    super(message);
    this.name = 'ClaudeRateLimitError';
    this.httpStatus = 429;
    this.anthropicType = 'rate_limit_error';
  }
}

export class ClaudeOverloadedError extends ClaudeError {
  constructor(message) {
    super(message);
    this.name = 'ClaudeOverloadedError';
    this.httpStatus = 529;
    this.anthropicType = 'overloaded_error';
  }
}

export class ClaudeTimeoutError extends ClaudeError {
  constructor(message) {
    super(message);
    this.name = 'ClaudeTimeoutError';
    this.httpStatus = 408;
    this.anthropicType = 'api_error';
  }
}

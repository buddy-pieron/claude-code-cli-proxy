/**
 * Tool executors — local execution handlers for MCP-bridged tools.
 *
 * Each executor receives (params) and returns:
 *   { content: [{ type: 'text', text: '...' }], isError: boolean }
 *
 * Errors are returned as isError:true with the error message — executors
 * never throw. This matches the MCP tools/call response format.
 *
 * MVP tools: exec, read_file, write_file, edit_file, web_fetch
 *
 * Windows-hardened (step 8):
 *   - Shell selection: cmd.exe /c or powershell.exe -Command (HERMES_SHELL=powershell)
 *   - Path normalization: path.resolve() for cross-platform slash handling
 *   - windowsHide: true on all spawn options to prevent console windows flashing
 *   - proc.kill() (no signal arg) on Windows since SIGTERM is not natively supported
 *   - TLS certificate error handling for web_fetch on Windows
 *   - Configurable CWD via HERMES_CWD env var, defaults to os.homedir()
 *   - 50KB output limit per tool call to prevent memory issues on long-running commands
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import https from 'https';

// ─── Config ──────────────────────────────────────────────────────────────────

const IS_WIN = process.platform === 'win32';
const DEFAULT_CWD = process.env.HERMES_CWD || os.homedir();
const MAX_OUTPUT_BYTES = 50 * 1024;   // 50KB per tool call output
const MAX_FETCH_BYTES = 100 * 1024;   // 100KB for web_fetch
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 300_000;   // Cap exec timeout at 5 minutes
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

// ─── Result helpers ──────────────────────────────────────────────────────────

function truncateOutput(str) {
  if (!str) return str;
  // Use byte length for accurate truncation
  if (Buffer.byteLength(str, 'utf8') <= MAX_OUTPUT_BYTES) return str;
  // Trim character-by-character from the end until under byte limit
  let end = Math.min(str.length, MAX_OUTPUT_BYTES);
  while (Buffer.byteLength(str.slice(0, end), 'utf8') > MAX_OUTPUT_BYTES && end > 0) {
    end = Math.floor(end * 0.9);
  }
  return str.slice(0, end) + '\n... [output truncated at 50KB]';
}

function ok(text) {
  return { content: [{ type: 'text', text: truncateOutput(String(text ?? '(no output)')) }], isError: false };
}

function fail(text) {
  return { content: [{ type: 'text', text: String(text) }], isError: true };
}

// ─── exec ────────────────────────────────────────────────────────────────────

async function execTool(params) {
  const { command, timeout_ms, cwd } = params || {};
  if (!command || typeof command !== 'string') {
    return fail('Missing required parameter: command');
  }

  const timeoutMs = typeof timeout_ms === 'number' && timeout_ms > 0
    ? Math.min(timeout_ms, MAX_EXEC_TIMEOUT_MS)
    : DEFAULT_EXEC_TIMEOUT_MS;
  const workDir = path.resolve(cwd || DEFAULT_CWD);

  // Validate CWD exists and is a directory
  try {
    const stat = fs.statSync(workDir);
    if (!stat.isDirectory()) {
      return fail(`exec: cwd is not a directory: ${workDir}`);
    }
  } catch (e) {
    return fail(`exec: cwd does not exist or is not accessible: ${workDir}`);
  }

  return new Promise((resolve) => {
    let shell, shellArgs;
    if (IS_WIN) {
      const usePS = (process.env.HERMES_SHELL || '').toLowerCase() === 'powershell';
      if (usePS) {
        shell = 'powershell.exe';
        shellArgs = ['-Command', command];
      } else {
        shell = 'cmd.exe';
        shellArgs = ['/c', command];
      }
    } else {
      shell = '/bin/sh';
      shellArgs = ['-c', command];
    }

    let proc;
    try {
      proc = spawn(shell, shellArgs, {
        cwd: workDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env },
      });
    } catch (err) {
      return resolve(fail(`Spawn error: ${err.message}`));
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    function settle(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    }

    proc.stdout.on('data', (d) => {
      stdout += d.toString();
      // Early truncation guard to prevent memory issues
      if (stdout.length > MAX_OUTPUT_BYTES * 2) {
        stdout = stdout.slice(0, MAX_OUTPUT_BYTES);
      }
    });

    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > MAX_OUTPUT_BYTES * 2) {
        stderr = stderr.slice(0, MAX_OUTPUT_BYTES);
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      // On Windows, SIGTERM is not natively supported; use plain kill()
      if (IS_WIN) proc.kill(); else proc.kill('SIGTERM');
    }, timeoutMs);

    proc.on('error', (err) => {
      settle(fail(`Spawn error: ${err.message}`));
    });

    proc.on('close', (code) => {
      const combined = (stdout + (stderr ? '\n' + stderr : '')).trim();

      if (timedOut) {
        settle(fail(`Command timed out after ${timeoutMs}ms\n${truncateOutput(combined)}`));
      } else if (code !== 0) {
        // Non-zero exit is not necessarily a tool error — the command just failed.
        // Return output with exit code info but isError:false so the model can reason.
        settle(ok(`[exit code ${code}]\n${combined}`));
      } else {
        settle(ok(combined || '(no output)'));
      }
    });
  });
}

// ─── read_file ───────────────────────────────────────────────────────────────

async function readFileTool(params) {
  const { path: filePath, offset, limit } = params || {};
  if (!filePath || typeof filePath !== 'string') {
    return fail('Missing required parameter: path');
  }

  try {
    const resolved = path.resolve(filePath);
    let content = fs.readFileSync(resolved, 'utf8');

    if (typeof offset === 'number' || typeof limit === 'number') {
      const lines = content.split('\n');
      const start = typeof offset === 'number' ? Math.max(0, offset) : 0;
      const end = typeof limit === 'number' ? start + limit : lines.length;
      content = lines.slice(start, end).join('\n');
    }

    return ok(content);
  } catch (err) {
    if (err.code === 'ENOENT') return fail(`File not found: ${filePath}`);
    if (err.code === 'EISDIR') return fail(`Path is a directory: ${filePath}`);
    return fail(`Error reading file: ${err.message}`);
  }
}

// ─── write_file ──────────────────────────────────────────────────────────────

async function writeFileTool(params) {
  const { path: filePath, content } = params || {};
  if (!filePath || typeof filePath !== 'string') {
    return fail('Missing required parameter: path');
  }
  if (typeof content !== 'string') {
    return fail('Missing required parameter: content');
  }

  try {
    const resolved = path.resolve(filePath);
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(resolved, content, 'utf8');
    return ok(`File written: ${resolved} (${Buffer.byteLength(content, 'utf8')} bytes)`);
  } catch (err) {
    return fail(`Error writing file: ${err.message}`);
  }
}

// ─── edit_file ───────────────────────────────────────────────────────────────

async function editFileTool(params) {
  const { path: filePath, old_string, new_string } = params || {};
  if (!filePath || typeof filePath !== 'string') {
    return fail('Missing required parameter: path');
  }
  if (typeof old_string !== 'string') {
    return fail('Missing required parameter: old_string');
  }
  if (typeof new_string !== 'string') {
    return fail('Missing required parameter: new_string');
  }

  try {
    const resolved = path.resolve(filePath);
    const content = fs.readFileSync(resolved, 'utf8');

    // Count occurrences
    const firstIdx = content.indexOf(old_string);
    if (firstIdx === -1) {
      return fail(`old_string not found in file: ${resolved}`);
    }

    const secondIdx = content.indexOf(old_string, firstIdx + 1);
    if (secondIdx !== -1) {
      // Count total for a better error message
      let count = 2;
      let searchIdx = secondIdx + 1;
      while ((searchIdx = content.indexOf(old_string, searchIdx)) !== -1) {
        count++;
        searchIdx++;
      }
      return fail(`old_string is ambiguous (found ${count} occurrences) in file: ${resolved}`);
    }

    const newContent = content.slice(0, firstIdx) + new_string + content.slice(firstIdx + old_string.length);
    fs.writeFileSync(resolved, newContent, 'utf8');
    return ok(`File edited: ${resolved} (replaced 1 occurrence)`);
  } catch (err) {
    if (err.code === 'ENOENT') return fail(`File not found: ${filePath}`);
    return fail(`Error editing file: ${err.message}`);
  }
}

// ─── web_fetch ───────────────────────────────────────────────────────────────

async function webFetchTool(params, _redirectCount = 0) {
  const { url, headers = {} } = params || {};
  if (!url || typeof url !== 'string') {
    return fail('Missing required parameter: url');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return fail(`Invalid URL: ${url}`);
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return fail(`Unsupported protocol: ${parsedUrl.protocol}`);
  }

  return new Promise((resolve) => {
    const client = parsedUrl.protocol === 'https:' ? https : http;

    const reqOpts = {
      method: 'GET',
      headers: {
        'User-Agent': 'hermes-mcp-bridge/1.0',
        ...(typeof headers === 'object' && headers !== null ? headers : {}),
      },
      timeout: DEFAULT_FETCH_TIMEOUT_MS,
    };

    const req = client.get(parsedUrl, reqOpts, (res) => {
      // Follow redirects
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume(); // drain the response body
        if (_redirectCount >= MAX_REDIRECTS) {
          return resolve(fail('Too many redirects'));
        }
        const redirectUrl = new URL(res.headers.location, url).href;
        return resolve(webFetchTool({ url: redirectUrl, headers }, _redirectCount + 1));
      }

      let body = '';
      let truncated = false;
      res.setEncoding('utf8');

      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_FETCH_BYTES) {
          body = body.slice(0, MAX_FETCH_BYTES);
          truncated = true;
          res.destroy();
        }
      });

      res.on('end', () => {
        if (truncated) body += '\n... [truncated at 100KB]';
        if (res.statusCode >= 400) {
          resolve(fail(`HTTP ${res.statusCode}: ${body}`));
        } else {
          resolve(ok(body));
        }
      });

      res.on('error', (err) => {
        // If we truncated, the destroy() above causes an error — that's fine
        if (truncated) {
          resolve(ok(body + '\n... [truncated at 100KB]'));
        } else {
          resolve(fail(`Response error: ${err.message}`));
        }
      });
    });

    req.on('error', (err) => {
      // Handle TLS certificate errors with platform-specific guidance.
      // On Windows, Node.js uses its own bundled CA certificates rather than
      // the Windows system certificate store. Corporate/self-signed CAs that
      // work in browsers may fail in Node.js.
      const tlsCodes = [
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'CERT_HAS_EXPIRED',
        'DEPTH_ZERO_SELF_SIGNED_CERT',
        'SELF_SIGNED_CERT_IN_CHAIN',
        'ERR_TLS_CERT_ALTNAME_INVALID',
      ];
      if (tlsCodes.includes(err.code)) {
        const hint = IS_WIN
          ? ' On Windows, Node.js uses its own CA bundle, not the Windows certificate store. Set NODE_EXTRA_CA_CERTS to add your CA, or NODE_TLS_REJECT_UNAUTHORIZED=0 to bypass (insecure).'
          : ' Set NODE_EXTRA_CA_CERTS to add your CA, or NODE_TLS_REJECT_UNAUTHORIZED=0 to bypass (insecure).';
        resolve(fail(`TLS certificate error (${err.code}): ${err.message}.${hint}`));
      } else {
        resolve(fail(`Request error: ${err.message}`));
      }
    });

    req.on('timeout', () => {
      req.destroy();
      resolve(fail('Request timed out after 30s'));
    });
  });
}

// ─── Builtin tool definitions (Anthropic format) + executors ────────────────

/**
 * BUILTIN_TOOLS maps tool names to their Anthropic-format definitions
 * plus their executor functions.
 *
 * Each entry: { name, description, input_schema, execute }
 */
export const BUILTIN_TOOLS = new Map([
  ['exec', {
    name: 'exec',
    description: 'Execute a shell command and return its stdout+stderr output. Configurable timeout (default 30s, max 5 min). On Windows uses cmd.exe or powershell.exe (set HERMES_SHELL=powershell).',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to execute' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 30000)' },
        cwd: { type: 'string', description: 'Working directory for the command' },
      },
      required: ['command'],
    },
    execute: execTool,
  }],
  ['read_file', {
    name: 'read_file',
    description: 'Read the text content of a file at the given path.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or relative file path to read' },
        offset: { type: 'number', description: 'Line number to start reading from (0-based)' },
        limit: { type: 'number', description: 'Maximum number of lines to return' },
      },
      required: ['path'],
    },
    execute: readFileTool,
  }],
  ['write_file', {
    name: 'write_file',
    description: 'Create or overwrite a file with the given content.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or relative file path to write' },
        content: { type: 'string', description: 'The content to write to the file' },
      },
      required: ['path', 'content'],
    },
    execute: writeFileTool,
  }],
  ['edit_file', {
    name: 'edit_file',
    description: 'Edit a file by replacing old_string with new_string. Fails if old_string is not found or is ambiguous (appears more than once).',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or relative file path to edit' },
        old_string: { type: 'string', description: 'The exact string to find and replace' },
        new_string: { type: 'string', description: 'The replacement string' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    execute: editFileTool,
  }],
  ['web_fetch', {
    name: 'web_fetch',
    description: 'Fetch a URL via HTTP(S) GET and return the response body as text (truncated to 100KB). Follows redirects up to 5 times.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to fetch (http or https)' },
        headers: { type: 'object', description: 'Optional request headers' },
      },
      required: ['url'],
    },
    execute: webFetchTool,
  }],
]);

// ─── Callback config ────────────────────────────────────────────────────────

const CALLBACK_URL = process.env.CALLBACK_URL || '';
const CALLBACK_KEY = process.env.CALLBACK_KEY || '';
const CALLBACK_TIMEOUT_MS = parseInt(process.env.CALLBACK_TIMEOUT_MS || '60000');

// ─── Hermes callback executor ──────────────────────────────────────────────

async function callbackExecutor(toolName, args) {
  if (!CALLBACK_URL) {
    return fail(`Tool "${toolName}" requires CALLBACK_URL to be set (no local executor).`);
  }

  const url = new URL(CALLBACK_URL);
  const client = url.protocol === 'https:' ? https : http;

  const payload = JSON.stringify({ name: toolName, arguments: args });

  return new Promise((resolve) => {
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    };
    if (CALLBACK_KEY) {
      headers['Authorization'] = `Bearer ${CALLBACK_KEY}`;
    }

    const req = client.request(url, {
      method: 'POST',
      headers,
      timeout: CALLBACK_TIMEOUT_MS,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_OUTPUT_BYTES) {
          body = body.slice(0, MAX_OUTPUT_BYTES);
          res.destroy();
        }
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          const text = parsed.result || parsed.error || body;
          const isError = parsed.isError === true || res.statusCode >= 400;
          resolve(isError ? fail(text) : ok(text));
        } catch {
          if (res.statusCode >= 400) {
            resolve(fail(`Callback HTTP ${res.statusCode}: ${body}`));
          } else {
            resolve(ok(body));
          }
        }
      });
      res.on('error', (err) => resolve(fail(`Callback response error: ${err.message}`)));
    });

    req.on('error', (err) => resolve(fail(`Callback request error: ${err.message}`)));
    req.on('timeout', () => {
      req.destroy();
      resolve(fail(`Callback timed out after ${CALLBACK_TIMEOUT_MS}ms for tool "${toolName}"`));
    });

    req.write(payload);
    req.end();
  });
}

// ─── Executor resolution ────────────────────────────────────────────────────

/**
 * Resolve an executor for a given tool name.
 *
 * Priority:
 *   1. Builtin tools (exec, read_file, etc.) — always run locally
 *   2. Callback tools — routed to CALLBACK_URL (Hermes API)
 *   3. If no callback configured — returns error
 */
export function resolveExecutor(toolName) {
  const builtin = BUILTIN_TOOLS.get(toolName);
  if (builtin) {
    return { execute: builtin.execute, isBuiltin: true };
  }

  return {
    execute: (args) => callbackExecutor(toolName, args),
    isBuiltin: false,
  };
}

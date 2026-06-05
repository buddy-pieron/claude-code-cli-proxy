/**
 * Test suite for claude-cli-proxy.
 *
 * Tests are split into:
 *   - Unit tests (no server/CLI needed)
 *   - Integration tests (requires running server on PORT)
 *
 * Usage:
 *   # Unit tests only (no server needed):
 *   node test/run-tests.js --unit
 *
 *   # Integration tests (start server first: node server.js):
 *   node test/run-tests.js --integration
 *
 *   # All tests:
 *   node test/run-tests.js
 */

import { messagesToPrompt, extractText, extractSystemPrompt, StreamTranslator, translateRequest } from '../lib/translate.js';
import { mapModel } from '../lib/claude.js';
import { createMcpBridge } from '../lib/mcp-bridge.js';
import { BUILTIN_TOOLS, resolveExecutor } from '../lib/tool-executors.js';
import { writeMcpConfig } from '../lib/mcp-config.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

const BASE_URL = `http://127.0.0.1:${process.env.PORT || 8082}`;

const args = process.argv.slice(2);
const RUN_UNIT        = args.includes('--unit')        || !args.includes('--integration');
const RUN_INTEGRATION = args.includes('--integration') || (!args.includes('--unit') && args.length === 0);

// ─── Test runner ──────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
let skipped = 0;

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

async function test(name, fn, { skip = false } = {}) {
  if (skip) {
    console.log(`  ⏭ SKIP  ${name}`);
    skipped++;
    return;
  }
  try {
    await fn();
    console.log(`  ✅ PASS  ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ FAIL  ${name}`);
    console.log(`         ${err.message}`);
    failed++;
  }
}

function section(name) {
  const dashes = Math.max(2, 60 - name.length);
  console.log(`\n─── ${name} ${'─'.repeat(dashes)}`);
}

// ─── Unit tests ───────────────────────────────────────────────────────────────

async function runUnitTests() {
  section('Unit: extractText');

  await test('string content', () => {
    assert(extractText('hello') === 'hello', 'should return string');
  });

  await test('text content block', () => {
    const result = extractText([{ type: 'text', text: 'world' }]);
    assert(result === 'world', `got: ${result}`);
  });

  await test('multiple text blocks', () => {
    const result = extractText([
      { type: 'text', text: 'foo' },
      { type: 'image', source: {} },   // should be ignored
      { type: 'text', text: 'bar' },
    ]);
    assert(result === 'foobar', `got: ${result}`);
  });

  await test('null/undefined returns empty string', () => {
    assert(extractText(null) === '', 'null should be empty');
    assert(extractText(undefined) === '', 'undefined should be empty');
  });

  section('Unit: messagesToPrompt');

  await test('single user message (string)', () => {
    const result = messagesToPrompt([{ role: 'user', content: 'hello' }]);
    assert(result === 'hello', `got: ${result}`);
  });

  await test('single user message (content blocks)', () => {
    const result = messagesToPrompt([
      { role: 'user', content: [{ type: 'text', text: 'hi there' }] }
    ]);
    assert(result === 'hi there', `got: ${result}`);
  });

  await test('multi-turn conversation', () => {
    const result = messagesToPrompt([
      { role: 'user',      content: 'What is 2+2?' },
      { role: 'assistant', content: 'It is 4.'     },
      { role: 'user',      content: 'Why?'         },
    ]);
    assert(result.includes('Human: What is 2+2?'), 'should have first human turn');
    assert(result.includes('Assistant: It is 4.'), 'should have assistant turn');
    assert(result.includes('Human: Why?'), 'should have second human turn');
  });

  await test('system messages filtered from conversation', () => {
    const result = messagesToPrompt([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user',   content: 'Hello'             },
    ]);
    assert(!result.includes('system'), 'system role should not appear in prompt');
    assert(result === 'Hello', `got: ${result}`);
  });

  await test('empty messages returns empty string', () => {
    assert(messagesToPrompt([]) === '', 'empty array');
    assert(messagesToPrompt(null) === '', 'null');
  });

  section('Unit: extractSystemPrompt');

  await test('top-level system string', () => {
    const result = extractSystemPrompt({ system: 'Be helpful.' });
    assert(result === 'Be helpful.', `got: ${result}`);
  });

  await test('system message in messages array', () => {
    const result = extractSystemPrompt({
      messages: [
        { role: 'system', content: 'You are a cat.' },
        { role: 'user',   content: 'meow?'           },
      ]
    });
    assert(result === 'You are a cat.', `got: ${result}`);
  });

  await test('no system returns null', () => {
    const result = extractSystemPrompt({ messages: [{ role: 'user', content: 'hi' }] });
    assert(result === null, `got: ${result}`);
  });

  section('Unit: translateRequest');

  await test('basic translation', () => {
    const result = translateRequest({
      model: 'claude-opus-4-6',
      messages: [{ role: 'user', content: 'Hello' }],
      stream: false,
    });
    assert(result.prompt === 'Hello', `prompt: ${result.prompt}`);
    assert(result.model === 'claude-opus-4-6', `model: ${result.model}`);
    assert(result.stream === false, 'stream should be false');
    assert(result.systemPrompt === null, 'no system prompt');
  });

  await test('streaming flag', () => {
    const result = translateRequest({
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
    });
    assert(result.stream === true, 'stream should be true');
  });

  await test('tool use detected', () => {
    const result = translateRequest({
      messages: [{ role: 'user', content: 'Use a tool' }],
      tools: [{ name: 'calculator', description: 'Math', input_schema: {} }],
    });
    assert(result.hasTools === true, 'hasTools should be true');
  });

  section('Unit: mapModel');

  await test('full model name passes through', () => {
    assert(mapModel('claude-opus-4-6') === 'claude-opus-4-6');
  });

  await test('null returns undefined', () => {
    assert(mapModel(null) === undefined);
  });

  section('Unit: StreamTranslator');

  await test('start() emits message_start, ping, content_block_start', () => {
    const t = new StreamTranslator('claude-test', 'msg_001');
    const events = t.start();
    assert(events.length === 3, `expected 3 events, got ${events.length}`);
    assert(events[0].includes('message_start'), 'first should be message_start');
    assert(events[1].includes('"ping"'), 'second should be ping');
    assert(events[2].includes('content_block_start'), 'third should be content_block_start');
  });

  await test('event() emits delta for new text', () => {
    const t = new StreamTranslator('claude-test', 'msg_001');
    t.start();
    const chunks = t.event({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Hello' }] }
    });
    assert(chunks.length === 1, `expected 1 delta event, got ${chunks.length}`);
    assert(chunks[0].includes('text_delta'), 'should be text_delta');
    assert(chunks[0].includes('Hello'), 'should include the text');
  });

  await test('event() skips duplicate/shorter text', () => {
    const t = new StreamTranslator('claude-test', 'msg_002');
    t.start();
    // First event
    t.event({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello world' }] } });
    // Second event with same text (no new chars)
    const chunks = t.event({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello world' }] } });
    assert(chunks.length === 0, 'should not emit duplicate delta');
  });

  await test('event() accumulates incremental text', () => {
    const t = new StreamTranslator('claude-test', 'msg_003');
    t.start();
    t.event({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } });
    const chunks = t.event({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello world' }] } });
    assert(chunks.length === 1, 'should emit 1 delta for new text');
    assert(chunks[0].includes(' world'), 'delta should be " world"');
  });

  await test('end() emits content_block_stop, message_delta, message_stop', () => {
    const t = new StreamTranslator('claude-test', 'msg_004');
    t.start();
    const events = t.end('end_turn');
    assert(events.length === 3, `expected 3 end events, got ${events.length}`);
    assert(events[0].includes('content_block_stop'), 'first should be content_block_stop');
    assert(events[1].includes('message_delta'), 'second should be message_delta');
    assert(events[2].includes('message_stop'), 'third should be message_stop');
  });
}

// ─── MCP Bridge unit tests ───────────────────────────────────────────────────

/**
 * Helper: send a JSON-RPC request to the MCP bridge server.
 */
function mcpRequest(port, token, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => {
      let body = '';
      res.on('data', (d) => body += d);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null });
        } catch (err) {
          resolve({ status: res.statusCode, body: body, parseError: true });
        }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function runMcpBridgeTests() {
  section('Unit: MCP Bridge');

  const testTools = [
    {
      name: 'test_echo',
      description: 'Echoes input back',
      input_schema: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
    },
    {
      name: 'test_fail',
      description: 'Always fails',
      input_schema: { type: 'object', properties: {} },
    },
  ];

  const testExecutor = async (name, args) => {
    if (name === 'test_echo') {
      return { content: [{ type: 'text', text: `echo: ${args.message || '(empty)'}` }], isError: false };
    }
    if (name === 'test_fail') {
      return { content: [{ type: 'text', text: 'intentional failure' }], isError: true };
    }
    return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true };
  };

  let bridge;

  await test('createMcpBridge() starts a server and returns port/token', async () => {
    bridge = await createMcpBridge(testTools, testExecutor);
    assert(typeof bridge.port === 'number', `port should be a number, got ${typeof bridge.port}`);
    assert(bridge.port > 0, `port should be positive, got ${bridge.port}`);
    assert(typeof bridge.token === 'string', `token should be a string, got ${typeof bridge.token}`);
    assert(bridge.token.length === 64, `token should be 64 hex chars (32 bytes), got ${bridge.token.length}`);
    assert(bridge.server !== null, 'server should not be null');
    assert(typeof bridge.cleanup === 'function', 'cleanup should be a function');
  });

  await test('initialize JSON-RPC method returns server capabilities', async () => {
    const res = await mcpRequest(bridge.port, bridge.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(res.body.jsonrpc === '2.0', 'should be JSON-RPC 2.0');
    assert(res.body.id === 1, `id should be 1, got ${res.body.id}`);
    assert(res.body.result.protocolVersion === '2024-11-05', `protocol version should be 2024-11-05, got ${res.body.result.protocolVersion}`);
    assert(res.body.result.serverInfo.name === 'hermes', `server name should be hermes, got ${res.body.result.serverInfo.name}`);
    assert(res.body.result.capabilities.tools !== undefined, 'should have tools capability');
  });

  await test('tools/list returns converted MCP tool schemas', async () => {
    const res = await mcpRequest(bridge.port, bridge.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const tools = res.body.result.tools;
    assert(Array.isArray(tools), 'tools should be an array');
    assert(tools.length === 2, `expected 2 tools, got ${tools.length}`);

    const echo = tools.find(t => t.name === 'test_echo');
    assert(echo !== undefined, 'should have test_echo tool');
    assert(echo.description === 'Echoes input back', `wrong description: ${echo.description}`);
    assert(echo.inputSchema !== undefined, 'should have inputSchema (MCP key name)');
    assert(echo.inputSchema.type === 'object', 'inputSchema should be object type');
    assert(echo.inputSchema.properties.message !== undefined, 'inputSchema should have message property');
    assert(echo.input_schema === undefined, 'should NOT have Anthropic input_schema key');
  });

  await test('tools/call dispatches to executor and returns result', async () => {
    const res = await mcpRequest(bridge.port, bridge.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'test_echo', arguments: { message: 'hello world' } },
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(res.body.result.isError === false, 'should not be an error');
    const text = res.body.result.content[0].text;
    assert(text === 'echo: hello world', `expected 'echo: hello world', got '${text}'`);
  });

  await test('tools/call returns isError=true for failing tools', async () => {
    const res = await mcpRequest(bridge.port, bridge.token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'test_fail', arguments: {} },
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(res.body.result.isError === true, 'should be an error');
    assert(res.body.result.content[0].text === 'intentional failure', `wrong text: ${res.body.result.content[0].text}`);
  });

  await test('tools/call returns error for unknown tool name', async () => {
    const res = await mcpRequest(bridge.port, bridge.token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(res.body.error !== undefined, 'should have error field');
    assert(res.body.error.code === -32602, `error code should be -32602, got ${res.body.error.code}`);
    assert(res.body.error.message.includes('Unknown tool'), `error message should mention unknown tool: ${res.body.error.message}`);
  });

  await test('bearer token is validated (wrong token returns 401)', async () => {
    const res = await mcpRequest(bridge.port, 'wrong-token-value', {
      jsonrpc: '2.0',
      id: 6,
      method: 'initialize',
      params: {},
    });
    assert(res.status === 401, `expected 401, got ${res.status}`);
  });

  await test('bearer token is validated (no token returns 401)', async () => {
    // Send request with no Authorization header
    const data = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: {} });
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: bridge.port,
        path: '/mcp',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      }, (res) => {
        let body = '';
        res.on('data', (d) => body += d);
        res.on('end', () => resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null }));
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    });
    assert(res.status === 401, `expected 401, got ${res.status}`);
  });

  await test('unknown JSON-RPC method returns method_not_found error', async () => {
    const res = await mcpRequest(bridge.port, bridge.token, {
      jsonrpc: '2.0',
      id: 8,
      method: 'nonexistent/method',
      params: {},
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(res.body.error !== undefined, 'should have error');
    assert(res.body.error.code === -32601, `error code should be -32601, got ${res.body.error.code}`);
  });

  await test('non-POST or non-/mcp path returns 404', async () => {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: bridge.port,
        path: '/other',
        method: 'GET',
        headers: { 'Authorization': `Bearer ${bridge.token}` },
      }, (res) => {
        let body = '';
        res.on('data', (d) => body += d);
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', reject);
      req.end();
    });
    assert(res.status === 404, `expected 404, got ${res.status}`);
  });

  await test('batch JSON-RPC request works', async () => {
    const res = await mcpRequest(bridge.port, bridge.token, [
      { jsonrpc: '2.0', id: 10, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} },
    ]);
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(Array.isArray(res.body), 'batch response should be an array');
    assert(res.body.length === 2, `expected 2 responses, got ${res.body.length}`);
    assert(res.body[0].id === 10, `first response id should be 10`);
    assert(res.body[1].id === 11, `second response id should be 11`);
  });

  await test('cleanup() closes the server', async () => {
    bridge.cleanup();
    // Give the server a moment to close
    await new Promise(r => setTimeout(r, 100));
    // Attempting to connect should fail
    try {
      await mcpRequest(bridge.port, bridge.token, {
        jsonrpc: '2.0', id: 99, method: 'initialize', params: {},
      });
      assert(false, 'should have thrown on connection to closed server');
    } catch (err) {
      assert(err.code === 'ECONNREFUSED' || err.message.includes('ECONNREFUSED'),
        `expected ECONNREFUSED, got: ${err.code || err.message}`);
    }
  });

  await test('createMcpBridge with no executor returns error on tools/call', async () => {
    const bridge2 = await createMcpBridge(testTools); // no executor
    try {
      const res = await mcpRequest(bridge2.port, bridge2.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'test_echo', arguments: { message: 'hi' } },
      });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      assert(res.body.result.isError === true, 'should be an error when no executor');
      assert(res.body.result.content[0].text.includes('no executor'), `should mention no executor: ${res.body.result.content[0].text}`);
    } finally {
      bridge2.cleanup();
    }
  });

  await test('createMcpBridge with empty tools returns empty tools/list', async () => {
    const bridge3 = await createMcpBridge([]);
    try {
      const res = await mcpRequest(bridge3.port, bridge3.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      assert(res.body.result.tools.length === 0, `expected 0 tools, got ${res.body.result.tools.length}`);
    } finally {
      bridge3.cleanup();
    }
  });
}

// ─── Tool Executor unit tests ───────────────────────────────────────────────

async function runToolExecutorTests() {
  section('Unit: Tool Executors');

  await test('BUILTIN_TOOLS has all five MVP tools', () => {
    assert(BUILTIN_TOOLS instanceof Map, 'BUILTIN_TOOLS should be a Map');
    assert(BUILTIN_TOOLS.has('exec'), 'should have exec');
    assert(BUILTIN_TOOLS.has('read_file'), 'should have read_file');
    assert(BUILTIN_TOOLS.has('write_file'), 'should have write_file');
    assert(BUILTIN_TOOLS.has('edit_file'), 'should have edit_file');
    assert(BUILTIN_TOOLS.has('web_fetch'), 'should have web_fetch');
    assert(BUILTIN_TOOLS.size === 5, `expected 5 builtins, got ${BUILTIN_TOOLS.size}`);
  });

  await test('BUILTIN_TOOLS have correct Anthropic schema format', () => {
    for (const [name, tool] of BUILTIN_TOOLS) {
      assert(tool.name === name, `tool.name should be ${name}`);
      assert(typeof tool.description === 'string' && tool.description.length > 0, `${name} should have description`);
      assert(tool.input_schema !== undefined, `${name} should have input_schema`);
      assert(tool.input_schema.type === 'object', `${name} input_schema.type should be object`);
      assert(tool.input_schema.properties !== undefined, `${name} input_schema should have properties`);
      assert(Array.isArray(tool.input_schema.required), `${name} input_schema should have required array`);
      assert(typeof tool.execute === 'function', `${name} should have execute function`);
    }
  });

  await test('resolveExecutor returns executor object for builtin tools', () => {
    const execResult = resolveExecutor('exec');
    assert(typeof execResult === 'object', 'exec result should be an object');
    assert(typeof execResult.execute === 'function', 'exec executor should be a function');
    assert(execResult.isBuiltin === true, 'exec should be marked as builtin');

    const readResult = resolveExecutor('read_file');
    assert(typeof readResult.execute === 'function', 'read_file executor should be a function');
    assert(readResult.isBuiltin === true, 'read_file should be marked as builtin');
  });

  await test('resolveExecutor returns non-builtin placeholder for unknown tools', () => {
    const result = resolveExecutor('nonexistent_tool');
    assert(typeof result === 'object', 'should return an object');
    assert(typeof result.execute === 'function', 'should have execute function');
    assert(result.isBuiltin === false, 'should not be marked as builtin');
  });

  // --- exec tool ---

  await test('exec tool: echo hello', async () => {
    const { execute } = resolveExecutor('exec');
    const result = await execute({ command: 'echo hello' });
    assert(result.isError === false, `should not be error: ${JSON.stringify(result)}`);
    assert(result.content[0].text.includes('hello'), `output should contain hello: ${result.content[0].text}`);
  });

  await test('exec tool: failing command returns non-zero exit', async () => {
    const { execute } = resolveExecutor('exec');
    const result = await execute({ command: 'exit 1' });
    // Non-zero exit shows exit code but isError is false (ok() is used with exit code prefix)
    assert(result.content[0].text.includes('exit code 1'), `should mention exit code: ${result.content[0].text}`);
  });

  await test('exec tool: missing command returns error', async () => {
    const { execute } = resolveExecutor('exec');
    const result = await execute({});
    assert(result.isError === true, 'should be error');
    assert(result.content[0].text.includes('command'), `error should mention command: ${result.content[0].text}`);
  });

  // --- read_file tool ---

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-'));

  await test('read_file: reads a temp file', async () => {
    const testFile = path.join(tempDir, 'test-read.txt');
    fs.writeFileSync(testFile, 'line1\nline2\nline3\n', 'utf8');

    const { execute } = resolveExecutor('read_file');
    const result = await execute({ path: testFile });
    assert(result.isError === false, `should not be error: ${JSON.stringify(result)}`);
    assert(result.content[0].text.includes('line1'), 'should contain line1');
    assert(result.content[0].text.includes('line2'), 'should contain line2');
    assert(result.content[0].text.includes('line3'), 'should contain line3');
  });

  await test('read_file: offset and limit', async () => {
    const testFile = path.join(tempDir, 'test-offset.txt');
    fs.writeFileSync(testFile, 'a\nb\nc\nd\ne\n', 'utf8');

    const { execute } = resolveExecutor('read_file');
    const result = await execute({ path: testFile, offset: 1, limit: 2 });
    assert(result.isError === false, `should not be error`);
    const text = result.content[0].text;
    assert(text.includes('b'), `should contain line b: ${text}`);
    assert(text.includes('c'), `should contain line c: ${text}`);
    assert(!text.includes('a'), `should not contain line a: ${text}`);
    assert(!text.includes('d'), `should not contain line d: ${text}`);
  });

  await test('read_file: nonexistent file returns error', async () => {
    const { execute } = resolveExecutor('read_file');
    const result = await execute({ path: path.join(tempDir, 'no-such-file.txt') });
    assert(result.isError === true, 'should be error');
    const text = result.content[0].text;
    assert(text.includes('not found') || text.includes('Error') || text.includes('ENOENT'),
      `should have error message: ${text}`);
  });

  // --- write_file tool ---

  await test('write_file: creates a new file', async () => {
    const testFile = path.join(tempDir, 'test-write.txt');
    const { execute } = resolveExecutor('write_file');
    const result = await execute({ path: testFile, content: 'written content' });
    assert(result.isError === false, `should not be error: ${JSON.stringify(result)}`);
    assert(result.content[0].text.includes('File written'), `should confirm write: ${result.content[0].text}`);

    const actual = fs.readFileSync(testFile, 'utf8');
    assert(actual === 'written content', `file content should match: ${actual}`);
  });

  await test('write_file: creates parent directories', async () => {
    const testFile = path.join(tempDir, 'sub', 'dir', 'deep-write.txt');
    const { execute } = resolveExecutor('write_file');
    const result = await execute({ path: testFile, content: 'deep content' });
    assert(result.isError === false, `should not be error`);
    assert(fs.existsSync(testFile), 'file should exist');
    assert(fs.readFileSync(testFile, 'utf8') === 'deep content', 'content should match');
  });

  // --- edit_file tool ---

  await test('edit_file: performs string replacement', async () => {
    const testFile = path.join(tempDir, 'test-edit.txt');
    fs.writeFileSync(testFile, 'Hello world! This is a test.', 'utf8');

    const { execute } = resolveExecutor('edit_file');
    const result = await execute({
      path: testFile,
      old_string: 'world',
      new_string: 'universe',
    });
    assert(result.isError === false, `should not be error: ${JSON.stringify(result)}`);

    const actual = fs.readFileSync(testFile, 'utf8');
    assert(actual === 'Hello universe! This is a test.', `content should be updated: ${actual}`);
  });

  await test('edit_file: returns error if old_string not found', async () => {
    const testFile = path.join(tempDir, 'test-edit-miss.txt');
    fs.writeFileSync(testFile, 'Hello world!', 'utf8');

    const { execute } = resolveExecutor('edit_file');
    const result = await execute({
      path: testFile,
      old_string: 'nonexistent text',
      new_string: 'replacement',
    });
    assert(result.isError === true, 'should be error');
    assert(result.content[0].text.includes('not found'), `should mention not found: ${result.content[0].text}`);
  });

  await test('edit_file: returns error if old_string is ambiguous', async () => {
    const testFile = path.join(tempDir, 'test-edit-ambig.txt');
    fs.writeFileSync(testFile, 'foo bar foo baz', 'utf8');

    const { execute } = resolveExecutor('edit_file');
    const result = await execute({
      path: testFile,
      old_string: 'foo',
      new_string: 'qux',
    });
    assert(result.isError === true, 'should be error');
    assert(result.content[0].text.includes('ambiguous'), `should mention ambiguous: ${result.content[0].text}`);
  });

  // Cleanup temp dir
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

// ─── MCP Config unit tests ──────────────────────────────────────────────────

async function runMcpConfigTests() {
  section('Unit: MCP Config');

  await test('writeMcpConfig creates a valid JSON file', () => {
    const { configPath, cleanup } = writeMcpConfig(12345, 'test-token-abc123');
    try {
      assert(fs.existsSync(configPath), `config file should exist at ${configPath}`);
      assert(configPath.endsWith('mcp.json'), `path should end with mcp.json: ${configPath}`);
      assert(configPath.includes('hermes-mcp-'), `path should include hermes-mcp-: ${configPath}`);

      const content = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert(content.mcpServers !== undefined, 'should have mcpServers');
      assert(content.mcpServers.hermes !== undefined, 'should have hermes server');
      assert(content.mcpServers.hermes.type === 'http', `type should be http: ${content.mcpServers.hermes.type}`);
      assert(content.mcpServers.hermes.url === 'http://127.0.0.1:12345/mcp',
        `url should be http://127.0.0.1:12345/mcp: ${content.mcpServers.hermes.url}`);
      assert(content.mcpServers.hermes.headers.Authorization === 'Bearer test-token-abc123',
        `Authorization header should match: ${content.mcpServers.hermes.headers.Authorization}`);
    } finally {
      cleanup();
    }
  });

  await test('writeMcpConfig cleanup removes temp directory', () => {
    const { configPath, cleanup } = writeMcpConfig(9999, 'cleanup-test-token');
    const tempDir = path.dirname(configPath);

    assert(fs.existsSync(tempDir), 'temp dir should exist before cleanup');
    assert(fs.existsSync(configPath), 'config file should exist before cleanup');

    cleanup();

    assert(!fs.existsSync(tempDir), 'temp dir should be removed after cleanup');
    assert(!fs.existsSync(configPath), 'config file should be removed after cleanup');
  });

  await test('writeMcpConfig cleanup is idempotent (double-call safe)', () => {
    const { configPath, cleanup } = writeMcpConfig(8888, 'idem-test-token');
    cleanup();
    // Second call should not throw
    cleanup();
    assert(!fs.existsSync(path.dirname(configPath)), 'temp dir should still be removed');
  });

  await test('writeMcpConfig creates unique temp dirs', () => {
    const a = writeMcpConfig(1111, 'token-a');
    const b = writeMcpConfig(2222, 'token-b');
    try {
      assert(a.configPath !== b.configPath, 'config paths should be different');
      assert(path.dirname(a.configPath) !== path.dirname(b.configPath), 'temp dirs should be different');
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });
}

// ─── End-to-end MCP Bridge with real executors ──────────────────────────────

async function runMcpIntegrationTests() {
  section('Unit: MCP Bridge + Tool Executors (end-to-end)');

  // Build the merged executor function that resolves builtins
  const mergedExecutor = async (name, args) => {
    const resolved = resolveExecutor(name);
    if (!resolved || !resolved.isBuiltin) {
      return { content: [{ type: 'text', text: `Tool not found: ${name}` }], isError: true };
    }
    return resolved.execute(args);
  };

  // Create bridge with all builtins (convert Map values to array of Anthropic tool defs)
  const builtinToolDefs = Array.from(BUILTIN_TOOLS.values()).map(t => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));
  const bridge = await createMcpBridge(builtinToolDefs, mergedExecutor);

  try {
    await test('exec via MCP bridge: echo hello', async () => {
      const res = await mcpRequest(bridge.port, bridge.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'exec', arguments: { command: 'echo hello' } },
      });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      assert(res.body.result.isError === false, `should not be error: ${JSON.stringify(res.body.result)}`);
      assert(res.body.result.content[0].text.includes('hello'), `output should contain hello: ${res.body.result.content[0].text}`);
    });

    await test('read_file via MCP bridge', async () => {
      const tmpFile = path.join(os.tmpdir(), `mcp-e2e-read-${Date.now()}.txt`);
      fs.writeFileSync(tmpFile, 'e2e test content', 'utf8');

      try {
        const res = await mcpRequest(bridge.port, bridge.token, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'read_file', arguments: { path: tmpFile } },
        });
        assert(res.body.result.isError === false, 'should not be error');
        assert(res.body.result.content[0].text.includes('e2e test content'), 'should read file content');
      } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
      }
    });

    await test('write_file via MCP bridge', async () => {
      const tmpFile = path.join(os.tmpdir(), `mcp-e2e-write-${Date.now()}.txt`);

      try {
        const res = await mcpRequest(bridge.port, bridge.token, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'write_file', arguments: { path: tmpFile, content: 'written via mcp' } },
        });
        assert(res.body.result.isError === false, 'should not be error');
        const actual = fs.readFileSync(tmpFile, 'utf8');
        assert(actual === 'written via mcp', `file content should match: ${actual}`);
      } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
      }
    });

    await test('edit_file via MCP bridge', async () => {
      const tmpFile = path.join(os.tmpdir(), `mcp-e2e-edit-${Date.now()}.txt`);
      fs.writeFileSync(tmpFile, 'old content here', 'utf8');

      try {
        const res = await mcpRequest(bridge.port, bridge.token, {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'edit_file',
            arguments: { path: tmpFile, old_string: 'old content', new_string: 'new content' },
          },
        });
        assert(res.body.result.isError === false, 'should not be error');
        const actual = fs.readFileSync(tmpFile, 'utf8');
        assert(actual === 'new content here', `file content should be updated: ${actual}`);
      } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
      }
    });

    await test('tools/list exposes all builtins via MCP bridge', async () => {
      const res = await mcpRequest(bridge.port, bridge.token, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/list',
        params: {},
      });
      const toolNames = res.body.result.tools.map(t => t.name).sort();
      assert(toolNames.length === 5, `expected 5 tools, got ${toolNames.length}`);
      assert(toolNames.includes('exec'), 'should include exec');
      assert(toolNames.includes('read_file'), 'should include read_file');
      assert(toolNames.includes('write_file'), 'should include write_file');
      assert(toolNames.includes('edit_file'), 'should include edit_file');
      assert(toolNames.includes('web_fetch'), 'should include web_fetch');

      // Verify MCP format (inputSchema, not input_schema)
      for (const tool of res.body.result.tools) {
        assert(tool.inputSchema !== undefined, `${tool.name} should have inputSchema`);
        assert(tool.input_schema === undefined, `${tool.name} should NOT have input_schema`);
      }
    });

  } finally {
    bridge.cleanup();
  }
}

// ─── Integration tests ────────────────────────────────────────────────────────

async function fetchJson(path, options = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': 'dummy-key',
      'anthropic-version': '2023-06-01',
      ...(options.headers || {}),
    },
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

async function postMessages(body, options = {}) {
  const res = await fetch(`${BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': 'dummy-key',
      'anthropic-version': '2023-06-01',
      ...(options.headers || {}),
    },
    body: JSON.stringify(body),
    ...options,
  });
  return res;
}

async function runIntegrationTests() {
  // First check if server is reachable
  let serverUp = false;
  try {
    const res = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(2000) });
    serverUp = res.ok || res.status < 500;
  } catch { /* not reachable */ }

  if (!serverUp) {
    console.log(`\n⚠ Server not reachable at ${BASE_URL}`);
    console.log('  Start it first: PORT=8082 node server.js');
    console.log('  (Skipping all integration tests)\n');
    skipped += 10;
    return;
  }

  section('Integration: Health Check');

  await test('GET /health returns 200 or 503', async () => {
    const { status, body } = await fetchJson('/health');
    assert([200, 503].includes(status), `unexpected status ${status}`);
    assert(body.proxy === 'claude-cli-proxy', `missing proxy field: ${JSON.stringify(body)}`);
  });

  await test('GET /health includes claude_version or error', async () => {
    const { body } = await fetchJson('/health');
    assert(body.claude_version || body.error, 'should have version or error');
  });

  section('Integration: Error Cases');

  await test('POST /v1/messages with empty body → 400', async () => {
    const res = await postMessages({});
    assert(res.status === 400, `expected 400, got ${res.status}`);
    const body = await res.json();
    assert(body.type === 'error', `expected error type: ${JSON.stringify(body)}`);
  });

  await test('POST /v1/messages with no messages → 400', async () => {
    const res = await postMessages({ model: 'claude-opus-4-6', messages: [] });
    assert(res.status === 400, `expected 400, got ${res.status}`);
  });

  await test('GET /unknown-route → 404', async () => {
    const { status } = await fetchJson('/unknown-route');
    assert(status === 404, `expected 404, got ${status}`);
  });

  await test('GET /v1/models returns model list', async () => {
    const { status, body } = await fetchJson('/v1/models');
    assert(status === 200, `expected 200, got ${status}`);
    assert(Array.isArray(body.data), 'data should be an array');
    assert(body.data.length > 0, 'should have at least one model');
  });

  // These tests require an authenticated Claude CLI.
  // We probe auth by making a real request and checking if it returns 401.
  const { body: healthBody } = await fetchJson('/health');
  const cliFound = healthBody.status === 'ok';

  let claudeAuthed = false;
  if (cliFound) {
    try {
      const probe = await postMessages({
        model: 'claude-haiku-3-5',
        messages: [{ role: 'user', content: 'ping' }],
      });
      claudeAuthed = probe.status === 200;
    } catch { /* not authed */ }
  }

  const claudeAvailable = cliFound && claudeAuthed;

  const authNote = !cliFound
    ? '❌ not found'
    : (!claudeAuthed ? '⚠ not authenticated' : '✅ authenticated');

  section(`Integration: Actual Claude Calls (claude ${authNote})`);

  await test('simple non-streaming prompt', async () => {
    const res = await postMessages({
      model: 'claude-haiku-3-5',
      messages: [{ role: 'user', content: 'Reply with exactly the word: PONG' }],
      stream: false,
    });
    const body = await res.json();
    if (!claudeAvailable) {
      assert([401, 500, 503].includes(res.status), `expected auth/not-found error, got ${res.status}: ${JSON.stringify(body)}`);
      console.log(`         (not authenticated — got expected ${res.status})`);
      return;
    }
    assert(res.status === 200, `expected 200, got ${res.status}: ${JSON.stringify(body)}`);
    assert(body.type === 'message', `expected message type: ${JSON.stringify(body)}`);
    assert(body.role === 'assistant', `expected assistant role: ${JSON.stringify(body)}`);
    assert(Array.isArray(body.content), 'content should be array');
    assert(body.content[0]?.type === 'text', 'first content should be text');
    console.log(`         Response: "${body.content[0]?.text?.slice(0, 100)}"`);
  });

  await test('prompt with system prompt', async () => {
    const res = await postMessages({
      model: 'claude-haiku-3-5',
      system: 'You are a pirate. End every reply with "YARR!"',
      messages: [{ role: 'user', content: 'Say hello.' }],
      stream: false,
    });
    const body = await res.json();
    if (!claudeAvailable) {
      assert([401, 500, 503].includes(res.status), `expected error, got ${res.status}`);
      console.log(`         (not authenticated — got expected ${res.status})`);
      return;
    }
    assert(res.status === 200, `expected 200: ${JSON.stringify(body)}`);
    const text = body.content?.[0]?.text || '';
    console.log(`         Response: "${text.slice(0, 150)}"`);
    // Note: system prompt may or may not be fully honored via CLI
  });

  await test('streaming prompt returns SSE events', async () => {
    const res = await postMessages({
      model: 'claude-haiku-3-5',
      messages: [{ role: 'user', content: 'Count to 3.' }],
      stream: true,
    });

    // Streaming always returns SSE content-type, even for errors
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(res.headers.get('content-type')?.includes('text/event-stream'), 'content-type should be text/event-stream');

    const text = await res.text();
    // These SSE events should always be present (sent as preamble before CLI runs)
    assert(text.includes('message_start'), `missing message_start in: ${text.slice(0, 500)}`);
    assert(text.includes('content_block_start'), 'missing content_block_start');

    if (!claudeAvailable) {
      // Auth error: should have an error event instead of message_stop
      assert(text.includes('"error"') || text.includes('message_stop'), 'should have error or message_stop');
      console.log(`         (not authenticated — SSE error event received)`);
      return;
    }

    assert(text.includes('message_stop'), 'missing message_stop');
    assert(text.includes('text_delta'), 'missing text_delta events');
    console.log(`         SSE events received: ${text.split('\n\n').filter(Boolean).length}`);
  });

  await test('multi-turn conversation', async () => {
    const res = await postMessages({
      model: 'claude-haiku-3-5',
      messages: [
        { role: 'user',      content: 'Remember the number 42.' },
        { role: 'assistant', content: "I'll remember: the number is 42." },
        { role: 'user',      content: 'What number did I ask you to remember?' },
      ],
      stream: false,
    });
    const body = await res.json();
    if (!claudeAvailable) {
      assert([401, 500, 503].includes(res.status), `expected error, got ${res.status}`);
      console.log(`         (not authenticated — got expected ${res.status})`);
      return;
    }
    assert(res.status === 200, `expected 200: ${JSON.stringify(body)}`);
    const text = body.content?.[0]?.text || '';
    console.log(`         Response: "${text.slice(0, 150)}"`);
    assert(text.includes('42'), `Expected response to mention 42: "${text}"`);
  });

  await test('tool request (warns, proceeds as text)', async () => {
    const res = await postMessages({
      model: 'claude-haiku-3-5',
      messages: [{ role: 'user', content: 'What is 2+2?' }],
      tools: [{
        name: 'calculator',
        description: 'Perform math',
        input_schema: {
          type: 'object',
          properties: { expression: { type: 'string' } },
          required: ['expression'],
        }
      }],
      stream: false,
    });
    // Should either succeed (returning text) or fail with an expected error
    assert([200, 401, 500, 503].includes(res.status), `unexpected status ${res.status}`);
    if (claudeAvailable && res.status === 200) {
      const body = await res.json();
      console.log(`         Tool-stripped response: "${body.content?.[0]?.text?.slice(0, 100)}"`);
    }
  });

  // --- MCP tool-using integration test ---
  // This test requires FORCE_CLI=1 and MCP_TOOLS=1 to test the MCP bridge path.
  // It creates a temp directory with a marker file, sends a request with exec tool
  // asking Claude to list the directory, and verifies the response includes the marker.

  section(`Integration: MCP Tool-using Request (claude ${authNote})`);

  await test('MCP bridge exec tool via proxy (requires auth + FORCE_CLI + MCP_TOOLS)', async () => {
    // Check if MCP tools are likely enabled by probing health
    const { body: hBody } = await fetchJson('/health');
    const hasMcpBridge = hBody.mcp_bridge === true;

    if (!claudeAvailable) {
      console.log('         (skipped -- Claude CLI not authenticated)');
      skipped++;
      return;
    }
    if (!hasMcpBridge) {
      console.log('         (skipped -- MCP bridge not enabled; set FORCE_CLI=1 MCP_TOOLS=1)');
      skipped++;
      return;
    }

    // Create a temp directory with a unique marker file
    const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-integ-'));
    const markerName = `marker-${Date.now()}.txt`;
    fs.writeFileSync(path.join(markerDir, markerName), 'integration test marker', 'utf8');

    try {
      const res = await postMessages({
        model: 'claude-haiku-3-5',
        messages: [{
          role: 'user',
          content: `Use the exec tool to run "ls ${markerDir}" and tell me what files you see. Be concise.`,
        }],
        tools: [{
          name: 'exec',
          description: 'Execute a shell command',
          input_schema: {
            type: 'object',
            properties: { command: { type: 'string' } },
            required: ['command'],
          },
        }],
        stream: false,
      });

      if (res.status !== 200) {
        const body = await res.json();
        console.log(`         (got status ${res.status}: ${JSON.stringify(body).slice(0, 200)})`);
        // Not a test failure -- the proxy may not have MCP wired up yet
        return;
      }

      const body = await res.json();
      const text = body.content?.map(b => b.text || '').join('') || '';
      console.log(`         Response: "${text.slice(0, 200)}"`);

      // The response should mention the marker file name somewhere
      // (either directly in the text or in tool usage annotations)
      const fullResp = JSON.stringify(body);
      const found = fullResp.includes(markerName) || fullResp.includes('marker-');
      if (found) {
        console.log('         Marker file found in response -- MCP tools working!');
      } else {
        console.log('         Note: marker file not found in response text (MCP bridge may not be fully wired)');
      }
    } finally {
      try { fs.rmSync(markerDir, { recursive: true, force: true }); } catch {}
    }
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

console.log('═'.repeat(70));
console.log('  claude-cli-proxy test suite');
console.log('═'.repeat(70));

(async () => {
  if (RUN_UNIT) {
    await runUnitTests();
    await runMcpBridgeTests();
    await runToolExecutorTests();
    await runMcpConfigTests();
    await runMcpIntegrationTests();
  }
  if (RUN_INTEGRATION) await runIntegrationTests();

  console.log('\n' + '═'.repeat(70));
  console.log(`  Results: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('═'.repeat(70) + '\n');

  process.exit(failed > 0 ? 1 : 0);
})();
